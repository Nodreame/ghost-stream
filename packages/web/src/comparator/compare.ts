import {
  NOT_OBSERVED_LABEL,
  anyOfSignatures,
  bufferedHoleSignature,
  decideReproduced,
  fragGapSignature,
  missingUriSignature,
  rvfcJumpSignature,
  type EvidenceRecord,
  type FaultSignature,
  type ReproducedDecision,
  type RuntimeVersion,
  type TelemetryRecord,
} from '../telemetry';
import {
  holesText,
  indicesText,
  parseHolesText,
  parseIndicesText,
  parseRatsText,
  ratsText,
  type EvidenceLayer,
  type ExpectedItem,
  type ParsedSenderExpectation,
} from './expectation';
import { STRUCTURAL_ANALYSES } from './structural';

/**
 * The Comparator (Requirements 22.5, 22.6, 21.5; Architecture Invariant 2).
 *
 * It is the only module that receives both a Sender_Expectation and live telemetry. Nothing under
 * `packages/core/src` imports it, and `telemetry/` does not either. It is pure: no DOM, no clock, no
 * network, and the same inputs always give the same result.
 *
 * Honest comparison rules:
 * - Same layer only. A structural item is compared with structural records, a player item with player
 *   records, an observable item with observable records. No layer substitutes for another.
 * - A layer without data is `not-measured`. It is never a match and never a divergence, and a result
 *   with no measured layer is `not-measured`, never `match`.
 * - Structural values are compared exactly (rational text). Player and observable signals use the
 *   telemetry signatures, with the telemetry edge tolerance.
 * - "Reproduced" comes from `decideReproduced` on `player` and `observable` records only.
 *
 * First divergence ordering: by telemetry time `timeMs` (the collector's `t`), then layer order
 * (structural, player, observable), then item order. A divergence found in a record uses that
 * record's `t` (`timeBasis: 'record'`). An expected signal that never appeared is established only
 * when observation ends, so it uses the `t` of the last record that could have shown it
 * (`timeBasis: 'end-of-observation'`).
 */

export interface CompareOptions {
  /** Restrict `player` and `observable` records to this runtime. Default: evaluate each runtime found. */
  readonly runtimeVersion?: RuntimeVersion;
  /** Restrict records to one player, for example the one that played the broken stream. */
  readonly playerId?: string;
}

export type ItemOutcome = 'match' | 'divergence' | 'not-measured';
export type TimeBasis = 'record' | 'end-of-observation';

export interface ComparedItem {
  readonly layer: EvidenceLayer;
  readonly itemType: ExpectedItem['type'];
  readonly runtimeVersion: RuntimeVersion | null;
  readonly outcome: ItemOutcome;
  readonly expected: string;
  /** What was measured. `null` when the item was not measured. */
  readonly observed: string | null;
  /** Telemetry `t` in ms. `null` when the item was not measured. */
  readonly timeMs: number | null;
  readonly timeBasis: TimeBasis | null;
  /** Why the item was not measured. */
  readonly reason?: string;
}

export interface Divergence {
  readonly layer: EvidenceLayer;
  readonly runtimeVersion: RuntimeVersion | null;
  readonly timeMs: number;
  readonly timeBasis: TimeBasis;
  readonly itemType: ExpectedItem['type'];
  readonly expected: string;
  readonly observed: string;
  readonly description: string;
}

export type LayerStatus = 'matched' | 'diverged' | 'not-measured' | 'no-expectation';

export interface LayerReport {
  readonly layer: EvidenceLayer;
  readonly status: LayerStatus;
  /** Present for `not-measured` (for example `no player records`, or `unavailable`). */
  readonly reason?: string;
  readonly items: readonly ComparedItem[];
}

export type ComparisonOutcome =
  | { readonly kind: 'divergence'; readonly first: Divergence }
  | { readonly kind: 'match'; readonly measuredLayers: readonly EvidenceLayer[] }
  | { readonly kind: 'not-measured' };

export interface ReproducedReport {
  /** Signature built from the expected positive player/observable signals. `null` when there are none. */
  readonly signatureId: string | null;
  readonly byRuntime: ReadonlyArray<{ readonly runtimeVersion: RuntimeVersion; readonly decision: ReproducedDecision }>;
}

