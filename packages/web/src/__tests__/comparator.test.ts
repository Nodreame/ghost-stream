import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  builtInPresets,
  graftGhostStream,
  isTypedError,
  type GhostStreamOutput,
  type TimelineRecipe,
} from '@ghost-stream/core';
import { loadDonorTemplates, type DonorTemplates } from '../app-data';
import {
  buildF1Expectation,
  buildSenderExpectation,
  compare,
  encodeSenderExpectation,
  measureAllStructural,
  measureHoles,
  parseSenderExpectation,
  type ExpectedItem,
  type ParsedSenderExpectation,
  type StructuralMeasurement,
} from '../comparator';
import { NOT_OBSERVED_LABEL, type RuntimeVersion, type TelemetryRecord } from '../telemetry';

// ---------------------------------------------------------------------------
// Telemetry fixtures. Plain records, so the Comparator is tested on real shapes and no mocks.
// ---------------------------------------------------------------------------

let seq = 0;
const base = (t: number, runtimeVersion: RuntimeVersion = '1.7.4', playerId = 'left') => ({
  seq: seq++,
  t,
  runtimeVersion,
  playerId,
});
const bufferedRec = (
  t: number,
  holes: Array<[number, number]>,
  rv: RuntimeVersion = '1.7.4',
  playerId = 'left',
): TelemetryRecord => ({
  ...base(t, rv, playerId),
  layer: 'player',
  kind: 'buffered',
  ranges: [],
  holes,
  currentTime: null,
});
const hlsEvent = (t: number, name: string, rv: RuntimeVersion = '1.7.4'): TelemetryRecord => ({
  ...base(t, rv),
  layer: 'player',
  kind: 'hls-event',
  name,
  summary: {},
});
const rvfc = (t: number, mediaTime: number, rv: RuntimeVersion = '1.7.4'): TelemetryRecord => ({
  ...base(t, rv),
  layer: 'observable',
  kind: 'rvfc',
  mediaTime,
  presentationTime: t,
});
const unavailable = (t: number): TelemetryRecord => ({
  ...base(t),
  layer: 'observable',
  kind: 'layer-status',
  status: 'unavailable',
  reason: 'requestVideoFrameCallback is missing',
});
const structuralRecs = (ms: readonly StructuralMeasurement[], t = 1): TelemetryRecord[] =>
  ms.map((m) => ({ ...base(t), layer: 'structural', kind: 'structural', analysis: m.analysis, summary: m.summary }));

function parsed(items: ExpectedItem[], fault = 'F1'): ParsedSenderExpectation {
  const result = parseSenderExpectation(encodeSenderExpectation({ faultExperiment: fault, predictions: items }));
  if (result.kind !== 'ok') throw new Error(`fixture invalid: ${result.field} ${result.message}`);
  return result.value;
}

const F1_PLAYER: ExpectedItem = { layer: 'player', type: 'bufferedHole', start: 2, end: 3.25 };
const F1_JUMP: ExpectedItem = { layer: 'observable', type: 'mediaTimeJump', from: 2, to: 3.25 };
const F1_STRUCTURAL: ExpectedItem = {
  layer: 'structural',
  type: 'holes',
  holes: [
    { start: { num: 2n, den: 1n }, end: { num: 13n, den: 4n } },
  ],
};

// ---------------------------------------------------------------------------
// Real Core outputs for the builders
// ---------------------------------------------------------------------------

let donors: DonorTemplates;
beforeAll(async () => {
  const loaded = await loadDonorTemplates();
  if (isTypedError(loaded)) throw new Error(`donors failed: ${JSON.stringify(loaded)}`);
  donors = loaded;
});

function graft(presetId: string): { recipe: TimelineRecipe; output: GhostStreamOutput } {
  const preset = builtInPresets.find((p) => p.id === presetId);
  if (preset === undefined) throw new Error(`no preset ${presetId}`);
  const recipe = preset.build();
  const template = donors.byId[recipe.donorId as keyof DonorTemplates['byId']];
  const output = graftGhostStream(recipe, template);
  if (isTypedError(output)) throw new Error(`graft failed: ${JSON.stringify(output)}`);
  return { recipe, output };
}

