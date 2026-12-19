// Integração WhatsApp: webhook da Meta + painel administrativo + worker.
//   GET/POST /api/webhooks/whatsapp     webhook oficial (verificação + eventos)
//   GET      /admin/whatsapp            painel (login com ADMIN_SECRET)
//   *        /admin/whatsapp/api/*      API do painel
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { Store } from './store.mjs';
import { createService } from './service.mjs';
import { ApiError, verifySignature, sendTemplate, sendTextAs } from './meta.mjs';
import { completeEmbeddedSignup } from './connect.mjs';

const MAX_BODY = 1024 * 1024;
const ADMIN = '/admin/whatsapp';
const PAGE = fileURLToPath(new URL('./admin.html', import.meta.url));
const CONNECT_PAGE = fileURLToPath(new URL('./conectar.html', import.meta.url));
const TEST_PAGE = fileURLToPath(new URL('./teste-envio.html', import.meta.url));
// A página de conexão carrega o SDK JavaScript da Meta e abre o cadastro num popup/iframe do facebook.com.
const CONNECT_CSP = "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline' https://connect.facebook.net https://*.fbcdn.net; frame-src https://*.facebook.com; connect-src 'self' https://*.facebook.com https://connect.facebook.net; img-src 'self' data: https://*.facebook.com https://*.fbcdn.net; frame-ancestors 'none'";

const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

function readBody(req) {
  return new Promise((ok, no) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > MAX_BODY) { no(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => ok(Buffer.concat(chunks)));
    req.on('error', no);
  });
}

