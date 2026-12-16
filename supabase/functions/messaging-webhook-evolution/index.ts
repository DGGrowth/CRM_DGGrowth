/**
 * Evolution API Webhook Handler
 *
 * Recebe eventos da Evolution API (mensagens, status, etc.) e processa:
 * - Mensagens recebidas → cria/atualiza conversa + insere mensagem
 * - Status updates → atualiza status da mensagem
 * - Connection updates → atualiza status do canal
 *
 * Rota:
 * - `POST /functions/v1/messaging-webhook-evolution/<channel_id>`
 *
 * Autenticação:
 * - Header `x-api-key` ou `apikey` verificado contra `EVOLUTION_WEBHOOK_SECRET`
 *   (global) ou, se ausente, contra o `apiKey` nos credentials do canal.
 * - Nunca aceita sem auth (default-deny).
 *
 * Deploy:
 * - Esta função deve ser deployada com `--no-verify-jwt` pois recebe
 *   chamadas externas da Evolution API sem JWT do Supabase.
 * - Exemplo: `supabase functions deploy messaging-webhook-evolution --no-verify-jwt`
 */
import { createClient } from "npm:@supabase/supabase-js@2";

// =============================================================================
// TYPES
// =============================================================================

interface EvolutionMessageKey {
  remoteJid: string;
  id: string;
  fromMe: boolean;
  /** Evolution v2.3+: número real (…@s.whatsapp.net) quando remoteJid vem como …@lid. */
  remoteJidAlt?: string;
  senderPn?: string;
}

/** Dados de anúncio "Click to WhatsApp" (só vêm quando a Meta/WhatsApp os repassam). */
interface EvolutionContextInfo {
  externalAdReply?: {
    title?: string;
    body?: string;
    sourceId?: string;
    sourceUrl?: string;
    sourceType?: string;
    ctwaClid?: string;
  };
  entryPointConversionSource?: string;
  entryPointConversionApp?: string;
}

interface EvolutionMessageContent {
  conversation?: string;
  extendedTextMessage?: { text?: string; contextInfo?: EvolutionContextInfo };
  imageMessage?: { caption?: string };
  audioMessage?: Record<string, unknown>;
  videoMessage?: { caption?: string };
  documentMessage?: { fileName?: string };
  stickerMessage?: Record<string, unknown>;
  locationMessage?: { degreesLatitude?: number; degreesLongitude?: number };
  /** Mídia em base64, enviada quando o webhook da instância tem base64 ligado. */
  base64?: string;
}

interface EvolutionMessageData {
  key: EvolutionMessageKey;
  pushName?: string;
  senderPn?: string;
  message?: EvolutionMessageContent;
  messageType?: string;
  messageTimestamp?: number;
  contextInfo?: EvolutionContextInfo;
}

interface EvolutionUpdateData {
  key: EvolutionMessageKey;
  update: { status?: number };
}

interface EvolutionUpsertPayload {
  event: "messages.upsert" | "send.message";
  instance: string;
  data: EvolutionMessageData;
}

interface EvolutionUpdatePayload {
  event: "messages.update";
  instance: string;
  data: EvolutionUpdateData[];
}

interface EvolutionConnectionUpdatePayload {
  event: "connection.update";
  instance: string;
  data: { state?: string };
}

type EvolutionPayload =
  | EvolutionUpsertPayload
  | EvolutionUpdatePayload
  | EvolutionConnectionUpdatePayload
  | { event: string; instance: string; data: unknown };

// =============================================================================
// HELPERS
// =============================================================================

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-api-key, apikey",
  "Access-Control-Max-Age": "86400",
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

function getApiKeyFromRequest(req: Request): string {
  const xApiKey = req.headers.get("x-api-key") || "";
  if (xApiKey.trim()) return xApiKey.trim();

  const apikey = req.headers.get("apikey") || "";
  if (apikey.trim()) return apikey.trim();

  return "";
}

/**
 * Normalize remoteJid to a clean phone number.
 * Handles @s.whatsapp.net and @lid suffixes.
 * Falls back to senderPn when @lid is detected (Evolution bug).
 */
function normalizeRemoteJid(data: EvolutionMessageData): { phone: string | null; lid: string | null } {
  const remoteJid = data.key.remoteJid;
  if (!remoteJid) return { phone: null, lid: null };

  const toPhone = (jid: string) => {
    const digits = jid.split("@")[0].split(":")[0].replace(/\D/g, "");
    return digits ? `+${digits}` : null;
  };

  if (remoteJid.includes("@lid")) {
    // Identificador novo do WhatsApp: o número real vem em remoteJidAlt (v2.3+) ou senderPn.
    const alt = [data.key.remoteJidAlt, data.key.senderPn, data.senderPn].find(
      (j) => j && !j.includes("@lid") && /\d/.test(j)
    );
    // Sem número real, usa os dígitos do lid (comportamento antigo); a busca por
    // metadata.whatsapp_lid ainda acha a conversa original se ela já guardou o lid.
    return { phone: toPhone(alt ?? remoteJid), lid: remoteJid };
  }

  return { phone: toPhone(remoteJid), lid: null };
}

/**
 * Variações do mesmo celular brasileiro: o WhatsApp às vezes entrega o número
 * sem o nono dígito (+55 DD 8 dígitos) e às vezes com ele (+55 DD 9 + 8 dígitos).
 */
