import { describe, expect, it } from 'vitest';
import { formatStageAdvanceMessage } from './telegram';

const base = {
  contactName: 'Ana <Teste>',
  contactPhone: '+5511999999999',
  fromStageName: 'Novo lead',
  toStageName: 'Qualificado',
  reasoning: 'Processo de notas fiscais manual, 2 pessoas, aceitou falar com o especialista.',
  evidence: [
    { criterion: 'Processo identificado', evidence: 'lançamos 300 notas por mês na mão' },
    { criterion: 'Aceitou continuidade', evidence: '' },
  ],
  appUrl: 'https://crm.example.com',
  dealId: 'deal-1',
};

describe('formatStageAdvanceMessage', () => {
  it('monta o aviso de lead qualificado com resumo, evidências e link', () => {
    const msg = formatStageAdvanceMessage({ ...base, pendingConfirmation: false });
    expect(msg).toContain('Lead qualificado pela IA');
    expect(msg).toContain('Novo lead → Qualificado');
    expect(msg).toContain('Processo identificado');
    expect(msg).toContain('300 notas');
    expect(msg).toContain('https://crm.example.com/deals/deal-1');
    // evidência vazia não vira linha
    expect(msg).not.toContain('Aceitou continuidade');
  });

  it('escapa HTML do nome do contato', () => {
    const msg = formatStageAdvanceMessage({ ...base, pendingConfirmation: false });
    expect(msg).toContain('Ana &lt;Teste&gt;');
  });

  it('usa outro título quando o avanço depende de confirmação', () => {
    const msg = formatStageAdvanceMessage({ ...base, pendingConfirmation: true });
    expect(msg).toContain('confirme no CRM');
    expect(msg).not.toContain('Lead qualificado pela IA');
  });
});
