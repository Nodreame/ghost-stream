/**
 * Input path validation and reading for the recipient MCP server (Requirement 23.5).
 *
 * Rules, applied in this order:
 *  1. The argument is a non-empty string without NUL and within {@link MAX_PATH_CHARS}.
 *  2. The extension is `.zip` or `.json` (case-insensitive) and allowed for the tool. This is decided from
 *     the string alone, before the file system is touched, so a rejected path reveals nothing about disk.
 *  3. The path is resolved with `realpath`, so symlinks are followed. The real target must carry an
 *     allowed extension too, which stops `pack.zip -> /etc/hosts` style links from reading other files.
 *  4. The target is a regular file (not a directory, device or FIFO) of at most {@link MAX_INPUT_FILE_BYTES}.
 *
 * Errors name a category only. They never echo the path, its file name, a directory, or file content.
 * Every function returns a `Result` and never throws.
 */
import { closeSync, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { MAX_INPUT_FILE_BYTES, MAX_PATH_CHARS } from './limits.js';

export type AllowedExtension = '.zip' | '.json';

export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

/** The path argument is missing, not a string, empty, too long or contains NUL. */
export interface InvalidPathError {
  readonly kind: 'InvalidPathError';
  readonly message: string;
}

/** The path does not end in an allowed extension (Requirement 23.5). */
export interface UnsupportedPathError {
  readonly kind: 'UnsupportedPathError';
  readonly message: string;
}

/** The file could not be used. `reason` is a category; the path is never echoed. */
export interface InputFileError {
  readonly kind: 'InputFileError';
  readonly reason: 'not-found' | 'not-a-file' | 'too-large' | 'unreadable';
  readonly message: string;
}

export type PathError = InvalidPathError | UnsupportedPathError | InputFileError;

export interface ReadInputOptions {
  /** Extensions the calling tool accepts. */
  readonly allowed: readonly AllowedExtension[];
  /** Base directory for relative paths. Default: `process.cwd()`. */
  readonly cwd?: string;
}

export interface InputFile {
  readonly extension: AllowedExtension;
  readonly bytes: Uint8Array;
}

const unsupported = (allowed: readonly AllowedExtension[]): UnsupportedPathError => ({
  kind: 'UnsupportedPathError',
  message: `Only ${allowed.join(' or ')} files are accepted.`,
});

/** The allowed extension of `path`, compared case-insensitively, or `undefined`. */
function allowedExtension(path: string, allowed: readonly AllowedExtension[]): AllowedExtension | undefined {
  const ext = extname(path).toLowerCase();
  return allowed.find((a) => a === ext);
}

/** Check a path argument without touching the file system. */
export function checkPathArgument(
  path: unknown,
  allowed: readonly AllowedExtension[],
): Result<AllowedExtension, InvalidPathError | UnsupportedPathError> {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH_CHARS || path.includes('\0')) {
    return { ok: false, error: { kind: 'InvalidPathError', message: 'The path argument must be a non-empty string.' } };
  }
  const ext = allowedExtension(path, allowed);
  if (ext === undefined) return { ok: false, error: unsupported(allowed) };
  return { ok: true, value: ext };
}

/** Validate `path` and read the file it names. See the module comment for the rules. */
export function readInputFile(path: unknown, options: ReadInputOptions): Result<InputFile, PathError> {
  const checked = checkPathArgument(path, options.allowed);
  if (!checked.ok) return checked;
  const fileError = (reason: InputFileError['reason'], message: string): Result<never, InputFileError> => ({
    ok: false,
    error: { kind: 'InputFileError', reason, message },
  });

  let real: string;
  try {
    real = realpathSync(resolve(options.cwd ?? process.cwd(), path as string));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? fileError('not-found', 'The file does not exist.')
      : fileError('unreadable', 'The file cannot be read.');
  }
  // The real target must be allowed as well, so a symlink cannot point a .zip name at another file type.
  const realExt = allowedExtension(real, options.allowed);
  if (realExt === undefined) return { ok: false, error: unsupported(options.allowed) };

  let fd: number | undefined;
  try {
    fd = openSync(real, 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile()) return fileError('not-a-file', 'The path is not a regular file.');
    if (stat.size > MAX_INPUT_FILE_BYTES) {
      return fileError('too-large', `The file is larger than the ${MAX_INPUT_FILE_BYTES / (1024 * 1024)} MiB input limit.`);
    }
    const buf = readFileSync(fd);
    if (buf.length > MAX_INPUT_FILE_BYTES) {
      return fileError('too-large', `The file is larger than the ${MAX_INPUT_FILE_BYTES / (1024 * 1024)} MiB input limit.`);
    }
    // Copy out of Node's shared Buffer pool.
    const bytes = new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    return { ok: true, value: { extension: realExt, bytes } };
  } catch {
    return fileError('unreadable', 'The file cannot be read.');
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Nothing useful to do; the bytes are already read or the read already failed.
      }
    }
  }
}
