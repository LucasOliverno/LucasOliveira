# Atendimento automático WhatsApp (Meta Cloud API + Fireworks)

Módulo do servidor Node já existente (`frontend/server/index.mjs`), sem dependências novas
(usa `fetch` e `node:crypto`). A API da Fireworks é compatível com OpenAI; chamamos
`POST /chat/completions` diretamente, o que dispensa o SDK.

## Arquitetura

```
Meta ──POST──► /api/webhooks/whatsapp ─ valida HMAC ─ grava msg + job (disco) ─► 200
                                                          │
                      worker (1s) ◄──── jobs pendentes ───┘  (debounce 5s deslizante)
                         │ 1 job por conversa de cada vez
                         ├─► Fireworks /chat/completions (retry+backoff, timeout, tokens)
                         └─► Graph API /{PHONE_NUMBER_ID}/messages ─► grava wamid + status
Meta ──statuses──► atualiza sent/delivered/read/failed (não dispara IA)
```

| Arquivo | Função |
|---|---|
| `index.mjs` | Rotas: webhook, painel `/admin/whatsapp` e sua API, auth, rate limit |
| `service.mjs` | Ingestão, fila/worker, debounce, geração, envio, janela de 24h |
| `meta.mjs` | Assinatura `X-Hub-Signature-256`, parsing de eventos, envio |
| `fireworks.mjs` | Chamada ao modelo, retry exponencial, remoção de `<think>` |
| `prompt.mjs` | System prompt a partir da configuração da empresa |
| `store.mjs` | Tabelas `businesses/contacts/conversations/messages/jobs` em JSON |
| `admin.html` | Painel (login, conversas, contactos, empresa, indicadores, falhas) |
| `test/whatsapp.test.mjs` | 25 testes com mocks (`npm run test:whatsapp`, em `frontend/`) |

**Persistência:** arquivo `whatsapp.json` no volume do Railway (mesmo diretório do Momentum;
sobrevive a deploys se o volume estiver montado). Jobs ficam no disco antes do `200`; ao
reiniciar, jobs `running` voltam a `pending`. Todo acesso a dados exige `business_id`.

## Variáveis

Veja `frontend/.env.example`. Obrigatórias para o fluxo completo:
`WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN` (você inventa),
`META_APP_SECRET`, `FIREWORKS_API_KEY`, `FIREWORKS_MODEL`, `ADMIN_SECRET`, `PUBLIC_BASE_URL`.
**Nunca** commite `.env`; no Railway use *Variables*. O modelo troca só por variável.
Localmente: `node --env-file=.env server/index.mjs`.

## Deploy (Railway)

1. Em *Variables* do serviço, preencha as variáveis acima. Confirme que há um **volume** montado
   (o mesmo que guarda as salas) e `MOMENTUM_DATA_DIR` apontando para ele.
2. Deploy normal (`npm run build && npm start`). HTTPS e domínio vêm do Railway.
3. Teste: `GET https://SEU_DOMINIO/health` → `{"status":"ok","whatsapp":{...}}` com `*_ready: true`.

## Configurar na Meta

- **Callback URL:** `https://SEU_DOMINIO/api/webhooks/whatsapp`
- **Verify token:** o valor de `WHATSAPP_VERIFY_TOKEN`.
- Meta for Developers → seu app → *WhatsApp → Configuration → Webhook* → *Edit*, cole os dois
  → *Verify and save* → em *Webhook fields* **assine `messages`**.
- Vincule o app à conta empresarial (WABA) em *WhatsApp → API Setup*; o *Phone number ID* mostrado
  ali é o `WHATSAPP_PHONE_NUMBER_ID`. `META_APP_SECRET` está em *App settings → Basic*.
- Token: o temporário de *API Setup* expira em ~24h; para produção gere um token permanente de
  *System User* (permissões `whatsapp_business_messaging` e `whatsapp_business_management`).
- Enquanto o app estiver em modo de desenvolvimento, só números de teste cadastrados recebem.

## Teste real

1. Abra `https://SEU_DOMINIO/admin/whatsapp`, entre com `ADMIN_SECRET`, preencha **Empresa** e guarde.
2. Do seu celular, envie uma mensagem ao número do WhatsApp Business.
3. Após ~5 s deve chegar a resposta; veja a conversa e os tokens no painel. Se não chegar, a aba
   **Falhas** mostra o erro (token expirado, modelo inválido, etc.).

