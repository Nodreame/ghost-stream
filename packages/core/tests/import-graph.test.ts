/**
 * Import-graph invariant gate (task 7.3; Requirements 6.5, 16.10, 6.1).
 *
 * Statically scans every file under `src/` (only files that exist, so `pack.ts` is covered once it
 * is written) and fails when:
 *  - `graft.ts` reaches, directly or transitively through value imports, a telemetry, comparator,
 *    recipe-extractor, disclosure or customer-parsing module (Requirement 6.5).
 *  - Any Core file imports `@ghost-stream/web`, `node:*` (or a bare Node builtin), or uses a DOM global.
 *  - `pack.ts` imports anything from `@ghost-stream/web` (Requirement 16.10).
 *
 * `import type` / `export type ... from` are erased at compile time, so the graft reachability walk
 * skips them. The Core-wide rules still check them (a type from `@ghost-stream/web` or `node:*` is
 * still a layering violation).
 *
 * `node:fs` / `node:path` are used here, in the test only. The checker works on an in-memory
 * `Map<relativePath, source>`, so the negative self-tests run it on small fixtures.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, posix, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

type SourceMap = ReadonlyMap<string, string>;

interface ImportRef {
  spec: string;
  /** `import type ...` / `export type ... from`: erased by the compiler. */
  typeOnly: boolean;
}

interface Violation {
  rule: 'graft-forbidden-module' | 'core-forbidden-import' | 'core-dom-global' | 'pack-imports-web';
  file: string;
  message: string;
}

const GRAFT_ENTRY = 'graft.ts';
const PACK_ENTRY = 'pack.ts';
const WEB_PACKAGE = '@ghost-stream/web';

/** Module paths `graft.ts` must never reach through value imports (Requirement 6.5). */
const GRAFT_FORBIDDEN: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: 'telemetry module', re: /(^|\/)telemetry([/.-]|$)/ },
  { label: 'comparator module', re: /(^|\/)comparator([/.-]|$)/ },
  { label: 'recipe-extractor module', re: /(^|\/)recipe\/extract[^/]*$/ },
  { label: 'disclosure module', re: /(^|\/)recipe\/disclosure[^/]*$/ },
  { label: 'extractor module', re: /(^|\/)extract[^/]*$/ },
  { label: 'customer-parsing module', re: /(^|\/)customer[^/]*(\/|$)/ },
];

const NODE_BUILTINS = [
  'assert', 'buffer', 'child_process', 'cluster', 'crypto', 'dns', 'events', 'fs', 'http', 'http2',
  'https', 'net', 'os', 'path', 'perf_hooks', 'process', 'readline', 'stream', 'timers', 'tls',
  'tty', 'url', 'util', 'vm', 'worker_threads', 'zlib',
];

