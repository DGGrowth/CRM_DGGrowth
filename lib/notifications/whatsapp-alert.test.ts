import { describe, expect, it } from 'vitest';
import { formatHandoffAlert, formatStageAdvanceAlert, getNotifyPhones } from './whatsapp-alert';

describe('getNotifyPhones', () => {
  it('aceita só números válidos', () => {
    expect(getNotifyPhones({ notifyPhones: ['+5511999990000', ' ', 123, '+55 11'] })).toEqual(['+5511999990000']);
  });

  it('sem configuração devolve lista vazia', () => {
    expect(getNotifyPhones(null)).toEqual([]);
    expect(getNotifyPhones({ notifyPhones: 'x' })).toEqual([]);
  });
});

describe('formatStageAdvanceAlert', () => {
  it('monta o aviso com resumo, evidências e link', () => {
    const text = formatStageAdvanceAlert({
      contactName: 'Ana',
      contactPhone: '+5511999990000',
      toStageName: 'Qualificado',
      pendingConfirmation: false,
      reasoning: 'Quer automatizar notas fiscais.',
      evidence: [
        { criterion: 'Processo', evidence: 'cadastro de notas' },
        { criterion: 'Vazio', evidence: ' ' },
      ],
      appUrl: 'https://crm.exemplo.com',
      dealId: 'd1',
    });
    expect(text).toContain('*Lead qualificado pela IA: entre em contato*');
    expect(text).toContain('Contato: Ana (+5511999990000)');
    expect(text).toContain('- Processo: cadastro de notas');
    expect(text).not.toContain('Vazio');
    expect(text).toContain('Abrir no CRM: https://crm.exemplo.com/deals/d1');
  });

  it('aviso pendente pede confirmação', () => {
    const text = formatStageAdvanceAlert({
      contactName: 'Ana',
      toStageName: 'Qualificado',
      pendingConfirmation: true,
      reasoning: 'r',
      evidence: [],
    });
    expect(text).toContain('confirme no CRM');
    expect(text).not.toContain('Abrir no CRM');
  });
});

describe('formatHandoffAlert', () => {
  it('inclui motivo e última mensagem', () => {
    const text = formatHandoffAlert({
      contactName: 'Ana',
      stageName: 'Novo lead',
      reason: 'Lead pediu atendimento humano',
      lastMessage: 'quero falar com atendente',
    });
    expect(text).toContain('Motivo: Lead pediu atendimento humano');
    expect(text).toContain('Última mensagem: "quero falar com atendente"');
  });
});
