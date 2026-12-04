/**
 * Hash_Codec unit tests (task 11.1, Requirement 15). The P3 property test (task 12.5) covers the round
 * trip over generated recipes; these tests pin the formats, the budget boundary, and error reasons.
 */
import { describe, expect, it } from 'vitest';
import {
  HASH_BUDGET,
  decodeHash,
  encodeRecipe,
  isWithinHashBudget,
  presetShortCode,
  type EncodeResult,
  type HashDecodeError,
} from '../src/hash-codec.js';
import { builtInPresets } from '../src/presets/index.js';
import {
  canonicalRecipeJson,
  normalizeRecipe,
  type TimelineRecipe,
} from '../src/recipe/index.js';
import { toBase64Url } from '../src/util/base64.js';

const isDecodeError = (v: unknown): v is HashDecodeError =>
  typeof v === 'object' && v !== null && (v as { kind?: unknown }).kind === 'HashDecodeError';

function encode(recipe: TimelineRecipe): EncodeResult {
  const r = encodeRecipe(recipe);
  if (r.kind === 'RecipeError') throw new Error(`unexpected RecipeError: ${r.message}`);
  return r;
}

function selfContainedHash(recipe: TimelineRecipe): string {
  const r = encode(recipe);
  if (r.kind !== 'self-contained') throw new Error(`expected self-contained, got ${r.kind}`);
  return r.hash;
}

function f1(): TimelineRecipe {
  const p = builtInPresets.find((x) => x.id === 'f1-tfdt-jump');
  if (!p) throw new Error('f1 preset missing');
  return p.build();
}

/** A non-preset recipe: the F1 preset with a different `recipeVersion`. */
function customRecipe(recipeVersion: string): TimelineRecipe {
  return { ...f1(), recipeVersion };
}

function utf8Base64Url(text: string): string {
  return toBase64Url(Uint8Array.from(Buffer.from(text, 'utf8')));
}

describe('encodeRecipe: short preset codes (Req 15.1)', () => {
  for (const preset of builtInPresets) {
    it(`encodes preset ${preset.id} as p1.<id>.<version> and decodes it back`, () => {
      const result = encode(preset.build());
      expect(result).toEqual({ kind: 'preset', code: `p1.${preset.id}.${preset.version}` });
      expect(presetShortCode(preset)).toBe(`p1.${preset.id}.${preset.version}`);
      const decoded = decodeHash((result as { code: string }).code);
      expect(isDecodeError(decoded)).toBe(false);
      expect(canonicalRecipeJson(decoded as TimelineRecipe)).toBe(canonicalRecipeJson(preset.build()));
      expect(decoded).toEqual(normalizeRecipe(preset.build()));
    });
  }

  it('does not use a short code once any field differs from the preset', () => {
    expect(encode(customRecipe('1.0.1')).kind).toBe('self-contained');
  });
});

describe('encodeRecipe: self-contained hash (Req 15.2, 15.4, 15.5)', () => {
  it('round-trips a non-preset recipe to normalizeRecipe output', () => {
    const recipe = customRecipe('custom-1');
    const hash = selfContainedHash(recipe);
    expect(hash.startsWith('r1.')).toBe(true);
    expect(hash).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(decodeHash(hash)).toEqual(normalizeRecipe(recipe));
  });

  it('round-trips an F3 recipe, non-ASCII text, and un-reduced rationals', () => {
    const f3 = builtInPresets.find((p) => p.id === 'f3-av-offset-drift')!.build();
    const recipe: TimelineRecipe = {
      ...f3,
      recipeVersion: 'v-é-日本-😀',
      f3: { offset: { num: 2n, den: 20n }, drift: { num: 3n, den: 300n } },
    };
    const decoded = decodeHash(selfContainedHash(recipe));
    expect(isDecodeError(decoded)).toBe(false);
    expect(canonicalRecipeJson(decoded as TimelineRecipe)).toBe(canonicalRecipeJson(recipe));
    expect(decoded).toEqual(normalizeRecipe(recipe));
  });

  it('accepts one leading # when decoding', () => {
    const hash = selfContainedHash(customRecipe('hash-prefix'));
    expect(decodeHash(`#${hash}`)).toEqual(decodeHash(hash));
    expect(decodeHash('#p1.f1-tfdt-jump.1.0.0')).toEqual(decodeHash('p1.f1-tfdt-jump.1.0.0'));
  });

  it('returns a RecipeError for an invalid recipe instead of throwing', () => {
    const bad = { ...f1(), segments: [{ ...f1().segments[0]!, extinf: { num: 1n, den: 0n } }] };
    const r = encodeRecipe(bad as TimelineRecipe);
    expect(r.kind).toBe('RecipeError');
  });
});

describe('determinism (Req 15.7)', () => {
  it('encodes the same recipe twice to byte-identical strings, regardless of rational form', () => {
    const a = customRecipe('determinism');
    const b: TimelineRecipe = { ...a, baseShift: { num: 0n, den: 7n } };
    expect(encode(a)).toEqual(encode(a));
    expect(selfContainedHash(a)).toBe(selfContainedHash(structuredClone(a)));
    // Same logical recipe, different internal representation of the same rational.
    expect(selfContainedHash(b)).toBe(selfContainedHash({ ...a, baseShift: { num: 0n, den: 1n } }));
    for (const preset of builtInPresets) {
      expect(encode(preset.build())).toEqual(encode(preset.build()));
    }
  });
});

