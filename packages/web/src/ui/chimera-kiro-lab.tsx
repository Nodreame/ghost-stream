/**
 * Frankenstein Chimera and Kiro MCP Lab (task 22.4; Requirements 31.8, 23.1, 30.1).
 *
 * Tab 2 of the studio. Three parts:
 *
 *   1. The bundled 16:9 anatomical plate (`chimera-spine.webp`, same origin, `pointer-events: none`)
 *      beside the 5-Organ Chimera diagram. Each organ carries `data-active`, derived only from live
 *      Workbench state that already exists: the donors and the grafted output (surgeon, MCP), the patch
 *      toggle (clock math), the playback state and selected runtime (virtual CDN and dual MSE), and the
 *      shared Telemetry_Collector (hardware telemetry). The diagram never writes state.
 *   2. The Live Kiro MCP Tool Preview (`kiro-preview-panel.tsx`): the JSON that the three recipient tools
 *      return, computed in memory by the same `@ghost-stream/core` functions from the selected preset
 *      recipe and its public donor. No network, no file, no bytes.
 *   3. Static documentation: the `.kiro/settings/mcp.json` registration snippet and the six required
 *      `fast-check` properties. Neither claims a live run.
 *
 * The lab does not read the export gate state (Requirement 18.10).
 */
import { useMemo } from 'react';
import chimeraSpineUrl from '../assets/art/chimera-spine.webp';
import { getExperiment, getExperimentModel, isExperimentModelError } from '../experiments';
import type { FaultId } from '../experiments';
import { useTelemetryRecords } from '../telemetry/react';
import { NON_EVIDENCE_KINDS } from '../telemetry/types';
import { KiroPreviewPanel } from './kiro-preview-panel';
import { useWorkbench } from './store';
import { useInitialState } from './use-initial-state';
import './studio.css';

export const MCP_SETTINGS_PATH = '.kiro/settings/mcp.json';

/** The registration a Kiro workspace uses. Shown as read-only text. */
export const MCP_CONFIG_SNIPPET = `{
  "mcpServers": {
    "ghost-stream": {
      "command": "node",
      "args": ["packages/mcp-server/dist/index.js"],
      "env": {},
      "disabled": false,
      "autoApprove": ["inspect_public_recipe", "verify_sanitization", "graft_from_recipe"]
    }
  }
}`;

/** Names of the six required `fast-check` properties (design.md, Correctness Properties). */
export const PBT_PROPERTIES: ReadonlyArray<{ readonly id: string; readonly title: string }> = [
  { id: 'P1', title: 'Rational boundary preservation and bounded, non-accumulating rounding' },
  { id: 'P2', title: 'Media provenance and privacy invariance' },
  { id: 'P3', title: 'Recipe normalization, hash round trip, and ZIP idempotence' },
  { id: 'P4', title: 'ISO-BMFF parser robustness' },
  { id: 'P5', title: 'Candidate patch idempotence and isolation' },
  { id: 'P6', title: 'A/V offset and drift invariance' },
];

type OrganId = 'surgeon' | 'clock' | 'cdn' | 'telemetry' | 'mcp';

interface Organ {
  readonly id: OrganId;
  readonly name: string;
  readonly job: string;
  readonly active: boolean;
  readonly state: string;
}

export interface ChimeraKiroLabProps {
  /** The experiment selected in the scenarios tab. Its first case is the preset the preview runs on. */
  readonly faultId: FaultId;
}

