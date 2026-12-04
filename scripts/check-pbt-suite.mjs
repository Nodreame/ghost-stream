#!/usr/bin/env node
/**
 * PBT suite guard (task 20.1, Requirements 30.1-30.3).
 *
 * Fails with a nonzero exit code unless every property test file P1-P6 exists,
 * carries its `Feature: ghost-stream, Property N` tag, resolves at least one
 * `numRuns` value, has no resolvable `numRuns` below 100, and contains no
 * skipped / todo / only-restricted tests.
 *
 * Usage:
 *   node scripts/check-pbt-suite.mjs [--dir <path>]
 *   GHOST_STREAM_PBT_DIR=<path> node scripts/check-pbt-suite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIN_NUM_RUNS = 100;

export const PBT_FILES = [
  { n: 1, file: 'p1-rational-boundaries.test.ts' },
  { n: 2, file: 'p2-privacy-invariance.test.ts' },
  { n: 3, file: 'p3-recipe-hash-zip.test.ts' },
  { n: 4, file: 'p4-isobmff-robustness.test.ts' },
  { n: 5, file: 'p5-patch-idempotence.test.ts' },
  { n: 6, file: 'p6-av-delta-invariance.test.ts' },
];

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIR = path.resolve(here, '..', 'packages', 'core', 'tests', 'pbt');

/** Remove // and block comments while respecting string and template literals. */
export function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '/' && d === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
    } else if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      out += c;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\') {
          out += src[i++];
        }
        if (i < n) out += src[i++];
      }
      if (i < n) out += src[i++];
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Collect `const NAME = 123;` and `const NAME = { a: 1, b: 2 };` declarations. */
function collectConstants(code) {
  const scalars = new Map();
  const objects = new Map();
  for (const m of code.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(\d[\d_]*)\s*(?:as\s+const)?\s*;/g)) {
    scalars.set(m[1], Number(m[2].replace(/_/g, '')));
  }
  for (const m of code.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\{([^{}]*)\}/g)) {
    const props = new Map();
    for (const p of m[2].matchAll(/([A-Za-z_$][\w$]*)\s*:\s*(\d[\d_]*)\s*(?:,|$)/g)) {
      props.set(p[1], Number(p[2].replace(/_/g, '')));
    }
    if (props.size > 0) objects.set(m[1], props);
  }
  return { scalars, objects };
}