function phoneVariants(phone: string): string[] {
  const digits = phone.replace(/\D/g, "");
  const variants = new Set([phone]);
  if (digits.startsWith("55")) {
    const ddd = digits.slice(2, 4);
    const local = digits.slice(4);
    if (local.length === 9 && local.startsWith("9")) {
      variants.add(`+55${ddd}${local.slice(1)}`);
    } else if (local.length === 8 && /^[6-9]/.test(local)) {
      variants.add(`+55${ddd}9${local}`);
    }
  }
  return [...variants];
}

// =============================================================================
// NÚMEROS DE TESTE (#reiniciar)
// =============================================================================

// Comando que um número de teste manda para começar do zero como lead novo.
const RESET_COMMAND = "#reiniciar";

/**
 * Números de teste do canal, em messaging_channels.settings.testPhones
 * (ex.: ["+5515999999999"]). Ficam só no banco: o repositório é público.
 */
function getTestPhones(settings: Record<string, unknown> | null | undefined): Set<string> {
  const raw = settings?.testPhones;
  const list = Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : [];
  return new Set(list.flatMap((p) => phoneVariants(p.startsWith("+") ? p : `+${p.replace(/\D/g, "")}`)));
}

/**
 * Números da equipe que recebem os avisos do CRM (lead qualificado, pedido de humano),
 * em messaging_channels.settings.notifyPhones. O eco desses avisos (fromMe) não pode
 * virar conversa nem pausar a IA de uma conversa de teste com o mesmo número.
 */
function getNotifyPhones(settings: Record<string, unknown> | null | undefined): Set<string> {
  const raw = settings?.notifyPhones;
  const list = Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : [];
  return new Set(list.flatMap((p) => phoneVariants(`+${p.replace(/\D/g, "")}`)));
}

/**
 * Números que não são lead (o próprio dono, família, clientes ativos, contatos pessoais),
 * em messaging_channels.settings.ignorePhones. Mensagens deles, recebidas ou enviadas,
 * não criam contato, conversa nem negócio, e a IA não responde. Editável por SQL, sem deploy.
 * Número que também está em testPhones continua sendo tratado como teste.
 */
function getIgnorePhones(settings: Record<string, unknown> | null | undefined): Set<string> {
  const raw = settings?.ignorePhones;
  const list = Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : [];
  return new Set(list.flatMap((p) => phoneVariants(`+${p.replace(/\D/g, "")}`)));
}

