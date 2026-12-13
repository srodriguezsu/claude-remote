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
const AUTH_PATH = path.join(ROOT, 'auth-sessions.json'); // login cookies, so restarts don't log you out

// ---------- config ----------
function readConfigFile() {
  return fs.existsSync(CONFIG_PATH) ? JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) : {};
}
function writeConfigFile(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt:${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [, salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const a = crypto.scryptSync(String(pw), salt, 64), b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// `node server.js set-password <user> <password>` (or `npm run set-password -- <user> <password>`)
if (process.argv[2] === 'set-password') {
  const [user, pw] = process.argv.slice(3);
  if (!user || !pw) { console.error('usage: node server.js set-password <user> <password>'); process.exit(1); }
  const cfg = readConfigFile();
  delete cfg.token;
  cfg.user = user;
  cfg.passwordHash = hashPassword(pw);
  writeConfigFile(cfg);
  if (fs.existsSync(AUTH_PATH)) fs.unlinkSync(AUTH_PATH); // log out every device
  console.log(`Credentials updated for "${user}". Restart the server.`);
  process.exit(0);
}

function loadConfig() {
  const cfg = readConfigFile();
  if (!cfg.user || !cfg.passwordHash) {
    const pw = crypto.randomBytes(9).toString('base64url');
    delete cfg.token;
    cfg.user = cfg.user || 'admin';
    cfg.passwordHash = hashPassword(pw);
    writeConfigFile(cfg);
    console.log(`No credentials set. Created user "${cfg.user}" with password: ${pw}`);
    console.log('Change it with: npm run set-password -- <user> <password>');
  }
  return {
    user: cfg.user,
    passwordHash: cfg.passwordHash,
    host: process.env.HOST || cfg.host || '0.0.0.0',
    port: Number(process.env.PORT || cfg.port || 5018),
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

// Login sessions: random id in an HttpOnly cookie -> expiry. Stored hashed on disk.
const SESSION_TTL = 365 * 24 * 3600 * 1000;
let authSessions = {};
try { authSessions = JSON.parse(fs.readFileSync(AUTH_PATH, 'utf8')); } catch {}
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function saveAuth() { fs.writeFileSync(AUTH_PATH, JSON.stringify(authSessions), { mode: 0o600 }); }
function getCookie(req, name) {
  const c = (req.headers.cookie || '').split(';').map(c => c.trim()).find(c => c.startsWith(name + '='));
  return c ? decodeURIComponent(c.slice(name.length + 1)) : '';
}
function authed(req) {
  const sid = getCookie(req, 'cr_session');
  const exp = sid && authSessions[sha(sid)];
  return !!exp && exp > Date.now();
}

// simple brute-force brake: per-IP failures
const failures = new Map();
function loginBlocked(ip) {
  const f = failures.get(ip);
  return f && f.count >= 5 && Date.now() - f.last < 60_000 * Math.min(f.count - 4, 30);
}
function noteFailure(ip) {
  const f = failures.get(ip) || { count: 0, last: 0 };
  f.count++; f.last = Date.now(); failures.set(ip, f);
}

function loginPage(error = '') {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#16161a">
<title>Claude Remote · Login</title><link rel="icon" href="/icon.svg"><link rel="stylesheet" href="/style.css">
<style>form{max-width:340px;margin:15vh auto;padding:20px;display:flex;flex-direction:column;gap:12px}
.err{color:var(--bad);margin:0}</style></head><body>
<form method="post" action="/login"><h1 style="margin:0 0 8px">Claude Remote</h1>
${error ? `<p class="err">${error}</p>` : ''}
<input name="username" placeholder="Username" autocomplete="username" autocapitalize="off" required autofocus>
<input name="password" type="password" placeholder="Password" autocomplete="current-password" required>
<button class="primary" type="submit">Log in</button></form></body></html>`;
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
    if (url.pathname === '/login' && req.method === 'POST') {
      const ip = req.socket.remoteAddress;
      const html = (code, msg) => { res.writeHead(code, { 'content-type': 'text/html' }); res.end(loginPage(msg)); };
      if (loginBlocked(ip)) return html(429, 'Too many attempts. Try again later.');
      let raw = '';
      for await (const c of req) { raw += c; if (raw.length > 10_000) return html(413, 'Too large'); }
      const form = new URLSearchParams(raw);
      const okUser = form.get('username') === CFG.user;
      const okPw = checkPassword(form.get('password') || '', CFG.passwordHash);
      if (!okUser || !okPw) { noteFailure(ip); return html(401, 'Wrong username or password.'); }
      failures.delete(ip);
      const sid = crypto.randomBytes(32).toString('base64url');
      authSessions[sha(sid)] = Date.now() + SESSION_TTL;
      for (const [k, exp] of Object.entries(authSessions)) if (exp < Date.now()) delete authSessions[k];
      saveAuth();
      res.writeHead(303, {
        'set-cookie': `cr_session=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}`,
        location: '/',
      });
      return res.end();
    }
    if (url.pathname === '/login') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(loginPage());
    }
    if (url.pathname === '/logout') {
      const sid = getCookie(req, 'cr_session');
      if (sid) { delete authSessions[sha(sid)]; saveAuth(); }
      res.writeHead(303, { 'set-cookie': 'cr_session=; Path=/; Max-Age=0', location: '/login' });
      return res.end();
    }
    if (STATIC[url.pathname] && (url.pathname !== '/' || authed(req))) {
      const f = STATIC[url.pathname];
      res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      return fs.createReadStream(f).pipe(res);
    }
    if (url.pathname === '/') {
      res.writeHead(302, { location: '/login' });
      return res.end();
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
  console.log(`log in as "${CFG.user}" at http://<this-host>:${CFG.port}/`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { persist(); process.exit(0); });
