/**
 * Issue_Generator: `renderIssueMarkdown` (Requirements 17.1 - 17.6).
 *
 * Renders a GitHub issue body that follows the sections of the official `hls.js` bug report template.
 * It is a pure function over plain data: no clock, no randomness, no DOM, no `node:*`, no network.
 * Equal inputs give byte-identical Markdown (17.6).
 *
 * ## Evidence and the word "reproduced"
 *
 * Every evidence item is prefixed with its Evidence_Layer: `[structural]`, `[player]` or `[observable]` (17.3).
 * The "What actually happened?" section has two template branches:
 *
 * - **observed**: at least one `player` or `observable` item has `matchesFaultSignature === true`. Only this
 *   branch says the fault was "reproduced".
 * - **not observed**: anything else. It states that the fault is "structurally present and not observed"
 *   (17.4). Player/observable evidence that does not match the signature does not change this.
 *
 * `matchesFaultSignature` is computed by the caller (the Workbench gating helper, Requirement 21.4); Core only
 * formats it. As a second guard, free text supplied by the caller has the word "reproduced" replaced, so the
 * branch template is the only place the word can come from.
 *
 * ## Privacy (17.5)
 *
 * The generator never receives media bytes or customer paths. Free text (evidence text, browser, player
 * config strings, patch field names) is still treated as untrusted: URL-like, host-like, path-like and
 * media-filename-like substrings are replaced with `[redacted]`, markdown syntax is escaped so text cannot
 * form links or HTML, and a final pass replaces any `http(s)://` URL that is not in {@link ISSUE_LINK_ALLOWLIST}.
 * The recipe link must be a short code, hash fragment or relative reference; anything with a scheme is redacted.
 *
 * Imports: types only. No telemetry, comparator, extractor or customer-parsing module (Architecture Invariants 1 and 2).
 */
import type { PatchDiff } from './patch.js';
import type { FaultExperimentId } from './recipe/index.js';

/** The `hls.js` runtimes pinned by the Workbench. */
export type IssueHlsVersion = '1.6.13' | '1.7.4';

export type IssueEvidenceLayer = 'structural' | 'player' | 'observable';

export interface IssueEvidenceItem {
  layer: IssueEvidenceLayer;
  text: string;
  /**
   * True when this item, from real playback, matches the fault signature. Only `player` and `observable`
   * items can make the report say "reproduced"; the flag is ignored on `structural` items. Default false.
   */
  matchesFaultSignature?: boolean;
}

/** One observed frame and the buffered ranges at that moment. All values are seconds. */
export interface IssueTraceSample {
  /** `requestVideoFrameCallback` `mediaTime` (observable layer). */
  mediaTime: number;
  /** `requestVideoFrameCallback` `presentationTime`, when the browser provides it (observable layer). */
  presentationTime?: number;
  /** `video.buffered` as `[start, end]` pairs (player layer). */
  buffered: ReadonlyArray<readonly [number, number]>;
}

export interface IssueInput {
  faultExperiment: FaultExperimentId;
  hlsVersion: IssueHlsVersion;
  /** The `hls.js` config used for the run. Plain JSON-like data; `bigint` is allowed. */
  playerConfig: Record<string, unknown>;
  /** A short code, hash fragment or relative reference built by the caller. The generator never builds it. */
  recipeLink: string;
  evidence: ReadonlyArray<IssueEvidenceItem>;
  trace: ReadonlyArray<IssueTraceSample>;
  candidatePatchDiff: PatchDiff;
  /** Browser name and version, as reported by the run. */
  browser?: string;
}

/** The only `http(s)://` URLs `renderIssueMarkdown` can emit. */
export const ISSUE_LINK_ALLOWLIST: readonly string[] = [
  'https://github.com/video-dev/hls.js/blob/master/docs/API.md',
  'https://github.com/video-dev/hls.js/blob/master/CONTRIBUTING.md',
];

const API_DOC_LINK = ISSUE_LINK_ALLOWLIST[0]!;
const CONTRIBUTING_LINK = ISSUE_LINK_ALLOWLIST[1]!;

const REDACTED = '[redacted]';
/** Private-use placeholder, swapped for `[redacted]` after markdown escaping so its brackets survive. */
const PLACEHOLDER = '\uE000';

