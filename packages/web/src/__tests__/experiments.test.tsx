/**
 * Fault_Experiment panel tests (task 16.5; Requirements 18.5, 18.7, 8.2, 8.4, 8.6, 9.x - 12.x, 13.2;
 * Architecture Invariant 2).
 *
 * Real pieces: the bundled donors, Core's grafter, patch engine and analyses, the shared
 * `TelemetryCollector`, and the React panel. Playback evidence is injected only through the
 * collector's public media-element hooks, the same path a browser uses.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { applyCandidatePatch, buildF3Recipe, isTypedError } from '@ghost-stream/core';
import type { GhostStreamOutput } from '@ghost-stream/core';
import { buildInitialState, loadDonorTemplates } from '../app-data';
import type { DonorTemplates, InitialState } from '../app-data';
import { f1StatusFor } from '../engine';
import {
  EXPERIMENTS,
  FAULT_IDS,
  NONE_RECORDED_TEXT,
  NOT_MEASURED_TEXT,
  NO_SIGNATURE_LABEL,
  UNAVAILABLE_TEXT,
  buildExperimentModel,
  buildLedger,
  buildRuntimeRows,
  getExperiment,
  isExperimentModelError,
  predictF4Selection,
  registerExperimentView,
} from '../experiments';
import type { CaseModel, ExperimentModel, FaultId, RuntimeRow } from '../experiments';
import { NOT_OBSERVED_LABEL, TelemetryCollector } from '../telemetry';
import type { PerformanceSource, PlayerContext, RvfcMetadata, TelemetryVideo } from '../telemetry';
import { TelemetryProvider } from '../telemetry/react';
import { AppShell, ExperimentPanel, WorkbenchProvider, createWorkbenchStore } from '../ui';
import { InitialStateProvider } from '../ui/use-initial-state';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------------------------
// Fixtures

let donors: DonorTemplates;
let state: InitialState;

beforeAll(async () => {
  const loaded = await loadDonorTemplates();
  if (isTypedError(loaded)) throw new Error(`donors failed: ${JSON.stringify(loaded)}`);
  donors = loaded as DonorTemplates;
  const built = await buildInitialState();
  if (isTypedError(built)) throw new Error(`initial state failed: ${JSON.stringify(built)}`);
  state = built as InitialState;
});

function model(faultId: FaultId): ExperimentModel {
  const built = buildExperimentModel(faultId, donors);
  if (isExperimentModelError(built)) throw new Error(`${faultId} failed: ${JSON.stringify(built)}`);
  return built;
}

function caseOf(faultId: FaultId, caseId: string): CaseModel {
  const found = model(faultId).cases.find((c) => c.caseId === caseId);
  if (found === undefined) throw new Error(`no case ${caseId}`);
  return found;
}

const finding = (c: CaseModel, id: string) => c.findings.find((f) => f.id === id);

/** A media element the collector can read, driven the way a browser drives it. */
class FakeVideo implements TelemetryVideo {
  ranges: Array<[number, number]> = [];
  private readonly listeners = new Map<string, Set<() => void>>();
  private frame: ((now: number, metadata: RvfcMetadata) => void) | null = null;
  requestVideoFrameCallback?: (cb: (now: number, metadata: RvfcMetadata) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;

  constructor(withRvfc = true) {
    if (withRvfc) {
      this.requestVideoFrameCallback = (cb) => {
        this.frame = cb;
        return 1;
      };
      this.cancelVideoFrameCallback = () => {
        this.frame = null;
      };
    }
  }
  get buffered() {
    const ranges = this.ranges;
    return { length: ranges.length, start: (i: number) => ranges[i]![0], end: (i: number) => ranges[i]![1] };
  }
  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string): void {
    for (const l of [...(this.listeners.get(type) ?? [])]) l();
  }
  present(mediaTime: number): void {
    this.frame?.(0, { mediaTime, presentationTime: 0 });
  }
  /** Sets `buffered` and lets the collector sample it, as a `progress` event does. */
  buffer(ranges: Array<[number, number]>): void {
    this.ranges = ranges;
    this.fire('progress');
  }
}

const ctx = (playerId: string, runtimeVersion: '1.7.4' | '1.6.13' = '1.7.4'): PlayerContext => ({ playerId, runtimeVersion });
const F1_HOLE: Array<[number, number]> = [
  [0, 2],
  [3.25, 5.25],
];

