'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createVault,
  createVaultAsync,
  unlock,
  unlockAsync,
  encrypt,
  decrypt,
  wipe,
  WrongPassphraseError,
} = require('../src/main/crypto');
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

  console.log('v2 security, re-encryption & validation: all tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
