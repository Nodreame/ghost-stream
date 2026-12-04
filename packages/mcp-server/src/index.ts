#!/usr/bin/env node
/**
 * Recipient MCP server entry (`ghost-stream-mcp`, stdio; Requirement 23).
 *
 * Exposes exactly three read-only tools, `inspect_public_recipe`, `graft_from_recipe` and
 * `verify_sanitization`, so a maintainer in Kiro IDE can audit a received ghost pack without raw customer
 * media, file names or CDN URLs ever entering the model context. The tool logic is in `tools.ts`; this
 * file only adapts it to the MCP protocol.
 *
 * Why the low-level `Server` and not `McpServer`: `McpServer.registerTool` needs `zod` schemas, and this
 * package may import only `@ghost-stream/core` and `@modelcontextprotocol/sdk` (Requirement 23.7), so
 * `zod` (a peer dependency of the SDK) is not available to it. Input schemas are plain JSON Schema and
 * the arguments are validated by the tool functions.
 *
 * stdout carries only MCP protocol messages. Diagnostics go to stderr and never include paths or content.
 */
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { capResponse } from './limits.js';
import { TOOL_DEFINITIONS } from './tools.js';
import type { ToolContext, ToolResult } from './tools.js';

export const MCP_SERVER_VERSION = '0.1.0';
export const MCP_SERVER_NAME = 'ghost-stream';

export { MAX_RESPONSE_BYTES, capResponse } from './limits.js';
export { TOOL_DEFINITIONS } from './tools.js';
export type { ToolContext, ToolError, ToolResult } from './tools.js';

const INSTRUCTIONS =
  'Recipient-side Ghost Stream auditing. Tools read only public recipes and Repro Pack ZIPs, regenerate the ghost stream from the ' +
  'public donor, and report a Media Provenance Report. They never return media bytes, file names or URLs from outside the pack allowlist.';

/** The MCP tool result for `result`, capped at 64 KiB and never throwing. */
export function toCallToolResult(result: ToolResult): { content: Array<{ type: 'text'; text: string }>; isError?: true } {
  if (result.ok) {
    return { content: [{ type: 'text', text: capResponse(result.data).text }] };
  }
  const body: Record<string, unknown> = { ok: false, error: { ...result.error } };
  return { content: [{ type: 'text', text: capResponse(body).text }], isError: true };
}

/** Run one tool by name. Unknown names and unexpected failures become typed error results. */
export function callTool(name: string, args: unknown, ctx: ToolContext = {}): ReturnType<typeof toCallToolResult> {
  const tool = TOOL_DEFINITIONS.find((t) => t.name === name);
  if (tool === undefined) {
    return toCallToolResult({ ok: false, error: { kind: 'UnknownToolError', message: 'No such tool. See tools/list.' } });
  }
  try {
    return toCallToolResult(tool.run(args, ctx));
  } catch (e) {
    // Tools return typed errors and are not expected to throw. Log the error class only: the message
    // could contain a path.
    process.stderr.write(`ghost-stream-mcp: unexpected ${e instanceof Error ? e.name : 'failure'} in a tool\n`);
    return toCallToolResult({ ok: false, error: { kind: 'InternalError', message: 'The tool failed unexpectedly.' } });
  }
}

/** Build the MCP server without connecting a transport, so tests can attach an in-memory one. */
export function createServer(ctx: ToolContext = {}): Server {
  const server = new Server(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: TOOL_DEFINITIONS.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties }, ...(t.inputSchema.required ? { required: [...t.inputSchema.required] } : {}) },
      annotations: { ...t.annotations },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, (request) =>
    callTool(request.params.name, request.params.arguments, ctx),
  );
  return server;
}

/** Serve over stdio until the client disconnects. */
export async function main(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

/** True when this module is the process entry point (not when it is imported by a test). */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((e: unknown) => {
    process.stderr.write(`ghost-stream-mcp: failed to start (${e instanceof Error ? e.name : 'error'})\n`);
    process.exit(1);
  });
}
