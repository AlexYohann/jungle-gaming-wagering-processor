import { mkdirSync } from 'node:fs';
import { CATALOG, type CatalogEntry, type Category, CATEGORY_DIR, CATEGORY_LABEL, coverageOf, nameMatcher } from './catalog';
import { renderTestesMd, TESTES_MD_PATH } from './docs';
import { type CoverageId, coverageLabel, ELIMINATORY, type EliminatoryId } from './requirements';

/**
 * `bun run test:report`: runs the whole suite (unit, integration, concurrency — the same commands
 * and timeouts as `bun run test`), reads Bun's JUnit output and writes one self-contained HTML
 * report to reports/test-report.html. Exits 1 when any test (or a suite hook) failed.
 */

const OUT_DIR = 'reports';
const OUT_FILE = `${OUT_DIR}/test-report.html`;
const CATEGORIES: Category[] = ['unit', 'integration', 'concurrency'];
const TIMEOUT_MS: Record<Category, number | undefined> = { unit: undefined, integration: 60_000, concurrency: 120_000 };

interface TestResult {
  category: Category;
  file: string;
  suite: string;
  name: string;
  seconds: number;
  passed: boolean;
  skipped: boolean;
  failure?: string | undefined;
  entry?: CatalogEntry | undefined;
}

interface CategoryRun {
  category: Category;
  exitCode: number;
  seconds: number;
  outputTail: string;
}

function decode(text: string): string {
  return text
    .replace(/&#10;/g, '\n')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number.parseInt(n, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function attr(tag: string, name: string): string {
  const match = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return decode(match?.[1] ?? '');
}

/** Minimal reader for the JUnit XML that `bun test --reporter=junit` writes. */
function parseJunit(xml: string, category: Category): TestResult[] {
  const results: TestResult[] = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m = re.exec(xml); m !== null; m = re.exec(xml)) {
    const tag = m[1] ?? '';
    const body = m[3] ?? '';
    const failure = /<failure\b[^>]*>([\s\S]*?)<\/failure>|<failure\b([^>]*)\/>/.exec(body);
    const seconds = Number.parseFloat(attr(tag, 'time') || '0');
    results.push({
      category,
      file: attr(tag, 'file'),
      suite: attr(tag, 'classname'),
      name: attr(tag, 'name'),
      seconds: Number.isFinite(seconds) ? seconds : 0,
      passed: failure === null && !/<skipped\b/.test(body),
      skipped: /<skipped\b/.test(body),
      failure: failure === null ? undefined : decode(failure[1] ?? attr(failure[2] ?? '', 'message')),
    });
  }
  return results;
}

