// claude-remote: keep Claude Code sessions alive on this machine and drive them from a browser.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const pty = require('node-pty');

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.json');
const STATE_PATH = path.join(ROOT, 'sessions.json');

// ---------- config ----------
function loadConfig() {
  let cfg = {};
  if (fs.existsSync(CONFIG_PATH)) cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  if (!cfg.token) {
    cfg.token = crypto.randomBytes(18).toString('base64url');
    fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...cfg }, null, 2), { mode: 0o600 });
  }
  return {
    host: process.env.HOST || cfg.host || '0.0.0.0',
    port: Number(process.env.PORT || cfg.port || 7680),
    token: cfg.token,
    home: cfg.home || os.homedir(),
    claudeBin: cfg.claudeBin || 'claude',
    favorites: cfg.favorites || [],
    scrollback: cfg.scrollback || 400_000, // bytes of output kept per session for replay
  };
}
const CFG = loadConfig();

// ---------- sessions ----------
/** @type {Map<string, any>} */
const sessions = new Map();

function persist() {
  const data = [...sessions.values()].map(s => ({
    id: s.id, name: s.name, cwd: s.cwd, args: s.args, opts: s.opts, createdAt: s.createdAt, alive: s.alive,
  }));
  fs.writeFileSync(STATE_PATH, JSON.stringify(data, null, 2));
}

function restoreDead() {
  if (!fs.existsSync(STATE_PATH)) return;
  try {
    for (const s of JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'))) {
      // Processes do not survive a server restart; keep them listed so they can be resumed.
      sessions.set(s.id, { ...s, alive: false, buf: '', clients: new Set(), exitCode: null, lastActivity: s.createdAt });
    }
  } catch { /* ignore corrupt state */ }
}

function broadcast(s, msg) {
  const str = JSON.stringify(msg);
  for (const ws of s.clients) if (ws.readyState === 1) ws.send(str);
}

function createSession({ cwd, name, args = [] }) {
  cwd = path.resolve(cwd || CFG.home);
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error('Not a directory: ' + cwd);
  const id = crypto.randomBytes(4).toString('hex');
  const s = {
    id, cwd, args,
    name: name || path.basename(cwd),
    createdAt: Date.now(), lastActivity: Date.now(),
    alive: true, exitCode: null, buf: '', clients: new Set(), cols: 100, rows: 30,
  };
  spawnPty(s);
  sessions.set(id, s);
  persist();
  return s;
}

function spawnPty(s) {
  s.pty = pty.spawn(CFG.claudeBin, s.args, {
    name: 'xterm-256color', cols: s.cols, rows: s.rows, cwd: s.cwd,
    env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
  });
  s.alive = true;
  s.exitCode = null;
  s.pty.onData(d => {
    s.buf += d;
    if (s.buf.length > CFG.scrollback) s.buf = s.buf.slice(-CFG.scrollback);
    s.lastActivity = Date.now();
    broadcast(s, { t: 'o', d });
  });
  s.pty.onExit(({ exitCode }) => {
    s.alive = false;
    s.exitCode = exitCode;
    broadcast(s, { t: 'exit', code: exitCode });
    persist();
  });
}

function buildArgs({ mode, skipPermissions, model, prompt }) {
  const a = [];
  if (mode === 'continue') a.push('--continue');
  if (mode === 'resume') a.push('--resume');
  if (skipPermissions) a.push('--dangerously-skip-permissions');
  if (model) a.push('--model', String(model));
  if (prompt) a.push(String(prompt));
  return a;
}

function summary(s) {
  return {
    id: s.id, name: s.name, cwd: s.cwd, args: s.args, alive: s.alive, exitCode: s.exitCode,
    createdAt: s.createdAt, lastActivity: s.lastActivity, clients: s.clients.size,
  };
}

// ---------- http ----------
const PUBLIC = path.join(ROOT, 'public');
const STATIC = {
  '/': path.join(PUBLIC, 'index.html'),
  '/app.js': path.join(PUBLIC, 'app.js'),
  '/style.css': path.join(PUBLIC, 'style.css'),
  '/manifest.json': path.join(PUBLIC, 'manifest.json'),
  '/icon.svg': path.join(PUBLIC, 'icon.svg'),
  '/xterm.js': path.join(ROOT, 'node_modules/@xterm/xterm/lib/xterm.js'),
  '/xterm.css': path.join(ROOT, 'node_modules/@xterm/xterm/css/xterm.css'),
  '/addon-fit.js': path.join(ROOT, 'node_modules/@xterm/addon-fit/lib/addon-fit.js'),
};
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

function authed(req) {
  const cookie = (req.headers.cookie || '').split(';').map(c => c.trim()).find(c => c.startsWith('cr_token='));
  const given = cookie ? decodeURIComponent(cookie.slice(9)) : (req.headers['x-token'] || '');
  const a = Buffer.from(String(given)), b = Buffer.from(CFG.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });
}

