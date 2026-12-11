// src/engine/resolution/decisionsFastPaths.ts
//
// The Engine's judgements that are a pick from a closed set, answered by the
// OpenAI Decisions API instead of a full model session (design:
// docs/superpowers/specs/2026-11-13-decisions-api-fast-paths-design.md §6.2,
// §6.3). Every function returns what it is SURE of and nothing else — a
// question answered below its threshold sends that action back to the LLM
// path, which is the existing path, unchanged.
//
// Nothing here writes world state. The rows it builds go through the same
// validators (`validatePhase`, `validateRawResolution`, `finalizeResolution`)
// as a model's would.

import {
  type DecisionAnswer,
  type DecisionQuestion,
  MAX_QUESTIONS_PER_REQUEST,
  decide,
  thresholdEnv,
  topChoice,
} from "../../models/decisions.js";
import type { DynamicGameStateManager } from "../../state/DynamicGameState.js";
import { actionIdForCommand } from "../actions/actionStore.js";
import { placesAdjacent } from "../actions/movementRuntime.js";
import {
  type ActionCommand,
  type EngineAction,
  HEARING_GRADES,
  type OccurrencePerceiver,
  SIGHT_GRADES,
  perceivesAnything,
  perceivesSource,
} from "../actions/types.js";
import type { ProcessJudgement } from "../processes/unattendedProcesses.js";
import {
  CHECK_NEED_RULE,
  STATED_ROUTE_RULE,
  TALK_DURATION_RULE,
  UNATTENDED_PROCESS_MEANING,
  renderEndingModes,
} from "../rules/ruleTerms.js";
import { SKILL_CATALOG, catalogSkillName } from "../rules/skillCatalog.js";
import {
  type ProcessCandidateInput,
  perceiversInput,
  processInputs,
  settlementInput,
  startsInput,
} from "./decisionsInputs.js";
import type { EngineResolutionContext } from "./types.js";
import type { RawActionStart, RawOccurrence } from "./worldDeltaSchema.js";
import { resolutionWorklist } from "./worldDeltaValidator.js";
import type {
  AcceptedResolutionDraft,
  EndingDecision,
} from "./worldResolutionStageSchemas.js";

// ==================== Shared ====================

/** 47 bins, in seconds: 5/10/20/30 seconds, then minutes up to an hour,
 *  hourly to a day, six-hourly to three days, daily to a week. The sub-minute
 *  bins are what lets a glance or a nod take the seconds it takes. */
export const DURATION_BINS_SECONDS: readonly number[] = [
  5,
  10,
  20,
  30,
  ...[
    1,
    2,
    3,
    5,
    10,
    15,
    30,
    60,
    ...Array.from({ length: 23 }, (_, i) => (i + 2) * 60),
    ...Array.from({ length: 8 }, (_, i) => 1440 + (i + 1) * 360),
    5760,
    7200,
    8640,
    10080,
  ].map((m) => m * 60),
];

const CHECK_LEVELS = ["none", "regular", "hard", "extreme"] as const;
/** Each sense's grades from least to most — the order the lean reads. */
const SIGHT_ORDER = [...SIGHT_GRADES].reverse();
const HEARING_ORDER = [...HEARING_GRADES].reverse();

