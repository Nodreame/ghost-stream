# Ghost Stream

> **Privacy-Preserving HLS/fMP4 Timeline Fault Reproducer** — built for **Kiroween 2026 (`Frankenstein` Category)**.

- **Live Workbench (GitHub Pages, 0 setup / 0 outbound requests):** https://nodreame.github.io/ghost-stream/
- **Kiroween 2026 Devpost Submission Write-Up:** [docs/DEVPOST_SUBMISSION.md](./docs/DEVPOST_SUBMISSION.md)
- **Kiro Spec / Steering / Hooks / MCP Config:** [`.kiro/`](./.kiro)

Customers often cannot share confidential enterprise videos with player vendors or open-source maintainers when reporting HLS playback bugs. **Ghost Stream** extracts the exact structural timeline fault from a local fMP4 HLS stream (zero cloud upload) and grafts it onto a clean, public, synthetic blue-slate H.264/AAC donor stream. Recipients can blind-replay the result, audit its Media Provenance, and test single-variable candidate patches.

The generator accepts only a versioned public recipe and a public donor template. It never receives customer `mdat` bytes, file names, CDN URLs or private metadata boxes.

## Monorepo layout (`pnpm` workspaces)
- `packages/core` (`@ghost-stream/core`): zero-DOM TypeScript library with the ISO-BMFF parser/rewriter, HLS playlist parser/generator, rational cross-timescale grafter, Media Provenance verifier, `fflate` offline ZIP packager, and the `fast-check` property-based test suite.
- `packages/donors` (`@ghost-stream/donors`): deterministic `ffmpeg` build script (`python3` + Pillow), the generated public donor assets (`donor-video-2s`, `donor-av-beat`, `sample-confidential-board`) and `assets/manifest.json` with SHA-256 hashes.
- `packages/web` (`@ghost-stream/web`): React 19 + Vite + Tailwind CSS workbench with two pinned `hls.js` runtimes (`1.6.13` and `1.7.4`), a virtual-file-system loader, and `requestVideoFrameCallback` telemetry.
- `packages/mcp-server` (`@ghost-stream/mcp-server`): stdio MCP server for maintainers to audit a received ghost pack from Kiro IDE.

## The five fault experiments
1. **F1, TFDT clock jump without `EXT-X-DISCONTINUITY`.** A `+1.25s` forward `tfdt` jump on segment 2. The single-variable patch inserts `#EXT-X-DISCONTINUITY`.
2. **F2, phantom `EXT-X-GAP`.** A segment that exists is tagged `#EXT-X-GAP`. The patch removes the tag. A genuinely missing segment is the counter-example.
3. **F3, A/V track offset and drift.** A fixed offset or progressive drift between video and audio on the dual-track donor.
4. **F4, `EXTINF` versus media duration divergence.** Cold-seek and warm-seek segment selection compared against pre-parse and post-parse bounds.
5. **F5, absorbed large jump and version boundary.** A `+30.0s` jump normalized by `initPTS`, and a `+2.00s` jump that `hls.js` `1.6.13` and `1.7.4` may treat differently. This is the negative control for F1.

Reports keep three evidence layers apart: `structural` (container and playlist), `player` (`hls.js` events and buffers) and `observable` (presented frame and audio onset). A fault counts as reproduced only when it is observed in real playback in the browser.

## Commands
Requires Node >= 20 and `pnpm`.

```bash
pnpm install
pnpm test              # every workspace package's tests
pnpm test:pbt          # the Core property-based suite (P1-P6)
pnpm build             # builds all packages (the web build outputs packages/web/dist)
pnpm dev               # Vite dev server for the workbench
pnpm donors:build      # regenerate the donor assets (needs ffmpeg, python3 and Pillow)
pnpm verify:donors     # build the donors twice and compare SHA-256 of every file
pnpm verify:kiroween   # check the submission requirements
```

`pnpm verify:donors` restores `packages/donors/assets` to its previous bytes if a run changed them. `pnpm test:scripts` runs the self-test of that check.

## Register the MCP server in Kiro
Build first (`pnpm build`), then create `.kiro/settings/mcp.json`:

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

The three tools are read-only. See [packages/mcp-server/README.md](./packages/mcp-server/README.md).

## Offline and privacy
- The web build is fully static (`packages/web/dist`). There is no backend, no paid cloud API and no API key.
- Playlists, init segments and media segments are served to `hls.js` from an in-memory virtual file map. A missing referenced file fails locally with a diagnostic and is never fetched from a remote URL.
- There is no `ffmpeg.wasm` dependency. `ffmpeg` is used only by `pnpm donors:build` to produce the public donor assets.
- Observations from the original stream go to the comparator only, never to the generator.

## Media Provenance
The audit output is a **Media Provenance Report**. It checks that output `mdat` payloads match the public donor manifest SHA-256 byte for byte, that playlists, init segments and logs regenerate from an allowlist, and it lists the public timing disclosure made before export. It is not a cryptographic proof against timing side channels.

## License
MIT — see [LICENSE](./LICENSE).
