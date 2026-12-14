// Momentum (metas/treinos/objetivos): login por senha + dados salvos no servidor (mesmo volume do MANDATO).
// Rotas: POST /momentum/api/login · POST /momentum/api/logout · GET/PUT /momentum/api/data
import { scrypt, timingSafeEqual, randomBytes, createHmac } from 'node:crypto';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Senha: hash scrypt (a senha em si não está no repositório). Para trocar, defina MOMENTUM_PASSWORD no servidor.
const SALT = Buffer.from('91709f3f103525df7eb28f2008082bb9', 'hex');
const HASH = Buffer.from('64351a4b43c00bec6c3ce044ffe82994daac2a77880ec3a24262204cb7f29c68', 'hex');
const COOKIE = 'momentum_session';
const MAX_BODY = 2 * 1024 * 1024;

const kdf = (pw) => new Promise((ok, no) => scrypt(pw, SALT, 32, (e, k) => (e ? no(e) : ok(k))));
let expected = null;
async function passwordOk(pw) {
  if (typeof pw !== 'string' || pw.length > 200) return false;
  expected ??= process.env.MOMENTUM_PASSWORD ? await kdf(process.env.MOMENTUM_PASSWORD) : HASH;
  const got = await kdf(pw);
  return timingSafeEqual(got, expected);
}

const fails = new Map(); // ip -> { n, t }
const ipOf = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
function blocked(ip) { const f = fails.get(ip); if (!f) return false; if (Date.now() - f.t > 10 * 60_000) { fails.delete(ip); return false; } return f.n >= 8; }
function fail(ip) { const f = fails.get(ip); if (!f || Date.now() - f.t > 10 * 60_000) fails.set(ip, { n: 1, t: Date.now() }); else f.n++; }

export function createMomentum(dir) {
  const dataFile = join(dir, 'momentum.json');
  const secretFile = join(dir, 'momentum-secret');
  let token = null;
  let queue = Promise.resolve();

  async function sessionToken() {
    if (token) return token;
    let secret;
    try { secret = (await readFile(secretFile, 'utf8')).trim(); } catch { /* ainda não existe */ }
    if (!secret) {
      secret = randomBytes(32).toString('hex');
      await mkdir(dir, { recursive: true });
      await writeFile(secretFile, secret, { mode: 0o600 });
    }
    token = createHmac('sha256', secret).update('momentum-session-v1').digest('hex');
    return token;
  }
  async function authed(req) {
    const m = /(?:^|;\s*)momentum_session=([a-f0-9]+)/.exec(req.headers.cookie || '');
    if (!m) return false;
    const a = Buffer.from(m[1]), b = Buffer.from(await sessionToken());
    return a.length === b.length && timingSafeEqual(a, b);
  }
  async function load() {
    try { return JSON.parse(await readFile(dataFile, 'utf8')); } catch { return { rev: 0, db: null }; }
  }
  const save = (state) => (queue = queue.then(async () => {
    await mkdir(dir, { recursive: true });
    const tmp = dataFile + '.tmp';
    await writeFile(tmp, JSON.stringify(state));
    await rename(tmp, dataFile);
  }));

  const send = (res, status, obj, extra = {}) => {
    const body = JSON.stringify(obj ?? {});
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra });
    res.end(body);
  };
  const readJson = (req) => new Promise((ok, no) => {
    if (!/^application\/json/.test(req.headers['content-type'] || '')) { no(new Error('tipo')); return; }
    let size = 0; const parts = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { no(new Error('grande')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch (e) { no(e); } });
    req.on('error', no);
  });
  const validDb = (d) => d && typeof d === 'object' && !Array.isArray(d) && d.goals && typeof d.goals === 'object' && d.training && typeof d.training === 'object';
  const cookie = (req, value, maxAge) => `${COOKIE}=${value}; Path=/momentum; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${(req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https') ? '; Secure' : ''}`;

  // devolve true se a rota era do Momentum
  return async function handle(req, res, pathname) {
    if (!pathname.startsWith('/momentum/api/')) return false;
    const route = pathname.slice('/momentum/api/'.length);
    try {
      if (route === 'login' && req.method === 'POST') {
        const ip = ipOf(req);
        if (blocked(ip)) return send(res, 429, { error: 'tentativas' }), true;
        const body = await readJson(req);
        if (!(await passwordOk(body?.password))) { fail(ip); return send(res, 401, { error: 'senha' }), true; }
        fails.delete(ip);
        return send(res, 200, { ok: true }, { 'set-cookie': cookie(req, await sessionToken(), 31536000) }), true;
      }
      if (route === 'logout' && req.method === 'POST') return send(res, 200, { ok: true }, { 'set-cookie': cookie(req, '', 0) }), true;
      if (route === 'data') {
        if (!(await authed(req))) return send(res, 401, { error: 'login' }), true;
        if (req.method === 'GET') return send(res, 200, await load()), true;
        if (req.method === 'PUT') {
          const body = await readJson(req);
          if (!validDb(body?.db)) return send(res, 400, { error: 'dados' }), true;
          const cur = await load();
          if (cur.db && body.baseRev !== cur.rev) return send(res, 409, cur), true;
          const next = { rev: (cur.rev || 0) + 1, db: body.db, updatedAt: new Date().toISOString() };
          await save(next);
          return send(res, 200, { rev: next.rev }), true;
        }
      }
      return send(res, 404, { error: 'rota' }), true;
    } catch { return send(res, 400, { error: 'requisicao' }), true; }
  };
}
