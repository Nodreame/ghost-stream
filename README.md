# Ghost Stream

> **Privacy-Preserving HLS/fMP4 Timeline Fault Reproducer** — built for **Kiroween 2026 (`Frankenstein` Category)**.

Customers often cannot share confidential enterprise videos with player vendors or open-source maintainers when reporting HLS playback bugs. **Ghost Stream** extracts the exact structural timeline fault from a local fMP4 HLS stream (zero cloud upload) and grafts it onto a clean, public, synthetic blue-slate H.264/AAC donor stream — enabling deterministic blind replay, single-variable patch verification, and verifiable Media Provenance.

## Architecture
- `packages/core` — Pure TypeScript ISO-BMFF & HLS dual-timeline parser, cross-timescale rational grafter, Media Provenance verifier, offline ZIP packager, and `fast-check` PBT suite.
- `packages/donors` — Reproducible synthetic H.264/AAC blue-slate donor templates and confidential-meeting demo fixtures with SHA-256 manifests.
- `packages/web` — Obsidian Forensic Workbench with dual pinned `hls.js` runtimes (`v1.6.13` & `v1.7.4`), virtual-FS loader (zero outbound CDN requests), blind replay comparator, and URL Hash / Offline ZIP / GitHub Issue exporters.
- `packages/mcp-server` — Lightweight stdio MCP server for maintainers to audit received ghost packs directly inside Kiro IDE.

## Quick Start
```bash
pnpm install
pnpm donors:build
pnpm test:pbt
pnpm dev
```

## License
MIT — see [LICENSE](./LICENSE).
