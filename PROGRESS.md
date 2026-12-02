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
| 2 | Domínio + testes unitários | ⏳ em andamento |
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
- [x] Registrar ambiguidades e interpretações em `docs/DECISIONS-LOG.md` (D-001 a D-015)
- [x] Criar `PROGRESS.md`

### Fase 2 — Domínio + testes unitários
- [ ] Tooling mínimo: `package.json`, `tsconfig.json` estrito, ESLint, scripts `lint`/`typecheck`/`test:unit`
- [ ] `Money` (bigint em centavos, parsing estrito, erros)
- [ ] `Wallet`, `WalletLedgerEntry`, `LedgerDirection`
- [ ] `WagerTransaction`, kinds, status, transições, `FailureCode`
- [ ] Hash canônico do payload
- [ ] `settleWagerTransaction` (regras de BET/WIN/LOSS/REFUND/ROLLBACK)
- [ ] `InboxMessage`, `OutboxMessage`, `IntegrationEvent` + 4 eventos
- [ ] Teste-guarda: sem `parseFloat`/`Number(`/`toFixed(` em `src/`; domínio sem imports de framework; sem `skip`/`todo`
- [ ] lint + typecheck + testes verdes; commit `feat(fase-2): ...`

### Fase 1 — Esqueleto + infra (bloqueada)
- [ ] NestJS + MikroORM (entidades explícitas, sem discovery por folder) rodando sob Bun
- [ ] Docker Compose: Postgres 16, LocalStack + script de filas, `api`, `worker` ×3
- [ ] Health checks
- [ ] Migrations `up` e `down` sob Bun

### Fases 3–11
Ver plano no `CLAUDE.md` §9.

## Problemas conhecidos / não verificado
- Nada que dependa de PostgreSQL ou SQS foi verificado ainda (Docker indisponível).