async function runCategory(category: Category, junitPath: string): Promise<CategoryRun> {
  const args = ['bun', 'test'];
  const timeout = TIMEOUT_MS[category];
  if (timeout !== undefined) {
    args.push('--timeout', String(timeout));
  }
  args.push(CATEGORY_DIR[category], '--reporter=junit', `--reporter-outfile=${junitPath}`);
  console.log(`\n▶ ${CATEGORY_LABEL[category]}: ${args.join(' ')}`);
  const started = performance.now();
  const proc = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const exitCode = await proc.exited;
  const seconds = (performance.now() - started) / 1000;
  const output = `${stdout}${stderr}`;
  const summary = output.split('\n').filter((line) => /^\s*\d+ (pass|fail)|^Ran \d+ tests/.test(line));
  console.log(summary.join('\n') || output.split('\n').slice(-5).join('\n'));
  return { category, exitCode, seconds, outputTail: output.split('\n').slice(-60).join('\n') };
}

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Inline markdown used in the catalog: `code` only. */
function md(text: string): string {
  return esc(text).replace(/`([^`]+)`/g, '<code>$1</code>');
}

function duration(seconds: number): string {
  if (seconds < 1) {
    return `${(seconds * 1000).toFixed(seconds < 0.01 ? 2 : 0)} ms`;
  }
  return `${seconds.toFixed(2)} s`;
}

function gitInfo(): string {
  const run = (cmd: string[]) => Bun.spawnSync(cmd).stdout.toString().trim();
  const sha = run(['git', 'rev-parse', '--short', 'HEAD']);
  const branch = run(['git', 'rev-parse', '--abbrev-ref', 'HEAD']);
  const dirty = run(['git', 'status', '--porcelain']).length > 0 ? ' (com alterações não commitadas)' : '';
  return `${branch} @ ${sha}${dirty}`;
}

function render(results: TestResult[], runs: CategoryRun[], staleEntries: CatalogEntry[], docsOutdated: boolean): string {
  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed && !r.skipped).length;
  const skipped = results.filter((r) => r.skipped).length;
  const uncataloged = results.filter((r) => r.entry === undefined);
  const brokenRuns = runs.filter((run) => run.exitCode !== 0 && results.filter((r) => r.category === run.category && !r.passed).length === 0);
  const wall = runs.reduce((sum, run) => sum + run.seconds, 0);
  const allGreen = failed === 0 && skipped === 0 && brokenRuns.length === 0 && total > 0;

  const coverageOfResult = (r: TestResult): CoverageId[] => (r.entry === undefined ? [] : coverageOf(r.entry));

  const eliminatoryRows = (Object.keys(ELIMINATORY) as EliminatoryId[])
    .map((id) => {
      const covering = results.filter((r) => coverageOfResult(r).includes(id));
      const bad = covering.filter((r) => !r.passed);
      const ok = covering.length > 0 && bad.length === 0;
      const list = covering
        .map((r) => `<li class="${r.passed ? 'ok' : 'ko'}">${r.passed ? '✔' : '✘'} <span class="cat">${CATEGORY_LABEL[r.category]}</span> ${esc(r.name)} <span class="muted">— ${esc(r.file.replace('test/', ''))}</span></li>`)
        .join('');
      return `<tr class="${ok ? 'row-ok' : 'row-ko'}">
        <td><b>${id}</b></td>
        <td>${md(ELIMINATORY[id])}</td>
        <td class="num">${covering.length}</td>
        <td><span class="badge ${ok ? 'pass' : 'fail'}">${ok ? 'COBERTA — todos passaram' : covering.length === 0 ? 'SEM TESTE' : `${bad.length} FALHOU`}</span></td>
        <td><details><summary>ver testes</summary><ul class="cover">${list}</ul></details></td>
      </tr>`;
    })
    .join('');

  const categoryCards = CATEGORIES.map((category) => {
    const rs = results.filter((r) => r.category === category);
    const ok = rs.filter((r) => r.passed).length;
    const run = runs.find((x) => x.category === category);
    return `<div class="card ${ok === rs.length && run?.exitCode === 0 ? 'pass' : 'fail'}">
      <div class="big">${ok}/${rs.length}</div><div>${CATEGORY_LABEL[category]}</div>
      <div class="muted">${run === undefined ? '' : duration(run.seconds)}</div></div>`;
  }).join('');

  const sections = CATEGORIES.map((category) => {
    const rs = results.filter((r) => r.category === category);
    const files = [...new Set(rs.map((r) => r.file))];
    const rows = files
      .map((file) => {
        const fileRows = rs
          .filter((r) => r.file === file)
          .map((r) => {
            const covers = coverageOfResult(r)
              .map((id) => `<span class="chip ${id in ELIMINATORY ? 'elim' : ''}" title="${esc(coverageLabel(id))}">${id}</span>`)
              .join(' ');
            const entry = r.entry;
            const details = entry === undefined
              ? '<div class="warn">Teste sem entrada no catálogo (scripts/test-report/catalog.ts).</div>'
              : `<div class="what">${md(entry.what)}</div>
                 <div class="detail"><b>Cenário:</b> ${md(entry.scenario)}</div>
                 <div class="detail"><b>Esperado:</b> ${md(entry.expected)}</div>
                 <div class="detail req"><b>Cobre:</b> ${coverageOfResult(r).map((id) => esc(`${id} — ${coverageLabel(id)}`)).join('<br>')}</div>`;
            const failure = r.failure === undefined ? '' : `<pre class="failure">${esc(r.failure)}</pre>`;
            return `<tr class="test ${r.passed ? 'row-ok' : 'row-ko'}" data-status="${r.passed ? 'pass' : 'fail'}" data-text="${esc(`${r.name} ${r.suite} ${r.file} ${entry?.what ?? ''}`.toLowerCase())}">
              <td><span class="badge ${r.passed ? 'pass' : 'fail'}">${r.passed ? 'PASSOU' : r.skipped ? 'PULADO' : 'FALHOU'}</span></td>
              <td><div class="name">${esc(r.name)}</div><div class="muted">${esc(r.suite)}</div>${details}${failure}</td>
              <td class="num">${duration(r.seconds)}</td>
              <td>${covers}</td>
            </tr>`;
          })
          .join('');
        return `<tr class="file"><td colspan="4">${esc(file)}</td></tr>${fileRows}`;
      })
      .join('');
    return `<section class="category" data-category="${category}">
      <h2>${CATEGORY_LABEL[category]} <span class="muted">(${rs.filter((r) => r.passed).length}/${rs.length} passaram)</span></h2>
      <table class="tests"><thead><tr><th>Status</th><th>Teste e explicação</th><th>Duração</th><th>Cobre</th></tr></thead><tbody>${rows}</tbody></table>
    </section>`;
  }).join('');

  const warnings: string[] = [];
  for (const run of brokenRuns) {
    warnings.push(`<div class="banner fail"><b>${CATEGORY_LABEL[run.category]}: o processo de testes saiu com código ${run.exitCode} sem nenhum teste marcado como falho</b> — provavelmente um hook (beforeAll/afterAll, ex.: <code>assertLedgerInvariant</code>) ou a infraestrutura fora do ar. Final da saída:<pre>${esc(run.outputTail)}</pre></div>`);
  }
  if (uncataloged.length > 0) {
    warnings.push(`<div class="banner warn">${uncataloged.length} teste(s) sem entrada no catálogo: ${uncataloged.map((r) => esc(`${r.file} › ${r.name}`)).join('; ')}</div>`);
  }
  if (staleEntries.length > 0) {
    warnings.push(`<div class="banner warn">${staleEntries.length} entrada(s) do catálogo sem teste correspondente: ${staleEntries.map((e) => esc(`${e.file} › ${e.name}`)).join('; ')}</div>`);
  }
  if (docsOutdated) {
    warnings.push(`<div class="banner warn"><code>${TESTES_MD_PATH}</code> está desatualizado em relação ao catálogo — rode <code>bun run docs:tests</code>.</div>`);
  }

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Relatório de testes — Wagering Processor</title>
<style>
  :root { --ok:#15803d; --ok-bg:#dcfce7; --ko:#b91c1c; --ko-bg:#fee2e2; --warn-bg:#fef3c7; --line:#e5e7eb; --muted:#6b7280; }
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; color: #111827; background: #f9fafb; }
  header { padding: 24px 32px; background: ${allGreen ? 'var(--ok)' : 'var(--ko)'}; color: white; }
  header h1 { margin: 0 0 6px; font-size: 24px; }
  main { padding: 24px 32px; max-width: 1400px; }
  .muted { color: var(--muted); font-size: 12px; }
  header .muted { color: #e5e7eb; }
  .cards { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 24px; }
  .card { background: white; border: 1px solid var(--line); border-left: 6px solid var(--ok); border-radius: 8px; padding: 12px 18px; min-width: 150px; }
  .card.fail { border-left-color: var(--ko); }
  .card .big { font-size: 26px; font-weight: 700; }
  table { width: 100%; border-collapse: collapse; background: white; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: top; font-size: 14px; }
  th { background: #f3f4f6; font-size: 12px; text-transform: uppercase; letter-spacing: .03em; }
  td.num { white-space: nowrap; text-align: right; }
  tr.row-ok td:first-child { border-left: 5px solid var(--ok); }
  tr.row-ko td:first-child { border-left: 5px solid var(--ko); }
  tr.row-ko { background: var(--ko-bg); }
  tr.file td { background: #eef2ff; font-family: ui-monospace, monospace; font-weight: 600; font-size: 13px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 700; white-space: nowrap; }
  .badge.pass { background: var(--ok-bg); color: var(--ok); }
  .badge.fail { background: var(--ko-bg); color: var(--ko); border: 1px solid var(--ko); }
  .name { font-weight: 600; font-family: ui-monospace, monospace; font-size: 13px; }
  .what { margin-top: 6px; }
  .detail { margin-top: 3px; font-size: 13px; color: #374151; }
  .req { color: var(--muted); font-size: 12px; }
  .chip { display: inline-block; margin: 1px; padding: 1px 6px; border-radius: 4px; background: #e0e7ff; color: #3730a3; font-size: 11px; font-family: ui-monospace, monospace; }
  .chip.elim { background: #fde68a; color: #92400e; font-weight: 700; }
  .cat { font-size: 11px; color: #3730a3; background: #e0e7ff; padding: 0 4px; border-radius: 3px; }
  ul.cover { margin: 6px 0; padding-left: 18px; font-size: 13px; }
  ul.cover li.ok { color: var(--ok); } ul.cover li.ko { color: var(--ko); font-weight: 600; }
  pre { white-space: pre-wrap; font-size: 12px; background: #111827; color: #f9fafb; padding: 10px; border-radius: 6px; max-height: 320px; overflow: auto; }
  pre.failure { background: #450a0a; }
  .banner { padding: 12px 16px; border-radius: 8px; margin-bottom: 12px; }
  .banner.fail { background: var(--ko-bg); border: 1px solid var(--ko); }
  .banner.warn { background: var(--warn-bg); border: 1px solid #d97706; }
  .toolbar { position: sticky; top: 0; z-index: 2; background: #f9fafb; padding: 12px 0; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; border-bottom: 1px solid var(--line); margin-bottom: 16px; }
  .toolbar button { border: 1px solid #9ca3af; background: white; padding: 6px 14px; border-radius: 999px; cursor: pointer; font-size: 14px; }
  .toolbar button.active { background: #1f2937; color: white; border-color: #1f2937; }
  .toolbar input[type=search] { padding: 6px 10px; border: 1px solid #9ca3af; border-radius: 6px; min-width: 260px; }
  h2 { margin-top: 28px; }
  code { background: #f3f4f6; padding: 0 4px; border-radius: 3px; }
</style>
</head>
<body>
<header>
  <h1>${allGreen ? '✔ Todos os testes passaram' : '✘ Há testes falhando'}</h1>
  <div>${passed} de ${total} passaram · ${failed} falharam · ${skipped} pulados · tempo total ${duration(wall)}</div>
  <div class="muted">Gerado em ${esc(new Date().toLocaleString('pt-BR'))} · ${esc(gitInfo())} · Bun ${esc(Bun.version)} · PostgreSQL e SQS reais (Docker Compose)</div>
</header>
<main>
  ${warnings.join('\n')}
  <div class="cards">
    <div class="card ${allGreen ? 'pass' : 'fail'}"><div class="big">${total}</div><div>testes no total</div></div>
    <div class="card pass"><div class="big">${passed}</div><div>passaram</div></div>
    <div class="card ${failed > 0 ? 'fail' : 'pass'}"><div class="big">${failed}</div><div>falharam</div></div>
    ${categoryCards}
  </div>

  <h2>Falhas eliminatórias (DESAFIO §14)</h2>
  <p class="muted">Cada linha lista os testes que provam que a falha eliminatória <b>não</b> acontece. Verde = todos esses testes passaram nesta execução.</p>
  <table>
    <thead><tr><th>#</th><th>Falha eliminatória</th><th>Testes</th><th>Status</th><th>Quais</th></tr></thead>
    <tbody>${eliminatoryRows}</tbody>
  </table>

  <div class="toolbar">
    <b>Filtrar:</b>
    <button data-filter="all" class="active">Todos (${total})</button>
    ${CATEGORIES.map((c) => `<button data-filter="${c}">${CATEGORY_LABEL[c]} (${results.filter((r) => r.category === c).length})</button>`).join('')}
    <label><input type="checkbox" id="only-failed"> só falhas</label>
    <input type="search" id="search" placeholder="buscar por nome ou explicação…">
  </div>
  ${sections}
  <p class="muted">Explicações: <code>docs/TESTES.md</code> (gerado de <code>scripts/test-report/catalog.ts</code>). Relatório gerado por <code>bun run test:report</code>.</p>
</main>
<script>
  const buttons = document.querySelectorAll('.toolbar button');
  const onlyFailed = document.getElementById('only-failed');
  const search = document.getElementById('search');
  let category = 'all';
  function apply() {
    const q = search.value.trim().toLowerCase();
    document.querySelectorAll('section.category').forEach((section) => {
      const show = category === 'all' || section.dataset.category === category;
      section.style.display = show ? '' : 'none';
      section.querySelectorAll('tr.test').forEach((row) => {
        const visible = (!onlyFailed.checked || row.dataset.status === 'fail') && (q === '' || row.dataset.text.includes(q));
        row.style.display = visible ? '' : 'none';
      });
    });
  }
  buttons.forEach((button) => button.addEventListener('click', () => {
    buttons.forEach((b) => b.classList.remove('active'));
    button.classList.add('active');
    category = button.dataset.filter;
    apply();
  }));
  onlyFailed.addEventListener('change', apply);
  search.addEventListener('input', apply);
</script>
</body>
</html>
`;
}

