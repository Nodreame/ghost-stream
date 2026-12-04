/**
 * F4 seek target (task 16.6; Requirements 11.3, 11.4).
 *
 * The target is derived from the recipe's grafted output and from nothing a player did:
 *
 *   1. Core's `analyzeBounds` gives the cumulative playlist bounds (sum of `EXTINF`) and the
 *      cumulative media bounds (sum of `trun` durations).
 *   2. The first segment boundary where the two differ is the divergence point. For the canonical F4
 *      preset the bounds are 2, 4, 6, 8 s and 2, 5, 7, 9 s, so the first difference is segment 2:
 *      the playlist says it ends at 4.00 s and the media says 5.00 s.
 *   3. The target is the midpoint of those two bounds, 4.50 s. A player that trusts the playlist
 *      places 4.50 s in segment 3 (which starts at 4.00 s by `EXTINF`), and a player that has parsed
 *      the media places it in segment 2 (which ends at 5.00 s). This is a structural prediction.
 *      Which segment each trial really selects is measured, not assumed.
 *
 * The same constant is passed to both trials. Neither trial's state ever feeds the other's target.
 */
import { analyzeBounds, equals } from '@ghost-stream/core';
import type { GhostStreamOutput } from '@ghost-stream/core';
import { ratToSeconds } from '../../conduit/format';
import { predictF4Selection } from '../model';

export interface F4Target {
  /** Seconds. The value both trials seek to. */
  readonly targetS: number;
  /** 0-based index of the first segment whose cumulative bounds differ. */
  readonly boundaryIndex: number;
  /** Cumulative `EXTINF` at that segment's end, seconds. */
  readonly playlistBoundS: number;
  /** Cumulative media duration at that segment's end, seconds. */
  readonly mediaBoundS: number;
  /** Segment (0-based) the playlist bounds select at the target. */
  readonly predictedPlaylistSegment: number | null;
  /** Segment (0-based) the media bounds select at the target. */
  readonly predictedMediaSegment: number | null;
}

/** `null` when the playlist and media bounds agree everywhere, so the output has no F4 divergence. */
export function deriveF4Target(output: GhostStreamOutput): F4Target | null {
  const bounds = analyzeBounds(output);
  const prediction = predictF4Selection(bounds.playlistBounds, bounds.mediaBounds);
  if (prediction === null) return null;
  const count = Math.min(bounds.playlistBounds.length, bounds.mediaBounds.length);
  for (let i = 0; i < count; i++) {
    const p = bounds.playlistBounds[i]!;
    const m = bounds.mediaBounds[i]!;
    if (equals(p, m)) continue;
    return {
      targetS: prediction.targetS,
      boundaryIndex: i,
      playlistBoundS: ratToSeconds(p),
      mediaBoundS: ratToSeconds(m),
      predictedPlaylistSegment: prediction.playlistSegment,
      predictedMediaSegment: prediction.mediaSegment,
    };
  }
  return null;
}
