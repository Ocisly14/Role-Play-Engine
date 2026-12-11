// src/engine/actions/onsetOccurrences.ts
//
// The start of an action is an event. Someone who gets up and walks to the
// door is seen getting up before they arrive; someone who opens their mouth
// is heard starting to talk before the line is finished. An earlier design
// let others perceive an action only when it ENDED, so a long action was
// invisible for its whole length and a reply was decided against a world in
// which the other person had not yet begun.
//
// An onset row carries one fact, of type ONSET_FACT, whose content is the
// actor's own command: what they set out to do — an intent, never a result.
// Its perceivers are everyone at the actor's place, clear on both senses;
// with DECISIONS_PERCEIVERS the orchestrator replaces them with graded ones.
// The actor is not among them: they know what they are doing.

import type { DynamicGameStateManager } from "../../state/DynamicGameState.js";
import { charactersAtSameLocation } from "../../state/perceivedLocation.js";
import type { GameDateTime } from "../core/types.js";
import type { EngineAction, Occurrence } from "./types.js";

export const ONSET_FACT = "onset";

/** The id an action's onset row carries. */
export function onsetOccurrenceId(actionId: string): string {
  return `occ_onset_${actionId}`;
}

/** Whether this row is the start of an action, not something that came of
 *  one. */
export function isOnset(occurrence: Occurrence): boolean {
  return occurrence.facts.some((f) => f.type === ONSET_FACT);
}

/** One onset row per action just committed active. Actions refused at the
 *  start never reach here: only what the start judgement accepted began. */
export function buildOnsetOccurrences(
  started: readonly EngineAction[],
  dgsm: DynamicGameStateManager,
  at: GameDateTime
): Occurrence[] {
  const out: Occurrence[] = [];
  for (const action of started) {
    if (action.status !== "active") continue;
    const { command } = action;
    if (!dgsm.isNpcAlive(command.actorId)) continue;
    const id = onsetOccurrenceId(action.id);
    const position = dgsm.getCharacterPosition(command.actorId);
    const locationId = position
      ? (dgsm.resolveLocationId?.(position) ?? command.issuedSceneId)
      : command.issuedSceneId;
    const targets = [
      ...new Set(
        command.objectRefs
          .filter((ref) => ref.kind === "character")
          .map((ref) => ref.id)
          .filter((ref) => ref !== command.actorId)
      ),
    ];
    out.push({
      id,
      tickId: at,
      sourceActionIds: [action.id],
      ...(locationId ? { locationId } : {}),
      facts: [
        {
          id: `${id}#f0`,
          type: ONSET_FACT,
          content: command.description,
          entityRefs: command.objectRefs.map((ref) => ({
            kind: ref.kind,
            id: ref.id,
          })),
        },
      ],
      participants: [
        { characterId: command.actorId, role: "actor" },
        ...targets.map((characterId) => ({
          characterId,
          role: "target" as const,
        })),
      ],
      perceivers: charactersAtSameLocation(command.actorId, dgsm).map(
        (characterId) => ({ characterId, sight: "clear", hearing: "clear" })
      ),
      signals: [{ factIds: [`${id}#f0`], channel: "visual" }],
    });
  }
  return out;
}
