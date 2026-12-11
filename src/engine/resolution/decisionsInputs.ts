// src/engine/resolution/decisionsInputs.ts
//
// What each Decisions request is shown (design §6.7.3). The rule is that a
// request carries what its questions need and nothing else. They used to carry
// the LLM settlement's whole world context — about 21k tokens, two thirds of
// it the town's outdoor prose, the questions themselves 2–8% — and the answers
// read none of it.

import type { DynamicGameStateManager } from "../../state/DynamicGameState.js";
import { actionIdForCommand } from "../actions/actionStore.js";
import {
  type ActionCommand,
  type EngineAction,
  renderGradeScale,
} from "../actions/types.js";
import { SURROUNDINGS_MEANING } from "../rules/ruleTerms.js";
import { SKILL_BASE_VALUES, catalogSkillName } from "../rules/skillCatalog.js";
import {
  durationGuidanceLine,
  getSkillReference,
} from "../rules/skillReference.js";
import type { CharacterSnapshot, EngineResolutionContext } from "./types.js";
import { resolutionWorklist } from "./worldDeltaValidator.js";
import {
  commandForPrompt,
  diceRollForPrompt,
} from "./worldResolutionStagePrompts.js";

const section = (title: string, data: unknown): string =>
  `## ${title}\n${JSON.stringify(data, null, 1)}`;

/** A person as the questions need them: who, where, in what state, doing
 *  what. No attributes, skill values or SAN. */
function person(
  c: CharacterSnapshot,
  context: EngineResolutionContext
): Record<string, unknown> {
  const doing = context.actions.activeActions.find(
    (a) => a.command.actorId === c.id
  );
  return {
    id: c.id,
    name: c.name,
    ...(c.appearance ? { appearance: c.appearance } : {}),
    alive: c.alive,
    locationId: c.locationId,
    ...(c.spot ? { spot: c.spot } : {}),
    ...(c.conditions.length > 0 ? { conditions: c.conditions } : {}),
    ...(doing ? { doing: doing.command.description } : {}),
  };
}

/**
 * The actor's value in the skill their command declares — trained value, or
 * the catalog base when untrained. Whether an attempt "will very likely
 * succeed" depends on who makes it (a nurse listening to a chest, a retired
 * keeper dressing his own wound), so the check question needs it; nothing
 * else of the character's sheet is shown.
 */
function declaredSkillValue(
  context: EngineResolutionContext,
  command: ActionCommand
): number | undefined {
  const skill = catalogSkillName(command.declaredSkillId ?? "");
  if (!skill) return undefined;
  const actor = context.state.characters.find((c) => c.id === command.actorId);
  return actor?.skills[skill] ?? SKILL_BASE_VALUES.get(skill);
}

function placesAt(context: EngineResolutionContext, ids: ReadonlySet<string>) {
  return context.state.places.filter((p) => ids.has(p.id));
}

function itemsAt(context: EngineResolutionContext, ids: ReadonlySet<string>) {
  return context.state.items.filter((item) => {
    const holder = context.state.itemHolders[item.id] ?? "";
    if (holder.startsWith("scene:")) return ids.has(holder.slice(6));
    // Carried: shown when its carrier is at one of these places.
    const carrier = context.state.characters.find((c) => c.id === holder);
    return carrier ? ids.has(carrier.locationId) : false;
  });
}

function peopleAt(
  context: EngineResolutionContext,
  ids: ReadonlySet<string>
): Record<string, unknown>[] {
  return context.state.characters
    .filter((c) => ids.has(c.locationId))
    .map((c) => person(c, context));
}

function actorPlaces(
  context: EngineResolutionContext,
  actorIds: Iterable<string>
): Set<string> {
  const out = new Set<string>();
  for (const id of actorIds) {
    const c = context.state.characters.find((x) => x.id === id);
    if (c?.locationId) out.add(c.locationId);
  }
  return out;
}

/**
 * A declared skill's guidance as a start needs it: what it covers, how long
 * it takes, and how hard each level is. The failure shading and the state
 * surface are for writing an outcome, which a start never does.
 */
