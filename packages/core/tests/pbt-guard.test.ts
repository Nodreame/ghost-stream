/**
 * Self-test for scripts/check-pbt-suite.mjs (task 20.1, Requirements 30.1-30.3).
 * Runs the guard as a subprocess against temp fixture directories.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const GUARD = path.resolve(here, '../../../scripts/check-pbt-suite.mjs');
const REAL_DIR = path.resolve(here, 'pbt');

const FILES: Array<[number, string]> = [
  [1, 'p1-rational-boundaries.test.ts'],
  [2, 'p2-privacy-invariance.test.ts'],
  [3, 'p3-recipe-hash-zip.test.ts'],
  [4, 'p4-isobmff-robustness.test.ts'],
  [5, 'p5-patch-idempotence.test.ts'],
  [6, 'p6-av-delta-invariance.test.ts'],
];

const goodSource = (n: number): string => `
// Feature: ghost-stream, Property ${n}
const RUNS = 200;
describe('Feature: ghost-stream, Property ${n}', () => {
  it('holds', () => { fc.assert(fc.property(fc.nat(), () => true), { numRuns: RUNS }); });
});
`;

let root: string;
let counter = 0;

function makeDir(mutate?: (files: Map<string, string | null>) => void): string {
  const dir = path.join(root, `fx${counter++}`);
  fs.mkdirSync(dir, { recursive: true });
  const files = new Map<string, string | null>(FILES.map(([n, f]) => [f, goodSource(n)]));
  mutate?.(files);
  for (const [name, content] of files) {
    if (content !== null) fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

function run(dir: string, viaEnv = false) {
  const r = viaEnv
    ? spawnSync(process.execPath, [GUARD], { encoding: 'utf8', env: { ...process.env, GHOST_STREAM_PBT_DIR: dir } })
    : spawnSync(process.execPath, [GUARD, '--dir', dir], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pbt-guard-'));
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('check-pbt-suite guard', () => {
  it('passes on the real packages/core/tests/pbt directory', () => {
    const r = run(REAL_DIR);
    expect(r.out).toContain('PBT suite guard passed.');
    expect(r.code).toBe(0);
  });

  it('passes on a well-formed fixture and honours the env override', () => {
    const dir = makeDir();
    expect(run(dir).code).toBe(0);
    expect(run(dir, true).code).toBe(0);
  });

  it('fails when a P-file is missing', () => {
    const r = run(makeDir((f) => f.set('p4-isobmff-robustness.test.ts', null)));
    expect(r.code).toBe(1);
    expect(r.out).toContain('p4-isobmff-robustness.test.ts: file is missing');
  });

  it('fails when a file carries the wrong Property N tag', () => {
    const r = run(makeDir((f) => f.set('p3-recipe-hash-zip.test.ts', goodSource(2))));
    expect(r.code).toBe(1);
    expect(r.out).toContain('p3-recipe-hash-zip.test.ts: missing tag "Feature: ghost-stream, Property 3"');
  });

  it('does not accept Property 1 as a tag for Property 10-style prefixes', () => {
    const r = run(
      makeDir((f) =>
        f.set('p1-rational-boundaries.test.ts', goodSource(1).replaceAll('Property 1', 'Property 12')),
      ),
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain('missing tag "Feature: ghost-stream, Property 1"');
  });

  it('fails on an inline numRuns below 100', () => {
    const r = run(
      makeDir((f) =>
        f.set('p2-privacy-invariance.test.ts', goodSource(2).replace('numRuns: RUNS', 'numRuns: 99')),
      ),
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain('numRuns 99 is below 100');
  });

  it('fails when a shared constant resolves below 100', () => {
    const r = run(
      makeDir((f) =>
        f.set('p5-patch-idempotence.test.ts', goodSource(5).replace('RUNS = 200', 'RUNS = 50')),
      ),
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain('numRuns 50 is below 100');
  });

  it('fails when any one of several numRuns is below 100', () => {
    const src = goodSource(6).replace(
      '});\n',
      '  it("b", () => { fc.assert(fc.property(fc.nat(), () => true), { numRuns: 10 }); });\n});\n',
    );
    const r = run(makeDir((f) => f.set('p6-av-delta-invariance.test.ts', src)));
    expect(r.code).toBe(1);
    expect(r.out).toContain('numRuns 10 is below 100');
  });

  it('fails when no numRuns can be resolved', () => {
    const r = run(
      makeDir((f) =>
        f.set('p1-rational-boundaries.test.ts', goodSource(1).replace('{ numRuns: RUNS }', '{}')),
      ),
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain('no resolvable numRuns');
  });

  it('ignores numRuns that only appears in comments', () => {
    const src = `${goodSource(1)}\n// { numRuns: 5 }\n/* numRuns: 1 */\n`;
    expect(run(makeDir((f) => f.set('p1-rational-boundaries.test.ts', src))).code).toBe(0);
  });

  it('resolves helper wrappers and object constants', () => {
    const src = `// Feature: ghost-stream, Property 4
const NUM_RUNS = { a: 200, b: 100 };
const fcParams = (numRuns: number) => ({ numRuns });
fc.assert(p, fcParams(NUM_RUNS.a)); fc.assert(q, fcParams(NUM_RUNS.b));`;
    const dir = makeDir((f) => f.set('p4-isobmff-robustness.test.ts', src));
    expect(run(dir).code).toBe(0);
    const low = src.replace('b: 100', 'b: 30');
    const r = run(makeDir((f) => f.set('p4-isobmff-robustness.test.ts', low)));
    expect(r.code).toBe(1);
    expect(r.out).toContain('numRuns 30 is below 100');
  });

  it.each(['it.skip', 'describe.skip', 'test.skip', 'it.todo', 'it.only', 'describe.only', 'test.only'])(
    'fails on %s usage',
    (usage) => {
      const src = `${goodSource(2)}\n${usage}('x', () => {});\n`;
      const r = run(makeDir((f) => f.set('p2-privacy-invariance.test.ts', src)));
      expect(r.code).toBe(1);
      expect(r.out).toContain('disallowed skip/todo/only usage');
    },
  );

  it('fails with a readable message for a missing directory', () => {
    const r = run(path.join(root, 'does-not-exist'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('PBT suite guard FAILED.');
  });
});