/** Envia um texto pela Evolution. Falha só gera log. */
async function sendEvolutionText(
  credentials: Record<string, string>,
  phone: string,
  text: string
): Promise<void> {
  const { serverUrl, apiKey, instanceName } = credentials;
  if (!serverUrl || !apiKey || !instanceName) return;
  try {
    const res = await fetch(`${serverUrl}/message/sendText/${encodeURIComponent(instanceName)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: apiKey },
      body: JSON.stringify({ number: phone.replace(/\D/g, ""), text }),
    });
    if (!res.ok) console.error(`[Evolution] sendText failed: ${res.status}`);
  } catch (error) {
    console.error("[Evolution] sendText error:", error);
  }
}

/**
 * Extract text preview from Evolution API message by messageType.
 * Used only for last_message_preview (string field).
 */
function extractMessageText(data: EvolutionMessageData): string {
  const { messageType, message } = data;
  if (!message) return "[mensagem]";

  switch (messageType) {
    case "conversation":
      return message.conversation || "[mensagem]";
    case "extendedTextMessage":
      return message.extendedTextMessage?.text || "[mensagem]";
    case "imageMessage":
      return (message.imageMessage as Record<string, unknown>)?.caption as string || "[imagem]";
    case "audioMessage":
      return "[áudio]";
    case "videoMessage":
      return (message.videoMessage as Record<string, unknown>)?.caption as string || "[vídeo]";
    case "documentMessage":
      return (message.documentMessage as Record<string, unknown>)?.fileName as string || "[documento]";
    case "stickerMessage":
      return "[sticker]";
    case "locationMessage": {
      const lat = message.locationMessage?.degreesLatitude ?? 0;
      const lng = message.locationMessage?.degreesLongitude ?? 0;
      return `[localização: ${lat}, ${lng}]`;
    }
    default:
      return "[mensagem]";
  }
}

/**
 * Origem de anúncio (Click to WhatsApp). Duas fontes, ambas opcionais:
 * 1) código do anúncio na mensagem pré-preenchida, ex.: "[A1]" (A + número);
 * 2) externalAdReply/ctwaClid no contextInfo, se a Meta repassar.
 * Retorna null quando não há nenhuma pista de anúncio.
 */
function extractAdAttribution(data: EvolutionMessageData): Record<string, string> | null {
  // Nunca pode derrubar o recebimento da mensagem: qualquer erro vira "sem origem".
  try {
    const text = extractMessageText(data);
    const codeMatch = text.match(/\[(A\d{1,3})\]/i);
    const ctx = data.contextInfo ?? data.message?.extendedTextMessage?.contextInfo;
    const ad = ctx?.externalAdReply;

    const result: Record<string, string> = {};
    if (codeMatch) result.ad_code = codeMatch[1].toUpperCase();
    if (ad?.sourceId) result.ad_source_id = String(ad.sourceId);
    if (ad?.ctwaClid) result.ctwa_clid = String(ad.ctwaClid);
    if (ad?.sourceUrl) result.ad_source_url = String(ad.sourceUrl);
    if (ad?.title) result.ad_title = String(ad.title);

    return Object.keys(result).length > 0 ? result : null;
  } catch (error) {
    console.error("[Evolution] extractAdAttribution error:", error);
    return null;
  }
}

/**
 * Extract structured content from Evolution API message by messageType.
 * Returns { contentType, content } to preserve the real media type.
 */
function extractMessageContent(data: EvolutionMessageData): { contentType: string; content: Record<string, unknown> } {
  const { messageType, message } = data;
  if (!message) return { contentType: "text", content: { type: "text", text: "[mensagem]" } };

  switch (messageType) {
    case "conversation":
      return { contentType: "text", content: { type: "text", text: message.conversation || "[mensagem]" } };
    case "extendedTextMessage":
      return { contentType: "text", content: { type: "text", text: message.extendedTextMessage?.text || "[mensagem]" } };
    case "imageMessage":
      return {
        contentType: "image",
        content: { type: "image", mediaUrl: "", caption: (message.imageMessage as Record<string, unknown>)?.caption as string },
      };
    case "audioMessage":
      return { contentType: "audio", content: { type: "audio", mediaUrl: "" } };
    case "videoMessage":
      return {
        contentType: "video",
        content: { type: "video", mediaUrl: "", caption: (message.videoMessage as Record<string, unknown>)?.caption as string },
      };
    case "documentMessage": {
      const doc = message.documentMessage as Record<string, unknown>;
      return { contentType: "document", content: { type: "document", mediaUrl: "", fileName: doc?.fileName as string } };
    }
    case "stickerMessage":
      return { contentType: "sticker", content: { type: "sticker", mediaUrl: "" } };
    case "locationMessage": {
      const loc = message.locationMessage as Record<string, unknown>;
      return {
        contentType: "location",
        content: { type: "location", latitude: loc?.degreesLatitude ?? 0, longitude: loc?.degreesLongitude ?? 0 },
      };
    }
    default:
      return { contentType: "text", content: { type: "text", text: `[${messageType || "mensagem"}]` } };
  }
}

// Tipos que indicam uma pessoa digitando/enviando no app. Reações, protocolo
// (apagar/editar) e tipos desconhecidos não devem pausar a IA.
const HUMAN_MESSAGE_TYPES = new Set([
  "conversation",
  "extendedTextMessage",
  "imageMessage",
  "audioMessage",
  "videoMessage",
  "documentMessage",
  "stickerMessage",
  "locationMessage",
]);

// A Evolution devolve como fromMe tudo que sai pela API, inclusive o que o CRM
// envia. O CRM grava a linha como "pending" sem external_id e só preenche depois
// do envio; se o webhook chegar antes, tenta assumir essa linha.
const CRM_SEND_WINDOW_MS = 90_000;

/**
 * Retorna true quando o fromMe corresponde a uma mensagem enviada pelo CRM
 * (já associada ou associada agora), false quando veio do app do celular.
 */
async function claimCrmSentMessage(
  supabase: ReturnType<typeof createClient>,
  conversationId: string,
  externalMessageId: string
): Promise<boolean> {
  // Já associada pelo CRM: external_id existe (índice único é global)
  const { data: already } = await supabase
    .from("messaging_messages")
    .select("id")
    .eq("external_id", externalMessageId)
    .maybeSingle();
  if (already) return true;

  const since = new Date(Date.now() - CRM_SEND_WINDOW_MS).toISOString();
  const { data: pending } = await supabase
    .from("messaging_messages")
    .select("id")
    .eq("conversation_id", conversationId)
    .eq("direction", "outbound")
    .in("sender_type", ["ai", "user"])
    .is("external_id", null)
    .in("status", ["pending", "sent"])
    .gte("created_at", since)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (!pending) return false;

  // .is(external_id, null) evita duas execuções assumirem a mesma linha
  const { data: claimed, error } = await supabase
    .from("messaging_messages")
    .update({ external_id: externalMessageId })
    .eq("id", pending.id)
    .is("external_id", null)
    .select("id");
  if (error) {
    console.error("[Evolution] Failed to claim CRM-sent message:", error);
    return false;
  }
  return (claimed?.length ?? 0) > 0;
}

async function pauseAIForHumanReply(
  supabase: ReturnType<typeof createClient>,
  conversationId: string
) {
  const { data: conv } = await supabase
    .from("messaging_conversations")
    .select("metadata")
    .eq("id", conversationId)
    .maybeSingle();

  const { error } = await supabase
    .from("messaging_conversations")
    .update({
      metadata: {
        ...((conv?.metadata as Record<string, unknown>) ?? {}),
        ai_paused: true,
        ai_paused_reason: "human_reply_whatsapp_app",
        ai_paused_at: new Date().toISOString(),
      },
    })
    .eq("id", conversationId);
  if (error) console.error("[Evolution] Failed to pause AI:", error);
}

/**
 * Map Evolution API numeric status to internal string status.
 * 3 → sent, 4 → delivered, 5 → read
 */
function mapNumericStatus(status: number): string | null {
  const map: Record<number, string> = {
    3: "sent",
    4: "delivered",
    5: "read",
  };
  return map[status] ?? null;
}

/**
 * Trigger AI Agent processing for inbound message.
 * Fire-and-forget: errors are logged but don't fail the webhook.
 */
async function triggerAIProcessing(params: {
  conversationId: string;
  organizationId: string;
  messageText: string;
  messageId?: string;
  audio?: { base64: string; mimeType: string };
}): Promise<void> {
  const appUrl = Deno.env.get("APP_URL") || Deno.env.get("CRM_APP_URL") || "http://localhost:3000";
  const internalSecret = Deno.env.get("INTERNAL_API_SECRET");

  if (!internalSecret) {
    console.warn("[Evolution] INTERNAL_API_SECRET not set, skipping AI processing");
    return;
  }

  const endpoint = `${appUrl}/api/messaging/ai/process`;

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": internalSecret,
      },
      body: JSON.stringify({
        conversationId: params.conversationId,
        organizationId: params.organizationId,
        messageText: params.messageText,
        messageId: params.messageId,
        ...(params.audio ? { audio: params.audio } : {}),
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      console.error(`[Evolution] AI processing failed: ${response.status} ${text}`);
      return;
    }

    const result = await response.json();
    console.log("[Evolution] AI processing result:", result);
  } catch (error) {
    console.error("[Evolution] AI processing fetch error:", error);
  }
}

// =============================================================================
// MAIN HANDLER
// =============================================================================

Deno.serve(async (req) => {
  // CORS preflight
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return json(405, { error: "Método não permitido" });
  }

  // Extract channelId from URL path (multi-tenant auth pattern)
  // Supports both /{channelId} and /{channelId}/{eventName} (webhookByEvents mode)
  const url = new URL(req.url);
  const uuidRegex = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const channelId = url.pathname.match(uuidRegex)?.[0] ?? null;
  if (!channelId) {
    return json(400, { error: "channel_id ausente na URL" });
  }

  // Parse payload
  let payload: EvolutionPayload;
  try {
    payload = (await req.json()) as EvolutionPayload;
  } catch {
    return json(400, { error: "JSON inválido" });
  }

  // Setup Supabase client
  const supabaseUrl =
    Deno.env.get("CRM_SUPABASE_URL") ?? Deno.env.get("SUPABASE_URL");
  const serviceKey =
    Deno.env.get("CRM_SUPABASE_SECRET_KEY") ??
    Deno.env.get("CRM_SUPABASE_SERVICE_ROLE_KEY") ??
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!supabaseUrl || !serviceKey) {
    return json(500, { error: "Supabase não configurado no runtime" });
  }

  const supabase = createClient(supabaseUrl, serviceKey);

  // Fetch channel by ID (not by instance name — avoids attacker-controlled lookup)
  const { data: channel, error: channelErr } = await supabase
    .from("messaging_channels")
    .select("id, organization_id, business_unit_id, external_identifier, status, credentials, settings")
    .eq("id", channelId)
    .in("status", ["connected", "active"])
    .maybeSingle();

  if (channelErr) {
    console.error("[Evolution] Error fetching channel:", channelErr);
    return json(200, { ok: false, error: "Erro ao buscar canal" });
  }

  if (!channel) {
    return json(200, { ok: false, error: "Canal não encontrado" });
  }

  // Auth default-deny: try global EVOLUTION_WEBHOOK_SECRET first,
  // then fall back to apiKey stored in channel credentials.
  // Never accept without auth.
  const webhookSecret =
    Deno.env.get("EVOLUTION_WEBHOOK_SECRET") ??
    (channel.credentials as Record<string, string>)?.apiKey;
  const providedKey = getApiKeyFromRequest(req);

  if (!webhookSecret || !providedKey || providedKey !== webhookSecret) {
    return json(401, { error: "API key inválida" });
  }

  // Log instance name from payload (truncated to prevent log injection)
  const instanceName = (payload as { instance?: string }).instance ?? "";

  // Normalize event name: Evolution v2 sends UPPERCASE, some versions use lowercase
  const eventNorm = payload.event?.toLowerCase().replace(/_/g, ".");

  try {
    if (eventNorm === "messages.upsert" || eventNorm === "send.message") {
      // send.message = mensagem enviada pela API da Evolution (IA do CRM, prospecção ou outro
      // script). Mesmo formato do upsert com fromMe=true: ecos do CRM são reconhecidos em
      // claimCrmSentMessage; os demais pausam a IA da conversa ou criam a conversa já pausada.
      await handleMessagesUpsert(supabase, channel, payload as EvolutionUpsertPayload);
    } else if (eventNorm === "messages.update") {
      await handleMessagesUpdate(supabase, channel, payload as EvolutionUpdatePayload);
    } else if (eventNorm === "connection.update") {
      await handleConnectionUpdate(supabase, channel, payload as EvolutionConnectionUpdatePayload);
    } else {
      console.log(`[Evolution] Unhandled event: ${payload.event} instance: ${instanceName.slice(0, 64)}`);
    }

    return json(200, { ok: true, event: payload.event });
  } catch (error) {
    console.error("[Evolution] Webhook processing error:", error);
    // Always return 200 to avoid retry storms
    return json(200, {
      ok: false,
      error: "Erro ao processar webhook",
      details: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

// =============================================================================
// EVENT HANDLERS
// =============================================================================

async function handleMessagesUpsert(
  supabase: ReturnType<typeof createClient>,
  channel: {
    id: string;
    organization_id: string;
    business_unit_id: string;
    external_identifier: string;
    credentials: Record<string, string>;
    settings?: Record<string, unknown> | null;
  },
  payload: EvolutionUpsertPayload
) {
  const { data } = payload;

  const remoteJid = data.key.remoteJid;

  // Skip groups and broadcast — not supported for now
  if (remoteJid.includes("@g.us")) return;
  if (remoteJid === "status@broadcast") return;

  const isFromMe = data.key.fromMe === true;
  const direction = isFromMe ? "outbound" : "inbound";

  // @lid: o número real vem em key.remoteJidAlt / senderPn (ver normalizeRemoteJid)
  const { phone, lid } = normalizeRemoteJid(data);
  if (!phone) {
    console.warn(`[Evolution] Could not normalize remoteJid: ${remoteJid}`);
    return;
  }
  const variants = phoneVariants(phone);

  // Número de teste: "#reiniciar" apaga a conversa e o negócio para começar do zero
  const testPhones = getTestPhones(channel.settings);
  const isTestPhone = variants.some((v) => testPhones.has(v));
  const notifyPhones = getNotifyPhones(channel.settings);
  const isNotifyPhone = variants.some((v) => notifyPhones.has(v));

  // Número que não é lead: nada entra no CRM
  const ignorePhones = getIgnorePhones(channel.settings);
  if (!isTestPhone && variants.some((v) => ignorePhones.has(v))) {
    console.log("[Evolution] Ignored phone, skipping message");
    return;
  }

  if (isTestPhone && !isFromMe) {
    const text = extractMessageText(data).trim().toLowerCase();
    if (text === RESET_COMMAND) {
      const { data: result, error: resetErr } = await supabase.rpc("reset_test_contact", {
        p_channel_id: channel.id,
        p_phones: variants,
      });
      if (resetErr) {
        console.error("[Evolution] reset_test_contact failed:", resetErr);
        await sendEvolutionText(channel.credentials, phone, "Não consegui reiniciar o teste. Veja os logs do webhook.");
        return;
      }
      console.log("[Evolution] Test contact reset:", result);
      await sendEvolutionText(
        channel.credentials,
        phone,
        "Teste reiniciado. Sua próxima mensagem começa como um lead novo."
      );
      return;
    }
  }

  const externalMessageId = data.key.id;
  const { contentType, content } = extractMessageContent(data);
  const messageText = extractMessageText(data); // for last_message_preview only
  // Em mensagem enviada pela DG (fromMe), o pushName é o nome de quem enviou, ou seja,
  // o próprio perfil da DG ("Dg growth" pelo celular, "Você" pela API). Só vale o do contato.
  const pushName = isFromMe ? undefined : data.pushName?.trim() || undefined;
  const timestamp = data.messageTimestamp
    ? new Date(data.messageTimestamp * 1000)
    : new Date();

  // Find existing conversation: pelo número (com e sem o nono dígito) e, se não achar, pelo lid
  const { data: convByPhone, error: convFindErr } = await supabase
    .from("messaging_conversations")
    .select("id, contact_id, metadata")
    .eq("channel_id", channel.id)
    .in("external_contact_id", variants)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (convFindErr) throw convFindErr;

  let existingConv = convByPhone;
  if (!existingConv && lid) {
    const { data: convByLid, error: lidFindErr } = await supabase
      .from("messaging_conversations")
      .select("id, contact_id, metadata")
      .eq("channel_id", channel.id)
      .eq("metadata->>whatsapp_lid", lid)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (lidFindErr) throw lidFindErr;
    existingConv = convByLid;
  }

  let conversationId: string;
  let contactId: string | null = null;

  if (existingConv) {
    conversationId = existingConv.id;
    contactId = existingConv.contact_id;

    // Guarda o lid para reconhecer a conversa quando o número real não vier junto
    const convMeta = (existingConv.metadata as Record<string, unknown>) ?? {};
    if (lid && convMeta.whatsapp_lid !== lid) {
      const { error: lidSaveErr } = await supabase
        .from("messaging_conversations")
        .update({ metadata: { ...convMeta, whatsapp_lid: lid } })
        .eq("id", conversationId);
      if (lidSaveErr) console.error("[Evolution] Failed to save whatsapp_lid:", lidSaveErr);
    }

    // Contato que nasceu só com o número (conversa iniciada pela DG): quando ele responde,
    // passa a usar o nome do perfil dele. Nome dado por alguém da equipe não é trocado.
    if (pushName && contactId) {
      const { error: nameErr } = await supabase
        .from("contacts")
        .update({ name: pushName })
        .eq("id", contactId)
        .in("name", variants);
      if (nameErr) console.error("[Evolution] Failed to update contact name:", nameErr);
    }
  } else {
    // Número de teste sem conversa: mensagem enviada pela DG (ex.: a confirmação do
    // #reiniciar) não cria conversa pausada, senão o próximo teste nasceria sem IA.
    // Número da equipe: o eco dos avisos do CRM também não vira conversa.
    if (isFromMe && (isTestPhone || isNotifyPhone)) return;

    // Find or create contact
    const { data: existingContact, error: contactLookupErr } = await supabase
      .from("contacts")
      .select("id")
      .eq("organization_id", channel.organization_id)
      .in("phone", variants)
      .is("deleted_at", null)
      .order("created_at")
      .limit(1)
      .maybeSingle();

    if (contactLookupErr) {
      console.error("[Evolution] Error looking up existing contact:", contactLookupErr);
      throw contactLookupErr;
    }

    if (existingContact) {
      contactId = existingContact.id;
    } else {
      const contactName = pushName || phone;

      const { data: newContact, error: contactCreateErr } = await supabase
        .from("contacts")
        .insert({
          organization_id: channel.organization_id,
          name: contactName,
          phone: phone,
          source: "whatsapp",
        })
        .select("id")
        .single();

      if (contactCreateErr) {
        console.error("[Evolution] Error auto-creating contact:", contactCreateErr);
      } else {
        contactId = newContact.id;
        console.log(`[Evolution] Auto-created contact: ${contactId} for phone ${phone}`);
      }
    }

    // Origem de anúncio: só na primeira mensagem recebida da conversa
    const adAttribution = isFromMe ? null : extractAdAttribution(data);

    // Conversa iniciada pela DG (prospecção pela Evolution ou mensagem do celular para
    // um número novo): não é lead de entrada. IA pausada desde o início e sem negócio no funil.
    const startedByDg = isFromMe;
    const newConvMetadata: Record<string, unknown> = {
      ...(adAttribution ? { ad_attribution: adAttribution } : {}),
      ...(lid ? { whatsapp_lid: lid } : {}),
      ...(startedByDg
        ? {
            started_by: "dg",
            ai_paused: true,
            ai_paused_reason: "iniciada_pela_dg",
            ai_paused_at: new Date().toISOString(),
          }
        : {}),
    };

    // Create conversation
    const { data: newConv, error: convCreateErr } = await supabase
      .from("messaging_conversations")
      .insert({
        organization_id: channel.organization_id,
        channel_id: channel.id,
        business_unit_id: channel.business_unit_id,
        external_contact_id: phone,
        external_contact_name: pushName || phone,
        contact_id: contactId,
        status: "open",
        priority: "normal",
        ...(Object.keys(newConvMetadata).length > 0 ? { metadata: newConvMetadata } : {}),
      })
      .select("id")
      .single();

    if (convCreateErr) throw convCreateErr;
    conversationId = newConv.id;

    // Auto-create deal if lead routing rule exists (só para quem escreveu primeiro)
    if (contactId && !startedByDg) {
      const routingRule = await getLeadRoutingRule(supabase, channel.id);
      if (routingRule) {
        await autoCreateDeal(supabase, {
          organizationId: channel.organization_id,
          contactId,
          boardId: routingRule.boardId,
          stageId: routingRule.stageId,
          conversationId,
          contactName: pushName || phone,
          adAttribution,
        });
      }
    }
  }

  // Eco de uma mensagem que o próprio CRM enviou (IA ou operador pela UI):
  // associa o external_id à linha existente em vez de criar outra, e não pausa a IA.
  if (isFromMe && (await claimCrmSentMessage(supabase, conversationId, externalMessageId))) {
    await supabase
      .from("messaging_conversations")
      .update({
        last_message_at: timestamp.toISOString(),
        last_message_preview: messageText.slice(0, 100),
        last_message_direction: direction,
      })
      .eq("id", conversationId);
    return;
  }

  // Eco de aviso do CRM para a equipe (não é resposta ao lead): não grava nem pausa a IA
  if (isFromMe && isNotifyPhone) return;

  // Insert message (inbound or outbound from WhatsApp app)
  // Preserve real content type instead of always saving as 'text'
  const { data: insertedMsg, error: msgErr } = await supabase
    .from("messaging_messages")
    .insert({
      conversation_id: conversationId,
      external_id: externalMessageId,
      direction,
      content_type: contentType,
      content,
      status: direction === "outbound" ? "sent" : "delivered",
      ...(direction === "outbound"
        ? { sent_at: timestamp.toISOString() }
        : { delivered_at: timestamp.toISOString() }),
      sender_name: isFromMe ? null : pushName,
      metadata: {
        evolution_message_id: externalMessageId,
        message_type: data.messageType,
        timestamp: data.messageTimestamp,
      },
    })
    .select("id")
    .maybeSingle();

  if (msgErr) {
    if (!msgErr.message.toLowerCase().includes("duplicate")) {
      throw msgErr;
    }
    console.log(`[Evolution] Duplicate message ignored: ${externalMessageId}`);
    return;
  }

  // Update conversation — only reopen (status: open) for inbound messages
  const { error: convUpdateErr } = await supabase
    .from("messaging_conversations")
    .update({
      last_message_at: timestamp.toISOString(),
      last_message_preview: messageText.slice(0, 100),
      last_message_direction: direction,
      ...(isFromMe ? {} : { status: "open" }),
    })
    .eq("id", conversationId);

  if (convUpdateErr) {
    console.error("[Evolution] Failed to update conversation:", convUpdateErr, { conversationId });
  }

  // Pessoa respondeu pelo app do celular: pausa a IA nesta conversa
  if (isFromMe && HUMAN_MESSAGE_TYPES.has(data.messageType ?? "")) {
    await pauseAIForHumanReply(supabase, conversationId);
  }

  // Only trigger AI for inbound text messages
  // insertedMsg.id is the internal UUID from the insert — never fall back to
  // externalMessageId (an Evolution message key, not a UUID) or the AI endpoint
  // will reject the request silently.
  if (!isFromMe && contentType === "text" && insertedMsg?.id) {
    const textContent = content.text as string | undefined;
    if (textContent) {
      triggerAIProcessing({
        conversationId,
        organizationId: channel.organization_id,
        messageText: textContent,
        messageId: insertedMsg.id,
      }).catch((err) => {
        console.error("[Evolution] AI processing trigger error:", err);
      });
    }
  }

  // Áudio do cliente: baixa da Evolution e manda para o CRM transcrever e responder
  if (!isFromMe && contentType === "audio" && insertedMsg?.id) {
    // A Evolution não guarda mensagens no banco, então o áudio só vem no próprio webhook
    // (base64 ligado na instância); buscar depois pela API devolve "Message not found".
    const audio =
      extractInlineAudio(data.message) ??
      (await fetchEvolutionAudio(channel.credentials, externalMessageId));
    if (audio) {
      triggerAIProcessing({
        conversationId,
        organizationId: channel.organization_id,
        messageText: "[áudio]",
        messageId: insertedMsg.id,
        audio,
      }).catch((err) => {
        console.error("[Evolution] AI audio trigger error:", err);
      });
    }
  }
}

// ~2 MB de áudio em base64: cobre mensagens de voz de alguns minutos e fica
// abaixo do limite de 4,5 MB do corpo das funções da Vercel.
const MAX_AUDIO_BASE64_LENGTH = 2_800_000;

function extractInlineAudio(
  message: EvolutionMessageContent | undefined
): { base64: string; mimeType: string } | null {
  const base64 = (message?.base64 ?? "").replace(/^data:[^;]+;base64,/, "");
  if (!base64) return null;
  if (base64.length > MAX_AUDIO_BASE64_LENGTH) {
    console.warn("[Evolution] Audio too large, skipping transcription");
    return null;
  }

  const rawMime = (message?.audioMessage?.mimetype as string | undefined) ?? "audio/ogg";
  return { base64, mimeType: rawMime.split(";")[0].trim() || "audio/ogg" };
}

/**
 * Baixa o áudio de uma mensagem recebida pela API da Evolution.
 * Retorna null em qualquer falha: sem áudio a IA simplesmente não responde.
 */
async function fetchEvolutionAudio(
  credentials: Record<string, string>,
  messageId: string
): Promise<{ base64: string; mimeType: string } | null> {
  const { serverUrl, apiKey, instanceName } = credentials;
  if (!serverUrl || !apiKey || !instanceName) return null;

  try {
    const res = await fetch(
      `${serverUrl}/chat/getBase64FromMediaMessage/${encodeURIComponent(instanceName)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: apiKey },
        body: JSON.stringify({ message: { key: { id: messageId } } }),
      }
    );
    if (!res.ok) {
      console.error(`[Evolution] Audio download failed: ${res.status}`);
      return null;
    }

    const data = (await res.json()) as { base64?: string; mimetype?: string };
    const base64 = (data.base64 ?? "").replace(/^data:[^;]+;base64,/, "");
    if (!base64 || base64.length > MAX_AUDIO_BASE64_LENGTH) {
      console.warn("[Evolution] Audio empty or too large, skipping transcription");
      return null;
    }

    // "audio/ogg; codecs=opus" → "audio/ogg"
    const mimeType = (data.mimetype ?? "audio/ogg").split(";")[0].trim() || "audio/ogg";
    return { base64, mimeType };
  } catch (error) {
    console.error("[Evolution] Audio download error:", error);
    return null;
  }
}

