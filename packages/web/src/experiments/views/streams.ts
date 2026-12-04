/**
 * Streams of the experiment views (task 16.6): a grafted public output laid out in its OWN virtual
 * file map. Reuses `ghostOutputToVfs` from the app data (it omits `null` media segments, so an
 * omitted file such as the F2 counter-example's segment is absent and the Virtual_Loader reports it
 * as a missing URI). Each call builds a new map, so no two trials share one.
 */
import type { GhostStreamOutput } from '@ghost-stream/core';
import { ghostOutputToVfs } from '../../app-data/initial-state';
import type { VirtualFS } from '../../virtual-fs';

export interface TrialStream {
  readonly vfs: VirtualFS;
  readonly playlistUrl: string;
  /** Folder of this stream inside its own map. */
  readonly dir: string;
}

export function streamOf(output: GhostStreamOutput, dir: string): TrialStream {
  return { vfs: ghostOutputToVfs(output, dir), playlistUrl: `${dir}/index.m3u8`, dir };
}
