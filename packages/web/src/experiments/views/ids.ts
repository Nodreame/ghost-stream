/**
 * Player ids of the experiment views (task 16.6). The ids come from the experiment catalog, so the
 * panel's evidence ledger and runtime rows see exactly the records the views produce.
 */
import { getExperiment } from '../catalog';
import type { FaultId } from '../catalog';
import type { RuntimeVersion } from '../../telemetry/types';

/** The ids of one catalog case, for example `['f4-cold', 'f4-warm']`. */
export function casePlayerIds(faultId: FaultId, caseId: string): readonly string[] {
  const found = getExperiment(faultId).cases.find((c) => c.id === caseId);
  if (found === undefined) throw new RangeError(`no case ${faultId}/${caseId}`);
  return found.playerIds;
}

/** The id of the case player that ends with `-<version>` (the F5 convention `f5-<case>-<version>`). */
export function runtimePlayerId(faultId: FaultId, caseId: string, version: RuntimeVersion): string {
  const id = casePlayerIds(faultId, caseId).find((candidate) => candidate.endsWith(`-${version}`));
  if (id === undefined) throw new RangeError(`no player id for ${faultId}/${caseId} on ${version}`);
  return id;
}

/**
 * Players of the F5 negative control (the F1 output run on both runtimes inside the F5 view). They are
 * not catalog players, because the control belongs to the F5 view and not to a case of the F5 panel
 * ledger: the panel ledger of F5 therefore counts only the two F5 jump cases.
 */
export const F5_CONTROL_PLAYER_IDS: Readonly<Record<RuntimeVersion, string>> = {
  '1.7.4': 'f5-f1-control-1.7.4',
  '1.6.13': 'f5-f1-control-1.6.13',
};
