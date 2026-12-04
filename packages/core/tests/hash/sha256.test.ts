import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/hash/sha256.js';

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

describe('sha256 (pure TS)', () => {
  it('matches NIST vectors', () => {
    expect(sha256Hex(new Uint8Array(0))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex(ascii('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex(ascii('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
    expect(sha256Hex(new Uint8Array(1_000_000).fill(0x61))).toBe(
      'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    );
  });

  it('matches initSha256 values in the donor manifest', () => {
    const root = new URL('../../../donors/assets/', import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8')) as {
      donors: Record<string, { initSha256: string }>;
      samples: Record<string, { initSha256: string }>;
    };
    for (const group of [manifest.donors, manifest.samples]) {
      for (const [id, entry] of Object.entries(group)) {
        const init = new Uint8Array(readFileSync(new URL(`${id}/init.mp4`, root)));
        expect(sha256Hex(init)).toBe(entry.initSha256);
      }
    }
  });
});