function resolveExpr(expr, consts) {
  const e = expr.trim();
  if (/^\d[\d_]*$/.test(e)) return Number(e.replace(/_/g, ''));
  const ident = /^([A-Za-z_$][\w$]*)$/.exec(e);
  if (ident) return consts.scalars.get(ident[1]);
  const member = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/.exec(e);
  if (member) return consts.objects.get(member[1])?.get(member[2]);
  const index = /^([A-Za-z_$][\w$]*)\[\s*['"]([\w$]+)['"]\s*\]$/.exec(e);
  if (index) return consts.objects.get(index[1])?.get(index[2]);
  return undefined;
}

/**
 * Returns { values: number[], unresolved: string[] } for every numRuns usage.
 * Handles inline `numRuns: 100`, `numRuns: CONST`, `numRuns: OBJ.key`, and
 * helper wrappers such as `const fcParams = (numRuns: number = N) => ({ numRuns })`
 * invoked as `fcParams(EXPR)` / `fcParams()`.
 */
export function collectNumRuns(code) {
  const consts = collectConstants(code);
  const values = [];
  const unresolved = [];

  // Helper wrappers: const NAME = (numRuns[: type][ = default]...) =>
  const helpers = new Map(); // name -> default value (number | undefined)
  for (const m of code.matchAll(
    /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*\(\s*numRuns\s*(?::\s*number)?\s*(?:=\s*([^,)]+))?\s*[,)]/g,
  )) {
    helpers.set(m[1], m[2] === undefined ? undefined : resolveExpr(m[2], consts));
    if (m[2] !== undefined) {
      const v = resolveExpr(m[2], consts);
      if (v === undefined) unresolved.push(`${m[1]} default (${m[2].trim()})`);
      else values.push(v);
    }
  }

  // Property form: numRuns: EXPR (skip type annotations and param shorthand)
  for (const m of code.matchAll(/\bnumRuns\s*:\s*([^,}\n)]+)/g)) {
    const expr = m[1].trim();
    if (/^number\b/.test(expr)) continue; // type annotation
    const v = resolveExpr(expr, consts);
    if (v === undefined) unresolved.push(`numRuns: ${expr}`);
    else values.push(v);
  }

  // Helper call sites
  for (const [name, def] of helpers) {
    const re = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*\\(([^()]*)\\)`, 'g');
    for (const m of code.matchAll(re)) {
      // Skip the declaration itself (`const name = (numRuns...`): not matched as `name(`.
      const arg = m[1].trim();
      if (arg === '') {
        if (def !== undefined) values.push(def);
        else unresolved.push(`${name}() without default`);
      } else {
        const v = resolveExpr(arg, consts);
        if (v === undefined) unresolved.push(`${name}(${arg})`);
        else values.push(v);
      }
    }
  }
  return { values, unresolved };
}

const SKIP_PATTERNS = [
  /\.(skip|todo|only)\b/,
  /\.(skipIf|runIf)\s*\(/,
  /(?<![\w$.])(xit|xtest|xdescribe|fit|fdescribe)\s*\(/,
];

/** Check one file's source; returns { tagOk, minRuns, problems[] }. */
export function checkSource(n, source) {
  const problems = [];
  const tagRe = new RegExp(`Feature:\\s*ghost-stream,\\s*Property ${n}(?!\\d)`);
  const tagOk = tagRe.test(source);
  if (!tagOk) problems.push(`missing tag "Feature: ghost-stream, Property ${n}"`);

  const code = stripComments(source);
  const { values, unresolved } = collectNumRuns(code);
  const minRuns = values.length > 0 ? Math.min(...values) : undefined;
  if (values.length === 0) {
    problems.push(`no resolvable numRuns found (need >= ${MIN_NUM_RUNS})`);
  } else if (minRuns < MIN_NUM_RUNS) {
    problems.push(`numRuns ${minRuns} is below ${MIN_NUM_RUNS}`);
  }
  for (const u of unresolved) problems.push(`unresolvable numRuns usage: ${u}`);

  for (const re of SKIP_PATTERNS) {
    const m = re.exec(code);
    if (m) problems.push(`disallowed skip/todo/only usage: "${m[0].trim()}"`);
  }
  return { tagOk, minRuns, problems };
}

export function checkSuite(dir) {
  const rows = [];
  let ok = true;
  for (const { n, file } of PBT_FILES) {
    const full = path.join(dir, file);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      rows.push({ n, file, exists: false, tagOk: false, minRuns: undefined, problems: ['file is missing'] });
      ok = false;
      continue;
    }
    const res = checkSource(n, fs.readFileSync(full, 'utf8'));
    rows.push({ n, file, exists: true, ...res });
    if (res.problems.length > 0) ok = false;
  }
  return { ok, rows };
}

export function formatReport(dir, { ok, rows }) {
  const lines = [`PBT suite guard: ${dir}`, ''];
  const w = Math.max(...rows.map((r) => r.file.length), 4);
  lines.push(`${'file'.padEnd(w)}  prop  tag ok  min numRuns  status`);
  for (const r of rows) {
    lines.push(
      `${r.file.padEnd(w)}  P${r.n}    ${(r.tagOk ? 'yes' : 'NO').padEnd(6)}  ${String(r.minRuns ?? '-').padEnd(11)}  ${
        r.problems.length === 0 ? 'ok' : 'FAIL'
      }`,
    );
  }
  const failures = rows.filter((r) => r.problems.length > 0);
  if (failures.length > 0) {
    lines.push('');
    for (const r of failures) for (const p of r.problems) lines.push(`  ${r.file}: ${p}`);
  }
  lines.push('', ok ? 'PBT suite guard passed.' : 'PBT suite guard FAILED.');
  return lines.join('\n');
}

function parseDir(argv, env) {
  const i = argv.indexOf('--dir');
  if (i !== -1) {
    const v = argv[i + 1];
    if (!v) throw new Error('--dir requires a path argument');
    return path.resolve(v);
  }
  const eq = argv.find((a) => a.startsWith('--dir='));
  if (eq) return path.resolve(eq.slice('--dir='.length));
  if (env.GHOST_STREAM_PBT_DIR) return path.resolve(env.GHOST_STREAM_PBT_DIR);
  return DEFAULT_DIR;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let dir;
  try {
    dir = parseDir(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(String(err.message ?? err));
    process.exit(2);
  }
  const result = checkSuite(dir);
  const report = formatReport(dir, result);
  if (result.ok) console.log(report);
  else console.error(report);
  process.exit(result.ok ? 0 : 1);
}
