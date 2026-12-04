#!/usr/bin/env node
/**
 * Donor determinism guard (task 20.2, Requirements 30.4-30.7).
 *
 * Runs `pnpm donors:build` twice and SHA-256 hashes every file under
 * packages/donors/assets (recursive, sorted, `manifest.json` included).
 * Fails with a nonzero exit code when run 1 differs from run 2, or when the
 * regenerated assets differ from the assets that existed before the check.
 *
 * The build rewrites the tracked assets in place. The assets are backed up
 * into a temp directory first and restored afterwards if a run changed them,
 * so the working tree is left as it was found.
 *
 * Usage: node scripts/check-donors-determinism.mjs
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..');
export const ASSETS_DIR = path.join(REPO_ROOT, 'packages', 'donors', 'assets');

export function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Recursively list files under `dir` as sorted POSIX-style relative paths. */
export function listFiles(dir) {
  const out = [];
  const walk = (current, prefix) => {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(current, e.name), rel);
      else if (e.isFile()) out.push(rel);
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out.sort();
}

/** Map of relative path -> SHA-256 hex for every file under `dir`. */
export function hashTree(dir) {
  const map = new Map();
  for (const rel of listFiles(dir)) map.set(rel, sha256File(path.join(dir, rel)));
  return map;
}

/**
 * Differences between two hash maps. Each entry is `{ file, a, b }` where a missing side is
 * `undefined`. The result is sorted by file name.
 */
export function diffHashes(a, b) {
  const files = [...new Set([...a.keys(), ...b.keys()])].sort();
  const diffs = [];
  for (const file of files) {
    if (a.get(file) !== b.get(file)) diffs.push({ file, a: a.get(file), b: b.get(file) });
  }
  return diffs;
}

const short = (h) => (h === undefined ? '(missing)' : h.slice(0, 16));

export function formatDiff(labelA, labelB, diffs) {
  if (diffs.length === 0) return `${labelA} == ${labelB}: identical`;
  const lines = [`${labelA} != ${labelB}: ${diffs.length} file(s) differ`];
  for (const d of diffs) {
    lines.push(`  ${d.file}`, `    ${labelA}: ${short(d.a)}`, `    ${labelB}: ${short(d.b)}`);
  }
  return lines.join('\n');
}

export function formatTable(hashes) {
  const w = Math.max(...[...hashes.keys()].map((k) => k.length), 4);
  const lines = [`${'file'.padEnd(w)}  sha256`];
  for (const [file, h] of hashes) lines.push(`${file.padEnd(w)}  ${h}`);
  return lines.join('\n');
}

function runBuild() {
  const res = spawnSync('pnpm', ['donors:build'], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  if (res.error || res.status !== 0) {
    const detail = res.error ? String(res.error.message ?? res.error) : `exit ${res.status}\n${res.stderr ?? ''}`;
    throw new Error(`pnpm donors:build failed: ${detail}`);
  }
}

/**
 * Run the determinism check. `build` and `assetsDir` are injectable so tests can use a fake builder.
 * Returns `{ ok, baseline, run1, run2, runDiff, baselineDiff, restored }`.
 */
export function checkDeterminism({ build = runBuild, assetsDir = ASSETS_DIR } = {}) {
  const backup = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-stream-donors-'));
  const backupAssets = path.join(backup, 'assets');
  const hadAssets = fs.existsSync(assetsDir);
  if (hadAssets) fs.cpSync(assetsDir, backupAssets, { recursive: true, preserveTimestamps: true });
  const baseline = hashTree(assetsDir);
  let restored = false;
  try {
    build();
    const run1 = hashTree(assetsDir);
    build();
    const run2 = hashTree(assetsDir);
    const runDiff = diffHashes(run1, run2);
    const baselineDiff = diffHashes(baseline, run2);
    if (baselineDiff.length > 0 || diffHashes(baseline, run1).length > 0) {
      fs.rmSync(assetsDir, { recursive: true, force: true });
      if (hadAssets) fs.cpSync(backupAssets, assetsDir, { recursive: true, preserveTimestamps: true });
      restored = true;
    }
    return { ok: runDiff.length === 0 && baselineDiff.length === 0, baseline, run1, run2, runDiff, baselineDiff, restored };
  } catch (err) {
    fs.rmSync(assetsDir, { recursive: true, force: true });
    if (hadAssets) fs.cpSync(backupAssets, assetsDir, { recursive: true, preserveTimestamps: true });
    throw err;
  } finally {
    fs.rmSync(backup, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let result;
  try {
    result = checkDeterminism();
  } catch (err) {
    console.error(`Donor determinism check could not run: ${String(err.message ?? err)}`);
    process.exit(2);
  }
  const out = [
    formatDiff('run1', 'run2', result.runDiff),
    formatDiff('existing', 'run2', result.baselineDiff),
  ];
  if (result.restored) out.push('Assets differed from the pre-existing bytes; the original files were restored.');
  if (result.ok) {
    console.log(formatTable(result.run2));
    console.log('');
    console.log(out.join('\n'));
    console.log('Donor determinism check passed.');
    process.exit(0);
  }
  console.error(out.join('\n'));
  console.error('Donor determinism check FAILED.');
  process.exit(1);
}
