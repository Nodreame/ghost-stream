/**
 * Left chamber: the quarantined original (tasks 16.1 and 16.2; Requirements 18.1, 18.2, 18.3).
 * Crimson borders, hazard-tape corner brackets, a rotated confidential seal, and a "no egress"
 * badge. The drop zone loads a local HLS folder into the Virtual_FS only: files are read with
 * `File.arrayBuffer()` and held in memory. Nothing is uploaded or requested.
 */
import { useMemo, useRef, useState } from 'react';
import type { ChangeEvent, DragEvent } from 'react';
import { useVideoSlots } from './video-slots';
import { SIDE_PHASE_TEXT, SideEvidencePresence, SideStatus } from './engine-panels';
import { useEngineView } from '../engine/react';
import { MonitorPoster, isPosterVisible } from './monitor-poster';
import confidentialBoardroom from '../assets/art/confidential-boardroom.webp';
import { LEFT_PLAYER_ID, useTelemetryRecords } from '../telemetry/react';
import type { TimeRangeTuple } from '../telemetry';
import { FolderIcon, LockIcon } from './icons';
import { SAMPLE_LABEL } from '../app-data';
import { describeSourceError, useSources } from '../sources';
import '../sources/drop-zone.css';

const formatBytes = (n: number): string => `${n.toLocaleString('en-US')} B`;
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** `webkitdirectory` is not in React's input typings; the DOM attribute is spelled lowercase. */
const DIRECTORY_INPUT_PROPS = { webkitdirectory: '' } as Record<string, string>;
const fmtRange = ([start, end]: TimeRangeTuple): string => `[${start.toFixed(2)}, ${end.toFixed(2)})`;

export function ChamberLeft() {
  const source = useSources();
  const engineView = useEngineView();
  const { left } = useVideoSlots();
  // The fracture alert is derived only from player-layer `buffered` records of the left player that
  // report a real hole. Structural records, stimuli, and the other player never raise it.
  const bufferedRecords = useTelemetryRecords({ playerId: LEFT_PLAYER_ID, layers: ['player'], kinds: ['buffered'] });
  const fracture = useMemo<TimeRangeTuple | null>(() => {
    for (const record of bufferedRecords) {
      if (record.kind === 'buffered' && record.holes.length > 0) return record.holes[0]!;
    }
    return null;
  }, [bufferedRecords]);

  let status: string;
  if (source.busy) {
    status = 'reading files into memory…';
  } else if (source.status === 'loading') {
    status = 'staging sample in memory…';
  } else if (source.status === 'error') {
    status = 'sample unavailable';
  } else {
    status = `staged in memory · ${plural(source.fileCount, 'file')} · ${formatBytes(source.bytes)}`;
    const info = source.customerPlaylistInfo;
    if (info !== null) {
      status += ` · ${plural(info.segmentCount, 'segment')} · ${info.extinfSumSeconds.toFixed(2)} s`;
    }
  }

  return (
    <section
      aria-labelledby="chamber-left-title"
      data-testid="chamber-left"
      data-source-kind={source.kind}
      className="chamber-crimson hazard-corners flex flex-col gap-2 p-3"
    >
      <div className="chamber-head flex items-center justify-between gap-3">
        <h2 id="chamber-left-title" className="section-title" style={{ color: 'var(--color-arterial)' }}>
          Quarantine chamber
        </h2>
        <span className="seal-stamp seal-stamp-compact" data-testid="seal-stamp">
          Confidential · Quarantined
        </span>
      </div>
      <div className="chamber-chips flex flex-wrap content-start items-center gap-x-2 gap-y-1">
        <p className="m-0 text-sm font-semibold text-ink" data-testid="sample-label">
          {source.label}
        </p>
        <span className="badge-crimson" data-testid="no-egress-badge">
          <LockIcon width={12} height={12} />
          No egress · 0 outbound
        </span>
        <span className="telemetry" data-testid="sample-status" role="status">
          {status}
        </span>
      </div>
      <div className="video-slot video-slot-crimson video-slot-hud" data-testid="video-slot-left">
        <video
          ref={left}
          data-testid="video-left"
          aria-label={
            source.kind === 'builtin-sample'
              ? 'Original stream (confidential sample)'
              : 'Original stream (local folder)'
          }
          muted
          playsInline
          controls
          preload="none"
        />
        <MonitorPoster
          src={confidentialBoardroom}
          testId="art-confidential-poster"
          visible={isPosterVisible(engineView.left.phase)}
        />
        <div
          className="hud hud-confidential"
          data-live={isPosterVisible(engineView.left.phase) ? 'false' : 'true'}
          data-testid="hud-confidential"
          data-alert={fracture !== null ? 'true' : 'false'}
        >
          <span className="hud-frame" aria-hidden="true" />
          <div className="hud-stack">
            <span className="hud-badge" aria-hidden="true">
              <span className="hud-rec-dot" />
              INTERNAL LIVE · Q4 REVENUE BRIEFING
            </span>
            <div className="hud-meta-row">
              <span className="video-slot-caption" data-testid="caption-left">
                original · {SIDE_PHASE_TEXT[engineView.left.phase]}
              </span>
              <span className="hud-watermark-text" aria-hidden="true" data-testid="hud-watermark">
                corp-live.internal
              </span>
            </div>
            {fracture !== null ? (
              <span className="hud-fracture" data-testid="hud-fracture">
                FRACTURE · buffered hole {fmtRange(fracture)}
              </span>
            ) : null}
          </div>
        </div>
      </div>
      <SideStatus side="left" />
    </section>
  );
}