function listDir(p) {
  p = path.resolve(p || CFG.home);
  const entries = fs.readdirSync(p, { withFileTypes: true });
  const dirs = entries
    .filter(e => e.isDirectory() || (e.isSymbolicLink() && safeIsDir(path.join(p, e.name))))
    .map(e => e.name)
    .sort((a, b) => (a.startsWith('.') - b.startsWith('.')) || a.localeCompare(b));
  const isGit = fs.existsSync(path.join(p, '.git'));
  return { path: p, parent: path.dirname(p), dirs, isGit };
}
function safeIsDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    // Login: /login?token=... sets a long-lived cookie (bookmark it once on the phone).
    if (url.pathname === '/login') {
      const t = url.searchParams.get('token') || '';
      if (t !== CFG.token) return json(res, 401, { error: 'bad token' });
      res.writeHead(302, {
        'set-cookie': `cr_token=${encodeURIComponent(t)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`,
        location: '/',
      });
      return res.end();
    }
    if (STATIC[url.pathname] && (url.pathname !== '/' || authed(req))) {
      const f = STATIC[url.pathname];
      res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      return fs.createReadStream(f).pipe(res);
    }
    if (url.pathname === '/') {
      res.writeHead(401, { 'content-type': 'text/html' });
      return res.end('<meta name=viewport content="width=device-width"><p style="font:16px sans-serif;padding:2em">Not logged in. Open <code>/login?token=…</code> (token is in config.json on the server).</p>');
    }
    if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });
    if (!authed(req)) return json(res, 401, { error: 'unauthorized' });

    const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
    if (req.method === 'GET' && parts[1] === 'config') {
      return json(res, 200, { home: CFG.home, favorites: CFG.favorites });
    }
    if (req.method === 'GET' && parts[1] === 'fs') {
      return json(res, 200, listDir(url.searchParams.get('path')));
    }
    if (parts[1] === 'sessions') {
      const id = parts[2];
      if (req.method === 'GET' && !id) {
        const list = [...sessions.values()].map(summary).sort((a, b) => b.lastActivity - a.lastActivity);
        return json(res, 200, list);
      }
      if (req.method === 'POST' && !id) {
        const body = await readBody(req);
        const opts = { skipPermissions: !!body.skipPermissions, model: body.model || '' };
        const s = createSession({ cwd: body.cwd, name: body.name, args: buildArgs({ ...opts, mode: body.mode, prompt: body.prompt }) });
        s.opts = opts; persist();
        return json(res, 200, summary(s));
      }
      const s = sessions.get(id);
      if (!s) return json(res, 404, { error: 'no such session' });
      if (req.method === 'POST' && parts[3] === 'restart') {
        // Re-launch in the same folder, continuing the most recent conversation there.
        if (s.alive) s.pty.kill();
        s.args = buildArgs({ ...(s.opts || {}), mode: 'continue' });
        s.buf = '';
        spawnPty(s);
        persist();
        return json(res, 200, summary(s));
      }
      if (req.method === 'PATCH') {
        const body = await readBody(req);
        if (body.name) s.name = String(body.name).slice(0, 80);
        persist();
        return json(res, 200, summary(s));
      }
      if (req.method === 'DELETE') {
        if (s.alive) s.pty.kill();
        for (const ws of s.clients) ws.close();
        sessions.delete(id);
        persist();
        return json(res, 200, { ok: true });
      }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 400, { error: e.message });
  }
});

// ---------- websocket: /ws/<id> ----------
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const m = req.url.match(/^\/ws\/([a-f0-9]+)/);
  const s = m && sessions.get(m[1]);
  if (!authed(req) || !s) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, ws => {
    s.clients.add(ws);
    ws.send(JSON.stringify({ t: 'init', d: s.buf, alive: s.alive, session: summary(s) }));
    ws.on('message', raw => {
      let msg; try { msg = JSON.parse(raw); } catch { return; }
      if (!s.alive) return;
      if (msg.t === 'i') s.pty.write(msg.d);
      else if (msg.t === 'r' && msg.cols > 10 && msg.rows > 3) {
        // Most recently active device decides the size.
        s.cols = msg.cols; s.rows = msg.rows;
        try { s.pty.resize(msg.cols, msg.rows); } catch {}
      }
    });
    ws.on('close', () => s.clients.delete(ws));
  });
});

// keepalive pings so mobile networks / proxies don't drop idle sockets
setInterval(() => wss.clients.forEach(ws => ws.readyState === 1 && ws.ping()), 25_000);

restoreDead();
server.listen(CFG.port, CFG.host, () => {
  console.log(`claude-remote listening on http://${CFG.host}:${CFG.port}`);
  console.log(`login: http://<this-host>:${CFG.port}/login?token=${CFG.token}`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { persist(); process.exit(0); });