// ---------------------------------------------------------------------------

describe('parseSenderExpectation', () => {
  it('round-trips an encoded expectation', () => {
    const value = parsed([F1_STRUCTURAL, F1_PLAYER, F1_JUMP]);
    expect(value.faultExperiment).toBe('F1');
    expect(value.items.map((i) => i.type)).toEqual(['holes', 'bufferedHole', 'mediaTimeJump']);
  });

  it('rejects malformed input with the failing field', () => {
    expect(parseSenderExpectation(null)).toMatchObject({ kind: 'invalid', field: '$' });
    expect(parseSenderExpectation({ schemaVersion: 2 })).toMatchObject({ kind: 'invalid', field: 'schemaVersion' });
    expect(
      parseSenderExpectation({
        schemaVersion: 1,
        structuralPredictions: [{ faultExperiment: 'F1', prediction: '{nope' }],
        senderObservations: [],
      }),
    ).toMatchObject({ kind: 'invalid', field: 'structuralPredictions[0].prediction' });
    expect(
      parseSenderExpectation({
        schemaVersion: 1,
        structuralPredictions: [{ faultExperiment: 'F1', prediction: '{"layer":"player","type":"teleport"}' }],
        senderObservations: [],
      }),
    ).toMatchObject({ kind: 'invalid' });
  });

  it('refuses an observation filed under another layer', () => {
    const encoded = encodeSenderExpectation({ faultExperiment: 'F1', predictions: [], senderObservations: [F1_PLAYER] });
    const tampered = {
      ...encoded,
      senderObservations: [{ ...encoded.senderObservations[0]!, evidenceLayer: 'observable' }],
    };
    expect(parseSenderExpectation(tampered)).toMatchObject({
      kind: 'invalid',
      field: 'senderObservations[0].evidenceLayer',
    });
  });
});

