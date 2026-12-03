/**
 * Requirements of docs/DESAFIO.md that the test catalog refers to. Labels are in Portuguese
 * because they are rendered in docs/TESTES.md and in the HTML test report.
 */

export const ELIMINATORY = {
  E1: '`number` para dinheiro',
  E2: 'saldo negativo causado por race',
  E3: 'débito ou crédito duplicado',
  E4: 'idempotência apenas em memória',
  E5: 'solução correta somente com uma instância',
  E6: 'publicação de evento antes do commit',
  E7: 'ausência de ledger auditável',
  E8: 'testes que substituem completamente PostgreSQL e SQS por mocks',
} as const;

export type EliminatoryId = keyof typeof ELIMINATORY;

export const REQUIREMENTS = {
  // §13 Unidade
  'U-MONEY': '§13 Unidade — operações e validações de Money (escala, arredondamento, entradas inválidas)',
  'U-WALLET': '§13 Unidade — invariantes da Wallet',
  'U-KINDS': '§13 Unidade — regras de BET, WIN, LOSS, REFUND, ROLLBACK',
  'U-CURRENCY': '§13 Unidade — conflito de moeda',
  'U-IDEM': '§13 Unidade — idempotency key com payload divergente',
  // §13 Integração
  'I-MIGR': '§13 Integração — migrations e constraints',
  'I-ATOM': '§13 Integração — atomicidade entre wallet, ledger, inbox e outbox',
  'I-INBOX': '§13 Integração — inbox e redelivery',
  'I-PUB': '§13 Integração — publishers concorrentes sobre a mesma outbox',
  'I-DLQ': '§13 Integração — retry e DLQ',
  'I-RESTART': '§13 Integração — recuperação após reinicialização',
  // §13 Concorrência
  C1: '§13 Concorrência 1 — a mesma aposta 50 vezes em paralelo → um único débito',
  C2: '§13 Concorrência 2 — operações disputando o saldo da mesma wallet (cenário da §8)',
  C3: '§13 Concorrência 3 — wallets distintas em paralelo',
  C4: '§13 Concorrência 4 — ≥ 3 processos/instâncias simultâneos',
  C5: '§13 Concorrência 5 — worker morto depois do commit e antes do ack',
  C6: '§13 Concorrência 6 — dois publishers sobre a mesma outbox',
  C7: '§13 Concorrência 7 — ROLLBACK ou REFUND entregue antes da referência',
  C8: '§13 Concorrência 8 — reinício do serviço com consistência final',
  // Outras seções
  'R-NO-FLOAT': '§5.1 Não usar number/float/double para dinheiro',
  'R-NO-GLOBAL-LOCK': '§5.6 Não usar lock global compartilhado',
  'R-SCHEMA': '§5.9 Unicidade, imutabilidade e não-negatividade aplicadas no schema',
  'R-MODEL': '§6.0 Regra de modelagem (factories, rehydrate, estado encapsulado)',
  'R-WALLET': '§6.2 Wallet (aggregate root)',
  'R-TX': '§6.3 WagerTransaction e transições de estado',
  'R-LEDGER': '§6.4 WalletLedgerEntry imutável',
  'R-INBOX-OUTBOX': '§6.5 Inbox e Outbox',
  'R-RULES': '§7 Regras de negócio (BET, WIN, LOSS, REFUND, ROLLBACK)',
  'R-PENDING': '§7.1 Referências fora de ordem (PENDING_REFERENCE)',
  'R-FAILCODE': '§7.2 Códigos de falha',
  'R-CONCURRENCY': '§8 Concorrência e ordenação (unidade = walletId)',
  'R-MANDATORY': '§8 Cenário obrigatório (100,00 e duas BETs de 80,00)',
  'R-API': '§9 API HTTP',
  'R-IDEM': '§9 Idempotência (Idempotency-Key, replay, conflito)',
  'R-RECON': '§9 Reconciliação',
  'R-HEALTH': '§9 Health checks',
  'R-SQS': '§10 Processamento por SQS (ack, retry, DLQ)',
  'R-SHUTDOWN': '§10 Shutdown gracioso',
  'R-OUTBOX': '§11 Transactional Outbox e eventos',
  'R-OBS': '§12 Observabilidade (logs, métricas)',
  'R-LEDGER-INVARIANT': '§13 Invariante final: wallet.balance == saldo reconstruído pelo ledger',
} as const;

export type RequirementId = keyof typeof REQUIREMENTS;

/** A coverage tag is either a requirement or an eliminatory failure. */
export type CoverageId = RequirementId | EliminatoryId;

export function coverageLabel(id: CoverageId): string {
  return id in ELIMINATORY ? `Falha eliminatória ${id}: ${ELIMINATORY[id as EliminatoryId]}` : REQUIREMENTS[id as RequirementId];
}
