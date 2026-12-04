/**
 * Right chamber: the public blue-slate donor (task 16.1; Requirements 18.1, 6.2).
 * Cyan glow. The fingerprint chips come from the real donor manifest through `useInitialState()`.
 */
import { useInitialState } from './use-initial-state';
import { useVideoSlots } from './video-slots';
import { ShieldIcon } from './icons';
import { useWorkbench } from './store';
import { BeforeAfter, PATCH_DIFF_LABEL, SIDE_PHASE_TEXT, SideEvidencePresence, SideStatus } from './engine-panels';
import { useEngineView } from '../engine/react';
import { MonitorPoster, isPosterVisible } from './monitor-poster';
import ghostVessel from '../assets/art/ghost-vessel.webp';

/** `2b5c77c0…a1533fe8b` style fingerprint. */
export function truncateHash(hex: string, head = 8, tail = 6): string {
  return hex.length <= head + tail + 1 ? hex : `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

const DONOR_ID = 'donor-video-2s';

export function ChamberRight() {
  const initial = useInitialState();
  const { right } = useVideoSlots();
  const patchApplied = useWorkbench((s) => s.patchApplied);
  const engineView = useEngineView();

  const entry = initial.status === 'ready' ? initial.state.donors.manifest.donors[DONOR_ID] : undefined;

  return (
    <section
      aria-labelledby="chamber-right-title"
      data-testid="chamber-right"
      className="chamber-cyan flex flex-col gap-2 p-3"
    >
      <div className="chamber-head flex items-center justify-between gap-3">
        <h2 id="chamber-right-title" className="section-title" style={{ color: 'var(--color-bio-teal)' }}>
          Donor chamber
        </h2>
        <span className="badge-cyan" data-testid="donor-public-label">
          <ShieldIcon width={12} height={12} />
          Public blue-slate donor
        </span>
      </div>
      <div className="chamber-chips flex flex-wrap content-start items-center gap-x-2 gap-y-1" data-testid="donor-chips">
        <p className="m-0 text-sm font-semibold text-ink" data-testid="donor-label">
          Ghost Donor
        </p>
        <span className="chip chip-cyan" data-testid="chip-donor-id">
          {DONOR_ID}
        </span>
        {entry === undefined ? (
          <span className="telemetry" data-testid="donor-status">
            {initial.status === 'error' ? 'donor unavailable' : 'verifying donor hashes…'}
          </span>
        ) : (
          <>
            <span className="chip" data-testid="chip-segments">
              {entry.segments.length} × {entry.segmentDurationSec.toFixed(2)} s
            </span>
            <span className="chip mono" title={`init.mp4 SHA-256 ${entry.initSha256}`} data-testid="chip-init-sha">
              init {truncateHash(entry.initSha256)}
            </span>
            <span
              className="chip mono"
              title={`s1.m4s mdat SHA-256 ${entry.segments[0]?.mdatSha256 ?? ''}`}
              data-testid="chip-mdat-sha"
            >
              mdat {truncateHash(entry.segments[0]?.mdatSha256 ?? '')}
            </span>
          </>
        )}
      </div>
      <div className="video-slot video-slot-cyan video-slot-hud" data-testid="video-slot-right">
        <video
          ref={right}
          data-testid="video-right"
          aria-label="Ghost stream (public donor)"
          muted
          playsInline
          controls
          preload="none"
        />
        <MonitorPoster
          src={ghostVessel}
          testId="art-ghost-poster"
          visible={isPosterVisible(engineView.right.phase)}
        />
        <div
          className="hud hud-ghost"
          data-live={isPosterVisible(engineView.right.phase) ? 'false' : 'true'}
          data-testid="hud-ghost"
          data-playing={engineView.right.phase === 'playing' ? 'true' : 'false'}
        >
          <span className="hud-bracket" data-corner="tl" aria-hidden="true" />
          <span className="hud-bracket" data-corner="tr" aria-hidden="true" />
          <span className="hud-bracket" data-corner="bl" aria-hidden="true" />
          <span className="hud-bracket" data-corner="br" aria-hidden="true" />
          <span className="hud-crosshair" data-testid="hud-crosshair" aria-hidden="true" />
          <div className="hud-stack">
            <span className="hud-badge" aria-hidden="true">
              SYNTHETIC GHOST BODY · 0 PRIVATE PIXELS
            </span>
            <div className="hud-meta-row">
              <span className="video-slot-caption" data-testid="caption-right">
                ghost · {patchApplied ? 'patched · ' : ''}
                {SIDE_PHASE_TEXT[engineView.right.phase]}
              </span>
            </div>
          </div>
        </div>
      </div>
      <SideStatus side="right" />
    </section>
  );
}

/** Below the live spine: evidence presence, the patch indicator, before/after, and the hash note. */
export function ChamberRightReadouts() {
  const patchApplied = useWorkbench((s) => s.patchApplied);
  return (
    <div className="readouts-panel readouts-teal flex flex-col gap-2" data-testid="chamber-right-readouts">
      <SideEvidencePresence side="right" />
      {patchApplied ? (
        <p className="patch-indicator" data-testid="patch-indicator" role="status">
          <span className="engine-dot" data-live="true" aria-hidden="true" />
          patched output selected · <code>{PATCH_DIFF_LABEL}</code>
        </p>
      ) : null}
      <BeforeAfter />

      <p className="telemetry">
        The graft copies donor <b>mdat</b> bytes unchanged. Hashes above are the public manifest values.
      </p>
    </div>
  );
}