## Comportamento e segurança

- Debounce deslizante (`MESSAGE_DEBOUNCE_SECONDS`); uma resposta por rajada, em ordem, sem simultâneas.
- Só responde dentro de 24 h da última mensagem do cliente; nunca inicia conversa nem faz disparos.
- IA desligável globalmente e por conversa; `[[HUMANO]]` do modelo encaminha e desliga a IA ali.
- Mensagens do cliente entram só como `role: user`; o system prompt trata-as como dados. Respostas
  são filtradas para não conter segredos. Limite de mensagens por conversa (`CONTACT_RATE_MAX`).
- Login do painel com rate limit, cookie `HttpOnly; SameSite=Strict`. Logs não contêm tokens nem
  texto de mensagens.
- Retenção: `DATA_RETENTION_DAYS` (padrão 90); botão *Apagar dados* por contacto (LGPD/RGPD).

## Limitações

- Armazenamento em arquivo JSON: adequado a uma demo/baixo volume e **uma única instância**.
  Para escala, migrar `store.mjs` para PostgreSQL mantendo a mesma interface.
- Uma só conta/token do WhatsApp (várias empresas por `phone_number_id` na mesma WABA).
- Só processa texto; áudio/imagem chegam como `[audio]`/`[image]`.
- Fora da janela de 24h só templates aprovados (não implementados).
- Proteção contra prompt injection é por instrução + filtros; não é garantia absoluta.
- Se o processo cair entre enviar e gravar, a mensagem pode ser reenviada (pior caso, 1 duplicada).

## Coexistência (número no app WhatsApp Business + assistente)

Um número que já está no **app WhatsApp Business** não pode ser registado diretamente na Cloud API
("Register endpoint is not available for SMB businesses"). A Meta oferece a **coexistência**: o número
continua no app e passa também a funcionar pela API, ligado através do **Cadastro Incorporado**
(Embedded Signup). Requisito da Meta: a app tem de ser **Tech Provider** (ou Solution Partner).

Fluxo implementado:

1. `GET /admin/whatsapp/conectar` (exige login do painel) carrega o SDK da Meta e abre o cadastro com
   `featureType: whatsapp_business_app_onboarding`.
2. O dono confirma no telemóvel ("Connect to the Business Platform") e cola o código.
3. `POST /admin/whatsapp/api/connect` troca o código por um token de negócio, inscreve a app na conta
   (`subscribed_apps`), **não** regista o número (já registado) e pede a sincronização de contactos e
   histórico (`smb_app_data`) — obrigatória nas primeiras 24 h.
4. O token e o número ficam guardados no volume (`settings.meta`, ficheiro 0600) e passam a ter
   prioridade sobre `WHATSAPP_ACCESS_TOKEN` / `WHATSAPP_PHONE_NUMBER_ID`.

Webhooks extra a subscrever na app (campo da conta WhatsApp): `account_update`, `history`,
`smb_app_state_sync`, `smb_message_echoes`. Quando chega `smb_message_echoes` (o dono respondeu pelo
app), a mensagem entra no histórico e, com `COEX_HUMAN_TAKEOVER=true`, a IA sai dessa conversa.
Para devolver a conversa à IA: painel → conversa → reativar IA.

Pré-requisitos no painel da Meta (só o dono pode fazer):
- App → Definições básicas: ícone, categoria, URLs de privacidade (`/privacidade`), termos (`/termos`)
  e eliminação de dados (`/exclusao-de-dados`).
- Facebook Login for Business → Definições: ligar Client/Web OAuth login, Enforce HTTPS, Login com
  JavaScript SDK; domínio permitido `lucasoliverno.com.br`; criar a configuração a partir do modelo
  "WhatsApp Embedded Signup" e pôr o ID em `WHATSAPP_ES_CONFIG_ID`.
- Tech Provider: Use cases → WhatsApp → Tech Provider onboarding (verificação do negócio + App Review
  com acesso avançado a `whatsapp_business_messaging` e `whatsapp_business_management`).
