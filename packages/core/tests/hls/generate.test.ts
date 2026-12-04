import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  formatExtinfDecimal,
  generatePlaylist,
  parsePlaylist,
  type ParsedPlaylist,
} from '../../src/hls/index.js';
import { DONOR_ASSETS_DIR, loadDonorFixtures } from '../helpers/donors.js';

function ok(text: string): ParsedPlaylist {
  const r = parsePlaylist(text);
  if (r.kind === 'HlsParseError') throw new Error(`unexpected error: ${r.message}`);
  return r;
}

describe('formatExtinfDecimal', () => {
  it('writes exact decimals with at least three fractional digits', () => {
    expect(formatExtinfDecimal({ num: 2n, den: 1n })).toBe('2.000');
    expect(formatExtinfDecimal({ num: 1n, den: 10n })).toBe('0.100');
    expect(formatExtinfDecimal({ num: 13n, den: 4n })).toBe('3.250');
    expect(formatExtinfDecimal({ num: 1n, den: 3200n })).toBe('0.0003125');
    expect(formatExtinfDecimal({ num: 0n, den: 1n })).toBe('0.000');
  });

  it('rounds non-terminating values half up to nine digits', () => {
    expect(formatExtinfDecimal({ num: 1n, den: 3n })).toBe('0.333333333');
    expect(formatExtinfDecimal({ num: 2n, den: 3n })).toBe('0.666666667');
  });
});

describe('generatePlaylist', () => {
  it('emits canonical text: \\n endings, trailing newline, fixed tag order', () => {
    const p = ok(
      [
        '#EXTM3U',
        '#EXT-X-MEDIA-SEQUENCE:5',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-VERSION:7',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:2,',
        's1.m4s',
        '#EXT-X-GAP',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:1.5,title',
        's2.m4s',
        '#EXT-X-ENDLIST',
      ].join('\r\n'),
    );
    expect(generatePlaylist(p)).toBe(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:5',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:2.000,',
        's1.m4s',
        '#EXT-X-DISCONTINUITY',
        '#EXT-X-GAP',
        '#EXTINF:1.500,',
        's2.m4s',
        '#EXT-X-ENDLIST',
        '',
      ].join('\n'),
    );
  });

  it('places unmodeled tags at their afterSegmentIndex and round-trips them', () => {
    const text = [
      '#EXTM3U',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXT-X-MAP:URI="second.mp4"',
      '#EXTINF:2,',
      '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z',
      's1.m4s',
      '#EXT-X-CUSTOM:A=1',
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:2,',
      's2.m4s',
      '#EXT-X-TRAILER',
      '#EXT-X-ENDLIST',
    ].join('\n');
    const first = ok(text);
    const out = generatePlaylist(first);
    const lines = out.split('\n');
    expect(lines.indexOf('#EXT-X-INDEPENDENT-SEGMENTS')).toBeLessThan(lines.indexOf('#EXTINF:2.000,'));
    // A tag between EXTINF and its URI has afterSegmentIndex -1, so it is written in the header.
    expect(lines.indexOf('#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z')).toBe(lines.indexOf('#EXT-X-MAP:URI="second.mp4"') + 1);
    expect(lines.indexOf('#EXT-X-CUSTOM:A=1')).toBe(lines.indexOf('s1.m4s') + 1);
    expect(lines.indexOf('#EXT-X-TRAILER')).toBe(lines.indexOf('s2.m4s') + 1);
    expect(ok(out)).toEqual(first);
  });

  it('is idempotent on its own output', () => {
    const p = ok('#EXTM3U\n#EXTINF:2.5,\na.m4s\n#EXT-X-X\n');
    const once = generatePlaylist(p);
    expect(generatePlaylist(ok(once))).toBe(once);
  });

  it('round-trips default header values and an empty playlist', () => {
    const p = ok('#EXTM3U\n');
    expect(generatePlaylist(p)).toBe(
      '#EXTM3U\n#EXT-X-VERSION:1\n#EXT-X-TARGETDURATION:0\n#EXT-X-MEDIA-SEQUENCE:0\n',
    );
    expect(ok(generatePlaylist(p))).toEqual(p);
  });

  it('round-trips every donor and sample playlist (parse > generate > parse)', () => {
    const { manifest } = loadDonorFixtures();
    const ids = [...Object.keys(manifest.donors), ...Object.keys(manifest.samples)];
    expect(ids.length).toBeGreaterThanOrEqual(3);
    for (const id of ids) {
      const text = readFileSync(join(DONOR_ASSETS_DIR, id, 'index.m3u8'), 'utf8');
      const first = ok(text);
      const generated = generatePlaylist(first);
      expect(ok(generated), id).toEqual(first);
      expect(generated.endsWith('\n') && !generated.includes('\r'), id).toBe(true);
      expect(generatePlaylist(ok(generated)), id).toBe(generated);
    }
  });
});

