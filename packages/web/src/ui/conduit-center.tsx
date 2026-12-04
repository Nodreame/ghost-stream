/**
 * Center: the timeline graft conduit (tasks 16.1, 16.4; Requirements 18.1, 18.4).
 *
 * The section frame, recipe line and patch indicator live here. `GraftConduit` renders the inline
 * Surgical Suture Bridge SVG (what crosses and what is severed, fracture arc or cross-stitches)
 * and, inside a collapsed drawer, the three lanes per segment (playlist expected, container
 * sampled, player presented). The bridge is a structural illustration. It is not telemetry and
 * shows no playback result. The column is only as tall as the monitor row (task 22.3).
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
      className="conduit-panel flex flex-col gap-2 p-3"
    >
      <div className="chamber-head flex items-center justify-between gap-2">
        <h2 id="chamber-center-title" className="section-title">
          Suture bridge
        </h2>
        <EvidenceTag layer="structural" />
      </div>
      <GraftConduit recipeLine={recipeLine} />
      <p className="m-0" data-testid="conduit-patch-indicator">
        <span className="patch-indicator">{patchApplied ? 'patch armed · replay uses patched output' : 'patch idle'}</span>
      </p>
    </section>
  );
}
