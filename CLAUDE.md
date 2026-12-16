@AGENTS.md

# Contexto DG Growth (leia antes de trabalhar)

Este repositório é o **CRM da DG Growth** (fork do NossoCRM: Next.js na Vercel + Supabase).
Dono: Carlos Dias (Brasil, America/Sao_Paulo). Responda sempre em **português**.
Este repositório é **público**: nunca commitar tokens, App Secret, chaves ou senhas.

## O negócio
- **Posicionamento desde 10/12/2026: melhoria e automação de processos** (automação + IA integradas a ERP/CRM,
  resultado medido antes e depois). **Sem marketing** (a frente Marketing & Growth de 04/11 saiu do site e do agente).
  Fonte da verdade: o site dggrowth.com.br, código em `Clientes\DG Growth\03_Site\Landing Page\Landing-DG-2026`
  (renderizado por JS: ler os textos em `components/`, não pelo WebFetch).
- Público: empresas de **todos os portes** com processos repetitivos (sem corte de faturamento).
- Método: diagnóstico de processos → piloto em produção → expansão. Oferta de entrada: **teste de até 30 dias**
  com meta combinada; valor do teste abatido do projeto. **Valores nunca são ditos pelo agente** (só o especialista).
- Roteiro em vigor: `supabase/manual/20261213_agente_unico_triagem.sql` (agente único), **aplicado em 13/12/2026**.
  O de 10/12 (SDR + Closer, `20261210_agente_automacao_processos.sql`) ficou só como histórico. Os de 04/11 (duas frentes, diagnóstico por Pix) e 27/11 (este **nunca chegou ao banco**) foram apagados do repo
  em 10/12 (PR #12); ficam só no histórico do git.
- Claude Doc do roteiro (objeções, configurações e decisões): https://claude.ai/artifact/P3mJp1F3wgpSTseMTQHjrw
  (**desatualizado**: ainda descreve o SDR/Closer de 10/12; a fonte da verdade é o SQL de 13/12)

## Onde as coisas rodam
- **App (Vercel)**: https://crm-dg-growth.vercel.app — projeto `dg-growths-projects/crm-dg-growth`.
  Merge na `main` = deploy de produção. Funções com `maxDuration` 60s (ver `vercel.json`).
- **Supabase**: Postgres + edge functions. Edge functions são publicadas pelo editor do painel
  (não há CLI configurada); depois de mudar `supabase/functions/*`, publicar no painel.
  `messaging-webhook-meta` roda **com verificação de JWT desligada**.
- **Branch `criativos`** (órfã): imagens antigas de anúncios (`dg-growth/`). As do Instagram agora ficam no repo `instagram-autopost`.

## 1. WhatsApp + agente de IA (funcionando)
Fluxo: Meta WhatsApp Cloud API → `supabase/functions/messaging-webhook-meta` → cria contato,
conversa e negócio (etapa "Novo lead") → `POST /api/messaging/ai/process` → agente responde.
- Hoje usa o **número de teste da Meta**. WABA `260427900485810` (assinada ao app via
  `POST /{waba}/subscribed_apps`). Canal no CRM: `messaging_channels.id = e7ea38c6-4894-4b77-a15d-192419c7dc5b`.
- App Meta: **DG Growth Atendimento CRM** (publicado/Live). Token permanente do usuário do
  sistema **dggrowthauto**, guardado em `messaging_channels.credentials->>'accessToken'`
  (a UI do CRM não edita credenciais; atualizar via SQL com `jsonb_set`).
- IA: Gemini, modelo em `organization_settings.ai_model` = `gemini-3.5-flash-lite`
  (modelos maiores deram 503 "high demand" no plano gratuito e estouraram os 60s da Vercel).
- **Frente única (desde 10/12/2026): melhoria e automação de processos.** Agente em vigor: seção 1c.
- Atenção: ligar/desligar a IA da etapa pela UI **sobrescreve o prompt com o padrão** — reaplicar.
  Manter `notify_team = false` nas etapas de IA (true causa handoff imediato).
- Correções já feitas (PR #1): `sourceLabel` duplicado, `messageId` deve ser o UUID interno,
  negócio automático usa `custom_fields` (não existe `deals.source/metadata`),
  `deal_activities` usa `type/description/metadata`, migração `contacts.metadata`.

### 1b. WhatsApp real via Evolution API (no ar desde 01/11/2026)
Decisão: a coexistência oficial da Meta foi descartada (exige BSP). O **número real da DG Growth**
(+55 15 99807-9816) está pareado numa **Evolution API v2.3.7** (open source, não oficial, custo zero).
O Carlos continua respondendo pelo celular no mesmo número; a IA atende site e anúncios.
- Fluxo: WhatsApp → Evolution (VM GCP) → webhook `supabase/functions/messaging-webhook-evolution`
  → contato/conversa/negócio → `POST /api/messaging/ai/process` → agente responde pela Evolution.
- Infra: VM GCP e2-micro `evolution-api` (us-east1-b, projeto `project-46257211-fa68-4fc0-9ae`),
  Docker (evolution + cloudflared), Cloudflare Tunnel em `https://evolution.dggrowth.com.br`.
  Banco: schema `evolution` no Supabase (role `evolution_app`). Instância `dggrowth`.
- Canal no CRM: `messaging_channels.id = c6618546-0438-45ca-b7cb-3668d08a7251` (provider `evolution`,
  status `connected`; **só `connected`/`active` são aceitos pelo webhook**). Regra em `lead_routing_rules`
  leva novos contatos ao board principal, etapa "Novo lead".
- Edge function `messaging-webhook-evolution`: publicada no Supabase (**versão 8** em 16/12/2026, verify_jwt **desligado**).
- **Números que não são lead** (dono, família, clientes ativos): `messaging_channels.settings.ignorePhones` (só no banco,
  editar por SQL com `jsonb_set`). Não criam contato, conversa nem negócio; a IA não responde. `testPhones` tem prioridade.
  Nome do contato vem só do `pushName` de quem escreve (em `fromMe` ele é o perfil da DG: "Dg growth"/"Você"). PR #15.
- **CRM zerado em 16/12/2026** (contatos, negócios, conversas, mensagens). Backup local em
  `Clientes\DG Growth\08_Relatorios\2026-12-16_backup-crm\` (nunca no repo).
  O plugin do Supabase está ligado nesta pasta (`.claude/settings.json`, conta da DG): dá para publicar e rodar SQL daqui.
  Autenticação: header `apikey` do webhook = `credentials.apiKey` do canal.
- **Segredos** ficam no GCP Secret Manager (`evolution-api-key`, `evolution-db-password`,
  `cloudflared-token`), lidos no boot por um serviço systemd (`evolution-stack`) que grava
  `/run/evolution/secrets.env` em tmpfs; não há `.env` com segredos no disco. A VM usa a conta de
  serviço `evolution-vm` (só lê esses 3). Valores nunca vão para o repo.
  Rotacionar a API key: nova versão do secret → `sudo systemctl restart evolution-stack` →
  atualizar `credentials.apiKey` do canal (via SQL) e o header `apikey` do webhook (`POST /webhook/set/dggrowth`).
- Configurações que importam: `DATABASE_SAVE_DATA_NEW_MESSAGE=true` e webhook com `base64:true`
  (sem isso o áudio falha com "Message not found"). Eventos do webhook: `MESSAGES_UPSERT`, `MESSAGES_UPDATE`,
  `CONNECTION_UPDATE` e **`SEND_MESSAGE`** (ligado em 01/12/2026).
- **Outros scripts usando a mesma instância (ex.: prospecção de sites):** mensagem enviada pela API dispara `SEND_MESSAGE`.
  Desde a v5 da função (01/12/2026), conversa iniciada pela DG nasce com a IA pausada (`iniciada_pela_dg`) e **sem negócio**;
  envio da API numa conversa existente pausa a IA como resposta humana. Ecos da própria IA do CRM são reconhecidos
  (`claimCrmSentMessage`). Resposta com `@lid`: número real lido de `key.remoteJidAlt`; busca com e sem o nono dígito.
- Comportamentos implementados:
  - Eco de mensagens enviadas (`fromMe`) é reivindicado, sem duplicar.
  - Resposta humana pelo celular **pausa a IA** da conversa (`metadata.ai_paused`).
  - Contato já existente reaproveita o negócio aberto (trigger do banco proíbe 2 negócios do mesmo
    contato na mesma etapa); sem negócio, `autoCreateDeal` cria um. Conversa sem `metadata.deal_id` = IA muda ("No deal associated").
  - Áudio: a edge function manda o base64 ao `/api/messaging/ai/process`, que transcreve com o Gemini da org
    (`lib/ai/agent/transcribe-audio.ts`), salva `content.transcription` e o agente responde ao texto.
- Segurança: WAF da Cloudflare bloqueia `/manager`; SSH só via IAP; orçamento de R$ 10/mês com alerta.
- Testado em produção: texto, áudio, pausa por resposta humana, reinício da VM (sessão reconecta sozinha).
  Contato totalmente novo (número que nunca falou com o CRM): testado pelo Carlos em 03/11/2026.
- Risco inerente da API não oficial: banimento. Evitar disparos em massa e mensagens a quem não escreveu primeiro.
- PRs: #6 (pausa por humano), #7 (negócio existente + áudio), #8 (sincroniza áudio via base64), #12 (webhook v5 que separa a prospecção
  + roteiro de automação de processos, mergeado em 10/12/2026), #13 (agente único, avisos pelo WhatsApp, #reiniciar,
  respostas sem duplicar; mergeado em 13/12/2026). Todos mergeados.
- Branch `feat/agente-duas-frentes`: nome antigo, já mergeada. Trabalho novo começa num branch novo a partir da `main`.

### 1c. Agente único de triagem (no ar desde 13/12/2026; substituiu o SDR/Closer de 10/12)
Decisão do Carlos após pesquisa (13/12): volume baixo e venda consultiva com o fundador como especialista → IA atende
rápido, faz uma triagem curtíssima e passa o lead; o especialista faz diagnóstico e fechamento.
- Fonte dos textos: `supabase/manual/20261213_agente_unico_triagem.sql` (prompt base da org + etapa Novo lead; Qualificado
  com IA **desligada**). Rodar de novo se alguém ligar/desligar a IA da etapa pela UI. Conferir no banco depois de aplicar.
- Fluxo (definido pelo Carlos): 1) abertura fixa "Olá, tudo bem? Sou uma assistente automatizada, baseada em inteligência
  artificial, configurada pelos especialistas da DG Growth. Você pode ter isso na sua empresa, e muito mais! Posso anotar
  seu nome? E este número é o melhor para contato?"; 2) pergunta o **segmento**; 3) numa mensagem, cita **3 processos do
  segmento** que a IA melhora e pergunta se quer contato de um especialista; 4) aceitou → "Combinado..." e o negócio vai
  para Qualificado (IA fica muda). Nunca fala de valores, sem e-mail, sem horário, sem emojis.
- Critérios (2, todos `met=true`): informou segmento/processo ou pediu pessoa; aceitou o contato.
- Settings: max_messages 12, delay 20s, `handoff_message` (resposta ao lead no handoff), handoff_keywords só frases
  completas ("falar com um atendente", "pessoa real"...; nunca palavra solta como "atendente").
  **Armadilha:** `max_messages_per_conversation` conta TODAS as mensagens da IA na conversa, não por etapa.
- **Avisos para a equipe pelo WhatsApp** (PR #13): lead qualificado ou pedido de humano → o número da empresa manda
  mensagem para `messaging_channels.settings.notifyPhones` (só no banco; o do Carlos já cadastrado). Vale para qualquer
  cliente (config por canal). Telegram continua opcional (`organization_settings.telegram_*`). No handoff a IA da conversa
  fica pausada (`ai_paused_reason = 'handoff'`). Webhook v7 ignora o eco desses avisos.
- Mensagens seguidas do lead: depois do delay, só a execução da última mensagem responde (`hasNewerInboundMessage`).
- **Teste pelo número pessoal do Carlos** (`settings.testPhones`): `#reiniciar` chama `public.reset_test_contact` e apaga
  conversa e negócio do contato para recomeçar como lead novo. Testado em 13/12: fluxo completo até Qualificado.
- Limitação conhecida: depois de Qualificado não há IA; mensagens do lead ficam para o Carlos responder.

## 2. Instagram orgânico automático (projeto separado)
Não faz mais parte do CRM. Vive em https://github.com/DGGrowth/instagram-autopost
(Vercel `instagram-autopost`, banco Firestore no projeto GCP `dg-ig-autopost`).
O CRM não compartilha código, banco nem credenciais com ele.

## 3. Meta Ads
- Conta de anúncios **CTA-DGGrowth** `861163187945684` (BM DGGrowth `152108020129648`).
- Campanha de mensagens para WhatsApp, R$ 10/dia, São Paulo capital, IG + FB:
  **pausada de propósito**; o Carlos a reativa manualmente (o número agora é o real, via Evolution).

## Pendências
1. ~~Testar contato novo~~ — feito em 03/11/2026; anúncios podem ser reativados pelo Carlos.
2. Trocar o **App Secret** do app Meta (foi exposto); só relevante se voltar ao canal oficial
   (senão, desativar o canal antigo `e7ea38c6-…`).
2b. Erro não fatal: `ai_conversation_log.context_snapshot` nulo ao registrar tokens.
2c. Monitorar o tamanho do schema `evolution` no Supabase (free ~500 MB; mensagens agora são salvas).
3. Ativar faturamento do Gemini (Google AI Studio) para estabilidade; depois testar modelo maior.
4. ~~Aviso de lead qualificado~~ — feito em 13/12/2026 pelo WhatsApp (PR #13; produção `88ea35d` READY na Vercel em 13/12).
   Falta ver o aviso chegar num teste real (fluxo até "sim" e um teste com "quero falar com um atendente").
4g. ~~`NEXT_PUBLIC_APP_URL`~~ — criada na Vercel em 14/12/2026 (produção, `https://crm-dg-growth.vercel.app`): dá o link
   "Abrir no CRM" nos avisos. Variável `NEXT_PUBLIC_*` só vale depois de um novo deploy.
4b. ~~Fase 2 das duas frentes~~ — cancelada em 10/12/2026: a DG deixou o marketing; frente única.
4c. Testar mais cenários do agente único: pedido de preço, lead pedindo marketing, "quero falar com um atendente"
   (deve responder `handoff_message`, pausar e avisar), segmento incomum. Ler `messaging_messages` e `ai_conversation_log`.
   A conversa de teste da Vivian (`6993009d-…`, deal `55dfeb78-…`) ficou em "Diagnóstico agendado" e pode ser apagada.
   Teste: pelo número pessoal com `#reiniciar` (seção 1c); o Carlos não responde pelo número da DG durante o teste.
4d. Testar a separação da prospecção (webhook v5): resposta de um prospect não pode criar negócio nem acordar a IA.
4e. Antes de reativar os anúncios do Meta Ads, revisar o texto (foi escrito antes do novo posicionamento).
4f. Atualizar o Claude Doc do roteiro para o agente único de 13/12.
5. Ajustes finos do agente que a UI não expõe (palavras de handoff, delay, máx. mensagens) via SQL.
