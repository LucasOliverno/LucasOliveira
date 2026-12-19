# App Review / Tech Provider — material pronto a colar

App: **App Demo PT** (ID 2298110284100722) · Portfólio: **Lucas Soares BM** (verificado)

Onde: developers.facebook.com → App Demo PT → **Casos de uso** → WhatsApp → **Personalizar** →
**Tech Provider onboarding** → *Onboard without a partner* → **Begin App Review**.

---

## 1. Definições básicas da app (App settings → Basic)

| Campo | Valor |
| --- | --- |
| Privacy Policy URL | https://lucasoliverno.com.br/privacidade |
| Terms of Service URL | https://lucasoliverno.com.br/termos |
| User data deletion → Data deletion instructions URL | https://lucasoliverno.com.br/exclusao-de-dados |
| Category | Business and pages (ou Messaging) |
| App icon | 1024×1024 PNG (pode usar o logótipo do site) |
| App domains | lucasoliverno.com.br |
| Contact email | confirmar o email (o painel mostra-o como **não verificado**) |

---

## 2. Textos das permissões (colar em inglês)

### whatsapp_business_messaging

> Our app is an AI-assisted customer service inbox for small businesses on WhatsApp. Businesses connect
> their existing WhatsApp Business app number through Embedded Signup (coexistence). When a customer
> sends a message, our server receives it through the `messages` webhook, generates a reply with an AI
> model and sends it back with the Cloud API `/{phone-number-id}/messages` endpoint, only inside the
> 24-hour customer service window. When the business owner replies from the WhatsApp Business app
> (`smb_message_echoes` webhook), the AI stops replying in that conversation so a human takes over.
> We use this permission only to send replies to customers who messaged the business first.

### whatsapp_business_management

> We use this permission to onboard a business through Embedded Signup and manage the assets it shares
> with us: read the business phone number and its status, subscribe our app to the business's WhatsApp
> Business Account webhooks (`subscribed_apps`), and request the contact and message-history
> synchronization (`smb_app_data`) required for WhatsApp Business app coexistence. We also read and
> create message templates in WhatsApp Manager for follow-ups. We do not access any other business data.

### business_management (só se o painel pedir)

> Used during Embedded Signup to read the business portfolio the customer selects, so we can associate
> the shared WhatsApp Business Account and phone number with the correct business.

---

## 3. Vídeos (2 gravações de ecrã, sem som é aceite)

A Meta aceita, em alternativa à nossa app, gravar o **API Setup** e o **WhatsApp Manager**.

**Vídeo 1 — enviar uma mensagem e recebê-la no WhatsApp**
1. Abrir developers.facebook.com → App Demo PT → WhatsApp → **API Setup**.
2. Em "From", o número de teste; em "To", o seu telemóvel (adicionado como destinatário de teste).
3. Clicar **Send message** (ou correr o cURL mostrado no ecrã).
4. Mostrar o WhatsApp (telemóvel espelhado ou WhatsApp Web) a receber a mensagem.

**Vídeo 2 — criar um modelo de mensagem**
1. Abrir **WhatsApp Manager** → Modelos de mensagem → **Criar modelo**.
2. Categoria *Utility*, nome `pedido_recebido`, idioma Português (BR).
3. Corpo: `Olá {{1}}, recebemos o seu pedido e o Lucas responde em breve.` (exemplo: `Ana`).
4. Enviar para análise e mostrar o modelo na lista.

Dica: grave com o próprio Windows (Win + Alt + R na Xbox Game Bar) ou com o OBS.

---

## 4. Depois de submeter

- A análise costuma levar alguns dias úteis; a Meta pode pedir mais detalhes ou novo vídeo.
- Aprovado o acesso avançado, a app passa a **Tech Provider**: aí abra
  https://lucasoliverno.com.br/admin/whatsapp/conectar e ligue o número do WhatsApp Business.
- Pode tentar a página de conexão **antes** da aprovação (com a configuração criada): como é a sua própria
  empresa e você é administrador da app, há uma chance de a Meta já permitir. Se recusar, a mensagem de
  erro aparece no registo da página.
