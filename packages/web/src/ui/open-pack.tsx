/**
 * "Open Repro Pack (.zip)" affordance (task 16.1). Picking a file selects recipient mode. The file
 * is held in the store only. It is not read, parsed, or uploaded here. The recipient flow (task 17)
 * does the extraction locally.
 */
import { useRef } from 'react';
import type { ChangeEvent } from 'react';
import { PackageIcon } from './icons';

export function OpenPackButton({ onOpen }: { readonly onOpen: (file: File) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const onChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    if (file !== undefined) onOpen(file);
    // Allow picking the same file again later.
    event.target.value = '';
  };
  return (
    <>
      <button type="button" className="btn-ghost" data-testid="open-pack" onClick={() => input.current?.click()}>
        <PackageIcon width={14} height={14} />
        Open Repro Pack (.zip)
      </button>
      <input
        ref={input}
        type="file"
        accept=".zip,application/zip"
        hidden
        tabIndex={-1}
        aria-label="Repro Pack ZIP file"
        data-testid="open-pack-input"
        onChange={onChange}
      />
    </>
  );
}
