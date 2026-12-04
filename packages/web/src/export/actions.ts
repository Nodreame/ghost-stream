/**
 * The three export actions (task 16.7; Requirements 15.3, 16.11, 16.12, 17.1, 17.2, 18.6, 18.10).
 *
 *   exportUrlHash          copy the shareable URL hash (`encodeRecipe`)
 *   exportZip              download the Repro_Pack ZIP (`buildPack` with the real pinned runtimes)
 *   exportIssueMarkdown    copy the GitHub issue Markdown (`renderIssueMarkdown`)
 *
 * Every function returns a typed result and never throws. Browser effects (download, clipboard, the
 * page location) come in through `ExportDeps`, so tests run the real logic with spies for the effects.
 *
 * ## What an export carries
 *
 * Only public values: the public recipe, Ghost_Stream_Output built from a public donor, a Media
 * Provenance Report, a Sender_Expectation of predictions from public structure, and the pinned player
 * runtimes. The functions take no customer media, file name or URL, and the file names they produce
 * are fixed vocabulary (`ghost-stream-<fault>-<preset>.zip`).
 *
 * ## The ZIP and the runtimes (Requirements 16.11, 16.12)
 *
 * `exportZip` loads the pinned runtime bytes FIRST. When they are unavailable it returns the typed
 * `runtime-not-bundled` refusal before it builds anything, so no ZIP bytes exist and nothing is
 * downloaded. A bundle that lacks one of the two expected files is refused the same way, so a pack is
 * never built with a half-populated runtime set.
 *
 * ## Which report goes in the pack
 *
 * The Media Provenance Report in the pack is `verifyProvenance` over the BROKEN output and the broken
 * recipe. The patched output differs from a fresh regeneration by exactly the one patched field, so
 * regeneration checks apply to the broken side; the patched side's single-field difference is
 * documented by the Candidate_Patch diff. The launcher is generated inside `buildPack`, so the report
 * carries no launcher rows.
 *
 * ## The gate
 *
 * These functions do not read the gate state. The gate component only calls them while the disclosure
 * is confirmed (Requirement 18.10).
 */
import { buildPack, encodeRecipe, renderIssueMarkdown, verifyProvenance } from '@ghost-stream/core';
import type {
  DonorTemplate,
  FaultExperimentId,
  GhostStreamOutput,
  PatchDiff,
  TimelineRecipe,
} from '@ghost-stream/core';
import { buildSenderExpectation } from '../comparator/build';
import type { StructuralFinding } from '../experiments/model';
import { RUNTIME_FILE_NAMES, RUNTIME_VERSIONS, loadRuntimeBundle } from '../runtime/assets';
import type { RuntimeNotBundled, RuntimeVersion } from '../runtime/assets';
import type { FaultSignature } from '../telemetry/signatures';
import type { TelemetryRecord } from '../telemetry/types';
import { MARKDOWN_MIME, ZIP_MIME, copyText, downloadBytes, navigateToHash } from './dom';
import { buildIssueInput, describeBrowser } from './issue';

/** Browser effects the actions use. Every field has a real default; tests override them. */
export interface ExportDeps {
  readonly loadRuntimeBundle: () => Promise<Record<string, Uint8Array> | RuntimeNotBundled>;
  readonly downloadBytes: (fileName: string, bytes: Uint8Array, mime?: string) => void;
  readonly copyText: (text: string) => Promise<boolean>;
  /** Where the page lives, for the display URL. `null` where there is no page (then only the hash is shown). */
  readonly location: { readonly origin: string; readonly pathname: string } | null;
  readonly userAgent: string | null;
  /** Moves the page to `#<code>` for the Blind Replay entry. Default: assign `location.hash`. */
  readonly navigateToHash?: (hash: string) => void;
}

