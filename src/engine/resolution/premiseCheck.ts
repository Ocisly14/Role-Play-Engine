// src/engine/resolution/premiseCheck.ts
//
// Does what an actor set out to do still make sense? A command is written
// from what its actor last saw. When something happens to the people, items
// or places it names while it runs — the man being pulled out from under the
// table stands up by himself — the action is built on a premise that no
// longer holds, and settling it at its end narrates doing what has already
// happened. After each step, every live action something touched this step
// is put to Decisions as one predicate; an action judged no longer doable as
// described is interrupted at once, so its actor decides again on the world
// as it now is.
//
// Behind DECISIONS_PREMISE (`off | shadow | on`, default on). Shadow only
// records which actions it would have interrupted.

import { type DecisionQuestion, decide } from "../../models/decisions.js";
import type { DynamicGameStateManager } from "../../state/DynamicGameState.js";
import { isOnset } from "../actions/onsetOccurrences.js";
import type { EngineAction, Occurrence } from "../actions/types.js";
import { touches } from "../core/occurrenceHistory.js";
import type { GameDateTime } from "../core/types.js";
import type { FastPathMode } from "../shared/fastPath.js";
import { premiseInputs } from "./decisionsInputs.js";

/** An action whose premise Decisions answers holding at less than this is
 *  interrupted. */
export const PREMISE_HOLDS_MIN = 0.5;

export interface PremiseCandidate {
  action: EngineAction;
  /** This step's rows that touched it, onsets left out. */
  touching: Occurrence[];
}

export type DecidePremisesFn = (
  dgsm: DynamicGameStateManager,
  candidates: readonly PremiseCandidate[]
) => Promise<Array<{ actionId: string; reason: string }>>;

/** DECISIONS_PREMISE, default `on` (unlike the other fast paths it replaces
 *  no model call: off simply leaves broken premises in place). */
export function premiseMode(
  env: NodeJS.ProcessEnv = process.env
): FastPathMode {
  const raw = env.DECISIONS_PREMISE?.trim();
  if (raw === "off" || raw === "shadow" || raw === "on") return raw;
  return "on";
}

/** The live actions this step's rows touched. An action that ended this
 *  step is not live, and an onset is only someone beginning something —
 *  nothing has come of it yet. The step's closings (`closing`) happened at
 *  the instant its starts began: they touch only what was under way before
 *  then — an action that began at that instant was decided after its actor
 *  turned away from what is closing, and never against it. */
export function premiseCandidates(
  active: readonly EngineAction[],
  stepOccurrences: readonly Occurrence[],
  closing?: { at: GameDateTime; rows: readonly Occurrence[] }
): PremiseCandidate[] {
  const rows = stepOccurrences.filter((o) => !isOnset(o));
  const closed = (closing?.rows ?? []).filter((o) => !isOnset(o));
  const out: PremiseCandidate[] = [];
  for (const action of active) {
    if (action.status !== "active") continue;
    const before =
      closing !== undefined &&
      action.startedAt !== undefined &&
      action.startedAt < closing.at;
    const touching = [...(before ? closed : []), ...rows].filter((o) =>
      touches(action, o)
    );
    if (touching.length > 0) out.push({ action, touching });
  }
  return out;
}

function factsOf(rows: readonly Occurrence[]): string {
  return rows
    .flatMap((o) =>
      o.facts.map((f) =>
        f.type === "utterance" ? `said: "${f.content}"` : f.content
      )
    )
    .join(" ");
}

function actorName(dgsm: DynamicGameStateManager, id: string): string {
  return dgsm.getNpcProfile?.(id)?.name ?? id;
}

export const decidePremises: DecidePremisesFn = async (dgsm, candidates) => {
  if (candidates.length === 0) return [];
  const questions: DecisionQuestion[] = candidates.map(
    ({ action, touching }) => ({
      type: "predicate",
      name: `holds:${action.id}`,
      instructions: `${actorName(dgsm, action.command.actorId)} is doing: ${action.command.description} (since ${action.startedAt ?? action.submittedAt}). Since then: ${factsOf(touching)} Can they still do it as described?`,
    })
  );
  const result = await decide({
    operation: "decisions:premise",
    input: { text: premiseInputs(dgsm, candidates) },
    questions,
    cacheKey: "engine:premise",
    allowPartial: true,
  });
  if (!result.ok) return [];
  const out: Array<{ actionId: string; reason: string }> = [];
  for (const { action, touching } of candidates) {
    const p = result.answers.get(`holds:${action.id}`)?.probability;
    if (p === undefined || p >= PREMISE_HOLDS_MIN) continue;
    out.push({
      actionId: action.id,
      reason: `What they set out to do no longer holds as described: ${factsOf(touching)}`,
    });
  }
  return out;
};
