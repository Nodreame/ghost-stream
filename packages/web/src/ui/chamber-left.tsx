/**
 * Left chamber: the quarantined original (tasks 16.1 and 16.2; Requirements 18.1, 18.2, 18.3).
 * Crimson borders, hazard-tape corner brackets, a rotated confidential seal, and a "no egress"
 * badge. The drop zone loads a local HLS folder into the Virtual_FS only: files are read with
 * `File.arrayBuffer()` and held in memory. Nothing is uploaded or requested.
 */
import { useRef, useState } from 'react';
import type { ChangeEvent, DragEvent } from 'react';
import { useVideoSlots } from './video-slots';
import { SIDE_PHASE_TEXT, SideStatus } from './engine-panels';
import { useEngineView } from '../engine/react';
import { FolderIcon, LockIcon } from './icons';
import { SAMPLE_LABEL } from '../app-data';
import { describeSourceError, useSources } from '../sources';
import '../sources/drop-zone.css';

const formatBytes = (n: number): string => `${n.toLocaleString('en-US')} B`;
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** `webkitdirectory` is not in React's input typings; the DOM attribute is spelled lowercase. */
const DIRECTORY_INPUT_PROPS = { webkitdirectory: '' } as Record<string, string>;

export function ChamberLeft() {
  const source = useSources();
  const engineView = useEngineView();
  const { left } = useVideoSlots();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);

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
    <section
      aria-labelledby="chamber-left-title"
      data-testid="chamber-left"
      data-source-kind={source.kind}
      className="chamber-crimson hazard-corners flex min-h-72 flex-col gap-4 p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 id="chamber-left-title" className="eyebrow" style={{ color: 'var(--color-crimson)' }}>
            Quarantine chamber
          </h2>
          <p className="mt-1 text-lg font-semibold tracking-wide text-ink" data-testid="sample-label">
            {source.label}
          </p>
        </div>
        <span className="seal-stamp" data-testid="seal-stamp">
          Confidential · Quarantined
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="badge-crimson" data-testid="no-egress-badge">
          <LockIcon width={12} height={12} />
          No egress · 0 outbound
        </span>
        <span className="telemetry" data-testid="sample-status" role="status">
          {status}
        </span>
      </div>
      <div className="video-slot video-slot-crimson" data-testid="video-slot-left">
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
        <span className="video-slot-caption" data-testid="caption-left">
          original · {SIDE_PHASE_TEXT[engineView.left.phase]}
        </span>
      </div>
      <SideStatus side="left" />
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
    </section>
  );
}
