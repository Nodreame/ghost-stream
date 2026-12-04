import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkDeterminism, diffHashes, formatDiff, hashTree, listFiles } from './check-donors-determinism.mjs';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gs-det-test-'));
}

test('hashTree is recursive, sorted and content-sensitive', () => {
  const dir = tmpDir();
  try {
    fs.mkdirSync(path.join(dir, 'b'));
    fs.writeFileSync(path.join(dir, 'b', 'x.bin'), 'one');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two');
    assert.deepEqual(listFiles(dir), ['a.txt', 'b/x.bin']);
    const h1 = hashTree(dir);
    assert.deepEqual([...h1.keys()], ['a.txt', 'b/x.bin']);
    fs.writeFileSync(path.join(dir, 'b', 'x.bin'), 'ONE');
    const diffs = diffHashes(h1, hashTree(dir));
    assert.deepEqual(diffs.map((d) => d.file), ['b/x.bin']);
    assert.match(formatDiff('run1', 'run2', diffs), /b\/x\.bin/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('diffHashes reports added and removed files', () => {
  const a = new Map([['f', '1']]);
  const b = new Map([['g', '1']]);
  assert.deepEqual(diffHashes(a, b), [
    { file: 'f', a: '1', b: undefined },
    { file: 'g', a: undefined, b: '1' },
  ]);
  assert.deepEqual(diffHashes(a, new Map(a)), []);
});

test('checkDeterminism passes for a deterministic builder and leaves assets untouched', () => {
  const dir = tmpDir();
  const assets = path.join(dir, 'assets');
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(assets, 'manifest.json'), 'stable');
  try {
    const result = checkDeterminism({
      assetsDir: assets,
      build: () => fs.writeFileSync(path.join(assets, 'manifest.json'), 'stable'),
    });
    assert.equal(result.ok, true);
    assert.equal(fs.readFileSync(path.join(assets, 'manifest.json'), 'utf8'), 'stable');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkDeterminism detects a nondeterministic builder and restores the original bytes', () => {
  const dir = tmpDir();
  const assets = path.join(dir, 'assets');
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(assets, 'manifest.json'), 'original');
  let n = 0;
  try {
    const result = checkDeterminism({
      assetsDir: assets,
      build: () => fs.writeFileSync(path.join(assets, 'manifest.json'), `run-${n++}`),
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.runDiff.map((d) => d.file), ['manifest.json']);
    assert.equal(result.restored, true);
    assert.equal(fs.readFileSync(path.join(assets, 'manifest.json'), 'utf8'), 'original');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkDeterminism flags a stable build that differs from the pre-existing assets', () => {
  const dir = tmpDir();
  const assets = path.join(dir, 'assets');
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(assets, 'a.bin'), 'old');
  try {
    const result = checkDeterminism({
      assetsDir: assets,
      build: () => fs.writeFileSync(path.join(assets, 'a.bin'), 'new'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.runDiff.length, 0);
    assert.deepEqual(result.baselineDiff.map((d) => d.file), ['a.bin']);
    assert.equal(fs.readFileSync(path.join(assets, 'a.bin'), 'utf8'), 'old');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
