// Núcleo: ingestão de eventos da Meta -> fila persistente (jobs) -> Fireworks -> envio pelo WhatsApp.
import { ApiError, parseEvents, sendText } from './meta.mjs';
import { complete } from './fireworks.mjs';
import { buildSystemPrompt, HANDOFF_MARKER } from './prompt.mjs';

const MAX_MODEL_CHARS = 1500; // por mensagem enviada ao modelo
const MAX_REPLY_CHARS = 4000; // limite do WhatsApp: 4096

export function createService({ store, cfg, fetchImpl = fetch, sleep, now = Date.now }) {
  const inflight = new Set(); // conversas em processamento (ordem + sem respostas simultâneas)
  let timer = null, purgeTimer = null;

  // ── ingestão (chamada pelo webhook; grava antes de responder 200) ───────────────────────────
  async function ingest(body) {
    const { messages, statuses, echoes } = parseEvents(body);
    let accepted = 0;
    // Coexistência: o dono respondeu pelo app WhatsApp Business. Guarda no histórico e, por padrão, a IA sai da conversa.
    for (const e of echoes) {
      const biz = store.businessByPhone(e.phoneNumberId);
      if (!biz || store.seen.has(`${biz.id}:${e.id}`)) continue;
      const contact = store.contact(biz.id, e.to, '');
      contact.last_interaction = now();
      const conv = store.conversationFor(biz.id, contact.id);
      store.addOutbound({ bid: biz.id, conv, wamid: e.id, content: e.content, status: 'sent', source: 'human_app' });
      if (cfg.coexTakeover) { conv.status = 'handoff'; conv.ai_enabled = false; }
      accepted++;
    }
    for (const m of messages) {
      const biz = store.businessByPhone(m.phoneNumberId);
      if (!biz || !biz.active) continue; // número não cadastrado: ignora
      const contact = store.contact(biz.id, m.from, m.name);
      contact.last_interaction = now();
      const conv = store.conversationFor(biz.id, contact.id);
      const row = store.addInbound({ bid: biz.id, conv, wamid: m.id, timestamp: m.timestamp, type: m.type, content: m.content });
      if (!row) continue; // duplicado
      accepted++;
      // Anti-flood: acima do limite a mensagem é guardada, mas não gera resposta automática.
      if (store.countRecentInbound(biz.id, conv.id, now() - 600_000) > cfg.contactRateMax) continue;
      store.enqueueReply(biz.id, conv.id, now() + cfg.debounceMs);
    }
    for (const s of statuses) {
      store.applyStatus(s.id, s.status, s.status === 'failed' ? s.errors : null);
    }
    if (accepted || statuses.length) await store.save();
    return { accepted };
  }

  // ── geração da resposta ─────────────────────────────────────────────────────────────────────
  function historyFor(biz, conv) {
    const out = [{ role: 'system', content: buildSystemPrompt(biz) }];
    for (const m of store.recent(biz.id, conv.id, cfg.historyLimit)) {
      const role = m.direction === 'in' ? 'user' : 'assistant';
      const text = String(m.content || '').slice(0, MAX_MODEL_CHARS);
      const prev = out[out.length - 1];
      if (prev.role === role) prev.content += '\n' + text; else out.push({ role, content: text });
    }
    return out;
  }

  function sanitize(text) {
    let t = text;
    for (const s of [cfg.accessToken, cfg.fwKey, cfg.appSecret, cfg.adminSecret, cfg.verifyToken]) if (s && s.length >= 8) t = t.split(s).join('[removido]');
    return t.slice(0, MAX_REPLY_CHARS).trim();
  }

  // Devolve o motivo de "não responder", ou null se pode responder.
  function blocker(biz, conv) {
    if (!biz?.active || !conv) return 'inativo';
    if (!store.aiEnabled(cfg.aiEnabled)) return 'ia_global_desativada';
    if (!conv.ai_enabled || conv.status === 'handoff') return 'ia_desativada_na_conversa';
    if (!store.hasUnanswered(biz.id, conv.id)) return 'sem_mensagem_pendente';
    const last = store.lastInbound(biz.id, conv.id);
    if (now() - last.timestamp > cfg.windowMs) return 'janela_24h_fechada';
    return null;
  }

  async function processJob(job) {
    const biz = store.business(job.business_id);
    const conv = biz && store.conversation(biz.id, job.conversation_id);
    const contact = conv && store.getContact(biz.id, conv.contact_id);
    const why = blocker(biz, conv);
    if (why) return `skipped:${why}`;
    const snapshot = store.lastInbound(biz.id, conv.id).id;

    if (!job.reply || job.reply.snapshot !== snapshot) {
      const r = await complete({ cfg, fetchImpl, messages: historyFor(biz, conv), sleep });
      store.addUsage({ bid: biz.id, convId: conv.id, input: r.inputTokens, output: r.outputTokens, kind: 'sent' });
      let text = r.text, handoff = false;
      if (text.includes(HANDOFF_MARKER)) { handoff = true; text = text.split(HANDOFF_MARKER).join(''); }
      job.reply = { text: sanitize(text), handoff, inputTokens: r.inputTokens, outputTokens: r.outputTokens, snapshot };
      await store.save(); // não paga a inferência de novo se só o envio falhar
    }
    // Chegou mensagem nova, ou a IA foi desligada durante a inferência: descarta (o job novo cuida da resposta).
    if (store.lastInbound(biz.id, conv.id).id !== snapshot) { store.markUsage(biz.id, conv.id, 'discarded'); return 'skipped:superseded'; }
    const why2 = blocker(biz, conv);
    if (why2) { store.markUsage(biz.id, conv.id, 'discarded'); return `skipped:${why2}`; }
    if (!job.reply.text) throw new ApiError('Resposta vazia após sanitização', { transient: false });

    const sent = await sendText({ cfg, fetchImpl, phoneNumberId: biz.phone_number_id, to: contact.whatsapp_id, body: job.reply.text });
    store.addOutbound({ bid: biz.id, conv, wamid: sent.id, content: job.reply.text, status: 'sent', source: 'ai', inputTokens: job.reply.inputTokens, outputTokens: job.reply.outputTokens });
    if (job.reply.handoff) { conv.status = 'handoff'; conv.ai_enabled = false; }
    contact.last_interaction = now();
    return 'sent';
  }

  async function run(job) {
    job.status = 'running';
    inflight.add(job.conversation_id);
    try {
      job.note = await processJob(job);
      job.status = job.note.startsWith('skipped') ? 'skipped' : 'done';
      job.last_error = null;
    } catch (e) {
      job.attempts++;
      job.last_error = String(e?.message || e).slice(0, 300);
      const permanent = e instanceof ApiError && !e.transient;
      if (permanent || job.attempts >= cfg.maxJobAttempts) job.status = 'failed';
      else { job.status = 'pending'; job.run_at = now() + Math.min(5000 * 2 ** (job.attempts - 1), 300_000); }
      console.error(`[whatsapp] job ${job.id} ${job.status} (tentativa ${job.attempts}): ${job.last_error}`);
    } finally {
      inflight.delete(job.conversation_id);
      await store.save();
    }
  }

  /** Um ciclo do worker. Conversas diferentes em paralelo; mesma conversa sempre em série. */
  async function tick() {
    const jobs = [], used = new Set();
    for (const j of store.dueJobs(now())) {
      if (inflight.has(j.conversation_id) || used.has(j.conversation_id)) continue;
      used.add(j.conversation_id);
      jobs.push(run(j));
    }
    await Promise.all(jobs);
    return jobs.length;
  }

  // ── envio manual pelo painel ────────────────────────────────────────────────────────────────
  async function sendManual(bid, convId, text) {
    const biz = store.business(bid), conv = store.conversation(bid, convId);
    const contact = conv && store.getContact(bid, conv.contact_id);
    if (!biz || !conv || !contact) throw new ApiError('Conversa não encontrada', { transient: false });
    const body = String(text || '').trim().slice(0, MAX_REPLY_CHARS);
    if (!body) throw new ApiError('Mensagem vazia', { transient: false });
    const last = store.lastInbound(bid, convId);
    if (!last || now() - last.timestamp > cfg.windowMs) throw new ApiError('Fora da janela de 24h: só é possível enviar mensagem de modelo (template) aprovada pela Meta.', { transient: false });
    const sent = await sendText({ cfg, fetchImpl, phoneNumberId: biz.phone_number_id, to: contact.whatsapp_id, body });
    const row = store.addOutbound({ bid, conv, wamid: sent.id, content: body, status: 'sent', source: 'human' });
    await store.save();
    return row;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { tick().catch((e) => console.error('[whatsapp] worker:', e?.message)); }, 1000);
    timer.unref?.();
    const purge = () => { if (store.purge(cfg.retentionDays)) store.save(); };
    purge();
    purgeTimer = setInterval(purge, 3600_000);
    purgeTimer.unref?.();
  }
  function stop() { clearInterval(timer); clearInterval(purgeTimer); timer = purgeTimer = null; }

  return { ingest, tick, start, stop, sendManual, inflight };
}
