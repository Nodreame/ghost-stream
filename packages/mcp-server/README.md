# @ghost-stream/mcp-server

Recipient-side stdio MCP server for Ghost Stream (Requirement 23). It lets a maintainer in Kiro IDE audit a received ghost pack without raw customer media, file names or CDN URLs entering the model context.

The server exposes exactly three read-only tools. It reads public recipes and Repro Pack ZIPs, regenerates the ghost stream from the public donor, and reports a **Media Provenance Report**. That report is not a cryptographic proof against timing side channels.

It imports only `@ghost-stream/core` and `@modelcontextprotocol/sdk` for its logic. It uses the SDK's low-level `Server` with plain JSON Schema input schemas, because `McpServer.registerTool` needs `zod`, which this package may not import.

## Tools

All tools carry `readOnlyHint: true` and `openWorldHint: false`. A tool failure is returned as an MCP result with `isError: true` and a JSON body `{ "ok": false, "error": { "kind", "message", ... } }`. Tools never throw and never return stack traces or absolute paths.

### `inspect_public_recipe`

Input: exactly one of

| Argument | Meaning |
| --- | --- |
| `path` | Path to a Repro Pack `.zip` or a recipe `.json` file |
| `recipe_json` | Inline recipe JSON text (at most 1 MiB) |
| `hash` | URL hash code such as `p1.f1-tfdt-jump.1.0.0` or `r1.<payload>`, with or without `#` |

Returns `source`, `faultExperiment`, the normalized `recipe` (rationals as `num/den` strings, ticks as decimal strings), the `publicTimingDisclosure` items, and `counts`. For a pack it also returns `pack`: file count, per-file path, size and SHA-256, runtime bundle summary, and only the experiment IDs and counts of the sender expectation (never its text).

```json
{ "name": "inspect_public_recipe", "arguments": { "hash": "p1.f1-tfdt-jump.1.0.0" } }
{ "name": "inspect_public_recipe", "arguments": { "path": "received/repro-pack.zip" } }
```

### `graft_from_recipe`

Input: exactly one of `path`, `recipe_json`, `hash` (as above), plus optional `donor_id` and `include_playlist`.

`donor_id` must equal the recipe `donorId`. A different, unknown or sample ID is rejected (`DonorMismatchError` or `UnknownDonorError`) and never substituted. `include_playlist: true` adds the regenerated playlist text.

Returns `files` (playlist, init, each segment, with `bytes`, `sha256`, and for segments the `mdatSha256` next to the donor manifest's `expectedMdatSha256` and `mdatMatchesDonorManifest`), omitted segments flagged `omitted: true`, `counts`, `allMdatMatchDonorManifest` and `baseShift`. It never returns media bytes.

```json
{ "name": "graft_from_recipe", "arguments": { "hash": "p1.f2-missing-segment.1.0.0", "donor_id": "donor-video-2s" } }
```

### `verify_sanitization`

Input: `pack_path`, a `.zip` Repro Pack (`.json` is rejected here).

Extracts the pack through Core's allowlist, loads the public donor named by the recipe, and runs `verifyProvenance` on the broken side and on the regenerated patched side, each with `launcher.html`. Returns `title: "Media Provenance Report"`, `overall`, both reports (`checks`, `failures`, `baseShift`, `publicTimingDisclosure`, `statement`), `patchedSide`, and the sender's own `embeddedReportOverall` for comparison. The reports are recomputed here and are the evidence.

```json
{ "name": "verify_sanitization", "arguments": { "pack_path": "received/repro-pack.zip" } }
```

## Limits and safety rules

- **Paths (23.5).** Only `.zip` and `.json` (case-insensitive), decided from the string before the file system is touched. The real path after symlink resolution must also end in an allowed extension. Directories, devices and FIFOs are rejected. Files over **64 MiB** are rejected (`InputFileError`, `too-large`). Recipe files and inline recipes are limited to **1 MiB**.
- **ZIP bomb guard.** Before inflating, the central directory is checked: at most 4096 entries and 256 MiB declared unpacked size. ZIP64 archives are rejected.
- **Allowlist failures (23.5).** A pack that fails `extractPack` returns `PackRejectedError` with a `reason` category (`entry-outside-allowlist`, `integrity-check-failed`, `archive-unreadable`, and the ZIP guard reasons). The offending entry name and content are never echoed. An `entry` is included only when it is one of the fixed allowlisted pack paths.
- **No echo of foreign text.** Recipe validation errors name a field only from the fixed recipe vocabulary. `recipeVersion` and `donorId` appear in responses only when they look like identifiers. Pack paths appear only when they match the fixed pack layout or a plain `runtime/` path.
- **64 KiB cap (23.6).** Every response, errors included, is at most 65 536 UTF-8 bytes of compact JSON. If a response is larger, the largest array (or, failing that, the longest string) is halved repeatedly until it fits. The response then has `"truncated": true` and `truncation.omitted` listing each shortened path and the number of items or characters removed. Truncation is deterministic.
- **stdout** carries only MCP protocol messages. Diagnostics go to stderr and contain no paths or content.
- Relative `path` values resolve against the server's working directory.

## Kiro IDE registration

Build first (`dist/` is not committed):

```sh
pnpm --filter @ghost-stream/mcp-server build
```

Register the server in `.kiro/settings/mcp.json`:

```json
{
  "mcpServers": {
    "ghost-stream": {
      "command": "node",
      "args": ["packages/mcp-server/dist/index.js"],
      "env": {},
      "disabled": false,
      "autoApprove": ["inspect_public_recipe", "verify_sanitization", "graft_from_recipe"]
    }
  }
}
```

All three tools are read-only: they never write files, never open a network connection, and return only allowlisted fields, so auto-approving them does not widen what the model can see or change. Kiro documents only `${ENV_VAR}` expansion in this file, not a workspace-folder variable, and does not state the working directory of a server process. The relative `args` entry therefore assumes Kiro starts the server in the workspace root. If your Kiro build starts it elsewhere, replace it with the absolute path of `packages/mcp-server/dist/index.js`.

## Development

```sh
pnpm --filter @ghost-stream/mcp-server typecheck
pnpm --filter @ghost-stream/mcp-server test
pnpm --filter @ghost-stream/mcp-server build
```

`createServer()` in `src/index.ts` builds the server without a transport so tests can attach an in-memory one. Tool logic lives in `src/tools.ts`, the response cap in `src/limits.ts`, path rules in `src/paths.ts`, and donor loading in `src/donors.ts`.
