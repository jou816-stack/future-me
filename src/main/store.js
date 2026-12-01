'use strict';
// 資料存取：~/Future Me/
//   config.json  設定
//   vault.json   主密碼驗證（salt + canary + 提示）
//   index.json   信封層（明文：日期、標題、引言、狀態）
//   letters/<id>.sealed             正文密文
//   letters/<id>.reflection.sealed  反思密文
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const DEFAULT_CONFIG = {
  deliver_default_time: '09:00',
  nag_time: '09:00',
  autolock_minutes: 15,
  open_at_login: false,
};

const VALID_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

function assertValidId(id) {
  if (typeof id !== 'string' || !VALID_ID_RE.test(id)) {
    throw new Error('無效的信件編號');
  }
}

class Store {
  constructor(dataDir) {
    this.dir = dataDir || process.env.FUTURE_LETTER_DATA_DIR || path.join(os.homedir(), 'Future Me');
    this.lettersDir = path.join(this.dir, 'letters');
    this.paths = {
      config: path.join(this.dir, 'config.json'),
      vault: path.join(this.dir, 'vault.json'),
      index: path.join(this.dir, 'index.json'),
    };
  }

  ensureDirs() {
    fs.mkdirSync(this.lettersDir, { recursive: true, mode: 0o700 });
  }

  _readJson(p, fallback) {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return fallback;
      throw err;
    }
  }

  _writeAtomic(p, content) {
    this.ensureDirs();
    const tmp = `${p}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, p); // 原子替換，避免寫到一半當機毀損檔案
  }

  _writeJson(p, obj) {
    this._writeAtomic(p, JSON.stringify(obj, null, 2));
  }

  // ---- config ----
  getConfig() {
    return { ...DEFAULT_CONFIG, ...this._readJson(this.paths.config, {}) };
  }
  setConfig(patch) {
    const next = { ...this.getConfig(), ...patch };
    this._writeJson(this.paths.config, next);
    return next;
  }

  // ---- vault ----
  hasVault() {
    return fs.existsSync(this.paths.vault);
  }
  getVault() {
    return this._readJson(this.paths.vault, null);
  }
  setVault(vault) {
    this._writeJson(this.paths.vault, vault);
  }

  // ---- index（信封層）----
  getIndex() {
    return this._readJson(this.paths.index, []);
  }
  setIndex(list) {
    this._writeJson(this.paths.index, list);
  }
  getLetter(id) {
    return this.getIndex().find((l) => l.id === id) || null;
  }
  updateLetter(id, patch) {
    const list = this.getIndex();
    const i = list.findIndex((l) => l.id === id);
    if (i < 0) throw new Error('找不到這封信');
    list[i] = { ...list[i], ...patch };
    this.setIndex(list);
    return list[i];
  }

  // ---- 信紙（密文）----
  newId() {
    this.ensureDirs();
    for (let attempt = 0; attempt < 16; attempt++) {
      const id = crypto.randomBytes(8).toString('hex');
      if (!fs.existsSync(this.sealedPath(id)) && !this.getLetter(id)) return id;
    }
    throw new Error('無法產生唯一信件編號');
  }
  sealedPath(id) {
    assertValidId(id);
    return path.join(this.lettersDir, `${id}.sealed`);
  }
  writeSealed(id, sealed) {
    this._writeAtomic(this.sealedPath(id), JSON.stringify(sealed));
  }
  readSealed(id) {
    return JSON.parse(fs.readFileSync(this.sealedPath(id), 'utf8'));
  }
  reflectionPath(id) {
    assertValidId(id);
    return path.join(this.lettersDir, `${id}.reflection.sealed`);
  }
  writeReflection(id, sealed) {
    this._writeAtomic(this.reflectionPath(id), JSON.stringify(sealed));
  }
  readReflection(id) {
    try {
      return JSON.parse(fs.readFileSync(this.reflectionPath(id), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }
  removeSealed(id) {
    assertValidId(id);
    try {
      fs.unlinkSync(this.reflectionPath(id));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    try {
      fs.unlinkSync(this.sealedPath(id));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  // 更換主密碼時：一次把「信件正文（含 V1 對稱與 V2 公鑰封存）＋反思」全部解密驗證、重新加密到暫存檔，全部驗證成功後再原子替換
  reencryptAll(oldKey, newKey, newVault, decryptFn, encryptFn, opts = {}) {
    const { oldVault = null, unsealFn = null, sealFn = null } = opts;
    const decLetter = (sealed) => (unsealFn ? unsealFn(oldKey, oldVault, sealed) : decryptFn(oldKey, sealed));
    const encLetter = (plain) =>
      sealFn && newVault && newVault.sealPublicKey ? sealFn(newVault.sealPublicKey, plain) : encryptFn(newKey, plain);
    const verifyLetter = (sealed) => (unsealFn ? unsealFn(newKey, newVault, sealed) : decryptFn(newKey, sealed));

    const list = this.getIndex();
    const staged = []; // { targetPath, tmpPath }
    try {
      for (const l of list) {
        const bodyPlain = decLetter(this.readSealed(l.id));
        const bodyNext = encLetter(bodyPlain);
        if (verifyLetter(bodyNext) !== bodyPlain) throw new Error('重新加密驗證失敗');
        const bodyTarget = this.sealedPath(l.id);
        const bodyTmp = `${bodyTarget}.reenc.${process.pid}`;
        fs.writeFileSync(bodyTmp, JSON.stringify(bodyNext), { mode: 0o600 });
        staged.push({ targetPath: bodyTarget, tmpPath: bodyTmp });

        const refSealed = this.readReflection(l.id);
        if (refSealed) {
          const refPlain = decryptFn(oldKey, refSealed);
          const refNext = encryptFn(newKey, refPlain);
          if (decryptFn(newKey, refNext) !== refPlain) throw new Error('反思重新加密驗證失敗');
          const refTarget = this.reflectionPath(l.id);
          const refTmp = `${refTarget}.reenc.${process.pid}`;
          fs.writeFileSync(refTmp, JSON.stringify(refNext), { mode: 0o600 });
          staged.push({ targetPath: refTarget, tmpPath: refTmp });
        }
      }

      // 全部暫存檔寫入且驗證完成，依序原子替換
      for (const item of staged) {
        fs.renameSync(item.tmpPath, item.targetPath);
      }
      this.setVault(newVault);
    } catch (err) {
      // 清除殘留暫存檔
      for (const item of staged) {
        try {
          if (fs.existsSync(item.tmpPath)) fs.unlinkSync(item.tmpPath);
        } catch {}
      }
      throw err;
    }
  }

  addLetter({ title, epigraph, deliver_at, paper }, sealed) {
    const id = this.newId();
    this.writeSealed(id, sealed);
    const entry = {
      id,
      title: title || '',
      epigraph: epigraph || '',
      paper: paper || 'plain',
      created_at: new Date().toISOString(),
      deliver_at,
      status: 'sealed',
      delivered_at: null,
      opened_at: null,
      reflected_at: null,
      last_nagged: null,
    };
    const list = this.getIndex();
    list.push(entry);
    this.setIndex(list);
    return entry;
  }

  removeLetter(id) {
    this.removeSealed(id);
    this.setIndex(this.getIndex().filter((l) => l.id !== id));
  }
}

module.exports = { Store, DEFAULT_CONFIG, assertValidId };