/** A bin in words: "5 s", "1 min", "2 h", "3 day(s)". */
export function durationLabel(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const minutes = seconds / 60;
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${minutes / 60} h`;
  if (minutes % 1440 === 0) return `${minutes / 1440} day(s)`;
  return `${minutes / 60} h`;
}

function minConfidence(): number {
  return thresholdEnv("DECISIONS_MIN_CONFIDENCE", 0.8);
}

/** P(true) for a predicate, or undefined. */
function prob(
  answers: Map<string, DecisionAnswer>,
  name: string
): number | undefined {
  return answers.get(name)?.probability;
}

/**
 * The most probable answer, however spread the probabilities are. Used for
 * the start fields where a near miss costs little — a duration one bin off,
 * the obvious route, nobody resisting. Measured on a grayhaven run: the top
 * choice matched the model's own answer or fell one bin short, never wide of
 * it, while a 0.8 bar sent most starts back to the model (2026-11-14).
 */
function topPick(
  answers: Map<string, DecisionAnswer>,
  name: string
): string | null {
  return topChoice(answers.get(name))?.value ?? null;
}

type CheckLevel = (typeof CHECK_LEVELS)[number];

/**
 * The check level: the most probable one, leaning toward the dice when the
 * top two are within `nearGap`. Between "none" and a bar → that bar: doubt
 * about whether success is in doubt is itself doubt, and a roll carries it
 * (a wrong roll still mostly succeeds at a high skill; a wrong "none" removes
 * failure altogether). Between two bars → the lower one. Never goes back to
 * the model: measured on grayhaven (2026-11-17/18), the model's answer to an
 * unsure level was the top choice whenever the top two were apart, and the
 * check when they were close. Null only when there is no answer.
 */
export function leanedCheckLevel(
  answer: DecisionAnswer | undefined,
  nearGap: number
): CheckLevel | null {
  const probs = answer?.probabilities ?? {};
  const ranked = CHECK_LEVELS.map((level, idx) => ({
    level,
    idx,
    p: probs[level] ?? 0,
  })).sort((x, y) => y.p - x.p);
  const [best, second] = ranked;
  if (!best || best.p <= 0) return null;
  if (!second || best.p - second.p >= nearGap) return best.level;
  if (best.idx === 0) return second.level;
  if (second.idx === 0) return best.level;
  return best.idx < second.idx ? best.level : second.level;
}

// ==================== Starts (§6.2) ====================

export interface DecidedStarts {
  /** Rows for the commands every field was confidently answered for. */
  rows: RawActionStart[];
  /** Their action ids. Every other new command goes to the LLM. */
  decided: Set<string>;
  /** Commands that cite no place yet take the actor out of where they
   *  stand. They get no row: no route can come from words that name no
   *  place, so the start fails back to the actor (the orchestrator says
   *  why), and neither code nor the model judges them further. */
  uncitedDepartures: Set<string>;
}

interface StartPlan {
  actionId: string;
  command: ActionCommand;
  checkSkill?: string;
  travel: "yes" | "no" | "ask";
  /** Where the actor stands, by name, for the departure question. */
  placeName?: string;
  routes: string[][];
  vehicleId?: string;
  opposedChoices: Array<{ value: string; description: string }>;
}

/** The ways the actor's own cited places can be walked from where they
 *  stand — no pathfinding: only what their words carry. */
export function routeCandidates(
  dgsm: DynamicGameStateManager,
  startId: string | undefined,
  cited: readonly string[]
): string[][] {
  if (!startId || cited.length === 0) return [];
  const out: string[][] = [];
  const key = (r: string[]) => r.join(">");
  const seen = new Set<string>();
  const push = (r: string[]) => {
    if (r.length === 0 || seen.has(key(r))) return;
    seen.add(key(r));
    out.push(r);
  };
  const walkable = (chain: string[]): string[] => {
    const route: string[] = [];
    let from = startId;
    for (const place of chain) {
      if (place === from) continue;
      if (!placesAdjacent(dgsm, from, place)) break;
      route.push(place);
      from = place;
    }
    return route;
  };
  // 1. The cited places in order, cut where the way runs out.
  push(walkable([...cited]));
  // 2. The same, with the implied first step onto the street: one place
  //    joining where they stand to their first cited place.
  const first = cited[0];
  if (!placesAdjacent(dgsm, startId, first)) {
    const here = dgsm.getScene(startId);
    for (const c of here?.connections ?? []) {
      if (c.concealed) continue;
      if (placesAdjacent(dgsm, c.targetId, first)) {
        const rest = walkable([...cited]);
        const route = [c.targetId];
        let from = c.targetId;
        for (const place of cited) {
          if (!placesAdjacent(dgsm, from, place)) break;
          route.push(place);
          from = place;
        }
        push(route.length > rest.length ? route : rest);
      }
    }
  }
  // 3. Any single cited place one step away.
  for (const place of cited) {
    if (place !== startId && placesAdjacent(dgsm, startId, place)) {
      push([place]);
    }
  }
  return out;
}

function startPlan(
  context: EngineResolutionContext,
  dgsm: DynamicGameStateManager,
  command: ActionCommand
): StartPlan {
  const actionId = actionIdForCommand(command.commandId);
  // A cited place may be where the actor is going or only what they are
  // looking at; refs no longer say which, so a place ref leaves travel to
  // the question and only its absence settles "no".
  const placeRefs = command.objectRefs.filter((r) => r.kind === "scene");
  const actor = context.state.characters.find((c) => c.id === command.actorId);
  const startId = actor?.locationId;
  const routes = routeCandidates(
    dgsm,
    startId,
    placeRefs.map((r) => r.id)
  );
  const vehicle = startId ? dgsm.getVehicleByInterior?.(startId) : null;
  const opposedChoices: StartPlan["opposedChoices"] = [
    { value: "none", description: "Nobody actively resists." },
  ];
  const checkSkill = catalogSkillName(command.declaredSkillId ?? "");
  // A say command is nothing but its words: it goes nowhere, takes the time
  // its words take, and nobody resists words with a skill. Only a learned
  // tongue's bar is left to ask.
  if (command.say) {
    return {
      actionId,
      command,
      checkSkill,
      travel: "no",
      routes: [],
      opposedChoices,
    };
  }
  if (checkSkill) {
    for (const other of context.state.characters) {
      if (
        other.id === command.actorId ||
        !other.alive ||
        other.locationId !== startId
      ) {
        continue;
      }
      for (const skill of SKILL_CATALOG) {
        if (skill.name === "Languages") continue;
        opposedChoices.push({
          value: `${other.id}|${skill.name}`,
          description: `${other.id} actively resists with ${skill.name}`,
        });
      }
    }
  }
  return {
    actionId,
    command,
    checkSkill,
    travel: placeRefs.length === 0 ? "no" : "ask",
    ...(startId ? { placeName: dgsm.getScene(startId)?.name ?? startId } : {}),
    routes,
    ...(vehicle ? { vehicleId: vehicle.id } : {}),
    opposedChoices,
  };
}

/**
 * Judge each new command's start by Decisions. A command whose every field
 * is answered with confidence gets a row; the rest are left for the LLM. A
 * travel command whose cited way does not walk, or whose first step is
 * blocked, is always left for the LLM (it can grant passage).
 */
export async function decideStarts(
  context: EngineResolutionContext,
  dgsm: DynamicGameStateManager
): Promise<DecidedStarts> {
  const plans = context.actions.newCommands.map((c) =>
    startPlan(context, dgsm, c)
  );
  const questions: DecisionQuestion[] = [];
  for (const p of plans) {
    const id = p.actionId;
    if (p.travel === "ask") {
      questions.push({
        type: "predicate",
        name: `travel:${id}`,
        instructions: `Command ${id}: does the actor set off to go to another place (rather than act where they are)?`,
      });
    }
    if (p.travel === "no" && p.placeName) {
      // The only way a walk becomes a position is a cited place. Words that
      // set off for the next room without citing it would be settled as
      // done — narrated as arriving — while the actor stays where they
      // were. Asked here, in the start request already being made, so it
      // costs no call of its own.
      questions.push({
        type: "predicate",
        name: `leaves:${id}`,
        instructions: `Command ${id} cites no place. Does it take the actor out of ${p.placeName} into another place — through a door, up or down a stair, out to the street — rather than act inside ${p.placeName}? Going up to a door or a window and staying in ${p.placeName} is not leaving it.`,
      });
    }
    // A say command is clocked by its words in code; anything else that
    // stays where it is needs its duration judged.
    if (p.travel !== "yes" && !p.command.say) {
      questions.push({
        type: "choice",
        name: `duration:${id}`,
        instructions: `Command ${id} (not travel): how long does it take? ${TALK_DURATION_RULE}${
          p.command.proposedDurationSeconds !== undefined
            ? ` The actor's own estimate is ${p.command.proposedDurationSeconds} s (advisory).`
            : ""
        }`,
        choices: DURATION_BINS_SECONDS.map((s) => ({
          value: String(s),
          description: durationLabel(s),
        })),
      });
    }
    if (p.travel !== "no" && p.routes.length > 0) {
      questions.push({
        type: "choice",
        name: `route:${id}`,
        instructions: `Command ${id}: which of these is the route? ${STATED_ROUTE_RULE} "none" if none of them is.`,
        choices: [
          ...p.routes.map((r, i) => ({
            value: `r${i}`,
            description: r.join(" → "),
          })),
          { value: "none", description: "None of these is what they said." },
        ],
      });
      if (p.vehicleId) {
        questions.push({
          type: "choice",
          name: `vehicle:${id}`,
          instructions: `Command ${id}: the actor is inside vehicle ${p.vehicleId}. Do they drive it there, or go on foot?`,
          choices: [
            { value: "on_foot", description: "On foot." },
            { value: p.vehicleId, description: `Drives ${p.vehicleId}.` },
          ],
        });
      }
    }
    if (p.checkSkill) {
      questions.push({
        type: "choice",
        name: `check:${id}`,
        instructions: `Command ${id} declares the skill ${p.checkSkill}: what bar does the attempt need? ${CHECK_NEED_RULE} "none" is no check.`,
        choices: CHECK_LEVELS.map((l) => ({ value: l, description: l })),
      });
      if (p.opposedChoices.length > 1) {
        questions.push({
          type: "choice",
          name: `opposed:${id}`,
          instructions: `Command ${id}: who present actively resists the checked task, and with which skill?`,
          choices: p.opposedChoices,
        });
      }
    }
  }
  const empty: DecidedStarts = {
    rows: [],
    decided: new Set(),
    uncitedDepartures: new Set(),
  };
  if (questions.length > MAX_QUESTIONS_PER_REQUEST) return empty;
  // Nothing to ask (only say commands in a native tongue): every row is
  // settled without a request.
  const result =
    questions.length === 0
      ? { ok: true as const, answers: new Map<string, DecisionAnswer>() }
      : await decide({
          operation: "decisions:starts",
          input: { text: startsInput(context) },
          questions,
          cacheKey: "engine:starts",
        });
  if (!result.ok) return empty;
  const a = result.answers;

  const rows: RawActionStart[] = [];
  const decided = new Set<string>();
  const uncitedDepartures = new Set<string>();
  const leavesMin = thresholdEnv("DECISIONS_LEAVES_MIN", 0.5);
  for (const p of plans) {
    const id = p.actionId;
    const leaves = prob(a, `leaves:${id}`);
    if (leaves !== undefined && leaves >= leavesMin) {
      uncitedDepartures.add(id);
      continue;
    }
    let travel = p.travel === "yes";
    if (p.travel === "ask") {
      const pt = prob(a, `travel:${id}`);
      if (pt === undefined) continue;
      travel = pt >= 0.5;
    }
    const row: RawActionStart = { actionId: id };
    if (travel) {
      const pick = topPick(a, `route:${id}`);
      if (!pick || pick === "none") continue;
      const route = p.routes[Number(pick.slice(1))];
      if (!route) continue;
      const actor = context.state.characters.find(
        (c) => c.id === p.command.actorId
      );
      if (
        actor?.locationId &&
        dgsm.getConnectionBlockReason(actor.locationId, route[0])
      ) {
        continue; // a blocked first step may need a grant: the LLM's call
      }
      let vehicleId: string | undefined;
      if (p.vehicleId) {
        const v = topPick(a, `vehicle:${id}`);
        if (!v) continue;
        if (v !== "on_foot") vehicleId = v;
      }
      row.movement = { route, ...(vehicleId ? { vehicleId } : {}) };
    } else if (!p.command.say) {
      const d = topPick(a, `duration:${id}`);
      if (!d) continue;
      row.resolvedDurationSeconds = Number(d);
    }
    // A say command carries no duration: the start gate takes it, and
    // finalize clocks it by the time its words take to say.
    if (p.checkSkill) {
      const level = leanedCheckLevel(
        a.get(`check:${id}`),
        thresholdEnv("DECISIONS_CHECK_NEAR_GAP", 0.1)
      );
      if (!level) continue;
      if (level !== "none") {
        row.check = { requiredLevel: level as "regular" | "hard" | "extreme" };
        if (p.opposedChoices.length > 1) {
          const opp = topPick(a, `opposed:${id}`);
          if (!opp) continue;
          if (opp !== "none") {
            const [characterId, skillId] = opp.split("|");
            row.opposedBy = [{ characterId, skillId }];
          }
        }
      }
    }
    rows.push(row);
    decided.add(id);
  }
  return { rows, decided, uncitedDepartures };
}

// ==================== Ending modes (§6.3 step 1) ====================

function endingAction(
  context: EngineResolutionContext,
  id: string
): EngineAction | undefined {
  return context.actions.activeActions.find((x) => x.id === id);
}

/**
 * The endings decided without a model, when EVERY ending this minute is
 * confidently words-alone or no-new-result. Null otherwise — a checked
 * action always needs an outcome written, so one is enough to say null.
 */
export async function decideEndingModes(
  context: EngineResolutionContext
): Promise<EndingDecision[] | null> {
  const ending = resolutionWorklist(context).ending;
  if (ending.length === 0) return null;
  const questions: DecisionQuestion[] = [];
  for (const id of ending) {
    const action = endingAction(context, id);
    if (!action || action.check) return null;
    const words = action.command.utterance?.trim();
    questions.push({
      type: "predicate",
      name: `result:${id}`,
      instructions: `Action ${id} ("${action.command.description}") ends now${words ? "; its words are delivered verbatim by code" : ""}. The ending modes: ${renderEndingModes()}. Is it an \`outcome\`?`,
    });
  }
  const result = await decide({
    operation: "decisions:endings",
    input: { text: settlementInput(context) },
    questions,
    cacheKey: "engine:settlement",
  });
  if (!result.ok) return null;
  const maxYes = 1 - minConfidence();
  const out: EndingDecision[] = [];
  for (const id of ending) {
    const p = prob(result.answers, `result:${id}`);
    if (p === undefined || p > maxYes) return null;
    const words = endingAction(context, id)?.command.utterance?.trim();
    out.push({ actionId: id, mode: words ? "pure_speech" : "no_change" });
  }
  return out;
}

