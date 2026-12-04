import type { PayloadSummary, SummaryValue } from './types';

const MAX_STRING = 240;
const MAX_KEYS = 24;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function primitive(value: unknown): SummaryValue | undefined {
  if (value === null) return null;
  switch (typeof value) {
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'boolean':
      return value;
    case 'string':
      return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}...` : value;
    case 'bigint':
      return value.toString();
    default:
      return undefined;
  }
}

function put(out: Record<string, SummaryValue>, key: string, value: unknown): void {
  const p = primitive(value);
  if (p !== undefined) out[key] = p;
}

function pick(
  out: Record<string, SummaryValue>,
  prefix: string,
  source: Record<string, unknown>,
  keys: readonly string[],
): void {
  for (const key of keys) {
    put(out, `${prefix}${key.charAt(0).toUpperCase()}${key.slice(1)}`, source[key]);
  }
}

/**
 * Reduces an `hls.js` event payload to a flat, primitive-only record.
 *
 * Live `hls.js` objects (fragments, level details, SourceBuffers) are large, cyclic, and mutable, so
 * the collector keeps only the small set of fields that matter for the five faults. Byte payloads
 * (`data`, `payload`) are never copied. Unknown top-level primitives are kept, capped at 24 keys.
 */
export function summarizePayload(data: unknown): PayloadSummary {
  const out: Record<string, SummaryValue> = {};
  if (!isPlainObject(data)) {
    put(out, 'value', data);
    return out;
  }
  let count = 0;
  for (const [key, value] of Object.entries(data)) {
    if (count >= MAX_KEYS) break;
    if (key === 'data' || key === 'payload') continue;
    const p = primitive(value);
    if (p !== undefined) {
      out[key] = p;
      count++;
    }
  }
  const frag = data['frag'];
  if (isPlainObject(frag)) {
    pick(out, 'frag', frag, ['sn', 'level', 'type', 'start', 'duration', 'cc']);
  }
  const details = data['details'];
  if (isPlainObject(details)) {
    pick(out, 'details', details, ['totalduration', 'startSN', 'endSN', 'live']);
  }
  const initPTS = data['initPTS'];
  if (isPlainObject(initPTS)) {
    pick(out, 'initPTS', initPTS, ['baseTime', 'timescale']);
  }
  const error = data['error'];
  if (isPlainObject(error) || error instanceof Error) {
    put(out, 'errorMessage', (error as { message?: unknown }).message);
  }
  const response = data['response'];
  if (isPlainObject(response)) {
    pick(out, 'response', response, ['code', 'text']);
  }
  return out;
}
