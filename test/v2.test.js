'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createVault,
  createVaultAsync,
  attachSealKeyPair,
  sealWithPublicKey,
  unsealLetter,
  unlock,
  unlockAsync,
  encrypt,
  decrypt,
  wipe,
  WrongPassphraseError,
} = require('../src/main/crypto');
const { Session } = require('../src/main/session');
const { Store, assertValidId } = require('../src/main/store');
const { validateConfigPatch } = require('../src/main/validate');

async function main() {
  // 1. 驗證 unlock / unlockAsync 尊重 vault.json 內的 KDF 參數（不寫死全域）
  {
    const customParams = { N: 2 ** 14, r: 8, p: 1 };
    const { vault, key } = await createVaultAsync('old-secret-123', '自訂參數提示', customParams);
    assert.strictEqual(vault.N, 2 ** 14);
    const keySync = unlock(vault, 'old-secret-123');
    const keyAsync = await unlockAsync(vault, 'old-secret-123');
    assert.ok(key.equals(keySync));
    assert.ok(key.equals(keyAsync));
    await assert.rejects(() => unlockAsync(vault, 'wrong-pass'), WrongPassphraseError);
    wipe(key);
    wipe(keySync);
    wipe(keyAsync);
  }

  // 2. 驗證更換主密碼（reencryptAll）會連同「信件正文＋所有反思」一起重新加密！
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'future-me-v2-reenc-'));
    const store = new Store(dir);
    store.ensureDirs();
    const oldCreated = createVault('first-pass-01', '提示一', { N: 2 ** 14, r: 8, p: 1 });
    store.setVault(oldCreated.vault);

    const body1 = '親愛的三年後的我，這是第一封信。';
    const ref1 = '三年後的我讀完流淚了，謝謝當時的自己。';
    const body2 = '第二封還沒拆封的信，沒有反思。';

    const l1 = store.addLetter({ title: '信一', epigraph: '引言一', deliver_at: '2026-01-01T09:00:00Z', paper: 'night' }, encrypt(oldCreated.key, body1));
    assert.strictEqual(l1.id.length, 16, 'V2 新信件 ID 應為 16 碼 hex');
    store.updateLetter(l1.id, { status: 'opened', opened_at: '2026-01-02T09:00:00Z' });
    store.writeReflection(l1.id, encrypt(oldCreated.key, ref1));

    const l2 = store.addLetter({ title: '信二', epigraph: '', deliver_at: '2028-01-01T09:00:00Z', paper: 'plain' }, encrypt(oldCreated.key, body2));

    // 執行更換主密碼
    const newCreated = await createVaultAsync('second-pass-99', '提示二', { N: 2 ** 14, r: 8, p: 1 });
    store.reencryptAll(oldCreated.key, newCreated.key, newCreated.vault, decrypt, encrypt);

    // 舊金鑰不可再解開信件或反思
    assert.throws(() => decrypt(oldCreated.key, store.readSealed(l1.id)), WrongPassphraseError);
    assert.throws(() => decrypt(oldCreated.key, store.readReflection(l1.id)), WrongPassphraseError);
    assert.throws(() => unlock(store.getVault(), 'first-pass-01'), WrongPassphraseError);

    // 新金鑰必須能同時解開所有信件與反思！
    const unlockedNew = await unlockAsync(store.getVault(), 'second-pass-99');
    assert.strictEqual(decrypt(unlockedNew, store.readSealed(l1.id)), body1);
    assert.strictEqual(decrypt(unlockedNew, store.readReflection(l1.id)), ref1);
    assert.strictEqual(decrypt(unlockedNew, store.readSealed(l2.id)), body2);
    assert.strictEqual(store.readReflection(l2.id), null);

    // 沒有殘留暫存檔
    const leftover = fs.readdirSync(store.lettersDir).filter((f) => f.includes('.tmp') || f.includes('.reenc'));
    assert.strictEqual(leftover.length, 0, '不應有殘留暫存檔');

    wipe(oldCreated.key);
    wipe(newCreated.key);
    wipe(unlockedNew);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3. 驗證 ID 安全防路徑穿越（同時相容 V1 6碼與 V2 16碼）
  {
    assert.doesNotThrow(() => assertValidId('a1b2c3'));
    assert.doesNotThrow(() => assertValidId('0123456789abcdef'));
    assert.throws(() => assertValidId('../vault'));
    assert.throws(() => assertValidId('a/b'));
    assert.throws(() => assertValidId(''));
  }

  // 4. 驗證 config:set 參數嚴格校驗
  {
    assert.deepStrictEqual(
      validateConfigPatch({ deliver_default_time: '08:30', nag_time: '21:15', autolock_minutes: 30, open_at_login: false }),
      { deliver_default_time: '08:30', nag_time: '21:15', autolock_minutes: 30, open_at_login: false }
    );
    assert.throws(() => validateConfigPatch({ deliver_default_time: '25:00' }));
    assert.throws(() => validateConfigPatch({ nag_time: 'invalid' }));
    assert.throws(() => validateConfigPatch({ autolock_minutes: 0 }));
    assert.throws(() => validateConfigPatch({ autolock_minutes: 999 }));
  }

  // 5. 驗證月底月份進位夾緊邏輯（與前端 addMonthsClamped 相同演算法）
  {
    const addMonthsClamped = (baseDate, months, hour, minute) => {
      const year = baseDate.getFullYear();
      const monthIndex = baseDate.getMonth() + months;
      const targetYear = year + Math.floor(monthIndex / 12);
      const targetMonth = ((monthIndex % 12) + 12) % 12;
      const lastDay = new Date(targetYear, targetMonth + 1, 0).getDate();
      const clampedDay = Math.min(baseDate.getDate(), lastDay);
      return new Date(targetYear, targetMonth, clampedDay, hour, minute, 0, 0);
    };
    const d1 = addMonthsClamped(new Date(2026, 7, 31), 6, 9, 0); // 2026-08-31 + 6m -> 2027-02-28
    assert.strictEqual(d1.getFullYear(), 2027);
    assert.strictEqual(d1.getMonth(), 1);
    assert.strictEqual(d1.getDate(), 28);

    const d2 = addMonthsClamped(new Date(2027, 7, 31), 6, 9, 0); // 2027-08-31 + 6m -> 2028-02-29 (閏年)
    assert.strictEqual(d2.getFullYear(), 2028);
    assert.strictEqual(d2.getMonth(), 1);
    assert.strictEqual(d2.getDate(), 29);
  }

  // 6. 驗證「封存免輸密碼」：X25519 公鑰封存 + 鎖定狀態封存 + 舊版 V1 自動升級 + 更換密碼混合重加密
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'future-me-v2-pubseal-'));
    const store = new Store(dir);
    store.ensureDirs();

    // (a) 模擬舊版 V1 vault（沒有 sealPublicKey / sealedPrivateKey）與一封舊版對稱加密信
    const baseCreated = await createVaultAsync('legacy-pass-1', '舊版提示', { N: 2 ** 14, r: 8, p: 1 });
    const legacyVault = { ...baseCreated.vault };
    delete legacyVault.sealPublicKey;
    delete legacyVault.sealedPrivateKey;
    legacyVault.version = 1;
    store.setVault(legacyVault);

    const legacyBody = '這是一封 V1 時代的對稱加密舊信。';
    const legacyRef = '這是一段舊反思。';
    const lOld = store.addLetter(
      { title: '舊信', epigraph: '', deliver_at: '2026-01-01T00:00:00Z', paper: 'lined' },
      encrypt(baseCreated.key, legacyBody)
    );
    store.writeReflection(lOld.id, encrypt(baseCreated.key, legacyRef));
    wipe(baseCreated.key);

    // (b) 透過 Session 首次解鎖 → 自動補上 X25519 公私鑰，且上鎖後仍可免密碼封存！
    const session = new Session(store);
    await session.unlockAsync('legacy-pass-1');
    const upgradedVault = store.getVault();
    assert.ok(upgradedVault.sealPublicKey, '首次解鎖應自動升級補上 sealPublicKey');
    assert.ok(upgradedVault.sealedPrivateKey, '首次解鎖應自動升級補上 sealedPrivateKey');

    // 上鎖（清除主金鑰，模擬剛打開 App 未輸入密碼的狀態）
    session.lock();
    assert.strictEqual(session.isUnlocked(), false);

    // 免密碼封存一封新信！
    const newBody = '免輸入密碼也能用 X25519 + AES-256-GCM 安心封存這封信！';
    const sealedV2 = sealWithPublicKey(store.getVault().sealPublicKey, newBody);
    assert.strictEqual(sealedV2.v, 2);
    assert.strictEqual(sealedV2.alg, 'x25519-aes-256-gcm');
    assert.ok(!JSON.stringify(sealedV2).includes('安心封存'), '密文中不可含明文');
    const lNew = store.addLetter(
      { title: '免密碼新信', epigraph: '', deliver_at: '2029-12-01T01:00:00Z', paper: 'washi' },
      sealedV2
    );

    // 錯誤密碼 / 竄改密文都不能解開
    const wrongKey = (await createVaultAsync('wrong-pass-99', '錯提示', { N: 2 ** 14, r: 8, p: 1 })).key;
    assert.throws(() => unsealLetter(wrongKey, store.getVault(), sealedV2), WrongPassphraseError);
    assert.throws(
      () => unsealLetter(wrongKey, store.getVault(), { ...sealedV2, data: 'AAAA' }),
      WrongPassphraseError
    );
    wipe(wrongKey);

    // 正確密碼解鎖 → V1 舊信與 V2 免密碼新信都能完美解開！
    const goodKey = await unlockAsync(store.getVault(), 'legacy-pass-1');
    assert.strictEqual(unsealLetter(goodKey, store.getVault(), store.readSealed(lOld.id)), legacyBody);
    assert.strictEqual(unsealLetter(goodKey, store.getVault(), store.readSealed(lNew.id)), newBody);

    // (c) 更換主密碼：同時把 V1 舊信、V2 新信與反思全部安全轉換到新密碼＋新公私鑰
    const oldVaultSnap = store.getVault();
    const rotated = await createVaultAsync('brand-new-pass-2', '新提示', { N: 2 ** 14, r: 8, p: 1 });
    assert.notStrictEqual(rotated.vault.sealPublicKey, oldVaultSnap.sealPublicKey, '換密碼應輪換新公私鑰');
    store.reencryptAll(goodKey, rotated.key, rotated.vault, decrypt, encrypt, {
      oldVault: oldVaultSnap,
      unsealFn: unsealLetter,
      sealFn: sealWithPublicKey,
    });

    // 舊金鑰不可再解開任何一封信
    assert.throws(() => unsealLetter(goodKey, oldVaultSnap, store.readSealed(lOld.id)), WrongPassphraseError);
    assert.throws(() => unsealLetter(goodKey, oldVaultSnap, store.readSealed(lNew.id)), WrongPassphraseError);

    // 新金鑰能解開全部信件與反思
    const freshVault = store.getVault();
    assert.strictEqual(unsealLetter(rotated.key, freshVault, store.readSealed(lOld.id)), legacyBody);
    assert.strictEqual(unsealLetter(rotated.key, freshVault, store.readSealed(lNew.id)), newBody);
    assert.strictEqual(decrypt(rotated.key, store.readReflection(lOld.id)), legacyRef);

    wipe(goodKey);
    wipe(rotated.key);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('v2 security, passwordless sealing, re-encryption & validation: all tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