async function handleMessagesUpdate(
  supabase: ReturnType<typeof createClient>,
  channel: { id: string },
  payload: EvolutionUpdatePayload
) {
  const updates = payload.data;
  if (!Array.isArray(updates)) return;

  for (const update of updates) {
    // Only process outbound message status updates
    if (!update.key.fromMe) continue;

    const externalId = update.key.id;
    const numericStatus = update.update?.status;
    if (numericStatus === undefined) continue;

    const newStatus = mapNumericStatus(numericStatus);
    if (!newStatus) {
      console.log(`[Evolution] Unmapped status code: ${numericStatus} for ${externalId}`);
      continue;
    }

    // Scope update to this channel (tenant isolation — defense-in-depth beyond RLS)
    const { data: msgRow } = await supabase
      .from("messaging_messages")
      .select("id, messaging_conversations!inner(channel_id)")
      .eq("external_id", externalId)
      .eq("messaging_conversations.channel_id", channel.id)
      .maybeSingle();

    if (!msgRow) {
      console.log(`[Evolution] Status update ignored: message ${externalId} not found in channel ${channel.id}`);
      continue;
    }

    const { error } = await supabase
      .from("messaging_messages")
      .update({
        status: newStatus,
        ...(newStatus === "delivered" ? { delivered_at: new Date().toISOString() } : {}),
        ...(newStatus === "read" ? { read_at: new Date().toISOString() } : {}),
      })
      .eq("id", (msgRow as { id: string }).id);

    if (error) {
      console.error(`[Evolution] Error updating status for ${externalId}:`, error);
    } else {
      console.log(`[Evolution] Status updated: ${externalId} → ${newStatus}`);
    }
  }
}