// ---------------------------------------------------------------------------
// Redaction and escaping
// ---------------------------------------------------------------------------

const MEDIA_EXTENSIONS =
  'mp4|m4s|m4a|m4v|mov|mkv|webm|avi|ts|m2ts|mp3|aac|wav|flac|m3u8|m3u|mpd|cmfv|cmfa|cmft|vtt|srt|zip|ismv|isma|key|bin';

const REDACTION_PATTERNS: readonly RegExp[] = [
  // Scheme URLs and opaque schemes.
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`)\]]*/gi,
  /\b(?:data|blob|javascript|mailto|file):[^\s<>"'`]*/gi,
  // Hosts: www., known TLDs (with optional port and path), and IPv4 addresses.
  /\bwww\.[^\s<>"'`]*/gi,
  /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|tv|cn|co|dev|app|cloud|edu|gov|me|info|biz|cdn|local|internal|lan)\b(?::\d+)?(?:\/[^\s<>"'`]*)?/gi,
  /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g,
  // Quoted file names (may contain spaces), then bare file names.
  new RegExp(`(["'\`])[^"'\`\\n]*\\.(?:${MEDIA_EXTENSIONS})\\1`, 'gi'),
  new RegExp(`\\b[\\w\\-]+(?:\\.[\\w\\-]+)*\\.(?:${MEDIA_EXTENSIONS})\\b`, 'gi'),
  // Absolute paths (POSIX, home, Windows drive) and relative paths with two or more separators.
  /(?<![\w/])(?:~|[A-Za-z]:)?[\\/]+[^\s<>"'`]*[\w.-]/g,
  /\b[\w.-]+(?:\/[\w.-]+){2,}/g,
];

/** Replace URL-like, host-like, path-like and media-filename-like substrings with the placeholder. */
function redact(text: string): string {
  let out = text.split(PLACEHOLDER).join('');
  for (const pattern of REDACTION_PATTERNS) out = out.replace(pattern, PLACEHOLDER);
  return out;
}

/** The word "reproduced" may only come from the observed-branch template. */
function neutralizeVerdictWord(text: string): string {
  return text.replace(/reproduced/gi, PLACEHOLDER);
}

function collapseWhitespace(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+|\s+/g, ' ').trim();
}

/** Untrusted text for plain places (JSON strings, code spans): redacted, one line, no placeholder left. */
function cleanPlain(text: string): string {
  const out = collapseWhitespace(neutralizeVerdictWord(redact(String(text))));
  return out.split(PLACEHOLDER).join(REDACTED);
}

/** Untrusted text for a code span: as {@link cleanPlain} without backticks. */
function cleanCode(text: string): string {
  return cleanPlain(text).replace(/`/g, "'");
}

/** Untrusted text for running markdown: redacted, one line, markdown syntax escaped. */
function cleanMarkdown(text: string): string {
  const out = collapseWhitespace(neutralizeVerdictWord(redact(String(text))));
  return out.replace(/[\\`*_[\]<>()|~&!#]/g, (c) => `\\${c}`).split(PLACEHOLDER).join(REDACTED);
}

function code(text: string): string {
  return `\`${cleanCode(text)}\``;
}

/** Accept a short code, hash fragment or relative reference only; anything else becomes `[redacted]`. */
function cleanRecipeLink(link: string): string {
  const text = String(link);
  const safe =
    text.length > 0 &&
    /^[A-Za-z0-9\-._~/?#&=%+@!$,;:*]+$/.test(text) &&
    !/^[a-z][a-z0-9+.-]*:/i.test(text) &&
    !text.startsWith('//') &&
    !text.includes('://') &&
    !/reproduced/i.test(text);
  return safe ? text : REDACTED;
}

// ---------------------------------------------------------------------------
// Deterministic value serialization (config, patch diff)
// ---------------------------------------------------------------------------

const MAX_DEPTH = 8;

/** JSON-like serialization with sorted keys, `bigint` support, redacted strings, and no throwing paths. */
function serialize(value: unknown, level: number): string {
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return Number.isFinite(value) ? String(value) : 'null';
    case 'bigint':
      return value.toString();
    case 'string':
      return JSON.stringify(cleanPlain(value));
    case 'object': {
      if (value === null) return 'null';
      if (level >= MAX_DEPTH) return JSON.stringify('[depth-limit]');
      const pad = '  '.repeat(level + 1);
      const end = '  '.repeat(level);
      if (Array.isArray(value)) {
        if (value.length === 0) return '[]';
        const items = value.map((v) => `${pad}${serialize(v, level + 1)}`);
        return `[\n${items.join(',\n')}\n${end}]`;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record)
        .filter((k) => {
          const t = typeof record[k];
          return t !== 'undefined' && t !== 'function' && t !== 'symbol';
        })
        .sort();
      if (keys.length === 0) return '{}';
      const items = keys.map((k) => `${pad}${JSON.stringify(cleanPlain(k))}: ${serialize(record[k], level + 1)}`);
      return `{\n${items.join(',\n')}\n${end}}`;
    }
    default:
      return 'null';
  }
}

/** One-line form for diff values. */
function serializeInline(value: unknown): string {
  return serialize(value, 0).replace(/\n\s*/g, ' ');
}

// ---------------------------------------------------------------------------
// Number formatting
// ---------------------------------------------------------------------------

function seconds(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return 'n/a';
  return (n === 0 ? 0 : n).toFixed(3);
}

function bufferedText(ranges: ReadonlyArray<readonly [number, number]>): string {
  if (ranges.length === 0) return '(none)';
  return ranges.map(([start, end]) => `${seconds(start)}-${seconds(end)}`).join(', ');
}

// ---------------------------------------------------------------------------
// Static text per fault experiment
// ---------------------------------------------------------------------------

const FAULT_TITLES: Readonly<Record<FaultExperimentId, string>> = {
  F1: 'tfdt clock jump without EXT-X-DISCONTINUITY',
  F2: 'phantom EXT-X-GAP on an existing segment',
  F3: 'A/V track offset and drift',
  F4: 'EXTINF differs from media duration',
  F5: 'absorbed large jump and version boundary',
};

const FAULT_EXPECTED: Readonly<Record<FaultExperimentId, string>> = {
  F1: 'Playback continues across the forward `tfdt` jump, or the player reports the timeline hole, without a stall that the candidate patch (`#EXT-X-DISCONTINUITY`) does not also show.',
  F2: 'A segment that exists on disk is fetched and played, or the player explains why it is skipped.',
  F3: 'Audio and video stay aligned: the audio beat onset matches the video flash frame.',
  F4: 'Seeking selects the segment whose media time contains the target, before and after the segments are parsed.',
  F5: 'A large forward jump is handled the same way on both pinned runtimes, including the exact segment-duration boundary (`+2.00s`).',
};

const SETUP_STEPS: readonly string[] = [
  'All playlists, init segments and media segments are served from an in-memory virtual file map through a custom `hls.js` loader. Nothing is fetched from the network.',
  'The stream is a synthetic public donor (blue-slate H.264/AAC). It contains no customer media, filenames or CDN URLs.',
  'The player is not driven by `seek()` during measurement; the playhead advances on its own.',
];

const CHECKLIST: readonly string[] = [
  '- [x] The stream is a synthetic public donor stream, not customer media.',
  '- [x] Playback was resolved locally through a virtual file map, with no outbound requests.',
  '- [x] The exact `hls.js` version and player configuration are listed above.',
  '- [x] Evidence items are labelled `structural`, `player` or `observable`.',
  `- [x] See the [contribution guidelines](${CONTRIBUTING_LINK}) and the [API documentation](${API_DOC_LINK}).`,
];

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function isObserved(evidence: ReadonlyArray<IssueEvidenceItem>): boolean {
  return evidence.some(
    (e) => (e.layer === 'player' || e.layer === 'observable') && e.matchesFaultSignature === true,
  );
}

function renderEvidence(evidence: ReadonlyArray<IssueEvidenceItem>): string[] {
  if (evidence.length === 0) return ['No evidence items were recorded.'];
  return evidence.map((e) => `- **[${e.layer}]** ${cleanMarkdown(e.text)}`);
}

function renderTrace(trace: ReadonlyArray<IssueTraceSample>): string[] {
  if (trace.length === 0) return ['No frame or buffer trace was recorded.'];
  const lines = [
    '| # | mediaTime [observable] | presentationTime [observable] | buffered [player] |',
    '| --- | --- | --- | --- |',
  ];
  trace.forEach((s, i) => {
    lines.push(`| ${i} | ${seconds(s.mediaTime)} | ${seconds(s.presentationTime)} | ${bufferedText(s.buffered)} |`);
  });
  return lines;
}

function renderPatch(diff: PatchDiff): string[] {
  const field = cleanCode(diff.field);
  const before = serializeInline(diff.before);
  const after = serializeInline(diff.after);
  if (before === after) {
    return [
      `Field: \`${field}\``,
      '',
      'The patch target already had the patched value, so the patch changed nothing.',
      '',
      '```diff',
      ` ${field}: ${after}`,
      '```',
    ];
  }
  return ['Field: `' + field + '`', '', '```diff', `- ${field}: ${before}`, `+ ${field}: ${after}`, '```'];
}

/** Last line of defence: no URL outside the allowlist and no "reproduced" outside the observed branch. */
function finalize(markdown: string, observed: boolean): string {
  let out = markdown.replace(/\b(?:https?|ftp|file|wss?):\/\/[^\s)<>\]"'`]+/gi, (url) =>
    ISSUE_LINK_ALLOWLIST.includes(url) ? url : REDACTED,
  );
  if (!observed) out = out.replace(/reproduced/gi, REDACTED);
  return out;
}

/**
 * Render the GitHub issue Markdown for one fault experiment (Requirements 17.1 - 17.6).
 * Pure and deterministic. See the module comment for the evidence branches and redaction rules.
 */
export function renderIssueMarkdown(input: IssueInput): string {
  const observed = isObserved(input.evidence);
  const fault = input.faultExperiment;
  const faultTitle = FAULT_TITLES[fault] ?? cleanPlain(String(fault));
  const faultLabel = code(String(fault));
  const version = code(input.hlsVersion);
  const recipeLink = cleanRecipeLink(input.recipeLink);

  const lines: string[] = [];
  const section = (heading: string, body: readonly string[]): void => {
    lines.push(`## ${heading}`, '', ...body, '');
  };

  lines.push(`# ${cleanMarkdown(String(fault))}: ${cleanMarkdown(faultTitle)} (hls.js ${cleanMarkdown(input.hlsVersion)})`, '');

  section('What version of Hls.js are you using?', [version]);
  section('What browser (including version) are you using?', [
    input.browser === undefined || input.browser.trim() === '' ? 'Not recorded.' : cleanMarkdown(input.browser),
  ]);
  section('Test stream', [
    `Ghost Stream recipe link: \`${recipeLink}\``,
    '',
    'Open the link in Ghost Stream, or unpack the Repro Pack and open `launcher.html`.',
    'The stream is a synthetic public donor with the structural timeline fault grafted onto it.',
  ]);
  section('Configuration', ['```json', serialize(input.playerConfig, 0), '```']);
  section('Additional player setup steps', SETUP_STEPS.map((s) => `- ${s}`));
  section('Checklist', CHECKLIST);
  section('Steps to reproduce', [
    '1. Open the recipe link above in Ghost Stream (or open `launcher.html` from the Repro Pack).',
    `2. Play the stream with hls.js ${version} and the configuration above. Do not seek.`,
    '3. Compare the frame and buffer trace below with the patched stream.',
  ]);
  section('Expected behaviour', [FAULT_EXPECTED[fault] ?? 'Playback matches the structure of the stream.']);

  const happened = observed
    ? [
        `The fault ${faultLabel} was reproduced in real playback on hls.js ${version}: at least one \`player\` or \`observable\` item below matches the fault signature.`,
      ]
    : [
        `The fault ${faultLabel} is structurally present and not observed. The container or playlist contains it, but no \`player\` or \`observable\` evidence from real playback matches the fault signature, so this report makes no playback claim.`,
      ];
  section('What actually happened?', happened);
  section('Evidence', renderEvidence(input.evidence));
  section('Frame and buffer trace', renderTrace(input.trace));
  section('Candidate patch (single variable)', renderPatch(input.candidatePatchDiff));
  section('Console output', ['Not captured by Ghost Stream. The trace above is the recorded telemetry.']);
  section('Chrome media internals output', [
    'Not captured by Ghost Stream. `buffered` ranges above come from `video.buffered` (`player` layer).',
  ]);

  // Drop the trailing blank line so the output ends with exactly one newline.
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return finalize(`${lines.join('\n')}\n`, observed);
}
