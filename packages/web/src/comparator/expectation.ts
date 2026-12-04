import {
  SENDER_EXPECTATION_SCHEMA_VERSION,
  type PackEvidenceLayer,
  type SenderExpectation,
} from '@ghost-stream/core';
import { parseRatText, ratText, ratToSeconds, type Rat } from './rational';

/**
 * Typed view over Core's generic `SenderExpectation` record (Requirements 22.5, 22.6; Architecture
 * Invariant 2). Core stores `structuralPredictions: {faultExperiment, prediction: string}[]` and
 * `senderObservations: {evidenceLayer, record: unknown}[]`. This module defines what goes into those
 * two lists:
 *
 * - `prediction` is a JSON string of one {@link ExpectedItem}. It is what the structure of the public
 *   recipe predicts for each Evidence_Layer. It is a prediction and never counts as an observation.
 * - `record` of a sender observation is the same item shape, but only a real sender playback session
 *   may write one. `evidenceLayer` must equal the item's own layer. A player item filed under the
 *   `observable` layer (or the reverse) is rejected, so no layer can stand in for another.
 *
 * Exact values (seconds that came from a Rational or BigInt) travel as text, `"13/4"`. Player and
 * observable values are plain JSON numbers in seconds. The encoding is JSON-safe and holds only
 * public timing values and fixed vocabulary.
 */

export type EvidenceLayer = PackEvidenceLayer;
export type ExpectedRuntime = '1.6.13' | '1.7.4';

export interface ExpectedHole {
  readonly start: Rat;
  readonly end: Rat;
}

/** What one Evidence_Layer is expected to show. `runtimeVersion` scopes the item to one `hls.js`. */
export type ExpectedItem =
  // structural: container and playlist facts, compared exactly against structural records
  | { readonly layer: 'structural'; readonly type: 'holes'; readonly holes: readonly ExpectedHole[] }
  | { readonly layer: 'structural'; readonly type: 'avDeltas'; readonly deltas: readonly Rat[] }
  | {
      readonly layer: 'structural';
      readonly type: 'bounds';
      readonly playlist: readonly Rat[];
      readonly media: readonly Rat[];
    }
  | {
      readonly layer: 'structural';
      readonly type: 'segmentTags';
      /** 0-based segments the playlist tags with `#EXT-X-GAP`. */
      readonly gap: readonly number[];
      /** 0-based segments the playlist lists but the output does not contain. */
      readonly missing: readonly number[];
    }
  // player: `hls.js` events and `buffered`
  | {
      readonly layer: 'player';
      readonly type: 'bufferedHole';
      readonly start: number;
      readonly end: number;
      readonly runtimeVersion?: ExpectedRuntime;
    }
  | { readonly layer: 'player'; readonly type: 'noBufferedHole'; readonly runtimeVersion?: ExpectedRuntime }
  | {
      readonly layer: 'player';
      readonly type: 'fragGap';
      readonly present: boolean;
      readonly runtimeVersion?: ExpectedRuntime;
    }
  | {
      readonly layer: 'player';
      readonly type: 'missingUri';
      readonly present: boolean;
      readonly runtimeVersion?: ExpectedRuntime;
    }
  // observable: presented frames
  | {
      readonly layer: 'observable';
      readonly type: 'mediaTimeJump';
      readonly from: number;
      readonly to: number;
      readonly runtimeVersion?: ExpectedRuntime;
    };

export type ExpectedItemOf<L extends EvidenceLayer> = Extract<ExpectedItem, { layer: L }>;

export interface ParsedSenderExpectation {
  readonly schemaVersion: 1;
  /** First fault experiment named by a prediction, or `null` when there is none. */
  readonly faultExperiment: string | null;
  /** Every distinct `faultExperiment` named by a prediction, in order. */
  readonly faultExperiments: readonly string[];
  /** Items in file order: predictions first, then sender observations. */
  readonly items: readonly ExpectedItem[];
  readonly notes: readonly string[];
}

export type ParseSenderExpectationResult =
  | { readonly kind: 'ok'; readonly value: ParsedSenderExpectation }
  | { readonly kind: 'invalid'; readonly field: string; readonly message: string };

// ---------------------------------------------------------------------------
// Canonical text forms (shared with structural telemetry summaries)
// ---------------------------------------------------------------------------

