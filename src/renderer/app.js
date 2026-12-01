'use strict';
/* global api */

const $ = (sel) => document.querySelector(sel);
const params = new URLSearchParams(location.search);
const ROUTE = { view: params.get('view') || 'main', id: params.get('id') };
const isDeliveryWindow = ROUTE.view === 'open';

let state = null;
let currentView = null;
let composeDirty = false;
let reflectionDirty = false;
let inboxQuery = '';

// ---------- 小工具 ----------
const pad = (n) => String(n).padStart(2, '0');
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
function fmtDate(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}
function fmtDateTime(iso) {
  const d = new Date(iso);
  return `${fmtDate(iso)}（${WEEK[d.getDay()]}）${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fmtRelative(iso) {
  const ms = new Date(iso) - Date.now();
  const days = Math.round(ms / 86400000);
  if (days > 365) return `還有約 ${(days / 365).toFixed(1)} 年`;
  if (days > 30) return `還有約 ${Math.round(days / 30)} 個月`;
  if (days >= 1) return `還有 ${days} 天`;
  if (ms > 0) return `今天`;
  return '';
}
function toLocalInput(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
// V2: 月底不溢位（例如 8/31 + 6 個月 → 2/28 或 2/29，而不是 3/3）
function addMonthsClamped(baseDate, months, hour, minute) {
  const year = baseDate.getFullYear();
  const monthIndex = baseDate.getMonth() + months;
  const targetYear = year + Math.floor(monthIndex / 12);
  const targetMonth = ((monthIndex % 12) + 12) % 12;
  const lastDay = new Date(targetYear, targetMonth + 1, 0).getDate();
  const clampedDay = Math.min(baseDate.getDate(), lastDay);
  return new Date(targetYear, targetMonth, clampedDay, hour, minute, 0, 0);
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
let toastTimer = null;
function toast(msg, ms = 2800) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}
function showError(el, msg) {
  el.textContent = msg || '';
  el.hidden = !msg;
}

// V2: 統一按鈕忙碌鎖定，防止連點重複送出
async function withBusy(btn, busyLabel, fn) {
  if (!btn) return fn();
  if (btn.disabled) return null;
  const orig = btn.textContent;
  btn.disabled = true;
  if (busyLabel) btn.textContent = busyLabel;
  try {
    return await fn();
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

async function call(fn) {
  const res = await fn();
  if (!res.ok) {
    const err = new Error(res.message);
    err.code = res.code;
    throw err;
  }
  return res.data;
}

function syncDirtyFlag() {
  api.setDirty(!!(composeDirty || reflectionDirty));
}

async function refreshState() {
  state = await call(() => api.getState());
  $('#lock-state').textContent = state.unlocked ? '🔓 已解鎖' : '🔒 已上鎖';
  return state;
}

// ---------- 密碼對話框 ----------
function askPassphrase(title = '輸入主密碼') {
  return new Promise((resolve) => {
    const modal = $('#pw-modal');
    const input = $('#pw-modal-input');
    const errEl = $('#pw-modal-error');
    const submitBtn = $('#pw-modal-submit');
    $('#pw-modal-title').textContent = title;
    $('#pw-modal-hint').textContent = state.hint || '（沒有提示）';
    showError(errEl, '');
    input.value = '';
    modal.hidden = false;
    setTimeout(() => input.focus(), 30);

    const cleanup = () => {
      modal.hidden = true;
      $('#pw-modal-form').onsubmit = null;
      $('#pw-modal-cancel').onclick = null;
      input.value = '';
    };
    $('#pw-modal-cancel').onclick = () => {
      cleanup();
      resolve(false);
    };
    $('#pw-modal-form').onsubmit = async (e) => {
      e.preventDefault();
      const pass = input.value;
      if (!pass || submitBtn.disabled) return;
      await withBusy(submitBtn, '解鎖中…', async () => {
        try {
          await call(() => api.unlock(pass));
          cleanup();
          await refreshState();
          resolve(true);
        } catch (err) {
          showError(errEl, err.code === 'WRONG_PASSPHRASE' ? '密碼不對，再試一次。' : err.message);
          input.select();
        }
      });
    };
  });
}

// 需要金鑰的操作：先確定已解鎖，鎖住就跳密碼框
async function withUnlock(fn) {
  await refreshState();
  if (!state.unlocked) {
    const ok = await askPassphrase();
    if (!ok) return null;
  }
  try {
    return await fn();
  } catch (err) {
    if (err.code === 'LOCKED') {
      const ok = await askPassphrase();
      if (!ok) return null;
      return await fn();
    }
    throw err;
  }
}

function confirmDialog(title, text) {
  return new Promise((resolve) => {
    const modal = $('#confirm-modal');
    $('#confirm-title').textContent = title;
    $('#confirm-text').textContent = text;
    modal.hidden = false;
    const done = (v) => {
      modal.hidden = true;
      $('#confirm-ok').onclick = null;
      $('#confirm-cancel').onclick = null;
      resolve(v);
    };
    $('#confirm-ok').onclick = () => done(true);
    $('#confirm-cancel').onclick = () => done(false);
  });
}

// ---------- V2: 7 款信紙風格（含素面、海風晴空、月光和紙直選）----------
const PAPERS = [
  { id: 'plain', name: '素面' },
  { id: 'lined', name: '橫線信紙' },
  { id: 'night', name: '夜空' },
  { id: 'sakura', name: '櫻花' },
  { id: 'vintage', name: '舊信箋' },
  { id: 'ocean', name: '海風晴空' },
  { id: 'washi', name: '月光和紙' },
];
let currentPaper = 'lined';

function applySheet(el, id) {
  for (const p of PAPERS) el.classList.remove(`sheet-${p.id}`);
  const valid = PAPERS.some((p) => p.id === id) ? id : 'plain';
  el.classList.add(`sheet-${valid}`);
}

function pickRandomPaper(exclude) {
  const pool = PAPERS.filter((p) => p.id !== 'plain' && p.id !== exclude);
  return pool[Math.floor(Math.random() * pool.length)].id;
}

function renderPaperPicker() {
  const root = $('#c-paper-picker');
  if (!root) return;
  root.innerHTML = '';
  for (const p of PAPERS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `paper-swatch${p.id === currentPaper ? ' active' : ''}`;
    btn.dataset.paper = p.id;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(p.id === currentPaper));
    btn.innerHTML = `<span class="dot dot-${p.id}"></span><span>${escapeHtml(p.name)}</span>`;
    btn.onclick = () => setComposePaper(p.id);
    root.appendChild(btn);
  }
}

function setComposePaper(id) {
  currentPaper = PAPERS.some((p) => p.id === id) ? id : 'plain';
  applySheet($('#c-body'), currentPaper);
  renderPaperPicker();
}

// ---------- 畫面切換 ----------
function showView(name) {
  for (const v of document.querySelectorAll('.view')) v.hidden = true;
  $(`#view-${name}`).hidden = false;
  document.body.classList.toggle('bg-inbox', name === 'inbox');
  for (const b of document.querySelectorAll('.nav-btn')) b.classList.toggle('active', b.dataset.nav === name);
  currentView = name;
  $('#app').scrollTop = 0;
  if (name === 'inbox') renderInbox();
  if (name === 'settings') renderSettings();
  if (name === 'compose') initCompose();
}

