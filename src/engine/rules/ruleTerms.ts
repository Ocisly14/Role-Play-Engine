// src/engine/rules/ruleTerms.ts
//
// The engine's shared definitions, written once. Several readers judge or
// write against the same terms — the LLM settlement (its tool schemas, phase
// instructions and rule documents), the Decisions fast paths, the validators'
// feedback — and each used to carry its own hand-written wording, which had
// already drifted ("a new objective result" in one place, "a new observable
// result" in another). Every TypeScript reader now prints these strings; the
// rule documents are prose and cannot import them, so
// `__tests__/ruleTerms.test.ts` pins them to the same words.
//
// A definition says what a term IS. It carries no examples and no hints about
// when to choose it — that judgement belongs to whoever is asked.

import type { EndingDecision } from "../resolution/worldResolutionStageSchemas.js";

type EndingMode = EndingDecision["mode"];

/** What each ending mode means. */
export const ENDING_MODE_MEANING: Readonly<Record<EndingMode, string>> = {
  outcome:
    "the action leaves a new objective result; a checked attempt always ends this way",
  pure_speech:
    "an unchecked action that is only its words; code delivered the words when they were said",
  no_change:
    "an unchecked action without words that leaves no new objective result",
};

/** The three modes on one line, in their fixed order. */
export function renderEndingModes(): string {
  return (["outcome", "pure_speech", "no_change"] as const)
    .map((m) => `\`${m}\` — ${ENDING_MODE_MEANING[m]}`)
    .join("; ");
}

/** How long an attempt takes when it speaks. */
export const TALK_DURATION_RULE =
  "Words take as long as they take to say. A say command is nothing but its words and is heard the moment they have been said; any other command lasts the time of what it does, and its words are said as it is done — to speak first, the actor says it first.";

/** What a travel route is. */
export const STATED_ROUTE_RULE =
  "The route is the way the actor's own words state, as ordered place ids — never a leg they did not state.";

/** What the Surroundings section is. */
export const SURROUNDINGS_MEANING =
  "From each place where an action being settled took place: where every living character stands and how far — `meters` is the straight line between the two places' points, through walls, floors and ground alike (0 is the same place); where a place has no point, `walkMinutes` is the walking time by the ways that join them instead (null is not joined). The places they stand in follow; doors, windows and walls are in the descriptions, on either side.";

/** When an attempt is checked at all. */
export const CHECK_NEED_RULE =
  "A check is only for an attempt whose success is genuinely in doubt and that the declared skill covers; an attempt that will very likely succeed, or has no real difficulty, takes no check.";

/** What an item's placement is. */
export const ITEM_PLACEMENT_MEANING =
  'placement: where the thing is within the place, as a short phrase ("beside the till", "in the till drawer"). Required for every item put down at a place; a fixture the place\'s setting cites has none.';

/** What an item's container is. */
export const ITEM_CONTAINER_MEANING =
  "container: the id of the item it sits inside, under or behind, when that item can hide it (a drawer, a closed cabinet, a suitcase, a mattress). Whether it can be seen is that container's own description — open or shut, clear or solid, which way it faces. An open shelf, a knife block or a tray hides nothing and is never a container.";

/** How an ending action is written. Without it the settlement froze a
 *  finished action at its last picture — a letter "read line by line, still
 *  open in her hands" — and the actor took itself to be mid-task. */
export const ENDED_ACTION_RULE =
  'An action being ended is over now: its outcome, and any occurrence that shows it, say it as finished — what was done and the state it left — never a picture of it still under way ("she reads the letter to the last line; it is still open in her hand", not "she reads it line by line").';

/** What an unattended process is (design:
 *  docs/superpowers/specs/2026-11-20-unattended-processes-design.md §5.4).
 *  Read by the Decisions question that records one and by the settlement
 *  that checks one. A definition, never a rule for when to pick it. */
export const UNATTENDED_PROCESS_MEANING =
  "An unattended process is a thing that goes on changing by itself with time while nobody tends it — a pot on a lit burner, bread in a hot oven, a bath filling from an open tap, a candle burning down. Merely being in a state — a lamp that is on, a door that stands open — is not one.";

/** How a due unattended process is settled. Without it the world froze a
 *  thing at the last sentence anyone wrote about it: a pot left on a lit
 *  burner was "still simmering" three hours later. */
export const UNATTENDED_PROCESS_RULE =
  "A due unattended process (listed under `Unattended Processes`, id `PROC_…`) is settled as what the time since its `untouchedSince` did to that thing, written as the state it is in now (\"the soup has boiled dry; a black crust has formed on the bottom of the pot\"), never as something a person did. It may reach beyond the thing — smoke or fire in the place is a scene condition, harm to another item is that item's change, harm to a person is that person's change — each sourced to the process id. If nothing worth recording has come of it yet, it changes nothing.";
