/**
 * Aviso para a equipe pelo WhatsApp: o próprio canal da conversa (o número da empresa)
 * manda uma mensagem para os números da equipe cadastrados em
 * messaging_channels.settings.notifyPhones (ex.: ["+5511999999999"]).
 *
 * Vale para qualquer cliente que use o CRM: cada canal tem a sua lista. Os números
 * ficam só no banco (o repositório é público).
 *
 * Funciona bem em canais não oficiais (Evolution, Z-API). No canal oficial da Meta,
 * mensagem livre só é entregue se o número da equipe falou com a empresa nas últimas 24h.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { getChannelRouter } from '@/lib/messaging/channel-router.service';

/** Lê settings.notifyPhones do canal, só com strings não vazias. */
export function getNotifyPhones(settings: unknown): string[] {
  const raw = (settings as Record<string, unknown> | null | undefined)?.notifyPhones;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p): p is string => typeof p === 'string')
    .map((p) => p.trim())
    .filter((p) => p.replace(/\D/g, '').length >= 10);
}

interface LeadInfo {
  contactName: string;
  contactPhone?: string | null;
  appUrl?: string;
  dealId?: string;
}

function crmLink({ appUrl, dealId }: LeadInfo): string[] {
  return appUrl && dealId ? ['', `Abrir no CRM: ${appUrl}/deals/${dealId}`] : [];
}

function contactLine({ contactName, contactPhone }: LeadInfo): string {
  return `Contato: ${contactName}${contactPhone ? ` (${contactPhone})` : ''}`;
}

/** Texto do aviso de lead qualificado (ou aguardando confirmação). */
export function formatStageAdvanceAlert(
  params: LeadInfo & {
    toStageName: string;
    pendingConfirmation: boolean;
    reasoning: string;
    evidence: Array<{ criterion: string; evidence: string }>;
  },
): string {
  const title = params.pendingConfirmation
    ? '*Lead possivelmente qualificado: confirme no CRM*'
    : '*Lead qualificado pela IA: entre em contato*';
  const lines = [
    title,
    '',
    contactLine(params),
    `Etapa: ${params.toStageName}`,
    '',
    `Resumo: ${params.reasoning.slice(0, 600)}`,
  ];
  const items = params.evidence.filter((e) => e.evidence?.trim()).slice(0, 6);
  if (items.length > 0) {
    lines.push('');
    for (const item of items) {
      lines.push(`- ${item.criterion.slice(0, 80)}: ${item.evidence.slice(0, 200)}`);
    }
  }
  return [...lines, ...crmLink(params)].join('\n');
}

/** Texto do aviso de handoff (lead pediu uma pessoa, limite de mensagens etc.). */
export function formatHandoffAlert(
  params: LeadInfo & { stageName: string; reason: string; lastMessage?: string },
): string {
  const lines = ['*Lead precisa de atendimento humano*', '', contactLine(params), `Etapa: ${params.stageName}`, `Motivo: ${params.reason}`];
  if (params.lastMessage) {
    const msg = params.lastMessage.slice(0, 300) + (params.lastMessage.length > 300 ? '...' : '');
    lines.push('', `Última mensagem: "${msg}"`);
  }
  return [...lines, ...crmLink(params)].join('\n');
}

/**
 * Envia o aviso pelo canal da conversa para cada número de settings.notifyPhones.
 * Nunca lança erro: falha no aviso não pode atrapalhar o atendimento do lead.
 */
export async function sendWhatsAppTeamAlert(params: {
  supabase: SupabaseClient;
  conversationId: string;
  text: string;
}): Promise<void> {
  const { supabase, conversationId, text } = params;
  try {
    const { data: conversation } = await supabase
      .from('messaging_conversations')
      .select('channel_id')
      .eq('id', conversationId)
      .maybeSingle();
    if (!conversation?.channel_id) return;

    const { data: channel } = await supabase
      .from('messaging_channels')
      .select('settings')
      .eq('id', conversation.channel_id)
      .maybeSingle();
    const phones = getNotifyPhones(channel?.settings);
    if (phones.length === 0) return;

    const router = getChannelRouter();
    for (const phone of phones) {
      const result = await router.sendMessage(conversation.channel_id, {
        conversationId,
        to: phone,
        content: { type: 'text', text },
      });
      if (!result.success) {
        console.error('[TeamAlert] WhatsApp alert failed:', result.error);
      }
    }
  } catch (err) {
    console.error('[TeamAlert] WhatsApp alert error:', err);
  }
}
