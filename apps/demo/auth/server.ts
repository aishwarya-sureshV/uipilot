// Demo system under test. One process, two origins:
//   :4200  auth app  — /authorize (login + captcha), /token (PKCE check)
//   :4100  portal    — Flutter static build + /api/*, /admin/* (test control)
// In-memory state on purpose: restart = clean slate, /admin/reset does the same in-process.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const AUTH = Number(process.env.DEMO_AUTH_PORT ?? 4200);
const PORTAL = Number(process.env.DEMO_PORTAL_PORT ?? 4100);
const AUTH_ORIGIN = `http://localhost:${AUTH}`;
const PORTAL_ORIGIN = `http://localhost:${PORTAL}`;
const WEB_ROOT = join(import.meta.dirname, '..', 'portal', 'build', 'web');
// Reject the first captcha attempt of every login, so the retry path runs deterministically.
const REJECT_FIRST = process.env.DEMO_CAPTCHA_REJECT_FIRST === '1';

const USERS: Record<string, string> = { admin: 'admin-pass', viewer: 'viewer-pass' };
const STATUSES = ['Pending', 'Shipped', 'Delivered', 'Cancelled'] as const;
const CUSTOMERS = ['Asha', 'Bruno', 'Chen', 'Dara', 'Elif', 'Femi', 'Goran', 'Hana'];

let orders: { id: string; customer: string; status: string; total: number }[] = [];
const reset = () => {
  orders = Array.from({ length: 120 }, (_, i) => ({
    id: `ORD-${String(i + 1).padStart(4, '0')}`,
    customer: CUSTOMERS[i % CUSTOMERS.length],
    status: STATUSES[(i * 7) % 4],
    total: ((i * 37) % 500) + 10,
  }));
};
reset();

const captchas = new Map<string, { text: string; attempt: number }>();
const codes = new Map<string, { user: string; challenge: string; redirect: string }>();
const tokens = new Map<string, string>(); // token -> user

