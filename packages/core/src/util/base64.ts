import type { TypedError } from '../errors.js';

export type Base64DecodeError = TypedError<'Base64DecodeError'> & { readonly message: string };

const STD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function encodeWith(bytes: Uint8Array, alphabet: string, pad: boolean): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
    out += alphabet[(n >> 18) & 63]! + alphabet[(n >> 12) & 63]! + alphabet[(n >> 6) & 63]! + alphabet[n & 63]!;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = (bytes[i] as number) << 16;
    out += alphabet[(n >> 18) & 63]! + alphabet[(n >> 12) & 63]! + (pad ? '==' : '');
  } else if (rem === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8);
    out += alphabet[(n >> 18) & 63]! + alphabet[(n >> 12) & 63]! + alphabet[(n >> 6) & 63]! + (pad ? '=' : '');
  }
  return out;
}

function decodeWith(text: string, alphabet: string, requirePad: boolean): Uint8Array | Base64DecodeError {
  let end = text.length;
  let padCount = 0;
  while (end > 0 && text[end - 1] === '=') {
    end--;
    padCount++;
  }
  if (padCount > 2) return { kind: 'Base64DecodeError', message: 'too much padding' };
  if (requirePad && text.length % 4 !== 0) {
    return { kind: 'Base64DecodeError', message: 'length is not a multiple of 4' };
  }
  if (!requirePad && padCount > 0) {
    return { kind: 'Base64DecodeError', message: 'unexpected padding' };
  }
  if (end % 4 === 1) return { kind: 'Base64DecodeError', message: 'invalid length' };

  const out = new Uint8Array(Math.floor((end * 3) / 4));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < end; i++) {
    const v = alphabet.indexOf(text[i]!);
    if (v < 0) return { kind: 'Base64DecodeError', message: `invalid character at index ${i}` };
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
      acc &= (1 << bits) - 1;
    }
  }
  // Non-canonical encodings (leftover bits must be zero) are rejected so round trips are exact.
  if (acc !== 0) return { kind: 'Base64DecodeError', message: 'non-canonical trailing bits' };
  return out;
}

/** Standard base64 with `=` padding. */
export function toBase64(bytes: Uint8Array): string {
  return encodeWith(bytes, STD_ALPHABET, true);
}

export function fromBase64(text: string): Uint8Array | Base64DecodeError {
  return decodeWith(text, STD_ALPHABET, true);
}

/** URL-safe base64 (RFC 4648 §5) without padding. */
export function toBase64Url(bytes: Uint8Array): string {
  return encodeWith(bytes, URL_ALPHABET, false);
}

export function fromBase64Url(text: string): Uint8Array | Base64DecodeError {
  return decodeWith(text, URL_ALPHABET, false);
}
