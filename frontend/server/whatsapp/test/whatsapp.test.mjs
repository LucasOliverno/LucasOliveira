// Testes com mocks de Meta e Fireworks: nenhuma chamada real, nenhum crédito, nenhuma mensagem enviada.
//   npm run test:whatsapp
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { createWhatsApp } from '../index.mjs';
import { parseEvents } from '../meta.mjs';

const SECRET = 'app-secret-test', VERIFY = 'verify-test', PID = '111', PID2 = '222', ADMIN = 'admin-secret-test';
const sign = (raw) => 'sha256=' + createHmac('sha256', SECRET).update(raw).digest('hex');

function event(msgs, { pid = PID, display = '351900000000', statuses } = {}) {
  return { object: 'whatsapp_business_account', entry: [{ id: 'w', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: display, phone_number_id: pid }, contacts: [{ wa_id: msgs[0]?.from, profile: { name: 'Ana' } }], ...(msgs.length ? { messages: msgs } : {}), ...(statuses ? { statuses } : {}) } }] }] };
}
const msg = (id, text, from = '351911111111', ts = Math.floor(Date.now() / 1000)) => ({ from, id, timestamp: String(ts), type: 'text', text: { body: text } });

async function setup({ env = {}, fireworks, meta, now } = {}) {
  const calls = { fw: [], meta: [] };
  const fetchImpl = async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (String(url).includes('fireworks')) {
      calls.fw.push(body);
      return (fireworks ?? (() => ({ status: 200, json: { choices: [{ message: { content: 'Olá! Sou o assistente virtual.' } }], usage: { prompt_tokens: 50, completion_tokens: 9 } } })))(body, calls.fw.length);
    }
    calls.meta.push({ url: String(url), method: opts.method || 'GET', auth: opts.headers?.authorization, body });
    return (meta ?? ((b, n) => ({ status: 200, json: { messages: [{ id: `wamid.OUT${n}` }] } })))(body, calls.meta.length, String(url), opts.method || 'GET');
  };
  const wrapped = async (url, opts) => {
    const r = await fetchImpl(url, opts);
    if (r instanceof Error) throw r;
    return { ok: r.status < 400, status: r.status, json: async () => r.json };
  };
  const wa = createWhatsApp({
    env: { WHATSAPP_ACCESS_TOKEN: 'tok-secret-123', WHATSAPP_PHONE_NUMBER_ID: PID, WHATSAPP_VERIFY_TOKEN: VERIFY, META_APP_SECRET: SECRET, FIREWORKS_API_KEY: 'fw-key-123456', FIREWORKS_MODEL: 'accounts/x/models/m', ADMIN_SECRET: ADMIN, MESSAGE_DEBOUNCE_SECONDS: '5', FIREWORKS_BACKOFF_MS: '1', ...env },
    fetchImpl: wrapped, now, sleep: async () => {},
  });
  await wa.ready;
  const server = createServer((req, res) => { wa.handle(req, res, new URL(req.url, 'http://x')).then((ok) => { if (!ok) { res.writeHead(404); res.end(); } }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (obj, { sig = true, raw } = {}) => {
    const body = raw ?? JSON.stringify(obj);
    return fetch(base + '/api/webhooks/whatsapp', { method: 'POST', headers: { 'content-type': 'application/json', ...(sig ? { 'x-hub-signature-256': sig === true ? sign(body) : sig } : {}) }, body });
  };
  return { wa, calls, base, post, close: () => { server.closeAllConnections?.(); server.close(); } };
}
const clock = (t0 = Date.now()) => { let t = t0; const f = () => t; f.adv = (ms) => { t += ms; }; return f; };

test('GET: verificação correta devolve o challenge em texto puro', async () => {
  const s = await setup();
  const r = await fetch(`${s.base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=12345`);
  assert.equal(r.status, 200); assert.equal(await r.text(), '12345'); assert.match(r.headers.get('content-type'), /text\/plain/);
  s.close();
});

test('GET: token inválido ou modo errado => 403', async () => {
  const s = await setup();
  assert.equal((await fetch(`${s.base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=1`)).status, 403);
  assert.equal((await fetch(`${s.base}/api/webhooks/whatsapp?hub.mode=outro&hub.verify_token=${VERIFY}&hub.challenge=1`)).status, 403);
  s.close();
});

test('GET: sem WHATSAPP_VERIFY_TOKEN configurado nunca verifica', async () => {
  const s = await setup({ env: { WHATSAPP_VERIFY_TOKEN: '' } });
  assert.equal((await fetch(`${s.base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=&hub.challenge=1`)).status, 403);
  s.close();
});

test('POST: assinatura inválida, ausente ou mal formada é rejeitada e nada é gravado', async () => {
  const s = await setup();
  const ev = event([msg('wamid.A', 'oi')]);
  assert.equal((await s.post(ev, { sig: 'sha256=' + '0'.repeat(64) })).status, 401);
  assert.equal((await s.post(ev, { sig: false })).status, 401);
  assert.equal((await s.post(ev, { sig: 'lixo' })).status, 401);
  assert.equal(s.wa.store.db.messages.length, 0);
  s.close();
});

test('POST: assinatura válida persiste a mensagem e agenda job antes de responder 200', async () => {
  const s = await setup();
  const r = await s.post(event([msg('wamid.A', 'Olá')]));
  assert.equal(r.status, 200);
  const db = s.wa.store.db;
  assert.equal(db.messages.length, 1); assert.equal(db.messages[0].content, 'Olá'); assert.equal(db.messages[0].direction, 'in');
  assert.equal(db.jobs.length, 1); assert.equal(db.contacts[0].name, 'Ana');
  assert.equal(s.calls.fw.length, 0, 'inferência não corre dentro do webhook');
  s.close();
});

test('fluxo completo: WhatsApp -> Fireworks -> WhatsApp (após o debounce)', async () => {
  const now = clock(); const s = await setup({ now });
  await s.post(event([msg('wamid.A', 'Quais os serviços?', '351911111111', Math.floor(now() / 1000))]));
  assert.equal(await s.wa.service.tick(), 0, 'antes do debounce nada acontece');
  now.adv(5100);
  assert.equal(await s.wa.service.tick(), 1);
  assert.equal(s.calls.meta.length, 1);
  const out = s.calls.meta[0];
  assert.match(out.url, /graph\.facebook\.com\/v25\.0\/111\/messages$/);
  assert.equal(out.auth, 'Bearer tok-secret-123');
  assert.deepEqual(out.body, { messaging_product: 'whatsapp', recipient_type: 'individual', to: '351911111111', type: 'text', text: { preview_url: false, body: 'Olá! Sou o assistente virtual.' } });
  const sent = s.wa.store.db.messages.find((m) => m.direction === 'out');
  assert.equal(sent.whatsapp_message_id, 'wamid.OUT1'); assert.equal(sent.input_tokens, 50); assert.equal(sent.output_tokens, 9);
  assert.equal(s.calls.fw[0].model, 'accounts/x/models/m'); assert.equal(s.calls.fw[0].messages[0].role, 'system');
  s.close();
});

test('raciocínio interno (<think>) nunca chega ao cliente', async () => {
  const now = clock();
  const s = await setup({ now, fireworks: () => ({ status: 200, json: { choices: [{ message: { content: '<think>plano secreto</think>Resposta final.' } }], usage: {} } }) });
  await s.post(event([msg('wamid.A', 'oi', '351911111111', Math.floor(now() / 1000))])); now.adv(6000); await s.wa.service.tick();
  assert.equal(s.calls.meta[0].body.text.body, 'Resposta final.');
  s.close();
});

test('eventos duplicados (mesmo wamid) são processados uma única vez', async () => {
  const now = clock(); const s = await setup({ now });
  const ev = event([msg('wamid.A', 'oi', '351911111111', Math.floor(now() / 1000))]);
  await s.post(ev); await s.post(ev);
  assert.equal(s.wa.store.db.messages.length, 1); assert.equal(s.wa.store.db.jobs.length, 1);
  now.adv(6000); await s.wa.service.tick(); await s.post(ev); now.adv(6000); await s.wa.service.tick();
  assert.equal(s.calls.meta.length, 1, 'uma só resposta');
  s.close();
});

test('evento com várias mensagens/entries/changes é percorrido por inteiro', async () => {
  const ev = event([msg('w1', 'a'), msg('w2', 'b', '351922222222')]);
  ev.entry.push(structuredClone(ev.entry[0])); ev.entry[1].changes[0].value.messages = [msg('w3', 'c')];
  assert.deepEqual(parseEvents(ev).messages.map((m) => m.id), ['w1', 'w2', 'w3']);
  const s = await setup(); await s.post(ev);
  assert.equal(s.wa.store.db.messages.length, 3); assert.equal(s.wa.store.db.contacts.length, 2);
  s.close();
});

test('eventos de status e mensagens da própria empresa são ignorados (status só atualiza entrega)', async () => {
  const now = clock(); const s = await setup({ now });
  await s.post(event([msg('wamid.A', 'oi', '351911111111', Math.floor(now() / 1000))])); now.adv(6000); await s.wa.service.tick();
  const jobsBefore = s.wa.store.db.jobs.length;
  await s.post(event([], { statuses: [{ id: 'wamid.OUT1', status: 'delivered', recipient_id: '351911111111' }] }));
  assert.equal(s.wa.store.db.messages.find((m) => m.direction === 'out').status, 'delivered');
  await s.post(event([msg('wamid.ECO', 'eco da empresa', '351900000000')])); // from == display_phone_number
  assert.equal(s.wa.store.db.jobs.length, jobsBefore); assert.equal(s.wa.store.db.messages.filter((m) => m.direction === 'in').length, 1);
  s.close();
});

test('debounce: mensagens consecutivas geram UMA resposta com todo o contexto', async () => {
  const now = clock(); const s = await setup({ now });
  const ts = () => Math.floor(now() / 1000);
  await s.post(event([msg('w1', 'olá', '351911111111', ts())])); now.adv(3000);
  await s.post(event([msg('w2', 'queria saber preços', '351911111111', ts())])); now.adv(3000);
  assert.equal(await s.wa.service.tick(), 0, '3s após a última ainda dentro do debounce');
  now.adv(2500); await s.wa.service.tick();
  assert.equal(s.calls.meta.length, 1); assert.equal(s.calls.fw.length, 1);
  const last = s.calls.fw[0].messages.at(-1);
  assert.equal(last.role, 'user'); assert.match(last.content, /olá\nqueria saber preços/);
  s.close();
});

test('memória: a 2.ª resposta recebe o histórico completo da conversa', async () => {
  const now = clock(); const s = await setup({ now });
  const ts = () => Math.floor(now() / 1000);
  await s.post(event([msg('w1', 'primeira', '351911111111', ts())])); now.adv(6000); await s.wa.service.tick();
  await s.post(event([msg('w2', 'segunda', '351911111111', ts())])); now.adv(6000); await s.wa.service.tick();
  assert.deepEqual(s.calls.fw[1].messages.slice(1).map((m) => m.role), ['user', 'assistant', 'user']);
  s.close();
});

test('IA desativada (global e por conversa) => não chama Fireworks nem Meta', async () => {
  const now = clock(); const s = await setup({ now });
  const ts = () => Math.floor(now() / 1000);
  s.wa.store.setAiEnabled(false);
  await s.post(event([msg('w1', 'oi', '351911111111', ts())])); now.adv(6000); await s.wa.service.tick();
  assert.equal(s.calls.fw.length + s.calls.meta.length, 0);
  s.wa.store.setAiEnabled(true); s.wa.store.db.conversations[0].ai_enabled = false;
  await s.post(event([msg('w2', 'oi?', '351911111111', ts())])); now.adv(6000); await s.wa.service.tick();
  assert.equal(s.calls.fw.length + s.calls.meta.length, 0);
  s.close();
});

test('janela de 24h: sem mensagem do cliente nas últimas 24h não envia', async () => {
  const now = clock(); const s = await setup({ now });
  await s.post(event([msg('w1', 'oi', '351911111111', Math.floor(now() / 1000))]));
  now.adv(25 * 3600_000); await s.wa.service.tick();
  assert.equal(s.calls.meta.length, 0); assert.equal(s.calls.fw.length, 0);
  assert.equal(s.wa.store.db.jobs[0].note, 'skipped:janela_24h_fechada');
  await assert.rejects(s.wa.service.sendManual(1, s.wa.store.db.conversations[0].id, 'olá'), /24h/);
  s.close();
});

test('falha transitória da Fireworks: retry com backoff dentro da chamada e sucesso', async () => {
  const now = clock();
  const s = await setup({ now, fireworks: (b, n) => n < 3 ? { status: 503, json: { error: { message: 'busy' } } } : { status: 200, json: { choices: [{ message: { content: 'ok' } }], usage: {} } } });
  await s.post(event([msg('w1', 'oi', '351911111111', Math.floor(now() / 1000))])); now.adv(6000); await s.wa.service.tick();
  assert.equal(s.calls.fw.length, 3); assert.equal(s.calls.meta.length, 1);
  s.close();
});

test('falha persistente da Fireworks: job reagendado, depois marcado failed (sem enviar nada)', async () => {
  const now = clock();
  const s = await setup({ now, env: { JOB_MAX_ATTEMPTS: '2', FIREWORKS_RETRIES: '1' }, fireworks: () => ({ status: 500, json: {} }) });
  await s.post(event([msg('w1', 'oi', '351911111111', Math.floor(now() / 1000))])); now.adv(6000);
  await s.wa.service.tick(); assert.equal(s.wa.store.db.jobs[0].status, 'pending');
  now.adv(10_000); await s.wa.service.tick();
  assert.equal(s.wa.store.db.jobs[0].status, 'failed'); assert.match(s.wa.store.db.jobs[0].last_error, /Fireworks HTTP 500/);
  assert.equal(s.calls.meta.length, 0);
  s.close();
});

test('erro permanente da Fireworks (401) não repete', async () => {
  const now = clock(); const s = await setup({ now, fireworks: () => ({ status: 401, json: { error: { message: 'bad key' } } }) });
  await s.post(event([msg('w1', 'oi', '351911111111', Math.floor(now() / 1000))])); now.adv(6000); await s.wa.service.tick();
  assert.equal(s.wa.store.db.jobs[0].status, 'failed'); assert.equal(s.calls.fw.length, 1);
  s.close();
});

test('timeout/falha de rede da Meta: reenvia sem pagar nova inferência; sem duplicar resposta', async () => {
  const now = clock();
  const s = await setup({ now, meta: (b, n) => n === 1 ? new Error('timeout') : { status: 200, json: { messages: [{ id: 'wamid.OK' }] } } });
  await s.post(event([msg('w1', 'oi', '351911111111', Math.floor(now() / 1000))])); now.adv(6000);
  await s.wa.service.tick(); assert.equal(s.wa.store.db.jobs[0].status, 'pending'); assert.match(s.wa.store.db.jobs[0].last_error, /Meta/);
  now.adv(6000); await s.wa.service.tick();
  assert.equal(s.calls.fw.length, 1, 'inferência reaproveitada'); assert.equal(s.calls.meta.length, 2);
  assert.equal(s.wa.store.db.messages.filter((m) => m.direction === 'out').length, 1);
  s.close();
});

test('erro da Meta 4xx (token inválido) falha sem repetir e o erro não vaza o token', async () => {
  const now = clock(); const s = await setup({ now, meta: () => ({ status: 401, json: { error: { code: 190, message: 'Invalid OAuth access token' } } }) });
  await s.post(event([msg('w1', 'oi', '351911111111', Math.floor(now() / 1000))])); now.adv(6000); await s.wa.service.tick();
  const j = s.wa.store.db.jobs[0];
  assert.equal(j.status, 'failed'); assert.ok(!j.last_error.includes('tok-secret-123')); assert.match(j.last_error, /190/);
  s.close();
});

test('isolamento entre empresas: mesmos números em empresas distintas não se misturam', async () => {
  const now = clock(); const s = await setup({ now });
  s.wa.store.ensureBusiness({ name: 'Outra', phone_number_id: PID2, language: 'pt-PT' });
  const ts = () => Math.floor(now() / 1000);
  await s.post(event([msg('w1', 'para A', '351911111111', ts())], { pid: PID }));
  await s.post(event([msg('w1', 'para B', '351911111111', ts())], { pid: PID2 })); // mesmo wamid e mesmo cliente, outro negócio
  const st = s.wa.store;
  assert.equal(st.db.messages.length, 2); assert.equal(st.db.contacts.length, 2); assert.equal(st.db.conversations.length, 2);
  assert.equal(st.messages(1, st.db.conversations[0].id).length, 1); assert.equal(st.messages(1, st.db.conversations[1].id).length, 0, 'conversa de B invisível para A');
  assert.equal(st.conversation(1, st.db.conversations[1].id), null);
  assert.equal(st.getContact(1, st.db.contacts[1].id), null);
  now.adv(6000); await s.wa.service.tick();
  assert.deepEqual(s.calls.meta.map((c) => c.url.match(/\/(\d+)\/messages/)[1]).sort(), [PID, PID2]);
  assert.match(JSON.stringify(s.calls.fw[0].messages), /para A/); assert.doesNotMatch(JSON.stringify(s.calls.fw[0].messages), /para B/);
  s.close();
});

test('número desconhecido (phone_number_id sem empresa) é ignorado', async () => {
  const s = await setup(); await s.post(event([msg('w1', 'oi')], { pid: '999' }));
  assert.equal(s.wa.store.db.messages.length, 0); s.close();
});

test('encaminhamento humano: marcador é removido e a IA desliga nessa conversa', async () => {
  const now = clock();
  const s = await setup({ now, fireworks: () => ({ status: 200, json: { choices: [{ message: { content: 'Vou passar a um colega. [[HUMANO]]' } }], usage: {} } }) });
  await s.post(event([msg('w1', 'quero falar com uma pessoa', '351911111111', Math.floor(now() / 1000))])); now.adv(6000); await s.wa.service.tick();
  assert.equal(s.calls.meta[0].body.text.body, 'Vou passar a um colega.');
  assert.equal(s.wa.store.db.conversations[0].status, 'handoff'); assert.equal(s.wa.store.db.conversations[0].ai_enabled, false);
  s.close();
});

test('resposta do modelo nunca contém segredos', async () => {
  const now = clock();
  const s = await setup({ now, fireworks: () => ({ status: 200, json: { choices: [{ message: { content: 'a chave é fw-key-123456 e tok-secret-123' } }], usage: {} } }) });
  await s.post(event([msg('w1', 'qual a chave?', '351911111111', Math.floor(now() / 1000))])); now.adv(6000); await s.wa.service.tick();
  assert.doesNotMatch(s.calls.meta[0].body.text.body, /fw-key|tok-secret/); s.close();
});

test('painel: exige autenticação, login correto abre, envio manual e retenção/apagamento funcionam', async () => {
  const now = clock(); const s = await setup({ now });
  const A = `${s.base}/admin/whatsapp/api`;
  assert.equal((await fetch(`${A}/stats`)).status, 401);
  assert.equal((await fetch(`${A}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"secret":"x"}' })).status, 401);
  const lr = await fetch(`${A}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret: ADMIN }) });
  assert.equal(lr.status, 200); const cookie = lr.headers.get('set-cookie').split(';')[0];
  assert.match(lr.headers.get('set-cookie'), /HttpOnly/);
  const j = (p, o = {}) => fetch(A + p, { ...o, headers: { cookie, 'content-type': 'application/json' } }).then(async (r) => ({ status: r.status, body: await r.json() }));
  await s.post(event([msg('w1', 'oi', '351911111111', Math.floor(now() / 1000))]));
  assert.equal((await j('/conversations')).body.length, 1);
  const sent = await j(`/conversations/${s.wa.store.db.conversations[0].id}/send`, { method: 'POST', body: JSON.stringify({ text: 'Olá, sou humano' }) });
  assert.equal(sent.status, 200); assert.equal(s.calls.meta[0].body.text.body, 'Olá, sou humano');
  assert.equal((await j('/stats')).body.messages_out, 1);
  assert.equal((await j(`/contacts/${s.wa.store.db.contacts[0].id}`, { method: 'DELETE' })).status, 200);
  assert.equal(s.wa.store.db.messages.length, 0);
  assert.equal((await fetch(`${A}/stats`, { headers: { authorization: `Bearer ${ADMIN}` } })).status, 200);
  s.close();
});

test('retenção remove mensagens antigas', async () => {
  const now = clock(); const s = await setup({ now });
  await s.post(event([msg('w1', 'antiga', '351911111111', Math.floor(now() / 1000))]));
  now.adv(91 * 86400_000);
  assert.equal(s.wa.store.purge(90), 1); assert.equal(s.wa.store.db.contacts.length, 0); s.close();
});

test('custos: registra consumo de toda chamada, aplica preço e conta respostas descartadas', async () => {
  const now = clock(); const s = await setup({ now });
  const A = `${s.base}/admin/whatsapp/api`, h = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
  const ts = () => Math.floor(now() / 1000);
  // 1ª resposta enviada normalmente (50 in / 9 out)
  await s.post(event([msg('w1', 'oi', '351911111111', ts())])); now.adv(6000); await s.wa.service.tick();
  // 2ª: chega mensagem nova durante a inferência => resposta descartada, mas o consumo conta
  let injected = false;
  const orig = s.wa.store.lastInbound.bind(s.wa.store);
  s.wa.store.lastInbound = (b, c) => { const r = orig(b, c); if (!injected && s.calls.fw.length === 2) { injected = true; s.wa.store.db.messages.push({ id: 9999, business_id: b, conversation_id: c, direction: 'in', timestamp: now(), content: 'x', message_type: 'text' }); return s.wa.store.db.messages.at(-1); } return r; };
  await s.post(event([msg('w2', 'preços?', '351911111111', ts())])); now.adv(6000); await s.wa.service.tick();
  const sem = await (await fetch(`${A}/costs`, { headers: h })).json();
  assert.equal(sem.priced, false); assert.equal(sem.totals.all.calls, 2); assert.equal(sem.totals.all.input, 100); assert.equal(sem.discarded.calls, 1);
  assert.equal((await fetch(`${A}/pricing`, { method: 'PUT', headers: h, body: JSON.stringify({ input_per_m: 1, output_per_m: 2, currency: 'usd' }) })).status, 200);
  const c = await (await fetch(`${A}/costs?days=7`, { headers: h })).json();
  assert.equal(c.priced, true); assert.equal(c.pricing.currency, 'USD'); assert.equal(c.daily.length, 7);
  assert.ok(Math.abs(c.totals.all.cost - (100 / 1e6 + 18 * 2 / 1e6)) < 1e-12);
  assert.equal(c.per_conversation.length, 1);
  assert.equal((await fetch(`${A}/costs`)).status, 401, 'exige autenticação');
  s.close();
});

// ── Coexistência, cadastro incorporado e raciocínio do modelo ──────────────────────────────────
const echo = (id, to, text, { pid = PID } = {}) => ({ object: 'whatsapp_business_account', entry: [{ id: 'w', changes: [{ field: 'smb_message_echoes', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '351900000000', phone_number_id: pid }, message_echoes: [{ from: '351900000000', to, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }] }] });

test('Fireworks: envia reasoning_effort=none por padrão; vazio não envia o campo', async () => {
  const now = clock();
  const s = await setup({ now });
  await s.post(event([msg('wR1', 'oi', '351911111111', Math.floor(now() / 1000))])); now.adv(6000); await s.wa.service.tick();
  assert.equal(s.calls.fw[0].reasoning_effort, 'none'); s.close();
  const s2 = await setup({ now, env: { FIREWORKS_REASONING_EFFORT: '' } });
  await s2.post(event([msg('wR2', 'oi', '351911111111', Math.floor(now() / 1000))])); now.adv(6000); await s2.wa.service.tick();
  assert.equal('reasoning_effort' in s2.calls.fw[0], false); s2.close();
});

test('coexistência: resposta do dono pelo app (smb_message_echoes) entra no histórico e a IA sai da conversa', async () => {
  const now = clock(); const s = await setup({ now });
  await s.post(event([msg('wE1', 'Bom dia, preciso de um site', '351911111111', Math.floor(now() / 1000))]));
  assert.equal((await s.post(echo('wamid.APP1', '351911111111', 'Olá! Aqui é o Lucas, já te ligo.'))).status, 200);
  const out = s.wa.store.db.messages.find((m) => m.direction === 'out');
  assert.equal(out.source, 'human_app'); assert.equal(out.content, 'Olá! Aqui é o Lucas, já te ligo.');
  const conv = s.wa.store.db.conversations[0];
  assert.equal(conv.status, 'handoff'); assert.equal(conv.ai_enabled, false);
  now.adv(6000); await s.wa.service.tick();
  assert.equal(s.calls.fw.length, 0, 'a IA não responde por cima do humano');
  assert.equal(s.calls.meta.length, 0);
  // eco repetido é ignorado
  await s.post(echo('wamid.APP1', '351911111111', 'Olá! Aqui é o Lucas, já te ligo.'));
  assert.equal(s.wa.store.db.messages.filter((m) => m.direction === 'out').length, 1);
  s.close();
});

test('coexistência: COEX_HUMAN_TAKEOVER=false só regista o eco, sem desligar a IA', async () => {
  const s = await setup({ env: { COEX_HUMAN_TAKEOVER: 'false' } });
  await s.post(echo('wamid.APP2', '351922222222', 'Promoção de hoje'));
  const conv = s.wa.store.db.conversations[0];
  assert.equal(conv.ai_enabled, true); assert.notEqual(conv.status, 'handoff');
  s.close();
});

test('parse: aceita cliente identificado só por ID de utilizador e ignora edições', () => {
  const ev = event([{ from_user_id: 'BR.123abc', id: 'wU1', timestamp: '1', type: 'text', text: { body: 'oi' } }, { from: '351911111111', id: 'wU2', timestamp: '1', type: 'edit', edit: {} }]);
  const { messages } = parseEvents(ev);
  assert.equal(messages.length, 1); assert.equal(messages[0].from, 'BR.123abc');
});

test('cadastro incorporado: troca o código, inscreve a app, sincroniza e passa a usar o novo token e número', async () => {
  const graph = (b, n, url, method) => {
    if (url.includes('/oauth/access_token')) { assert.match(url, /client_id=999/); return { status: 200, json: { access_token: 'biz-token-novo-123' } }; }
    if (url.includes('/555/phone_numbers')) return { status: 200, json: { data: [{ id: '777', display_phone_number: '+55 31 7214-0310' }] } };
    if (url.endsWith('/555/subscribed_apps') && method === 'POST') return { status: 200, json: { success: true } };
    if (/\/777\?fields=/.test(url)) return { status: 200, json: { display_phone_number: '+55 31 7214-0310', verified_name: 'Lucas Oliveira', platform_type: 'CLOUD_API', is_on_biz_app: true } };
    if (url.endsWith('/777/smb_app_data')) return { status: 200, json: { request_id: `req-${b.sync_type}` } };
    return { status: 200, json: { messages: [{ id: `wamid.OUT${n}` }] } };
  };
  const now = clock();
  const s = await setup({ now, meta: graph, env: { META_APP_ID: '999', WHATSAPP_ES_CONFIG_ID: 'cfg-1' } });
  const A = `${s.base}/admin/whatsapp/api`, h = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
  assert.equal((await fetch(`${A}/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401, 'exige autenticação');
  const pre = await (await fetch(`${A}/connect`, { headers: h })).json();
  assert.equal(pre.ready, true); assert.equal(pre.app_id, '999'); assert.equal(pre.connection, null);
  assert.equal((await fetch(`${A}/connect`, { method: 'POST', headers: h, body: JSON.stringify({ code: 'c', waba_id: 'abc' }) })).status, 422, 'valida o waba_id');
  const r = await fetch(`${A}/connect`, { method: 'POST', headers: h, body: JSON.stringify({ code: 'codigo-123', waba_id: '555' }) });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.deepEqual(j.steps, ['token', 'numero', 'inscricao', 'sincronizacao']);
  assert.equal(j.connection.coexistence, true); assert.equal(j.connection.phone_number_id, '777');
  assert.equal(j.connection.sync.history.request_id, 'req-history');
  assert.equal(JSON.stringify(j).includes('biz-token-novo-123'), false, 'o token nunca sai na resposta');
  const sub = s.calls.meta.find((c) => c.url.endsWith('/555/subscribed_apps'));
  assert.equal(sub.auth, 'Bearer biz-token-novo-123');
  assert.equal(s.calls.meta.some((c) => c.url.includes('/register')), false, 'coexistência não regista o número');
  assert.equal(s.wa.store.db.businesses[0].phone_number_id, '777', 'perfil acompanha o número');
  // a mensagem seguinte ao novo número é respondida com o token novo
  await s.post(event([msg('wC1', 'Olá', '351933333333', Math.floor(now() / 1000))], { pid: '777' }));
  now.adv(6000); await s.wa.service.tick();
  const send = s.calls.meta.at(-1);
  assert.match(send.url, /\/777\/messages$/); assert.equal(send.auth, 'Bearer biz-token-novo-123');
  s.close();
});

test('cadastro incorporado: erro da Meta vira 422 sem vazar o segredo da app', async () => {
  const s = await setup({ meta: (b, n, url) => (url.includes('oauth') ? { status: 400, json: { error: { code: 100, message: 'Invalid verification code' } } } : { status: 200, json: {} }), env: { META_APP_ID: '999', WHATSAPP_ES_CONFIG_ID: 'cfg-1' } });
  const r = await fetch(`${s.base}/admin/whatsapp/api/connect`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, body: JSON.stringify({ code: 'x', waba_id: '555' }) });
  const j = await r.json();
  assert.equal(r.status, 422); assert.match(j.error, /Troca do código/); assert.equal(j.error.includes(SECRET), false);
  s.close();
});

test('página de conexão: serve o HTML com CSP que só libera o SDK da Meta', async () => {
  const s = await setup();
  const r = await fetch(`${s.base}/admin/whatsapp/conectar`);
  assert.equal(r.status, 200); assert.match(r.headers.get('content-security-policy'), /connect\.facebook\.net/);
  assert.match(await r.text(), /whatsapp_business_app_onboarding/);
  s.close();
});

test('envio de teste (App Review): manda o modelo hello_world com o token colado, sem o guardar nem devolver', async () => {
  const s = await setup();
  const A = `${s.base}/admin/whatsapp/api/test-send`, h = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
  assert.equal((await fetch(A, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await fetch(A, { method: 'POST', headers: h, body: JSON.stringify({ to: '12' }) })).status, 400);
  const r = await fetch(A, { method: 'POST', headers: h, body: JSON.stringify({ phone_number_id: '1493904753810045', to: '+55 31 99999-0000', token: 'EAAtemporario123456' }) });
  const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.template, 'hello_world');
  const c = s.calls.meta[0];
  assert.match(c.url, /\/1493904753810045\/messages$/); assert.equal(c.auth, 'Bearer EAAtemporario123456');
  assert.deepEqual(c.body, { messaging_product: 'whatsapp', to: '5531999990000', type: 'template', template: { name: 'hello_world', language: { code: 'en_US' } } });
  assert.equal(JSON.stringify(j).includes('EAAtemporario'), false);
  assert.equal(JSON.stringify(s.wa.store.db).includes('EAAtemporario'), false, 'token não fica guardado');
  // conta de mensagens indicada (modelo novo de contas da Meta)
  await fetch(A, { method: 'POST', headers: h, body: JSON.stringify({ phone_number_id: '1493904753810045', messaging_account_id: '1140957172141843', to: '5531999990000' }) });
  assert.equal(s.calls.meta.at(-1).body.messaging_account_id, '1140957172141843');
  assert.equal((await fetch(A, { method: 'POST', headers: h, body: JSON.stringify({ to: '5531999990000', messaging_account_id: 'x1' }) })).status, 400);
  // texto livre
  const rt = await fetch(A, { method: 'POST', headers: h, body: JSON.stringify({ phone_number_id: '1568525636341995', to: '553172140310', text: 'Olá teste' }) });
  assert.equal((await rt.json()).type, 'text');
  assert.deepEqual(s.calls.meta.at(-1).body.text, { preview_url: false, body: 'Olá teste' });
  s.calls.meta.length = 1;
  // sem token colado, usa o do servidor
  await fetch(A, { method: 'POST', headers: h, body: JSON.stringify({ to: '5531999990000' }) });
  assert.equal(s.calls.meta[1].auth, 'Bearer tok-secret-123'); assert.match(s.calls.meta[1].url, /\/111\/messages$/);
  assert.equal((await fetch(`${s.base}/admin/whatsapp/teste-envio`)).status, 200);
  s.close();
});
