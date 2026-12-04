/**
 * Typed-error convention for @ghost-stream/core.
 *
 * Fallible functions NEVER throw for expected failures. They return either the
 * success value or a plain object with a string-literal `kind` discriminant,
 * e.g. `{ kind: 'ParseError', offset, boxType, message }`.
 *
 * Success values must not have a top-level `kind` property that collides with an
 * error kind, so callers can narrow with `isTypedError`.
 */
export interface TypedError<K extends string = string> {
  readonly kind: K;
}

/** Narrowing helper: true when `value` is a typed-error object (has a string `kind`). */
export function isTypedError<T>(value: T | TypedError): value is TypedError {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { kind?: unknown }).kind === 'string'
  );
}

/** Narrowing helper for a specific error kind. */
export function isErrorOfKind<K extends string>(
  value: unknown,
  kind: K,
): value is TypedError<K> {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === kind
  );
}
