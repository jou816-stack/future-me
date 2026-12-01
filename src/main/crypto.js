'use strict';
// 加密核心：
//  - 主密碼驗證：scrypt 派生金鑰 + AES-256-GCM
//  - 寫信免密碼封存：X25519 臨時金鑰協商（ECDH）+ HKDF-SHA256 + AES-256-GCM
//    （公鑰明文存於 vault.json，任何人只靠公鑰即可上鎖封存；私鑰由主密碼加密保護，唯獨輸入主密碼才能拆封閱讀）
//  - 100% 向下相容 V1 / V2.0 對稱加密信件與反思檔
// 全部使用 Node 內建 crypto，不依賴任何外部指令或套件。
const crypto = require('crypto');

const CANARY_TEXT = 'future-letter-ok';
const KDF_PARAMS = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const KEY_LEN = 32;
const IV_LEN = 12;
const SEAL_INFO = Buffer.from('future-me-seal-v2', 'utf8');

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

// 產生 X25519 公私鑰對：公鑰明文放 vault.json 供免密碼封存；私鑰用主密碼金鑰加密存放
function attachSealKeyPair(vault, key) {
  if (vault && vault.sealPublicKey && vault.sealedPrivateKey) return vault;
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  try {
    const sealedPrivateKey = encrypt(key, privateKey.toString('base64'));
    return {
      ...vault,
      version: 2,
      sealPublicKey: publicKey.toString('base64'),
      sealedPrivateKey,
    };
  } finally {
    wipe(privateKey);
  }
}

// 免密碼封存：僅使用 vault.sealPublicKey（X25519 一次性金鑰協商 + HKDF-SHA256 + AES-256-GCM）
function sealWithPublicKey(publicKeyB64, plaintext) {
  const recipientPub = crypto.createPublicKey({
    key: Buffer.from(publicKeyB64, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const eph = crypto.generateKeyPairSync('x25519');
  const epkDer = eph.publicKey.export({ type: 'spki', format: 'der' });
  let shared = null;
  let oneTimeKey = null;
  try {
    shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: recipientPub });
    oneTimeKey = Buffer.from(crypto.hkdfSync('sha256', shared, epkDer, SEAL_INFO, KEY_LEN));
    const enc = encrypt(oneTimeKey, plaintext);
    return {
      v: 2,
      alg: 'x25519-aes-256-gcm',
      epk: epkDer.toString('base64'),
      iv: enc.iv,
      tag: enc.tag,
      data: enc.data,
    };
  } finally {
    wipe(shared);
    wipe(oneTimeKey);
  }
}

// 拆封解密：自動相容 V1/V2.0 對稱密文 與 V2.2+ 非對稱公鑰封存密文
function unsealLetter(masterKey, vault, sealed) {
  if (!sealed || sealed.v !== 2) {
    return decrypt(masterKey, sealed);
  }
  if (!vault || !vault.sealedPrivateKey) {
    throw new WrongPassphraseError();
  }
  let privDer = null;
  let shared = null;
  let oneTimeKey = null;
  try {
    const privB64 = decrypt(masterKey, vault.sealedPrivateKey);
    privDer = Buffer.from(privB64, 'base64');
    const recipientPriv = crypto.createPrivateKey({ key: privDer, format: 'der', type: 'pkcs8' });
    const epkDer = Buffer.from(sealed.epk, 'base64');
    const ephPub = crypto.createPublicKey({ key: epkDer, format: 'der', type: 'spki' });
    shared = crypto.diffieHellman({ privateKey: recipientPriv, publicKey: ephPub });
    oneTimeKey = Buffer.from(crypto.hkdfSync('sha256', shared, epkDer, SEAL_INFO, KEY_LEN));
    return decrypt(oneTimeKey, sealed);
  } catch (err) {
    if (err instanceof WrongPassphraseError) throw err;
    throw new WrongPassphraseError();
  } finally {
    wipe(privDer);
    wipe(shared);
    wipe(oneTimeKey);
  }
}

function buildVaultObject(salt, key, hint, params = KDF_PARAMS) {
  const kdf = resolveKdfParams(params);
  const canary = encrypt(key, CANARY_TEXT);
  const base = { version: 2, kdf: 'scrypt', salt, N: kdf.N, r: kdf.r, p: kdf.p, canary, hint };
  return {
    vault: attachSealKeyPair(base, key),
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
  attachSealKeyPair,
  sealWithPublicKey,
  unsealLetter,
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