/**
 * Below the live spine: evidence presence, source errors and the zero-upload drop zone. The drop
 * zone loads a local HLS folder into the Virtual_FS only (nothing is uploaded or requested).
 */
export function ChamberLeftReadouts() {
  const source = useSources();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const onDragOver = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault(); // required, or the browser refuses the drop
    event.dataTransfer.dropEffect = 'copy';
    if (!dragOver) setDragOver(true);
  };
  const onDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    setDragOver(false);
  };
  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragOver(false);
    void source.loadDroppedFiles(event.dataTransfer); // snapshots the DataTransfer synchronously
  };
  const onPick = (event: ChangeEvent<HTMLInputElement>): void => {
    const input = event.currentTarget;
    void source.loadDroppedFiles(Array.from(input.files ?? []));
    input.value = ''; // lets the same folder be chosen again
  };

  return (
    <div className="readouts-panel readouts-crimson flex flex-col gap-2" data-testid="chamber-left-readouts">
      <SideEvidencePresence side="left" />
      {source.lastError !== null ? (
        <p role="alert" className="source-error" data-testid="source-error" data-error-kind={source.lastError.kind}>
          {describeSourceError(source.lastError)}
        </p>
      ) : null}
      <div
        role="group"
        aria-label="Local folder drop zone"
        aria-describedby="drop-zone-hint"
        data-testid="drop-zone"
        data-dragover={dragOver ? 'true' : 'false'}
        className="drop-zone"
        onDragEnter={onDragOver}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <FolderIcon width={18} height={18} aria-hidden="true" />
        <div>
          <p className="text-sm text-ink">Drop a local HLS folder here</p>
          <p id="drop-zone-hint" className="telemetry" data-testid="upload-status">
            Local only · 0 bytes uploaded
          </p>
        </div>
        <div className="drop-zone-actions">
          <button
            type="button"
            className="btn-ghost"
            data-testid="choose-folder"
            onClick={() => inputRef.current?.click()}
          >
            Choose folder
          </button>
          <button
            type="button"
            className="btn-ghost"
            data-testid="reset-sample"
            disabled={source.kind === 'builtin-sample' && !source.busy && source.lastError === null}
            onClick={() => source.resetToBuiltinSample()}
          >
            Use built-in {SAMPLE_LABEL}
          </button>
        </div>
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          tabIndex={-1}
          aria-label="Choose a local HLS folder"
          data-testid="folder-input"
          onChange={onPick}
          {...DIRECTORY_INPUT_PROPS}
        />
      </div>
    </div>
  );
}
