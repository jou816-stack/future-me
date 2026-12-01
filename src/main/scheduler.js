'use strict';
// 零輪詢到期排程器（事件驅動單次精準 setTimeout）：
//  - 不再使用每 30 秒定期輪詢！
//  - 只在啟動、休眠喚醒、螢幕解鎖、信件／設定變更時計算「最近一次到期或提醒時間」，設下單一休眠計時器
//  - 沒有在途或待拆封信件時，完全不設任何計時器（0 背景喚醒）
//  - 條件用 <= 而不是 ==，關機／睡眠期間錯過的信，下次檢查會一次補送

// Node/V8 setTimeout 最大安全延遲（約 24.8 天）
const MAX_TIMEOUT_MS = 2147483647;
// 到點後加 150ms 緩衝，避免時鐘誤差早醒一毫秒導致空轉
const FIRE_BUFFER_MS = 150;

function localDateKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseNagParts(hhmm) {
  const [h, m] = String(hhmm || '09:00').split(':').map(Number);
  return [Number.isFinite(h) ? h : 9, Number.isFinite(m) ? m : 0];
}

function pastTimeOfDay(now, hhmm) {
  const [h, m] = parseNagParts(hhmm);
  const t = new Date(now);
  t.setHours(h, m, 0, 0);
  return now >= t;
}

function nextNagTimestamp(now, hhmm, alreadyNaggedToday) {
  const [h, m] = parseNagParts(hhmm);
  const t = new Date(now);
  t.setHours(h, m, 0, 0);
  if (alreadyNaggedToday || now >= t) {
    t.setDate(t.getDate() + 1);
  }
  return t.getTime();
}

// 計算「下一次需要醒來檢查」的精準時間點（無待處理信件時回傳 null）
function computeNextWakeMs(list, config, now = new Date()) {
  const nowMs = now.getTime();
  const today = localDateKey(now);
  const nagTime = (config && config.nag_time) || '09:00';
  let earliest = Infinity;

  for (const letter of list || []) {
    if (!letter) continue;
    if (letter.status === 'sealed' && letter.deliver_at) {
      const ts = new Date(letter.deliver_at).getTime();
      if (!Number.isNaN(ts) && ts < earliest) earliest = ts;
    } else if (letter.status === 'delivered') {
      const ts = nextNagTimestamp(now, nagTime, letter.last_nagged === today);
      if (ts < earliest) earliest = ts;
    }
  }

  if (!Number.isFinite(earliest)) return null;
  return Math.max(0, earliest - nowMs);
}

class Scheduler {
  constructor(store, { onDeliver, onNag, onChange }) {
    this.store = store;
    this.onDeliver = onDeliver;
    this.onNag = onNag;
    this.onChange = onChange;
    this.timer = null;
    this.running = false;
  }

  start() {
    this.stop();
    this.running = true;
    this.check();
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // 信件封存／拆封／撤回／設定變更時呼叫，立即重算單一精準計時器
  refresh() {
    if (!this.running) return;
    this._scheduleNext();
  }

  _scheduleNext() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.running) return;

    let list;
    let config;
    try {
      list = this.store.getIndex();
      config = this.store.getConfig();
    } catch {
      return;
    }

    const delayMs = computeNextWakeMs(list, config, new Date());
    if (delayMs === null) return; // 沒有任何在途或未拆信件 → 零計時器

    const waitMs = Math.min(delayMs + FIRE_BUFFER_MS, MAX_TIMEOUT_MS);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.running) this.check();
    }, waitMs);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
  }

  check() {
    let list;
    try {
      list = this.store.getIndex();
    } catch (err) {
      console.error('讀取 index.json 失敗', err);
      this._scheduleNext();
      return;
    }
    const now = new Date();
    const today = localDateKey(now);
    const config = this.store.getConfig();
    let changed = false;
    const delivered = [];
    const nagged = [];

    for (const letter of list) {
      if (letter.status === 'sealed' && new Date(letter.deliver_at) <= now) {
        letter.status = 'delivered';
        letter.delivered_at = now.toISOString();
        letter.last_nagged = today;
        delivered.push(letter);
        changed = true;
      } else if (letter.status === 'delivered' && letter.last_nagged !== today && pastTimeOfDay(now, config.nag_time)) {
        letter.last_nagged = today;
        nagged.push(letter);
        changed = true;
      }
    }

    if (changed) {
      this.store.setIndex(list);
      if (this.onChange) this.onChange();
    }
    for (const l of delivered) this.onDeliver(l);
    for (const l of nagged) this.onNag(l);

    this._scheduleNext();
  }
}

module.exports = { Scheduler, computeNextWakeMs };
