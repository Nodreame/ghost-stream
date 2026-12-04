/**
 * Runtime switcher (task 16.1; Requirement 20.1): a segmented radio group for the two pinned
 * `hls.js` builds. In task 16.1 it only records the selection in the store. Loading a runtime and
 * recreating players happens in later tasks.
 */
import { useRef } from 'react';
import type { KeyboardEvent } from 'react';
import { RUNTIME_OPTIONS, useWorkbench, useWorkbenchStore } from './store';
import type { RuntimeVersion } from './store';

export interface RuntimeSwitcherProps {
  /** Locks the choice (for example once the recipient's expectation is revealed). Default: usable. */
  readonly disabled?: boolean;
  /** Draws the group in bio-teal, to point at it from a nearby callout (F5, the version boundary). */
  readonly highlight?: boolean;
}
export function RuntimeSwitcher({ disabled = false, highlight = false }: RuntimeSwitcherProps = {}) {
  const store = useWorkbenchStore();
  const selected = useWorkbench((s) => s.runtime);
  const refs = useRef(new Map<RuntimeVersion, HTMLButtonElement>());

  const select = (version: RuntimeVersion, focus: boolean): void => {
    if (disabled) return;
    store.setRuntime(version);
    if (focus) refs.current.get(version)?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (disabled) return;
    const last = RUNTIME_OPTIONS.length - 1;
    let target: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') target = index === last ? 0 : index + 1;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') target = index === 0 ? last : index - 1;
    else if (event.key === 'Home') target = 0;
    else if (event.key === 'End') target = last;
    if (target === null) return;
    event.preventDefault();
    select(RUNTIME_OPTIONS[target]!, true);
  };

  return (
    <div className="flex flex-col gap-1" data-testid="runtime-switcher" data-disabled={disabled ? 'true' : undefined} data-highlight={highlight ? 'true' : undefined}>
      <span id="runtime-switcher-label" className="field-label">
        hls.js runtime
      </span>
      <div role="radiogroup" aria-labelledby="runtime-switcher-label" className="segmented">
        {RUNTIME_OPTIONS.map((version, index) => {
          const checked = version === selected;
          return (
            <button
              key={version}
              ref={(el) => {
                if (el === null) refs.current.delete(version);
                else refs.current.set(version, el);
              }}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-disabled={disabled ? true : undefined}
              disabled={disabled}
              tabIndex={checked ? 0 : -1}
              data-testid={`runtime-${version}`}
              className="segmented-option"
              onClick={() => select(version, false)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              {version}
            </button>
          );
        })}
      </div>
    </div>
  );
}
