import { describe, expect, it } from 'vitest';
import { ISSUE_LINK_ALLOWLIST, renderIssueMarkdown } from '../src/issue.js';
import type { IssueInput } from '../src/issue.js';

function makeInput(overrides: Partial<IssueInput> = {}): IssueInput {
  return {
    faultExperiment: 'F1',
    hlsVersion: '1.6.13',
    playerConfig: { maxBufferHole: 0.5, debug: false, nested: { b: 2, a: 1 } },
    recipeLink: '#r=F1',
    evidence: [{ layer: 'structural', text: 'Timeline hole [2.00, 3.25) of 1.25 s.' }],
    trace: [
      { mediaTime: 1.9, presentationTime: 1.95, buffered: [[0, 2]] },
      { mediaTime: 3.25, buffered: [] },
    ],
    candidatePatchDiff: { field: 'segments[1].discontinuity', before: false, after: true },
    ...overrides,
  };
}

describe('renderIssueMarkdown', () => {
  it('follows the hls.js bug report template sections', () => {
    const md = renderIssueMarkdown(makeInput());
    for (const heading of [
      '## What version of Hls.js are you using?',
      '## What browser (including version) are you using?',
      '## Test stream',
      '## Configuration',
      '## Additional player setup steps',
      '## Checklist',
      '## Steps to reproduce',
      '## Expected behaviour',
      '## What actually happened?',
      '## Console output',
      '## Chrome media internals output',
    ]) {
      expect(md).toContain(heading);
    }
  });

  it('includes version, config, recipe link, trace and patch diff', () => {
    const md = renderIssueMarkdown(makeInput({ hlsVersion: '1.7.4', browser: 'Chrome 131' }));
    expect(md).toContain('`1.7.4`');
    expect(md).toContain('Chrome 131');
    expect(md).toContain('`#r=F1`');
    expect(md).toContain('"maxBufferHole": 0.5');
    expect(md.indexOf('"a": 1')).toBeLessThan(md.indexOf('"b": 2')); // sorted keys
    expect(md).toContain('| 0 | 1.900 | 1.950 | 0.000-2.000 |');
    expect(md).toContain('| 1 | 3.250 | n/a | (none) |');
  });

  it('renders the patch diff as before/after lines, including bigint Rational values', () => {
    const md = renderIssueMarkdown(
      makeInput({
        candidatePatchDiff: {
          field: 'segments[2].extinf',
          before: { num: 2n, den: 1n },
          after: { num: 13n, den: 8n },
        },
      }),
    );
    expect(md).toContain('```diff');
    expect(md).toContain('- segments[2].extinf: { "den": 1, "num": 2 }');
    expect(md).toContain('+ segments[2].extinf: { "den": 8, "num": 13 }');

    const plain = renderIssueMarkdown(makeInput());
    expect(plain).toContain('- segments[1].discontinuity: false');
    expect(plain).toContain('+ segments[1].discontinuity: true');
  });

  it('notes a no-op patch', () => {
    const md = renderIssueMarkdown(
      makeInput({ candidatePatchDiff: { field: 'segments[1].discontinuity', before: true, after: true } }),
    );
    expect(md).toContain('changed nothing');
    expect(md).not.toContain('+ segments[1].discontinuity');
  });

  it('prefixes every evidence item with its layer', () => {
    const md = renderIssueMarkdown(
      makeInput({
        evidence: [
          { layer: 'structural', text: 'hole one' },
          { layer: 'player', text: 'waiting fired' },
          { layer: 'observable', text: 'mediaTime jumped' },
        ],
      }),
    );
    expect(md).toContain('- **[structural]** hole one');
    expect(md).toContain('- **[player]** waiting fired');
    expect(md).toContain('- **[observable]** mediaTime jumped');
  });

  it('never says "reproduced" without matching player or observable evidence', () => {
    const cases: IssueInput['evidence'][] = [
      [],
      [{ layer: 'structural', text: 'hole', matchesFaultSignature: true }],
      [{ layer: 'player', text: 'seen but different', matchesFaultSignature: false }],
      [{ layer: 'observable', text: 'seen but unflagged' }],
      [{ layer: 'structural', text: 'This was reproduced everywhere, REPRODUCED!' }],
    ];
    for (const evidence of cases) {
      const md = renderIssueMarkdown(makeInput({ evidence }));
      expect(md).toContain('structurally present and not observed');
      expect(md).not.toMatch(/reproduced/i);
    }
  });

  it('says "reproduced" with matching player evidence', () => {
    for (const layer of ['player', 'observable'] as const) {
      const md = renderIssueMarkdown(
        makeInput({ evidence: [{ layer, text: 'buffered hole seen', matchesFaultSignature: true }] }),
      );
      expect(md).toMatch(/was reproduced in real playback/);
      expect(md).not.toContain('structurally present and not observed');
    }
  });

  it('does not let evidence text emit "reproduced" in the observed branch', () => {
    const md = renderIssueMarkdown(
      makeInput({
        evidence: [
          { layer: 'player', text: 'matched', matchesFaultSignature: true },
          { layer: 'structural', text: 'Falsely reproduced claim' },
        ],
      }),
    );
    expect(md.match(/reproduced/gi)?.length).toBe(1);
  });

  it('is byte-identical for equal input', () => {
    const a = renderIssueMarkdown(makeInput());
    const b = renderIssueMarkdown(makeInput());
    expect(a).toBe(b);
    expect(a.endsWith('\n')).toBe(true);
  });

  it('redacts URL-like and filename-like strings', () => {
    const md = renderIssueMarkdown(
      makeInput({
        browser: 'Chrome from https://cdn.customer.example.com/x',
        playerConfig: { src: 'https://cdn.acme.com/vid/seg1.m4s', note: 'board-meeting.mp4' },
        evidence: [
          { layer: 'structural', text: 'Fetched https://cdn.acme.com/secret/index.m3u8 for q3-board.mp4' },
          { layer: 'player', text: 'see www.acme.com/a and /Users/jane/Movies/confidential.mov and 10.0.0.5:8080' },
          { layer: 'observable', text: 'file "Q3 board review.mp4" and [click](https://evil.example/x)' },
        ],
      }),
    );
    for (const leaked of [
      'acme',
      'customer.example',
      'evil.example',
      'secret',
      'board-meeting',
      'q3-board',
      'Q3 board',
      'confidential',
      'jane',
      '10.0.0.5',
      '.mp4',
      '.m3u8',
      '.m4s',
    ]) {
      expect(md).not.toContain(leaked);
    }
    expect(md).toContain('[redacted]');
    expect(md).toContain('"note": "[redacted]"');
  });

  it('keeps only allowlisted http(s) URLs', () => {
    const md = renderIssueMarkdown(
      makeInput({ evidence: [{ layer: 'structural', text: 'see https://example.org/page' }] }),
    );
    const urls = md.match(/https?:\/\/[^\s)<>\]"'`]+/gi) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(ISSUE_LINK_ALLOWLIST).toContain(url);
  });

  it('escapes markdown so evidence cannot form links or HTML', () => {
    const md = renderIssueMarkdown(
      makeInput({ evidence: [{ layer: 'structural', text: '[x](#frag) <img src=y> `code`\n# heading' }] }),
    );
    expect(md).toContain('\\[x\\]\\(\\#frag\\)');
    expect(md).toContain('\\<img');
    const item = md.split('\n').find((l) => l.startsWith('- **[structural]**'))!;
    expect(item).not.toMatch(/(?<!\\)</);
    expect(md).not.toMatch(/^# heading/m);
  });

  it('accepts hash/short-code recipe links and redacts links with a scheme', () => {
    expect(renderIssueMarkdown(makeInput({ recipeLink: '#v1.abc_DEF-123=' }))).toContain('`#v1.abc_DEF-123=`');
    const md = renderIssueMarkdown(makeInput({ recipeLink: 'https://ghost.example/#r=F1' }));
    expect(md).not.toContain('ghost.example');
    expect(md).toContain('`[redacted]`');
  });

  it('survives odd config values without throwing', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    const md = renderIssueMarkdown(
      makeInput({ playerConfig: { cyclic, fn: () => 1, undef: undefined, nan: Number.NaN, big: 5n } }),
    );
    expect(md).toContain('"big": 5');
    expect(md).toContain('"nan": null');
    expect(md).not.toContain('"fn"');
    expect(md).toContain('[depth-limit]');
  });
});
