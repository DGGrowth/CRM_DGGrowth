-- Limpeza depois da prospecção de sites de 30/11/2026 (ViDecor e BolaBar).
-- APLICADO em 01/12/2026 (pelo Claude, com ok do Carlos). Registro do que foi feito.
--
-- O que o diagnóstico no banco mostrou (o plano inicial supunha duplicação por @lid, que não houve):
-- - Mensagens enviadas pela API da Evolution (prospecção) disparam SEND_MESSAGE, que não estava
--   assinado no webhook. O CRM não via o envio; a resposta do prospect chegava como lead novo.
-- - BolaBar (Paulo, +5515997748635): conversa e negócio criados na resposta dele; o SDR respondeu
--   até o Carlos escrever pelo celular (pausa por resposta humana).
-- - ViDecor (+5515997851943) já existia como "Vivian Almeida" (teste de 04/11), negócio em
--   "Diagnóstico agendado" (etapa sem IA). Decisão do Carlos: manter como está.

-- Único passo aplicado: tirar do funil o negócio do Paulo (soft delete, dá para desfazer)
update deals set deleted_at = now()
where id = 'd4357623-19bb-4735-89ba-bc53707e632c' and deleted_at is null;

-- Desfazer:
-- update deals set deleted_at = null where id = 'd4357623-19bb-4735-89ba-bc53707e632c';