export function createWhatsApp({ env = process.env, file = null, fetchImpl = fetch, now = Date.now, sleep } = {}) {
  const cfg = loadConfig(env);
  const store = new Store({ file, now });
  const service = createService({ store, cfg, fetchImpl, now, sleep });
  // Credenciais obtidas pelo cadastro incorporado (guardadas no volume, modo 0600) têm prioridade sobre o ambiente.
  // messaging_account_id do bot só vem da ligação (a conta devolvida pelo cadastro), nunca de um valor solto do ambiente.
  const applyConnection = (c) => { if (c?.access_token) cfg.accessToken = c.access_token; if (c?.phone_number_id) cfg.phoneNumberId = c.phone_number_id; if (c?.waba_id) cfg.messagingAccountId = c.waba_id; };
  const ready = store.init().then(() => {
    applyConnection(store.db.settings.meta);
    // Modo empresa única: se o número do ambiente mudou, a empresa existente (e o seu perfil) passa para o novo número.
    const only = store.businesses();
    if (cfg.phoneNumberId && only.length === 1 && only[0].phone_number_id !== cfg.phoneNumberId) {
      only[0].phone_number_id = cfg.phoneNumberId;
      return store.save();
    }
    if (cfg.phoneNumberId && !store.businessByPhone(cfg.phoneNumberId)) {
      store.ensureBusiness({ name: env.BUSINESS_NAME || 'Minha empresa', phone_number_id: cfg.phoneNumberId, language: cfg.language });
      return store.save();
    }
  });

  const send = (res, code, body, headers = {}) => {
    const isStr = typeof body === 'string';
    res.writeHead(code, { 'content-type': isStr ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
    res.end(isStr ? body : JSON.stringify(body));
  };

  // ── webhook ──────────────────────────────────────────────────────────────────────────────────
  async function webhook(req, res, url) {
    if (req.method === 'GET') {
      const q = url.searchParams;
      if (q.get('hub.mode') === 'subscribe' && cfg.verifyToken && safeEq(q.get('hub.verify_token') ?? '', cfg.verifyToken)) return send(res, 200, q.get('hub.challenge') ?? '');
      return send(res, 403, 'Forbidden');
    }
    if (req.method !== 'POST') return send(res, 405, 'Method Not Allowed');
    let raw;
    try { raw = await readBody(req); } catch (e) { return send(res, e.code === 413 ? 413 : 400, 'Bad Request'); }
    if (!verifySignature(raw, req.headers['x-hub-signature-256'], cfg.appSecret)) return send(res, 401, 'Invalid signature');
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return send(res, 400, 'Bad JSON'); }
    await ready;
    try { await service.ingest(body); } catch (e) {
      console.error('[whatsapp] falha ao registrar evento:', e?.message);
      return send(res, 500, 'Error'); // a Meta reenvia; a deduplicação garante idempotência
    }
    return send(res, 200, 'OK');
  }

  // ── painel ───────────────────────────────────────────────────────────────────────────────────
  const token = () => createHmac('sha256', cfg.adminSecret).update('wa-admin-session-v1').digest('hex');
  const authed = (req) => {
    if (!cfg.adminSecret) return false;
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (bearer && safeEq(bearer[1], cfg.adminSecret)) return true;
    const m = /(?:^|;\s*)wa_admin=([a-f0-9]+)/.exec(req.headers.cookie || '');
    return !!m && safeEq(m[1], token());
  };
  const fails = new Map();
  const ipOf = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const blocked = (ip) => { const f = fails.get(ip); if (!f) return false; if (now() - f.t > 600_000) { fails.delete(ip); return false; } return f.n >= 8; };

  const view = {
    contact: (c) => ({ id: c.id, name: c.name, whatsapp_id: c.whatsapp_id, created_at: c.created_at, last_interaction: c.last_interaction }),
    message: (m) => ({ id: m.id, direction: m.direction, content: m.content, type: m.message_type, status: m.status, timestamp: m.timestamp, input_tokens: m.input_tokens, output_tokens: m.output_tokens, source: m.source || null, error: m.error || null }),
    business: (b) => ({ id: b.id, name: b.name, phone_number_id: b.phone_number_id, language: b.language, active: b.active, system_prompt: b.system_prompt, profile: b.profile }),
  };

  function stats(bid) {
    const msgs = store.db.messages.filter((m) => m.business_id === bid);
    const day = now() - 86400_000;
    const sum = (a, k) => a.reduce((s, m) => s + (m[k] || 0), 0);
    const out = msgs.filter((m) => m.direction === 'out');
    return {
      messages_in: msgs.filter((m) => m.direction === 'in').length,
      messages_out: out.length,
      messages_in_24h: msgs.filter((m) => m.direction === 'in' && m.timestamp >= day).length,
      messages_out_24h: out.filter((m) => m.timestamp >= day).length,
      input_tokens: sum(out, 'input_tokens'), output_tokens: sum(out, 'output_tokens'),
      contacts: store.contacts(bid).length, conversations: store.conversations(bid).length,
      handoff: store.conversations(bid).filter((c) => c.status === 'handoff').length,
      jobs_pending: store.jobs(bid, 'pending').length, jobs_failed: store.jobs(bid, 'failed').length,
      send_failures: out.filter((m) => m.status === 'failed').length,
    };
  }

  // Custo estimado da Fireworks = tokens × preço por milhão informado no painel. A Meta não é cobrada aqui:
  // respostas dentro da janela de 24h são mensagens de serviço (grátis até o limite mensal da Meta, ver Billing Hub).
  function costs(bid, days) {
    const pr = store.pricing(), tz = env.COSTS_TIMEZONE || 'America/Sao_Paulo';
    const price = (i, o) => (i / 1e6) * pr.input_per_m + (o / 1e6) * pr.output_per_m;
    const dayOf = (t) => new Date(t).toLocaleDateString('sv-SE', { timeZone: tz });
    const agg = () => ({ calls: 0, input: 0, output: 0, cost: 0 });
    const add = (a, u) => { a.calls++; a.input += u.input; a.output += u.output; a.cost += price(u.input, u.output); };
    const rows = store.usage(bid), t = now();
    const totals = { today: agg(), d7: agg(), d30: agg(), all: agg() }, discarded = agg(), byDay = new Map(), byConv = new Map();
    for (const u of rows) {
      add(totals.all, u);
      if (dayOf(u.ts) === dayOf(t)) add(totals.today, u);
      if (u.ts >= t - 7 * 86400_000) add(totals.d7, u);
      if (u.ts >= t - 30 * 86400_000) add(totals.d30, u);
      if (u.kind === 'discarded') add(discarded, u);
      const d = dayOf(u.ts); if (!byDay.has(d)) byDay.set(d, { day: d, ...agg(), messages_in: 0, messages_out: 0 }); add(byDay.get(d), u);
      if (!byConv.has(u.conversation_id)) byConv.set(u.conversation_id, { id: u.conversation_id, ...agg() }); add(byConv.get(u.conversation_id), u);
    }
    for (const m of store.db.messages) {
      if (m.business_id !== bid) continue;
      const d = dayOf(m.timestamp); if (!byDay.has(d)) byDay.set(d, { day: d, ...agg(), messages_in: 0, messages_out: 0 });
      byDay.get(d)[m.direction === 'in' ? 'messages_in' : 'messages_out']++;
    }
    const daily = []; // dias consecutivos, inclusive sem uso
    for (let i = days - 1; i >= 0; i--) { const d = dayOf(t - i * 86400_000); daily.push(byDay.get(d) || { day: d, ...agg(), messages_in: 0, messages_out: 0 }); }
    const per_conversation = [...byConv.values()].sort((a, b) => b.cost - a.cost || b.output - a.output).slice(0, 10).map((c) => {
      const conv = store.conversation(bid, c.id), ct = conv && store.getContact(bid, conv.contact_id);
      return { ...c, name: ct ? (ct.name || ct.whatsapp_id) : '(apagado)' };
    });
    const sent = store.db.messages.filter((m) => m.business_id === bid && m.direction === 'out' && m.source !== 'human').length;
    return {
      pricing: pr, priced: pr.input_per_m > 0 || pr.output_per_m > 0, model: cfg.fwModel || null,
      totals, discarded, daily, per_conversation,
      avg_cost_per_reply: sent ? totals.all.cost / sent : 0, avg_tokens_per_reply: sent ? (totals.all.input + totals.all.output) / sent : 0,
      projection_30d: totals.d7.cost / 7 * 30,
      meta_note: 'A Meta não cobra aqui: as respostas são dentro da janela de 24 h (mensagens de serviço). Confirme o limite gratuito e a fatura no Billing Hub da Meta.',
    };
  }

  async function admin(req, res, url) {
    const path = url.pathname.slice(ADMIN.length) || '/';
    if (req.method === 'GET' && (path === '/' || path === '')) {
      const html = await readFile(PAGE);
      return send(res, 200, html.toString('utf8'), { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'", 'x-robots-tag': 'noindex' });
    }
    if (req.method === 'GET' && path === '/teste-envio') {
      const html = await readFile(TEST_PAGE);
      return send(res, 200, html.toString('utf8'), { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'", 'x-robots-tag': 'noindex' });
    }
    if (req.method === 'GET' && path === '/conectar') {
      const html = await readFile(CONNECT_PAGE);
      return send(res, 200, html.toString('utf8'), { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CONNECT_CSP, 'x-robots-tag': 'noindex' });
    }
    if (!path.startsWith('/api/')) return send(res, 404, 'Not found');
    if (!cfg.adminSecret) return send(res, 503, { error: 'ADMIN_SECRET não configurado.' });
    const api = path.slice(4);
    const ip = ipOf(req);

    if (api === '/login' && req.method === 'POST') {
      if (blocked(ip)) return send(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos.' });
      let b; try { b = JSON.parse((await readBody(req)).toString() || '{}'); } catch { return send(res, 400, { error: 'JSON inválido' }); }
      if (typeof b.secret === 'string' && safeEq(b.secret, cfg.adminSecret)) {
        fails.delete(ip);
        const secure = /https/i.test(req.headers['x-forwarded-proto'] || '') ? '; Secure' : '';
        return send(res, 200, { ok: true }, { 'set-cookie': `wa_admin=${token()}; HttpOnly; SameSite=Strict; Path=/admin/whatsapp; Max-Age=${7 * 86400}${secure}` });
      }
      const f = fails.get(ip); if (!f || now() - f.t > 600_000) fails.set(ip, { n: 1, t: now() }); else f.n++;
      return send(res, 401, { error: 'Segredo inválido' });
    }
    if (api === '/logout' && req.method === 'POST') return send(res, 200, { ok: true }, { 'set-cookie': 'wa_admin=; HttpOnly; SameSite=Strict; Path=/admin/whatsapp; Max-Age=0' });
    if (!authed(req)) return send(res, 401, { error: 'Não autenticado' });
    if (req.method !== 'GET' && !/application\/json/.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'Use application/json' });
    await ready;

    let body = {};
    if (req.method !== 'GET' && req.method !== 'DELETE') { try { body = JSON.parse((await readBody(req)).toString() || '{}'); } catch { return send(res, 400, { error: 'JSON inválido' }); } }
    // ── envio de teste (o "cURL do Try it out" dentro do site, para o vídeo do App Review) ──
    // O token é opcional: o do "Try it out" (24 h) pode ser colado só para este envio; não é guardado nem registado.
    if (api === '/test-send' && req.method === 'POST') {
      const pid = String(body.phone_number_id || cfg.phoneNumberId || ''), to = String(body.to || '').replace(/\D/g, '');
      const tk = typeof body.token === 'string' && body.token.trim() ? body.token.trim() : cfg.accessToken;
      const tpl = /^[a-z0-9_]{1,512}$/.test(body.template || '') ? body.template : 'hello_world';
      const lang = /^[a-z]{2}(_[A-Z]{2})?$/.test(body.language || '') ? body.language : 'en_US';
      if (!/^\d+$/.test(pid)) return send(res, 400, { error: 'phone_number_id inválido.' });
      if (to.length < 8 || to.length > 15) return send(res, 400, { error: 'Número de destino inválido (use DDI+DDD+número).' });
      if (!tk || /\s/.test(tk)) return send(res, 400, { error: 'Token inválido.' });
      const acct = String(body.messaging_account_id || '').trim();
      if (acct && !/^\d+$/.test(acct)) return send(res, 400, { error: 'ID da conta de mensagens inválido.' });
      try {
        const text = typeof body.text === 'string' ? body.text.trim().slice(0, 1000) : '';
        const r = text
          ? await sendTextAs({ cfg, fetchImpl, phoneNumberId: pid, to, body: text, token: tk, messagingAccountId: acct || cfg.messagingAccountId })
          : await sendTemplate({ cfg, fetchImpl, phoneNumberId: pid, to, name: tpl, language: lang, token: tk, messagingAccountId: acct || cfg.messagingAccountId });
        console.log('[whatsapp] envio de teste aceite pela Meta');
        return send(res, 200, { ok: true, message_id: r.id, phone_number_id: pid, to, template: text ? null : tpl, type: text ? 'text' : 'template' });
      } catch (e) {
        if (e instanceof ApiError) return send(res, 422, { error: e.message.split(tk).join('[token]') });
        throw e;
      }
    }

    // ── cadastro incorporado (coexistência) ──
    const connView = () => { const c = store.db.settings.meta; return c ? { waba_id: c.waba_id, phone_number_id: c.phone_number_id, display: c.display, verified_name: c.verified_name, platform_type: c.platform_type, coexistence: c.coexistence, sync: c.sync, connected_at: c.connected_at } : null; };
    if (api === '/connect' && req.method === 'GET') return send(res, 200, { app_id: cfg.appId || null, config_id: cfg.esConfigId || null, graph_version: cfg.graphVersion, ready: !!(cfg.appId && cfg.esConfigId && cfg.appSecret), connection: connView() });
    if (api === '/connect' && req.method === 'POST') {
      try {
        const r = await completeEmbeddedSignup({ cfg, fetchImpl, code: body.code, wabaId: body.waba_id, phoneNumberId: body.phone_number_id });
        store.db.settings.meta = { access_token: r.accessToken, waba_id: r.wabaId, phone_number_id: r.phoneNumberId, display: r.display, verified_name: r.verifiedName, platform_type: r.platformType, coexistence: r.coexistence, sync: r.sync, connected_at: now() };
        applyConnection(store.db.settings.meta);
        const list = store.businesses();
        if (list.length === 1) list[0].phone_number_id = r.phoneNumberId; // empresa única: o perfil acompanha o número
        else if (!store.businessByPhone(r.phoneNumberId)) store.ensureBusiness({ name: r.verifiedName || 'Minha empresa', phone_number_id: r.phoneNumberId, language: cfg.language });
        await store.save();
        console.log(`[whatsapp] número ligado pelo cadastro incorporado (coexistência=${r.coexistence})`);
        return send(res, 200, { ok: true, steps: r.steps, connection: connView() });
      } catch (e) {
        if (e instanceof ApiError) return send(res, 422, { error: e.message });
        throw e;
      }
    }

    const biz = store.business(Number(url.searchParams.get('b'))) || store.businesses()[0];
    if (api === '/me') return send(res, 200, { ok: true, businesses: store.businesses().map((b) => ({ id: b.id, name: b.name })), ai_enabled: store.aiEnabled(cfg.aiEnabled), configured: { meta: !!(cfg.accessToken && cfg.appSecret && cfg.verifyToken), fireworks: !!(cfg.fwKey && cfg.fwModel), model: cfg.fwModel || null, debounce_s: cfg.debounceMs / 1000, callback_url: `${cfg.publicBaseUrl || ''}/api/webhooks/whatsapp` } });
    if (!biz) return send(res, 409, { error: 'Nenhuma empresa cadastrada. Defina WHATSAPP_PHONE_NUMBER_ID.' });
    const bid = biz.id;
    let m;

    if (api === '/stats') return send(res, 200, stats(bid));
    if (api === '/settings' && req.method === 'PUT') { store.setAiEnabled(body.ai_enabled); await store.save(); return send(res, 200, { ai_enabled: store.aiEnabled(cfg.aiEnabled) }); }
    if (api === '/costs' && req.method === 'GET') return send(res, 200, costs(bid, Math.min(90, Math.max(1, Number(url.searchParams.get('days')) || 30))));
    if (api === '/pricing' && req.method === 'PUT') {
      const n = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
      store.setPricing({ input_per_m: n(body.input_per_m), output_per_m: n(body.output_per_m), currency: String(body.currency || 'USD').slice(0, 4).toUpperCase() });
      await store.save(); return send(res, 200, store.pricing());
    }
    if (api === '/business' && req.method === 'GET') return send(res, 200, view.business(biz));
    if (api === '/business' && req.method === 'PUT') {
      const patch = {};
      if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim().slice(0, 120);
      if (body.language === 'pt-PT' || body.language === 'pt-BR') patch.language = body.language;
      if (typeof body.active === 'boolean') patch.active = body.active;
      if (typeof body.system_prompt === 'string') patch.system_prompt = body.system_prompt.slice(0, 8000);
      if (body.profile && typeof body.profile === 'object') patch.profile = Object.fromEntries(Object.entries(body.profile).map(([k, v]) => [k, String(v ?? '').slice(0, 6000)]));
      store.updateBusiness(bid, patch); await store.save();
      return send(res, 200, view.business(store.business(bid)));
    }
    if (api === '/conversations' && req.method === 'GET') {
      const rows = store.conversations(bid).map((c) => {
        const ms = store.messages(bid, c.id), last = ms[ms.length - 1], ct = store.getContact(bid, c.contact_id);
        return { id: c.id, status: c.status, ai_enabled: c.ai_enabled, contact: ct && view.contact(ct), last: last ? { content: last.content.slice(0, 120), direction: last.direction, timestamp: last.timestamp } : null, unanswered: store.hasUnanswered(bid, c.id), count: ms.length };
      }).sort((a, b) => (b.last?.timestamp || 0) - (a.last?.timestamp || 0));
      return send(res, 200, rows);
    }
    if ((m = /^\/conversations\/(\d+)$/.exec(api))) {
      const conv = store.conversation(bid, Number(m[1]));
      if (!conv) return send(res, 404, { error: 'Conversa não encontrada' });
      if (req.method === 'GET') {
        const last = store.lastInbound(bid, conv.id);
        return send(res, 200, { ...conv, contact: view.contact(store.getContact(bid, conv.contact_id)), window_open: !!last && now() - last.timestamp <= cfg.windowMs, messages: store.messages(bid, conv.id).map(view.message) });
      }
      if (req.method === 'PATCH') {
        if (typeof body.ai_enabled === 'boolean') { conv.ai_enabled = body.ai_enabled; if (body.ai_enabled && conv.status === 'handoff') conv.status = 'open'; }
        if (body.status === 'open' || body.status === 'closed' || body.status === 'handoff') conv.status = body.status;
        await store.save(); return send(res, 200, conv);
      }
    }
    if ((m = /^\/conversations\/(\d+)\/send$/.exec(api)) && req.method === 'POST') {
      try { return send(res, 200, view.message(await service.sendManual(bid, Number(m[1]), body.text))); } catch (e) {
        if (e instanceof ApiError) return send(res, e.transient ? 502 : 422, { error: e.message });
        throw e;
      }
    }
    if (api === '/contacts' && req.method === 'GET') return send(res, 200, store.contacts(bid).map(view.contact).sort((a, b) => b.last_interaction - a.last_interaction));
    if ((m = /^\/contacts\/(\d+)$/.exec(api)) && req.method === 'DELETE') { // direito ao apagamento (LGPD/RGPD)
      const ok = store.eraseContact(bid, Number(m[1])); await store.save();
      return send(res, ok ? 200 : 404, { ok });
    }
    if (api === '/jobs' && req.method === 'GET') return send(res, 200, store.jobs(bid, url.searchParams.get('status') || undefined).slice(-100).reverse().map((j) => ({ id: j.id, conversation_id: j.conversation_id, status: j.status, attempts: j.attempts, last_error: j.last_error, note: j.note || null, created_at: j.created_at })));
    if ((m = /^\/jobs\/(\d+)\/retry$/.exec(api)) && req.method === 'POST') {
      const j = store.job(bid, Number(m[1]));
      if (!j || j.status !== 'failed') return send(res, 404, { error: 'Job não encontrado ou não falhou' });
      Object.assign(j, { status: 'pending', attempts: 0, run_at: now(), last_error: null }); await store.save();
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'Rota não encontrada' });
  }

  /** Retorna true se tratou a requisição. */
  async function handle(req, res, url) {
    try {
      if (url.pathname === '/api/webhooks/whatsapp') { await webhook(req, res, url); return true; }
      if (url.pathname === ADMIN || url.pathname.startsWith(ADMIN + '/')) { await admin(req, res, url); return true; }
    } catch (e) {
      console.error('[whatsapp] erro:', e?.message);
      if (!res.headersSent) send(res, 500, { error: 'Erro interno' });
      return true;
    }
    return false;
  }

  const health = () => ({ whatsapp: { webhook_ready: !!(cfg.verifyToken && cfg.appSecret), send_ready: !!cfg.accessToken, ai_ready: !!(cfg.fwKey && cfg.fwModel), queue: store.pendingCount() } });
  const start = async () => { await ready; service.start(); };
  return { handle, start, stop: () => service.stop(), health, store, service, cfg, ready };
}