/** DOM globals Core must not touch. Names used as an object key or parameter (`document: x`) are skipped. */
const DOM_GLOBAL_RE = new RegExp(
  '(?<![\\w$.])(?:' +
    [
      'window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'indexedDB',
      'HTMLElement', 'HTMLVideoElement', 'HTMLMediaElement', 'HTMLAudioElement', 'HTMLCanvasElement',
      'MediaSource', 'SourceBuffer', 'XMLHttpRequest', 'WebSocket', 'Worker', 'FileReader', 'Blob',
    ].join('|') +
    ')(?![\\w$])(?!\\s*\\??:(?!:))',
  'g',
);
const FETCH_CALL_RE = /(?<![\w$.])fetch\s*\(/g;
const DOM_LIB_REFERENCE_RE = /\/\/\/\s*<reference\s+lib\s*=\s*["']dom/;

/** Remove block and line comments, keeping newlines so line numbers survive. */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1');
}

/** Blank the contents of string and template literals. */
function blankStrings(src: string): string {
  return src.replace(
    /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\[\s\S])*`/g,
    (m) => m[0] + m.slice(1, -1).replace(/[^\n]/g, ' ') + m[m.length - 1],
  );
}

const FROM_RE =
  /\b(?:import|export)\s+(type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)\s*from\s*(['"])([^'"\n]+)\2/g;
const SIDE_EFFECT_RE = /\bimport\s*(['"])([^'"\n]+)\1/g;
const DYNAMIC_RE = /\b(?:import|require)\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;

function extractImports(source: string): ImportRef[] {
  const code = stripComments(source);
  const refs: ImportRef[] = [];
  for (const m of code.matchAll(FROM_RE)) refs.push({ spec: m[3]!, typeOnly: m[1] !== undefined });
  for (const m of code.matchAll(SIDE_EFFECT_RE)) refs.push({ spec: m[2]!, typeOnly: false });
  for (const m of code.matchAll(DYNAMIC_RE)) refs.push({ spec: m[2]!, typeOnly: false });
  return refs;
}

const isRelative = (spec: string): boolean =>
  spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..';

interface Resolved {
  /** Normalized target relative to `src/`, extension stripped. Starts with `..` when it leaves `src/`. */
  target: string;
  /** Existing file in the source map, or `null`. */
  file: string | null;
}

/** `./x.js` -> `x.ts`, `./dir` or `./dir/index.js` -> `dir/index.ts`. */
function resolveRelative(from: string, spec: string, files: SourceMap): Resolved {
  const joined = posix.normalize(posix.join(posix.dirname(from), spec));
  const base = joined.replace(/\.(?:js|ts|mjs)$/, '');
  const file = [`${base}.ts`, `${base}/index.ts`, joined].find((c) => files.has(c)) ?? null;
  return { target: base, file };
}

function forbiddenLabel(path: string): string | null {
  for (const rule of GRAFT_FORBIDDEN) if (rule.re.test(path)) return rule.label;
  return null;
}

function isNodeSpecifier(spec: string): boolean {
  return spec.startsWith('node:') || NODE_BUILTINS.some((b) => spec === b || spec.startsWith(`${b}/`));
}

const isWebSpecifier = (spec: string): boolean =>
  spec === WEB_PACKAGE || spec.startsWith(`${WEB_PACKAGE}/`);

/** Requirement 6.5: walk graft.ts's value-import closure and name the chain to any forbidden module. */
function checkGraftGraph(files: SourceMap, entry = GRAFT_ENTRY): Violation[] {
  if (!files.has(entry)) return [];
  const violations: Violation[] = [];
  const parent = new Map<string, string | null>([[entry, null]]);
  const queue: string[] = [entry];
  const chainTo = (file: string, tail: string): string => {
    const chain: string[] = [];
    for (let cur: string | null | undefined = file; cur != null; cur = parent.get(cur)) chain.unshift(cur);
    chain.push(tail);
    return chain.join(' -> ');
  };

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const ref of extractImports(files.get(current)!)) {
      if (ref.typeOnly) continue; // erased at compile time
      if (!isRelative(ref.spec)) continue; // bare specifiers are covered by the Core-wide rule
      const { target, file } = resolveRelative(current, ref.spec, files);
      const label = forbiddenLabel(file ?? target) ?? forbiddenLabel(target);
      if (label !== null) {
        violations.push({
          rule: 'graft-forbidden-module',
          file: current,
          message: `${entry} must not reach a ${label}: ${chainTo(current, file ?? target)}`,
        });
      } else if (file === null) {
        violations.push({
          rule: 'graft-forbidden-module',
          file: current,
          message: `unresolved import '${ref.spec}' on the ${entry} import chain, cannot verify it: ${chainTo(current, ref.spec)}`,
        });
      } else if (!parent.has(file)) {
        parent.set(file, current);
        queue.push(file);
      }
    }
  }
  return violations;
}

/** Files reachable from `entry` over value imports (sorted). */
function valueClosure(files: SourceMap, entry = GRAFT_ENTRY): string[] {
  const seen = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const ref of extractImports(files.get(current) ?? '')) {
      if (ref.typeOnly || !isRelative(ref.spec)) continue;
      const { file } = resolveRelative(current, ref.spec, files);
      if (file !== null && !seen.has(file)) {
        seen.add(file);
        queue.push(file);
      }
    }
  }
  return [...seen].sort();
}

/** Core-wide: no `@ghost-stream/web`, `node:*`, import that leaves `src/`, or DOM global in any file. */
function checkCoreWide(files: SourceMap): Violation[] {
  const violations: Violation[] = [];
  const add = (rule: Violation['rule'], file: string, message: string): void => {
    violations.push({ rule, file, message });
  };
  for (const [file, source] of files) {
    for (const ref of extractImports(source)) {
      const where = `${file} imports '${ref.spec}'${ref.typeOnly ? ' (type-only)' : ''}`;
      if (isWebSpecifier(ref.spec)) {
        add('core-forbidden-import', file, `${where}: Core must not import ${WEB_PACKAGE}`);
      } else if (isNodeSpecifier(ref.spec)) {
        add('core-forbidden-import', file, `${where}: Core must not import node:* or Node builtins`);
      } else if (isRelative(ref.spec) && resolveRelative(file, ref.spec, files).target.startsWith('..')) {
        add('core-forbidden-import', file, `${where}: relative import leaves src/ (could reach another package)`);
      }
    }
    if (DOM_LIB_REFERENCE_RE.test(source)) {
      add('core-dom-global', file, `${file} references the DOM lib via /// <reference lib="dom">`);
    }
    const code = blankStrings(stripComments(source));
    for (const re of [DOM_GLOBAL_RE, FETCH_CALL_RE]) {
      for (const m of code.matchAll(re)) {
        const line = code.slice(0, m.index).split('\n').length;
        add('core-dom-global', file, `${file}:${line} uses DOM global '${m[0].trim()}'`);
      }
    }
  }
  return violations;
}