// ==================== Change plan (§6.3 step 3) ====================

export type ChangePhase = "characterChanges" | "itemChanges" | "sceneChanges";
const CHANGE_DOMAINS: Record<ChangePhase, string> = {
  characterChanges:
    "a persistent change to a character (injury, fatigue, a lasting condition, appearance, a displacement that is not a walk)",
  itemChanges:
    "a change to an item (created, moved to another holder, destroyed, or what it is like)",
  sceneChanges:
    "a change to a place or a passage (its prose, a condition, a blocked or concealed passage, the environment)",
};

/** The change phases every outcome this minute confidently leaves untouched. */
export async function decideUnchangedPhases(
  context: EngineResolutionContext,
  draft: AcceptedResolutionDraft
): Promise<Set<ChangePhase>> {
  const outcomes = (draft.endings ?? []).filter(
    (d): d is Extract<EndingDecision, { mode: "outcome" }> =>
      d.mode === "outcome"
  );
  const none = new Set<ChangePhase>();
  if (outcomes.length === 0) return none;
  const questions: DecisionQuestion[] = [];
  for (const d of outcomes) {
    for (const [phase, what] of Object.entries(CHANGE_DOMAINS)) {
      questions.push({
        type: "predicate",
        name: `${phase}:${d.actionId}`,
        instructions: `Action ${d.actionId} ended with this outcome: "${d.outcome}". Does it leave ${what}?`,
      });
    }
  }
  const result = await decide({
    operation: "decisions:phase-plan",
    input: { text: settlementInput(context) },
    questions,
    cacheKey: "engine:settlement",
  });
  if (!result.ok) return none;
  const maxYes = 1 - thresholdEnv("PHASE_SKIP_MIN_CONFIDENCE", 0.9);
  for (const phase of Object.keys(CHANGE_DOMAINS) as ChangePhase[]) {
    if (
      outcomes.every((d) => {
        const p = prob(result.answers, `${phase}:${d.actionId}`);
        return p !== undefined && p <= maxYes;
      })
    ) {
      none.add(phase);
    }
  }
  return none;
}

