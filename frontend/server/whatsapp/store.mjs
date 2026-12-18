// Persistência em arquivo JSON (mesmo volume do Railway usado por MANDATO/Momentum). Escrita atômica e serializada.
// Tabelas: businesses, contacts, conversations, messages, jobs. Toda leitura/escrita de dados de cliente exige business_id.
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { EMPTY_PROFILE } from './prompt.mjs';

const RANK = { failed: 0, sent: 1, delivered: 2, read: 3 };
const empty = () => ({ seq: 0, settings: {}, businesses: [], contacts: [], conversations: [], messages: [], jobs: [], usage: [] });

export class Store {
  constructor({ file = null, now = Date.now } = {}) {
    this.file = file; this.now = now; this.db = empty(); this.chain = Promise.resolve(); this.seen = new Set();
  }

  async init() {
    if (this.file) {
      try { this.db = { ...empty(), ...JSON.parse(await readFile(this.file, 'utf8')) }; } catch { /* primeira execução */ }
    }
    for (const m of this.db.messages) if (m.whatsapp_message_id) this.seen.add(`${m.business_id}:${m.whatsapp_message_id}`);
    for (const j of this.db.jobs) if (j.status === 'running') j.status = 'pending'; // crash no meio: reprocessa
  }

  save() {
    if (!this.file) return Promise.resolve();
    return (this.chain = this.chain.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      await writeFile(tmp, JSON.stringify(this.db), { mode: 0o600 });
      await rename(tmp, this.file);
    }).catch((e) => { console.error('[whatsapp] falha ao gravar dados:', e?.message); }));
  }

  id() { return ++this.db.seq; }

  // ── configurações globais ────────────────────────────────────────────────
  aiEnabled(def) { return this.db.settings.ai_enabled ?? def; }
  setAiEnabled(v) { this.db.settings.ai_enabled = !!v; }

  // ── businesses ───────────────────────────────────────────────────────────
  ensureBusiness({ name, phone_number_id, language }) {
    let b = this.db.businesses.find((x) => x.phone_number_id === phone_number_id);
    if (!b) {
      b = { id: this.id(), name, phone_number_id, system_prompt: '', language, active: true, profile: { ...EMPTY_PROFILE, company: name } };
      this.db.businesses.push(b);
    }
    return b;
  }
  businessByPhone(pid) { return this.db.businesses.find((b) => b.phone_number_id === pid) || null; }
  business(id) { return this.db.businesses.find((b) => b.id === id) || null; }
  businesses() { return this.db.businesses; }
  updateBusiness(id, patch) {
    const b = this.business(id); if (!b) return null;
    for (const k of ['name', 'system_prompt', 'language', 'active']) if (k in patch) b[k] = patch[k];
    if (patch.profile) for (const k of Object.keys(EMPTY_PROFILE)) if (k in patch.profile) b.profile[k] = String(patch.profile[k] ?? '');
    return b;
  }

  // ── contatos e conversas ─────────────────────────────────────────────────
  contact(bid, waId, name) {
    let c = this.db.contacts.find((x) => x.business_id === bid && x.whatsapp_id === waId);
    if (!c) { c = { id: this.id(), business_id: bid, whatsapp_id: waId, name: name || '', created_at: this.now(), last_interaction: this.now() }; this.db.contacts.push(c); }
    else if (name && c.name !== name) c.name = name;
    return c;
  }
  contacts(bid) { return this.db.contacts.filter((c) => c.business_id === bid); }
  getContact(bid, id) { return this.db.contacts.find((c) => c.business_id === bid && c.id === id) || null; }

  conversationFor(bid, contactId) {
    let c = this.db.conversations.find((x) => x.business_id === bid && x.contact_id === contactId);
    if (!c) { c = { id: this.id(), business_id: bid, contact_id: contactId, status: 'open', ai_enabled: true, created_at: this.now() }; this.db.conversations.push(c); }
    return c;
  }
  conversation(bid, id) { return this.db.conversations.find((c) => c.business_id === bid && c.id === id) || null; }
  conversations(bid) { return this.db.conversations.filter((c) => c.business_id === bid); }

  // ── mensagens ────────────────────────────────────────────────────────────
  /** Retorna null se o wamid já foi processado (deduplicação pelo ID da Meta). */
  addInbound({ bid, conv, wamid, timestamp, type, content }) {
    const key = `${bid}:${wamid}`;
    if (this.seen.has(key)) return null;
    this.seen.add(key);
    const m = { id: this.id(), business_id: bid, conversation_id: conv.id, whatsapp_message_id: wamid, direction: 'in', content, message_type: type, status: 'received', timestamp, input_tokens: 0, output_tokens: 0 };
    this.db.messages.push(m);
    return m;
  }
  addOutbound({ bid, conv, wamid, content, status = 'sent', source = 'ai', inputTokens = 0, outputTokens = 0 }) {
    if (wamid) this.seen.add(`${bid}:${wamid}`);
    const m = { id: this.id(), business_id: bid, conversation_id: conv.id, whatsapp_message_id: wamid || null, direction: 'out', content, message_type: 'text', status, timestamp: this.now(), input_tokens: inputTokens, output_tokens: outputTokens, source };
    this.db.messages.push(m);
    return m;
  }
  messages(bid, convId) { return this.db.messages.filter((m) => m.business_id === bid && m.conversation_id === convId); }
  recent(bid, convId, n) { return this.messages(bid, convId).slice(-n); }
  lastInbound(bid, convId) { const a = this.messages(bid, convId).filter((m) => m.direction === 'in'); return a[a.length - 1] || null; }
  countRecentInbound(bid, convId, since) { return this.messages(bid, convId).filter((m) => m.direction === 'in' && m.timestamp >= since).length; }
  /** Há mensagem do cliente ainda sem resposta (posterior à última saída)? */
  hasUnanswered(bid, convId) {
    const all = this.messages(bid, convId);
    for (let i = all.length - 1; i >= 0; i--) { if (all[i].direction === 'out') return false; if (all[i].direction === 'in') return true; }
    return false;
  }
  applyStatus(wamid, status, errors) {
    const m = this.db.messages.find((x) => x.direction === 'out' && x.whatsapp_message_id === wamid);
    if (!m) return false;
    if ((RANK[status] ?? -1) >= (RANK[m.status] ?? 0) || status === 'failed') {
      m.status = status;
      if (errors) m.error = JSON.stringify(errors).slice(0, 300);
    }
    return true;
  }

  // ── consumo da Fireworks (toda chamada, enviada ou descartada) ───────────
  addUsage({ bid, convId, input, output, kind = 'sent' }) {
    this.db.usage.push({ id: this.id(), business_id: bid, conversation_id: convId, ts: this.now(), input: input || 0, output: output || 0, kind });
  }
  usage(bid) { return this.db.usage.filter((u) => u.business_id === bid); }
  markUsage(bid, convId, kind) { // a última chamada da conversa passou a ser "descartada"
    const u = [...this.db.usage].reverse().find((x) => x.business_id === bid && x.conversation_id === convId);
    if (u) u.kind = kind;
  }
  pricing() { return { input_per_m: 0, output_per_m: 0, currency: 'USD', ...(this.db.settings.pricing || {}) }; }
  setPricing(p) { this.db.settings.pricing = { ...this.pricing(), ...p }; }

  // ── jobs ─────────────────────────────────────────────────────────────────
  /** Debounce deslizante: se já existe job pendente da conversa, apenas adia; senão cria. */
  enqueueReply(bid, convId, runAt) {
    const pend = this.db.jobs.find((j) => j.business_id === bid && j.conversation_id === convId && j.type === 'reply' && j.status === 'pending');
    if (pend) { pend.run_at = Math.max(pend.run_at, runAt); return pend; }
    const j = { id: this.id(), business_id: bid, conversation_id: convId, type: 'reply', status: 'pending', run_at: runAt, attempts: 0, last_error: null, reply: null, created_at: this.now() };
    this.db.jobs.push(j);
    return j;
  }
  dueJobs(now) { return this.db.jobs.filter((j) => j.status === 'pending' && j.run_at <= now).sort((a, b) => a.run_at - b.run_at || a.id - b.id); }
  jobs(bid, status) { return this.db.jobs.filter((j) => j.business_id === bid && (!status || j.status === status)); }
  job(bid, id) { return this.db.jobs.find((j) => j.business_id === bid && j.id === id) || null; }
  pendingCount() { return this.db.jobs.filter((j) => j.status === 'pending' || j.status === 'running').length; }

  // ── LGPD/RGPD: retenção e apagamento ─────────────────────────────────────
  eraseContact(bid, contactId) {
    const convIds = new Set(this.db.conversations.filter((c) => c.business_id === bid && c.contact_id === contactId).map((c) => c.id));
    const keep = (x) => !(x.business_id === bid && convIds.has(x.conversation_id));
    this.db.messages = this.db.messages.filter(keep);
    this.db.jobs = this.db.jobs.filter(keep);
    this.db.usage = this.db.usage.filter(keep);
    this.db.conversations = this.db.conversations.filter((c) => !(c.business_id === bid && c.contact_id === contactId));
    const n = this.db.contacts.length;
    this.db.contacts = this.db.contacts.filter((c) => !(c.business_id === bid && c.id === contactId));
    return this.db.contacts.length < n;
  }
  purge(days) {
    if (!(days > 0)) return 0;
    const cut = this.now() - days * 86400_000;
    const before = this.db.messages.length;
    this.db.messages = this.db.messages.filter((m) => m.timestamp >= cut);
    this.db.usage = this.db.usage.filter((u) => u.ts >= cut);
    this.db.jobs = this.db.jobs.filter((j) => j.status === 'pending' || j.status === 'running' || j.created_at >= cut);
    const live = new Set(this.db.messages.map((m) => m.conversation_id));
    const dead = this.db.conversations.filter((c) => !live.has(c.id) && c.created_at < cut).map((c) => c.id);
    this.db.conversations = this.db.conversations.filter((c) => !dead.includes(c.id));
    const used = new Set(this.db.conversations.map((c) => c.contact_id));
    this.db.contacts = this.db.contacts.filter((c) => used.has(c.id) || c.last_interaction >= cut);
    return before - this.db.messages.length;
  }
}