export function defaultExportDeps(): ExportDeps {
  const loc = typeof location === 'undefined' ? null : location;
  return {
    loadRuntimeBundle,
    downloadBytes: (fileName, bytes, mime) => downloadBytes(fileName, bytes, mime),
    copyText: (text) => copyText(text),
    location: loc === null || loc.origin === 'null' ? null : { origin: loc.origin, pathname: loc.pathname },
    userAgent: typeof navigator === 'undefined' ? null : navigator.userAgent,
  };
}

const resolveDeps = (deps: Partial<ExportDeps> | undefined): ExportDeps => ({ ...defaultExportDeps(), ...deps });

// ---------------------------------------------------------------------------------------------
// URL hash

export type UrlHashResult =
  /** Copied. `hash` is `#<code>`, and `url` is the full page URL when a page location is known. */
  | {
      readonly kind: 'ok';
      readonly code: string;
      readonly hash: string;
      readonly url: string | null;
      readonly format: 'preset' | 'self-contained';
      readonly copied: true;
    }
  /** The hash is built but no copy path worked. The caller can show it for manual copying. */
  | {
      readonly kind: 'copy-failed';
      readonly code: string;
      readonly hash: string;
      readonly url: string | null;
      readonly format: 'preset' | 'self-contained';
      readonly copied: false;
    }
  /** The recipe is too large for a URL (Requirement 15.3). Use the Repro_Pack ZIP. */
  | {
      readonly kind: 'exceeds-budget';
      readonly message: string;
      readonly redirect: 'zip';
      readonly length: number;
      readonly budget: number;
    }
  | { readonly kind: 'recipe-invalid'; readonly field: string; readonly message: string };

