import { CATALOG, type CatalogEntry, type Category, CATEGORY_LABEL, coverageOf } from './catalog';
import { type CoverageId, coverageLabel, ELIMINATORY, type EliminatoryId, REQUIREMENTS, type RequirementId } from './requirements';

/**
 * Renders docs/TESTES.md from the catalog. `bun run docs:tests` writes the file;
 * `bun run test:report` warns when the committed file is out of date.
 */

export const TESTES_MD_PATH = 'docs/TESTES.md';

const CATEGORIES: Category[] = ['unit', 'integration', 'concurrency'];

function anchor(entry: CatalogEntry): string {
  return `\`${entry.file.replace('test/', '')}\` › ${entry.suite} › **${entry.name}**`;
}

function coversList(entry: CatalogEntry): string {
  return coverageOf(entry)
    .map((id) => (id in ELIMINATORY ? `**${id}** (eliminatória)` : `\`${id}\``))
    .join(', ');
}

function testsCovering(id: CoverageId): CatalogEntry[] {
  return CATALOG.filter((entry) => coverageOf(entry).includes(id));
}

export function renderTestesMd(): string {
  const out: string[] = [];
  out.push('# Catálogo de testes');
  out.push('');
  out.push('> Gerado por `bun run docs:tests` a partir de `scripts/test-report/catalog.ts` — edite o catálogo, não este arquivo.');
  out.push('> O relatório HTML com o resultado de cada teste sai de `bun run test:report` (`reports/test-report.html`).');
  out.push('');
  out.push('Todos os testes automatizados do projeto, agrupados por categoria. Para cada um: o que verifica em linguagem simples, o cenário montado, o resultado esperado e qual requisito (ou falha eliminatória) do `docs/DESAFIO.md` ele cobre.');
  out.push('');
  out.push('- **Unitário** (`test/unit`): domínio puro, sem banco nem fila. Rápido (< 1 s).');
  out.push('- **Integração** (`test/integration`): PostgreSQL e emulador SQS **reais** do Docker Compose (banco `wagering_test`). Nenhum mock de banco ou fila.');
  out.push('- **Concorrência** (`test/concurrency`): paralelismo real com `Promise.all` sobre HTTP/SQS e **vários processos** (3 APIs, 3 workers) iniciados com `Bun.spawn`.');
  out.push('');
  out.push('Ao fim de cada arquivo de integração e concorrência, `assertLedgerInvariant()` confere, para **toda** wallet do banco, que `balance == Σ CREDIT − Σ DEBIT` e que a versão é coerente (`test/helpers/database.ts`).');
  out.push('');
  out.push('Entradas cujo nome tem `%s`/`%p` são testes parametrizados (`test.each`): uma entrada descreve todos os casos gerados.');
  out.push('');
  out.push('## Como rodar');
  out.push('');
  out.push('```bash');
  out.push('docker compose up -d --wait   # PostgreSQL, emulador SQS, API e workers');
  out.push('bun run test:unit             # só unitários');
  out.push('bun run test:integration      # integração (infra real)');
  out.push('bun run test:concurrency      # concorrência (processos reais)');
  out.push('bun run test                  # tudo');
  out.push('bun run test:report           # tudo + relatório HTML em reports/test-report.html');
  out.push('```');
  out.push('');

  out.push('## Falhas eliminatórias (seção 14) × testes');
  out.push('');
  out.push('| # | Falha eliminatória | Entradas que cobrem |');
  out.push('|---|---|---|');
  for (const id of Object.keys(ELIMINATORY) as EliminatoryId[]) {
    const covering = testsCovering(id);
    const note = id === 'E8' ? `${covering.length} (todas as de integração e concorrência rodam contra PostgreSQL e SQS reais) + guarda contra testes pulados` : String(covering.length);
    out.push(`| ${id} | ${ELIMINATORY[id]} | ${note} |`);
  }
  out.push('');
  for (const id of (Object.keys(ELIMINATORY) as EliminatoryId[]).filter((e) => e !== 'E8')) {
    out.push(`<details><summary><b>${id}</b> — ${ELIMINATORY[id]}</summary>`);
    out.push('');
    for (const entry of testsCovering(id)) {
      out.push(`- [${CATEGORY_LABEL[entry.category]}] ${anchor(entry)}`);
    }
    out.push('');
    out.push('</details>');
    out.push('');
  }

  out.push('## Requisitos × testes');
  out.push('');
  out.push('| Requisito | Descrição | Entradas |');
  out.push('|---|---|---|');
  for (const id of Object.keys(REQUIREMENTS) as RequirementId[]) {
    out.push(`| \`${id}\` | ${REQUIREMENTS[id]} | ${testsCovering(id).length} |`);
  }
  out.push('');

  for (const category of CATEGORIES) {
    const entries = CATALOG.filter((e) => e.category === category);
    out.push(`## ${CATEGORY_LABEL[category]} (${entries.length} entradas)`);
    out.push('');
    for (const file of [...new Set(entries.map((e) => e.file))]) {
      out.push(`### \`${file}\``);
      out.push('');
      for (const suite of [...new Set(entries.filter((e) => e.file === file).map((e) => e.suite))]) {
        out.push(`#### ${suite}`);
        out.push('');
        for (const entry of entries.filter((e) => e.file === file && e.suite === suite)) {
          out.push(`- **\`${entry.name}\`**`);
          out.push(`  - **O que verifica:** ${entry.what}`);
          out.push(`  - **Cenário:** ${entry.scenario}`);
          out.push(`  - **Resultado esperado:** ${entry.expected}`);
          out.push(`  - **Cobre:** ${coversList(entry)}`);
        }
        out.push('');
      }
    }
  }

  out.push('## Legenda dos requisitos');
  out.push('');
  for (const id of [...(Object.keys(ELIMINATORY) as CoverageId[]), ...(Object.keys(REQUIREMENTS) as CoverageId[])]) {
    out.push(`- \`${id}\` — ${coverageLabel(id)}`);
  }
  out.push('');
  return out.join('\n');
}

if (import.meta.main) {
  await Bun.write(TESTES_MD_PATH, renderTestesMd());
  console.log(`wrote ${TESTES_MD_PATH}`);
}
