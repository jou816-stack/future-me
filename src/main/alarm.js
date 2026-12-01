'use strict';
// 零輪詢系統鬧鐘喚醒（macOS launchd StartCalendarInterval）
// 設計原則：
//  - 不常駐背景、不使用 StartInterval 定期輪詢（0% CPU、0 MB RAM）
//  - 依 index.json 中所有在途信件（sealed）的送達時間，設定精準的日曆鬧鐘（Month/Day/Hour/Minute）
//  - 若有「已送達但未拆封（delivered）」的信，才額外設 1 個每日 nag_time 鬧鐘
//  - 沒有任何待處理信件時，自動卸載並清除 plist，系統零排程殘留
//  - 觸發時先由輕量原生 JXA 腳本核對完整「年份＋日期」：未到期就靜默結束（不啟動 Electron），真到期才喚醒 Future Me
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { log } = require('./log');

const LABEL = 'com.claire.future-me.alarm';
const BUNDLE_ID = 'com.claire.future-me';
const MAX_INTERVALS = 64;

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseHHMM(hhmm) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm || '09:00'));
  if (!m) return { hour: 9, minute: 0 };
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

// 從 .../Future Me.app/Contents/MacOS/Future Me 反推 .app 套件路徑
function resolveAppBundlePath(execPath) {
  if (!execPath) return null;
  let cur = path.resolve(execPath);
  for (let i = 0; i < 6; i++) {
    if (cur.endsWith('.app')) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

// 計算精準的 launchd StartCalendarInterval 清單（完全無輪詢間隔）
function buildCalendarIntervals(letters, config = {}) {
  const list = Array.isArray(letters) ? letters : [];
  const sealedMap = new Map(); // key -> { ts, dict }
  let hasDelivered = false;
  let sealedCount = 0;

  for (const letter of list) {
    if (!letter) continue;
    if (letter.status === 'sealed' && letter.deliver_at) {
      const d = new Date(letter.deliver_at);
      if (Number.isNaN(d.getTime())) continue;
      sealedCount++;
      const dict = {
        Month: d.getMonth() + 1,
        Day: d.getDate(),
        Hour: d.getHours(),
        Minute: d.getMinutes(),
      };
      const key = `${dict.Month}-${dict.Day}-${dict.Hour}-${dict.Minute}`;
      const ts = d.getTime();
      const prev = sealedMap.get(key);
      if (!prev || ts < prev.ts) sealedMap.set(key, { ts, dict });
    } else if (letter.status === 'delivered') {
      hasDelivered = true;
    }
  }

  const sortedSealed = Array.from(sealedMap.values())
    .sort((a, b) => a.ts - b.ts)
    .slice(0, MAX_INTERVALS)
    .map((x) => x.dict);

  const intervals = [...sortedSealed];
  if (hasDelivered) {
    const { hour, minute } = parseHHMM(config.nag_time);
    intervals.push({ Hour: hour, Minute: minute });
  }

  return {
    intervals,
    hasPending: sealedCount > 0 || hasDelivered,
    sealedCount,
    hasDelivered,
  };
}

// 產生原生 macOS JXA（osascript -l JavaScript）輕量核對腳本：
// 只在鬧鐘觸發或冷開機登入時執行一次，未到期就靜默結束（絕不開啟 Future Me）
function buildWakeScript({ dataDir, appPath, bundleId = BUNDLE_ID }) {
  const cfg = JSON.stringify({ dataDir, appPath: appPath || '', bundleId });
  return `'use strict';
ObjC.import('Foundation');
ObjC.import('AppKit');

(function () {
  var CFG = ${cfg};

  function readJson(filePath, fallback) {
    try {
      var err = Ref();
      var ns = $.NSString.stringWithContentsOfFileEncodingError(filePath, $.NSUTF8StringEncoding, err);
      if (!ns || ns.isNil()) return fallback;
      return JSON.parse(ObjC.unwrap(ns));
    } catch (e) {
      return fallback;
    }
  }

  function localDateKey(d) {
    var y = d.getFullYear();
    var m = ('0' + (d.getMonth() + 1)).slice(-2);
    var day = ('0' + d.getDate()).slice(-2);
    return y + '-' + m + '-' + day;
  }

  function pastTimeOfDay(now, hhmm) {
    var parts = String(hhmm || '09:00').split(':');
    var h = Number(parts[0]);
    var m = Number(parts[1]);
    if (!isFinite(h) || !isFinite(m)) { h = 9; m = 0; }
    var t = new Date(now.getTime());
    t.setHours(h, m, 0, 0);
    return now.getTime() >= t.getTime();
  }

  var indexList = readJson(CFG.dataDir + '/index.json', null);
  if (!Array.isArray(indexList) || indexList.length === 0) return;

  var config = readJson(CFG.dataDir + '/config.json', {});
  var now = new Date();
  var nowMs = now.getTime();
  var today = localDateKey(now);
  var nagTime = (config && config.nag_time) ? config.nag_time : '09:00';

  var shouldWake = false;
  for (var i = 0; i < indexList.length; i++) {
    var l = indexList[i];
    if (!l) continue;
    if (l.status === 'sealed' && l.deliver_at) {
      var ts = Date.parse(l.deliver_at);
      // 保留 60 秒寬容視窗，確保同一分鐘內的信（含秒數）都能被喚醒並由 App 精準投遞
      if (!isNaN(ts) && ts <= nowMs + 60000) {
        shouldWake = true;
        break;
      }
    } else if (l.status === 'delivered') {
      if (l.last_nagged !== today && pastTimeOfDay(now, nagTime)) {
        shouldWake = true;
        break;
      }
    }
  }

  if (!shouldWake) return;

  // 若 Future Me 已在執行中，讓 App 內的精準計時器直接處理，不搶焦點
  try {
    var running = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(CFG.bundleId);
    if (running && running.count > 0) return;
  } catch (e) {}

  var fm = $.NSFileManager.defaultManager;
  var args = [];
  if (CFG.appPath && fm.fileExistsAtPath(CFG.appPath)) {
    args = ['-a', CFG.appPath, '--args', '--alarm-wake'];
  } else {
    args = ['-b', CFG.bundleId, '--args', '--alarm-wake'];
  }
  $.NSTask.launchedTaskWithLaunchPathArguments('/usr/bin/open', args);
})();
`;
}

function buildAlarmPlistXml({ label = LABEL, scriptPath, intervals }) {
  const dictXml = (d) => {
    const keys = ['Month', 'Day', 'Hour', 'Minute'].filter((k) => typeof d[k] === 'number');
    return `    <dict>\n${keys.map((k) => `      <key>${k}</key><integer>${d[k]}</integer>`).join('\n')}\n    </dict>`;
  };
  const calBlock =
    intervals.length > 0
      ? `  <key>StartCalendarInterval</key>\n  <array>\n${intervals.map(dictXml).join('\n')}\n  </array>\n`
      : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/osascript</string>
    <string>-l</string>
    <string>JavaScript</string>
    <string>${xmlEscape(scriptPath)}</string>
  </array>
  <key>RunAtLoad</key><true/>
${calBlock}  <key>ProcessType</key><string>Background</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
</dict>
</plist>
`;
}

function defaultLaunchctl(...args) {
  const r = spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 10000 });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function sync({
  store,
  appPath,
  supportDir = path.join(os.homedir(), 'Library', 'Application Support', 'Future Me'),
  launchAgentsDir = path.join(os.homedir(), 'Library', 'LaunchAgents'),
  runLaunchctl = defaultLaunchctl,
  uid = typeof process.getuid === 'function' ? process.getuid() : 0,
}) {
  const domain = `gui/${uid}`;
  const plistPath = path.join(launchAgentsDir, `${LABEL}.plist`);
  const scriptPath = path.join(supportDir, 'alarm-check.js');

  const summary = buildCalendarIntervals(store.getIndex(), store.getConfig());

  if (!summary.hasPending) {
    // 信箱沒有在途或待拆封信件 → 卸載並清理排程，零殘留
    try {
      if (fs.existsSync(plistPath)) {
        runLaunchctl('bootout', `${domain}/${LABEL}`);
        fs.unlinkSync(plistPath);
      }
      if (fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath);
    } catch (err) {
      log('alarm: cleanup failed', String(err));
    }
    return { armed: false, count: 0, sealedCount: 0, hasDelivered: false };
  }

  try {
    fs.mkdirSync(supportDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(launchAgentsDir, { recursive: true });

    const scriptContent = buildWakeScript({ dataDir: store.dir, appPath, bundleId: BUNDLE_ID });
    const prevScript = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, 'utf8') : null;
    if (prevScript !== scriptContent) {
      fs.writeFileSync(scriptPath, scriptContent, { mode: 0o600 });
    }

    const plistContent = buildAlarmPlistXml({ label: LABEL, scriptPath, intervals: summary.intervals });
    const prevPlist = fs.existsSync(plistPath) ? fs.readFileSync(plistPath, 'utf8') : null;

    if (prevPlist !== plistContent) {
      fs.writeFileSync(plistPath, plistContent, { mode: 0o644 });
      // 重新載入讓 launchd 套用最新鬧鐘時間
      runLaunchctl('bootout', `${domain}/${LABEL}`);
      const boot = runLaunchctl('bootstrap', domain, plistPath);
      if (boot.code !== 0) {
        log('alarm: bootstrap warning', boot.code, boot.out.trim());
      } else {
        log('alarm: armed', { count: summary.intervals.length, sealed: summary.sealedCount, delivered: summary.hasDelivered });
      }
    } else {
      // plist 沒變，確保已載入即可（若已載入 bootstrap 會回傳 already loaded，不需重複 bootout）
      runLaunchctl('bootstrap', domain, plistPath);
    }
    return {
      armed: true,
      count: summary.intervals.length,
      sealedCount: summary.sealedCount,
      hasDelivered: summary.hasDelivered,
    };
  } catch (err) {
    log('alarm: sync failed', String(err));
    return { armed: false, count: 0, sealedCount: summary.sealedCount, hasDelivered: summary.hasDelivered, error: String(err) };
  }
}

module.exports = {
  LABEL,
  BUNDLE_ID,
  MAX_INTERVALS,
  resolveAppBundlePath,
  buildCalendarIntervals,
  buildWakeScript,
  buildAlarmPlistXml,
  sync,
};