// ==================== Perceivers (§6.3 step 5) ====================

/** A row that is someone's words being said (built by code for a line's
 *  delivery): its hearing question asks about the words too. */
function isWordsRow(row: RawOccurrence): boolean {
  return (row as { words?: unknown }).words === true;
}

/** A row that is someone beginning an action (`decideSourcePerceivers`'
 *  onsets): its actor is still where the command was decided, whatever
 *  place the command names as its end. */
function isOnsetRow(row: RawOccurrence): boolean {
  return (row as { onset?: unknown }).onset === true;
}

/** Where a candidate perceiver is, as the questions say it: the place and
 *  the spot. Set beside the source's own place and spot so the two are
 *  compared in the question itself — given only "from where they are", the
 *  grader had to find the perceiver in the People list, and graded someone
 *  on the next stool as glimpsing a figure (2026-12-05, trace 0302). */
function perceiverAt(
  context: EngineResolutionContext,
  c: EngineResolutionContext["state"]["characters"][number]
): string {
  const place = c.locationId ? ` is in ${placeLabel(context, c.locationId)}` : "";
  const spot = c.spot ? `${place ? "," : ""} at "${c.spot}"` : "";
  return place || spot ? `${c.id}${place}${spot}.` : "";
}

/** A place as the questions name it: its name and its id. */
function placeLabel(context: EngineResolutionContext, id: string): string {
  const name = context.state.places.find((p) => p.id === id)?.name;
  return name ? `${name} [${id}]` : `[${id}]`;
}

