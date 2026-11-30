'use strict';

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function validateConfigPatch(patch) {
  const clean = {};
  if ('deliver_default_time' in patch) {
    if (typeof patch.deliver_default_time !== 'string' || !TIME_RE.test(patch.deliver_default_time)) {
      throw new Error('預設送達時刻格式不對（需為 HH:MM）');
    }
    clean.deliver_default_time = patch.deliver_default_time;
  }
  if ('nag_time' in patch) {
    if (typeof patch.nag_time !== 'string' || !TIME_RE.test(patch.nag_time)) {
      throw new Error('每日提醒時刻格式不對（需為 HH:MM）');
    }
    clean.nag_time = patch.nag_time;
  }
  if ('autolock_minutes' in patch) {
    const mins = Math.round(Number(patch.autolock_minutes));
    if (!Number.isFinite(mins) || mins < 1 || mins > 240) {
      throw new Error('自動上鎖時間必須介於 1 到 240 分鐘之間');
    }
    clean.autolock_minutes = mins;
  }
  if ('open_at_login' in patch) {
    clean.open_at_login = !!patch.open_at_login;
  }
  return clean;
}

function sanitizeFilename(name) {
  return String(name || '未命名信件')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .slice(0, 60) || '未命名信件';
}

module.exports = { validateConfigPatch, sanitizeFilename, TIME_RE };