// ---------- 首次設定 ----------
$('#setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('#setup-error');
  const p1 = $('#setup-pass').value;
  const p2 = $('#setup-pass2').value;
  if (p1 !== p2) return showError(errEl, '兩次輸入的密碼不一樣。');
  await withBusy($('#setup-submit'), '建立加密信箱…', async () => {
    try {
      await call(() => api.setupVault({ passphrase: p1, hint: $('#setup-hint').value, openAtLogin: $('#setup-login').checked }));
      $('#setup-pass').value = $('#setup-pass2').value = '';
      showError(errEl, '');
      await refreshState();
      $('#nav').hidden = false;
      toast('主密碼設好了。記得你的提示。');
      showView('compose');
    } catch (err) {
      showError(errEl, err.message);
    }
  });
});

// ---------- 信箱 ----------
async function renderInbox() {
  const allList = await call(() => api.listLetters());
  const searchEl = $('#inbox-search');
  searchEl.hidden = allList.length < 2;

  const q = inboxQuery.trim().toLowerCase();
  const list = q
    ? allList.filter((l) => (l.title || '').toLowerCase().includes(q) || (l.epigraph || '').toLowerCase().includes(q))
    : allList;

  const pending = list.filter((l) => l.status === 'delivered').sort((a, b) => a.deliver_at.localeCompare(b.deliver_at));
  const sealed = list.filter((l) => l.status === 'sealed').sort((a, b) => a.deliver_at.localeCompare(b.deliver_at));
  const opened = list.filter((l) => l.status === 'opened').sort((a, b) => (b.opened_at || '').localeCompare(a.opened_at || ''));

  $('#inbox-empty').hidden = allList.length > 0;
  $('#inbox-no-match').hidden = !(allList.length > 0 && list.length === 0);

  const root = $('#inbox-sections');
  root.innerHTML = '';

  const section = (title, items, render) => {
    if (!items.length) return;
    const h = document.createElement('div');
    h.className = 'section-title';
    h.textContent = title;
    root.appendChild(h);
    for (const l of items) root.appendChild(render(l));
  };

  const card = (l, cls) => {
    const el = document.createElement('div');
    el.className = `letter-card ${cls}`;
    el.innerHTML = `
      <span class="seal"></span>
      <div class="info">
        <div class="title">${escapeHtml(l.title || '（未命名）')}</div>
        ${l.epigraph ? `<div class="epi">${escapeHtml(l.epigraph)}</div>` : ''}
        <div class="meta"></div>
      </div>
      <div class="actions"></div>`;
    return { el, meta: el.querySelector('.meta'), actions: el.querySelector('.actions') };
  };

  section(`待拆封 · ${pending.length}`, pending, (l) => {
    const c = card(l, 'pending');
    c.meta.textContent = `寫於 ${fmtDate(l.created_at)} · 已於 ${fmtDateTime(l.delivered_at)} 送達`;
    const b = document.createElement('button');
    b.className = 'primary';
    b.textContent = '拆開';
    b.onclick = () => openLetterView(l.id);
    c.actions.appendChild(b);
    return c.el;
  });

  section(`在途 · ${sealed.length}`, sealed, (l) => {
    const c = card(l, 'sealed');
    c.meta.textContent = `寫於 ${fmtDate(l.created_at)} · 將於 ${fmtDateTime(l.deliver_at)} 送達 · ${fmtRelative(l.deliver_at)}`;
    const b = document.createElement('button');
    b.className = 'link';
    b.textContent = '撤回';
    b.onclick = async () => {
      const yes = await confirmDialog('撤回這封信？', '信會被永久刪除，沒辦法再讀到。');
      if (!yes) return;
      const r = await withUnlock(() => call(() => api.cancelLetter(l.id)));
      if (r) {
        toast('已撤回。');
        renderInbox();
      }
    };
    c.actions.appendChild(b);
    return c.el;
  });

  section(`已拆封 · ${opened.length}`, opened, (l) => {
    const c = card(l, 'opened');
    c.meta.textContent = `寫於 ${fmtDate(l.created_at)} · 拆封於 ${fmtDateTime(l.opened_at)}${l.reflected_at ? ' · 已寫反思' : ''}`;
    const b = document.createElement('button');
    b.className = 'secondary';
    b.textContent = '再讀一次';
    b.onclick = () => openLetterView(l.id);
    c.actions.appendChild(b);
    return c.el;
  });
}
$('#inbox-compose').addEventListener('click', () => showView('compose'));
$('#inbox-search').addEventListener('input', (e) => {
  inboxQuery = e.target.value;
  renderInbox();
});

