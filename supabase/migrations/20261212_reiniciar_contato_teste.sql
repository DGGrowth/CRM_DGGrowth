-- Reinicia um número de teste do WhatsApp: apaga as conversas e os negócios do contato
-- para que a próxima mensagem comece como um lead novo (etapa "Novo lead").
-- O contato em si é mantido (nome, telefone).
--
-- Quem pode usar:
-- - o webhook da Evolution (service role), quando um número listado em
--   messaging_channels.settings->'testPhones' manda "#reiniciar";
-- - SQL manual: select public.reset_test_contact('<channel_id>', array['+55DD9XXXXXXXX']);
--
-- Segurança: só funciona para números que estão em settings.testPhones do canal,
-- mesmo chamada à mão; não pode apagar a conversa de um lead real por engano.
-- Os números de teste ficam só no banco (o repositório é público).

create or replace function public.reset_test_contact(p_channel_id uuid, p_phones text[])
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_test_phones text[];
  v_contact_ids uuid[];
  v_conv_ids uuid[];
  v_deals int := 0;
  v_convs int := 0;
begin
  select organization_id,
         coalesce(array(select jsonb_array_elements_text(settings->'testPhones')), '{}')
    into v_org, v_test_phones
    from messaging_channels
   where id = p_channel_id;

  if v_org is null then
    raise exception 'Canal % não encontrado', p_channel_id;
  end if;

  -- Só números autorizados como teste
  if not (p_phones && v_test_phones) then
    raise exception 'Número não está em settings.testPhones do canal';
  end if;

  select coalesce(array_agg(id), '{}') into v_conv_ids
    from messaging_conversations
   where channel_id = p_channel_id
     and external_contact_id = any(p_phones);

  select coalesce(array_agg(distinct id), '{}') into v_contact_ids
    from (
      select id from contacts
       where organization_id = v_org and phone = any(p_phones)
      union
      select contact_id from messaging_conversations
       where id = any(v_conv_ids) and contact_id is not null
    ) c;

  -- voice_calls não tem ON DELETE: solta as referências antes
  update voice_calls set conversation_id = null where conversation_id = any(v_conv_ids);
  update voice_calls set deal_id = null
   where deal_id in (select id from deals where contact_id = any(v_contact_ids));

  -- Negócios do contato (atividades, notas e decisões da IA caem em cascata)
  delete from deals where organization_id = v_org and contact_id = any(v_contact_ids);
  get diagnostics v_deals = row_count;

  -- Conversas (mensagens e log da IA caem em cascata)
  delete from messaging_conversations where id = any(v_conv_ids);
  get diagnostics v_convs = row_count;

  return jsonb_build_object('conversations', v_convs, 'deals', v_deals);
end;
$$;

revoke all on function public.reset_test_contact(uuid, text[]) from public, anon, authenticated;
grant execute on function public.reset_test_contact(uuid, text[]) to service_role;