/**
 * Who or what a row is the trace of, for the perceivers questions: each
 * actor with the place they act in and the spot they act from (this
 * minute's, before the spot judgement moves anyone), or an unattended
 * process's thing where it is. `subject` is what "seeing … do it" names.
 * Undefined when the row cites nothing known — the question then asks about
 * the row as before.
 */
export function rowSource(
  context: EngineResolutionContext,
  row: RawOccurrence
): { trace: string; subject: string } | undefined {
  const ids = Array.isArray(row.actionIds) ? row.actionIds : [];
  const actors: string[] = [];
  const names: string[] = [];
  for (const id of ids) {
    const actorId = endingAction(context, id)?.command.actorId;
    if (!actorId || actors.includes(actorId)) continue;
    actors.push(actorId);
  }
  const parts = actors.map((actorId) => {
    const c = context.state.characters.find((x) => x.id === actorId);
    const name = c?.name ?? actorId;
    names.push(name);
    const where = c?.locationId
      ? ` acting in ${placeLabel(context, c.locationId)}`
      : "";
    const spot = c?.spot ? `, from "${c.spot}"` : "";
    return `${name} (${actorId})${where}${spot}`;
  });
  if (parts.length > 0) {
    return {
      trace: parts.join(", and "),
      subject: `${names.join(" and ")} do it`,
    };
  }
  for (const id of ids) {
    const process = context.processes?.find((p) => p.processId === id);
    if (!process) continue;
    const where = process.placeId
      ? ` in ${placeLabel(context, process.placeId)}`
      : "";
    return {
      trace: `${process.itemName} (${process.itemId}) changing by itself${where}`,
      subject: "it",
    };
  }
  return undefined;
}