async function handleConnectionUpdate(
  supabase: ReturnType<typeof createClient>,
  channel: { id: string; credentials: Record<string, string> },
  payload: EvolutionConnectionUpdatePayload
) {
  // "connecting" is intentionally omitted — writing it would break the channel
  // lookup (which only accepts "connected"/"active"), silently dropping all
  // subsequent webhooks until the status is manually fixed.
  const stateMap: Record<string, string> = {
    open: "connected",
    close: "disconnected",
  };

  const state = payload.data?.state;
  if (!state) return;

  const newStatus = stateMap[state];
  if (!newStatus) return;

  // When connecting, try to fetch the phone number from Evolution API and save
  // it as settings.displayPhone so the UI can show it like Z-API does.
  const updatePayload: Record<string, unknown> = { status: newStatus };

  if (newStatus === "connected") {
    const phone = await fetchEvolutionPhone(channel.credentials);
    if (phone) {
      // Merge displayPhone into existing settings to avoid overwriting other fields
      const { data: current } = await supabase
        .from("messaging_channels")
        .select("settings")
        .eq("id", channel.id)
        .maybeSingle();
      updatePayload.settings = { ...(current?.settings ?? {}), displayPhone: phone };
      console.log(`[Evolution] Fetched phone for channel ${channel.id}: ${phone}`);
    }
  }

  const { error } = await supabase
    .from("messaging_channels")
    .update(updatePayload)
    .eq("id", channel.id);

  if (error) {
    console.error("[Evolution] Failed to update channel status:", error, { state, channelId: channel.id });
  } else {
    console.log(`[Evolution] Channel ${channel.id} status → ${newStatus}`);
  }
}

