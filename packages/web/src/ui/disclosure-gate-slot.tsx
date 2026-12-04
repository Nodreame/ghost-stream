/**
 * Slot of the disclosure gate (filled by task 16.7).
 *
 * The Fault_Experiment panel (task 16.5) shows the Public_Timing_Disclosure list without any gate:
 * viewing it and playing the stream never need a confirmation (Requirement 18.5). The panel mounts this
 * slot and tells it which experiment is selected, and nothing else. The confirm control, the gate state
 * and the three export actions live in `src/export/`, so the panel, playback, the conduit and the
 * evidence view never read the gate state (Requirement 18.10).
 */
import { DisclosureGate } from '../export';
import type { FaultId } from '../experiments';

export interface DisclosureGateSlotProps {
  /** The experiment selected in the panel. */
  readonly faultId: FaultId;
}

export function DisclosureGateSlot({ faultId }: DisclosureGateSlotProps) {
  return (
    <div data-testid="disclosure-gate-slot" data-slot="disclosure-gate">
      <DisclosureGate faultId={faultId} />
    </div>
  );
}
