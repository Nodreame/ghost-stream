/**
 * Disclosure gate and export actions (task 16.7; Requirements 18.5, 18.6, 18.10, 15.3, 16.11, 16.12,
 * 17.1, 17.2).
 *
 * One confirm control for the Public_Timing_Disclosure and four actions:
 *
 *   Enter Recipient Blind Replay  `enterBlindReplay` (task 22.4): encodes the recipe and moves the page
 *                                 to its hash, so the recipient view opens in one click
 *   Copy URL hash                 `exportUrlHash`
 *   Download Repro Pack (.zip)    `exportZip`
 *   Copy GitHub Issue Markdown    `exportIssueMarkdown`
 *
 * All four buttons are disabled while the disclosure is unconfirmed, and enabled after the user
 * confirms. The Blind Replay click reads only `confirmed` from the gate. A recipe too large for a URL
 * shows the redirect to the ZIP and does not navigate. Nothing else reads the gate: the experiment panel (which mounts this component through
 * `DisclosureGateSlot`), the hero controls, the conduit and the evidence views never see its state.
 * The disclosure list itself stays in the experiment panel, viewable without confirming.
 *
 * Results show in an `aria-live` region. A refusal (the pinned runtimes are not bundled) reads in
 * crimson and exports nothing. A confirmation turns the gate emerald.
 *
 * Exports carry a Media Provenance Report. That report states what was compared and what is disclosed;
 * it is not a cryptographic proof against timing side channels.
 */
