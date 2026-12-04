import { describe, expect, it } from 'vitest';
import {
  MAX_BOX_DEPTH,
  isParseError,
  readBoxHeader,
  readChildBoxes,
  requireChild,
} from '../../src/isobmff/box-reader.js';

function box(type: string, payload: number[] = []): number[] {
  const size = 8 + payload.length;
  return [
    (size >>> 24) & 0xff, (size >>> 16) & 0xff, (size >>> 8) & 0xff, size & 0xff,
    ...[...type].map((c) => c.charCodeAt(0)),
    ...payload,
  ];
}

const view = (bytes: number[]) => new DataView(new Uint8Array(bytes).buffer);

describe('readBoxHeader', () => {
  it('reads a 32-bit size header', () => {
    const h = readBoxHeader(view(box('free', [1, 2, 3])), 0, 11, 1);
    expect(isParseError(h)).toBe(false);
    expect(h).toMatchObject({ type: 'free', headerSize: 8, end: 11, payloadStart: 8 });
  });

  it('reads a 64-bit largesize header', () => {
    const bytes = [0, 0, 0, 1, ...[...'mdat'].map((c) => c.charCodeAt(0)), 0, 0, 0, 0, 0, 0, 0, 18, 9, 9];
    const h = readBoxHeader(view(bytes), 0, bytes.length, 1);
    expect(h).toMatchObject({ type: 'mdat', headerSize: 16, end: 18 });
  });

  it('reads a uuid header with its extended type', () => {
    const ext = Array.from({ length: 16 }, (_, i) => i);
    const bytes = box('uuid', ext);
    const h = readBoxHeader(view(bytes), 0, bytes.length, 1);
    expect(h).toMatchObject({ type: 'uuid', headerSize: 24, payloadStart: 24 });
    expect(!isParseError(h) && Array.from(h.userType ?? [])).toEqual(ext);
  });

  it('extends size 0 to the container end', () => {
    const bytes = [0, 0, 0, 0, ...[...'mdat'].map((c) => c.charCodeAt(0)), 1, 2, 3];
    const h = readBoxHeader(view(bytes), 0, bytes.length, 1);
    expect(h).toMatchObject({ type: 'mdat', end: bytes.length });
  });

  it('returns ParseError for a declared size beyond the remaining bytes', () => {
    const bytes = box('moof', [1, 2]);
    bytes[3] = 0x40;
    const h = readBoxHeader(view(bytes), 0, bytes.length, 1);
    expect(h).toMatchObject({ kind: 'ParseError', offset: 0, boxType: 'moof' });
  });

  it('returns ParseError for a 64-bit size beyond the remaining bytes without throwing', () => {
    const bytes = [0, 0, 0, 1, ...[...'mdat'].map((c) => c.charCodeAt(0)), 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
    expect(readBoxHeader(view(bytes), 0, bytes.length, 1)).toMatchObject({ kind: 'ParseError', boxType: 'mdat' });
  });

  it('returns ParseError for truncated headers and sizes below the header length', () => {
    expect(readBoxHeader(view([0, 0, 0]), 0, 3, 1)).toMatchObject({ kind: 'ParseError', boxType: null });
    const tiny = box('free');
    tiny[3] = 4;
    expect(readBoxHeader(view(tiny), 0, 8, 1)).toMatchObject({ kind: 'ParseError', boxType: 'free' });
  });

  it('accepts depth 16 and rejects depth 17', () => {
    const bytes = box('free');
    expect(isParseError(readBoxHeader(view(bytes), 0, 8, MAX_BOX_DEPTH))).toBe(false);
    expect(readBoxHeader(view(bytes), 0, 8, MAX_BOX_DEPTH + 1)).toMatchObject({ kind: 'ParseError' });
  });
});

describe('readChildBoxes / requireChild', () => {
  it('lists children in order and reports a missing required child', () => {
    const bytes = [...box('traf', [...box('tfhd'), ...box('trun')])];
    const v = view(bytes);
    const parent = readBoxHeader(v, 0, bytes.length, 1);
    if (isParseError(parent)) throw new Error('unexpected');
    const kids = readChildBoxes(v, parent.payloadStart, parent.end, 2);
    if (isParseError(kids)) throw new Error('unexpected');
    expect(kids.map((k) => k.type)).toEqual(['tfhd', 'trun']);
    expect(requireChild(kids, 'trun', parent)).toMatchObject({ type: 'trun' });
    expect(requireChild(kids, 'tfdt', parent)).toMatchObject({
      kind: 'ParseError',
      offset: 0,
      boxType: 'traf',
    });
  });

  it('propagates a child overrun as ParseError', () => {
    const bytes = [...box('moof', [...box('mfhd'), 0, 0, 0, 99, 116, 114, 97, 102])];
    const v = view(bytes);
    const kids = readChildBoxes(v, 8, bytes.length, 2);
    expect(kids).toMatchObject({ kind: 'ParseError', offset: 16, boxType: 'traf' });
  });
});