// ---------- 寫信 ----------
let composeInited = false;
function defaultTimeParts() {
  const [h, m] = String((state && state.config && state.config.deliver_default_time) || '09:00').split(':').map(Number);
  return [Number.isFinite(h) ? h : 9, Number.isFinite(m) ? m : 0];
}
function setPreset(months) {
  const [h, m] = defaultTimeParts();
  const d = addMonthsClamped(new Date(), months, h, m);
  $('#c-when').value = toLocalInput(d);
  updateWhenHint();
}
function updateWhenHint() {
  const v = $('#c-when').value;
  const el = $('#c-when-hint');
  if (!v) return (el.textContent = '');
  const d = new Date(v);
  el.textContent = Number.isNaN(d.getTime()) ? '' : `${fmtDateTime(d.toISOString())} · ${fmtRelative(d.toISOString()) || '這個時間已經過了'}`;
}
function setComposeDirty(v) {
  composeDirty = v;
  syncDirtyFlag();
}
function initCompose() {
  const min = new Date();
  min.setMinutes(min.getMinutes() + 1);
  $('#c-when').min = toLocalInput(min);
  if (!$('#c-body').value.trim() && !composeInited) setComposePaper(pickRandomPaper());
  else renderPaperPicker();
  if (!composeInited) {
    composeInited = true;
    setPreset(12);
    for (const b of document.querySelectorAll('.presets button')) b.addEventListener('click', () => setPreset(Number(b.dataset.months)));
    $('#c-when').addEventListener('input', updateWhenHint);
    const body = $('#c-body');
    const count = () => ($('#c-count').textContent = body.value.length ? `${body.value.length} 字` : '');
    for (const id of ['#c-body', '#c-title', '#c-epigraph']) {
      $(id).addEventListener('input', () => {
        setComposeDirty(!!(body.value.trim() || $('#c-title').value || $('#c-epigraph').value));
        count();
      });
    }
    body.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') $('#compose-form').requestSubmit();
    });
  }
  setTimeout(() => $('#c-body').focus(), 50);
}
$('#compose-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const when = new Date($('#c-when').value);
  if (Number.isNaN(when.getTime())) return toast('請選一個送達時間。');
  if (when <= new Date()) return toast('送達時間要在未來。');
  const body = $('#c-body').value;
  if (!body.trim()) return toast('信還是空的。');
  const payload = { title: $('#c-title').value.trim(), epigraph: $('#c-epigraph').value.trim(), deliver_at: when.toISOString(), body, paper: currentPaper };
  await withBusy($('#c-submit'), '加密封存中…', async () => {
    try {
      // 免密碼封存：直接用公鑰加密封存（只有從舊版剛升級、從未解鎖過時才需驗證一次主密碼）
      let entry;
      try {
        entry = await call(() => api.sealLetter(payload));
      } catch (err) {
        if (err.code === 'LOCKED') {
          const ok = await askPassphrase('首次啟用「封存免輸密碼」，請先驗證一次主密碼');
          if (!ok) return;
          entry = await call(() => api.sealLetter(payload));
        } else {
          throw err;
        }
      }
      if (!entry) return;
      $('#c-body').value = '';
      $('#c-title').value = '';
      $('#c-epigraph').value = '';
      $('#c-count').textContent = '';
      setComposeDirty(false);
      setPreset(12);
      setComposePaper(pickRandomPaper(currentPaper));
      toast(`已封存，將於 ${fmtDateTime(entry.deliver_at)} 送達。`, 4000);
      showView('inbox');
    } catch (err) {
      toast(err.message);
    }
  });
});

