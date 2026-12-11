import { isOnset } from "../engine/actions/onsetOccurrences.js";
import {
  type EngineAction,
  type Occurrence,
  perceivesSource,
} from "../engine/actions/types.js";
import type { TickReport } from "../engine/core/types.js";
import { addSeconds } from "../state/gameClock.js";
import type { PlayerReactionWait } from "./playerState.js";

/** How long, in game seconds, the player waits after their own action has
 *  ended for someone to do something to or at them. The wait ends when the
 *  answer lands — however long the answer takes to say — and this is only
 *  its ceiling. It bounds the reaction window (the stream's highlight) and
 *  the manual clock's follow-through alike. */
export const PLAYER_RESPONSE_WINDOW_SECONDS = 300;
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

/** Who could respond to what `actorId` just finished: everyone else who
 *  perceived, at its source, an occurrence of an action of theirs that
 *  completed this tick, and who was in it, was named by it, or clearly heard
 *  words said to the room. Empty when no interaction of theirs ended. */
export function interactionWitnesses(
  actorId: string,
  report: Pick<TickReport, "transitions" | "occurrences">,
  getAction: GetAction
): string[] {
  const completed = new Set(
    report.transitions
      .filter((t) => t.actorId === actorId && t.to === "completed")
      .map((t) => t.actionId)
  );
  if (completed.size === 0) return [];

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
      if (id === actorId || !perceivesSource(perceiver)) continue;
      if (
        involves(occurrence, id) ||
        actions.some((action) => namesCharacter(action, id)) ||
        (spokenToRoom && perceiver.hearing === "clear")
      ) {
        characterIds.add(id);
      }
    }
  }
  return [...characterIds];
}

/** Open the reaction window when someone could respond to the player's
 *  completed interaction. */
export function beginPlayerReactionWait(
  playerId: string,
  report: TickReport,
  getAction: GetAction
): PlayerReactionWait | undefined {
  const characterIds = interactionWitnesses(playerId, report, getAction);
  if (characterIds.length === 0) return undefined;
  return {
    characterIds,
    until: addSeconds(report.gameDateTime, PLAYER_RESPONSE_WINDOW_SECONDS),
  };
}

/** Something someone else did was aimed at the player and has landed: an
 *  occurrence the player perceives at its source, sourced by anything that
 *  is not the player's own action, with the player among its people (not as
 *  its actor) or named by that other action's command. What others do that
 *  is not aimed at them — a glass wiped, a pot stirred — does not count. */
function directedAtPlayer(
  playerId: string,
  occurrences: readonly Occurrence[],
  getAction: GetAction
): boolean {
  return occurrences.some((occurrence) => {
    const perceiver = occurrence.perceivers.find(
      (person) => person.characterId === playerId
    );
    if (!perceiver || !perceivesSource(perceiver)) return false;
    // Someone starting to speak to the player is not yet an answer: the
    // words are, when they land (their own row, at speechDueAt).
    if (
      isOnset(occurrence) &&
      occurrence.sourceActionIds.some((id) =>
        Boolean(getAction(id)?.command.utterance?.trim())
      )
    ) {
      return false;
    }
    const othersSources = occurrence.sourceActionIds.filter(
      (id) => getAction(id)?.command.actorId !== playerId
    );
    if (occurrence.sourceActionIds.length > 0 && othersSources.length === 0) {
      return false;
    }
    return (
      involves(occurrence, playerId) ||
      othersSources.some((id) => namesCharacter(getAction(id), playerId))
    );
  });
}

/** What the manual clock's follow-through does after a tick:
 *  - `answered`: something aimed at the player landed — stop for them;
 *  - `quiet`: their action is over and nothing has been aimed at them for
 *    the whole window — let the world run on at its own pace;
 *  - `hold`: keep running the ticks back to back. */
export type FollowThroughVerdict = "hold" | "answered" | "quiet";

export function followThroughVerdict(input: {
  playerId: string;
  /** This tick's report; null when there is none (the tick failed). */
  report: Pick<TickReport, "occurrences"> | null;
  hasLiveAction: boolean;
  /** Game seconds since the player's action ended (0 while it runs). */
  quietSeconds: number;
  getAction: GetAction;
}): FollowThroughVerdict {
  if (
    input.report &&
    directedAtPlayer(input.playerId, input.report.occurrences, input.getAction)
  ) {
    return "answered";
  }
  if (input.hasLiveAction) return "hold";
  // The runner steps the world to the window's end, so it is reached exactly.
  return input.quietSeconds >= PLAYER_RESPONSE_WINDOW_SECONDS
    ? "quiet"
    : "hold";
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
