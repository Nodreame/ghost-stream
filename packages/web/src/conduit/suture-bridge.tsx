/**
 * Frankenstein Surgical Suture Bridge (task 22.3; Requirements 31.5, 18.1, 18.4).
 *
 * An inline SVG that shows what may and may not cross from the quarantined original into the
 * Ghost Donor:
 *
 *   upper crimson branch  mdat video/audio, udta/meta, filenames, internal URLs and CDN URLs are
 *                         severed locally (crimson ✕, the line stops before the seam)
 *   lower bio-teal branch EXTINF, tfdt (rescaled from the sample timescale to the donor timescale),
 *                         sample durations, discontinuity and gap flags cross into the Ghost Donor
 *
 * At the seam, an unpatched stream shows a crimson electrical fracture arc and a broken spine. A
 * patched stream (`patched`) shows emerald cross-stitches and a continuous spine.
 *
 * This is a STRUCTURAL illustration. It is driven by the playlist model and the patch toggle only,
 * never by Telemetry_Collector records, and it makes no claim about what a player observed.
 */
import { BLOCKED_ROWS, CROSSING_ROWS } from './bridge-fields';
import './surgical.css';

const W = 280;
const H = 288;
const SEAM = 186;
const ROW = 24;

const BLOCKED_TOP = 36;
const CROSS_TOP = 170;
const STITCH = '╳─╳─╳';

export interface SutureBridgeProps {
  /** `patchApplied` from the Workbench store. */
  readonly patched: boolean;
  /** Primary-track timescale of the quarantined sample, or `null` when it is unknown. */
  readonly sampleTimescale: number | null;
  /** Primary-track timescale of the Ghost Donor stream, or `null` when it is unknown. */
  readonly donorTimescale: number | null;
}

const FRACTURE_POINTS = `${SEAM + 6},${CROSS_TOP - 20} ${SEAM - 8},${CROSS_TOP + 6} ${SEAM + 8},${CROSS_TOP + 30} ${SEAM - 8},${
  CROSS_TOP + 56
} ${SEAM + 8},${CROSS_TOP + 80} ${SEAM - 4},${CROSS_TOP + 100}`;

export function SutureBridge({ patched, sampleTimescale, donorTimescale }: SutureBridgeProps) {
  const cross = CROSSING_ROWS(sampleTimescale, donorTimescale);
  const label = `Structural illustration of the suture bridge, ${
    patched ? 'patched: emerald cross-stitches close the timeline fracture' : 'unpatched: a timeline fracture is open'
  }. Private fields are blocked locally. Only timeline skeleton fields cross into the Ghost Donor.`;
  return (
    <svg
      className="suture-svg"
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label={label}
      data-testid="surgical-suture-svg"
      data-patched={patched ? 'true' : 'false'}
      data-layer="structural"
    >
      <defs>
        <marker id="suture-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto">
          <path d="M0 0 L8 4 L0 8 z" fill="#2dd4bf" />
        </marker>
      </defs>

      {/* Seam between the quarantined original and the Ghost Donor. */}
      <line className="sb-seam" x1={SEAM} x2={SEAM} y1={20} y2={H - 28} />
      <text className="sb-port sb-port-crimson" x={0} y={H - 8}>
        ORIGINAL
      </text>
      <text className="sb-port sb-port-teal" x={W} y={H - 8} textAnchor="end">
        GHOST DONOR
      </text>

      <g data-testid="suture-blocked">
        <text className="sb-head sb-crimson" x={0} y={14}>
          Severed locally
        </text>
        {BLOCKED_ROWS.map((row, i) => {
          const y = BLOCKED_TOP + i * ROW;
          return (
            <g key={row.id} data-field={row.id}>
              <text className="sb-label" x={0} y={y}>
                {row.text}
              </text>
              <line className="sb-line sb-line-crimson" x1={0} x2={SEAM - 14} y1={y + 7} y2={y + 7} />
              <path
                className="sb-x"
                d={`M${SEAM - 10} ${y + 2} l10 10 M${SEAM} ${y + 2} l-10 10`}
                data-testid="suture-blocked-x"
              />
            </g>
          );
        })}
      </g>

      <g data-testid="suture-crossing">
        <text className="sb-head sb-teal" x={0} y={CROSS_TOP - 24}>
          Crosses into the Ghost Donor
        </text>
        {cross.map((row, i) => {
          const y = CROSS_TOP + i * ROW + 4;
          return (
            <g key={row.id} data-field={row.id}>
              <text className="sb-label" x={0} y={y - 4}>
                {row.text}
              </text>
              {patched ? (
                <line className="sb-line sb-line-teal" x1={0} x2={W - 2} y1={y + 3} y2={y + 3} markerEnd="url(#suture-arrow)" />
              ) : (
                <>
                  <line className="sb-line sb-line-teal" x1={0} x2={SEAM - 18} y1={y + 3} y2={y + 3} />
                  <line
                    className="sb-line sb-line-teal"
                    x1={SEAM + 18}
                    x2={W - 2}
                    y1={y + 3}
                    y2={y + 3}
                    markerEnd="url(#suture-arrow)"
                    data-testid="suture-broken-spine"
                  />
                </>
              )}
              {patched ? (
                <g data-testid="suture-stitch-row">
                  <rect x={SEAM - 30} y={y - 8} width={60} height={22} className="sb-mask" />
                  <text className="sb-stitch" x={SEAM} y={y + 8} textAnchor="middle">
                    {STITCH}
                  </text>
                </g>
              ) : null}
            </g>
          );
        })}
      </g>

      {patched ? (
        <g data-testid="suture-stitches" className="sb-stitches">
          <title>{STITCH} emerald cross-stitches close the timeline fracture (structural)</title>
          <line className="sb-suture-spine" x1={SEAM} x2={SEAM} y1={CROSS_TOP - 14} y2={CROSS_TOP + 4 * ROW - 10} />
        </g>
      ) : (
        <g data-testid="suture-fracture" className="sb-fracture">
          <title>Crimson fracture arc: the timeline hole [2.00, 3.25) is open (structural)</title>
          <polyline className="sb-arc-glow" points={FRACTURE_POINTS} />
          <polyline className="sb-arc" points={FRACTURE_POINTS} />
        </g>
      )}
    </svg>
  );
}