function startSkillGuidance(skillId: string): string | null {
  const ref = getSkillReference(skillId);
  if (!ref) return null;
  const lines = [`### ${ref.title}`, ref.description];
  if (ref.durationGuidance)
    lines.push(durationGuidanceLine(ref.durationGuidance));
  const kept = (ref.guidanceBody ?? "")
    .split(/\n(?=## )/)
    .filter(
      (part) =>
        part.startsWith("## Applicability") ||
        part.startsWith("## Success levels")
    );
  lines.push(...kept);
  return lines.join("\n\n");
}

/** The start judgement: where the actors stand, what is there, who is there
 *  (the opposition choices), the new commands, and the declared skills.
 *
 *  The order saves nothing. Decisions caches the whole input as one unit
 *  and reads it back only for a byte-identical input: measured, 148
 *  requests sharing a 1.4k–4.5k-token leading run with one a few seconds
 *  earlier on the same key read 0 cached tokens, and so did one whose
 *  input was split into two parts with the first part unchanged. Only a
 *  later request on the very same input hits (endings → phase plan). */
export function startsInput(context: EngineResolutionContext): string[] {
  const commands = context.actions.newCommands;
  const here = actorPlaces(
    context,
    commands.map((c) => c.actorId)
  );
  // A cited place is shown too: how hard getting into it is can depend on it.
  const shown = new Set(here);
  for (const c of commands) {
    for (const ref of c.objectRefs) if (ref.kind === "scene") shown.add(ref.id);
  }
  const skills = [
    ...new Set(
      commands
        .map((c): string | undefined =>
          catalogSkillName(c.declaredSkillId ?? "")
        )
        .filter((s): s is string => s !== undefined)
    ),
  ];
  const guidance = skills
    .map(startSkillGuidance)
    .filter((g): g is string => g !== null);
  return [
    [
      section(
        "Places (where the actors stand, and the places they cite)",
        placesAt(context, shown)
      ),
      section("Items there", itemsAt(context, here)),
      section("People there", peopleAt(context, here)),
      section(
        "New Commands (each starts now; `proposedDurationSeconds` is the actor's own estimate in seconds, advisory, absent when they gave none; `say: true` marks a command that is nothing but its words, heard the moment they have been said; any other command's `utterance` is said as it is done; `declaredSkillValue` is the actor's value in the declared skill, 1-100 — a d100 roll at or under it is a regular success, at or under half hard, at or under a fifth extreme)",
        commands.map((c) => {
          const value = declaredSkillValue(context, c);
          return {
            actionId: actionIdForCommand(c.commandId),
            ...commandForPrompt(c),
            ...(value !== undefined ? { declaredSkillValue: value } : {}),
          };
        })
      ),
      ...(guidance.length > 0
        ? [`## Declared Skills\n\n${guidance.join("\n\n---\n\n")}`]
        : []),
    ].join("\n\n"),
  ];
}

function endingActions(context: EngineResolutionContext): EngineAction[] {
  const ending = new Set(resolutionWorklist(context).ending);
  return context.actions.activeActions.filter((a) => ending.has(a.id));
}

/** Endings and the change plan: the actions whose time is up, where they
 *  happened, what and who is there, and what already took effect. */
export function settlementInput(context: EngineResolutionContext): string[] {
  const ending = endingActions(context);
  const here = actorPlaces(
    context,
    ending.map((a) => a.command.actorId)
  );
  return [
    [
      section("Places", placesAt(context, here)),
      section("Items there", itemsAt(context, here)),
      section("People there", peopleAt(context, here)),
      section("Objective Events (already effective)", context.events),
      section(
        "Ending Actions (their time is up this minute; a `diceRoll` is what code rolled, and is input)",
        ending.map((a) => ({
          actionId: a.id,
          ...(a.checkOutcome
            ? { diceRoll: diceRollForPrompt(a.checkOutcome) }
            : {}),
          command: commandForPrompt(a.command),
        }))
      ),
    ].join("\n\n"),
  ];
}

/** Perceivers: who is where and doing what, how far each is from where it
 *  happened, and the places on both sides — doors, windows and walls are in
 *  the descriptions. The rows themselves travel as the request's json. */
/** What a perceivers question grades: the row's source as seen and heard
 *  from elsewhere, never what the row reports the source perceived. An
 *  observation's row is mostly its finding — the sounds of the next room —
 *  and graded as "the row", a cook got `clear` sight of a man hiding under a
 *  table two rooms' worth away, because what the row described was her own
 *  stove. */
export const ROW_SOURCE_MEANING =
  "A row's source is who acted — each question names them, the place they acted in and the spot they acted from — or, for an unattended process, the thing changing by itself where it is. What a row says its source perceived somewhere else (sounds they heard, a room they looked into) is the source's own finding: it is not on show to anyone watching or listening to them.";

export function perceiversInput(
  context: EngineResolutionContext,
  opts: {
    /** What the rows' actions are, for the heading: ending (a settlement),
     *  starting, or being said. */
    actionsHeading?: string;
  } = {}
): string[] {
  const ending = endingActions(context);
  const here = actorPlaces(
    context,
    ending.map((a) => a.command.actorId)
  );
  // A row tracing an unattended process happened where the thing is.
  for (const p of context.processes ?? []) {
    if (p.placeId) here.add(p.placeId);
  }
  return [
    [
      `## Grading (each question asks what one person gets, by one sense, of a row's source doing what the row says; the rows are in the json, numbered)\n${ROW_SOURCE_MEANING}\n${renderGradeScale()}`,
      section("Where It Happened", placesAt(context, here)),
      section(
        `Surroundings (${SURROUNDINGS_MEANING})`,
        context.state.surroundings ?? { origins: [], places: [] }
      ),
      section(
        "People (every character; `doing` is what they are busy with)",
        context.state.characters.map((c) => person(c, context))
      ),
      section(
        opts.actionsHeading ??
          "Ending Actions (what the rows are the trace of)",
        ending.map((a) => ({
          actionId: a.id,
          command: commandForPrompt(a.command),
        }))
      ),
      ...(context.processes?.length
        ? [
            section(
              "Unattended Processes (a row citing one of these ids is a thing changing by itself, where it is; nobody did it)",
              context.processes.map((p) => ({
                processId: p.processId,
                itemId: p.itemId,
                itemName: p.itemName,
                placeId: p.placeId,
              }))
            ),
          ]
        : []),
    ].join("\n\n"),
  ];
}

// ==================== Unattended processes ====================

/** One item the process question asks about, as the orchestrator read it
 *  after the flush. */
export interface ProcessCandidateInput {
  itemId: string;
  name: string;
  description?: string;
  placement?: string;
  container?: string;
  quantity?: number;
  /** `scene:<placeId>` or the carrier's npc id. */
  holder: string;
  placeId?: string;
  /** What changed it this minute — each a short line; empty = untouched. */
  changedBy: string[];
  /** Present when it already has a process. */
  process?: { untouchedSince: string; checks: number };
}

/**
 * The process question's input (design §5.3), stable first: the places'
 * settings, then every item there, then what changed this minute and the
 * clock. Items are in the same rows the question names them by.
 */
export function processInputs(params: {
  places: Array<{ id: string; name: string; setting?: string }>;
  candidates: readonly ProcessCandidateInput[];
  now: string;
}): string[] {
  const { places, candidates, now } = params;
  return [
    [
      section("Places", places),
      section(
        "Items (every thing at these places, numbered as the questions name them)",
        candidates.map((c, i) => ({
          item: i,
          id: c.itemId,
          name: c.name,
          ...(c.description ? { description: c.description } : {}),
          ...(c.placement ? { placement: c.placement } : {}),
          ...(c.container ? { container: c.container } : {}),
          ...(c.quantity !== undefined ? { quantity: c.quantity } : {}),
          ...(c.placeId ? { placeId: c.placeId } : {}),
          ...(c.holder.startsWith("scene:") ? {} : { carriedBy: c.holder }),
        }))
      ),
    ].join("\n\n"),
    [
      section(
        "Changes This Minute (what changed each item; an item not listed was not changed)",
        candidates
          .map((c, i) => ({ item: i, changedBy: c.changedBy }))
          .filter((c) => c.changedBy.length > 0)
      ),
      section("Now", {
        time: now,
        alreadyLeftChanging: candidates
          .map((c, i) =>
            c.process
              ? {
                  item: i,
                  untouchedSince: c.process.untouchedSince,
                  timesCheckedSince: c.process.checks,
                }
              : null
          )
          .filter((x) => x !== null),
      }),
    ].join("\n\n"),
  ];
}

/** The premise check (premiseCheck.ts): each action in question — who is
 *  doing it, where, and what they said they would do. What has happened
 *  since is in the question itself. */
export function premiseInputs(
  dgsm: DynamicGameStateManager,
  candidates: ReadonlyArray<{ action: EngineAction; touching: unknown[] }>
): string[] {
  const rows = candidates.map(({ action }) => {
    const { command } = action;
    const position = dgsm.getCharacterPosition(command.actorId);
    const placeId = position ? dgsm.resolveLocationId(position) : undefined;
    return {
      actionId: action.id,
      actor: dgsm.getNpcProfile?.(command.actorId)?.name ?? command.actorId,
      place: placeId ? (dgsm.getScene(placeId)?.name ?? placeId) : undefined,
      startedAt: action.startedAt,
      ...commandForPrompt(command),
    };
  });
  return [section("Actions in question", rows)];
}
