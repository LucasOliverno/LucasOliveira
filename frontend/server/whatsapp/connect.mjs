// Conclusão do Cadastro Incorporado (Embedded Signup) da Meta, inclusive em modo coexistência
// (número que continua a ser usado no app WhatsApp Business). Passos, conforme a documentação da Meta:
//   1. trocar o código devolvido pelo FB.login por um token de negócio (oauth/access_token);
//   2. descobrir o número (se o evento só trouxe o waba_id);
//   3. inscrever a nossa app na conta (subscribed_apps), senão não chegam webhooks;
//   4. coexistência: NÃO registar o número (já está registado) e pedir a sincronização de contactos e
//      histórico (smb_app_data) — a Meta exige isso nas primeiras 24 h, senão o negócio é desligado.
// Nunca inclui o segredo da app nem tokens em mensagens de erro.
import { ApiError } from './meta.mjs';

export async function completeEmbeddedSignup({ cfg, fetchImpl = fetch, code, wabaId, phoneNumberId }) {
  if (!cfg.appId || !cfg.appSecret) throw new ApiError('META_APP_ID e META_APP_SECRET precisam estar configurados.');
  if (!code || typeof code !== 'string') throw new ApiError('Código do cadastro ausente.');
  if (!/^\d+$/.test(String(wabaId || ''))) throw new ApiError('waba_id inválido.');
  if (phoneNumberId && !/^\d+$/.test(String(phoneNumberId))) throw new ApiError('phone_number_id inválido.');

  const base = `https://graph.facebook.com/${cfg.graphVersion}`;
  async function graph(method, path, { token, query, body, step }) {
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
    let res;
    try {
      res = await fetchImpl(url.toString(), {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(cfg.metaTimeoutMs),
      });
    } catch (e) { throw new ApiError(`${step}: falha de rede/timeout (${e?.name || 'erro'})`, { transient: true }); }
    let data = null;
    try { data = await res.json(); } catch { /* corpo não-JSON */ }
    if (!res.ok) {
      const err = data?.error;
      const detail = err ? `${err.code ?? ''}${err.error_subcode ? '/' + err.error_subcode : ''} ${String(err.message || '').slice(0, 200)}`.trim() : '';
      throw new ApiError(`${step}: HTTP ${res.status}${detail ? ' ' + detail : ''}`, { status: res.status });
    }
    return data || {};
  }

  const steps = [];
  const tok = await graph('GET', '/oauth/access_token', { query: { client_id: cfg.appId, client_secret: cfg.appSecret, code }, step: 'Troca do código' });
  const accessToken = tok.access_token;
  if (!accessToken) throw new ApiError('Troca do código: a Meta não devolveu token.');
  steps.push('token');

  let pid = phoneNumberId ? String(phoneNumberId) : '';
  if (!pid) {
    const list = await graph('GET', `/${wabaId}/phone_numbers`, { token: accessToken, query: { fields: 'id,display_phone_number' }, step: 'Números da conta' });
    pid = String(list.data?.[0]?.id || '');
    if (!pid) throw new ApiError('A conta não tem nenhum número.');
  }
  steps.push('numero');

  await graph('POST', `/${wabaId}/subscribed_apps`, { token: accessToken, step: 'Inscrição da app na conta' });
  steps.push('inscricao');

  const phone = await graph('GET', `/${pid}`, { token: accessToken, query: { fields: 'display_phone_number,verified_name,platform_type,is_on_biz_app' }, step: 'Estado do número' });
  const coexistence = phone.is_on_biz_app === true;

  // Sincronização (só coexistência). Cada pedido só pode ser feito uma vez; falhas não anulam a ligação.
  const sync = {};
  if (coexistence) {
    for (const type of ['smb_app_state_sync', 'history']) {
      try {
        const r = await graph('POST', `/${pid}/smb_app_data`, { token: accessToken, body: { messaging_product: 'whatsapp', sync_type: type }, step: `Sincronização ${type}` });
        sync[type] = { ok: true, request_id: r.request_id || null };
      } catch (e) { sync[type] = { ok: false, error: e.message }; }
    }
    steps.push('sincronizacao');
  }

  return {
    accessToken, wabaId: String(wabaId), phoneNumberId: pid,
    display: phone.display_phone_number || null, verifiedName: phone.verified_name || null,
    platformType: phone.platform_type || null, coexistence, sync, steps,
  };
}
