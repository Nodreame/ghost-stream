# Ghost Stream — Technical Standards

## Monorepo Layout (`pnpm` workspaces)
- `packages/core` (`@ghost-stream/core`): Zero-DOM pure TypeScript library — ISO-BMFF parser/rewriter, HLS M3U8 parser/generator, rational cross-timescale grafter, Media Provenance verifier, `fflate` offline ZIP packager, and `fast-check` PBT suite.
- `packages/donors` (`@ghost-stream/donors`): Deterministic `ffmpeg` build script + generated public donor assets (`donor-video-2s`, `donor-av-beat`, `sample-confidential-board`) + `assets/manifest.json` with SHA-256 hashes.
- `packages/web` (`@ghost-stream/web`): React 19 + Vite + TypeScript + Tailwind CSS Obsidian Forensic Workbench with dual pinned `hls.js` runtimes (`1.6.13` and `1.7.4`), custom virtual-FS loader, and `requestVideoFrameCallback` telemetry.
- `packages/mcp-server` (`@ghost-stream/mcp-server`): Thin stdio MCP server exposing public recipe auditing and donor provenance verification to Kiro IDE.

## Tooling & Testing
- Runtime: Node >= 20, TypeScript `strict: true`, ESM (`"type": "module"`).
- Unit & Property-Based Testing: `vitest` + `fast-check` (`pnpm test:pbt`).
- Binary parsing: Pure TypeScript `DataView` + `BigInt` (zero `ffmpeg.wasm` runtime dependency).
- ZIP packaging: `fflate` (browser-native, synchronous/deterministic with fixed mtime).
- Offline deployment: 100% static build (`packages/web/dist`), zero backend servers, zero paid cloud API keys, runnable through 2027-01-30.
