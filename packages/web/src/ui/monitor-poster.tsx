/**
 * Darkroom poster for a monitor (task 22.2; Requirements 31.3, 31.4, 18.1, 18.2, 18.3).
 *
 * The poster is a bundled, same-origin 16:9 illustration shown while a side has no frames yet.
 * Chrome paints an opaque grey placeholder for an empty `<video controls>`, so the poster sits above
 * the element. It fades to `opacity: 0` (and takes no pointer events) once the side is playing or
 * ended, so it never covers real frames.
 */
import type { SidePhase } from '../engine/types';
import './monitors.css';

/** Idle, loading, starting, tap-to-start and error show the poster. Playing and ended hide it. */
export function isPosterVisible(phase: SidePhase): boolean {
  return phase !== 'playing' && phase !== 'ended';
}

export interface MonitorPosterProps {
  readonly src: string;
  readonly testId: string;
  readonly visible: boolean;
}

export function MonitorPoster({ src, testId, visible }: MonitorPosterProps) {
  return (
    <img
      className="monitor-poster"
      data-testid={testId}
      data-visible={visible ? 'true' : 'false'}
      src={src}
      alt=""
      aria-hidden="true"
      draggable={false}
      decoding="async"
    />
  );
}
