/**
 * Center: the timeline graft conduit (tasks 16.1, 16.4; Requirements 18.1, 18.4).
 *
 * The section frame, recipe line and patch indicator live here. `GraftConduit` renders the pipe,
 * the allowlisted fields that cross, the blocked list, and the three lanes per segment (playlist
 * expected, container sampled, player presented). The emerald flow is decoration for "timeline
 * skeleton only". It is not telemetry and shows no playback result.
 */
import { useInitialState } from './use-initial-state';
import { useWorkbench } from './store';
import { EvidenceTag } from './evidence-legend';
import { GraftConduit } from '../conduit/graft-conduit';

export function ConduitCenter() {
  const initial = useInitialState();
  const patchApplied = useWorkbench((s) => s.patchApplied);
  const recipeLine =
    initial.status === 'ready'
      ? `recipe ${initial.state.recipe.faultExperiment} · ${initial.state.recipe.segments.length} segments · ${initial.state.recipe.donorId}`
      : initial.status === 'loading'
        ? 'recipe loading…'
        : 'recipe unavailable';
  return (
    <section
      aria-labelledby="chamber-center-title"
      data-testid="chamber-center"
      data-patched={patchApplied}
      className="conduit-panel flex min-h-72 flex-col gap-4 p-5"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 id="chamber-center-title" className="eyebrow">
          Timeline graft conduit
        </h2>
        <EvidenceTag layer="structural" />
      </div>
      <p className="telemetry" data-testid="conduit-recipe">
        {recipeLine}
      </p>
      <GraftConduit />
      <p className="mt-auto" data-testid="conduit-patch-indicator">
        <span className="patch-indicator">{patchApplied ? 'patch armed · replay uses patched output' : 'patch idle'}</span>
      </p>
    </section>
  );
}
