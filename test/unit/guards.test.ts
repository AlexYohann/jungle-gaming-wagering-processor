import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';

/**
 * Static guards for rules that a type checker cannot enforce:
 * - no floating point parsing/rounding anywhere in src (money must never touch `number`);
 * - the domain layer imports no framework/infrastructure package;
 * - no skipped, todo or focused tests.
 *
 * A line may opt out of the float guard only with `money-lint-allow: <reason>`.
 */

const ROOT = `${import.meta.dir}/../..`;

function filesUnder(dir: string): string[] {
  return [...new Bun.Glob('**/*.ts').scanSync({ cwd: `${ROOT}/${dir}` })].map(
    (file) => `${dir}/${file.replaceAll('\\', '/')}`,
  );
}

function offendingLines(files: string[], pattern: RegExp, allowMarker?: string): string[] {
  return files.flatMap((file) =>
    readFileSync(`${ROOT}/${file}`, 'utf8')
      .split('\n')
      .flatMap((line, index) =>
        pattern.test(line) && (allowMarker === undefined || !line.includes(allowMarker))
          ? [`${file}:${index + 1}: ${line.trim()}`]
          : [],
      ),
  );
}

const sourceFiles = filesUnder('src');
const domainFiles = filesUnder('src/domain');
const testFiles = [...filesUnder('test')].filter((file) => !file.endsWith('guards.test.ts'));

describe('static guards', () => {
  test('the scan actually finds files', () => {
    expect(sourceFiles.length).toBeGreaterThan(10);
    expect(domainFiles.length).toBeGreaterThan(10);
    expect(testFiles.length).toBeGreaterThan(3);
  });

  test('no float parsing or rounding in src', () => {
    const floatOps = /\bparseFloat\b|\bparseInt\b|\bNumber\s*\(|\bNumber\.parse|\.toFixed\s*\(|\bMath\.(round|floor|ceil|trunc)\s*\(/;
    expect(offendingLines(sourceFiles, floatOps, 'money-lint-allow:')).toEqual([]);
  });

  test('domain imports no framework or infrastructure package', () => {
    const forbidden = /from\s+['"](@nestjs\/|@mikro-orm\/|@aws-sdk\/|zod|pino|prom-client|reflect-metadata)/;
    expect(offendingLines(domainFiles, forbidden)).toEqual([]);
  });

  test('domain uses node built-ins only for hashing', () => {
    const nodeImports = offendingLines(domainFiles, /from\s+['"]node:/);
    expect(nodeImports.map((line) => line.split(':')[0])).toEqual(['src/domain/wagering/payloadHash.ts']);
  });

  test('no skipped, todo or focused tests', () => {
    const disabled = /\b(test|it|describe)\.(skip|todo|only|skipIf|todoIf)\b|\b(xit|xtest|xdescribe|fit|fdescribe)\s*\(/;
    expect(offendingLines(testFiles, disabled)).toEqual([]);
  });
});
