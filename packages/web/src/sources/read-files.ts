/**
 * Reads local files into memory (task 16.2; Requirement 18.3).
 *
 * Accepted inputs:
 *  - `Array<{ path, bytes }>`: already-read files (tests, programmatic use).
 *  - `File[]` / `FileList`: from `<input type="file" webkitdirectory>`; the path is
 *    `webkitRelativePath` (falling back to `name`).
 *  - `DataTransfer`: from a drop. Folders are walked with `DataTransferItem.webkitGetAsEntry()`;
 *    where that is unavailable the plain `files` list is used.
 *
 * Bytes come only from `File.arrayBuffer()` on files the user selected. There is no `fetch`, `XHR`,
 * `sendBeacon`, `FormData`, or upload of any kind in this module.
 *
 * A `DataTransfer` is only valid during the event that produced it, so every public entry point
 * snapshots its input synchronously, before its first `await`.
 */
import type { DroppedFile, SourceError } from './types';

export type DroppedInput =
  | ReadonlyArray<DroppedFile>
  | ReadonlyArray<File>
  | FileList
  | DataTransfer;

/** Guards against symlink-style loops and absurd nesting while walking dropped directories. */
const MAX_DIRECTORY_DEPTH = 32;

type Snapshot =
  | { readonly kind: 'plain'; readonly files: ReadonlyArray<DroppedFile> }
  | { readonly kind: 'files'; readonly files: ReadonlyArray<File> }
  | { readonly kind: 'entries'; readonly entries: ReadonlyArray<FileSystemEntry> };

function isDataTransfer(input: DroppedInput): input is DataTransfer {
  return !Array.isArray(input) && typeof (input as DataTransfer).items === 'object' && 'files' in input;
}

function isDroppedFile(value: DroppedFile | File): value is DroppedFile {
  return 'bytes' in value && 'path' in value;
}

/** Synchronous part: copies everything that would be invalid after the event returns. */
function snapshot(input: DroppedInput): Snapshot {
  if (isDataTransfer(input)) {
    const entries: FileSystemEntry[] = [];
    const items = Array.from(input.items ?? []);
    for (const item of items) {
      if (item.kind !== 'file' || typeof item.webkitGetAsEntry !== 'function') continue;
      const entry = item.webkitGetAsEntry();
      if (entry !== null) entries.push(entry);
    }
    if (entries.length > 0) return { kind: 'entries', entries };
    return { kind: 'files', files: Array.from(input.files ?? []) };
  }
  const list = Array.from(input as ArrayLike<DroppedFile | File>);
  if (list.length > 0 && list.every(isDroppedFile)) return { kind: 'plain', files: list };
  return { kind: 'files', files: list.filter((f): f is File => !isDroppedFile(f)) };
}

async function readFile(file: File, path: string): Promise<DroppedFile> {
  return { path, bytes: new Uint8Array(await file.arrayBuffer()) };
}

function entryFile(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

function entryBatch(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

async function walk(entry: FileSystemEntry, prefix: string, depth: number, out: DroppedFile[]): Promise<void> {
  const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
  if (entry.isFile) {
    out.push(await readFile(await entryFile(entry as FileSystemFileEntry), path));
    return;
  }
  if (!entry.isDirectory || depth >= MAX_DIRECTORY_DEPTH) return;
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  // `readEntries` returns at most one batch at a time; an empty batch ends the directory.
  for (;;) {
    const batch = await entryBatch(reader);
    if (batch.length === 0) break;
    for (const child of batch) await walk(child, path, depth + 1, out);
  }
}

/** Reads every file of `input` into memory. Returns a typed error instead of throwing. */
export async function readDroppedInput(input: DroppedInput): Promise<DroppedFile[] | SourceError> {
  const snap = snapshot(input); // synchronous: must run before any await
  try {
    if (snap.kind === 'plain') return [...snap.files];
    if (snap.kind === 'files') {
      return await Promise.all(snap.files.map((f) => readFile(f, f.webkitRelativePath || f.name)));
    }
    const out: DroppedFile[] = [];
    for (const entry of snap.entries) await walk(entry, '', 0, out);
    return out;
  } catch {
    return { kind: 'read-failed' };
  }
}