describe('length budget (Req 15.3)', () => {
  it('uses a 2048-character budget measured without the leading #', () => {
    expect(HASH_BUDGET).toBe(2048);
    expect(isWithinHashBudget('x'.repeat(2048))).toBe(true);
    expect(isWithinHashBudget('x'.repeat(2049))).toBe(false);
  });

  it('accepts the largest in-budget hash and rejects the next size with a Repro_Pack message', () => {
    // Grow `recipeVersion` one character at a time. Base64 length steps by 1 or 2, and a hash of exactly
    // 2048 characters is unreachable ("r1." + payload gives lengths 3, 1, 2 mod 4), so the boundary
    // is 2047 (within budget) then 2049 (over budget). The helper test above pins the exact 2048 / 2049 split.
    let lastOk: { length: number; recipe: TimelineRecipe } | undefined;
    let firstOver: EncodeResult | undefined;
    for (let n = 0; n < 3000 && firstOver === undefined; n++) {
      const recipe = customRecipe('a'.repeat(n + 1));
      const result = encode(recipe);
      if (result.kind === 'self-contained') lastOk = { length: result.hash.length, recipe };
      else firstOver = result;
    }
    expect(lastOk?.length).toBe(2047);
    expect(firstOver).toMatchObject({ kind: 'exceeds-budget', length: 2049, budget: 2048 });
    expect((firstOver as { message: string }).message).toMatch(/Repro_Pack/);
    expect(decodeHash(selfContainedHash(lastOk!.recipe))).toEqual(normalizeRecipe(lastOk!.recipe));
  });

  it('rejects over-budget input when decoding', () => {
    const r = decodeHash(`r1.${'A'.repeat(HASH_BUDGET)}`);
    expect(isDecodeError(r) && r.reason).toBe('malformed');
  });
});

describe('decodeHash errors (Req 15.6)', () => {
  const reasonOf = (h: string): string | undefined => {
    const r = decodeHash(h);
    return isDecodeError(r) ? r.reason : undefined;
  };

  it('reports unknown-version for unsupported format tags', () => {
    expect(reasonOf('r2.abcd')).toBe('unknown-version');
    expect(reasonOf('p9.f1-tfdt-jump.1.0.0')).toBe('unknown-version');
  });

  it('reports unknown-version for an unknown preset id or preset version', () => {
    expect(reasonOf('p1.no-such-preset.1.0.0')).toBe('unknown-version');
    expect(reasonOf('p1.f1-tfdt-jump.9.9.9')).toBe('unknown-version');
  });

  it('reports unknown-version for an unsupported schemaVersion in a self-contained payload', () => {
    const json = canonicalRecipeJson(f1()).replace('"schemaVersion":1', '"schemaVersion":2');
    expect(reasonOf(`r1.${utf8Base64Url(json)}`)).toBe('unknown-version');
  });

  it('reports malformed for garbage, bad characters, non-JSON, unknown fields, and bad UTF-8', () => {
    expect(reasonOf('')).toBe('malformed');
    expect(reasonOf('#')).toBe('malformed');
    expect(reasonOf('hello world')).toBe('malformed');
    expect(reasonOf('r1.@@@@')).toBe('malformed');
    expect(reasonOf('r1.' + utf8Base64Url('not json'))).toBe('malformed');
    expect(reasonOf('r1.' + utf8Base64Url('[]'))).toBe('malformed');
    expect(reasonOf('r1.' + toBase64Url(Uint8Array.from([0xff, 0xfe, 0xfd, 0xfc])))).toBe('malformed');
    const extra = canonicalRecipeJson(f1()).replace('{"schemaVersion"', '{"customerUrl":"x","schemaVersion"');
    expect(reasonOf('r1.' + utf8Base64Url(extra))).toBe('malformed');
    expect(reasonOf('p1.f1-tfdt-jump')).toBe('truncated'); // prefix of a known code, see below
    expect(reasonOf('p1.bad id.1.0.0')).toBe('malformed');
  });

  it('never returns a recipe or throws for non-string input', () => {
    expect(isDecodeError(decodeHash(undefined as unknown as string))).toBe(true);
    expect(isDecodeError(decodeHash(null as unknown as string))).toBe(true);
  });
});

describe('truncation at every prefix length (Req 15.6)', () => {
  function checkEveryPrefix(hash: string): void {
    for (let n = 0; n < hash.length; n++) {
      const prefix = hash.slice(0, n);
      let result: unknown;
      expect(() => {
        result = decodeHash(prefix);
      }, `prefix length ${n}`).not.toThrow();
      // A proper prefix of a valid hash is never a different, silently accepted recipe.
      expect(isDecodeError(result), `prefix length ${n} must be a HashDecodeError`).toBe(true);
    }
    expect(isDecodeError(decodeHash(hash))).toBe(false);
  }

  it('every proper prefix of a self-contained hash is a HashDecodeError', () => {
    checkEveryPrefix(selfContainedHash(customRecipe('prefix-test-é')));
  });

  it('every proper prefix of each short code is a HashDecodeError', () => {
    for (const preset of builtInPresets) checkEveryPrefix(`p1.${preset.id}.${preset.version}`);
  });

  it('classifies prefix cuts as truncated where the cut is detectable', () => {
    const hash = selfContainedHash(customRecipe('prefix-reasons'));
    const reasons = new Set<string>();
    for (let n = 1; n < hash.length; n++) {
      const r = decodeHash(hash.slice(0, n));
      if (isDecodeError(r)) reasons.add(r.reason);
    }
    expect(reasons.has('truncated')).toBe(true);
    expect(reasons.has('unknown-version')).toBe(false);
    for (const n of [1, 2, 3]) expect(decodeHash(hash.slice(0, n))).toMatchObject({ reason: 'truncated' });
    // Cutting inside the JSON on a base64 boundary leaves an open object.
    expect(decodeHash(hash.slice(0, 3 + 20 * 4))).toMatchObject({ reason: 'truncated' });
  });
});
