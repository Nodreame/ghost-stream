import { describe, expect, it } from 'vitest';
import { parsePlaylist, type ParsedPlaylist } from '../../src/hls/index.js';

function ok(text: string): ParsedPlaylist {
  const r = parsePlaylist(text);
  if (r.kind === 'HlsParseError') throw new Error(`unexpected error: ${r.message}`);
  return r;
}

describe('parsePlaylist', () => {
  it('parses header fields, map, end-list and segments with exact rationals and flags', () => {
    const p = ok(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:5',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:2.000,',
        's1.m4s',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:0.1,title',
        's2.m4s',
        '#EXT-X-GAP',
        '#EXTINF:1.5,',
        's3.m4s',
        '#EXT-X-ENDLIST',
        '',
      ].join('\r\n'),
    );
    expect(p).toMatchObject({
      version: 7,
      targetDuration: 2,
      mediaSequence: 5,
      playlistType: 'VOD',
      mapUri: 'init.mp4',
      endList: true,
    });
    expect(p.segments).toEqual([
      { extinf: { num: 2n, den: 1n }, uri: 's1.m4s', discontinuity: false, gap: false },
      { extinf: { num: 1n, den: 10n }, uri: 's2.m4s', discontinuity: true, gap: false },
      { extinf: { num: 3n, den: 2n }, uri: 's3.m4s', discontinuity: false, gap: true },
    ]);
  });

  it('preserves unmodeled tags verbatim and in order', () => {
    const p = ok(
      [
        '#EXTM3U',
        '#EXT-X-INDEPENDENT-SEGMENTS',
        '#EXTINF:2,',
        '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z',
        's1.m4s',
        '#EXT-X-CUSTOM:A=1',
        '#EXTINF:2,',
        's2.m4s',
      ].join('\n'),
    );
    expect(p.unmodeledTags).toEqual([
      { afterSegmentIndex: -1, raw: '#EXT-X-INDEPENDENT-SEGMENTS' },
      { afterSegmentIndex: -1, raw: '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z' },
      { afterSegmentIndex: 0, raw: '#EXT-X-CUSTOM:A=1' },
    ]);
  });

  it('keeps very precise EXTINF values exact', () => {
    const p = ok('#EXTM3U\n#EXTINF:6.006006006,\na.ts\n');
    expect(p.segments[0]?.extinf).toEqual({ num: 3003003003n, den: 500000000n });
  });

  it('reports a missing #EXTM3U at line 1', () => {
    expect(parsePlaylist('#EXT-X-VERSION:3\n')).toMatchObject({ kind: 'HlsParseError', line: 1 });
  });

  it('reports a dangling EXTINF with the EXTINF line number', () => {
    expect(parsePlaylist('#EXTM3U\n#EXTINF:2,\n')).toMatchObject({ kind: 'HlsParseError', line: 2 });
    expect(parsePlaylist('#EXTM3U\n#EXTINF:2,\n#EXTINF:2,\ns.m4s\n')).toMatchObject({
      kind: 'HlsParseError',
      line: 2,
    });
  });
});
