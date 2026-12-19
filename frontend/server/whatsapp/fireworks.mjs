// Fireworks AI (API compatível com OpenAI): POST {base}/chat/completions via fetch (sem dependências).
import { ApiError } from './meta.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Remove raciocínio interno: blocos <think>…</think> (inclusive não fechados). Só a resposta final segue para o cliente. */
export function cleanReply(text) {
  return String(text ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '')
    .trim();
}

async function once({ cfg, fetchImpl, messages }) {
  let res;
  try {
    res = await fetchImpl(`${cfg.fwBase}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.fwKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: cfg.fwModel, messages, max_tokens: cfg.fwMaxTokens, temperature: cfg.fwTemperature, ...(cfg.fwReasoningEffort ? { reasoning_effort: cfg.fwReasoningEffort } : {}) }),
      signal: AbortSignal.timeout(cfg.fwTimeoutMs),
    });
  } catch (e) {
    throw new ApiError(`Fireworks: falha de rede/timeout (${e?.name || 'erro'})`, { transient: true });
  }
  let data = null;
  try { data = await res.json(); } catch { /* ignora */ }
  if (!res.ok) {
    const transient = res.status === 429 || res.status === 408 || res.status >= 500;
    throw new ApiError(`Fireworks HTTP ${res.status}${data?.error?.message ? ': ' + String(data.error.message).slice(0, 200) : ''}`, { transient, status: res.status });
  }
  const text = cleanReply(data?.choices?.[0]?.message?.content);
  if (!text) throw new ApiError('Fireworks: resposta vazia', { transient: true });
  return { text, inputTokens: data?.usage?.prompt_tokens ?? 0, outputTokens: data?.usage?.completion_tokens ?? 0 };
}

/** Retry com backoff exponencial (+ jitter) apenas para erros transitórios (rede, timeout, 408/429/5xx, vazio). */
export async function complete({ cfg, fetchImpl = fetch, messages, sleep = wait }) {
  if (!cfg.fwKey) throw new ApiError('FIREWORKS_API_KEY não configurada');
  if (!cfg.fwModel) throw new ApiError('FIREWORKS_MODEL não configurado');
  let last;
  for (let i = 0; i <= cfg.fwRetries; i++) {
    try { return await once({ cfg, fetchImpl, messages }); } catch (e) {
      last = e;
      if (!(e instanceof ApiError) || !e.transient || i === cfg.fwRetries) throw e;
      await sleep(cfg.fwBackoffMs * 2 ** i * (0.75 + Math.random() * 0.5));
    }
  }
  throw last;
}
