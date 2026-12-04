import type { TypedError } from '../errors.js';

export type HexDecodeError = TypedError<'HexDecodeError'> & { readonly message: string };

const HEX_DIGITS = '0123456789abcdef';

/** Lowercase hex encoding. No DOM / Node APIs. */
export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number;
    out += HEX_DIGITS[b >> 4]! + HEX_DIGITS[b & 0x0f]!;
  }
  return out;
}

function nibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48; // 0-9
  if (code >= 97 && code <= 102) return code - 87; // a-f
  if (code >= 65 && code <= 70) return code - 55; // A-F
  return -1;
}

/** Decodes hex (either case). Returns a typed error for odd length or non-hex characters. */
export function fromHex(hex: string): Uint8Array | HexDecodeError {
  if (hex.length % 2 !== 0) {
    return { kind: 'HexDecodeError', message: 'odd-length hex string' };
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const hi = nibble(hex.charCodeAt(i * 2));
    const lo = nibble(hex.charCodeAt(i * 2 + 1));
    if (hi < 0 || lo < 0) {
      return { kind: 'HexDecodeError', message: `invalid hex character near index ${i * 2}` };
    }
    out[i] = (hi << 4) | lo;
  }
  return out;
}