describe('compare: divergence and match', () => {
  it('F1 expectation matches a buffered hole [2.00, 3.25) on 1.7.4 and reads as reproduced from the player layer', () => {
    const expectation = parsed([F1_STRUCTURAL, F1_PLAYER, F1_JUMP]);
    const telemetry = [
      hlsEvent(10, 'manifestParsed'),
      bufferedRec(500, []),
      bufferedRec(900, [[2, 3.25]]),
    ];
    const result = compare(expectation, telemetry);
    expect(result.outcome.kind).toBe('match');
    expect(result.firstDivergence).toBeNull();
    expect(result.measuredLayers).toEqual(['player']);
    expect(result.notMeasuredLayers).toEqual(['structural', 'observable']);
    expect(result.statement).toMatch(/observations match the expectation for the measured layers: player/i);
    expect(result.statement).toMatch(/Not measured: structural, observable/);
    const decision = result.reproduced.byRuntime.find((r) => r.runtimeVersion === '1.7.4')!.decision;
    expect(decision.reproduced).toBe(true);
    if (decision.reproduced) expect(decision.evidence.every((e) => e.layer === 'player')).toBe(true);
  });

  it('F1 expectation against a player with no hole diverges at the player layer with runtime and time', () => {
    const expectation = parsed([F1_STRUCTURAL, F1_PLAYER, F1_JUMP]);
    const telemetry = [bufferedRec(200, []), bufferedRec(800, [])];
    const result = compare(expectation, telemetry);
    expect(result.outcome.kind).toBe('divergence');
    const first = result.firstDivergence!;
    expect(first).toMatchObject({
      layer: 'player',
      runtimeVersion: '1.7.4',
      timeMs: 800,
      timeBasis: 'end-of-observation',
      itemType: 'bufferedHole',
    });
    expect(first.expected).toContain('[2, 3.25)');
    expect(first.observed).toContain('holes seen: none');
    expect(first.description).toMatch(/player layer \(hls\.js 1\.7\.4, t=800 ms/);
    const decision = result.reproduced.byRuntime[0]!.decision;
    expect(decision).toEqual({ reproduced: false, label: NOT_OBSERVED_LABEL });
  });

  it('reports layers without data as not measured, never as a match', () => {
    const expectation = parsed([F1_STRUCTURAL, F1_PLAYER, F1_JUMP]);
    const result = compare(expectation, []);
    expect(result.outcome.kind).toBe('not-measured');
    expect(result.layers.map((l) => l.status)).toEqual(['not-measured', 'not-measured', 'not-measured']);
    expect(result.statement).not.toMatch(/match/i);
    expect(result.divergences).toEqual([]);
    expect(result.reproduced.byRuntime).toEqual([]);
  });

  it('marks the observable layer unavailable and still compares the player layer', () => {
    const expectation = parsed([F1_PLAYER, F1_JUMP]);
    const result = compare(expectation, [bufferedRec(100, [[2, 3.25]]), unavailable(5)]);
    const observable = result.layers.find((l) => l.layer === 'observable')!;
    expect(observable).toMatchObject({ status: 'not-measured', reason: 'unavailable' });
    expect(result.outcome).toEqual({ kind: 'match', measuredLayers: ['player'] });
    expect(result.statement).toContain('observable (unavailable)');
  });

  it('does not let one layer stand in for another', () => {
    // A player expectation, but only structural records that show a hole.
    const expectation = parsed([F1_PLAYER]);
    const result = compare(expectation, structuralRecs(measureHolesFor('f1-tfdt-jump')));
    expect(result.layers.find((l) => l.layer === 'player')!.status).toBe('not-measured');
    expect(result.layers.find((l) => l.layer === 'structural')!.status).toBe('no-expectation');
    expect(result.outcome.kind).toBe('not-measured');
  });

  it('orders the first divergence by telemetry time, then by layer', () => {
    const structuralHole: ExpectedItem = {
      layer: 'structural',
      type: 'holes',
      holes: [{ start: { num: 2n, den: 1n }, end: { num: 3n, den: 1n } }],
    };
    const expectation = parsed([F1_PLAYER, structuralHole]);
    const structural = (t: number): TelemetryRecord => ({
      ...base(t),
      layer: 'structural',
      kind: 'structural',
      analysis: 'holes',
      summary: { holes: '2..13/4', count: 1 },
    });

    // Player diverges first (t=300), structural later (t=5000).
    const a = compare(expectation, [bufferedRec(300, []), structural(5000)]);
    expect(a.divergences.map((d) => [d.layer, d.timeMs])).toEqual([
      ['player', 300],
      ['structural', 5000],
    ]);
    expect(a.firstDivergence?.layer).toBe('player');

    // Structural diverges first (t=100).
    const b = compare(expectation, [structural(100), bufferedRec(300, [])]);
    expect(b.firstDivergence).toMatchObject({ layer: 'structural', timeMs: 100, runtimeVersion: '1.7.4', timeBasis: 'record' });

    // Same time: layer order breaks the tie.
    const c = compare(expectation, [bufferedRec(100, []), structural(100)]);
    expect(c.firstDivergence?.layer).toBe('structural');
  });

  it('scopes a runtime-specific expectation and reports each runtime found', () => {
    const only174: ExpectedItem = { layer: 'player', type: 'bufferedHole', start: 2, end: 3.25, runtimeVersion: '1.7.4' };
    const expectation = parsed([only174]);
    const telemetry = [bufferedRec(100, [], '1.6.13'), bufferedRec(120, [[2, 3.25]], '1.7.4')];
    const both = compare(expectation, telemetry);
    expect(both.outcome.kind).toBe('match');
    expect(both.reproduced.byRuntime.map((r) => [r.runtimeVersion, r.decision.reproduced])).toEqual([
      ['1.6.13', false],
      ['1.7.4', true],
    ]);
    const general = compare(parsed([F1_PLAYER]), telemetry);
    expect(general.firstDivergence).toMatchObject({ layer: 'player', runtimeVersion: '1.6.13' });
    const scoped = compare(parsed([F1_PLAYER]), telemetry, { runtimeVersion: '1.7.4' });
    expect(scoped.outcome.kind).toBe('match');
  });

  it('can be limited to the player that played the original stream', () => {
    const expectation = parsed([F1_PLAYER]);
    const telemetry = [bufferedRec(100, [[2, 3.25]], '1.7.4', 'left'), bufferedRec(110, [], '1.7.4', 'right')];
    expect(compare(expectation, telemetry, { playerId: 'left' }).outcome.kind).toBe('match');
    expect(compare(expectation, telemetry, { playerId: 'right' }).firstDivergence?.layer).toBe('player');
  });

  it('compares the observable layer with presented-frame jumps', () => {
    const expectation = parsed([F1_JUMP]);
    const jump = compare(expectation, [rvfc(10, 1.9), rvfc(50, 3.3)]);
    expect(jump.outcome).toEqual({ kind: 'match', measuredLayers: ['observable'] });
    const smooth = compare(expectation, [rvfc(10, 1.9), rvfc(50, 1.95)]);
    expect(smooth.firstDivergence).toMatchObject({ layer: 'observable', timeMs: 50 });
    expect(smooth.firstDivergence?.observed).toContain('largest step: 1.9 -> 1.95');
    // One frame is not enough to claim anything.
    expect(compare(expectation, [rvfc(10, 1.9)]).outcome.kind).toBe('not-measured');
  });

  it('compares structural values exactly and reports the structural record runtime and time', () => {
    const expectation = parsed([F1_STRUCTURAL]);
    const wrong: TelemetryRecord = {
      ...base(42, '1.6.13'),
      layer: 'structural',
      kind: 'structural',
      analysis: 'holes',
      summary: { holes: '2..3', count: 1 },
    };
    const result = compare(expectation, [wrong]);
    expect(result.firstDivergence).toMatchObject({
      layer: 'structural',
      runtimeVersion: '1.6.13',
      timeMs: 42,
      expected: 'holes 2..13/4',
      observed: 'holes 2..3',
    });
  });

  it('F2 phantom gap: fragGap present matches, absent diverges', () => {
    const phantom = parsed(
      [
        { layer: 'player', type: 'fragGap', present: true },
        { layer: 'player', type: 'missingUri', present: false },
      ],
      'F2',
    );
    expect(compare(phantom, [hlsEvent(5, 'manifestParsed'), hlsEvent(20, 'fragGap')]).outcome.kind).toBe('match');
    const none = compare(phantom, [hlsEvent(5, 'manifestParsed'), hlsEvent(20, 'fragLoaded')]);
    expect(none.firstDivergence).toMatchObject({ layer: 'player', itemType: 'fragGap', observed: 'no fragGap event' });
  });
});

function measureHolesFor(presetId: string): StructuralMeasurement[] {
  return [measureHoles(graft(presetId).output)];
}

describe('sender expectation builders', () => {
  const cases: Array<[string, 'F1' | 'F2' | 'F3' | 'F4' | 'F5']> = [
    ['f1-tfdt-jump', 'F1'],
    ['f2-phantom-gap', 'F2'],
    ['f2-missing-segment', 'F2'],
    ['f3-av-offset-drift', 'F3'],
    ['f4-extinf-divergence', 'F4'],
    ['f5-absorbed-jump', 'F5'],
    ['f5-boundary-jump', 'F5'],
  ];

  it.each(cases)('%s: JSON-serializable, parseable, free of customer-derived strings', (presetId, fault) => {
    const { recipe, output } = graft(presetId);
    const expectation = buildSenderExpectation(fault, { recipe, output });
    const text = JSON.stringify(expectation); // throws on BigInt
    expect(text).not.toMatch(/https?:|\.mp4|\.m4s|\.m3u8|CONFIDENTIAL|sample-confidential/i);
    const result = parseSenderExpectation(JSON.parse(text));
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.value.faultExperiment).toBe(fault);
      expect(result.value.items.length).toBeGreaterThan(0);
    }
  });

  it.each(cases)('%s: its own structural measurements match the expectation exactly', (presetId, fault) => {
    const { recipe, output } = graft(presetId);
    const parsedResult = parseSenderExpectation(buildSenderExpectation(fault, { recipe, output }));
    if (parsedResult.kind !== 'ok') throw new Error('invalid');
    const result = compare(parsedResult.value, structuralRecs(measureAllStructural(output)));
    expect(result.firstDivergence).toBeNull();
    expect(result.outcome).toEqual({ kind: 'match', measuredLayers: ['structural'] });
  });

  it('F1 carries the [2.00, 3.25) hole from analyzeF1Hole and predicts player and observable signals', () => {
    const { output } = graft('f1-tfdt-jump');
    const value = parseSenderExpectation(buildSenderExpectation('F1', { recipe: graft('f1-tfdt-jump').recipe, output }));
    if (value.kind !== 'ok') throw new Error('invalid');
    expect(value.value.items).toEqual([
      F1_STRUCTURAL,
      { layer: 'player', type: 'bufferedHole', start: 2, end: 3.25 },
      { layer: 'observable', type: 'mediaTimeJump', from: 2, to: 3.25 },
    ]);
    // A prediction is never filed as a sender observation.
    expect(buildSenderExpectation('F1', { recipe: graft('f1-tfdt-jump').recipe, output }).senderObservations).toEqual([]);
  });

  it('F2 distinguishes a phantom gap from a missing segment; F5 predicts no player behavior', () => {
    const phantom = graft('f2-phantom-gap');
    const missing = graft('f2-missing-segment');
    const typesOf = (e: ReturnType<typeof buildSenderExpectation>): ExpectedItem[] => {
      const r = parseSenderExpectation(e);
      if (r.kind !== 'ok') throw new Error('invalid');
      return [...r.value.items];
    };
    expect(typesOf(buildSenderExpectation('F2', phantom))).toEqual([
      { layer: 'structural', type: 'segmentTags', gap: [1], missing: [] },
      { layer: 'player', type: 'fragGap', present: true },
      { layer: 'player', type: 'missingUri', present: false },
    ]);
    expect(typesOf(buildSenderExpectation('F2', missing))).toEqual([
      { layer: 'structural', type: 'segmentTags', gap: [], missing: [1] },
      { layer: 'player', type: 'fragGap', present: false },
      { layer: 'player', type: 'missingUri', present: true },
    ]);
    expect(typesOf(buildSenderExpectation('F5', graft('f5-boundary-jump'))).map((i) => i.layer)).toEqual(['structural']);
  });

  it('records real sender observations under their own layer and rejects a mismatched fault', () => {
    const observed = buildF1Expectation(null, { senderObservations: [F1_PLAYER, F1_JUMP] });
    expect(observed.senderObservations.map((o) => o.evidenceLayer)).toEqual(['player', 'observable']);
    expect(parseSenderExpectation(observed).kind).toBe('ok');
    const { recipe, output } = graft('f1-tfdt-jump');
    expect(() => buildSenderExpectation('F3', { recipe, output })).toThrow(RangeError);
  });
});

describe('import graph', () => {
  const srcRoot = join(__dirname, '..');
  const coreSrc = join(__dirname, '..', '..', '..', 'core', 'src');

  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? walk(full) : full.endsWith('.ts') ? [full] : [];
    });
  const specifiers = (file: string): string[] =>
    [...readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);

  it('Core imports neither the comparator nor @ghost-stream/web', () => {
    const files = walk(coreSrc);
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      for (const spec of specifiers(file)) {
        expect(spec, `${file} imports ${spec}`).not.toMatch(/comparator|@ghost-stream\/web/);
      }
    }
  });

  it('telemetry does not import the comparator', () => {
    for (const file of walk(join(srcRoot, 'telemetry'))) {
      for (const spec of specifiers(file)) expect(spec, `${file} imports ${spec}`).not.toMatch(/comparator/);
    }
  });
});
