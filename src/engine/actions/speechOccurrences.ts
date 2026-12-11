// src/engine/actions/speechOccurrences.ts
//
// Words are a by-product of the action that says them: they are said as it
// is done. A command's utterance is delivered by code at its `speechDueAt`
// — the action's own end; for words alone, the instant they have been said —
// as a row of its own. The settlement never writes a spoken line. Two
// earlier designs: words written by the settlement at the end of a
// minute-long tick (a greeting said while sitting down arrived a minute
// late), then words delivered at the action's START (a man who meant to sit
// down and then speak was heard before he had crossed the room, and the
// renderer, told what he "set out to do", sat him down early).

import type { GameDateTime } from "../core/types.js";
import type { EngineAction, Occurrence, OccurrencePerceiver } from "./types.js";

/** The id an action's words carry when delivered. */
export function speechOccurrenceId(actionId: string): string {
  return `occ_speech_${actionId}`;
}

/** The row that delivers this action's words: an `utterance` fact (the words,
 *  verbatim) and a `speech` fact (what the speaker did as they said them;
 *  what came of it is the settlement's, told separately). The speaker hears their own words
 *  and is always among the perceivers. */
export function buildSpeechOccurrence(
  action: EngineAction,
  perceivers: readonly OccurrencePerceiver[],
  at: GameDateTime,
  locationId?: string
): Occurrence {
  const { command } = action;
  const id = speechOccurrenceId(action.id);
  const words = command.utterance?.trim() ?? "";
  const targets = [
    ...new Set(
      command.objectRefs
        .filter((ref) => ref.kind === "character")
        .map((ref) => ref.id)
        .filter((ref) => ref !== command.actorId)
    ),
  ];
  const listed = perceivers.filter((p) => p.characterId !== command.actorId);
  const place = locationId ?? command.issuedSceneId;
  return {
    id,
    tickId: at,
    sourceActionIds: [action.id],
    ...(place ? { locationId: place } : {}),
    facts: [
      {
        id: `${id}#f0`,
        type: "utterance",
        content: words,
        entityRefs: [{ kind: "character", id: command.actorId }],
      },
      {
        id: `${id}#f1`,
        type: "speech",
        content: action.wordsOnly
          ? `Saying it was all they did: ${command.description}`
          : `Said as they did this (what came of it is told separately, not here): ${command.description}`,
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
    perceivers: [
      { characterId: command.actorId, sight: "clear", hearing: "clear" },
      ...listed,
    ],
    signals: [{ factIds: [`${id}#f0`, `${id}#f1`], channel: "sound" }],
  };
}

/** Whether this row is someone's words being delivered. */
export function isSpeechOccurrence(occurrence: Occurrence): boolean {
  return occurrence.facts.some((f) => f.type === "utterance");
}