/**
 * Who perceives each row, by sight and by hearing (design §6.7.3). The
 * actors of the row's own actions are not asked about: someone who acted is
 * awake, and knows what they said and did — code lists them clear on both.
 * Every other living character is a candidate, asked two questions, one per
 * sense, against the one grade scale in the input, with where the source
 * and the candidate each are side by side. The most probable grade is
 * taken, or the clearer of the top two when Decisions is unsure
 * (`topGrade`). Null when the request fails or would not fit — the caller
 * then asks the LLM.
 */
export async function decidePerceivers(
  context: EngineResolutionContext,
  rows: readonly RawOccurrence[],
  opts: { actionsHeading?: string } = {}
): Promise<RawOccurrence[] | null> {
  const living = context.state.characters.filter((c) => c.alive);
  const actorsOf = (row: RawOccurrence): Set<string> =>
    new Set(
      (Array.isArray(row.actionIds) ? row.actionIds : [])
        .map((id) => endingAction(context, id)?.command.actorId)
        .filter((id): id is string => id !== undefined)
    );
  const others = (row: RawOccurrence) => {
    const actors = actorsOf(row);
    return living.filter((c) => !actors.has(c.id));
  };
  const questions: DecisionQuestion[] = [];
  // One line per question: which row, whose doing, whom, which sense. The
  // scale is defined once in the input (`perceiversInput`), and nothing here
  // tells Decisions how sight or sound travels — that judgement is what it
  // is asked for. What it is asked ABOUT is the row's source, named here
  // with where it was: asked about "the row", it graded what the row's text
  // described, which for an observation is somewhere else entirely.
  rows.forEach((row, i) => {
    const source = rowSource(context, row);
    for (const c of others(row)) {
      const ask = (sense: "seeing" | "hearing") => {
        if (!source) return `Row ${i}: what does ${c.id} get by ${sense} it?`;
        const words = sense === "hearing" && isWordsRow(row);
        const begun = isOnsetRow(row)
          ? ", just beginning it — still there, wherever it is meant to end"
          : "";
        const at = perceiverAt(context, c);
        const from = at ? `${at} From there` : `From where ${c.id} is`;
        return `Row ${i} is the trace of ${source.trace}${begun}. ${from}, what do they get by ${sense} ${source.subject}${words ? " — their words included" : ""}?`;
      };
      questions.push(
        {
          type: "choice",
          name: `sight:${i}:${c.id}`,
          instructions: ask("seeing"),
          choices: SIGHT_ORDER.map((v) => ({ value: v, description: v })),
        },
        {
          type: "choice",
          name: `hearing:${i}:${c.id}`,
          instructions: ask("hearing"),
          choices: HEARING_ORDER.map((v) => ({ value: v, description: v })),
        }
      );
    }
  });
  if (questions.length > MAX_QUESTIONS_PER_REQUEST) return null;
  const result =
    questions.length === 0
      ? { ok: true as const, answers: new Map<string, DecisionAnswer>() }
      : await decide({
          operation: "decisions:perceivers",
          input: {
            text: perceiversInput(context, opts),
            json: rows.map((r, i) => ({
              row: i,
              actionIds: r.actionIds,
              ...(isWordsRow(r) ? { words: true } : {}),
              ...(r.content ? { content: r.content } : {}),
            })),
          },
          questions,
          cacheKey: "engine:settlement",
        });
  if (!result.ok) return null;
  return rows.map((row, i) => {
    const perceivers: RawOccurrence["perceivers"] = [...actorsOf(row)].map(
      (characterId) => ({ characterId, sight: "clear", hearing: "clear" })
    );
    for (const c of others(row)) {
      const grades = {
        sight: topGrade(result.answers.get(`sight:${i}:${c.id}`), SIGHT_ORDER),
        hearing: topGrade(
          result.answers.get(`hearing:${i}:${c.id}`),
          HEARING_ORDER
        ),
      };
      if (perceivesAnything(grades)) {
        perceivers.push({ characterId: c.id, ...grades });
      }
    }
    return { ...row, perceivers };
  });
}

