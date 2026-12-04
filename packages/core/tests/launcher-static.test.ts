/**
 * Launcher static-shape invariant gate (Requirements 16.5, 16.8, 16.13).
 *
 * Scans the FULL bytes (decoded as text) of every generated `launcher.html`, with and without a
 * `runtimeBundle`, for constructs a `file://` launcher must never contain: module scripts, ES `import`
 * statements or `import()`, `fetch(`, `XMLHttpRequest`, and `<script src>` values starting with
 * `http:`, `https:`, or `file:`. A self-test proves the scanner detects each token.
 */
import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { loadDonorTemplate } from '../src/donor/index.js';
import type { DonorManifest, DonorTemplate } from '../src/donor/index.js';
import { isTypedError } from '../src/errors.js';
import { graftGhostStream } from '../src/graft.js';
import type { GhostStreamOutput } from '../src/graft.js';
import { decodeLauncherSegments, generateLauncher } from '../src/launcher.js';
import type { LauncherInput } from '../src/launcher.js';
import { PACK_LAUNCHER_FILE, buildPack } from '../src/pack.js';
import type { BuildPackInput, SenderExpectation } from '../src/pack.js';
import { applyCandidatePatch } from '../src/patch.js';
import type { PatchTarget } from '../src/patch.js';
import { buildF1Recipe } from '../src/presets/f1.js';
import { buildF2CounterExampleRecipe, buildF2Recipe } from '../src/presets/f2.js';
import { buildF3Recipe } from '../src/presets/f3.js';
import { buildF4PresetRecipe } from '../src/presets/f4.js';
import { buildF5AbsorbedJumpRecipe, buildF5BoundaryRecipe } from '../src/presets/f5.js';
import { verifyProvenance } from '../src/provenance.js';
import type { TimelineRecipe } from '../src/recipe/index.js';
import { getDonorFixture, loadDonorFixtures } from './helpers/donors.js';

// ---------------------------------------------------------------------------
// The scanner (precise token set of Requirement 16.13)
// ---------------------------------------------------------------------------

