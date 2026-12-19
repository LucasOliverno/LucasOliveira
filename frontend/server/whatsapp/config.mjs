// Configuração lida do ambiente. Nenhum segredo vive no código nem no frontend.
const num = (v, d) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) ? n : d; };

export function loadConfig(env = process.env) {
  return {
    // Meta / WhatsApp Cloud API
    accessToken: env.WHATSAPP_ACCESS_TOKEN || '',
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
    verifyToken: env.WHATSAPP_VERIFY_TOKEN || '',
    appSecret: env.META_APP_SECRET || '',
    graphVersion: env.META_GRAPH_API_VERSION || 'v25.0',
    metaTimeoutMs: num(env.META_TIMEOUT_MS, 15000),
    // Cadastro incorporado (Embedded Signup) com coexistência: o número continua no app WhatsApp Business.
    appId: env.META_APP_ID || '',
    esConfigId: env.WHATSAPP_ES_CONFIG_ID || '',
    // Quando o dono responde pelo app WhatsApp Business, a IA sai daquela conversa (o humano assume).
    coexTakeover: String(env.COEX_HUMAN_TAKEOVER ?? 'true').toLowerCase() !== 'false',
    // Fireworks (API compatível com OpenAI)
    fwKey: env.FIREWORKS_API_KEY || '',
    fwModel: env.FIREWORKS_MODEL || '',
    fwBase: (env.FIREWORKS_BASE_URL || 'https://api.fireworks.ai/inference/v1').replace(/\/+$/, ''),
    fwMaxTokens: num(env.FIREWORKS_MAX_TOKENS, 400),
    fwTimeoutMs: num(env.FIREWORKS_TIMEOUT_MS, 30000),
    fwRetries: num(env.FIREWORKS_RETRIES, 3),
    fwBackoffMs: num(env.FIREWORKS_BACKOFF_MS, 500),
    fwTemperature: num(env.FIREWORKS_TEMPERATURE, 0.4),
    // Modelos com raciocínio gastam max_tokens "pensando" e podem devolver texto vazio. 'none' desliga; '' não envia o campo.
    fwReasoningEffort: env.FIREWORKS_REASONING_EFFORT ?? 'none',
    // Comportamento
    aiEnabled: String(env.AI_ENABLED ?? 'true').toLowerCase() !== 'false',
    language: env.AI_LANGUAGE === 'pt-BR' ? 'pt-BR' : 'pt-PT',
    debounceMs: Math.max(0, num(env.MESSAGE_DEBOUNCE_SECONDS, 5) * 1000),
    historyLimit: num(env.HISTORY_LIMIT, 20),
    maxJobAttempts: num(env.JOB_MAX_ATTEMPTS, 5),
    contactRateMax: num(env.CONTACT_RATE_MAX, 30), // mensagens / 10 min por conversa antes de parar de responder
    retentionDays: num(env.DATA_RETENTION_DAYS, 90),
    windowMs: 24 * 3600 * 1000,
    // Administração
    adminSecret: env.ADMIN_SECRET || '',
    publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
  };
}
