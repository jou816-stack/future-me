'use strict';
const { ipcMain, shell, app, BrowserWindow, dialog } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  createVaultAsync,
  unlockAsync,
  encrypt,
  decrypt,
  sealWithPublicKey,
  unsealLetter,
  wipe,
  WrongPassphraseError,
} = require('./crypto');
const { validateConfigPatch, sanitizeFilename } = require('./validate');
const watchdog = require('./watchdog');

function toClientError(err) {
  if (err instanceof WrongPassphraseError) return { ok: false, code: 'WRONG_PASSPHRASE', message: '密碼不對' };
  if (err && err.code === 'LOCKED') return { ok: false, code: 'LOCKED', message: err.message };
  console.error(err);
  return { ok: false, code: 'ERROR', message: err.message || String(err) };
}

function findVaultRoot(extractDir) {
  if (fs.existsSync(path.join(extractDir, 'vault.json'))) return extractDir;
  const entries = fs.readdirSync(extractDir, { withFileTypes: true });
  for (const e of entries) {
    if (e.isDirectory() && e.name !== '__MACOSX') {
      const candidate = path.join(extractDir, e.name);
      if (fs.existsSync(path.join(candidate, 'vault.json'))) return candidate;
    }
  }
  return null;
}

function register({ store, session, scheduler, windows, syncAlarm, getAlarmStatus }) {
  const refreshSchedules = () => {
    if (scheduler && typeof scheduler.refresh === 'function') scheduler.refresh();
    if (typeof syncAlarm === 'function') syncAlarm();
  };
  const handle = (channel, fn) =>
    ipcMain.handle(channel, async (event, payload) => {
      try {
        const data = await fn(payload || {}, event);
        return { ok: true, data };
      } catch (err) {
        return toClientError(err);
      }
    });

  handle('state:get', () => {
    const vault = store.getVault();
    return {
      hasVault: !!vault,
      hint: vault ? vault.hint : '',
      unlocked: session.isUnlocked(),
      config: store.getConfig(),
      dataDir: store.dir,
      isPackaged: app.isPackaged,
      version: app.getVersion(),
      alarmStatus: typeof getAlarmStatus === 'function' ? getAlarmStatus() : null,
    };
  });

  handle('vault:setup', async ({ passphrase, hint, openAtLogin }) => {
    if (store.hasVault()) throw new Error('主密碼已經設定過了');
    if (!passphrase || passphrase.length < 6) throw new Error('密碼至少 6 個字');
    if (!hint || !hint.trim()) throw new Error('請寫一句密碼提示');
    store.ensureDirs();
    const { vault, key } = await createVaultAsync(passphrase, hint.trim());
    store.setVault(vault);
    session.setKey(key);
    store.setConfig({ open_at_login: !!openAtLogin });
    if (app.isPackaged) watchdog.setRunAtLoad(!!openAtLogin);
    return true;
  });

  handle('session:unlock', async ({ passphrase }) => session.unlockAsync(passphrase));
  handle('session:lock', () => {
    session.lock();
    return true;
  });

  handle('vault:change', async ({ oldPassphrase, newPassphrase, hint }) => {
    if (!newPassphrase || newPassphrase.length < 6) throw new Error('新密碼至少 6 個字');
    if (!hint || !hint.trim()) throw new Error('請寫一句新的密碼提示');
    const currentVault = store.getVault();
    if (!currentVault) throw new Error('尚未設定主密碼');

    // 先以非同步驗證舊密碼（錯就丟 WrongPassphraseError，不動到現有 session）
    const oldKey = await unlockAsync(currentVault, oldPassphrase);
    let newKey = null;
    try {
      const created = await createVaultAsync(newPassphrase, hint.trim());
      newKey = created.key;
      // 一次將「信件正文（V1 對稱＋V2 公鑰封存）＋所有反思檔」解密驗證並原子重新加密
      store.reencryptAll(oldKey, newKey, created.vault, decrypt, encrypt, {
        oldVault: currentVault,
        unsealFn: unsealLetter,
        sealFn: sealWithPublicKey,
      });
      session.setKey(newKey);
      newKey = null; // 交由 session 管理
      return true;
    } catch (err) {
      if (newKey) wipe(newKey);
      throw err;
    } finally {
      wipe(oldKey);
    }
  });

  handle('letters:list', () => store.getIndex());

  handle('letters:seal', ({ title, epigraph, deliver_at, body, paper }) => {
    const vault = store.getVault();
    if (!vault) throw new Error('尚未設定主密碼');
    if (!body || !body.trim()) throw new Error('信的內容是空的');
    const when = new Date(deliver_at);
    if (Number.isNaN(when.getTime())) throw new Error('送達時間格式不對');
    if (when <= new Date()) throw new Error('送達時間必須在未來');

    // 免密碼封存：只要 vault 已有公鑰（新信箱或已升級信箱），直接用公鑰上鎖，不需輸入主密碼！
    // 僅限從 V1/V2.0 剛升級且從未解鎖過的舊信箱，會請使用者驗證一次主密碼並自動補上公私鑰，之後永遠免輸入。
    let sealed;
    if (vault.sealPublicKey) {
      sealed = sealWithPublicKey(vault.sealPublicKey, body);
    } else {
      const key = session.requireKey();
      const refreshedVault = store.getVault();
      sealed =
        refreshedVault && refreshedVault.sealPublicKey
          ? sealWithPublicKey(refreshedVault.sealPublicKey, body)
          : encrypt(key, body);
    }

    const paperId = typeof paper === 'string' && /^[a-z]{1,20}$/.test(paper) ? paper : 'plain';
    const entry = store.addLetter({ title, epigraph, deliver_at: when.toISOString(), paper: paperId }, sealed);
    windows.broadcast('letters:changed');
    windows.refreshBadge();
    refreshSchedules();
    return entry;
  });

  handle('letters:open', ({ id }) => {
    const key = session.requireKey();
    const letter = store.getLetter(id);
    if (!letter) throw new Error('找不到這封信');
    if (letter.status === 'sealed') throw new Error('這封信還沒到送達時間');
    const body = unsealLetter(key, store.getVault(), store.readSealed(id));
    windows.unpin(id);
    if (letter.status !== 'opened') {
      store.updateLetter(id, { status: 'opened', opened_at: new Date().toISOString() });
      windows.broadcast('letters:changed');
      windows.refreshBadge();
      refreshSchedules();
    }
    const reflectionSealed = store.readReflection(id);
    const reflection = reflectionSealed ? decrypt(key, reflectionSealed) : '';
    return { letter: store.getLetter(id), body, reflection };
  });

  // 讀完信之後寫下的反思：跟信一樣加密，存成 <id>.reflection.sealed
  handle('letters:reflect', ({ id, text }) => {
    const key = session.requireKey();
    const letter = store.getLetter(id);
    if (!letter) throw new Error('找不到這封信');
    if (letter.status !== 'opened') throw new Error('這封信還沒拆開');
    if (!text || !text.trim()) throw new Error('反思是空的');
    store.writeReflection(id, encrypt(key, text));
    const updated = store.updateLetter(id, { reflected_at: new Date().toISOString() });
    windows.broadcast('letters:changed');
    return updated;
  });

  handle('letters:cancel', ({ id }) => {
    session.requireKey();
    const letter = store.getLetter(id);
    if (!letter) throw new Error('找不到這封信');
    store.removeLetter(id);
    windows.broadcast('letters:changed');
    windows.refreshBadge();
    refreshSchedules();
    return true;
  });

  // 匯出已拆封的信件（含反思）為紀念 PDF
  handle('letters:exportPdf', async ({ id }, event) => {
    session.requireKey();
    const letter = store.getLetter(id);
    if (!letter) throw new Error('找不到這封信');
    if (letter.status !== 'opened') throw new Error('只有已拆封的信可以匯出 PDF');
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) throw new Error('找不到目前視窗');
    const d = new Date(letter.created_at);
    const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const filename = `${dateStr} ${sanitizeFilename(letter.title || '給未來的信')}.pdf`;
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: '匯出這封信為 PDF',
      defaultPath: path.join(app.getPath('desktop'), filename),
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (canceled || !filePath) return null;
    const pdfBuf = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 },
    });
    fs.writeFileSync(filePath, pdfBuf, { mode: 0o600 });
    return filePath;
  });

  handle('config:set', (patch) => {
    const clean = validateConfigPatch(patch);
    const next = store.setConfig(clean);
    if ('autolock_minutes' in clean && session.isUnlocked()) session.touch();
    if ('open_at_login' in clean && app.isPackaged) watchdog.setRunAtLoad(!!clean.open_at_login);
    if ('nag_time' in clean) refreshSchedules();
    return next;
  });

  handle('misc:openFolder', () => {
    store.ensureDirs();
    shell.openPath(store.dir);
    return true;
  });

  // 備份：把整個資料夾（含加密信件、反思、vault）壓成 zip，檔案本身仍是加密的
  handle('misc:backup', async (_p, event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const d = new Date();
    const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: '備份整個信箱',
      defaultPath: path.join(app.getPath('desktop'), `Future Me 備份 ${stamp}.zip`),
      filters: [{ name: 'ZIP', extensions: ['zip'] }],
    });
    if (canceled || !filePath) return null;
    store.ensureDirs();
    const r = spawnSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', store.dir, filePath], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('備份失敗：' + (r.stderr || '').trim());
    return filePath;
  });

  // 從備份 ZIP 一鍵還原信箱（先自動保留一份現況安全備份）
  handle('misc:restore', async (_p, event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: '選擇 Future Me 備份 ZIP 檔',
      properties: ['openFile'],
      filters: [{ name: 'ZIP 備份檔', extensions: ['zip'] }],
    });
    if (canceled || !filePaths || !filePaths.length) return null;
    const zipPath = filePaths[0];
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'future-me-restore-'));
    try {
      const r = spawnSync('/usr/bin/ditto', ['-x', '-k', zipPath, tmpDir], { encoding: 'utf8' });
      if (r.status !== 0) throw new Error('解壓縮備份檔失敗：' + (r.stderr || '').trim());
      const srcRoot = findVaultRoot(tmpDir);
      if (!srcRoot) throw new Error('這個 ZIP 裡面找不到 vault.json，不是有效的 Future Me 備份檔');

      // 驗證 vault.json 與 index.json 結構
      const vaultObj = JSON.parse(fs.readFileSync(path.join(srcRoot, 'vault.json'), 'utf8'));
      if (!vaultObj || !vaultObj.salt || !vaultObj.canary) throw new Error('備份中的 vault.json 格式不完整');
      let indexList = [];
      const srcIndexPath = path.join(srcRoot, 'index.json');
      if (fs.existsSync(srcIndexPath)) {
        indexList = JSON.parse(fs.readFileSync(srcIndexPath, 'utf8'));
        if (!Array.isArray(indexList)) throw new Error('備份中的 index.json 格式不正確');
      }

      // 先為現有資料留一份安全備份
      let safetyBackup = null;
      if (store.hasVault()) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        safetyBackup = path.join(path.dirname(store.dir), `Future Me 還原前自動備份 ${stamp}.zip`);
        spawnSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', store.dir, safetyBackup], { encoding: 'utf8' });
      }

      // 還原檔案
      store.ensureDirs();
      fs.copyFileSync(path.join(srcRoot, 'vault.json'), store.paths.vault);
      fs.chmodSync(store.paths.vault, 0o600);
      if (fs.existsSync(srcIndexPath)) {
        fs.copyFileSync(srcIndexPath, store.paths.index);
        fs.chmodSync(store.paths.index, 0o600);
      } else {
        store.setIndex([]);
      }
      const srcConfig = path.join(srcRoot, 'config.json');
      if (fs.existsSync(srcConfig)) {
        fs.copyFileSync(srcConfig, store.paths.config);
        fs.chmodSync(store.paths.config, 0o600);
      }
      // 清空並複製 letters/
      for (const f of fs.readdirSync(store.lettersDir)) {
        fs.unlinkSync(path.join(store.lettersDir, f));
      }
      const srcLetters = path.join(srcRoot, 'letters');
      if (fs.existsSync(srcLetters)) {
        for (const f of fs.readdirSync(srcLetters)) {
          if (f.endsWith('.sealed')) {
            const dst = path.join(store.lettersDir, f);
            fs.copyFileSync(path.join(srcLetters, f), dst);
            fs.chmodSync(dst, 0o600);
          }
        }
      }

      session.lock();
      windows.broadcast('letters:changed');
      windows.refreshBadge();
      scheduler.check();
      refreshSchedules();
      return { restoredCount: indexList.length, safetyBackup };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  handle('misc:checkNow', () => {
    scheduler.check();
    return true;
  });

  handle('window:close', (_p, event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.close();
    return true;
  });

  handle('window:dirty', ({ dirty }, event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.isDirty = !!dirty;
    return true;
  });
}

module.exports = { register, validateConfigPatch };