/**
 * Who perceives each source by sight and by hearing, from Decisions: an
 * action as it starts (its onset), or its words as they are said. `context`
 * is settlement-shaped — its triggers name the source actions, so the
 * Surroundings are measured from where their actors stand — and is only
 * read for the question's input. The source's own actor is not among the
 * perceivers. Null when the request fails or would not fit; the caller then
 * keeps everyone at the actor's place, clear.
 */
export async function decideSourcePerceivers(
  context: EngineResolutionContext,
  sources: ReadonlyArray<{ rowId: string; actionId: string; words: boolean }>,
  actionsHeading: string
): Promise<Map<string, OccurrencePerceiver[]> | null> {
  if (sources.length === 0) return new Map();
  const rows: RawOccurrence[] = sources.map(
    (s) =>
      ({
        actionIds: [s.actionId],
        perceivers: [],
        content: "",
        ...(s.words ? { words: true } : { onset: true }),
      }) as RawOccurrence
  );
  const decided = await decidePerceivers(context, rows, { actionsHeading });
  if (!decided) return null;
  const out = new Map<string, OccurrencePerceiver[]>();
  decided.forEach((row, i) => {
    const source = sources[i];
    const actorId = endingAction(context, source.actionId)?.command.actorId;
    out.set(
      source.rowId,
      (row.perceivers ?? [])
        .filter((p) => p.characterId !== actorId)
        .map((p) => ({
          characterId: p.characterId,
          sight: p.sight,
          hearing: p.hearing,
        }))
    );
  });
  return out;
}

/**
 * The model wrote the rows (DECISIONS_PERCEIVERS=on): give every row still
 * without perceivers its audience from Decisions, then drop any sanity check
 * on someone who does not perceive that row's source — exposure is
 * perception. Null when Decisions could not answer.
 */
export async function withDecidedPerceivers(
  context: EngineResolutionContext,
  rows: readonly RawOccurrence[]
): Promise<RawOccurrence[] | null> {
  const missing = rows
    .map((row, index) => ({ row, index }))
    .filter(
      ({ row }) => !Array.isArray(row.perceivers) || row.perceivers.length === 0
    );
  const filled = [...rows];
  if (missing.length > 0) {
    const decided = await decidePerceivers(
      context,
      missing.map(({ row }) => ({ ...row, perceivers: [] }))
    );
    if (!decided) return null;
    missing.forEach(({ index }, k) => {
      filled[index] = decided[k];
    });
  }
  return filled.map(keepSourcedSanityChecks);
}

function keepSourcedSanityChecks(row: RawOccurrence): RawOccurrence {
  const checks = (row as { sanityChecks?: Array<{ characterId?: string }> })
    .sanityChecks;
  if (!Array.isArray(checks) || checks.length === 0) return row;
  const sourced = new Set(
    (row.perceivers ?? []).filter(perceivesSource).map((p) => p.characterId)
  );
  return {
    ...row,
    sanityChecks: checks.filter(
      (c) => typeof c.characterId === "string" && sourced.has(c.characterId)
    ),
  } as RawOccurrence;
}

/** Below this, the most probable grade is a guess: the grade goes to the
 *  clearer of the top two. */
export const PERCEPTION_UNSURE_BELOW = 0.5;

/** The most probable grade (design §6.5), except when Decisions is unsure —
 *  the top grade under `PERCEPTION_UNSURE_BELOW` — then the clearer of the
 *  top two. "none" when there is no answer. `order` runs from "none" to the
 *  clearest grade.
 *
 *  History. There used to be two leans toward perceiving on every answer —
 *  "none" needed 0.7, and two close adjacent grades took the clearer — and
 *  both pushed people out of earshot into a faint trace (someone 120 m away
 *  "heard" a question asked at a door, 2026-11-18); removed. Plain argmax
 *  then turned a near-flat answer (0.18 / 0.35 / 0.32 / 0.15) about someone
 *  on the next stool into a glimpse of a figure, and the viewer took her for
 *  a stranger listening at the kitchen door (2026-12-05). The lean is back
 *  for unsure answers only: someone far away is answered with confidence,
 *  and keeps the grade they were given. */