// ---------- 拆信 ----------
let openId = null;
function clearOpenPaperFromScreen() {
  $('#p-body').textContent = '';
  $('#r-text').textContent = '';
  $('#r-input').value = '';
  reflectionDirty = false;
  syncDirtyFlag();
  $('#reflection').hidden = true;
  $('#reflection-edit').hidden = true;
  $('#o-actions').hidden = false;
  $('#paper').hidden = true;
  $('#paper').classList.remove('unfolding');
  $('#envelope').classList.remove('unsealing');
  $('#envelope').hidden = false;
}

async function openLetterView(id) {
  openId = id;
  const list = await call(() => api.listLetters());
  const l = list.find((x) => x.id === id);
  if (!l) return toast('找不到這封信。');
  $('#o-created').textContent = fmtDate(l.created_at);
  $('#o-title').textContent = l.title || '（未命名）';
  $('#o-epigraph').textContent = l.epigraph || '';
  $('#o-epigraph').hidden = !l.epigraph;
  $('#o-deliver').textContent = fmtDateTime(l.deliver_at);
  $('#o-unseal').textContent = l.status === 'opened' ? '再讀一次' : '拆開信紙';
  showError($('#o-error'), '');
  clearOpenPaperFromScreen();
  showView('open');
}

$('#o-unseal').addEventListener('click', async () => {
  await withBusy($('#o-unseal'), '解開中…', async () => {
    try {
      const r = await withUnlock(() => call(() => api.openLetter(openId)));
      if (!r) return;
      $('#p-created').textContent = fmtDate(r.letter.created_at);
      $('#p-created-full').textContent = fmtDateTime(r.letter.created_at);
      $('#p-opened').textContent = fmtDateTime(r.letter.opened_at);
      $('#p-title').textContent = r.letter.title || '';
      $('#p-title').hidden = !r.letter.title;
      $('#p-body').textContent = r.body;
      applySheet($('#paper'), r.letter.paper || 'plain');
      renderReflection(r.letter, r.reflection);

      // V2: 火漆印開啟＋信紙展開儀式感動畫
      const env = $('#envelope');
      env.classList.add('unsealing');
      await new Promise((res) => setTimeout(res, 380));
      env.hidden = true;
      env.classList.remove('unsealing');

      const paper = $('#paper');
      paper.hidden = false;
      paper.classList.remove('unfolding');
      void paper.offsetWidth;
      paper.classList.add('unfolding');
      window.scrollTo(0, 0);
    } catch (err) {
      showError($('#o-error'), err.message);
    }
  });
});

