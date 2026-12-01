'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const alarm = require('../src/main/alarm');
const { Scheduler, computeNextWakeMs } = require('../src/main/scheduler');
const { Store } = require('../src/main/store');

async function main() {
  // 1. resolveAppBundlePath
  {
    assert.strictEqual(
      alarm.resolveAppBundlePath('/Applications/Future Me.app/Contents/MacOS/Future Me'),
      '/Applications/Future Me.app'
    );
    assert.strictEqual(alarm.resolveAppBundlePath('/usr/local/bin/node'), null);
  }

  // 2. buildCalendarIntervals：空信箱與全已拆封 → 零排程
  {
    const res = alarm.buildCalendarIntervals(
      [{ id: 'a1', status: 'opened', deliver_at: '2025-01-01T01:00:00Z' }],
      { nag_time: '09:00' }
    );
    assert.strictEqual(res.hasPending, false);
    assert.deepStrictEqual(res.intervals, []);
  }

  // 3. buildCalendarIntervals：去重、按時間排序、未拆信才加 nag_time
  {
    const d1 = new Date(2028, 4, 16, 9, 30, 0); // 5/16 09:30
    const d2 = new Date(2029, 4, 16, 9, 30, 0); // 同月日時分不同年 → 去重為 1 個日曆點
    const d3 = new Date(2027, 11, 1, 21, 15, 0); // 12/1 21:15（更早）
    const res = alarm.buildCalendarIntervals(
      [
        { id: 'l1', status: 'sealed', deliver_at: d1.toISOString() },
        { id: 'l2', status: 'sealed', deliver_at: d2.toISOString() },
        { id: 'l3', status: 'sealed', deliver_at: d3.toISOString() },
        { id: 'l4', status: 'delivered', deliver_at: '2026-01-01T01:00:00Z' },
      ],
      { nag_time: '08:45' }
    );
    assert.strictEqual(res.hasPending, true);
    assert.strictEqual(res.sealedCount, 3);
    assert.strictEqual(res.hasDelivered, true);
    assert.deepStrictEqual(res.intervals, [
      { Month: 12, Day: 1, Hour: 21, Minute: 15 },
      { Month: 5, Day: 16, Hour: 9, Minute: 30 },
      { Hour: 8, Minute: 45 },
    ]);
  }

  // 4. buildAlarmPlistXml：確認「零輪詢、無常駐」並通過 macOS plutil -lint 驗證
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'future-me-alarm-plist-'));
    const plistFile = path.join(tmp, 'test.plist');
    const xml = alarm.buildAlarmPlistXml({
      scriptPath: '/tmp/alarm-check.js',
      intervals: [
        { Month: 5, Day: 16, Hour: 9, Minute: 0 },
        { Hour: 8, Minute: 30 },
      ],
    });
    assert.ok(xml.includes('<key>StartCalendarInterval</key>'), '必須使用 StartCalendarInterval');
    assert.ok(!xml.includes('<key>StartInterval</key>'), '不可使用 StartInterval 定期輪詢');
    assert.ok(!xml.includes('<key>KeepAlive</key>'), '不可使用 KeepAlive 常駐行程');
    fs.writeFileSync(plistFile, xml, 'utf8');
    if (process.platform === 'darwin') {
      const lint = spawnSync('/usr/bin/plutil', ['-lint', plistFile], { encoding: 'utf8' });
      assert.strictEqual(lint.status, 0, 'plutil -lint 應通過：' + lint.stdout + lint.stderr);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 5. alarm.sync() 完整生命週期：寫入鬧鐘 → 冪等不重複重載 → 無待送信件時自動卸載清理
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'future-me-alarm-sync-'));
    const dataDir = path.join(tmp, 'data');
    const supportDir = path.join(tmp, 'support');
    const agentsDir = path.join(tmp, 'agents');
    const store = new Store(dataDir);
    store.ensureDirs();

    const calls = [];
    const mockLaunchctl = (...args) => {
      calls.push(args);
      return { code: 0, out: '' };
    };

    const futureDate = new Date(2035, 7, 20, 9, 0, 0).toISOString();
    store.setIndex([{ id: 'abc12345', status: 'sealed', deliver_at: futureDate }]);

    // 首次同步 → 註冊鬧鐘
    const r1 = alarm.sync({
      store,
      appPath: '/Applications/Future Me.app',
      supportDir,
      launchAgentsDir: agentsDir,
      runLaunchctl: mockLaunchctl,
      uid: 501,
    });
    assert.strictEqual(r1.armed, true);
    assert.strictEqual(r1.count, 1);
    const plistPath = path.join(agentsDir, `${alarm.LABEL}.plist`);
    const scriptPath = path.join(supportDir, 'alarm-check.js');
    assert.ok(fs.existsSync(plistPath));
    assert.ok(fs.existsSync(scriptPath));
    assert.ok(calls.some((c) => c[0] === 'bootstrap'));

    // 實際用 macOS osascript 執行產生的 alarm-check.js（因信件是 2035 年，應安全退出且不啟動任何 App）
    if (process.platform === 'darwin') {
      const run = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', scriptPath], { encoding: 'utf8', timeout: 8000 });
      assert.strictEqual(run.status, 0, 'JXA wake script 執行不應出錯：' + run.stderr);
    }

    // 第二次同步（內容沒變）→ 不會呼叫 bootout 重載
    calls.length = 0;
    const r2 = alarm.sync({
      store,
      appPath: '/Applications/Future Me.app',
      supportDir,
      launchAgentsDir: agentsDir,
      runLaunchctl: mockLaunchctl,
      uid: 501,
    });
    assert.strictEqual(r2.armed, true);
    assert.ok(!calls.some((c) => c[0] === 'bootout'), '設定未變時不應重複 bootout');

    // 信件都已拆封 → 自動 bootout 並刪除 plist 與 script，零殘留！
    calls.length = 0;
    store.setIndex([{ id: 'abc12345', status: 'opened', deliver_at: futureDate, opened_at: new Date().toISOString() }]);
    const r3 = alarm.sync({
      store,
      appPath: '/Applications/Future Me.app',
      supportDir,
      launchAgentsDir: agentsDir,
      runLaunchctl: mockLaunchctl,
      uid: 501,
    });
    assert.strictEqual(r3.armed, false);
    assert.strictEqual(r3.count, 0);
    assert.ok(calls.some((c) => c[0] === 'bootout'));
    assert.strictEqual(fs.existsSync(plistPath), false, '無待送信件應清除 plist');
    assert.strictEqual(fs.existsSync(scriptPath), false, '無待送信件應清除 script');

    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 6. 零輪詢 Scheduler：無信件時 computeNextWakeMs 為 null；精準單次 setTimeout 準時觸發投遞
  {
    assert.strictEqual(computeNextWakeMs([], { nag_time: '09:00' }), null);
    assert.strictEqual(computeNextWakeMs([{ id: 'a', status: 'opened', deliver_at: '2020-01-01T00:00:00Z' }], {}), null);

    let list = [{ id: 'soon', status: 'sealed', deliver_at: new Date(Date.now() + 260).toISOString() }];
    const memStore = {
      getIndex: () => JSON.parse(JSON.stringify(list)),
      setIndex: (l) => (list = JSON.parse(JSON.stringify(l))),
      getConfig: () => ({ nag_time: '09:00' }),
    };
    const delivered = [];
    const s = new Scheduler(memStore, {
      onDeliver: (l) => delivered.push(l.id),
      onNag: () => {},
      onChange: () => {},
    });
    s.start();
    assert.strictEqual(delivered.length, 0, '尚未到點不應提前送達');
    assert.ok(s.timer !== null, '應已設下單一精準計時器');

    await new Promise((r) => setTimeout(r, 600));
    s.stop();
    assert.deepStrictEqual(delivered, ['soon'], '到點時單次計時器應精準觸發送達');
  }

  console.log('alarm & zero-polling scheduler: all tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
