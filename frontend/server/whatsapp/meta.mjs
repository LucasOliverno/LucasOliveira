// WhatsApp Cloud API (Meta): validação de assinatura, parsing de eventos e envio.
import { createHmac, timingSafeEqual } from 'node:crypto';

export class ApiError extends Error {
  constructor(message, { transient = false, status = 0 } = {}) { super(message); this.transient = transient; this.status = status; }
}

/** X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(corpo bruto, META_APP_SECRET). Comparação em tempo constante. */
export function verifySignature(raw, header, secret) {
  if (!secret || typeof header !== 'string') return false;
  const m = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!m) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  const got = Buffer.from(m[1], 'hex');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const digits = (s) => String(s || '').replace(/\D/g, '');

function contentOf(m) {
  switch (m.type) {
    case 'text': return m.text?.body ?? '';
    case 'button': return m.button?.text ?? '';
    case 'interactive': return m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? '';
    case 'image': case 'video': case 'document': return `[${m.type}]${m[m.type]?.caption ? ' ' + m[m.type].caption : ''}`;
    case 'audio': case 'sticker': case 'location': case 'contacts': return `[${m.type}]`;
    default: return `[${m.type || 'desconhecido'}]`;
  }
}

const tsOf = (t) => (Number(t) || Math.floor(Date.now() / 1000)) * 1000;

/**
 * Percorre todos os entries/changes/messages/statuses.
 * Ignora: reações, edições/revogações, mensagens da própria empresa (from == número do negócio) e outros campos.
 * Coexistência: "smb_message_echoes" = mensagem que o DONO enviou pelo app WhatsApp Business (vira `echoes`).
 * O cliente é identificado pelo telefone (from/wa_id) ou, se a Meta o omitir, pelo ID de utilizador (from_user_id/user_id).
 */
export function parseEvents(body) {
  const messages = [], statuses = [], echoes = [];
  if (!body || body.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) return { messages, statuses, echoes };
  for (const entry of body.entry) {
    for (const change of entry?.changes ?? []) {
      const v = change?.value ?? {};
      const phoneNumberId = String(v.metadata?.phone_number_id ?? '');
      if (change?.field === 'smb_message_echoes') {
        for (const e of v.message_echoes ?? []) {
          const to = e?.to || e?.to_user_id;
          if (!e?.id || !to) continue;
          echoes.push({ id: String(e.id), to: String(to), timestamp: tsOf(e.timestamp), type: String(e.type || 'unknown'), content: contentOf(e), phoneNumberId });
        }
        continue;
      }
      if (change?.field !== 'messages') continue;
      const own = digits(v.metadata?.display_phone_number);
      const names = new Map((v.contacts ?? []).flatMap((c) => [c.wa_id, c.user_id].filter(Boolean).map((k) => [String(k), c.profile?.name || ''])));
      for (const m of v.messages ?? []) {
        const from = m?.from || m?.from_user_id;
        if (!m?.id || !from || m.type === 'reaction' || m.type === 'edit' || m.type === 'revoke') continue;
        if (own && digits(from) === own) continue; // enviada pela própria empresa
        messages.push({
          id: String(m.id), from: String(from), name: names.get(String(from)) || '',
          timestamp: tsOf(m.timestamp),
          type: String(m.type || 'unknown'), content: contentOf(m), phoneNumberId,
        });
      }
      for (const s of v.statuses ?? []) {
        if (s?.id && s.status) statuses.push({ id: String(s.id), status: String(s.status), errors: s.errors ?? null, phoneNumberId });
      }
    }
  }
  return { messages, statuses, echoes };
}

/** POST /{version}/{phone_number_id}/messages. Nunca inclui o token em mensagens de erro. */
// Modelo novo de contas da Meta: cada envio é cobrado a UMA conta de mensagens. Se o token alcança mais de uma
// (ou se a Meta escolhe uma que o token não acessa — erro #10 "Paid Message Account"), indica-se messaging_account_id.
const withAccount = (payload, accountId) => (accountId ? { ...payload, messaging_account_id: String(accountId) } : payload);

export function sendText({ cfg, fetchImpl = fetch, phoneNumberId, to, body }) {
  return postMessage({ cfg, fetchImpl, phoneNumberId, token: cfg.accessToken, payload: withAccount({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body } }, cfg.messagingAccountId) });
}

/** Texto livre com token/conta explícitos (página de envio de teste). Só chega se o destino escreveu nas últimas 24 h. */
export function sendTextAs({ cfg, fetchImpl = fetch, phoneNumberId, to, body, token = cfg.accessToken, messagingAccountId = cfg.messagingAccountId }) {
  return postMessage({ cfg, fetchImpl, phoneNumberId, token, payload: withAccount({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body } }, messagingAccountId) });
}

/** Mensagem de modelo (template) aprovada — a única que pode abrir conversa fora da janela de 24 h. */
export function sendTemplate({ cfg, fetchImpl = fetch, phoneNumberId, to, name, language = 'en_US', token = cfg.accessToken, messagingAccountId = cfg.messagingAccountId }) {
  return postMessage({ cfg, fetchImpl, phoneNumberId, token, payload: withAccount({ messaging_product: 'whatsapp', to, type: 'template', template: { name, language: { code: language } } }, messagingAccountId) });
}

async function postMessage({ cfg, fetchImpl, phoneNumberId, token, payload }) {
  const url = `https://graph.facebook.com/${cfg.graphVersion}/${encodeURIComponent(phoneNumberId)}/messages`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(cfg.metaTimeoutMs),
    });
  } catch (e) {
    throw new ApiError(`Meta: falha de rede/timeout (${e?.name || 'erro'})`, { transient: true });
  }
  let data = null;
  try { data = await res.json(); } catch { /* corpo não-JSON */ }
  if (!res.ok) {
    const err = data?.error;
    const detail = err ? `${err.code ?? ''}${err.error_subcode ? '/' + err.error_subcode : ''} ${String(err.message || '').slice(0, 200)}`.trim() : '';
    // 131047 = fora da janela de 24h; 190 = token inválido -> não adianta repetir
    const transient = res.status === 429 || res.status >= 500 || err?.is_transient === true;
    throw new ApiError(`Meta HTTP ${res.status}${detail ? ': ' + detail : ''}`, { transient, status: res.status });
  }
  const id = data?.messages?.[0]?.id;
  if (!id) throw new ApiError('Meta: resposta sem message id', { transient: false, status: res.status });
  return { id };
}