const CAPTCHA_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newCaptcha(attempt = 0) {
  const id = randomBytes(8).toString('hex');
  const text = Array.from({ length: 5 }, () => CAPTCHA_ALPHABET[randomInt(CAPTCHA_ALPHABET.length)]).join('');
  captchas.set(id, { text, attempt });
  return id;
}
function captchaSvg(text: string) {
  const glyphs = [...text]
    .map((c, i) => `<text x="${18 + i * 34}" y="44" transform="rotate(${randomInt(-12, 13)} ${28 + i * 34} 34)">${c}</text>`)
    .join('');
  const noise = Array.from({ length: 3 }, () =>
    `<line x1="${randomInt(0, 60)}" y1="${randomInt(10, 50)}" x2="${randomInt(140, 200)}" y2="${randomInt(10, 50)}" stroke="#9aa" stroke-width="1.5"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60"><rect width="200" height="60" fill="#f4f1e8"/>${noise}<g font-family="Courier New, monospace" font-size="34" font-weight="bold" fill="#223">${glyphs}</g></svg>`;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
function loginPage(q: URLSearchParams, error = '', attempt = 0) {
  const cid = newCaptcha(attempt);
  const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge']
    .map((k) => `<input type="hidden" name="${k}" value="${esc(q.get(k) ?? '')}">`).join('');
  return `<!doctype html><html><head><title>Demo Auth — Sign in</title>
<style>body{font-family:system-ui;max-width:360px;margin:60px auto}label{display:block;margin:12px 0 4px}input{width:100%;padding:6px}[role=alert]{color:#b00}</style></head>
<body><main><h1>Sign in</h1>
<form method="post" action="/authorize">${hidden}<input type="hidden" name="captcha_id" value="${cid}">
<label for="u">Username</label><input id="u" name="username" autocomplete="off">
<label for="p">Password</label><input id="p" name="password" type="password">
<label for="c">Enter the characters shown</label>
<img src="/captcha/${cid}.svg" alt="Captcha" width="200" height="60">
<button type="button" onclick="location.reload()">New captcha</button>
<input id="c" name="captcha" autocomplete="off">
${error ? `<p role="alert">${esc(error)}</p>` : ''}
<button type="submit">Sign in</button></form></main></body></html>`;
}

const body = (req: IncomingMessage) =>
  new Promise<URLSearchParams>((ok) => {
    let b = '';
    req.on('data', (c) => (b += c)).on('end', () => ok(new URLSearchParams(b)));
  });
const send = (res: ServerResponse, status: number, type: string, data: string | Buffer, extra: Record<string, string> = {}) =>
  res.writeHead(status, { 'content-type': type, ...extra }).end(data);
const json = (res: ServerResponse, status: number, data: unknown) =>
  send(res, status, 'application/json', JSON.stringify(data), { 'access-control-allow-origin': PORTAL_ORIGIN, 'access-control-allow-headers': 'content-type' });

createServer(async (req, res) => {
  const url = new URL(req.url!, AUTH_ORIGIN);
  if (req.method === 'OPTIONS') return json(res, 204, '');
  if (url.pathname === '/authorize' && req.method === 'GET') return send(res, 200, 'text/html', loginPage(url.searchParams));
  if (url.pathname.startsWith('/captcha/')) {
    const c = captchas.get(url.pathname.slice(9, -4));
    return c ? send(res, 200, 'image/svg+xml', captchaSvg(c.text), { 'cache-control': 'no-store' }) : send(res, 404, 'text/plain', 'gone');
  }
  if (url.pathname === '/authorize' && req.method === 'POST') {
    const f = await body(req);
    const c = captchas.get(f.get('captcha_id') ?? '');
    captchas.delete(f.get('captcha_id') ?? '');
    if (USERS[f.get('username') ?? ''] !== f.get('password')) return send(res, 401, 'text/html', loginPage(f, 'Invalid username or password'));
    const typed = (f.get('captcha') ?? '').trim().toUpperCase();
    if (!c || typed !== c.text || (REJECT_FIRST && c.attempt === 0))
      return send(res, 400, 'text/html', loginPage(f, 'Wrong captcha, try again', (c?.attempt ?? 0) + 1));
    const code = randomBytes(12).toString('hex');
    codes.set(code, { user: f.get('username')!, challenge: f.get('code_challenge') ?? '', redirect: f.get('redirect_uri') ?? '' });
    const to = new URL(f.get('redirect_uri') || PORTAL_ORIGIN);
    to.searchParams.set('code', code);
    to.searchParams.set('state', f.get('state') ?? '');
    return send(res, 302, 'text/plain', '', { location: to.href });
  }
  if (url.pathname === '/token' && req.method === 'POST') {
    const f = await body(req);
    const c = codes.get(f.get('code') ?? '');
    codes.delete(f.get('code') ?? '');
    const verifier = f.get('code_verifier') ?? '';
    if (!c || createHash('sha256').update(verifier).digest('base64url') !== c.challenge)
      return json(res, 400, { error: 'invalid_grant' });
    const token = randomBytes(16).toString('hex');
    tokens.set(token, c.user);
    return json(res, 200, { access_token: token, token_type: 'Bearer' });
  }
  send(res, 404, 'text/plain', 'not found');
}).listen(AUTH, () => console.log(`auth   ${AUTH_ORIGIN}`));

const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.otf': 'font/otf', '.ttf': 'font/ttf', '.css': 'text/css', '.svg': 'image/svg+xml' };

createServer(async (req, res) => {
  const url = new URL(req.url!, PORTAL_ORIGIN);
  const p = url.pathname;
  if (p.startsWith('/admin/')) {
    if (p === '/admin/reset') { reset(); return json(res, 200, { ok: true }); } // data only: sessions survive
    if (p === '/admin/invalidate') {
      const user = url.searchParams.get('user');
      let n = 0;
      for (const [t, u] of tokens) if (u === user) { tokens.delete(t); n++; }
      return json(res, 200, { invalidated: n });
    }
  }
  if (p.startsWith('/api/')) {
    await new Promise((r) => setTimeout(r, randomInt(150, 700))); // realistic latency: the SDK must wait, not sleep
    const user = tokens.get((req.headers.authorization ?? '').replace(/^Bearer /, ''));
    if (!user) return json(res, 401, { error: 'Session Invalid' });
    if (p === '/api/me') return json(res, 200, { user });
    if (p === '/api/orders') {
      const status = url.searchParams.get('status') || 'All';
      const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));
      const size = 25;
      const q = (url.searchParams.get('q') ?? '').toUpperCase();
      const rows = orders.filter((o) => (status === 'All' || o.status === status) && (!q || o.id.includes(q)));
      return json(res, 200, { rows: rows.slice((page - 1) * size, page * size), page, pages: Math.max(1, Math.ceil(rows.length / size)), total: rows.length });
    }
    const m = p.match(/^\/api\/orders\/(ORD-\d{4})(\/cancel)?$/);
    const o = m && orders.find((x) => x.id === m[1]);
    if (o && m[2] && req.method === 'POST') { o.status = 'Cancelled'; return json(res, 200, o); }
    if (o) return json(res, 200, o);
    return json(res, 404, { error: 'not found' });
  }
  const file = normalize(join(WEB_ROOT, p === '/' ? 'index.html' : p));
  if (!file.startsWith(WEB_ROOT)) return send(res, 403, 'text/plain', 'no');
  try {
    send(res, 200, MIME[extname(file)] ?? 'application/octet-stream', await readFile(file), { 'cache-control': 'no-store' });
  } catch {
    send(res, 404, 'text/plain', 'not found — did you run `flutter build web` in apps/demo/portal?');
  }
}).listen(PORTAL, () => console.log(`portal ${PORTAL_ORIGIN}`));
