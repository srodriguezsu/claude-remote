// Claude Remote frontend: session list, folder picker, terminal with a phone-friendly composer.
const $ = s => document.querySelector(s);
const api = async (url, opts = {}) => {
  const r = await fetch(url, { headers: { 'content-type': 'application/json' }, ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined });
  if (r.status === 401) { location.href = "/login"; throw new Error('unauthorized'); }
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
};

// ---------- routing (hash-based so the back button works on Android) ----------
function show(view) { document.querySelectorAll('.view').forEach(v => v.classList.toggle('hidden', v.id !== view)); }
function route() {
  const [view, arg] = location.hash.slice(1).split('/');
  if (view !== 'term') closeTerm();
  if (view === 'picker') { show('picker'); openPicker(); }
  else if (view === 'term' && arg) { show('term'); openTerm(arg); }
  else { show('home'); loadSessions(); }
}
window.addEventListener('hashchange', route);
document.querySelectorAll('.back').forEach(b => b.onclick = () => history.length > 1 ? history.back() : (location.hash = ''));

// ---------- home ----------
const ago = t => { const s = (Date.now() - t) / 1000; return s < 60 ? 'now' : s < 3600 ? `${s / 60 | 0}m` : s < 86400 ? `${s / 3600 | 0}h` : `${s / 86400 | 0}d`; };
let homeTimer;
async function loadSessions() {
  clearTimeout(homeTimer);
  const list = await api('/api/sessions');
  $('#empty').classList.toggle('hidden', list.length > 0);
  $('#sessions').innerHTML = '';
  for (const s of list) {
    const li = document.createElement('li');
    const busy = s.alive && Date.now() - s.lastActivity < 4000;
    li.innerHTML = `<span class="dot ${busy ? 'busy' : s.alive ? 'alive' : ''}"></span>
      <div class="info"><div class="name"></div><div class="cwd"></div></div>
      <span class="muted">${ago(s.lastActivity)}</span><button class="icon del">✕</button>`;
    li.querySelector('.name').textContent = s.name;
    li.querySelector('.cwd').textContent = s.cwd;
    li.onclick = () => location.hash = 'term/' + s.id;
    li.querySelector('.del').onclick = async e => {
      e.stopPropagation();
      if (!confirm(`Kill and remove "${s.name}"?`)) return;
      await api('/api/sessions/' + s.id, { method: 'DELETE' });
      loadSessions();
    };
    $('#sessions').append(li);
  }
  if (!$('#home').classList.contains('hidden')) homeTimer = setTimeout(loadSessions, 3000);
}
$('#refresh').onclick = loadSessions;
$('#new').onclick = () => location.hash = 'picker';

// ---------- folder picker ----------
let cur = null, cfg = null;
async function openPicker() {
  cfg = cfg || await api('/api/config');
  $('#favs').innerHTML = '';
  const favs = [cfg.home, ...cfg.favorites, ...JSON.parse(localStorage.recent || '[]')];
  for (const f of [...new Set(favs)]) {
    const b = document.createElement('button');
    b.textContent = f === cfg.home ? '~' : f.split('/').pop();
    b.onclick = () => browse(f);
    $('#favs').append(b);
  }
  browse(cur?.path || localStorage.lastDir || cfg.home);
}
async function browse(p) {
  try { cur = await api('/api/fs?path=' + encodeURIComponent(p)); }
  catch (e) { alert(e.message); return; }
  localStorage.lastDir = cur.path;
  $('#path').value = cur.path;
  $('#startdir').textContent = cur.path.split('/').pop() || '/';
  $('#filter').value = '';
  renderDirs();
}
function renderDirs() {
  const q = $('#filter').value.toLowerCase();
  const showHidden = q.startsWith('.');
  $('#dirs').innerHTML = '';
  for (const d of cur.dirs) {
    if (!showHidden && d.startsWith('.')) continue;
    if (q && !d.toLowerCase().includes(q)) continue;
    const li = document.createElement('li');
    li.textContent = d;
    li.onclick = () => browse(cur.path.replace(/\/$/, '') + '/' + d);
    $('#dirs').append(li);
  }
}
$('#filter').oninput = renderDirs;
$('#up').onclick = () => browse(cur.parent);
$('#path').onchange = () => browse($('#path').value);
$('#start').onclick = async () => {
  const s = await api('/api/sessions', { method: 'POST', body: {
    cwd: cur.path, mode: $('#mode').value, skipPermissions: $('#skip').checked, prompt: $('#prompt').value.trim(),
  }}).catch(e => alert(e.message));
  if (!s) return;
  const recent = [cur.path, ...JSON.parse(localStorage.recent || '[]').filter(r => r !== cur.path)].slice(0, 8);
  localStorage.recent = JSON.stringify(recent);
  $('#prompt').value = '';
  location.replace('#term/' + s.id);
};