export function topGrade<G extends string>(
  answer: DecisionAnswer | undefined,
  order: readonly G[]
): G {
  const probs = answer?.probabilities ?? {};
  const ranked = order
    .map((g, idx) => ({ g, idx, p: probs[g] ?? 0 }))
    .sort((x, y) => y.p - x.p || y.idx - x.idx);
  const [best, second] = ranked;
  if (!best || best.p <= 0) return order[0];
  if (best.p >= PERCEPTION_UNSURE_BELOW || !second || second.p <= 0) {
    return best.g;
  }
  return best.idx > second.idx ? best.g : second.g;
}

// ==================== Unattended processes (design 2026-11-20 §5) ====================

/**
 * The duration bin to take: the most probable one, unless a SHORTER bin is
 * within `nearGap` of it — then the shortest such. Coming back a little early
 * costs one settlement that finds little changed; coming back late finds the
 * pot burned through. Same lean as `leanedCheckLevel`, toward the cheaper
 * mistake. Null when there is no answer.
 */
export function leanedShorterSeconds(
  answer: DecisionAnswer | undefined,
  nearGap: number
): number | null {
  const probs = answer?.probabilities ?? {};
  const ranked = Object.entries(probs)
    .map(([value, p]) => ({ seconds: Number(value), p }))
    .filter((r) => Number.isFinite(r.seconds) && r.seconds > 0);
  if (ranked.length === 0) {
    const top = topChoice(answer);
    const seconds = top ? Number(top.value) : Number.NaN;
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  }
  const best = ranked.reduce((a, b) => (b.p > a.p ? b : a));
  const near = ranked.filter(
    (r) => r.seconds <= best.seconds && best.p - r.p <= nearGap
  );
  return Math.min(...near.map((r) => r.seconds));
}

/**
 * For every candidate item: is it left changing by itself, and how long until
 * that change is worth noticing? An item whose answer is missing is absent
 * from the map; null when the request failed altogether. Records when
 * P(changing) reaches `DECISIONS_PROCESS_RECORD_MIN` (0.35): a missed record
 * only leaves the world as frozen as it was, a spurious one costs one
 * settlement that ends it.
 */
export async function decideProcesses(params: {
  places: Array<{ id: string; name: string; setting?: string }>;
  candidates: readonly ProcessCandidateInput[];
  now: string;
}): Promise<Map<string, ProcessJudgement> | null> {
  const { candidates } = params;
  if (candidates.length === 0) return new Map();
  const questions: DecisionQuestion[] = [];
  candidates.forEach((c, i) => {
    questions.push(
      {
        type: "predicate",
        name: `changing:${i}`,
        instructions: `Item ${i} (${c.itemId}): left as it is now, with nobody touching it, will it go on changing by itself? ${UNATTENDED_PROCESS_MEANING}`,
      },
      {
        type: "choice",
        name: `next:${i}`,
        instructions: `Item ${i} (${c.itemId}): if it goes on changing by itself, how long from now until it has changed enough to be worth noticing?`,
        choices: DURATION_BINS_SECONDS.map((s) => ({
          value: String(s),
          description: durationLabel(s),
        })),
      }
    );
  });
  if (questions.length > MAX_QUESTIONS_PER_REQUEST) return null;
  const result = await decide({
    operation: "decisions:processes",
    input: { text: processInputs(params) },
    questions,
    cacheKey: "engine:processes",
    // Each item is its own question pair; one refused duration (a thing
    // judged not changing) must not void every other item's answer.
    allowPartial: true,
  });
  if (!result.ok) return null;
  const recordMin = thresholdEnv("DECISIONS_PROCESS_RECORD_MIN", 0.35);
  const nearGap = thresholdEnv("DECISIONS_CHECK_NEAR_GAP", 0.1);
  const out = new Map<string, ProcessJudgement>();
  candidates.forEach((c, i) => {
    const p = prob(result.answers, `changing:${i}`);
    if (p === undefined) return;
    if (p < recordMin) {
      out.set(c.itemId, { changing: false, seconds: 0 });
      return;
    }
    const seconds = leanedShorterSeconds(
      result.answers.get(`next:${i}`),
      nearGap
    );
    if (seconds === null) return;
    out.set(c.itemId, { changing: true, seconds });
  });
  return out;
}
