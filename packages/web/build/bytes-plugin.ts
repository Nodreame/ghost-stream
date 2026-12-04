import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, isAbsolute } from 'node:path';
import type { Plugin } from 'vite';

type ResolveContext = ThisParameterType<NonNullable<Extract<Plugin['resolveId'], Function>>>;

const isBare = (specifier: string): boolean =>
  !specifier.startsWith('.') && !specifier.startsWith('/') && !isAbsolute(specifier);

/**
 * Finds the real file on disk. Bare package specifiers use Node resolution so that Vite's dev
 * dependency optimizer (which would return a generated ESM wrapper) is bypassed. Other
 * specifiers go through Vite's resolver. In `vite build` the CommonJS plugin may answer with a
 * `\0<file>?commonjs-es-import` proxy id for UMD files such as hls.min.js, which is reduced to
 * the plain file path.
 */
async function resolveFile(
  ctx: ResolveContext,
  specifier: string,
  importer: string | undefined,
  options: { isEntry: boolean; attributes: Record<string, string> },
): Promise<string | null> {
  if (isBare(specifier)) {
    try {
      return createRequire(importer ?? `${process.cwd()}/index.js`).resolve(specifier);
    } catch {
      return null;
    }
  }
  const resolved = await ctx.resolve(specifier, importer, { ...options, skipSelf: true });
  if (resolved === null) return null;
  return (resolved.id.startsWith('\0') ? resolved.id.slice(1) : resolved.id).split('?')[0]!;
}

const BYTES_SUFFIX = '?bytes';
// Virtual module ids start with \0 so other plugins skip them; the `.js` tail stops Vite's JSON
// plugin from claiming a `manifest.json?bytes` import.
const VIRTUAL_PREFIX = '\0ghost-bytes:';
const VIRTUAL_TAIL = '.js';

/**
 * `import bytes from '<file>?bytes'` yields the file as a `Uint8Array`, embedded in the module as
 * base64. It works identically in `vite dev`, `vitest` and `vite build`, needs no `fetch`, and
 * keeps every asset same-origin (Requirements 19.6, 20.1). Pair it with dynamic `import()` or a
 * non-eager `import.meta.glob` so each file becomes its own lazy chunk.
 */
export function bytesPlugin(): Plugin {
  const files = new Map<string, string>();
  return {
    name: 'ghost-stream:bytes',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!source.endsWith(BYTES_SUFFIX)) return null;
      const specifier = source.slice(0, -BYTES_SUFFIX.length);
      const file = await resolveFile(this, specifier, importer, options);
      if (file === null) return null;
      // The id carries no directory, so it never contains `/node_modules/` (vitest would try to
      // externalize it) and build output file names do not leak absolute local paths.
      const digest = createHash('sha256').update(file).digest('hex').slice(0, 8);
      const id = `${VIRTUAL_PREFIX}${digest}-${basename(file)}${VIRTUAL_TAIL}`;
      files.set(id, file);
      return id;
    },
    async load(id) {
      const file = files.get(id);
      if (file === undefined) return null;
      this.addWatchFile(file);
      const base64 = (await readFile(file)).toString('base64');
      return [
        `const binary = atob(${JSON.stringify(base64)});`,
        'const bytes = new Uint8Array(binary.length);',
        'for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);',
        'export default bytes;',
      ].join('\n');
    },
  };
}