/** Encodes `recipe` with the Hash_Codec and copies the shareable URL (or just `#<code>` without a page). */
export async function exportUrlHash(recipe: TimelineRecipe, deps?: Partial<ExportDeps>): Promise<UrlHashResult> {
  const d = resolveDeps(deps);
  const encoded = encodeRecipe(recipe);
  switch (encoded.kind) {
    case 'RecipeError':
      return { kind: 'recipe-invalid', field: encoded.field, message: encoded.message };
    case 'exceeds-budget':
      return {
        kind: 'exceeds-budget',
        message: 'Too large for a URL — use the Repro Pack ZIP',
        redirect: 'zip',
        length: encoded.length,
        budget: encoded.budget,
      };
    case 'preset':
    case 'self-contained': {
      const code = encoded.kind === 'preset' ? encoded.code : encoded.hash;
      const hash = `#${code}`;
      const url = d.location === null ? null : `${d.location.origin}${d.location.pathname}${hash}`;
      const copied = await d.copyText(url ?? hash);
      const base = { code, hash, url, format: encoded.kind } as const;
      return copied ? { kind: 'ok', ...base, copied: true } : { kind: 'copy-failed', ...base, copied: false };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Blind Replay entry

export type BlindReplayResult =
  /** The page moved to `hash` (`#<code>`), which the mode router reads as recipient mode. */
  | { readonly kind: 'ok'; readonly code: string; readonly hash: string; readonly format: 'preset' | 'self-contained' }
  /** The recipe is too large for a URL (Requirement 15.3). Nothing navigates. Use the Repro_Pack ZIP. */
  | {
      readonly kind: 'exceeds-budget';
      readonly message: string;
      readonly redirect: 'zip';
      readonly length: number;
      readonly budget: number;
    }
  | { readonly kind: 'recipe-invalid'; readonly field: string; readonly message: string };

/**
 * Encodes `recipe` with the Hash_Codec and navigates the page to it, so the recipient view opens in one
 * click. Only the public recipe code leaves this function: no clipboard, no network.
 */
export function enterBlindReplay(recipe: TimelineRecipe, deps?: Partial<ExportDeps>): BlindReplayResult {
  const d = resolveDeps(deps);
  const encoded = encodeRecipe(recipe);
  switch (encoded.kind) {
    case 'RecipeError':
      return { kind: 'recipe-invalid', field: encoded.field, message: encoded.message };
    case 'exceeds-budget':
      return {
        kind: 'exceeds-budget',
        message: 'Too large for a URL — use the Repro Pack ZIP',
        redirect: 'zip',
        length: encoded.length,
        budget: encoded.budget,
      };
    case 'preset':
    case 'self-contained': {
      const code = encoded.kind === 'preset' ? encoded.code : encoded.hash;
      const hash = `#${code}`;
      (d.navigateToHash ?? navigateToHash)(hash);
      return { kind: 'ok', code, hash, format: encoded.kind };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// ZIP

export interface ZipExportInput {
  readonly fault: FaultExperimentId;
  /** Id of the matching built-in preset. Only used in the file name. */
  readonly presetId: string;
  /** The BROKEN recipe. */
  readonly recipe: TimelineRecipe;
  readonly broken: GhostStreamOutput;
  readonly patched: GhostStreamOutput;
  /** The public donor the broken output was grafted from. */
  readonly donor: DonorTemplate;
}

export type ZipResult =
  | {
      readonly kind: 'ok';
      readonly fileName: string;
      readonly byteLength: number;
      /** `runtime/` entries in the pack, by key. */
      readonly runtimeFiles: readonly string[];
    }
  /** Requirement 16.12: the pinned runtimes are unavailable, so nothing was built or downloaded. */
  | {
      readonly kind: 'runtime-not-bundled';
      readonly version: RuntimeVersion | null;
      readonly reason: string;
      readonly message: string;
    }
  | { readonly kind: 'provenance-failed'; readonly message: string; readonly failures: readonly string[] }
  | { readonly kind: 'expectation-failed'; readonly message: string }
  | { readonly kind: 'pack-invalid'; readonly field: string; readonly message: string }
  | { readonly kind: 'download-failed'; readonly message: string };

const isRuntimeRefusal = (value: unknown): value is RuntimeNotBundled =>
  typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'runtime-not-bundled';

function refusal(version: RuntimeVersion | null, reason: string): ZipResult {
  return {
    kind: 'runtime-not-bundled',
    version,
    reason,
    message:
      `Repro Pack not exported: the pinned hls.js runtime${version === null ? '' : ` ${version}`} is not bundled ` +
      `in this build (${reason}). A pack without runtime files is never exported.`,
  };
}

/** `ghost-stream-<fault>-<preset>.zip`, with every character outside `[a-z0-9-]` in the preset replaced. */
export function zipFileName(fault: FaultExperimentId, presetId: string): string {
  const preset = presetId.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return `ghost-stream-${fault.toLowerCase()}-${preset === '' ? 'recipe' : preset}.zip`;
}

/** Loads the pinned runtimes, builds the Repro_Pack, and downloads it. Refuses without the runtimes. */
export async function exportZip(input: ZipExportInput, deps?: Partial<ExportDeps>): Promise<ZipResult> {
  const d = resolveDeps(deps);

  // 1. The runtimes come first. Nothing is built unless both are present (Requirement 16.12).
  let bundle: Record<string, Uint8Array> | RuntimeNotBundled;
  try {
    bundle = await d.loadRuntimeBundle();
  } catch {
    return refusal(null, 'the runtime loader failed');
  }
  if (isRuntimeRefusal(bundle)) return refusal(bundle.version, bundle.reason);
  for (const version of RUNTIME_VERSIONS) {
    const bytes = bundle[RUNTIME_FILE_NAMES[version]];
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) return refusal(version, 'runtime file is missing');
  }

  // 2. Media Provenance Report of the broken output (see the module comment).
  const report = verifyProvenance(input.broken, input.recipe, input.donor);
  if (report.overall !== 'pass') {
    return {
      kind: 'provenance-failed',
      message: 'Repro Pack not exported: the Media Provenance Report did not pass.',
      failures: report.failures.map((f) => `${f.file}: ${f.check}`),
    };
  }

  // 3. Sender_Expectation: predictions from the public structure. No sender observation is added.
  let senderExpectation;
  try {
    senderExpectation = buildSenderExpectation(input.fault, { recipe: input.recipe, output: input.broken });
  } catch (cause) {
    return { kind: 'expectation-failed', message: cause instanceof Error ? cause.message : 'cannot build the expectation' };
  }

  // 4. The pack.
  const bytes = buildPack({
    recipe: input.recipe,
    broken: input.broken,
    patched: input.patched,
    report,
    senderExpectation,
    runtimeBundle: bundle,
  });
  if (!(bytes instanceof Uint8Array)) {
    return { kind: 'pack-invalid', field: bytes.field, message: bytes.message };
  }

  // 5. The download. The only step with a browser effect.
  const fileName = zipFileName(input.fault, input.presetId);
  try {
    d.downloadBytes(fileName, bytes, ZIP_MIME);
  } catch (cause) {
    return { kind: 'download-failed', message: cause instanceof Error ? cause.message : 'the download failed' };
  }
  return { kind: 'ok', fileName, byteLength: bytes.length, runtimeFiles: Object.keys(bundle).sort() };
}

// ---------------------------------------------------------------------------------------------
// GitHub Issue Markdown

export interface IssueExportInput {
  readonly fault: FaultExperimentId;
  readonly recipe: TimelineRecipe;
  readonly patchDiff: PatchDiff;
  readonly findings: readonly StructuralFinding[];
  readonly records: readonly TelemetryRecord[];
  readonly signature: FaultSignature | null;
  readonly playerIds: readonly string[];
  readonly preferredRuntime?: RuntimeVersion;
}

export type IssueResult =
  | {
      readonly kind: 'ok' | 'copy-failed';
      readonly markdown: string;
      readonly hlsVersion: RuntimeVersion;
      /** `true` when a `player` or `observable` record matched the fault signature. */
      readonly observed: boolean;
      readonly copied: boolean;
    }
  | { readonly kind: 'issue-failed'; readonly message: string };

/**
 * Renders the issue Markdown from the recorded telemetry, the runtime version, and the patch diff, and
 * copies it. The Markdown is returned either way, so the caller can preview or download it.
 */
export async function exportIssueMarkdown(input: IssueExportInput, deps?: Partial<ExportDeps>): Promise<IssueResult> {
  const d = resolveDeps(deps);
  let markdown: string;
  let hlsVersion: RuntimeVersion;
  let observed: boolean;
  try {
    const browser = describeBrowser(d.userAgent);
    const built = buildIssueInput({
      fault: input.fault,
      recipe: input.recipe,
      patchDiff: input.patchDiff,
      findings: input.findings,
      records: input.records,
      signature: input.signature,
      playerIds: input.playerIds,
      ...(input.preferredRuntime === undefined ? {} : { preferredRuntime: input.preferredRuntime }),
      browser,
    });
    markdown = renderIssueMarkdown(built.input);
    hlsVersion = built.hlsVersion;
    observed = built.observed;
  } catch (cause) {
    return { kind: 'issue-failed', message: cause instanceof Error ? cause.message : 'cannot render the issue' };
  }
  const copied = await d.copyText(markdown);
  return { kind: copied ? 'ok' : 'copy-failed', markdown, hlsVersion, observed, copied };
}

/** `ghost-stream-<fault>-issue.md`, for the preview panel's download. */
export function issueFileName(fault: FaultExperimentId): string {
  return `ghost-stream-${fault.toLowerCase()}-issue.md`;
}

/** Downloads issue Markdown as a `.md` file. Returns a typed failure instead of throwing. */
export function downloadIssueMarkdown(
  fault: FaultExperimentId,
  markdown: string,
  deps?: Partial<ExportDeps>,
): { readonly kind: 'ok'; readonly fileName: string } | { readonly kind: 'download-failed'; readonly message: string } {
  const d = resolveDeps(deps);
  const fileName = issueFileName(fault);
  try {
    d.downloadBytes(fileName, new TextEncoder().encode(markdown), MARKDOWN_MIME);
    return { kind: 'ok', fileName };
  } catch (cause) {
    return { kind: 'download-failed', message: cause instanceof Error ? cause.message : 'the download failed' };
  }
}