/** Injects a real buffered-hole sample for `playerId`, as a playing browser would. */
function injectHole(collector: TelemetryCollector, playerId: string, runtimeVersion: '1.7.4' | '1.6.13', ranges = F1_HOLE): FakeVideo {
  const video = new FakeVideo();
  collector.attachMedia(video, ctx(playerId, runtimeVersion));
  video.buffer(ranges);
  return video;
}

const row = (rows: readonly RuntimeRow[], caseId: string, runtime: string): RuntimeRow => {
  const found = rows.find((r) => r.caseId === caseId && r.runtimeVersion === runtime);
  if (found === undefined) throw new Error(`no row ${caseId} ${runtime}`);
  return found;
};

// ---------------------------------------------------------------------------------------------
// Catalog and model

describe('catalog', () => {
  it('has exactly F1 to F5, each with a plain-English summary, a public donor and at least one case', () => {
    expect(EXPERIMENTS.map((e) => e.id)).toEqual(['F1', 'F2', 'F3', 'F4', 'F5']);
    expect([...FAULT_IDS]).toEqual(['F1', 'F2', 'F3', 'F4', 'F5']);
    for (const e of EXPERIMENTS) {
      expect(e.summary.length).toBeGreaterThan(20);
      expect(['donor-video-2s', 'donor-av-beat']).toContain(e.donorId);
      expect(e.cases.length).toBeGreaterThan(0);
    }
    expect(getExperiment('F2').cases.map((c) => c.id)).toEqual(['phantom-gap', 'missing-segment']);
    expect(getExperiment('F5').cases.map((c) => c.id)).toEqual(['absorbed-30s', 'boundary-2s']);
    expect(getExperiment('F3').donorId).toBe('donor-av-beat');
  });

  it('defines a signature only where player or observable evidence can support it', () => {
    expect(getExperiment('F1').cases[0]!.signature).not.toBeNull();
    expect(getExperiment('F2').cases.map((c) => c.signature?.id)).toEqual(['fragGap', 'missing-uri']);
    for (const id of ['F3', 'F4'] as const) {
      const c = getExperiment(id).cases[0]!;
      expect(c.signature).toBeNull();
      expect(c.noSignatureNote).not.toBeNull();
    }
    for (const c of getExperiment('F5').cases) expect(c.signature?.layers).not.toContain('structural');
  });

  it('gives F1 the hero player and every other experiment its own players', () => {
    expect(getExperiment('F1').cases[0]!.playerIds).toEqual(['right']);
    const others = EXPERIMENTS.filter((e) => e.id !== 'F1').flatMap((e) => e.cases.flatMap((c) => c.playerIds));
    expect(others).not.toContain('right');
    expect(new Set(others).size).toBe(others.length);
  });
});

