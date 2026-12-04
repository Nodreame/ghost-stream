/**
 * Registry of live experiment views (task 16.5 provides the slot, task 16.6 fills it).
 *
 * The Fault_Experiment panel renders `getExperimentView(faultId)` below its cards when a view is
 * registered, and renders nothing for that slot otherwise, so no placeholder or disabled control is
 * shown for a view that does not exist. A view registers once at module load:
 *
 * ```ts
 * registerExperimentView('F2', F2View);
 * ```
 *
 * A view attaches its players to the shared collector with the player ids listed in the catalog
 * (`ExperimentCaseDescriptor.playerIds`), so the panel's ledger and runtime rows see its records.
 */
import type { ComponentType } from 'react';
import type { FaultId } from './catalog';

export interface ExperimentViewProps {
  readonly faultId: FaultId;
}

const views = new Map<FaultId, ComponentType<ExperimentViewProps>>();

/** Registers `component` as the live view of `faultId`. Returns a function that removes it again. */
export function registerExperimentView(faultId: FaultId, component: ComponentType<ExperimentViewProps>): () => void {
  views.set(faultId, component);
  return () => {
    if (views.get(faultId) === component) views.delete(faultId);
  };
}

export function getExperimentView(faultId: FaultId): ComponentType<ExperimentViewProps> | null {
  return views.get(faultId) ?? null;
}