import { createContext, createElement, useContext, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { MEDIA_PROVENANCE_REPORT_TITLE, applyCandidatePatch, isTypedError } from '@ghost-stream/core';
import { getExperiment, getExperimentModel, isExperimentModelError } from '../experiments';
import type { CaseModel, FaultId } from '../experiments';
import { useTelemetry } from '../telemetry/react';
import { useInitialState } from '../ui/use-initial-state';
import { downloadIssueMarkdown, enterBlindReplay, exportIssueMarkdown, exportUrlHash, exportZip } from './actions';
import type { BlindReplayResult, ExportDeps, IssueResult, UrlHashResult, ZipResult } from './actions';
import { useDisclosureGate } from './disclosure-gate';

export const GATE_HINT_UNCONFIRMED = 'Confirm the public timing disclosure to enable exports';
export const GATE_HINT_CONFIRMED = 'Public timing disclosure confirmed. Exports are enabled.';
export const EXCEEDS_BUDGET_HINT = 'Too large for a URL — use the Repro Pack ZIP';
export const REPLAY_HINT_UNCONFIRMED = 'Confirm the public timing disclosure to open the recipient view';
export const REPLAY_HINT_CONFIRMED =
  'Opens the recipient view with this recipe only. The sender expectation stays sealed until both replays finish.';

// ---------------------------------------------------------------------------------------------
// Dependency injection: the browser effects of the export actions.

const ExportDepsContext = createContext<Partial<ExportDeps>>({});

/** Overrides the browser effects (download, clipboard, runtime loading) of the gate below it. For tests. */
export function ExportDepsProvider(props: { readonly deps: Partial<ExportDeps>; readonly children: ReactNode }) {
  return createElement(ExportDepsContext.Provider, { value: props.deps }, props.children);
}

// ---------------------------------------------------------------------------------------------

type Tone = 'ok' | 'info' | 'error';

export interface Feedback {
  /** Disclosure and confirmation the result belongs to. A result of any other one is never shown. */
  readonly key: string;
  readonly action: 'url' | 'zip' | 'issue' | 'replay';
  /** The typed result kind, for example `ok`, `exceeds-budget`, `runtime-not-bundled`. */
  readonly code: string;
  readonly tone: Tone;
  readonly message: string;
  readonly markdown?: string;
}

const kilobytes = (n: number): string => `${(n / 1024).toFixed(1)} kB`;

export function urlFeedback(key: string, r: UrlHashResult): Feedback {
  switch (r.kind) {
    case 'ok':
      return { key, action: 'url', code: r.kind, tone: 'ok', message: `Copied ${r.url ?? r.hash}` };
    case 'copy-failed':
      return {
        key,
        action: 'url',
        code: r.kind,
        tone: 'error',
        message: `Could not copy automatically. The URL hash is ${r.url ?? r.hash}`,
      };
    case 'exceeds-budget':
      return { key, action: 'url', code: r.kind, tone: 'info', message: EXCEEDS_BUDGET_HINT };
    case 'recipe-invalid':
      return { key, action: 'url', code: r.kind, tone: 'error', message: `The recipe is invalid (${r.field}): ${r.message}` };
  }
}

export function replayFeedback(key: string, r: BlindReplayResult): Feedback | null {
  switch (r.kind) {
    case 'ok':
      return null;
    case 'exceeds-budget':
      return { key, action: 'replay', code: r.kind, tone: 'info', message: EXCEEDS_BUDGET_HINT };
    case 'recipe-invalid':
      return { key, action: 'replay', code: r.kind, tone: 'error', message: `The recipe is invalid (${r.field}): ${r.message}` };
  }
}

export function zipFeedback(key: string, r: ZipResult): Feedback {
  switch (r.kind) {
    case 'ok':
      return {
        key,
        action: 'zip',
        code: r.kind,
        tone: 'ok',
        message: `Downloaded ${r.fileName} (${kilobytes(r.byteLength)}) with ${r.runtimeFiles.length} bundled player runtimes.`,
      };
    case 'runtime-not-bundled':
    case 'expectation-failed':
    case 'download-failed':
      return { key, action: 'zip', code: r.kind, tone: 'error', message: r.message };
    case 'provenance-failed':
      return { key, action: 'zip', code: r.kind, tone: 'error', message: `${r.message} ${r.failures.join(', ')}` };
    case 'pack-invalid':
      return { key, action: 'zip', code: r.kind, tone: 'error', message: `Repro Pack not exported (${r.field}): ${r.message}` };
  }
}

export function issueFeedback(key: string, r: IssueResult): Feedback {
  if (r.kind === 'issue-failed') return { key, action: 'issue', code: r.kind, tone: 'error', message: r.message };
  const status = r.observed ? 'observed in playback' : 'structurally present, not observed';
  const copied =
    r.kind === 'ok' ? 'Copied the GitHub issue Markdown' : 'Could not copy automatically. The issue Markdown is below';
  return {
    key,
    action: 'issue',
    code: r.kind,
    tone: r.kind === 'ok' ? 'ok' : 'error',
    message: `${copied} for hls.js ${r.hlsVersion}. Fault status: ${status}.`,
    markdown: r.markdown,
  };
}

// ---------------------------------------------------------------------------------------------

export interface DisclosureGateProps {
  /** The experiment selected in the panel. A different one is a different disclosure, so it resets the gate. */
  readonly faultId: FaultId;
}

export function DisclosureGate({ faultId }: DisclosureGateProps) {
  const initial = useInitialState();
  const collector = useTelemetry();
  const injected = useContext(ExportDepsContext);
  const experiment = getExperiment(faultId);

  const model = useMemo(
    () => (initial.status === 'ready' ? getExperimentModel(faultId, initial.state.donors) : null),
    [initial, faultId],
  );
  // Only cases with a Candidate_Patch can fill a pack (it carries the patched side).
  const cases: readonly CaseModel[] = useMemo(
    () => (model !== null && !isExperimentModelError(model) ? model.cases.filter((c) => c.patch !== null) : []),
    [model],
  );
  const [chosenCase, setChosenCase] = useState<string | null>(null);
  const active = cases.find((c) => c.caseId === chosenCase) ?? cases[0];

  const disclosureKey = `${faultId}:${active?.caseId ?? 'none'}`;
  const gate = useDisclosureGate(disclosureKey);
  // Results belong to one confirmation of one disclosure.
  const gateKey = `${disclosureKey}#${gate.epoch}`;
  const [busy, setBusy] = useState<Feedback['action'] | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const hintId = useId();
  const replayHintId = useId();
  const caseLabelId = useId();

  if (initial.status !== 'ready' || active === undefined) return null;
  const state = initial;

  const run = async (action: Feedback['action']): Promise<void> => {
    // The gate is read here and nowhere else: an export never runs while the disclosure is unconfirmed.
    if (!gate.confirmed || busy !== null) return;
    setBusy(action);
    try {
      const descriptorCase = experiment.cases.find((c) => c.id === active.caseId);
      const patched = applyCandidatePatch(active.output, faultId);
      if (isTypedError(patched) || descriptorCase === undefined || active.patch === null) {
        setFeedback({
          key: gateKey,
          action,
          code: 'patch-failed',
          tone: 'error',
          message: 'The Candidate_Patch could not be applied, so nothing was exported.',
        });
        return;
      }
      if (action === 'url') {
        setFeedback(urlFeedback(gateKey, await exportUrlHash(active.recipe, injected)));
      } else if (action === 'zip') {
        const donor = state.state.donors.byId[experiment.donorId];
        if (donor === undefined) {
          setFeedback({ key: gateKey, action, code: 'donor-missing', tone: 'error', message: 'The public donor is not loaded.' });
          return;
        }
        const result = await exportZip(
          {
            fault: faultId,
            presetId: descriptorCase.presetId,
            recipe: active.recipe,
            broken: active.output,
            patched: patched.output,
            donor,
          },
          injected,
        );
        setFeedback(zipFeedback(gateKey, result));
      } else {
        const result = await exportIssueMarkdown(
          {
            fault: faultId,
            recipe: active.recipe,
            patchDiff: patched.diff,
            findings: active.findings,
            records: collector.records,
            signature: descriptorCase.signature,
            playerIds: descriptorCase.playerIds,
          },
          injected,
        );
        setFeedback(issueFeedback(gateKey, result));
      }
    } finally {
      setBusy(null);
    }
  };

  const enterReplay = (): void => {
    // The gate is read here for `confirmed` and nothing else. The recipe is the active case's public recipe.
    if (!gate.confirmed || busy !== null) return;
    const result = enterBlindReplay(active.recipe, injected);
    setFeedback(replayFeedback(gateKey, result));
  };

  const shown = gate.confirmed && feedback !== null && feedback.key === gateKey ? feedback : null;
  const disabled = !gate.confirmed || busy !== null;
  const disclosureCount = active.disclosure.length;

  const downloadMarkdown = (markdown: string): void => {
    const result = downloadIssueMarkdown(faultId, markdown, injected);
    if (result.kind === 'download-failed') {
      setFeedback({ key: gateKey, action: 'issue', code: result.kind, tone: 'error', message: result.message, markdown });
    }
  };

  return (
    <section
      className="gate exp-card"
      aria-label="Export gate"
      data-testid="disclosure-gate"
      data-gate-state={gate.state}
      data-fault={faultId}
      data-case={active.caseId}
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="card-title">Export</h3>
        <span className="telemetry" data-testid="gate-state-label">
          {gate.confirmed ? 'disclosure confirmed' : 'disclosure not confirmed'}
        </span>
      </header>

      {cases.length > 1 ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span id={caseLabelId} className="text-xs text-ink-dim">
            Case to export
          </span>
          <select
            aria-labelledby={caseLabelId}
            data-testid="gate-case"
            className="gate-select"
            value={active.caseId}
            onChange={(event) => setChosenCase(event.target.value)}
          >
            {cases.map((c) => (
              <option key={c.caseId} value={c.caseId}>
                {c.title}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      <button
        type="button"
        role="checkbox"
        aria-checked={gate.confirmed}
        className="gate-confirm mt-3"
        data-testid="gate-confirm"
        onClick={gate.toggle}
      >
        <span className="gate-box" aria-hidden="true">
          {gate.confirmed ? '✓' : ''}
        </span>
        <span>
          I confirm this timing is public: {disclosureCount} values incl. baseShift will be disclosed
        </span>
      </button>

      <p id={hintId} className="telemetry m-0 mt-2" data-testid="export-hint">
        {gate.confirmed ? GATE_HINT_CONFIRMED : GATE_HINT_UNCONFIRMED}
      </p>

      <div className="gate-replay mt-3" data-testid="blind-replay-entry">
        <button
          type="button"
          className="gate-enter"
          data-testid="enter-blind-replay"
          disabled={disabled}
          aria-describedby={replayHintId}
          onClick={enterReplay}
        >
          Enter Recipient Blind Replay
        </button>
        <p id={replayHintId} className="telemetry m-0" data-testid="blind-replay-hint">
          {gate.confirmed ? REPLAY_HINT_CONFIRMED : REPLAY_HINT_UNCONFIRMED}
        </p>
      </div>

      <div className="gate-actions mt-3" role="group" aria-label="Export actions">
        <button
          type="button"
          className="btn-ghost"
          data-testid="export-url-hash"
          disabled={disabled}
          aria-describedby={hintId}
          onClick={() => void run('url')}
        >
          Copy URL hash
        </button>
        <button
          type="button"
          className="btn-ghost"
          data-testid="export-zip"
          disabled={disabled}
          aria-describedby={hintId}
          onClick={() => void run('zip')}
        >
          Download Repro Pack (.zip)
        </button>
        <button
          type="button"
          className="btn-ghost"
          data-testid="export-issue"
          disabled={disabled}
          aria-describedby={hintId}
          onClick={() => void run('issue')}
        >
          Copy GitHub Issue Markdown
        </button>
      </div>

      <div className="gate-feedback mt-3" aria-live="polite" data-testid="export-feedback">
        {shown !== null ? (
          <p
            className="gate-message m-0"
            role={shown.tone === 'error' ? 'alert' : 'status'}
            data-tone={shown.tone}
            data-action={shown.action}
            data-result={shown.code}
            data-testid="export-result"
          >
            {shown.message}
          </p>
        ) : null}
        {shown !== null && shown.code === 'exceeds-budget' ? (
          <button
            type="button"
            className="btn-ghost mt-2"
            data-testid="redirect-to-zip"
            disabled={disabled}
            onClick={() => void run('zip')}
          >
            Download Repro Pack (.zip) instead
          </button>
        ) : null}
      </div>

      {shown !== null && shown.markdown !== undefined ? (
        <details open className="mt-3" data-testid="issue-preview">
          <summary className="exp-summary">
            <span className="card-title">Issue Markdown preview</span>
          </summary>
          <textarea
            readOnly
            className="gate-preview mt-2"
            aria-label="GitHub issue Markdown"
            data-testid="issue-markdown"
            value={shown.markdown}
            rows={12}
          />
          <button
            type="button"
            className="btn-ghost mt-2"
            data-testid="issue-download"
            onClick={() => downloadMarkdown(shown.markdown ?? '')}
          >
            Download .md
          </button>
        </details>
      ) : null}

      <p className="m-0 mt-3 text-xs leading-snug text-ink-faint" data-testid="gate-provenance-note">
        Exports include a {MEDIA_PROVENANCE_REPORT_TITLE}: the public donor mdat SHA-256, allowlist-regenerated
        playlists and init segments, and the timing disclosure above. It is not a cryptographic proof against timing
        side channels.
      </p>
    </section>
  );
}