describe('experiment models', () => {
  it('builds F1 to F5 from the real donors without error, all findings structural', () => {
    for (const id of FAULT_IDS) {
      const built = buildExperimentModel(id, donors);
      expect(isExperimentModelError(built)).toBe(false);
      const m = built as ExperimentModel;
      expect(m.cases.length).toBe(getExperiment(id).cases.length);
      for (const c of m.cases) {
        expect(c.findings.length).toBeGreaterThan(0);
        for (const f of c.findings) expect(f.layer).toBe('structural');
        expect(c.disclosure.length).toBeGreaterThan(0);
        expect(c.disclosure[0]!.field).toBe('baseShift');
      }
    }
  });

  it('returns a typed error instead of throwing when the donor is missing', () => {
    const empty = { manifest: donors.manifest, byId: {} } as unknown as DonorTemplates;
    const built = buildExperimentModel('F1', empty);
    expect(isExperimentModelError(built)).toBe(true);
    if (isExperimentModelError(built)) expect(built).toMatchObject({ kind: 'ExperimentModelError', stage: 'donor', faultId: 'F1' });
  });

  it('F1: the patch turns segments[1].discontinuity false to true and the hole is [2.00, 3.25) of 1.25 s', () => {
    const c = caseOf('F1', 'default');
    expect(c.patch).toMatchObject({ field: 'segments[1].discontinuity', before: 'false', after: 'true', noop: false });
    expect(c.patch!.lines.map((l) => l.sign)).toEqual(['-', '+']);
    const hole = finding(c, 'hole')!;
    expect(hole.value).toContain('[2.00, 3.25)');
    expect(hole.value).toContain('1.25 s');
    expect(finding(c, 'tfdt-starts')!.value).toBe('0.00 · 3.25 · 5.25 · 7.25 s');
    expect(finding(c, 'discontinuity-tag')!.value).toBe('none in the playlist');
    expect(c.output.playlistText).not.toContain('#EXT-X-DISCONTINUITY');
  });

  it('F2: the phantom case has the tag and its file, the missing case has neither the tag nor the file', () => {
    const phantom = caseOf('F2', 'phantom-gap');
    expect(finding(phantom, 'gap-tag')!.value).toBe('on segment 2');
    expect(finding(phantom, 'phantom-gap')!.value).toContain('s2.m4s present in the output');
    expect(phantom.patch).toMatchObject({ field: 'segments[1].gap', before: 'true', after: 'false' });

    const missing = caseOf('F2', 'missing-segment');
    expect(finding(missing, 'gap-tag')!.value).toBe('no tag in the playlist');
    expect(finding(missing, 'missing-segment')!.value).toContain('s2.m4s absent from the output');
    expect(missing.patch).toBeNull();
    expect(missing.patchNote).toContain('no #EXT-X-GAP tag');
  });

  it('F3: shows the signed AV_Delta per segment and baseShift, with one patch field f3.offset/drift', () => {
    const c = caseOf('F3', 'default');
    expect(finding(c, 'av-delta')!.value).toBe('+0.100 s · +0.110 s · +0.120 s · +0.130 s');
    expect(finding(c, 'base-shift')!.value).toBe('0.000 s');
    expect(c.patch).toMatchObject({ field: 'f3.offset/drift' });
    expect(c.disclosure.find((i) => i.field === 'f3.offset')!.value).toBe('1/10');
  });

  it('F3: a negative offset preset puts a non-zero baseShift into the disclosure items and keeps AV_Delta signed', () => {
    const built = buildExperimentModel('F3', donors, {
      f3: { offset: { num: -1n, den: 10n }, drift: { num: 0n, den: 1n } },
    });
    expect(isExperimentModelError(built)).toBe(false);
    const c = (built as ExperimentModel).cases[0]!;
    const base = c.disclosure.find((i) => i.field === 'baseShift')!;
    expect(base.value).not.toBe('0/1');
    expect(base.value).toBe('1/10');
    expect(finding(c, 'base-shift')!.value).toBe('+0.100 s');
    expect(finding(c, 'av-delta')!.value).toBe('-0.100 s · -0.100 s · -0.100 s · -0.100 s');
    // The same value comes straight from Core's builder: the panel invents nothing.
    expect(buildF3Recipe({ num: -1n, den: 10n }, { num: 0n, den: 1n }).baseShift).toEqual({ num: 1n, den: 10n });
  });

  it('F4: playlist and media bounds diverge and the cold versus warm selection is predicted, not observed', () => {
    const c = caseOf('F4', 'default');
    expect(finding(c, 'playlist-bounds')!.value).toBe('2.00 · 4.00 · 6.00 · 8.00 s');
    expect(finding(c, 'media-bounds')!.value).toBe('2.00 · 5.00 · 7.00 · 9.00 s');
    expect(finding(c, 'bounds-divergence')!.value).toContain('segment 2, segment 3, segment 4');
    const prediction = finding(c, 'seek-prediction')!;
    expect(prediction.value).toContain('4.50 s falls in segment 3 by playlist bounds and segment 2 by media bounds');
    expect(prediction.detail).toContain('No player has selected a segment yet');
    expect(c.patch).toMatchObject({ field: 'segments[1].extinf', before: '2 s (2.000 s)', after: '3 s (3.000 s)' });
  });

  it('F4: predictF4Selection reports no prediction when the bounds agree', () => {
    const r = (n: bigint) => ({ num: n, den: 1n });
    expect(predictF4Selection([r(2n), r(4n)], [r(2n), r(4n)])).toBeNull();
    expect(predictF4Selection([r(2n), r(4n)], [r(2n), r(5n)])).toEqual({ targetS: 4.5, playlistSegment: null, mediaSegment: 1 });
  });

  it('F5: builds the +30.0 s and +2.00 s cases, each with its own hole and the discontinuity patch', () => {
    const m = model('F5');
    expect(m.cases.map((c) => c.caseId)).toEqual(['absorbed-30s', 'boundary-2s']);
    const absorbed = m.cases[0]!;
    const boundary = m.cases[1]!;
    expect(finding(absorbed, 'hole')!.value).toContain('[2.00, 32.00)');
    expect(finding(absorbed, 'jump')!.value).toBe('+30.00 s');
    expect(finding(boundary, 'hole')!.value).toContain('[2.00, 4.00)');
    expect(finding(boundary, 'jump')!.value).toBe('+2.00 s');
    for (const c of m.cases) expect(c.patch).toMatchObject({ field: 'segments[1].discontinuity', before: 'false', after: 'true' });
  });

  it('every patch changes exactly one field and leaves mdat, baseShift and other segments untouched', () => {
    for (const id of FAULT_IDS) {
      for (const c of model(id).cases) {
        if (c.patch === null) continue;
        const patched = applyCandidatePatch(c.output as GhostStreamOutput, id);
        if (isTypedError(patched)) throw new Error(`patch failed: ${JSON.stringify(patched)}`);
        const before = c.output;
        const after = patched.output;
        const changed: string[] = [];
        before.playlist.segments.forEach((s, i) => {
          const t = after.playlist.segments[i]!;
          if (s.discontinuity !== t.discontinuity) changed.push(`segments[${i}].discontinuity`);
          if (s.gap !== t.gap) changed.push(`segments[${i}].gap`);
          if (s.extinf.num * t.extinf.den !== t.extinf.num * s.extinf.den) changed.push(`segments[${i}].extinf`);
          if (s.uri !== t.uri) changed.push(`segments[${i}].uri`);
        });
        const f3Before = before.recipe.f3;
        const f3After = after.recipe.f3;
        if (f3Before !== undefined && f3After !== undefined) {
          if (f3Before.offset.num !== f3After.offset.num || f3Before.drift.num !== f3After.drift.num) changed.push('f3.offset/drift');
        }
        expect(changed, `${id}/${c.caseId}`).toEqual([c.patch.field]);
        expect(after.baseShift).toBe(before.baseShift);
        expect(after.initSegment).toBe(before.initSegment);
        if (id !== 'F3') after.mediaSegments.forEach((bytes, i) => expect(bytes).toBe(before.mediaSegments[i]));
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Ledger and labels (pure)

describe('evidence ledger', () => {
  it('shows none recorded for player and observable without data, with the structural count', () => {
    const rows = buildLedger([], ['right'], 3);
    expect(rows.map((r) => [r.layer, r.text])).toEqual([
      ['structural', 'recorded (3)'],
      ['player', NONE_RECORDED_TEXT],
      ['observable', NONE_RECORDED_TEXT],
    ]);
    expect(buildLedger([], ['right'], 0)[0]!.text).toBe(NONE_RECORDED_TEXT);
  });

  it('counts injected player and observable records of the experiment players only', () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    const video = injectHole(collector, 'right', '1.7.4');
    video.present(1.5);
    video.present(3.3);
    injectHole(collector, 'other-player', '1.7.4'); // not an experiment player
    const rows = buildLedger(collector.records, ['right'], 2);
    const player = rows.find((r) => r.layer === 'player')!;
    const observable = rows.find((r) => r.layer === 'observable')!;
    expect(player.state).toBe('recorded');
    expect(player.count).toBeGreaterThan(0);
    expect(player.text).toBe(`recorded (${player.count})`);
    expect(observable).toMatchObject({ state: 'recorded', count: 2, text: 'recorded (2)' });
    const otherOnly = buildLedger(collector.records, ['nobody'], 0);
    expect(otherOnly.map((r) => r.text)).toEqual([NONE_RECORDED_TEXT, NONE_RECORDED_TEXT, NONE_RECORDED_TEXT]);
  });

  it('does not count stimuli or structural records as player or observable data, and reports an unavailable observable layer', () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    collector.recordStimulus(ctx('right'), 'seek', 'harness', 3);
    collector.recordStructural(ctx('right'), 'holes', { holes: '[2,3.25)' });
    let rows = buildLedger(collector.records, ['right'], 1);
    expect(rows.find((r) => r.layer === 'player')!.text).toBe(NONE_RECORDED_TEXT);
    expect(rows.find((r) => r.layer === 'observable')!.text).toBe(NONE_RECORDED_TEXT);

    collector.attachMedia(new FakeVideo(false), ctx('right')); // no requestVideoFrameCallback
    rows = buildLedger(collector.records, ['right'], 1);
    expect(rows.find((r) => r.layer === 'observable')).toMatchObject({ state: 'unavailable', text: UNAVAILABLE_TEXT });
  });
});

describe('runtime status labels', () => {
  const f1 = getExperiment('F1');

  it('says structurally present, not observed and not measured when nothing was recorded', () => {
    const rows = buildRuntimeRows([], f1);
    expect(rows.map((r) => r.runtimeVersion)).toEqual(['1.7.4', '1.6.13']);
    for (const r of rows) {
      expect(r.label).toBe(NOT_OBSERVED_LABEL);
      expect(r.label).toBe('structurally present, not observed');
      expect(r.reproduced).toBe(false);
      expect(r.measurement.text).toBe(NOT_MEASURED_TEXT);
    }
  });

  it('never labels reproduced from structural records, stimuli or layer-status notes', () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    collector.recordStructural(ctx('right'), 'holes', { holes: '[2.00,3.25)', count: 1 });
    collector.recordStimulus(ctx('right'), 'seek', 'harness', 3.3);
    collector.attachMedia(new FakeVideo(false), ctx('right'));
    for (const r of buildRuntimeRows(collector.records, f1)) {
      expect(r.reproduced).toBe(false);
      expect(r.label).toBe(NOT_OBSERVED_LABEL);
    }
  });

  it('labels a runtime reproduced from a real buffered hole, and the label equals the hero F1 label', () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    injectHole(collector, 'right', '1.7.4');
    const rows = buildRuntimeRows(collector.records, f1);
    const r174 = row(rows, 'default', '1.7.4');
    expect(r174.reproduced).toBe(true);
    expect(r174.label).toBe('REPRODUCED (player evidence)');
    expect(r174.layers).toEqual(['player']);
    expect(r174.measurement.measured).toBe(true);
    const hero = f1StatusFor(collector.records, { playerId: 'right', runtimeVersion: '1.7.4', structurallyPresent: true });
    expect(r174.label).toBe(hero.label);
  });

  it('keeps the runtimes independent: records stamped 1.6.13 do not flip 1.7.4', () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    injectHole(collector, 'right', '1.6.13');
    const rows = buildRuntimeRows(collector.records, f1);
    expect(row(rows, 'default', '1.6.13').reproduced).toBe(true);
    const other = row(rows, 'default', '1.7.4');
    expect(other.reproduced).toBe(false);
    expect(other.label).toBe(NOT_OBSERVED_LABEL);
    expect(other.measurement.text).toBe(NOT_MEASURED_TEXT);
  });

  it('never labels F3 or F4 reproduced: no signature is defined, whatever is recorded', () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    collector.recordAudioOnset(ctx('f3-ghost'), 1.0, 0.5);
    injectHole(collector, 'f4-cold', '1.7.4');
    injectHole(collector, 'f4-warm', '1.6.13');
    for (const id of ['F3', 'F4'] as const) {
      for (const r of buildRuntimeRows(collector.records, getExperiment(id))) {
        expect(r.hasSignature).toBe(false);
        expect(r.reproduced).toBe(false);
        expect(r.label).toBe(NO_SIGNATURE_LABEL);
        expect(r.note).not.toBeNull();
      }
    }
    // The records still show up as measured data: the label is about the claim, not the data.
    expect(row(buildRuntimeRows(collector.records, getExperiment('F3')), 'default', '1.7.4').measurement.observable).toBe(1);
  });

  it('keeps experiments apart by player: F1 playback records never label F2 or F5', () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    injectHole(collector, 'right', '1.7.4', [
      [0, 2],
      [4, 6],
    ]);
    collector.recordLoaderError(ctx('right'), 'missing URI: ghost/s2.m4s');
    for (const id of ['F2', 'F5'] as const) {
      for (const r of buildRuntimeRows(collector.records, getExperiment(id))) {
        expect(r.reproduced).toBe(false);
        expect(r.label).toBe(NOT_OBSERVED_LABEL);
        expect(r.measurement.text).toBe(NOT_MEASURED_TEXT);
      }
    }
  });

  it('F2: fragGap and a missing-URI error each label only their own case', () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    collector.recordLoaderError(ctx('f2-missing'), 'missing URI: ghost/s2.m4s');
    const rows = buildRuntimeRows(collector.records, getExperiment('F2'));
    expect(row(rows, 'missing-segment', '1.7.4')).toMatchObject({ reproduced: true, label: 'REPRODUCED (player evidence)' });
    expect(row(rows, 'phantom-gap', '1.7.4').reproduced).toBe(false);
    expect(row(rows, 'missing-segment', '1.6.13').reproduced).toBe(false);
  });

  it('F5: a hole at the +2.00 s boundary on one runtime leaves the other runtime and the absorbed case alone, and keeps the hypothesis', () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    injectHole(collector, 'f5-boundary-1.6.13', '1.6.13', [
      [0, 2],
      [4, 6],
    ]);
    const rows = buildRuntimeRows(collector.records, getExperiment('F5'));
    expect(row(rows, 'boundary-2s', '1.6.13').reproduced).toBe(true);
    expect(row(rows, 'boundary-2s', '1.7.4').reproduced).toBe(false);
    expect(row(rows, 'absorbed-30s', '1.6.13').reproduced).toBe(false);
    expect(row(rows, 'boundary-2s', '1.7.4').hypothesis).toMatch(/Hypothesis, not a finding/);
    expect(row(rows, 'absorbed-30s', '1.7.4').hypothesis).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// The React panel

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function Providers(props: { collector: TelemetryCollector; ready?: boolean; children: ReactNode }) {
  const value =
    props.ready === false ? ({ status: 'loading' } as const) : ({ status: 'ready', state } as const);
  return (
    <TelemetryProvider collector={props.collector}>
      <InitialStateProvider value={value}>{props.children}</InitialStateProvider>
    </TelemetryProvider>
  );
}

async function mountPanel(collector = new TelemetryCollector(), options: { ready?: boolean } = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <WorkbenchProvider>
        <Providers collector={collector} {...(options.ready !== undefined ? { ready: options.ready } : {})}>
          <ExperimentPanel />
        </Providers>
      </WorkbenchProvider>,
    );
  });
  mounted.push({ root, container });
  return { container, collector };
}