export interface ComparisonResult {
  readonly faultExperiment: string | null;
  readonly outcome: ComparisonOutcome;
  /** `outcome.first` when there is a divergence, else `null`. */
  readonly firstDivergence: Divergence | null;
  /** Every divergence in first-divergence order. */
  readonly divergences: readonly Divergence[];
  /** One report per layer, in order: structural, player, observable. */
  readonly layers: readonly LayerReport[];
  readonly measuredLayers: readonly EvidenceLayer[];
  readonly notMeasuredLayers: readonly EvidenceLayer[];
  /** One-sentence human statement of the outcome. */
  readonly statement: string;
  readonly reproduced: ReproducedReport;
}

const LAYER_ORDER: readonly EvidenceLayer[] = ['structural', 'player', 'observable'];

const num = (n: number): string => String(Number(n.toFixed(3)));
const range = (a: number, b: number): string => `[${num(a)}, ${num(b)})`;

function evidenceRecords(records: readonly TelemetryRecord[]): EvidenceRecord[] {
  return records.filter((r): r is EvidenceRecord => r.layer !== 'structural');
}

// ---------------------------------------------------------------------------
// Structural items
// ---------------------------------------------------------------------------

type Eval = Omit<ComparedItem, 'layer' | 'itemType'>;

function notMeasured(expected: string, reason: string, runtimeVersion: RuntimeVersion | null = null): Eval {
  return { runtimeVersion, outcome: 'not-measured', expected, observed: null, timeMs: null, timeBasis: null, reason };
}

function summaryString(record: Extract<TelemetryRecord, { layer: 'structural' }>, key: string): string | null {
  const v = record.summary[key];
  return typeof v === 'string' ? v : null;
}

function evalStructural(
  item: Extract<ExpectedItem, { layer: 'structural' }>,
  structural: ReadonlyArray<Extract<TelemetryRecord, { layer: 'structural' }>>,
): Eval {
  const analysis = {
    holes: STRUCTURAL_ANALYSES.holes,
    avDeltas: STRUCTURAL_ANALYSES.avDeltas,
    bounds: STRUCTURAL_ANALYSES.bounds,
    segmentTags: STRUCTURAL_ANALYSES.segmentTags,
  }[item.type];
  // A structural analysis is a state of the output, so the latest record is the measured value.
  const record = [...structural].reverse().find((r) => r.analysis === analysis);

  let expected: string;
  let read: (r: NonNullable<typeof record>) => string | null;
  switch (item.type) {
    case 'holes':
      expected = `holes ${holesText(item.holes) || 'none'}`;
      read = (r) => {
        const parsed = parseHolesText(summaryString(r, 'holes') ?? '\u0000');
        return parsed === null ? null : `holes ${holesText(parsed) || 'none'}`;
      };
      break;
    case 'avDeltas':
      expected = `A/V deltas ${ratsText(item.deltas) || 'none'}`;
      read = (r) => {
        const parsed = parseRatsText(summaryString(r, 'deltas') ?? '\u0000');
        return parsed === null ? null : `A/V deltas ${ratsText(parsed) || 'none'}`;
      };
      break;
    case 'bounds':
      expected = `playlist bounds ${ratsText(item.playlist)}; media bounds ${ratsText(item.media)}`;
      read = (r) => {
        const p = parseRatsText(summaryString(r, 'playlist') ?? '\u0000');
        const m = parseRatsText(summaryString(r, 'media') ?? '\u0000');
        return p === null || m === null ? null : `playlist bounds ${ratsText(p)}; media bounds ${ratsText(m)}`;
      };
      break;
    case 'segmentTags':
      expected = `gap segments ${indicesText(item.gap) || 'none'}; missing segments ${indicesText(item.missing) || 'none'}`;
      read = (r) => {
        const g = parseIndicesText(summaryString(r, 'gap') ?? '\u0000');
        const m = parseIndicesText(summaryString(r, 'missing') ?? '\u0000');
        return g === null || m === null
          ? null
          : `gap segments ${indicesText(g) || 'none'}; missing segments ${indicesText(m) || 'none'}`;
      };
      break;
  }
  if (record === undefined) return notMeasured(expected, `no "${analysis}" structural record`);
  const observed = read(record) ?? `unreadable "${analysis}" structural record`;
  return {
    runtimeVersion: record.runtimeVersion,
    outcome: observed === expected ? 'match' : 'divergence',
    expected,
    observed,
    timeMs: record.t,
    timeBasis: 'record',
  };
}

