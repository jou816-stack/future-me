'use strict';
// 加密核心：scrypt 派生金鑰 + AES-256-GCM
// 全部使用 Node 內建 crypto，不依賴任何外部指令或套件。
const crypto = require('crypto');

const CANARY_TEXT = 'future-letter-ok';
const KDF_PARAMS = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const KEY_LEN = 32;
const IV_LEN = 12;

class WrongPassphraseError extends Error {
  constructor() {
    super('密碼不對');
    this.name = 'WrongPassphraseError';
  }
}

function resolveKdfParams(vaultOrParams) {
  const N = Number(vaultOrParams && vaultOrParams.N) || KDF_PARAMS.N;
  const r = Number(vaultOrParams && vaultOrParams.r) || KDF_PARAMS.r;
  const p = Number(vaultOrParams && vaultOrParams.p) || KDF_PARAMS.p;
  const maxmem = Math.max(KDF_PARAMS.maxmem, 128 * r * N * 2);
  return { N, r, p, maxmem };
}

function deriveKey(passphrase, saltB64, params) {
  const salt = Buffer.from(saltB64, 'base64');
  return crypto.scryptSync(Buffer.from(passphrase, 'utf8'), salt, KEY_LEN, resolveKdfParams(params));
}

function deriveKeyAsync(passphrase, saltB64, params) {
  const salt = Buffer.from(saltB64, 'base64');
  const kdf = resolveKdfParams(params);
  return new Promise((resolve, reject) => {
    crypto.scrypt(Buffer.from(passphrase, 'utf8'), salt, KEY_LEN, kdf, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

function encrypt(key, plaintext) {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString('base64'), tag: tag.toString('base64'), data: data.toString('base64') };
}

function decrypt(key, sealed) {
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
    const out = Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]);
    return out.toString('utf8');
  } catch (err) {
    // GCM 驗證失敗 = 金鑰錯或檔案被動過
    throw new WrongPassphraseError();
  }
}

function buildVaultObject(salt, key, hint, params = KDF_PARAMS) {
  const kdf = resolveKdfParams(params);
  const canary = encrypt(key, CANARY_TEXT);
  return {
    vault: { version: 1, kdf: 'scrypt', salt, N: kdf.N, r: kdf.r, p: kdf.p, canary, hint },
    key,
  };
}

// 建立新的 vault（首次設定）
function createVault(passphrase, hint, params = KDF_PARAMS) {
  const salt = crypto.randomBytes(16).toString('base64');
  const key = deriveKey(passphrase, salt, params);
  return buildVaultObject(salt, key, hint, params);
}

async function createVaultAsync(passphrase, hint, params = KDF_PARAMS) {
  const salt = crypto.randomBytes(16).toString('base64');
  const key = await deriveKeyAsync(passphrase, salt, params);
  return buildVaultObject(salt, key, hint, params);
}

// 用 vault 驗證密碼，尊重 vault.json 裡記錄的 KDF 參數
function unlock(vault, passphrase) {
  const key = deriveKey(passphrase, vault.salt, vault);
  try {
    const text = decrypt(key, vault.canary);
    if (text !== CANARY_TEXT) throw new WrongPassphraseError();
    return key;
  } catch (err) {
    wipe(key);
    throw err;
  }
}

async function unlockAsync(vault, passphrase) {
  const key = await deriveKeyAsync(passphrase, vault.salt, vault);
  try {
    const text = decrypt(key, vault.canary);
    if (text !== CANARY_TEXT) throw new WrongPassphraseError();
    return key;
  } catch (err) {
    wipe(key);
    throw err;
  }
}

function wipe(buf) {
  if (Buffer.isBuffer(buf)) buf.fill(0);
}

module.exports = {
  createVault,
  createVaultAsync,
  unlock,
  unlockAsync,
  deriveKey,
  deriveKeyAsync,
  encrypt,
  decrypt,
  wipe,
  WrongPassphraseError,
  CANARY_TEXT,
  KDF_PARAMS,
};