describe('generatePlaylist round-trip property', () => {
  // Feature: ghost-stream, task 3.2 — Validates: Requirements 3.3, 3.4, 3.6
  const unmodeledRaw = fc
    .tuple(fc.constantFrom('X-CUSTOM', 'X-PROGRAM-DATE-TIME', 'X-INDEPENDENT-SEGMENTS', 'X-KEY'), fc.option(fc.stringMatching(/^[A-Za-z0-9=:.,-]{1,12}$/)))
    .map(([name, v]) => (v === null ? `#EXT-${name}` : `#EXT-${name}:${v}`));

  const playlistText = fc
    .record({
      version: fc.integer({ min: 1, max: 9 }),
      target: fc.integer({ min: 0, max: 30 }),
      seq: fc.integer({ min: 0, max: 1000 }),
      type: fc.constantFrom(null, 'VOD', 'EVENT'),
      map: fc.boolean(),
      end: fc.boolean(),
      header: fc.array(unmodeledRaw, { maxLength: 3 }),
      segs: fc.array(
        fc.record({
          int: fc.nat({ max: 20 }),
          frac: fc.stringMatching(/^[0-9]{0,7}$/),
          disc: fc.boolean(),
          gap: fc.boolean(),
          beforeExtinf: fc.array(unmodeledRaw, { maxLength: 2 }),
          betweenExtinfAndUri: fc.array(unmodeledRaw, { maxLength: 2 }),
        }),
        { maxLength: 6 },
      ),
    })
    .map((r) => {
      const out = ['#EXTM3U', `#EXT-X-VERSION:${r.version}`, `#EXT-X-TARGETDURATION:${r.target}`, `#EXT-X-MEDIA-SEQUENCE:${r.seq}`];
      if (r.type !== null) out.push(`#EXT-X-PLAYLIST-TYPE:${r.type}`);
      out.push(...r.header);
      if (r.map) out.push('#EXT-X-MAP:URI="init.mp4"');
      r.segs.forEach((s, i) => {
        out.push(...s.beforeExtinf);
        if (s.disc) out.push('#EXT-X-DISCONTINUITY');
        if (s.gap) out.push('#EXT-X-GAP');
        out.push(`#EXTINF:${s.int}${s.frac === '' ? '' : `.${s.frac}`},`);
        out.push(...s.betweenExtinfAndUri);
        out.push(`s${i}.m4s`);
      });
      if (r.end) out.push('#EXT-X-ENDLIST');
      return out.join('\n');
    });

  it('parse > generate > parse yields an equal playlist and generation is canonical', () => {
    fc.assert(
      fc.property(playlistText, (text) => {
        const first = ok(text);
        const generated = generatePlaylist(first);
        expect(ok(generated)).toEqual(first);
        expect(generatePlaylist(ok(generated))).toBe(generated);
      }),
      { numRuns: 200 },
    );
  });
});
