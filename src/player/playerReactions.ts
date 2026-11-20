import {
  type EngineAction,
  type Occurrence,
  perceivesSource,
} from "../engine/actions/types.js";
import type { TickReport } from "../engine/core/types.js";
import { addMinutes } from "../state/gameClock.js";
import type { PlayerReactionWait } from "./playerState.js";

const RESPONSE_WINDOW_MINUTES = 2;
type GetAction = (id: string) => EngineAction | undefined;

function involves(occurrence: Occurrence, id: string): boolean {
  return occurrence.participants.some(
    (person) => person.characterId === id && person.role !== "actor"
  );
}

function namesCharacter(action: EngineAction | undefined, id: string): boolean {
  return (
    action?.command.objectRefs.some(
      (ref) => ref.kind === "character" && ref.id === id
    ) ?? false
  );
}

/** Open a short wait when someone could recognize a completed interaction. */
export function beginPlayerReactionWait(
  playerId: string,
  report: TickReport,
  getAction: GetAction
): PlayerReactionWait | undefined {
  const completed = new Set(
    report.transitions
      .filter((t) => t.actorId === playerId && t.to === "completed")
      .map((t) => t.actionId)
  );
  if (completed.size === 0) return undefined;

  const characterIds = new Set<string>();
  for (const occurrence of report.occurrences) {
    const ownSources = occurrence.sourceActionIds.filter((id) =>
      completed.has(id)
    );
    if (ownSources.length === 0) continue;
    const actions = ownSources.map(getAction);
    const spokenToRoom =
      !occurrence.participants.some((person) => person.role === "target") &&
      occurrence.facts.some((fact) => fact.type === "utterance");
    for (const perceiver of occurrence.perceivers) {
      const id = perceiver.characterId;
      if (id === playerId || !perceivesSource(perceiver)) continue;
      if (
        involves(occurrence, id) ||
        actions.some((action) => namesCharacter(action, id)) ||
        (spokenToRoom && perceiver.hearing === "clear")
      ) {
        characterIds.add(id);
      }
    }
  }
  if (characterIds.size === 0) return undefined;
  return {
    characterIds: [...characterIds],
    until: addMinutes(report.gameDateTime, RESPONSE_WINDOW_MINUTES),
  };
}

/** Only settled or in-progress world occurrences can count as a response. */
export function perceivedPlayerReaction(
  playerId: string,
  waiting: PlayerReactionWait,
  occurrences: readonly Occurrence[],
  getAction: GetAction
): boolean {
  return occurrences.some((occurrence) => {
    const perceiver = occurrence.perceivers.find(
      (person) => person.characterId === playerId
    );
    if (!perceiver || !perceivesSource(perceiver)) return false;
    return occurrence.sourceActionIds.some((id) => {
      const action = getAction(id);
      return (
        action !== undefined &&
        waiting.characterIds.includes(action.command.actorId) &&
        (involves(occurrence, playerId) || namesCharacter(action, playerId))
      );
    });
  });
}
