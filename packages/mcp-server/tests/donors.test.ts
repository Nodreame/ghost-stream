import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDonor, loadDonorTemplates, resolveDonorsDir, DONORS_DIR_ENV } from '../src/donors.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(HERE, '../src');
const ASSETS_DIR = resolve(HERE, '../../donors/assets');

const tempDirs: string[] = [];
function copyAssets(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ghost-stream-donors-'));
  tempDirs.push(dir);
  cpSync(ASSETS_DIR, dir, { recursive: true });
  return dir;
}

afterEach(() => {
  delete process.env[DONORS_DIR_ENV];
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('loadDonorTemplates', () => {
  it('loads both public donors from the resolved @ghost-stream/donors package', () => {
    const result = loadDonorTemplates();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect([...result.value.keys()].sort()).toEqual(['donor-av-beat', 'donor-video-2s']);
    const video = result.value.get('donor-video-2s')!;
    expect(video.segments).toHaveLength(4);
    expect(video.hasAudio).toBe(false);
    expect(result.value.get('donor-av-beat')!.hasAudio).toBe(true);
  });

  it('honours the GHOST_STREAM_DONORS_DIR override', () => {
    const copy = copyAssets();
    process.env[DONORS_DIR_ENV] = copy;
    expect(resolveDonorsDir()).toEqual({ ok: true, value: copy });
    expect(loadDonorTemplates().ok).toBe(true);
  });

  it('never reads the samples section', () => {
    const copy = copyAssets();
    rmSync(join(copy, 'sample-confidential-board'), { recursive: true, force: true });
    const result = loadDonorTemplates(copy);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.has('sample-confidential-board')).toBe(false);
  });

  it('returns a DonorIntegrityError naming the file when a donor byte is flipped', () => {
    const copy = copyAssets();
    const file = join(copy, 'donor-video-2s', 's2.m4s');
    const bytes = readFileSync(file);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    writeFileSync(file, bytes);

    const result = loadDonorTemplates(copy);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ kind: 'DonorIntegrityError', file: 's2.m4s' });
  });

  it('returns typed errors instead of throwing for a missing directory', () => {
    const result = loadDonorTemplates(join(tmpdir(), 'ghost-stream-does-not-exist'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('DonorManifestError');
  });
});

describe('loadDonor', () => {
  it('loads a single public donor', () => {
    const result = loadDonor('donor-av-beat');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.id).toBe('donor-av-beat');
  });

  it.each(['sample-confidential-board', 'does-not-exist', 'constructor', '../donor-video-2s'])(
    'rejects %s as an unknown donor',
    (id) => {
      const result = loadDonor(id);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toEqual({ kind: 'UnknownDonorError', donorId: id });
    },
  );
});

describe('recipient-safe import boundary', () => {
  function listTsFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? listTsFiles(full) : full.endsWith('.ts') ? [full] : [];
    });
  }

  it('does not reference sender-only Core functions anywhere in src', () => {
    const files = listTsFiles(SRC_DIR);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/extractRecipe|buildParsedCustomerStream/);
    }
  });
});