const q = (c: HTMLElement, id: string): HTMLElement | null => c.querySelector<HTMLElement>(`[data-testid="${id}"]`);
function must(c: HTMLElement, id: string): HTMLElement {
  const el = q(c, id);
  if (el === null) throw new Error(`missing [data-testid="${id}"]`);
  return el;
}
const click = async (el: Element): Promise<void> => {
  await act(async () => {
    (el as HTMLElement).click();
  });
};

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(() => Promise.reject(new Error('network is forbidden in this test')));
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubGlobal('XMLHttpRequest', vi.fn());
});
afterEach(async () => {
  vi.useRealTimers();
  for (const m of mounted.splice(0)) {
    await act(async () => m.root.unmount());
    m.container.remove();
  }
  vi.unstubAllGlobals();
});

describe('ExperimentPanel', () => {
  it('opens on F1 with structural findings, the patch diff and the disclosure, with no export gate involved', async () => {
    const { container } = await mountPanel();
    expect(must(container, 'experiment-panel').getAttribute('data-fault')).toBe('F1');
    expect(must(container, 'experiment-F1').getAttribute('aria-checked')).toBe('true');

    expect(must(container, 'finding-default-hole').textContent).toContain('[2.00, 3.25) · 1.25 s');
    expect(must(container, 'findings-default').querySelector('[data-layer="structural"]')).not.toBeNull();

    const diff = must(container, 'patch-diff-default');
    expect(diff.getAttribute('data-field')).toBe('segments[1].discontinuity');
    expect(must(container, 'patch-line-default-before').textContent).toContain('segments[1].discontinuity: false');
    expect(must(container, 'patch-line-default-after').textContent).toContain('segments[1].discontinuity: true');
    expect(must(container, 'patch-line-default-after').getAttribute('data-sign')).toBe('+');

    const details = must(container, 'disclosure-default').querySelector('details')!;
    expect(details.hasAttribute('open')).toBe(true);
    expect(must(container, 'disclosure-list-default').textContent).toContain('tracks[trackId=1].tickBoundaries[1]');
    expect(must(container, 'disclosure-list-default').textContent).toContain('3250');
    expect(q(container, 'disclosure-gate-slot')).not.toBeNull();
  });

  it('never reads a disclosure gate state: the panel source has no gate or confirmation state', () => {
    const source = readFileSync(join(__dirname, '..', 'ui', 'experiment-panel.tsx'), 'utf8');
    expect(source).not.toMatch(/useDisclosureGate|gateState|unconfirmed|confirmed\b|setConfirm|disclosureGate\b/);
    expect(source).not.toMatch(/graftGhostStream/);
    const model = readFileSync(join(__dirname, '..', 'experiments', 'model.ts'), 'utf8');
    expect(model).not.toMatch(/^import .*(telemetry|comparator)/m);
  });

  it('shows the ledger as none recorded and the runtime rows as structurally present, not observed, before playback', async () => {
    const { container } = await mountPanel();
    expect(must(container, 'ledger-structural').getAttribute('data-state')).toBe('recorded');
    expect(must(container, 'ledger-player').textContent).toContain(NONE_RECORDED_TEXT);
    expect(must(container, 'ledger-observable').textContent).toContain(NONE_RECORDED_TEXT);
    expect(must(container, 'ledger-summary').textContent).toContain('no data: player, observable');
    for (const rv of ['1.7.4', '1.6.13']) {
      expect(must(container, `runtime-label-default-${rv}`).textContent).toBe('structurally present, not observed');
      expect(must(container, `runtime-measured-default-${rv}`).textContent).toBe(NOT_MEASURED_TEXT);
      expect(must(container, `runtime-row-default-${rv}`).getAttribute('data-reproduced')).toBe('false');
    }
    expect(container.textContent).not.toContain('REPRODUCED');
  });

  it('updates the ledger and only the matching runtime row when real records arrive', async () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    const { container } = await mountPanel(collector);
    vi.useFakeTimers();
    await act(async () => {
      injectHole(collector, 'right', '1.6.13');
      vi.advanceTimersByTime(300);
    });
    expect(must(container, 'ledger-player').getAttribute('data-state')).toBe('recorded');
    expect(must(container, 'ledger-player').textContent).toMatch(/recorded \(\d+\)/);
    expect(must(container, 'runtime-label-default-1.6.13').textContent).toBe('REPRODUCED (player evidence)');
    expect(must(container, 'runtime-row-default-1.6.13').getAttribute('data-reproduced')).toBe('true');
    expect(must(container, 'runtime-label-default-1.7.4').textContent).toBe('structurally present, not observed');
    expect(must(container, 'runtime-measured-default-1.7.4').textContent).toBe(NOT_MEASURED_TEXT);
    expect(must(container, 'runtime-measured-default-1.6.13').textContent).toMatch(/^measured · player \d+/);
  });

  it('F2: shows both cases, the phantom patch, and no patch for the missing-segment counter-example', async () => {
    const { container } = await mountPanel();
    await click(must(container, 'experiment-F2'));
    expect(must(container, 'experiment-panel').getAttribute('data-fault')).toBe('F2');
    expect(must(container, 'finding-phantom-gap-gap-tag').textContent).toContain('on segment 2');
    expect(must(container, 'finding-missing-segment-gap-tag').textContent).toContain('no tag in the playlist');
    expect(must(container, 'patch-diff-phantom-gap').getAttribute('data-field')).toBe('segments[1].gap');
    expect(must(container, 'patch-none-missing-segment').textContent).toContain('No candidate patch applies');
    expect(q(container, 'patch-diff-missing-segment')).toBeNull();
    for (const caseId of ['phantom-gap', 'missing-segment']) {
      for (const rv of ['1.7.4', '1.6.13']) {
        expect(must(container, `runtime-label-${caseId}-${rv}`).textContent).toBe(NOT_OBSERVED_LABEL);
      }
    }
  });

  it('F3 and F4 state that no observable signature is defined, and show the AV_Delta and the bounds', async () => {
    const { container } = await mountPanel();
    await click(must(container, 'experiment-F3'));
    expect(must(container, 'finding-default-av-delta').textContent).toContain('+0.100 s');
    expect(must(container, 'finding-default-base-shift').textContent).toContain('0.000 s');
    expect(must(container, 'runtime-label-default-1.7.4').textContent).toBe(NO_SIGNATURE_LABEL);
    expect(must(container, 'runtime-label-default-1.6.13').textContent).toBe(NO_SIGNATURE_LABEL);
    await click(must(container, 'experiment-F4'));
    expect(must(container, 'finding-default-seek-prediction').textContent).toContain('4.50 s');
    expect(must(container, 'runtime-label-default-1.7.4').textContent).toBe(NO_SIGNATURE_LABEL);
  });

  it('F5: lists both jump cases and keeps the threshold claim a hypothesis', async () => {
    const { container } = await mountPanel();
    await click(must(container, 'experiment-F5'));
    expect(must(container, 'finding-absorbed-30s-jump').textContent).toContain('+30.00 s');
    expect(must(container, 'finding-boundary-2s-jump').textContent).toContain('+2.00 s');
    expect(must(container, 'hypothesis-boundary-2s-1.6.13').textContent).toContain('Hypothesis, not a finding');
    expect(q(container, 'hypothesis-absorbed-30s-1.6.13')).toBeNull();
  });

  it('the selector is a keyboard accessible radiogroup with roving focus', async () => {
    const { container } = await mountPanel();
    const group = container.querySelector('[role="radiogroup"]')!;
    const radios = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios.map((r) => r.textContent)).toEqual(['F1', 'F2', 'F3', 'F4', 'F5']);
    expect(radios.map((r) => r.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    expect(group.getAttribute('aria-labelledby')).not.toBeNull();

    const key = async (el: Element, k: string) =>
      act(async () => {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
      });
    await key(radios[0]!, 'ArrowRight');
    expect(radios[1]!.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(radios[1]);
    expect(must(container, 'experiment-panel').getAttribute('data-fault')).toBe('F2');
    await key(radios[1]!, 'End');
    expect(must(container, 'experiment-panel').getAttribute('data-fault')).toBe('F5');
    await key(radios[4]!, 'ArrowRight'); // wraps
    expect(must(container, 'experiment-panel').getAttribute('data-fault')).toBe('F1');
    await key(radios[0]!, 'ArrowLeft'); // wraps back
    expect(must(container, 'experiment-panel').getAttribute('data-fault')).toBe('F5');
    expect(radios.map((r) => r.tabIndex)).toEqual([-1, -1, -1, -1, 0]);
  });

  it('shows a loading note, then nothing invented, while the donors are not ready', async () => {
    const { container } = await mountPanel(new TelemetryCollector(), { ready: false });
    expect(must(container, 'experiment-loading').textContent).toContain('loading donors');
    expect(q(container, 'experiment-body')).toBeNull();
    expect(must(container, 'ledger-structural').getAttribute('data-state')).toBe('none');
  });

  it('renders a registered experiment view below the cards and nothing when none is registered', async () => {
    const F2View: ComponentType<{ faultId: FaultId }> = ({ faultId }) => createElement('p', { 'data-testid': 'f2-view' }, `live ${faultId}`);
    const { container } = await mountPanel();
    await click(must(container, 'experiment-F2'));
    expect(q(container, 'experiment-view-slot')).toBeNull();

    const unregister = registerExperimentView('F2', F2View);
    try {
      await click(must(container, 'experiment-F3'));
      expect(q(container, 'experiment-view-slot')).toBeNull();
      await click(must(container, 'experiment-F2'));
      expect(must(container, 'f2-view').textContent).toBe('live F2');
    } finally {
      unregister();
    }
    await click(must(container, 'experiment-F1'));
    expect(q(container, 'f2-view')).toBeNull();
  });

  it('makes no network request', async () => {
    const { container } = await mountPanel();
    for (const id of FAULT_IDS) await click(must(container, `experiment-${id}`));
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('panel inside the app shell', () => {
  const emptySource: PerformanceSource = { getEntries: () => [] };

  it('sits after the hero and the live lanes, and its F1 label equals the hero label for the same records', async () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    await act(async () => {
      root.render(
        createElement(AppShell, {
          store: createWorkbenchStore(),
          loadInitialState: async () => state,
          performanceSource: emptySource,
          origin: 'http://localhost:3000',
          telemetry: collector,
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const hero = must(container, 'hero-controls');
    const lanes = must(container, 'live-lanes');
    const panel = must(container, 'experiment-panel');
    expect(hero.compareDocumentPosition(lanes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(lanes.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(panel.getAttribute('data-fault')).toBe('F1');
    expect(must(container, 'finding-default-hole').textContent).toContain('[2.00, 3.25)');
    expect(must(container, 'f1-status-right').textContent).toBe('F1: structurally present, not observed');
    expect(must(container, 'runtime-label-default-1.7.4').textContent).toBe('structurally present, not observed');

    vi.useFakeTimers();
    await act(async () => {
      injectHole(collector, 'right', '1.7.4');
      vi.advanceTimersByTime(300);
    });
    const heroLabel = must(container, 'f1-status-right').textContent!.replace(/^F1: /, '');
    expect(heroLabel).toBe('REPRODUCED (player evidence)');
    expect(must(container, 'runtime-label-default-1.7.4').textContent).toBe(heroLabel);
    expect(must(container, 'runtime-label-default-1.6.13').textContent).toBe('structurally present, not observed');
  });
});