mkdirSync(OUT_DIR, { recursive: true });
const runs: CategoryRun[] = [];
const results: TestResult[] = [];
for (const category of CATEGORIES) {
  const junitPath = `${OUT_DIR}/junit-${category}.xml`;
  await Bun.write(junitPath, '');
  const run = await runCategory(category, junitPath);
  runs.push(run);
  results.push(...parseJunit(await Bun.file(junitPath).text(), category));
}

const matched = new Set<CatalogEntry>();
for (const result of results) {
  result.entry = CATALOG.find((e) => e.file === result.file && e.suite === result.suite && nameMatcher(e.name).test(result.name));
  if (result.entry !== undefined) {
    matched.add(result.entry);
  }
}
const stale = CATALOG.filter((entry) => !matched.has(entry) && runs.some((run) => run.category === entry.category));
const docsFile = Bun.file(TESTES_MD_PATH);
const docsOutdated = !(await docsFile.exists()) || (await docsFile.text()) !== renderTestesMd();

await Bun.write(OUT_FILE, render(results, runs, stale, docsOutdated));

const failed = results.filter((r) => !r.passed).length;
const brokenRun = runs.some((run) => run.exitCode !== 0);
console.log(`\n${results.length} testes · ${results.length - failed} passaram · ${failed} falharam`);
if (stale.length > 0 || results.some((r) => r.entry === undefined)) {
  console.log('⚠ catálogo e testes divergem (ver o topo do relatório)');
}
if (docsOutdated) {
  console.log(`⚠ ${TESTES_MD_PATH} desatualizado: rode bun run docs:tests`);
}
console.log(`Relatório: ${Bun.pathToFileURL(OUT_FILE).pathname}`);
process.exit(failed > 0 || brokenRun ? 1 : 0);