/** Requirement 16.10: pack.ts imports nothing from `@ghost-stream/web`, type-only imports included. */
function checkPack(files: SourceMap, entry = PACK_ENTRY): Violation[] {
  const source = files.get(entry);
  if (source === undefined) return [];
  return extractImports(source)
    .filter((ref) => isWebSpecifier(ref.spec))
    .map((ref) => ({
      rule: 'pack-imports-web' as const,
      file: entry,
      message: `${entry} imports '${ref.spec}': Pack_Builder must not import ${WEB_PACKAGE}`,
    }));
}

const checkAll = (files: SourceMap): Violation[] => [
  ...checkGraftGraph(files),
  ...checkCoreWide(files),
  ...checkPack(files),
];

const format = (vs: Violation[]): string => vs.map((v) => `[${v.rule}] ${v.message}`).join('\n');

// ---------------------------------------------------------------------------
// Real `src/` scan
// ---------------------------------------------------------------------------

function loadSrc(): Map<string, string> {
  const root = fileURLToPath(new URL('../src', import.meta.url));
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) {
        files.set(relative(root, full).split(sep).join('/'), readFileSync(full, 'utf8'));
      }
    }
  };
  walk(root);
  return files;
}

describe('import-graph invariants over packages/core/src', () => {
  const src = loadSrc();

  it('scans the Core sources, including graft.ts', () => {
    expect(src.size).toBeGreaterThan(10);
    expect(src.has(GRAFT_ENTRY)).toBe(true);
  });

  it('graft.ts reaches no telemetry, comparator, extractor, disclosure or customer-parsing module', () => {
    const violations = checkGraftGraph(src);
    expect(violations, format(violations)).toEqual([]);
    // The walk really follows value imports: graft.ts uses these at runtime.
    const closure = valueClosure(src);
    expect(closure).toContain('hash/sha256.ts');
    expect(closure).toContain('hls/generate.ts');
    expect(closure).toContain('isobmff/index.ts');
    expect(closure).toContain('timeline/index.ts');
    // The recipe import is type-only, so recipe/index.ts (which re-exports disclosure.ts) is not a runtime dependency.
    expect(closure).not.toContain('recipe/extract.ts');
    expect(closure).not.toContain('recipe/disclosure.ts');
  });

  it('no Core file imports @ghost-stream/web, node:*, or a DOM global', () => {
    const violations = checkCoreWide(src);
    expect(violations, format(violations)).toEqual([]);
  });

  it('pack.ts (when present) imports nothing from @ghost-stream/web', () => {
    const violations = checkPack(src);
    expect(violations, format(violations)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Negative self-tests: the gate must bite on in-memory fixtures
// ---------------------------------------------------------------------------

const fixture = (entries: Record<string, string>): SourceMap => new Map(Object.entries(entries));

describe('import-graph checker self-test (the gate bites)', () => {
  it('detects a direct value import of the recipe extractor from graft.ts and names the chain', () => {
    const files = fixture({
      'graft.ts': `import { extractRecipe } from './recipe/extract.js';\nexport const g = extractRecipe;`,
      'recipe/extract.ts': `export const extractRecipe = 1;`,
    });
    const vs = checkGraftGraph(files);
    expect(vs).toHaveLength(1);
    expect(vs[0]!.rule).toBe('graft-forbidden-module');
    expect(vs[0]!.message).toContain('graft.ts -> recipe/extract.ts');
  });

  it('detects a transitive path through a directory index and names every hop', () => {
    const files = fixture({
      'graft.ts': `import { a } from './a.js';`,
      'a.ts': `import { b } from './util/index.js';\nexport const a = b;`,
      'util/index.ts': `export * from '../telemetry/collector.js';`,
      'telemetry/collector.ts': `export const b = 1;`,
    });
    const vs = checkGraftGraph(files);
    expect(vs).toHaveLength(1);
    expect(vs[0]!.message).toContain('graft.ts -> a.ts -> util/index.ts -> telemetry/collector.ts');
  });

  it('detects comparator, disclosure and customer-parsing modules, and a value re-export barrel', () => {
    const files = fixture({
      'graft.ts': [
        `import { c } from './comparator/compare.js';`,
        `import { d } from './recipe/index.js';`,
        `import { p } from './customer-parse.js';`,
      ].join('\n'),
      'comparator/compare.ts': `export const c = 1;`,
      'recipe/index.ts': `export { publicTimingDisclosure as d } from './disclosure.js';`,
      'recipe/disclosure.ts': `export const publicTimingDisclosure = 1;`,
      'customer-parse.ts': `export const p = 1;`,
    });
    const messages = checkGraftGraph(files).map((v) => v.message);
    expect(messages.some((m) => m.includes('comparator module') && m.includes('comparator/compare.ts'))).toBe(true);
    expect(messages.some((m) => m.includes('graft.ts -> recipe/index.ts -> recipe/disclosure.ts'))).toBe(true);
    expect(messages.some((m) => m.includes('customer-parsing module'))).toBe(true);
  });

  it('detects a multi-line import and a dynamic import of a forbidden module', () => {
    const files = fixture({
      'graft.ts': `import {\n  a,\n  b,\n} from './recipe/extract.js';\nconst l = () => import('./telemetry/x.js');`,
      'recipe/extract.ts': ``,
      'telemetry/x.ts': ``,
    });
    expect(checkGraftGraph(files)).toHaveLength(2);
  });

  it('flags an unresolved import on the graft chain instead of silently ignoring it', () => {
    const vs = checkGraftGraph(fixture({ 'graft.ts': `import { x } from './missing.js';` }));
    expect(vs).toHaveLength(1);
    expect(vs[0]!.message).toContain("unresolved import './missing.js'");
  });

  it('does not flag type-only imports or type-only re-exports of forbidden modules', () => {
    const files = fixture({
      'graft.ts': [
        `import type { TimelineRecipe } from './recipe/index.js';`,
        `import type { X } from './recipe/extract.js';`,
        `export type { Y } from './telemetry/x.js';`,
      ].join('\n'),
      'recipe/index.ts': `export { d } from './disclosure.js';\nexport { e } from './extract.js';`,
      'recipe/extract.ts': ``,
      'recipe/disclosure.ts': ``,
      'telemetry/x.ts': ``,
    });
    expect(checkGraftGraph(files)).toEqual([]);
    expect(valueClosure(files)).toEqual(['graft.ts']);
  });

  it('ignores forbidden-looking imports that appear only in comments', () => {
    const files = fixture({
      'graft.ts': `/* import { x } from './recipe/extract.js'; */\n// import { y } from './telemetry/x.js';\nexport const ok = 1;`,
    });
    expect(checkAll(files)).toEqual([]);
  });

  it('detects @ghost-stream/web, node:* and bare Node builtins in any Core file, type-only included', () => {
    const files = fixture({
      'a.ts': `import { x } from '@ghost-stream/web';`,
      'b.ts': `import { readFileSync } from 'node:fs';`,
      'c.ts': `import type { Buffer } from 'buffer';`,
      'd/e.ts': `export * from '@ghost-stream/web/app';`,
      'f.ts': `import type { W } from '@ghost-stream/web';`,
      'g.ts': `import { p } from '../../web/src/x.js';`,
    });
    const vs = checkCoreWide(files);
    expect(new Set(vs.map((v) => v.file))).toEqual(new Set(['a.ts', 'b.ts', 'c.ts', 'd/e.ts', 'f.ts', 'g.ts']));
    expect(vs.every((v) => v.rule === 'core-forbidden-import')).toBe(true);
    expect(vs.find((v) => v.file === 'b.ts')!.message).toContain("b.ts imports 'node:fs'");
  });

  it('detects DOM globals and DOM types, but not comments, strings, properties or keys', () => {
    const bad = fixture({
      'a.ts': `export const t = document.title;`,
      'b.ts': `export function f(v: HTMLVideoElement): void {}`,
      'c.ts': `export const r = fetch('x');`,
      'd.ts': `/// <reference lib="dom" />\nexport {};`,
    });
    expect(new Set(checkCoreWide(bad).map((v) => v.file))).toEqual(new Set(['a.ts', 'b.ts', 'c.ts', 'd.ts']));

    const ok = fixture({
      'a.ts': `// uses window and document\n/* HTMLElement */\nexport const s = 'document.body window';`,
      'b.ts': `export const o = { document: 1, window: 2 }; export const p = o.document + o.window;`,
      'c.ts': `export const q = \`navigator \${1}\`; export function fetchSegment(): void {}`,
    });
    expect(checkCoreWide(ok)).toEqual([]);
  });

  it('detects pack.ts importing from @ghost-stream/web, including a type-only import', () => {
    const files = fixture({
      'pack.ts': `import type { Runtime } from '@ghost-stream/web';\nimport { z } from 'fflate';`,
    });
    const vs = checkPack(files);
    expect(vs).toHaveLength(1);
    expect(vs[0]!.rule).toBe('pack-imports-web');
    expect(checkPack(fixture({ 'pack.ts': `import { z } from 'fflate';` }))).toEqual([]);
    expect(checkPack(fixture({}))).toEqual([]);
  });

  it('passes a clean fixture', () => {
    const files = fixture({
      'graft.ts': `import type { R } from './recipe/index.js';\nimport { h } from './hash/sha256.js';`,
      'hash/sha256.ts': `import { toHex } from '../util/hex.js';\nexport const h = toHex;`,
      'util/hex.ts': `export const toHex = 1;`,
      'recipe/index.ts': `export { d } from './disclosure.js';`,
      'recipe/disclosure.ts': `export const d = 1;`,
      'pack.ts': `import { zipSync } from 'fflate';`,
    });
    expect(checkAll(files)).toEqual([]);
  });
});