const QUOTE = `(?:&quot;|&#39;|\\\\?["'])?`;
const MODULE_TYPE_RE = new RegExp(`type\\s*=\\s*${QUOTE}\\s*module`, 'i');
// An `import` keyword that starts a statement. `import` must be followed by `(`, `{`, `*`, a quote, or
// whitespace and an identifier, so identifiers such as `important` are not flagged.
const IMPORT_STATEMENT_RE = /(^|[;\s{}])import(?:\s*[({*'"]|\s+[\w$])/;
const IMPORT_CALL_RE = /\bimport\s*\(/;
const FETCH_RE = /fetch\s*\(/;
const XHR_RE = /XMLHttpRequest/;
const SCRIPT_SRC_RE = /<script\b[^>]*\bsrc\s*=\s*["']?\s*(http:|https:|file:)/i;
const SCRIPT_BLOCK_RE = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;

/** Names of every forbidden construct found in the launcher bytes. Empty means the launcher is clean. */
function scanLauncher(html: string): string[] {
  const found: string[] = [];
  if (MODULE_TYPE_RE.test(html)) found.push('type="module"');
  if (FETCH_RE.test(html)) found.push('fetch(');
  if (XHR_RE.test(html)) found.push('XMLHttpRequest');
  if (SCRIPT_SRC_RE.test(html)) found.push('<script src> with http:/https:/file:');
  const bodies = [...html.matchAll(SCRIPT_BLOCK_RE)].map((m) => m[1] as string);
  if (bodies.some((b) => IMPORT_STATEMENT_RE.test(b))) found.push('import statement');
  if (bodies.some((b) => IMPORT_CALL_RE.test(b))) found.push('import()');
  return found;
}

/** The `src` attribute values of every `<script ... src=...>` element. */
function scriptSrcs(html: string): string[] {
  return [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*"([^"]*)"/gi)].map((m) => m[1] as string);
}

const NOT_BUNDLED = 'player runtime not bundled';

// ---------------------------------------------------------------------------
// Scanner self-test (positive controls: the gate demonstrably bites)
// ---------------------------------------------------------------------------

describe('launcher static scan: scanner self-test', () => {
  const wrap = (js: string): string => `<html><script>${js}</script></html>`;
  const cases: Array<[string, string, string]> = [
    ['type="module" (double quotes)', '<script type="module">var a=1;</script>', 'type="module"'],
    ['type=\'module\' (single quotes)', "<script type='module'>var a=1;</script>", 'type="module"'],
    ['type=module (unquoted, spaces, mixed case)', '<script TYPE = Module>var a=1;</script>', 'type="module"'],
    ['import default statement', wrap('import x from "y";'), 'import statement'],
    ['import named statement mid-script', wrap('var a=1;\nimport { x } from "y";'), 'import statement'],
    ['import namespace statement', wrap('import * as m from "y";'), 'import statement'],
    ['side-effect import statement', wrap('import "y";'), 'import statement'],
    ['import() expression', wrap('var p = import("y");'), 'import()'],
    ['import () with space', wrap('var p = import ("y");'), 'import()'],
    ['fetch call', wrap('fetch("x");'), 'fetch('],
    ['fetch call with space', wrap('fetch ("x");'), 'fetch('],
    ['XMLHttpRequest', wrap('var r = new XMLHttpRequest();'), 'XMLHttpRequest'],
    ['http: script src', '<script src="http://a/b.js"></script>', '<script src> with http:/https:/file:'],
    ['https: script src', '<script src="https://a/b.js"></script>', '<script src> with http:/https:/file:'],
    ['file: script src', '<script src="file:///a/b.js"></script>', '<script src> with http:/https:/file:'],
    ['uppercase HTTP: script src with attributes', '<SCRIPT async SRC=\'HTTP://a/b.js\'></SCRIPT>', '<script src> with http:/https:/file:'],
  ];

  it.each(cases)('detects %s', (_name, html, expected) => {
    expect(scanLauncher(html)).toContain(expected);
  });

  it('does not flag clean classic scripts or relative runtime sources', () => {
    const clean =
      '<script src="runtime/hls.min.js"></script><script>var important = 1; var x = window.important;</script>';
    expect(scanLauncher(clean)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Launchers from generateLauncher
// ---------------------------------------------------------------------------

/** Text containing every token the scanner looks for, in several contexts. */
const ADVERSARIAL_TEXT = [
  '</script><script>alert(1)</script>',
  '<script type="module">import x from "y";</script>',
  "<script type='module' src=\"http://evil/x.js\"></script>",
  '<script src="https://evil/x.js"></script><script src="file:///etc/x.js"></script>',
  '#EXTM3U',
  'import x from "http://evil/x.js"',
  'import { a } from "b"; import * as c from "d"; import "e";',
  'const m = import("http://evil/m.js");',
  'fetch("http://evil/a"); fetch ("x"); new XMLHttpRequest();',
  'type="module" type=module TYPE = \'Module\'',
  '<!-- -->',
  'important imports modules',
].join('\n');

const ADVERSARIAL_RECIPE = JSON.stringify({
  schemaVersion: 1,
  donorId: ADVERSARIAL_TEXT,
  'fetch(': { 'import x from "y"': ['XMLHttpRequest', 'type="module"'] },
});

function launcherInput(overrides: Partial<LauncherInput> = {}): LauncherInput {
  const s = Uint8Array.from({ length: 4000 }, (_, i) => (i * 131 + 17) & 0xff);
  return {
    recipe: JSON.stringify({ schemaVersion: 1, donorId: 'donor-video-2s' }),
    playlists: { 'broken/index.m3u8': '#EXTM3U\n#EXTINF:2.0,\ns1.m4s\n', 'patched/index.m3u8': '#EXTM3U\n' },
    segments: { 'broken/s1.m4s': s, 'broken/init.mp4': Uint8Array.of(0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70) },
    ...overrides,
  };
}

function render(input: LauncherInput): string {
  const out = generateLauncher(input);
  if (typeof out !== 'string') throw new Error(`generateLauncher failed: ${JSON.stringify(out)}`);
  return out;
}

function adversarialInput(runtimeKeys?: readonly string[]): LauncherInput {
  return launcherInput({
    recipe: ADVERSARIAL_RECIPE,
    playlists: {
      'broken/index.m3u8': ADVERSARIAL_TEXT,
      'patched/index.m3u8': ADVERSARIAL_TEXT.split('\n').reverse().join('\n'),
      [`fetch(/import x from/XMLHttpRequest/type=module.m3u8`]: ADVERSARIAL_TEXT,
    },
    segments: {
      'broken/s1.m4s': Uint8Array.from(new TextEncoder().encode(ADVERSARIAL_TEXT)),
      'broken/init.mp4': Uint8Array.of(1, 2, 3),
    },
    ...(runtimeKeys === undefined ? {} : { runtimeKeys }),
  });
}

describe('launcher static scan: generateLauncher', () => {
  const runtimeSets: Array<readonly string[] | undefined> = [
    undefined,
    ['hls.min.js'],
    ['hls-v16.min.js', 'hls.min.js', 'lib/extra.js'],
  ];

  it.each(runtimeSets.map((keys) => [keys === undefined ? 'no runtime' : keys.join(', '), keys] as const))(
    'plain data: no forbidden construct (%s)',
    (_label, keys) => {
      const html = render(launcherInput(keys === undefined ? {} : { runtimeKeys: keys }));
      expect(scanLauncher(html)).toEqual([]);
    },
  );

  it.each(runtimeSets.map((keys) => [keys === undefined ? 'no runtime' : keys.join(', '), keys] as const))(
    'adversarial playlist, recipe, and path text: no forbidden construct (%s)',
    (_label, keys) => {
      const html = render(adversarialInput(keys));
      expect(scanLauncher(html)).toEqual([]);
    },
  );

  it('adversarial runtime keys cannot put a forbidden token into the launcher', () => {
    const keys = [
      'fetch(x).js',
      'XMLHttpRequest.js',
      'import(x).js',
      'import x from y.js',
      'type="module".js',
      "type='module'.js",
      '"><script src="evil.js"></script><b a=".js',
      'a b/c&d.js',
    ];
    const html = render(launcherInput({ runtimeKeys: keys }));
    expect(scanLauncher(html)).toEqual([]);
    const srcs = scriptSrcs(html);
    expect(srcs).toHaveLength(keys.length);
    for (const src of srcs) expect(src.startsWith('runtime/')).toBe(true);
    expect(html.match(/<script\b/g)).toHaveLength(keys.length + 2);
  });

  it('still decodes the exact segment bytes after adversarial data is neutralized', () => {
    const input = adversarialInput(['hls.min.js']);
    expect(decodeLauncherSegments(render(input))).toEqual(input.segments);
  });

  it('keeps the data statement parseable: neutralized text decodes back to the original strings', () => {
    const html = render(adversarialInput());
    const line = html.split('\n').find((l) => l.startsWith('window.__GHOST_PACK__ = '));
    expect(line).toBeDefined();
    const data = JSON.parse(line!.slice('window.__GHOST_PACK__ = '.length, -1)) as {
      recipe: { donorId: string };
      playlists: Record<string, string>;
    };
    expect(data.recipe.donorId).toBe(ADVERSARIAL_TEXT);
    expect(data.playlists['broken/index.m3u8']).toBe(ADVERSARIAL_TEXT);
  });

  it('script src shape: relative runtime/ paths with a bundle; none, plus the diagnostic, without', () => {
    const bundled = render(adversarialInput(['hls-v16.min.js', 'hls.min.js']));
    expect(scriptSrcs(bundled)).toEqual(['runtime/hls-v16.min.js', 'runtime/hls.min.js']);
    expect(bundled).not.toContain(NOT_BUNDLED);

    const plain = render(adversarialInput());
    expect(plain).not.toMatch(/<script\b[^>]*\bsrc\b/i);
    expect(plain).toContain(NOT_BUNDLED);
  });
});

// ---------------------------------------------------------------------------
// Launchers inside real packs built by buildPack
// ---------------------------------------------------------------------------

const manifest = loadDonorFixtures().manifest as unknown as DonorManifest;

function donorTemplate(id: string): DonorTemplate {
  const asset = getDonorFixture(id);
  const t = loadDonorTemplate(manifest, id, asset.initBytes, asset.segments);
  if (isTypedError(t)) throw new Error(`fixture donor failed to load: ${JSON.stringify(t)}`);
  return t;
}

function graft(recipe: TimelineRecipe): GhostStreamOutput {
  const out = graftGhostStream(recipe, donorTemplate(recipe.donorId));
  if (isTypedError(out)) throw new Error(`graft failed: ${JSON.stringify(out)}`);
  return out;
}

const SENDER: SenderExpectation = {
  schemaVersion: 1,
  structuralPredictions: [{ faultExperiment: 'F1', prediction: 'fetch( import x from "y" http://evil type="module"' }],
  senderObservations: [],
};

function packInput(recipe: TimelineRecipe, target: PatchTarget): BuildPackInput {
  const broken = graft(recipe);
  const patched = applyCandidatePatch(broken, recipe.faultExperiment, target);
  if ('kind' in patched) throw new Error(`patch failed: ${JSON.stringify(patched)}`);
  const report = verifyProvenance(broken, recipe, donorTemplate(recipe.donorId));
  return { recipe, broken, patched: patched.output, report, senderExpectation: SENDER };
}

const STUB_RUNTIME: Record<string, Uint8Array> = {
  'hls.min.js': new TextEncoder().encode('window.Hls = function () {};'),
  'hls-v16.min.js': new TextEncoder().encode('window.Hls16 = 1;'),
  'lib/extra.js': Uint8Array.from([9]),
};

const presets: Array<[string, () => BuildPackInput]> = [
  ['F1', () => packInput(buildF1Recipe(), {})],
  ['F2 phantom gap', () => packInput(buildF2Recipe(1), { segmentIndex: 1 })],
  ['F2 counter-example (missing segment)', () => packInput(buildF2CounterExampleRecipe(1), { segmentIndex: 1 })],
  ['F3 negative offset', () => packInput(buildF3Recipe({ num: -1n, den: 10n }, { num: 1n, den: 100n }), {})],
  ['F4', () => packInput(buildF4PresetRecipe(), {})],
  ['F5 absorbed jump', () => packInput(buildF5AbsorbedJumpRecipe(), {})],
  ['F5 boundary', () => packInput(buildF5BoundaryRecipe(), {})],
  [
    'F1 with adversarial recipe strings',
    () => packInput({ ...buildF1Recipe(), recipeVersion: ADVERSARIAL_TEXT }, {}),
  ],
];

function packLauncher(input: BuildPackInput): string {
  const zip = buildPack(input);
  if ('kind' in zip) throw new Error(`buildPack failed: ${JSON.stringify(zip)}`);
  const entry = unzipSync(zip)[PACK_LAUNCHER_FILE];
  if (entry === undefined) throw new Error('pack has no launcher.html');
  return new TextDecoder().decode(entry);
}

describe('launcher static scan: launcher.html inside buildPack ZIPs', () => {
  it.each(presets)('%s: static shape holds without and with a runtimeBundle', (_name, make) => {
    const input = make();

    const plain = packLauncher(input);
    expect(scanLauncher(plain)).toEqual([]);
    expect(plain).not.toMatch(/<script\b[^>]*\bsrc\b/i);
    expect(plain).toContain(NOT_BUNDLED);

    const bundled = packLauncher({ ...input, runtimeBundle: STUB_RUNTIME });
    expect(scanLauncher(bundled)).toEqual([]);
    expect(scriptSrcs(bundled)).toEqual(['runtime/hls-v16.min.js', 'runtime/hls.min.js', 'runtime/lib/extra.js']);
    expect(bundled).not.toContain(NOT_BUNDLED);
    // Two inline scripts (data, boot) plus one per runtime file.
    expect(bundled.match(/<script\b/g)).toHaveLength(2 + Object.keys(STUB_RUNTIME).length);
    expect(plain.match(/<script\b/g)).toHaveLength(2);
  });
});
