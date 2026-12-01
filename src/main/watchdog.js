'use strict';
// 選填：登入電腦時自動在選單列常駐（預設關閉；零輪詢系統鬧鐘由 alarm.js 獨立負責）
// 若使用者停用「登入電腦時自動常駐」，會主動卸載並清理舊版 V1/V2.0 的 LaunchAgent，不留常駐行程。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { log } = require('./log');

const LABEL = 'com.claire.future-me';
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const DOMAIN = `gui/${process.getuid()}`;

function plistXml(exe) {
  const esc = (s) =>
    String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${esc(exe)}</string></array>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>EnvironmentVariables</key><dict><key>FUTURE_ME_LAUNCHD</key><string>1</string></dict>
</dict>
</plist>
`;
}

function launchctl(...args) {
  const r = spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 10000 });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function isUnderLaunchd() {
  return process.env.FUTURE_ME_LAUNCHD === '1';
}

function disable() {
  try {
    if (fs.existsSync(PLIST)) {
      // 不在自己本身由 launchd 跑的情況下直接 bootout 自己（避免還沒跑完就自殺）
      if (!isUnderLaunchd()) launchctl('bootout', `${DOMAIN}/${LABEL}`);
      fs.unlinkSync(PLIST);
      log('watchdog: removed legacy/login LaunchAgent');
    }
  } catch (err) {
    log('watchdog: disable failed', String(err));
  }
}

function setRunAtLoad(enabled) {
  try {
    if (!enabled) {
      disable();
      return;
    }
    const xml = plistXml(process.execPath);
    let current = null;
    try {
      current = fs.readFileSync(PLIST, 'utf8');
    } catch {}
    if (current === xml) return;
    fs.mkdirSync(path.dirname(PLIST), { recursive: true });
    fs.writeFileSync(PLIST, xml, { mode: 0o644 });
    log('watchdog: login auto-open enabled');
  } catch (err) {
    log('watchdog: setRunAtLoad failed', String(err));
  }
}

function stop() {
  const r = launchctl('bootout', `${DOMAIN}/${LABEL}`);
  log('watchdog: bootout', r.code, r.out.trim());
  return r.code === 0;
}

module.exports = { disable, stop, setRunAtLoad, isUnderLaunchd, LABEL, PLIST };