/**
 * Fetch the WhatsApp phone number connected to an Evolution instance.
 * Returns "+5521982219966" style string, or null on failure.
 */
async function fetchEvolutionPhone(
  credentials: Record<string, string>
): Promise<string | null> {
  const { serverUrl, apiKey, instanceName } = credentials;
  if (!serverUrl || !apiKey || !instanceName) return null;

  try {
    const res = await fetch(
      `${serverUrl}/instance/fetchInstances?instanceName=${encodeURIComponent(instanceName)}`,
      { headers: { apikey: apiKey } }
    );
    if (!res.ok) return null;

    const data = await res.json() as Array<{ ownerJid?: string; instance?: { owner?: string } }>;
    // Evolution v2 uses ownerJid at root level; older versions use instance.owner
    const owner = data[0]?.ownerJid ?? data[0]?.instance?.owner; // e.g. "5521982219966@s.whatsapp.net"
    if (!owner) return null;

    const digits = owner.split("@")[0].replace(/\D/g, "");
    return digits ? `+${digits}` : null;
  } catch {
    return null;
  }
}

// =============================================================================
// HELPERS
// =============================================================================

async function getLeadRoutingRule(
  supabase: ReturnType<typeof createClient>,
  channelId: string
): Promise<{ boardId: string; stageId: string | null } | null> {
  const { data, error } = await supabase
    .from("lead_routing_rules")
    .select("board_id, stage_id, enabled")
    .eq("channel_id", channelId)
    .maybeSingle();

  if (error) {
    console.error("[Evolution] Error fetching lead routing rule:", error);
    return null;
  }

  if (!data || !data.enabled || !data.board_id) return null;

  return { boardId: data.board_id, stageId: data.stage_id };
}