// ---------------------------------------------------------------------------
// Player and observable items (one runtime scope at a time)
// ---------------------------------------------------------------------------

const lastT = (records: readonly TelemetryRecord[]): number => records[records.length - 1]!.t;

/** Presence of a signal. `present` is what the sender expects. */
function evalPresence(
  signature: FaultSignature,
  expectedLabel: string,
  present: boolean,
  recs: readonly EvidenceRecord[],
  measurable: readonly EvidenceRecord[],
  rv: RuntimeVersion,
  playerId: string | undefined,
  absentText: string,
  presentText: string,
  reasonUnmeasurable: string,
): Eval {
  const expected = present ? expectedLabel : `no ${expectedLabel}`;
  if (measurable.length === 0) return notMeasured(expected, reasonUnmeasurable, rv);
  const decision = decideReproduced(recs, signature, { runtimeVersion: rv, ...(playerId ? { playerId } : {}) });
  if (decision.reproduced) {
    const first = decision.evidence[0]!;
    return {
      runtimeVersion: rv,
      outcome: present ? 'match' : 'divergence',
      expected,
      observed: presentText,
      timeMs: first.t,
      timeBasis: 'record',
    };
  }
  return {
    runtimeVersion: rv,
    outcome: present ? 'divergence' : 'match',
    expected,
    observed: absentText,
    timeMs: lastT(measurable),
    timeBasis: 'end-of-observation',
  };
}

function holesSeen(buffered: readonly Extract<EvidenceRecord, { kind: 'buffered' }>[]): string {
  const seen: string[] = [];
  for (const r of buffered) {
    for (const [s, e] of r.holes) {
      const text = range(s, e);
      if (!seen.includes(text)) seen.push(text);
    }
  }
  return seen.length === 0 ? 'none' : seen.join(', ');
}

function largestForwardStep(rvfc: readonly Extract<EvidenceRecord, { kind: 'rvfc' }>[]): string {
  let best: [number, number] | null = null;
  const lastByPlayer = new Map<string, number>();
  for (const r of rvfc) {
    const prior = lastByPlayer.get(r.playerId);
    if (prior !== undefined && (best === null || r.mediaTime - prior > best[1] - best[0])) {
      best = [prior, r.mediaTime];
    }
    lastByPlayer.set(r.playerId, r.mediaTime);
  }
  return best === null ? 'none' : `${num(best[0])} -> ${num(best[1])}`;
}

