/**
 * Field lists of the suture bridge (task 22.3). `BLOCKED_ROWS` never cross; `CROSSING_ROWS` are
 * the allowlisted timeline skeleton fields. The `tfdt` row reads the real timescales from the two
 * structural models (for the built-in sample: 90000 Hz original, 1000 Hz donor).
 */
export interface BridgeRow {
  readonly id: string;
  readonly text: string;
}

export const BLOCKED_ROWS: readonly BridgeRow[] = [
  { id: 'mdat', text: 'mdat video/audio' },
  { id: 'udta-meta', text: 'udta / meta' },
  { id: 'filenames', text: 'filenames' },
  { id: 'urls', text: 'internal / CDN URLs' },
];

/** `90000` becomes `90kHz`, `1000` becomes `1kHz`, `44100` becomes `44.1kHz`. */
export function kHz(timescale: number): string {
  const value = timescale / 1000;
  return `${Number.isInteger(value) ? value : Number(value.toFixed(3))}kHz`;
}

export function tfdtLabel(sampleTimescale: number | null, donorTimescale: number | null): string {
  return sampleTimescale === null || donorTimescale === null
    ? 'tfdt'
    : `${kHz(sampleTimescale)}→${kHz(donorTimescale)} tfdt`;
}

export function CROSSING_ROWS(sampleTimescale: number | null, donorTimescale: number | null): readonly BridgeRow[] {
  return [
    { id: 'extinf', text: 'EXTINF' },
    { id: 'tfdt', text: tfdtLabel(sampleTimescale, donorTimescale) },
    { id: 'sample-durations', text: 'sample durations' },
    { id: 'flags', text: 'discontinuity / gap flags' },
  ];
}