function leaveLetter() {
  clearOpenPaperFromScreen();
  if (isDeliveryWindow) api.closeWindow();
  else showView('inbox');
}

function renderReflection(letter, text) {
  const has = !!(text && text.trim());
  $('#reflection').hidden = !has;
  $('#reflection-edit').hidden = true;
  $('#o-actions').hidden = false;
  reflectionDirty = false;
  syncDirtyFlag();
  if (has) {
    $('#r-text').textContent = text;
    $('#r-date').textContent = letter.reflected_at ? fmtDate(letter.reflected_at) : '';
  }
  $('#o-reflect').textContent = has ? '再寫一點' : '寫下反思';
}
$('#o-done').addEventListener('click', leaveLetter);

// V2: 匯出紀念 PDF
$('#o-export-pdf').addEventListener('click', async () => {
  await withBusy($('#o-export-pdf'), '匯出中…', async () => {
    try {
      const file = await withUnlock(() => call(() => api.exportLetterPdf(openId)));
      if (file) toast(`已匯出 PDF 到 ${file}`, 4500);
    } catch (err) {
      toast(err.message, 4500);
    }
  });
});

// 寫下反思：加密存在信的旁邊，並追蹤未存檔草稿防誤關
$('#o-reflect').addEventListener('click', () => {
  $('#r-input').value = $('#reflection').hidden ? '' : $('#r-text').textContent;
  $('#reflection-edit').hidden = false;
  $('#o-actions').hidden = true;
  setTimeout(() => $('#r-input').focus(), 30);
});
$('#r-input').addEventListener('input', () => {
  const orig = $('#reflection').hidden ? '' : $('#r-text').textContent;
  reflectionDirty = $('#r-input').value !== orig && !!$('#r-input').value.trim();
  syncDirtyFlag();
});
$('#r-cancel').addEventListener('click', () => {
  $('#reflection-edit').hidden = true;
  $('#o-actions').hidden = false;
  $('#r-input').value = '';
  reflectionDirty = false;
  syncDirtyFlag();
});
$('#r-save').addEventListener('click', async () => {
  const text = $('#r-input').value;
  if (!text.trim()) return toast('還沒寫東西。');
  await withBusy($('#r-save'), '加密儲存中…', async () => {
    try {
      const letter = await withUnlock(() => call(() => api.reflectLetter(openId, text)));
      if (!letter) return;
      renderReflection(letter, text);
      $('#r-input').value = '';
      toast('反思已存下，跟信放在一起。');
    } catch (err) {
      toast(err.message);
    }
  });
});

// 刪除：信與反思一起永久刪除
$('#o-delete').addEventListener('click', async () => {
  const yes = await confirmDialog('刪除這封信？', '信和寫下的反思會一起永久刪除，沒辦法再讀到。');
  if (!yes) return;
  try {
    const r = await withUnlock(() => call(() => api.cancelLetter(openId)));
    if (!r) return;
    toast('已刪除。');
    leaveLetter();
  } catch (err) {
    toast(err.message);
  }
});