function evalEvidenceItem(
  item: Extract<ExpectedItem, { layer: 'player' | 'observable' }>,
  recs: readonly EvidenceRecord[],
  rv: RuntimeVersion,
  playerId: string | undefined,
): Eval {
  const buffered = recs.filter((r): r is Extract<EvidenceRecord, { kind: 'buffered' }> => r.kind === 'buffered');
  const hlsEvents = recs.filter((r) => r.kind === 'hls-event');
  const loaderSignals = recs.filter((r) => r.kind === 'hls-event' || r.kind === 'loader-error');
  const rvfc = recs.filter((r): r is Extract<EvidenceRecord, { kind: 'rvfc' }> => r.kind === 'rvfc');

  switch (item.type) {
    case 'bufferedHole': {
      const label = `buffered hole near ${range(item.start, item.end)}`;
      return evalPresence(
        bufferedHoleSignature(item.start, item.end), label, true, recs, buffered, rv, playerId,
        `no ${label}; holes seen: ${holesSeen(buffered)}`,
        label,
        'no buffered samples',
      );
    }
    case 'noBufferedHole': {
      const expected = 'no buffered hole';
      if (buffered.length === 0) return notMeasured(expected, 'no buffered samples', rv);
      const withHole = buffered.find((r) => r.holes.length > 0);
      return withHole === undefined
        ? { runtimeVersion: rv, outcome: 'match', expected, observed: 'no buffered hole', timeMs: lastT(buffered), timeBasis: 'end-of-observation' }
        : {
            runtimeVersion: rv,
            outcome: 'divergence',
            expected,
            observed: `buffered hole ${holesSeen([withHole])}`,
            timeMs: withHole.t,
            timeBasis: 'record',
          };
    }
    case 'fragGap':
      return evalPresence(
        fragGapSignature, 'fragGap', item.present, recs, hlsEvents, rv, playerId,
        'no fragGap event', 'fragGap event', 'no hls.js events',
      );
    case 'missingUri':
      return evalPresence(
        missingUriSignature, 'missing-URI loader error', item.present, recs, loaderSignals, rv, playerId,
        'no missing-URI loader error', 'missing-URI loader error', 'no hls.js events or loader errors',
      );
    case 'mediaTimeJump': {
      const label = `presented mediaTime jump across ${range(item.from, item.to)}`;
      if (rvfc.length < 2) {
        const unavailable = recs.some((r) => r.kind === 'layer-status') && rvfc.length === 0;
        return notMeasured(label, unavailable ? 'observable layer unavailable' : 'fewer than two presented frames', rv);
      }
      return evalPresence(
        rvfcJumpSignature(item.from, item.to), label, true, recs, rvfc, rv, playerId,
        `no ${label}; largest step: ${largestForwardStep(rvfc)}`,
        label,
        'fewer than two presented frames',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Compare
// ---------------------------------------------------------------------------

function reproducedSignature(items: readonly ExpectedItem[], rv: RuntimeVersion): FaultSignature | null {
  const members: FaultSignature[] = [];
  for (const item of items) {
    if (item.layer === 'structural') continue;
    if (item.runtimeVersion !== undefined && item.runtimeVersion !== rv) continue;
    if (item.type === 'bufferedHole') members.push(bufferedHoleSignature(item.start, item.end));
    else if (item.type === 'mediaTimeJump') members.push(rvfcJumpSignature(item.from, item.to));
    else if (item.type === 'fragGap' && item.present) members.push(fragGapSignature);
    else if (item.type === 'missingUri' && item.present) members.push(missingUriSignature);
  }
  return members.length === 0 ? null : anyOfSignatures('expected-signals', 'signals expected by the Sender_Expectation', members);
}

function describe(d: Omit<Divergence, 'description'>): string {
  const rt = d.runtimeVersion === null ? 'no runtime' : `hls.js ${d.runtimeVersion}`;
  const when = d.timeBasis === 'record' ? `t=${num(d.timeMs)} ms` : `t=${num(d.timeMs)} ms (end of observation)`;
  return `First divergence at the ${d.layer} layer (${rt}, ${when}): expected ${d.expected}; observed ${d.observed}.`;
}

export function compare(
  expectation: ParsedSenderExpectation,
  telemetry: readonly TelemetryRecord[],
  options: CompareOptions = {},
): ComparisonResult {
  const playerScoped = telemetry
    .filter((r) => options.playerId === undefined || r.playerId === options.playerId)
    .slice()
    .sort((a, b) => a.seq - b.seq);
  const structuralRecords = playerScoped.filter(
    (r): r is Extract<TelemetryRecord, { layer: 'structural' }> => r.layer === 'structural',
  );
  const evidence = evidenceRecords(playerScoped).filter(
    (r) => options.runtimeVersion === undefined || r.runtimeVersion === options.runtimeVersion,
  );
  const runtimes: RuntimeVersion[] =
    options.runtimeVersion !== undefined
      ? [options.runtimeVersion]
      : ([...new Set(evidence.map((r) => r.runtimeVersion))].sort() as RuntimeVersion[]);

  interface Entry { readonly order: number; readonly item: ComparedItem }
  const entries: Entry[] = [];
  expectation.items.forEach((item, order) => {
    const push = (e: Eval): void => {
      entries.push({ order, item: { layer: item.layer, itemType: item.type, ...e } });
    };
    if (item.layer === 'structural') {
      push(evalStructural(item, structuralRecords));
      return;
    }
    const scope = item.runtimeVersion === undefined ? runtimes : runtimes.filter((r) => r === item.runtimeVersion);
    if (scope.length === 0) {
      const what = item.layer === 'player' ? 'player' : 'observable';
      push(notMeasured(describeExpected(item), `no ${what} records${item.runtimeVersion ? ` for hls.js ${item.runtimeVersion}` : ''}`, item.runtimeVersion ?? null));
      return;
    }
    for (const rv of scope) {
      push(evalEvidenceItem(item, evidence.filter((r) => r.runtimeVersion === rv), rv, options.playerId));
    }
  });

  const comparedItems = entries.map((e) => e.item);

  // Layer reports.
  const hasData: Record<EvidenceLayer, boolean> = {
    structural: structuralRecords.length > 0,
    player: evidence.some((r) => r.layer === 'player' && r.kind !== 'stimulus'),
    observable: evidence.some((r) => r.kind === 'rvfc' || r.kind === 'audio-onset'),
  };
  const observableUnavailable = evidence.some((r) => r.kind === 'layer-status');
  const layers: LayerReport[] = LAYER_ORDER.map((layer) => {
    const items = comparedItems.filter((i) => i.layer === layer);
    if (!hasData[layer]) {
      const reason =
        layer === 'observable' && observableUnavailable ? 'unavailable' : `no ${layer} records`;
      return { layer, status: 'not-measured', reason, items };
    }
    if (items.length === 0) return { layer, status: 'no-expectation', items };
    const measured = items.filter((i) => i.outcome !== 'not-measured');
    if (measured.length === 0) {
      return { layer, status: 'not-measured', reason: 'no expected item could be evaluated', items };
    }
    return { layer, status: measured.some((i) => i.outcome === 'divergence') ? 'diverged' : 'matched', items };
  });
  const measuredLayers = layers.filter((l) => l.status === 'matched' || l.status === 'diverged').map((l) => l.layer);
  const notMeasuredLayers = layers.filter((l) => l.status === 'not-measured').map((l) => l.layer);

  // Divergences in first-divergence order.
  const divergences = entries
    .filter((e) => e.item.outcome === 'divergence')
    .sort(
      (a, b) =>
        a.item.timeMs! - b.item.timeMs! ||
        LAYER_ORDER.indexOf(a.item.layer) - LAYER_ORDER.indexOf(b.item.layer) ||
        a.order - b.order,
    )
    .map(({ item }): Divergence => {
      const base = {
        layer: item.layer,
        runtimeVersion: item.runtimeVersion,
        timeMs: item.timeMs!,
        timeBasis: item.timeBasis!,
        itemType: item.itemType,
        expected: item.expected,
        observed: item.observed ?? '',
      };
      return { ...base, description: describe(base) };
    });
  const first = divergences[0] ?? null;

  const outcome: ComparisonOutcome =
    first !== null
      ? { kind: 'divergence', first }
      : measuredLayers.length > 0
        ? { kind: 'match', measuredLayers }
        : { kind: 'not-measured' };

  const notMeasuredText =
    notMeasuredLayers.length === 0
      ? ''
      : ` Not measured: ${notMeasuredLayers
          .map((l) => {
            const reason = layers.find((x) => x.layer === l)?.reason;
            return reason === 'unavailable' ? `${l} (unavailable)` : l;
          })
          .join(', ')}.`;
  const statement =
    outcome.kind === 'divergence'
      ? `${outcome.first.description}${notMeasuredText}`
      : outcome.kind === 'match'
        ? `Observations match the expectation for the measured layers: ${measuredLayers.join(', ')}.${notMeasuredText}`
        : `Nothing could be compared: no layer was measured.${notMeasuredText}`;

  // "Reproduced" label per runtime, from player/observable records only.
  const anySignature = runtimes.map((rv) => reproducedSignature(expectation.items, rv)).find((s) => s !== null) ?? null;
  const reproduced: ReproducedReport = {
    signatureId: anySignature === null ? null : 'expected-signals',
    byRuntime: runtimes.map((rv) => {
      const signature = reproducedSignature(expectation.items, rv);
      const decision: ReproducedDecision =
        signature === null
          ? { reproduced: false, label: NOT_OBSERVED_LABEL }
          : decideReproduced(evidence, signature, { runtimeVersion: rv, ...(options.playerId ? { playerId: options.playerId } : {}) });
      return { runtimeVersion: rv, decision };
    }),
  };

  return {
    faultExperiment: expectation.faultExperiment,
    outcome,
    firstDivergence: first,
    divergences,
    layers,
    measuredLayers,
    notMeasuredLayers,
    statement,
    reproduced,
  };
}

function describeExpected(item: Extract<ExpectedItem, { layer: 'player' | 'observable' }>): string {
  switch (item.type) {
    case 'bufferedHole':
      return `buffered hole near ${range(item.start, item.end)}`;
    case 'noBufferedHole':
      return 'no buffered hole';
    case 'fragGap':
      return item.present ? 'fragGap' : 'no fragGap';
    case 'missingUri':
      return item.present ? 'missing-URI loader error' : 'no missing-URI loader error';
    case 'mediaTimeJump':
      return `presented mediaTime jump across ${range(item.from, item.to)}`;
  }
}
