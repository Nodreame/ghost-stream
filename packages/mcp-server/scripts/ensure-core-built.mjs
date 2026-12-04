// Builds @ghost-stream/core when its dist is missing, so `pnpm --filter @ghost-stream/mcp-server <script>`
// works from a clean checkout. The MCP server consumes Core only through its built public API.
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const coreEntry = fileURLToPath(new URL('../../core/dist/index.js', import.meta.url));
const coreTypes = fileURLToPath(new URL('../../core/dist/index.d.ts', import.meta.url));

if (existsSync(coreEntry) && existsSync(coreTypes)) process.exit(0);

console.log('[mcp-server] @ghost-stream/core dist missing; building it first...');
const result = spawnSync('pnpm', ['--filter', '@ghost-stream/core', 'build'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
process.exit(result.status ?? 1);
