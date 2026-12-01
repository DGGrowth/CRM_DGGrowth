-- Limpeza depois da prospecção de sites de 30/11/2026 (ViDecor e BolaBar).
-- Rodar no editor SQL do Supabase, um bloco por vez, conferindo o passo 0 antes.
-- Nada é apagado de verdade: negócios e contatos recebem deleted_at (dá para desfazer).

-- 0) CONFERIR: o que os passos abaixo vão tocar
-- 0a) Conversas dos dois prospects (pelo número, com e sem o nono dígito)
select c.id, c.external_contact_id, c.external_contact_name, c.created_at, c.metadata->>'ai_paused' as ia_pausada
from messaging_conversations c
where c.external_contact_id in ('+5515997748635', '+551597748635', '+5515997851943', '+551597851943');

-- 0b) Conversas criadas pelo bug do @lid desde 30/11 (identificador que não é telefone brasileiro)
select c.id, c.external_contact_id, c.external_contact_name, c.created_at, c.last_message_preview
from messaging_conversations c
where c.created_at >= '2026-11-30'
  and c.external_contact_id !~ '^\+55';

-- 0c) Negócios abertos desses contatos
select d.id, d.title, d.created_at, ct.name, ct.phone
from deals d
join contacts ct on ct.id = d.contact_id
where d.deleted_at is null
  and (ct.phone in ('+5515997748635', '+551597748635', '+5515997851943', '+551597851943')
       or ct.id in (select contact_id from messaging_conversations
                    where created_at >= '2026-11-30' and external_contact_id !~ '^\+55'));

-- 1) BolaBar: juntar a conversa duplicada (@lid) com a original e fechá-la.
--    Confira no 0b que só aparece a conversa do Paulo; se aparecer outra, troque o filtro pelo id dela.
with original as (
  select id from messaging_conversations
  where external_contact_id in ('+5515997748635', '+551597748635')
  order by created_at limit 1
), duplicada as (
  select id from messaging_conversations
  where created_at >= '2026-11-30' and external_contact_id !~ '^\+55'
    and external_contact_name ilike '%paulo%'
)
update messaging_messages m
set conversation_id = (select id from original)
where m.conversation_id in (select id from duplicada)
  and exists (select 1 from original);

update messaging_conversations
set status = 'closed',
    metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
      'ai_paused', true, 'ai_paused_reason', 'duplicada_lid', 'ai_paused_at', now())
where created_at >= '2026-11-30' and external_contact_id !~ '^\+55'
  and external_contact_name ilike '%paulo%';

-- 2) Pausar a IA nas conversas originais dos dois prospects (garantia)
update messaging_conversations
set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
      'ai_paused', true, 'ai_paused_reason', 'iniciada_pela_dg', 'ai_paused_at', now(), 'started_by', 'dg')
where external_contact_id in ('+5515997748635', '+551597748635', '+5515997851943', '+551597851943');

-- 3) Tirar do funil os negócios dos prospects (soft delete) e o contato duplicado do Paulo
update deals d
set deleted_at = now()
from contacts ct
where ct.id = d.contact_id
  and d.deleted_at is null
  and (ct.phone in ('+5515997748635', '+551597748635', '+5515997851943', '+551597851943')
       or ct.id in (select contact_id from messaging_conversations
                    where created_at >= '2026-11-30' and external_contact_id !~ '^\+55'
                      and external_contact_name ilike '%paulo%'));

update contacts
set deleted_at = now()
where deleted_at is null
  and id in (select contact_id from messaging_conversations
             where created_at >= '2026-11-30' and external_contact_id !~ '^\+55'
               and external_contact_name ilike '%paulo%')
  and phone !~ '^\+55';
