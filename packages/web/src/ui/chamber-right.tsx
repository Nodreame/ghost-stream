/**
 * Right chamber: the public blue-slate donor (task 16.1; Requirements 18.1, 6.2).
 * Cyan glow. The fingerprint chips come from the real donor manifest through `useInitialState()`.
 */
import { useInitialState } from './use-initial-state';
import { useVideoSlots } from './video-slots';
import { ShieldIcon } from './icons';
import { useWorkbench } from './store';
import { BeforeAfter, PATCH_DIFF_LABEL, SIDE_PHASE_TEXT, SideStatus } from './engine-panels';
import { useEngineView } from '../engine/react';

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
      className="chamber-cyan flex min-h-72 flex-col gap-4 p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 id="chamber-right-title" className="eyebrow" style={{ color: 'var(--color-cyan-glow)' }}>
            Donor chamber
          </h2>
          <p className="mt-1 text-lg font-semibold tracking-wide text-ink" data-testid="donor-label">
            Ghost Donor
          </p>
        </div>
        <span className="badge-cyan" data-testid="donor-public-label">
          <ShieldIcon width={12} height={12} />
          Public blue-slate donor
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2" data-testid="donor-chips">
        <span className="chip chip-cyan" data-testid="chip-donor-id">
          {DONOR_ID}
        </span>
        {entry === undefined ? (
          <span className="telemetry" data-testid="donor-status">
            {initial.status === 'error' ? 'donor unavailable' : 'verifying donor hashes…'}
          </span>
        ) : (
          <>
            <span className="chip" title={`init.mp4 SHA-256 ${entry.initSha256}`} data-testid="chip-init-sha">
              init sha256 {truncateHash(entry.initSha256)}
            </span>
            <span
              className="chip"
              title={`s1.m4s mdat SHA-256 ${entry.segments[0]?.mdatSha256 ?? ''}`}
              data-testid="chip-mdat-sha"
            >
              s1 mdat {truncateHash(entry.segments[0]?.mdatSha256 ?? '')}
            </span>
            <span className="chip" data-testid="chip-segments">
              {entry.segments.length} × {entry.segmentDurationSec.toFixed(2)} s
            </span>
          </>
        )}
      </div>

      <div className="video-slot video-slot-cyan" data-testid="video-slot-right">
        <video
          ref={right}
          data-testid="video-right"
          aria-label="Ghost stream (public donor)"
          muted
          playsInline
          controls
          preload="none"
        />
        <span className="video-slot-caption" data-testid="caption-right">
          ghost · {patchApplied ? 'patched · ' : ''}
          {SIDE_PHASE_TEXT[engineView.right.phase]}
        </span>
      </div>
      <SideStatus side="right" />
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
    </section>
  );
}