async function autoCreateDeal(
  supabase: ReturnType<typeof createClient>,
  params: {
    organizationId: string;
    contactId: string;
    boardId: string;
    stageId?: string | null;
    conversationId: string;
    contactName: string;
    adAttribution?: Record<string, string> | null;
  }
) {
  try {
    let stageId = params.stageId;

    if (!stageId) {
      const { data: firstStage, error: stageErr } = await supabase
        .from("board_stages")
        .select("id")
        .eq("board_id", params.boardId)
        .order("order", { ascending: true })
        .limit(1)
        .single();

      if (stageErr || !firstStage) {
        console.error("[Evolution] Could not find first stage for auto-create deal:", stageErr);
        return;
      }
      stageId = firstStage.id;
    }

    // Contato que já tem negócio aberto (o banco bloqueia dois no mesmo estágio):
    // reaproveita em vez de criar outro, senão a conversa fica sem deal_id e a IA não responde.
    const { data: existingDeal, error: existingDealErr } = await supabase
      .from("deals")
      .select("id")
      .eq("organization_id", params.organizationId)
      .eq("contact_id", params.contactId)
      .eq("is_won", false)
      .eq("is_lost", false)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existingDealErr) {
      console.error("[Evolution] Error looking up existing deal:", existingDealErr);
    }

    let dealId: string;
    let autoCreated = false;

    if (existingDeal) {
      dealId = existingDeal.id;
      console.log(`[Evolution] Reusing open deal: ${dealId} for contact ${params.contactId}`);
    } else {
      const { data: newDeal, error: dealErr } = await supabase
        .from("deals")
        .insert({
          organization_id: params.organizationId,
          board_id: params.boardId,
          stage_id: stageId,
          status: stageId, // CRM usa stage_id e status; precisam ser iguais
          contact_id: params.contactId,
          title: `${params.contactName} - WhatsApp`,
          value: 0,
          // deals não tem colunas source/metadata: a origem fica em custom_fields
          custom_fields: {
            source: "whatsapp",
            auto_created: true,
            created_from: "messaging_webhook",
            conversation_id: params.conversationId,
            ...(params.adAttribution
              ? { source_detail: "meta_ads", ...params.adAttribution }
              : {}),
          },
        })
        .select("id")
        .single();

      if (dealErr) {
        console.error("[Evolution] Error auto-creating deal:", dealErr);
        return;
      }

      dealId = newDeal.id;
      autoCreated = true;
      console.log(`[Evolution] Auto-created deal: ${dealId} for contact ${params.contactId}`);

      await supabase.from("deal_activities").insert({
        deal_id: dealId,
        organization_id: params.organizationId,
        type: "note",
        description: `Lead criado automaticamente via WhatsApp. Este negócio foi criado automaticamente quando ${params.contactName} enviou uma mensagem pelo WhatsApp. Nenhuma ação manual foi necessária.`,
        metadata: {
          auto_created: true,
          source: "whatsapp",
          conversation_id: params.conversationId,
        },
      });
    }

    // Update conversation metadata with deal reference — abort on read error
    // to avoid wiping existing JSONB data with a bad merge.
    const { data: conv, error: convMetaErr } = await supabase
      .from("messaging_conversations")
      .select("metadata")
      .eq("id", params.conversationId)
      .maybeSingle();

    if (convMetaErr) {
      console.error("[Evolution] Failed to read conversation metadata:", convMetaErr);
      // Do not proceed with update to avoid losing existing metadata
      return;
    }

    const { error: metaUpdateErr } = await supabase
      .from("messaging_conversations")
      .update({
        metadata: {
          ...((conv?.metadata as Record<string, unknown>) || {}),
          deal_id: dealId,
          ...(autoCreated ? { auto_created_deal: true } : {}),
        },
      })
      .eq("id", params.conversationId);

    if (metaUpdateErr) {
      console.error("[Evolution] Failed to update conversation metadata:", metaUpdateErr);
    }
  } catch (error) {
    console.error("[Evolution] Unexpected error in autoCreateDeal:", error);
  }
}
