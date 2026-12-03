# PROGRESS — Distributed Wagering Processor

> Leia este arquivo primeiro ao iniciar uma sessão. Especificação: `docs/DESAFIO.md`. Decisões técnicas: `CLAUDE.md` e `docs/DECISIONS-LOG.md`.

## ⚠️ Ordem de execução alterada (2026-12-02)

O Docker ainda **não está disponível** no ambiente. Por pedido do usuário, a ordem passou a ser:

1. **Fase 0** — plano
2. **Fase 2** — domínio + testes unitários (apenas Bun, sem PostgreSQL/SQS)
3. **⏸ PARADA — não iniciar a Fase 1 até o usuário avisar** que o Docker está disponível
4. Fase 1 → Fase 3 → Fase 4 → … → Fase 11

A Fase 2 antecipa só o tooling mínimo (`package.json`, `tsconfig.json`, ESLint, `bun test`). NestJS, MikroORM, migrations e Docker Compose ficam na Fase 1. Detalhes em `docs/DECISIONS-LOG.md` (D-001).

## Status das fases

| Fase | Descrição | Status |
|---|---|---|
| 0 | Plano, ambiguidades, decisões | ✅ concluída |
| 2 | Domínio + testes unitários | ✅ concluída |
| 1 | Esqueleto + infra (Docker Compose, NestJS, MikroORM) | ⏸ **bloqueada — aguardando aviso do usuário** |
| 3 | Schema + persistência | ⬜ |
| 4 | Use cases + HTTP | ⬜ |
| 5 | SQS consumer + inbox + DLQ + shutdown | ⬜ |
| 6 | Outbox publisher + worker de PENDING_REFERENCE | ⬜ |
| 7 | Testes de concorrência | ⬜ |
| 8 | Observabilidade | ⬜ |
| 9 | Documentação | ⬜ |
| 10 | Revisão final | ⬜ |
| 11 | `docs/DEFESA.md` | ⬜ |

## Checklist detalhado

### Fase 0 — Plano
- [x] Ler `docs/DESAFIO.md` inteiro
- [x] Registrar ambiguidades e interpretações em `docs/DECISIONS-LOG.md` (D-001 a D-015; D-016 e D-017 adicionadas na Fase 2)
- [x] Criar `PROGRESS.md`

### Fase 2 — Domínio + testes unitários
- [x] Tooling mínimo: `package.json`, `tsconfig.json` estrito (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), ESLint (`strictTypeChecked`), scripts `lint`/`typecheck`/`test:unit`/`check`
- [x] `Money` (bigint em centavos, parsing estrito, teto `numeric(20,2)`, erros) — `src/domain/money/Money.ts`
- [x] `Wallet`, `WalletLedgerEntry`, `LedgerDirection` — `src/domain/wallet/`
- [x] `WagerTransaction`, kinds, status + tabela de transições, `FailureCode` + política (`retryable`, ação do provedor) — `src/domain/wagering/`
- [x] Hash canônico do payload — `src/domain/wagering/payloadHash.ts`
- [x] `settleWagerTransaction` (regras de BET/WIN/LOSS/REFUND/ROLLBACK) — `src/domain/wagering/settleWagerTransaction.ts`
- [x] `InboxMessage`, `OutboxMessage`, `IntegrationEvent` + 4 eventos — `src/domain/messaging/`
- [x] Teste-guarda: sem `parseFloat`/`Number(`/`toFixed(`/`Math.round(` em `src/`; domínio sem imports de framework; sem testes desabilitados — `test/unit/guards.test.ts`
- [x] `bun run check` verde: lint + typecheck + **147 testes unitários** (cobertura de linhas do domínio 99,3%; o que falta são guardas de programação inalcançáveis por construção)

Mapeamento para a seção 13 "Unidade" do desafio:

| Requisito | Teste |
|---|---|
| `Money`: escala, arredondamento (rejeição de >2 casas), entradas inválidas | `test/unit/money.test.ts` |
| Invariantes da `Wallet` (version, saldo ≥ 0, ledger por movimentação) | `test/unit/wallet.test.ts` |
| Regras de BET, WIN, LOSS, REFUND, ROLLBACK | `test/unit/settlement.test.ts` |
| Conflito de moeda | `money.test.ts`, `wallet.test.ts`, `settlement.test.ts` |
| Idempotency key com payload divergente | `test/unit/payload-hash.test.ts` |
| Transições terminais | `test/unit/wager-transaction.test.ts` |

### Fase 1 — Esqueleto + infra (bloqueada)
- [ ] NestJS + MikroORM (entidades explícitas, sem discovery por folder) rodando sob Bun
- [ ] Docker Compose: Postgres 16, LocalStack + script de filas, `api`, `worker` ×3
- [ ] Health checks
- [ ] Migrations `up` e `down` sob Bun

### Fases 3–11
Ver plano no `CLAUDE.md` §9.

## Problemas conhecidos / não verificado
- Nada que dependa de PostgreSQL ou SQS foi verificado ainda (Docker indisponível). O cenário obrigatório 100 + 2×80 está provado só no domínio (serializado); a prova com paralelismo real fica para a Fase 7.
- Compatibilidade MikroORM + Bun (migrations `up`/`down`) ainda não verificada — primeiro item da Fase 1.
- Um hook local roda `bun test` após cada edição de arquivo; ele falha enquanto não houver testes no filtro e não faz parte do projeto.

## Próximo passo
**Aguardar o aviso do usuário** de que o Docker está disponível para iniciar a Fase 1.

2026-12-02: o usuário vai reiniciar o PC para habilitar a virtualização (pré-requisito do Docker). Na retomada, confirmar com `docker version` e `docker compose version` antes de começar a Fase 1, e ainda esperar o aviso explícito do usuário.