export function ChimeraKiroLab({ faultId }: ChimeraKiroLabProps) {
  const initial = useInitialState();
  const patchApplied = useWorkbench((s) => s.patchApplied);
  const playbackState = useWorkbench((s) => s.playbackState);
  const runtime = useWorkbench((s) => s.runtime);
  const evidence = useTelemetryRecords((r) => r.layer !== 'structural' && !NON_EVIDENCE_KINDS.has(r.kind));
  const experiment = getExperiment(faultId);

  const model = useMemo(
    () => (initial.status === 'ready' ? getExperimentModel(faultId, initial.state.donors) : null),
    [initial, faultId],
  );
  const activeCase = model !== null && !isExperimentModelError(model) ? (model.cases[0] ?? null) : null;
  const donor = initial.status === 'ready' ? (initial.state.donors.byId[experiment.donorId] ?? null) : null;
  const ready = activeCase !== null && donor !== null;
  const playing = playbackState === 'requested' || playbackState === 'playing' || playbackState === 'finished';

  const organs: readonly Organ[] = [
    {
      id: 'surgeon',
      name: 'ISO-BMFF Binary Surgeon',
      job: 'Parses fMP4, drops udta, meta and customer mdat, writes tfdt.',
      active: ready,
      state: ready ? `grafted ${experiment.id} output ready` : 'waiting for the public donors',
    },
    {
      id: 'clock',
      name: 'Rational Clock Math',
      job: 'BigInt tfdt, cross-timescale rationals, one common origin.',
      active: patchApplied,
      state: patchApplied ? 'patch armed, one timing field changed' : 'patch idle',
    },
    {
      id: 'cdn',
      name: 'In-Memory Virtual CDN & Dual MSE',
      job: 'Virtual file map loader feeding two independent hls.js players.',
      active: playing,
      state: `hls.js ${runtime}, playback ${playbackState}`,
    },
    {
      id: 'telemetry',
      name: 'Frame/Audio Hardware Telemetry',
      job: 'requestVideoFrameCallback mediaTime, buffered ranges, waiting.',
      active: evidence.length > 0,
      state: evidence.length > 0 ? `${evidence.length} player or observable records` : 'no player or observable record yet',
    },
    {
      id: 'mcp',
      name: 'Kiro Recipient MCP Server',
      job: 'Three read-only tools over public recipes and donors.',
      active: ready,
      state: ready ? 'preview computed from the same Core functions' : 'preview waiting for donors',
    },
  ];

  return (
    <div className="lab grid gap-5" data-testid="chimera-kiro-lab" data-fault={faultId}>
      <div className="lab-top">
        <div className="lab-plate" data-testid="chimera-plate">
          <img
            src={chimeraSpineUrl}
            alt=""
            aria-hidden="true"
            data-testid="art-chimera-spine"
            className="lab-plate-img"
            decoding="async"
          />
        </div>
        <div className="grid content-start gap-2">
          <h3 className="section-title">Five organs, one chimera</h3>
          <p className="m-0 text-sm text-ink-dim">Each organ lights up from the live Workbench state, never from a claim.</p>
          <ol className="lab-organs m-0 grid list-none gap-2 p-0" data-testid="chimera-diagram" aria-label="Five organ chimera architecture">
            {organs.map((organ, index) => (
              <li
                key={organ.id}
                className="lab-organ"
                data-testid={`organ-${organ.id}`}
                data-organ={organ.id}
                data-active={organ.active ? 'true' : 'false'}
              >
                <span className="lab-organ-index" aria-hidden="true">
                  {index + 1}
                </span>
                <span className="grid gap-0.5">
                  <b className="card-title">{organ.name}</b>
                  <span className="text-xs text-ink-dim">{organ.job}</span>
                  <span className="lab-organ-state text-xs" data-testid={`organ-state-${organ.id}`}>
                    {organ.active ? 'active' : 'idle'}: {organ.state}
                  </span>
                </span>
              </li>
            ))}
          </ol>
        </div>
      </div>

      <KiroPreviewPanel recipe={activeCase?.recipe ?? null} donor={donor} />

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="exp-card" aria-label="Kiro registration" data-testid="kiro-registration">
          <h3 className="card-title">Register the server in Kiro</h3>
          <p className="m-0 mt-2 text-xs text-ink-dim">
            Add this entry to <b className="text-ink">{MCP_SETTINGS_PATH}</b> after <b className="text-ink">pnpm build</b>. The three tools are read only.
          </p>
          <pre className="lab-code lab-code-config mt-2" data-testid="kiro-mcp-config" tabIndex={0} aria-label={`${MCP_SETTINGS_PATH} snippet`}>
            {MCP_CONFIG_SNIPPET}
          </pre>
        </section>
        <section className="exp-card" aria-label="Property guardrails" data-testid="pbt-summary">
          <h3 className="card-title">Six fast-check guardrails</h3>
          <p className="m-0 mt-2 text-xs text-ink-dim">
            Each property is required and runs at least 100 cases with <b className="text-ink">pnpm test:pbt</b>. This list is
            documentation, not a live run.
          </p>
          <ul className="m-0 mt-2 grid list-none gap-1 p-0">
            {PBT_PROPERTIES.map((p) => (
              <li key={p.id} className="lab-pbt" data-testid={`pbt-${p.id}`}>
                <span className="chip">{p.id}</span>
                <span className="text-xs text-ink">{p.title}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}