// ---------- 設定 ----------
async function renderSettings() {
  await refreshState();
  const c = state.config;
  $('#cfg-version').textContent = state.version ? `v${state.version}` : 'V2';
  const alarmEl = $('#cfg-alarm-status');
  if (alarmEl) {
    const a = state.alarmStatus;
    if (!a || !a.supported) {
      alarmEl.textContent = '系統鬧鐘狀態：已支援零輪詢喚醒（打包成 macOS App 後自動啟用；關掉 App 也不佔記憶體、不輪詢時間）。';
    } else if (a.armed) {
      alarmEl.textContent = `系統鬧鐘狀態：已啟用（目前已為待送信件預約 ${a.count} 個精準系統鬧鐘；可安心 Cmd+Q 關掉 App，時間到了會自動喚醒彈信）。`;
    } else {
      alarmEl.textContent = '系統鬧鐘狀態：目前沒有在途或待拆信件，系統零排程、零背景負擔。';
    }
  }
  $('#cfg-default-time').value = c.deliver_default_time;
  $('#cfg-nag-time').value = c.nag_time;
  $('#cfg-autolock').value = c.autolock_minutes;
  $('#cfg-login').checked = !!c.open_at_login;
  $('#cfg-login-note').hidden = state.isPackaged;
  $('#cfg-hint').textContent = state.hint;
  $('#cfg-dir').textContent = state.dataDir;
  showError($('#cfg-error'), '');
}
$('#cfg-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('#cfg-error');
  showError(errEl, '');
  await withBusy($('#cfg-submit'), '儲存中…', async () => {
    try {
      await call(() =>
        api.setConfig({
          deliver_default_time: $('#cfg-default-time').value || '09:00',
          nag_time: $('#cfg-nag-time').value || '09:00',
          autolock_minutes: Number($('#cfg-autolock').value) || 15,
          open_at_login: $('#cfg-login').checked,
        })
      );
      await refreshState();
      toast('已儲存。');
    } catch (err) {
      showError(errEl, err.message);
    }
  });
});
$('#pw-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('#pw-error');
  const n1 = $('#pw-new').value;
  const n2 = $('#pw-new2').value;
  if (n1 !== n2) return showError(errEl, '兩次輸入的新密碼不一樣。');
  await withBusy($('#pw-submit'), '重新加密所有信件與反思中…', async () => {
    try {
      await call(() => api.changePassphrase({ oldPassphrase: $('#pw-old').value, newPassphrase: n1, hint: $('#pw-hint').value }));
      for (const id of ['#pw-old', '#pw-new', '#pw-new2', '#pw-hint']) $(id).value = '';
      showError(errEl, '');
      await refreshState();
      renderSettings();
      toast('主密碼已更換，所有信件與反思皆已重新加密。', 4500);
    } catch (err) {
      showError(errEl, err.code === 'WRONG_PASSPHRASE' ? '舊密碼不對。' : err.message);
    }
  });
});
$('#cfg-open-folder').addEventListener('click', () => api.openDataFolder());
$('#cfg-backup').addEventListener('click', async () => {
  await withBusy($('#cfg-backup'), '備份中…', async () => {
    try {
      const file = await call(() => api.backup());
      if (file) toast(`已備份到 ${file}`, 5000);
    } catch (err) {
      toast(err.message, 5000);
    }
  });
});
// V2: 從備份 ZIP 一鍵還原
$('#cfg-restore').addEventListener('click', async () => {
  const yes = await confirmDialog(
    '從備份 ZIP 還原信箱？',
    '這會用備份檔裡的信件與主密碼覆蓋目前資料（還原前會先自動幫目前資料存一份安全備份）。'
  );
  if (!yes) return;
  await withBusy($('#cfg-restore'), '還原中…', async () => {
    try {
      const res = await call(() => api.restoreBackup());
      if (!res) return;
      await refreshState();
      renderSettings();
      toast(`已還原 ${res.restoredCount} 封信，請用備份的主密碼解鎖。`, 5000);
    } catch (err) {
      toast(err.message, 5000);
    }
  });
});
$('#cfg-lock').addEventListener('click', async () => {
  await call(() => api.lock());
  await refreshState();
  toast('已上鎖。');
});
$('#cfg-check').addEventListener('click', async () => {
  await call(() => api.checkNow());
  toast('檢查完成。');
  if (currentView === 'inbox') renderInbox();
});

// ---------- 導覽與推播 ----------
for (const b of document.querySelectorAll('.nav-btn')) b.addEventListener('click', () => showView(b.dataset.nav));
api.onNavigate((view) => {
  if (!state || !state.hasVault) return;
  showView(view);
});
api.onLettersChanged(() => {
  if (currentView === 'inbox') renderInbox();
});
// V2: 上鎖時立即清空畫面上的明文信件與反思，確保真正上鎖！
api.onLocked(() => {
  refreshState();
  if (currentView === 'open' && !$('#paper').hidden) {
    clearOpenPaperFromScreen();
    toast('已自動上鎖，信件內容已收起。', 3500);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('#pw-modal').hidden) $('#pw-modal-cancel').click();
    if (!$('#confirm-modal').hidden) $('#confirm-cancel').click();
  }
});

// ---------- 啟動 ----------
(async () => {
  await refreshState();
  if (isDeliveryWindow) {
    $('#nav').hidden = true;
    await openLetterView(ROUTE.id);
    return;
  }
  if (!state.hasVault) {
    $('#nav').hidden = true;
    showView('setup');
    setTimeout(() => $('#setup-pass').focus(), 50);
    return;
  }
  $('#nav').hidden = false;
  showView('inbox');
})();