// ---------- terminal ----------
const term = new Terminal({
  fontSize: window.innerWidth < 600 ? 12 : 14, fontFamily: 'ui-monospace, "JetBrains Mono", Menlo, monospace',
  theme: { background: '#000000' }, scrollback: 5000, allowProposedApi: true, cursorBlink: false,
});
const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
let termOpened = false, ws = null, sid = null, retry = null;

function send(d) { if (ws?.readyState === 1) ws.send(JSON.stringify({ t: 'i', d })); }
function sendSize() { if (ws?.readyState === 1) ws.send(JSON.stringify({ t: 'r', cols: term.cols, rows: term.rows })); }
function refit() { if (termOpened && !$('#term').classList.contains('hidden')) { fit.fit(); sendSize(); } }

// Direct keyboard into xterm is off by default on touch devices (it fights Android IMEs);
// the composer below is the main input. Toggle with ⌨.
const touch = matchMedia('(pointer: coarse)').matches;
let directKbd = !touch;
term.onData(d => { if (directKbd) send(d); });

function openTerm(id) {
  if (!termOpened) { term.open($('#xterm')); termOpened = true; }
  term.options.disableStdin = !directKbd;
  if (sid === id && ws) return;
  closeTerm();
  sid = id;
  term.reset();
  connect();
}
function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws/${sid}`);
  const mine = ws;
  ws.onopen = () => { setTimeout(refit, 50); };
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.t === 'init') {
      term.reset(); term.write(m.d);
      $('#tname').textContent = m.session.name;
      setAlive(m.alive);
    } else if (m.t === 'o') term.write(m.d);
    else if (m.t === 'exit') setAlive(false);
  };
  ws.onclose = () => {
    if (mine !== ws) return; // replaced
    $('#tstatus').className = 'dot';
    retry = setTimeout(connect, 1500); // auto-reconnect (phone sleeping, network switch)
  };
}
function closeTerm() {
  clearTimeout(retry);
  if (ws) { const w = ws; ws = null; w.close(); }
  sid = null;
}
function setAlive(a) {
  $('#tstatus').className = 'dot' + (a ? ' alive' : '');
  $('#dead').classList.toggle('hidden', a);
}
$('#restart').onclick = async () => {
  await api(`/api/sessions/${sid}/restart`, { method: 'POST' });
  const id = sid; closeTerm(); openTerm(id);
};
$('#tmenu').onclick = async () => {
  const name = prompt('Rename session', $('#tname').textContent);
  if (name) { await api('/api/sessions/' + sid, { method: 'PATCH', body: { name } }); $('#tname').textContent = name; }
};
new ResizeObserver(() => { refit(); updateBar(); }).observe($('#xterm'));

// ---------- custom scrollbar (big, always visible; works with touch) ----------
const sbar = $('#sbar'), thumb = $('#thumb');
function updateBar() {
  const b = term.buffer.active, total = b.baseY + term.rows;
  const h = sbar.clientHeight;
  const th = Math.max(term.rows / total * h, parseFloat(getComputedStyle(thumb).minHeight) || 32);
  const top = b.baseY ? (b.viewportY / b.baseY) * (h - th) : 0;
  thumb.style.height = th + 'px';
  thumb.style.top = top + 'px';
  $('#tobottom').classList.toggle('hidden', b.viewportY >= b.baseY);
}
term.onScroll(updateBar);
term.onWriteParsed(updateBar);
function scrollFromY(clientY, grabOffset) {
  const r = sbar.getBoundingClientRect(), th = thumb.offsetHeight;
  const frac = Math.min(1, Math.max(0, (clientY - r.top - grabOffset) / (r.height - th || 1)));
  term.scrollToLine(Math.round(frac * term.buffer.active.baseY));
}
sbar.addEventListener('pointerdown', e => {
  e.preventDefault();
  const tr = thumb.getBoundingClientRect();
  const onThumb = e.clientY >= tr.top && e.clientY <= tr.bottom;
  const grab = onThumb ? e.clientY - tr.top : thumb.offsetHeight / 2; // tap the track = jump there
  sbar.setPointerCapture(e.pointerId);
  sbar.classList.add('drag');
  scrollFromY(e.clientY, grab);
  const move = ev => scrollFromY(ev.clientY, grab);
  const up = () => { sbar.classList.remove('drag'); sbar.removeEventListener('pointermove', move); };
  sbar.addEventListener('pointermove', move);
  sbar.addEventListener('pointerup', up, { once: true });
  sbar.addEventListener('pointercancel', up, { once: true });
});
$('#tobottom').onclick = () => term.scrollToBottom();

// swipe on the terminal itself to scroll (xterm's own touch scrolling is unreliable on Android)
let touchY = null, touchAcc = 0;
const xel = $('#xterm');
xel.addEventListener('touchstart', e => { touchY = e.touches[0].clientY; touchAcc = 0; }, { passive: true });
xel.addEventListener('touchmove', e => {
  if (touchY == null) return;
  const y = e.touches[0].clientY, lh = xel.clientHeight / term.rows;
  touchAcc += touchY - y; touchY = y;
  const lines = Math.trunc(touchAcc / lh);
  if (lines) { term.scrollLines(lines); touchAcc -= lines * lh; }
  e.preventDefault();
}, { passive: false });
xel.addEventListener('touchend', () => { touchY = null; });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && sid && ws?.readyState !== 1) { clearTimeout(retry); connect(); }
});

// quick keys
const KEYS = { esc: '\x1b', tab: '\t', stab: '\x1b[Z', up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
  enter: '\r', ctrlc: '\x03', slash: '/', 1: '1', 2: '2', 3: '3' };
$('#keys').onclick = e => {
  const k = e.target.dataset?.k;
  if (!k) return;
  if (k === 'kbd') {
    directKbd = !directKbd;
    term.options.disableStdin = !directKbd;
    e.target.classList.toggle('on', directKbd);
    if (directKbd) term.focus();
    return;
  }
  send(KEYS[k]);
};

// composer: native textarea => Android autocomplete/voice typing work.
// Text is sent as a bracketed paste so newlines don't submit early, then Enter submits.
const input = $('#input');
input.oninput = () => { input.style.height = 'auto'; input.style.height = input.scrollHeight + 'px'; };
$('#composer').onsubmit = e => {
  e.preventDefault();
  const text = input.value;
  if (text) send(text.includes('\n') ? `\x1b[200~${text}\x1b[201~` : text);
  setTimeout(() => send('\r'), text ? 60 : 0);
  input.value = ''; input.oninput();
};
input.onkeydown = e => {
  // Desktop: Enter sends, Shift+Enter newline. Phone: Enter key inserts newline, use ➤.
  if (!touch && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#composer').requestSubmit(); }
};

route();
