/**
 * Build-config gate (task 20.2; Requirements 30.4-30.7).
 *
 * Asserts, by reading files only, that no workspace package depends on `ffmpeg.wasm`, that the
 * lockfile contains no `@ffmpeg/` packages, that Core source performs no network access and reads no
 * environment variables, and that no build script or Vite config requires an API key.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');
const read = (...p: string[]): string => readFileSync(join(repoRoot, ...p), 'utf8');

const FFMPEG_WASM_NAME = /(^@ffmpeg\/)|(^ffmpeg(\.wasm|-wasm|\.js)?$)|(ffmpeg.*wasm)|(wasm.*ffmpeg)/i;

const PACKAGES = ['core', 'web', 'mcp-server', 'donors'] as const;
const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

/** Names (and `npm:` alias targets) of every declared dependency. */
function declaredDependencyNames(pkg: Record<string, unknown>): string[] {
  const names: string[] = [];
  for (const field of DEP_FIELDS) {
    const deps = (pkg[field] ?? {}) as Record<string, string>;
    for (const [name, spec] of Object.entries(deps)) {
      names.push(name);
      if (typeof spec === 'string' && spec.startsWith('npm:')) names.push(spec.slice(4));
    }
  }
  return names;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile()) out.push(full);
  }
  return out;
}

/** Source text with comments removed: the text of every leaf token of the parsed TypeScript AST. */
function codeWithoutComments(src: string): string {
  const sf = ts.createSourceFile('x.ts', src, ts.ScriptTarget.ES2022, /* setParentNodes */ false);
  const parts: string[] = [];
  const visit = (node: ts.Node): void => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    if (node.getChildCount(sf) === 0) {
      if (node.kind !== ts.SyntaxKind.EndOfFileToken) parts.push(node.getText(sf));
    } else {
      node.getChildren(sf).forEach(visit);
    }
  };
  visit(sf);
  return parts.join(' ');
}

describe('no ffmpeg.wasm dependency (30.7)', () => {
  it('matcher recognizes the forbidden package names', () => {
    for (const bad of ['@ffmpeg/ffmpeg', '@ffmpeg/core', 'ffmpeg.wasm', 'ffmpeg-wasm', 'ffmpeg', 'wasm-ffmpeg']) {
      expect(FFMPEG_WASM_NAME.test(bad), bad).toBe(true);
    }
    for (const ok of ['fflate', 'hls.js', 'fast-check']) expect(FFMPEG_WASM_NAME.test(ok), ok).toBe(false);
  });

  for (const name of PACKAGES) {
    it(`packages/${name}/package.json declares no ffmpeg wasm dependency`, () => {
      const pkg = JSON.parse(read('packages', name, 'package.json')) as Record<string, unknown>;
      const offenders = declaredDependencyNames(pkg).filter((n) => FFMPEG_WASM_NAME.test(n));
      expect(offenders).toEqual([]);
    });
  }

  it('root package.json declares no ffmpeg wasm dependency', () => {
    const pkg = JSON.parse(read('package.json')) as Record<string, unknown>;
    expect(declaredDependencyNames(pkg).filter((n) => FFMPEG_WASM_NAME.test(n))).toEqual([]);
  });

  it('pnpm-lock.yaml contains no @ffmpeg/ package', () => {
    const lock = read('pnpm-lock.yaml');
    expect(lock.includes('@ffmpeg/')).toBe(false);
    expect(/ffmpeg[.-]?wasm/i.test(lock)).toBe(false);
  });
});

describe('Core source is offline and key-free (30.6, 30.7)', () => {
  const srcFiles = walk(join(here, '..', 'src')).filter((f) => f.endsWith('.ts'));

  it('comment stripping keeps real calls and drops doc comments', () => {
    expect(codeWithoutComments('/** `fetch(` */\nconst a = 1;')).not.toMatch(/fetch/);
    expect(codeWithoutComments('const r = await fetch ( u );')).toMatch(/\bfetch\s*\(/);
  });

  it('finds Core source files', () => {
    expect(srcFiles.length).toBeGreaterThan(10);
  });

  it('has no fetch( / XMLHttpRequest / WebSocket / process.env / import.meta.env in code', () => {
    const offenders: string[] = [];
    for (const f of srcFiles) {
      const code = codeWithoutComments(readFileSync(f, 'utf8'));
      // String literals are kept on purpose: the launcher template is generated HTML and must not spell these either.
      for (const re of [/\bfetch\s*\(/, /\bXMLHttpRequest\b/, /\bWebSocket\b/, /\bprocess\.env\b/, /\bimport\.meta\.env\b/, /API_KEY/i]) {
        if (re.test(code)) offenders.push(`${f.slice(f.indexOf('src'))}: ${re}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('build needs no API key or network service (30.6, 30.7)', () => {
  const API_KEY = /API[_-]?KEY|SECRET|TOKEN/i;

  it('no package.json script references an API key or token variable', () => {
    const offenders: string[] = [];
    for (const rel of [[], ...PACKAGES.map((p) => ['packages', p])] as string[][]) {
      const pkg = JSON.parse(read(...rel, 'package.json')) as { scripts?: Record<string, string> };
      for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
        if (API_KEY.test(cmd)) offenders.push(`${rel.join('/') || 'root'}:${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('no build script invokes a network client', () => {
    const offenders: string[] = [];
    for (const rel of [[], ...PACKAGES.map((p) => ['packages', p])] as string[][]) {
      const pkg = JSON.parse(read(...rel, 'package.json')) as { scripts?: Record<string, string> };
      for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
        if (/\b(curl|wget)\b|https?:\/\//.test(cmd)) offenders.push(`${rel.join('/') || 'root'}:${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('web Vite config and donors build script use no API key or env secrets', () => {
    const vite = codeWithoutComments(read('packages', 'web', 'vite.config.ts'));
    expect(API_KEY.test(vite)).toBe(false);
    expect(/process\.env|loadEnv/.test(vite)).toBe(false);
    const py = read('packages', 'donors', 'scripts', 'build-donors.py');
    expect(API_KEY.test(py)).toBe(false);
    expect(/\b(requests|urllib|http\.client|socket)\b/.test(py)).toBe(false);
  });

  it('web build scripts do not read environment secrets', () => {
    const dir = join(repoRoot, 'packages', 'web', 'scripts');
    if (!existsSync(dir)) return;
    for (const f of walk(dir)) expect(API_KEY.test(readFileSync(f, 'utf8')), f).toBe(false);
  });
});
