-- Pausa a IA só nas conversas que vieram de anúncio (Click to WhatsApp).
-- Site, indicação e quem escreve direto continuam com a IA normal.
-- Sem mudança de código nem de edge function: é só um gatilho no banco.
--
-- Como o webhook marca lead de anúncio: grava metadata.ad_attribution na conversa nova
-- quando a 1ª mensagem traz o código "[A1]" (A + número) ou quando a Meta repassa
-- externalAdReply/ctwaClid. Sem nenhuma dessas pistas, a conversa NÃO é reconhecida como anúncio.

-- 0) CONFERIR ANTES: conversas recentes e se a origem de anúncio está sendo gravada
select created_at, external_contact_name, last_message_preview,
       metadata->'ad_attribution' as anuncio,
       metadata->>'ai_paused'     as ia_pausada
from messaging_conversations
order by created_at desc
limit 20;

-- 1) Gatilho: toda conversa nova com origem de anúncio já nasce com a IA pausada
create or replace function pausar_ia_lead_anuncio()
returns trigger
language plpgsql
as $$
begin
  if new.metadata ? 'ad_attribution' then
    new.metadata := coalesce(new.metadata, '{}'::jsonb) || jsonb_build_object(
      'ai_paused', true,
      'ai_paused_reason', 'lead_anuncio',
      'ai_paused_at', now()
    );
  end if;
  return new;
end;
$$;

drop trigger if exists trg_pausar_ia_lead_anuncio on messaging_conversations;
create trigger trg_pausar_ia_lead_anuncio
  before insert on messaging_conversations
  for each row execute function pausar_ia_lead_anuncio();

-- 2) Conversas de anúncio que já existem: pausar também
update messaging_conversations
set metadata = metadata || jsonb_build_object(
      'ai_paused', true,
      'ai_paused_reason', 'lead_anuncio',
      'ai_paused_at', now())
where metadata ? 'ad_attribution'
  and coalesce((metadata->>'ai_paused')::boolean, false) = false;

-- PARA VOLTAR A IA NOS ANÚNCIOS (desfazer):
-- drop trigger if exists trg_pausar_ia_lead_anuncio on messaging_conversations;
-- update messaging_conversations
--   set metadata = metadata - 'ai_paused' - 'ai_paused_reason' - 'ai_paused_at'
--   where metadata->>'ai_paused_reason' = 'lead_anuncio';
