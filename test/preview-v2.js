'use strict';
// V2 互動預覽伺服器：在 http://127.0.0.1:8765 提供完整的 Future Me V2 介面體驗（使用記憶體模擬資料，不動真實信箱）
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PREVIEW_PORT || 8765);
const ROOT = path.join(__dirname, '..', 'src', 'renderer');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
};

const MOCK_API_JS = `'use strict';
(() => {
  const listeners = { 'letters:changed': [], 'session:locked': [], nav: [] };
  const emit = (ch, arg) => (listeners[ch] || []).forEach((fn) => fn(arg));

  let unlocked = true;
  let passphrase = 'future2026';
  let hint = '測試密碼：future2026';
  let config = { deliver_default_time: '09:00', nag_time: '09:00', autolock_minutes: 15, open_at_login: true };

  const now = Date.now();
  const day = 86400000;
  let letters = [
    {
      id: 'demo0001aabbccdd',
      title: '給一年後已經走過低谷的自己',
      epigraph: '關於那個你以為過不去的坎',
      paper: 'night',
      created_at: new Date(now - 365 * day).toISOString(),
      deliver_at: new Date(now - 3600000).toISOString(),
      status: 'delivered',
      delivered_at: new Date(now - 3600000).toISOString(),
      opened_at: null,
      reflected_at: null,
    },
    {
      id: 'demo0002eeff0011',
      title: '三年後的靜心約定',
      epigraph: '還記得那首 432 Hz 的夜之境嗎？',
      paper: 'sakura',
      created_at: new Date(now - 5 * day).toISOString(),
      deliver_at: new Date(now + 1095 * day).toISOString(),
      status: 'sealed',
      delivered_at: null,
      opened_at: null,
      reflected_at: null,
    },
    {
      id: 'demo000322334455',
      title: '寫在一個安靜的雨夜',
      epigraph: '慢慢來，比較快',
      paper: 'vintage',
      created_at: new Date(now - 420 * day).toISOString(),
      deliver_at: new Date(now - 60 * day).toISOString(),
      status: 'opened',
      delivered_at: new Date(now - 60 * day).toISOString(),
      opened_at: new Date(now - 58 * day).toISOString(),
      reflected_at: new Date(now - 57 * day).toISOString(),
    },
  ];
  const bodies = {
    demo0001aabbccdd: '親愛的未來的我，\\n\\n寫下這封信的今天，外頭下著細雨，心裡有些不安，卻又相信一年後的你回頭看，一定會輕輕笑出來。\\n\\n不管現在的你在哪裡、完成了多少計畫，請先深呼吸一次，謝謝自己一路走過來。\\n\\n你已經做得很好了。',
    demo0002eeff0011: '親愛的三年後的我，\\n\\n希望你還保留著每週為自己留一段安靜時光的習慣。',
    demo000322334455: '親愛的未來的我，\\n\\n今天學會了一件事：不需要把每一件事都抓得太緊，留一點空白給時間，答案會自己浮現。',
  };
  const reflections = {
    demo000322334455: '謝謝當時這麼溫柔的自己，過了一年再讀這段話，依然覺得很被接住。',
  };

  const ok = (data) => Promise.resolve({ ok: true, data });
  const fail = (code, message) => Promise.resolve({ ok: false, code, message });

  window.api = {
    getState: () => ok({ hasVault: true, hint, unlocked, config: { ...config }, dataDir: '~/Future Me（V2 預覽模式）', isPackaged: false, version: '2.0.0' }),
    setupVault: (p) => { passphrase = p.passphrase; hint = p.hint; unlocked = true; return ok(true); },
    unlock: (p) => {
      if (p !== passphrase) return fail('WRONG_PASSPHRASE', '密碼不對');
      unlocked = true;
      return ok(true);
    },
    lock: () => { unlocked = false; emit('session:locked'); return ok(true); },
    changePassphrase: ({ oldPassphrase, newPassphrase, hint: h }) => {
      if (oldPassphrase !== passphrase) return fail('WRONG_PASSPHRASE', '密碼不對');
      passphrase = newPassphrase;
      hint = h;
      unlocked = true;
      return ok(true);
    },
    listLetters: () => ok(letters.map((l) => ({ ...l }))),
    sealLetter: ({ title, epigraph, deliver_at, body, paper }) => {
      if (!unlocked) return fail('LOCKED', '需要先輸入主密碼');
      const id = 'demo' + Math.random().toString(16).slice(2, 14);
      const entry = { id, title: title || '', epigraph: epigraph || '', paper: paper || 'plain', created_at: new Date().toISOString(), deliver_at, status: 'sealed', delivered_at: null, opened_at: null, reflected_at: null };
      letters.push(entry);
      bodies[id] = body;
      emit('letters:changed');
      return ok(entry);
    },
    openLetter: (id) => {
      if (!unlocked) return fail('LOCKED', '需要先輸入主密碼');
      const l = letters.find((x) => x.id === id);
      if (!l) return fail('ERROR', '找不到這封信');
      if (l.status !== 'opened') {
        l.status = 'opened';
        l.opened_at = new Date().toISOString();
        emit('letters:changed');
      }
      return ok({ letter: { ...l }, body: bodies[id] || '', reflection: reflections[id] || '' });
    },
    cancelLetter: (id) => {
      if (!unlocked) return fail('LOCKED', '需要先輸入主密碼');
      letters = letters.filter((x) => x.id !== id);
      delete bodies[id];
      delete reflections[id];
      emit('letters:changed');
      return ok(true);
    },
    reflectLetter: (id, text) => {
      if (!unlocked) return fail('LOCKED', '需要先輸入主密碼');
      const l = letters.find((x) => x.id === id);
      if (!l) return fail('ERROR', '找不到這封信');
      reflections[id] = text;
      l.reflected_at = new Date().toISOString();
      emit('letters:changed');
      return ok({ ...l });
    },
    exportLetterPdf: (_id) => {
      window.print();
      return ok('~/Desktop/預覽匯出.pdf');
    },
    setConfig: (patch) => { config = { ...config, ...patch }; return ok({ ...config }); },
    openDataFolder: () => ok(true),
    backup: () => ok('~/Desktop/Future Me 備份（預覽示範）.zip'),
    restoreBackup: () => ok({ restoredCount: letters.length, safetyBackup: null }),
    checkNow: () => ok(true),
    closeWindow: () => ok(true),
    setDirty: () => ok(true),
    onLettersChanged: (cb) => listeners['letters:changed'].push(cb),
    onLocked: (cb) => listeners['session:locked'].push(cb),
    onNavigate: (cb) => listeners.nav.push(cb),
  };
})();
`;

http
  .createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/mock-api.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(MOCK_API_JS);
      return;
    }
    let filePath = path.join(ROOT, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!filePath.startsWith(ROOT)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const ext = path.extname(filePath);
      if (ext === '.html') {
        const html = data.toString('utf8').replace('<script src="app.js"></script>', '<script src="/mock-api.js"></script>\n  <script src="app.js"></script>');
        res.writeHead(200, { 'Content-Type': TYPES[ext] });
        res.end(html);
        return;
      }
      res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream' });
      res.end(data);
    });
  })
  .listen(PORT, '127.0.0.1', () => {
    console.log(`Future Me V2 preview running at http://127.0.0.1:${PORT}`);
  });
