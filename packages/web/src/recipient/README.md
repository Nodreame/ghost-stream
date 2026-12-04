# Recipient blind replay (tasks 17.1 and 17.2)

The recipient opens a received reproducer and measures it **before** seeing the sender's claims
(Requirement 22). This directory holds the entry, the state machine, and the view scaffolding.
Task 17.2 plugged the replay driver, the reveal, and the Comparator into the seams described below.

## Entry

| Entry | Source | What is loaded |
| --- | --- | --- |
| URL hash (`#p1.<preset>.<version>` or `#r1.<recipe>`) | `decodeHash` | the recipe only. The Ghost_Stream_Output is **regrafted locally** from the recipe and the public donor, and the patched side comes from `applyCandidatePatch`. |
| ZIP (`Open Repro Pack (.zip)`) | `extractPack` over `File.arrayBuffer()` (no upload) | the recipe and the received `broken/` and `patched/` files. The received files are verified with `verifyProvenance` (with `launcher.html`). |

A decode or extraction error (`HashDecodeError` malformed, truncated or unknown-version,
`PackAllowlistError` naming the entry, `PackReadError`) puts the machine in the terminal `error`
state. The typed error is shown, no donor is loaded, and no player session is created. A failing
Media Provenance Report also ends in `error` (`ProvenanceFailed`) and plays nothing.

The summary shown in `loading` is titled **Media Provenance Report**. It reports pass or fail, the failed
checks by file and check name, and whether the patched side equals the single-variable
Candidate_Patch. The UI makes no claim beyond what those checks cover.

## What "sender expectation" means per entry

- **ZIP entry:** the Sender_Expectation stored in the pack (`sender-expectation.json`).
- **Link entry:** a link carries no Sender_Expectation and no sender observations. The expectation is
  the **structural prediction derived from the recipe**: it is rebuilt from Core's analyses of the
  recipe and its regrafted output (`buildSenderExpectation`) at the reveal transition, and it contains
  no sender observation.

## State machine

```
loading -> replaying -> revealing -> compared
   \___________\____________\______> error   (terminal)
```

`BLIND_REPLAY_TRANSITIONS` is the exported table. `reduceBlindReplay` is pure and rejects every
illegal event with an `IllegalTransition`, so only that order is reachable.

- `loading`: decode or extract, regraft, verify. Errors go to `error`.
- `replaying`: both streams play in independent sessions (each with its own `Hls`, `<video>`, and
  Virtual_Loader, and its own virtual file map). The recipient starts the replay with
  `beginReplay()`. A side with no stream (no Candidate_Patch applies) starts `skipped`.
- `revealing`: entered when both sides are done. The machine unseals the expectation here and nowhere
  else, then calls `onReplayFinished`.
- `compared`: the Comparator result is stored (`complete(comparison)`).

## Keeping the expectation out of React

`SealedExpectation` (`sealed.ts`) holds a producer in a closure. `reveal()` returns the value only while
the machine state is `revealing`. In any other state it returns `ExpectationSealed` and does not run
the producer. The holder is a local of `createBlindReplayMachine`; it is not a property of the machine,
the view, a prop, the store, or the driver context. The view's `revealed` field is `null` until the
`expectation-revealed` event, which the reducer accepts only in `revealing`.

Rendering modules (`view.tsx`, `stepper.tsx`, `lanes.tsx`, `provenance-panel.tsx`,
`use-blind-replay.ts`, `describe-error.ts`) import neither the Comparator nor the sealed holder. The
panel for `revealing` and `compared` is injected through `RecipientViewProps.reveal`. A static test in
`src/__tests__/recipient.test.tsx` enforces this, and sentinel strings in a real pack show that none
of them reaches the DOM, React props, hook state, or the store before the reveal.

## Replay (task 17.2)
`replay-driver.ts` (`createReplayDriver`) runs when the recipient presses **Start blind replay** (a user
gesture). It loads the runtime selected in the store at that moment, then builds two sessions with
`createPlayerSession`: ids `recipient-broken` and `recipient-patched`, each with its own `Hls`, its own
`<video>` (the two elements of `ReplayVideos`), and its own Virtual_Loader over its own virtual file map.
It calls `session.start()` and nothing else. There is no `requestSeek`, no `currentTime` write, and no
handler that reads the other side. The collector records `mediaTime`, `buffered` holes, and `hls.js`
events under each player id.

A side finishes on `ended`, on a fatal `hls.js` error, when the runtime or session cannot start, or when
the timeout guard (`DEFAULT_REPLAY_TIMEOUT_MS`, 60 s) fires. A timeout is reported as `timed out`, never
as `ended`. When the browser has no Media Source Extensions, no session is created, both sides finish as
failed, and the reveal says that player and observable layers were not measured. The driver writes how
each side ended to a `ReplayReport` (`replay-report.ts`). The report holds no telemetry and no expectation.

The runtime switcher works while loading or replaying. A switch while the replay runs calls
`machine.resetReplay()`: both sessions are destroyed, their telemetry is cleared, and the view returns to
the not-started `replaying` state. It is rejected after `revealing`, and the switcher is disabled there,
so the expectation cannot influence which runtime gets measured.

## Reveal and comparison (task 17.2)
When the machine enters `revealing` it unseals the expectation and calls `onReplayFinished`, which is
`createRevealHandler` (`reveal-compare.ts`). Only that module and the reveal panel import the Comparator,
and they are not reachable from the replaying-phase modules (enforced by the static test).
1. `parseSenderExpectation` parses the revealed record.
2. `measureAllStructural` runs on the received (verified) outputs and goes through `recordStructural`
   under each stream's own player id (structural layer).
3. `compare(expectation, records, { runtimeVersion, playerId: 'recipient-broken' })` is the verdict. **The
   expectation describes the broken stream.** The runtime is the one selected at Start.
4. The patched stream is not held to the expectation, because the Candidate_Patch is meant to change
   behavior. Its records are measured next to the broken records (`reveal-measure.ts`). The same
   expectation is also run against the patched run once, and the panel labels it as the effect of the
   patch, not a failure.
5. `complete(result)` moves to `compared`.

`RevealPanel` (`reveal.tsx`, plugged in through the `reveal` prop) shows the first divergence (layer tag,
`hls.js` version, time in ms) with a crimson ring, or the statement that the observations match for the
measured layers. Layers without records read `not measured`. It shows the expectation next to the
measurement for each layer, the `REPRODUCED` or `structurally present, not observed` label from
`decideReproduced` (player and observable records only), and the single-variable Candidate_Patch diff
next to the measured difference between the two runs. The wording says the patch removed a hole only when
the patched run measured no buffered hole while the broken run measured one.

`wiring.ts` (`createRecipientWiring`) joins driver, handler, and panel around one report. `AppShell` uses
it by default. `AppShellProps.recipient.replay` injects `loadRuntime` and `createSession` into the real
driver for tests. A caller-supplied `replayDriver` (or `null`) means the caller owns the replay side and
the shell adds no default handler or panel.
