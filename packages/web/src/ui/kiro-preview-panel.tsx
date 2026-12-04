/**
 * Live Kiro MCP Tool Preview (task 22.4; Requirement 31.8).
 *
 * A read-only selector over the three recipient MCP tools and the JSON each returns, computed in memory
 * by `kiro-preview.ts` from a public recipe and its public donor. It touches no network and no file.
 * Mono type is used only inside the request line and the JSON.
 */
import { useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { DonorTemplate, TimelineRecipe } from '@ghost-stream/core';
import { KIRO_TOOLS, buildKiroToolPreview } from './kiro-preview';
import type { KiroToolName } from './kiro-preview';

export const PREVIEW_LABEL = 'In-memory preview of what the Kiro MCP tool returns (same Core functions)';

const TOOL_BLURB: Readonly<Record<KiroToolName, string>> = {
  inspect_public_recipe: 'Normalized recipe, fault ID and Public Timing Disclosure.',
  verify_sanitization: 'Media Provenance Report: checks, verdict and the fixed statement.',
  graft_from_recipe: 'Output file list with sizes and SHA-256 values. Never the bytes.',
};

export interface KiroPreviewPanelProps {
  readonly recipe: TimelineRecipe | null;
  readonly donor: DonorTemplate | null;
}

export function KiroPreviewPanel({ recipe, donor }: KiroPreviewPanelProps) {
  const [tool, setTool] = useState<KiroToolName>('inspect_public_recipe');
  const refs = useRef(new Map<KiroToolName, HTMLButtonElement>());

  const preview = useMemo(
    () => (recipe !== null && donor !== null ? buildKiroToolPreview(tool, recipe, donor) : null),
    [tool, recipe, donor],
  );

  const select = (next: KiroToolName, focus: boolean): void => {
    setTool(next);
    if (focus) refs.current.get(next)?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const last = KIRO_TOOLS.length - 1;
    let target: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') target = index === last ? 0 : index + 1;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') target = index === 0 ? last : index - 1;
    else if (event.key === 'Home') target = 0;
    else if (event.key === 'End') target = last;
    if (target === null) return;
    event.preventDefault();
    select(KIRO_TOOLS[target]!, true);
  };

  return (
    <section
      className="exp-card grid gap-3"
      aria-label="Kiro MCP tool preview"
      data-testid="kiro-mcp-preview"
      data-tool={tool}
      data-state={preview === null ? 'waiting' : preview.error === null ? 'ready' : 'error'}
    >
      <div className="grid gap-1">
        <h3 className="section-title">Live Kiro MCP tool preview</h3>
        <p className="m-0 text-sm text-ink-dim" data-testid="kiro-mcp-label">
          {PREVIEW_LABEL}. Read only. No network, no file, no media bytes.
        </p>
      </div>

      <div className="grid gap-1">
        <span id="kiro-tool-label" className="field-label">
          Tool
        </span>
        <div role="radiogroup" aria-labelledby="kiro-tool-label" className="segmented exp-selector" data-testid="kiro-tool-selector">
          {KIRO_TOOLS.map((name, index) => {
            const checked = name === tool;
            return (
              <button
                key={name}
                ref={(el) => {
                  if (el === null) refs.current.delete(name);
                  else refs.current.set(name, el);
                }}
                type="button"
                role="radio"
                aria-checked={checked}
                tabIndex={checked ? 0 : -1}
                data-testid={`kiro-tool-${name}`}
                className="segmented-option"
                onClick={() => select(name, false)}
                onKeyDown={(event) => onKeyDown(event, index)}
              >
                {name}
              </button>
            );
          })}
        </div>
      </div>

      <p className="m-0 text-xs text-ink-dim" data-testid="kiro-tool-blurb">
        {TOOL_BLURB[tool]}
      </p>

      {preview === null ? (
        <p className="telemetry m-0" role="status" data-testid="kiro-mcp-waiting">
          Waiting for the public donors to load.
        </p>
      ) : (
        <>
          <p className="lab-request m-0" data-testid="kiro-mcp-request">
            {preview.request}
          </p>
          {preview.overall !== null ? (
            <p className="m-0 text-sm" data-testid="kiro-mcp-verdict" data-overall={preview.overall}>
              Media Provenance Report overall: <b>{preview.overall}</b>. It is not a cryptographic proof against timing side
              channels.
            </p>
          ) : null}
          <pre
            className="lab-code"
            data-testid="kiro-mcp-output"
            data-tool={tool}
            tabIndex={0}
            aria-label={`${tool} response preview`}
          >
            {preview.json}
          </pre>
        </>
      )}
    </section>
  );
}