export const holesText = (holes: readonly ExpectedHole[]): string =>
  holes.map((h) => `${ratText(h.start)}..${ratText(h.end)}`).join(';');
export const ratsText = (rs: readonly Rat[]): string => rs.map(ratText).join(',');
export const indicesText = (xs: readonly number[]): string => xs.join(',');

/** Re-reads `holesText` output. `null` when malformed. The empty string is the empty list. */
export function parseHolesText(text: string): ExpectedHole[] | null {
  if (text === '') return [];
  const out: ExpectedHole[] = [];
  for (const part of text.split(';')) {
    const [a, b, ...rest] = part.split('..');
    if (a === undefined || b === undefined || rest.length > 0) return null;
    const start = parseRatText(a);
    const end = parseRatText(b);
    if (start === null || end === null) return null;
    out.push({ start, end });
  }
  return out;
}

export function parseRatsText(text: string): Rat[] | null {
  if (text === '') return [];
  const out: Rat[] = [];
  for (const part of text.split(',')) {
    const r = parseRatText(part);
    if (r === null) return null;
    out.push(r);
  }
  return out;
}

export function parseIndicesText(text: string): number[] | null {
  if (text === '') return [];
  const out: number[] = [];
  for (const part of text.split(',')) {
    if (!/^\d+$/.test(part)) return null;
    out.push(Number(part));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Encode
// ---------------------------------------------------------------------------

/** JSON-safe form of one item. No BigInt: rationals are text. */
export function itemToJson(item: ExpectedItem): Record<string, unknown> {
  const scope = 'runtimeVersion' in item && item.runtimeVersion !== undefined ? { runtimeVersion: item.runtimeVersion } : {};
  switch (item.type) {
    case 'holes':
      return {
        layer: item.layer,
        type: item.type,
        holes: item.holes.map((h) => ({ start: ratText(h.start), end: ratText(h.end) })),
      };
    case 'avDeltas':
      return { layer: item.layer, type: item.type, deltas: item.deltas.map(ratText) };
    case 'bounds':
      return {
        layer: item.layer,
        type: item.type,
        playlist: item.playlist.map(ratText),
        media: item.media.map(ratText),
      };
    case 'segmentTags':
      return { layer: item.layer, type: item.type, gap: [...item.gap], missing: [...item.missing] };
    case 'bufferedHole':
      return { layer: item.layer, type: item.type, start: item.start, end: item.end, ...scope };
    case 'noBufferedHole':
      return { layer: item.layer, type: item.type, ...scope };
    case 'fragGap':
    case 'missingUri':
      return { layer: item.layer, type: item.type, present: item.present, ...scope };
    case 'mediaTimeJump':
      return { layer: item.layer, type: item.type, from: item.from, to: item.to, ...scope };
  }
}

export interface EncodeOptions {
  readonly faultExperiment: string;
  /** Predictions: expectations derived from the public structure. */
  readonly predictions: readonly ExpectedItem[];
  /** Free-text notes. Must be fixed vocabulary written by the builder, never customer text. */
  readonly notes?: readonly string[];
  /** Real sender-side observations. Each is filed under its own item layer. */
  readonly senderObservations?: readonly ExpectedItem[];
}

/** Produces the Core record that `buildPack` persists in its own ZIP section. */
export function encodeSenderExpectation(options: EncodeOptions): SenderExpectation {
  const structuralPredictions = [
    ...options.predictions.map((item) => ({
      faultExperiment: options.faultExperiment,
      prediction: JSON.stringify(itemToJson(item)),
    })),
    ...(options.notes ?? []).map((text) => ({
      faultExperiment: options.faultExperiment,
      prediction: JSON.stringify({ type: 'note', text }),
    })),
  ];
  const senderObservations = (options.senderObservations ?? []).map((item) => ({
    evidenceLayer: item.layer,
    record: itemToJson(item),
  }));
  return { schemaVersion: SENDER_EXPECTATION_SCHEMA_VERSION, structuralPredictions, senderObservations };
}

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

const LAYERS: readonly EvidenceLayer[] = ['structural', 'player', 'observable'];
const RUNTIMES: readonly ExpectedRuntime[] = ['1.6.13', '1.7.4'];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

type ItemResult =
  | { readonly kind: 'item'; readonly item: ExpectedItem }
  | { readonly kind: 'note'; readonly text: string }
  | { readonly kind: 'invalid'; readonly field: string; readonly message: string };

const bad = (field: string, message: string): ItemResult => ({ kind: 'invalid', field, message });

function ratList(v: unknown): Rat[] | null {
  if (!Array.isArray(v)) return null;
  const out: Rat[] = [];
  for (const x of v) {
    if (typeof x !== 'string') return null;
    const r = parseRatText(x);
    if (r === null) return null;
    out.push(r);
  }
  return out;
}

function indexList(v: unknown): number[] | null {
  if (!Array.isArray(v)) return null;
  return v.every((x) => Number.isInteger(x) && (x as number) >= 0) ? (v as number[]) : null;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function parseItem(raw: unknown, path: string): ItemResult {
  if (!isRecord(raw)) return bad(path, 'expected an object');
  const type = raw['type'];
  if (type === 'note') {
    return typeof raw['text'] === 'string' ? { kind: 'note', text: raw['text'] } : bad(`${path}.text`, 'expected a string');
  }
  const layer = raw['layer'];
  if (typeof layer !== 'string' || !LAYERS.includes(layer as EvidenceLayer)) {
    return bad(`${path}.layer`, 'expected structural, player, or observable');
  }
  let runtimeVersion: ExpectedRuntime | undefined;
  if (raw['runtimeVersion'] !== undefined) {
    if (!RUNTIMES.includes(raw['runtimeVersion'] as ExpectedRuntime)) {
      return bad(`${path}.runtimeVersion`, 'expected 1.6.13 or 1.7.4');
    }
    runtimeVersion = raw['runtimeVersion'] as ExpectedRuntime;
  }
  const scope = runtimeVersion === undefined ? {} : { runtimeVersion };
  const wrongLayer = (expected: EvidenceLayer): ItemResult | null =>
    layer === expected ? null : bad(`${path}.layer`, `item type "${String(type)}" belongs to the ${expected} layer, not ${layer}`);

  switch (type) {
    case 'holes': {
      const wl = wrongLayer('structural');
      if (wl) return wl;
      if (!Array.isArray(raw['holes'])) return bad(`${path}.holes`, 'expected an array');
      const holes: ExpectedHole[] = [];
      for (const [i, h] of (raw['holes'] as unknown[]).entries()) {
        const start = isRecord(h) && typeof h['start'] === 'string' ? parseRatText(h['start']) : null;
        const end = isRecord(h) && typeof h['end'] === 'string' ? parseRatText(h['end']) : null;
        if (start === null || end === null) return bad(`${path}.holes[${i}]`, 'expected {start, end} rational text');
        holes.push({ start, end });
      }
      return { kind: 'item', item: { layer: 'structural', type, holes } };
    }
    case 'avDeltas': {
      const wl = wrongLayer('structural');
      if (wl) return wl;
      const deltas = ratList(raw['deltas']);
      return deltas === null ? bad(`${path}.deltas`, 'expected rational text list') : { kind: 'item', item: { layer: 'structural', type, deltas } };
    }
    case 'bounds': {
      const wl = wrongLayer('structural');
      if (wl) return wl;
      const playlist = ratList(raw['playlist']);
      const media = ratList(raw['media']);
      if (playlist === null) return bad(`${path}.playlist`, 'expected rational text list');
      if (media === null) return bad(`${path}.media`, 'expected rational text list');
      return { kind: 'item', item: { layer: 'structural', type, playlist, media } };
    }
    case 'segmentTags': {
      const wl = wrongLayer('structural');
      if (wl) return wl;
      const gap = indexList(raw['gap']);
      const missing = indexList(raw['missing']);
      if (gap === null) return bad(`${path}.gap`, 'expected a list of segment indices');
      if (missing === null) return bad(`${path}.missing`, 'expected a list of segment indices');
      return { kind: 'item', item: { layer: 'structural', type, gap, missing } };
    }
    case 'bufferedHole': {
      const wl = wrongLayer('player');
      if (wl) return wl;
      if (!finite(raw['start']) || !finite(raw['end']) || raw['end'] <= raw['start']) {
        return bad(`${path}`, 'expected finite start < end in seconds');
      }
      return { kind: 'item', item: { layer: 'player', type, start: raw['start'], end: raw['end'], ...scope } };
    }
    case 'noBufferedHole': {
      const wl = wrongLayer('player');
      if (wl) return wl;
      return { kind: 'item', item: { layer: 'player', type, ...scope } };
    }
    case 'fragGap':
    case 'missingUri': {
      const wl = wrongLayer('player');
      if (wl) return wl;
      if (typeof raw['present'] !== 'boolean') return bad(`${path}.present`, 'expected a boolean');
      return { kind: 'item', item: { layer: 'player', type, present: raw['present'], ...scope } };
    }
    case 'mediaTimeJump': {
      const wl = wrongLayer('observable');
      if (wl) return wl;
      if (!finite(raw['from']) || !finite(raw['to']) || raw['to'] <= raw['from']) {
        return bad(`${path}`, 'expected finite from < to in seconds');
      }
      return { kind: 'item', item: { layer: 'observable', type, from: raw['from'], to: raw['to'], ...scope } };
    }
    default:
      return bad(`${path}.type`, `unknown item type "${String(type)}"`);
  }
}

const invalid = (field: string, message: string): ParseSenderExpectationResult => ({ kind: 'invalid', field, message });

/** Validates an untrusted value (a parsed `sender-expectation.json`) and returns the typed view. */
export function parseSenderExpectation(input: unknown): ParseSenderExpectationResult {
  if (!isRecord(input)) return invalid('$', 'expected an object');
  if (input['schemaVersion'] !== SENDER_EXPECTATION_SCHEMA_VERSION) {
    return invalid('schemaVersion', `expected ${SENDER_EXPECTATION_SCHEMA_VERSION}`);
  }
  const predictions = input['structuralPredictions'];
  const observations = input['senderObservations'];
  if (!Array.isArray(predictions)) return invalid('structuralPredictions', 'expected an array');
  if (!Array.isArray(observations)) return invalid('senderObservations', 'expected an array');

  const items: ExpectedItem[] = [];
  const notes: string[] = [];
  const faults: string[] = [];

  for (const [i, p] of predictions.entries()) {
    const path = `structuralPredictions[${i}]`;
    if (!isRecord(p) || typeof p['faultExperiment'] !== 'string' || typeof p['prediction'] !== 'string') {
      return invalid(path, 'expected {faultExperiment: string, prediction: string}');
    }
    if (!faults.includes(p['faultExperiment'])) faults.push(p['faultExperiment']);
    let json: unknown;
    try {
      json = JSON.parse(p['prediction']);
    } catch {
      return invalid(`${path}.prediction`, 'not valid JSON');
    }
    const r = parseItem(json, `${path}.prediction`);
    if (r.kind === 'invalid') return invalid(r.field, r.message);
    if (r.kind === 'note') notes.push(r.text);
    else items.push(r.item);
  }

  for (const [i, o] of observations.entries()) {
    const path = `senderObservations[${i}]`;
    if (!isRecord(o) || typeof o['evidenceLayer'] !== 'string' || !LAYERS.includes(o['evidenceLayer'] as EvidenceLayer)) {
      return invalid(`${path}.evidenceLayer`, 'expected structural, player, or observable');
    }
    const r = parseItem(o['record'], `${path}.record`);
    if (r.kind === 'invalid') return invalid(r.field, r.message);
    if (r.kind === 'note') return invalid(`${path}.record`, 'a note is not an observation');
    // No cross-layer substitution: the record's layer must be the filing layer.
    if (r.item.layer !== o['evidenceLayer']) {
      return invalid(`${path}.evidenceLayer`, `record belongs to the ${r.item.layer} layer but is filed under ${o['evidenceLayer']}`);
    }
    items.push(r.item);
  }

  return {
    kind: 'ok',
    value: { schemaVersion: 1, faultExperiment: faults[0] ?? null, faultExperiments: faults, items, notes },
  };
}

/** Items of one layer, in file order. */
export function itemsOfLayer<L extends EvidenceLayer>(
  expectation: ParsedSenderExpectation,
  layer: L,
): ExpectedItemOf<L>[] {
  return expectation.items.filter((i): i is ExpectedItemOf<L> => i.layer === layer);
}

/** Seconds as a JSON number from a rational, for player and observable items. */
export function ratSeconds(r: Rat): number {
  return ratToSeconds(r);
}
