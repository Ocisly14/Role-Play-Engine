// src/engine/spot/spotJudgement.ts
//
// Where someone is WITHIN a place — their `spot` — after the actions that
// ended this minute. It used to be one operation among many in the
// settlement's characterChanges phase, and in practice it was never written:
// the Decisions fast paths that decide whether that phase runs at all treat a
// walk across a room as no result (`no_change`) and as no character change
// ("a displacement that is not a walk"), so the phase was skipped and the
// spot stayed where the module seeded it — one character rose from the same
// corner booth three times in ten minutes because every render still put him
// there.
//
// So the spot has its own step, after the settlement and before the flush,
// and it is its only writer:
//   1. who might have moved — anyone who changed place, or has no spot yet,
//      without asking; everyone else by one Decisions predicate each, leaning
//      to "yes" (a needless judgement costs one small call, a missed one
//      leaves every later sight line starting from the wrong place);
//   2. one small model call for all of them: where each now is, as a phrase,
//      read from the place's setting, the action, its words and what came of
//      it — a character who did not move gets their spot back unchanged;
//   3. code writes `character.spot` for every spot that differs.
// Moving between places stays with the route and the movement runtime; this
// step never changes a position, only where inside it someone stands.

import { readFileSync } from "node:fs";
import {
  type DecisionQuestion,
  type DecisionRequest,
  type DecisionResult,
  decide,
  thresholdEnv,
} from "../../models/decisions.js";
import { ModelClass, generateToolCalls } from "../../models/index.js";
import type { ModelMessage, ToolSpec } from "../../models/providers/types.js";
import { MAX_SPOT_LENGTH, normalizeSpot } from "../../state/characterSpot.js";
import type { StateChange } from "../core/types.js";

// ==================== Request ====================

export interface SpotPlace {
  id: string;
  name: string;
  setting: string;
}

/** An action that ended this minute: the candidate's own, or one that moved
 *  them (`by` names whose it was — the shove, not the one shoved). */
export interface SpotAction {
  /** Whose action it was, when it was not the candidate's. */
  by?: string;
  description: string;
  /** The words said with it, if any. */
  words?: string;
  ended: "completed" | "interrupted" | "failed";
  /** What the settlement says came of it: the facts of the occurrences it
   *  sourced. Empty when it ended with no new result. */
  happened: string[];
}

export interface SpotCandidate {
  characterId: string;
  name: string;
  /** The place they are in once this minute's flush lands. */
  placeId: string;
  /** They came into that place this minute: whatever spot they had belonged
   *  to the place they left. */
  newPlace: boolean;
  /** With `newPlace`: the id of the place they left. The setting cites the
   *  way between the two places by this id, which is where a newcomer stands
   *  when nothing says more. */
  cameFrom?: string;
  /** Where they were in the place before this minute; "" when nowhere. */
  spotBefore: string;
  actions: SpotAction[];
}

/** Someone else in one of those places, for reference: "beside her". */
export interface SpotBystander {
  characterId: string;
  name: string;
  placeId: string;
  spot: string;
}

export interface SpotRequest {
  places: SpotPlace[];
  candidates: SpotCandidate[];
  bystanders: SpotBystander[];
  /** Language the spots are written in. Absent means English. */
  narrationLanguage?: string;
}

// ==================== 1. Who might have moved ====================

export type DecideFn = (req: DecisionRequest) => Promise<DecisionResult>;
export type SelectMovedFn = (request: SpotRequest) => Promise<SpotCandidate[]>;

/** Asked without a question: their old spot is gone or never was. */
function needsSpot(c: SpotCandidate): boolean {
  return c.newPlace || c.spotBefore === "";
}

function placeName(request: SpotRequest, placeId: string): string {
  return request.places.find((p) => p.id === placeId)?.name ?? placeId;
}

function actionLine(a: SpotAction): string {
  const whose = a.by ? `${a.by}'s action ` : "";
  const words = a.words ? ` The words: "${a.words}".` : "";
  const came =
    a.happened.length > 0
      ? ` What came of it: ${a.happened.map((h) => `"${h}"`).join(" ")}`
      : " It ended with no new result.";
  return `${whose}"${a.description}" (${a.ended}).${words}${came}`;
}

/** Places first (stable across the minutes of a scene), then who acted. */
function movedInput(request: SpotRequest, asked: SpotCandidate[]): string[] {
  return [
    `## Places\n${JSON.stringify(request.places, null, 1)}`,
    `## Who acted\n${JSON.stringify(
      asked.map((c) => ({
        characterId: c.characterId,
        placeId: c.placeId,
        spotBefore: c.spotBefore,
        actions: c.actions,
      })),
      null,
      1
    )}`,
  ];
}

/**
 * The candidates whose spot must be judged. A Decisions failure, or a
 * question left unanswered, counts as "maybe": the judgement is cheap and a
 * missed move is not.
 */
export async function selectMoved(
  request: SpotRequest,
  decideFn: DecideFn = decide
): Promise<SpotCandidate[]> {
  const asked = request.candidates.filter((c) => !needsSpot(c));
  if (asked.length === 0) return request.candidates;
  const questions: DecisionQuestion[] = asked.map((c, i) => {
    const place = placeName(request, c.placeId);
    return {
      type: "predicate",
      name: `moved:${i}`,
      instructions: `${c.name} (${c.characterId}) was at "${c.spotBefore}" in ${place} before this: ${c.actions
        .map(actionLine)
        .join(
          " Then: "
        )} Now that it has ended, are they somewhere else in ${place} than "${c.spotBefore}" — another part of it, or the same part in another posture or cover (now crouching, lying down, under or behind something)?`,
    };
  });
  const result = await decideFn({
    operation: "decisions:spot-moved",
    input: { text: movedInput(request, asked) },
    questions,
    cacheKey: "engine:spot",
    allowPartial: true,
  });
  const min = thresholdEnv("DECISIONS_SPOT_MOVED_MIN", 0.2);
  return request.candidates.filter((c) => {
    if (needsSpot(c) || !result.ok) return true;
    const p = result.answers.get(`moved:${asked.indexOf(c)}`)?.probability;
    return p === undefined || p >= min;
  });
}

// ==================== 2. Where each now is ====================

export type SpotJudgeResult =
  | { ok: true; spots: Map<string, string> }
  | { ok: false; failure: string };

export type SpotJudgeFn = (request: SpotRequest) => Promise<SpotJudgeResult>;

/** One submission and one repair, like the weather engine: the payload is a
 *  handful of phrases, so a repair re-sends all of them. */
const MAX_TURNS = 2;

function loadRules(): string {
  const candidates = [
    new URL("../rules/spot-judgement.md", import.meta.url),
    `${process.cwd()}/src/engine/rules/spot-judgement.md`,
  ];
  for (const candidate of candidates) {
    try {
      return readFileSync(candidate, "utf8");
    } catch {
      // try next
    }
  }
  console.warn("[SpotJudgement] spot-judgement.md not found; using a summary");
  return "Say where each listed character now is within their place, as one short phrase placed against the place's own fixtures and layout, posture included when it matters. Someone the action did not move keeps their spot word for word.";
}

const RULES = loadRules();

function systemPrompt(narrationLanguage?: string): string {
  const named = narrationLanguage?.startsWith("zh") ? "Chinese" : "English";
  return `You keep track of where people are inside the places of a tick-based world simulation. Some actions ended this minute; you say where each person who acted now is within their place, and nothing else: whether they changed place, what they did and what came of it are already decided.

Write every spot in ${named}. The places and actions you read may be in any language; that is data, not the language of your answer.

${RULES}`;
}

export const submitSpotsTool: ToolSpec = {
  name: "submit_spots",
  strict: false,
  description:
    "Terminal: one entry per person listed under Who acted — where each now is within their place.",
  inputSchema: {
    type: "object",
    properties: {
      spots: {
        type: "array",
        description: `Exactly one entry per person under Who acted. \`spot\` is one short phrase (at most ${MAX_SPOT_LENGTH} characters) placing them against the place's own fixtures and layout; their spotBefore, word for word, when the action did not move them. No ids or square brackets.`,
        items: {
          type: "object",
          properties: {
            characterId: { type: "string" },
            spot: { type: "string" },
          },
          required: ["characterId", "spot"],
          additionalProperties: false,
        },
      },
    },
    required: ["spots"],
    additionalProperties: false,
  },
};

export function renderSpotRequest(request: SpotRequest): string {
  const section = (title: string, data: unknown): string =>
    `## ${title}\n${JSON.stringify(data, null, 1)}`;
  return [
    "# Spot Judgement Request",
    section("Places", request.places),
    section(
      "Who acted (each needs a spot; `newPlace` = came in this minute from `cameFrom`, so `spotBefore` is empty)",
      request.candidates.map((c) => ({
        characterId: c.characterId,
        name: c.name,
        placeId: c.placeId,
        newPlace: c.newPlace,
        ...(c.cameFrom ? { cameFrom: c.cameFrom } : {}),
        spotBefore: c.spotBefore,
        actions: c.actions,
      }))
    ),
    section(
      "Others there (for reference only — not yours to place)",
      request.bystanders
    ),
    "Judge now: one submit_spots call.",
  ].join("\n\n");
}

export function validateSpotJudgement(
  args: unknown,
  request: SpotRequest
): { ok: true; spots: Map<string, string> } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const wanted = new Set(request.candidates.map((c) => c.characterId));
  const spots = new Map<string, string>();
  const rows =
    args && typeof args === "object"
      ? (args as { spots?: unknown }).spots
      : undefined;
  if (!Array.isArray(rows)) {
    return { ok: false, errors: ["`spots` must be an array"] };
  }
  for (const row of rows) {
    const id =
      row && typeof row === "object"
        ? (row as { characterId?: unknown }).characterId
        : undefined;
    const raw =
      row && typeof row === "object"
        ? (row as { spot?: unknown }).spot
        : undefined;
    if (typeof id !== "string" || !wanted.has(id)) {
      errors.push(
        `characterId ${JSON.stringify(id)} is not one of the people under Who acted (${[...wanted].join(", ")})`
      );
      continue;
    }
    if (spots.has(id)) {
      errors.push(`${id} has two entries; give one`);
      continue;
    }
    if (typeof raw !== "string") {
      errors.push(`${id}: spot must be a string`);
      continue;
    }
    if (raw.trim().length > MAX_SPOT_LENGTH) {
      errors.push(
        `${id}: spot is ${raw.trim().length} characters; at most ${MAX_SPOT_LENGTH} — it is a phrase, not a description`
      );
      continue;
    }
    const spot = normalizeSpot(raw);
    if (!spot) {
      errors.push(`${id}: spot is empty; say where in the place they are`);
      continue;
    }
    spots.set(id, spot);
  }
  for (const id of wanted) {
    if (!spots.has(id) && !errors.some((e) => e.startsWith(`${id}:`))) {
      errors.push(`${id} has no entry; every person under Who acted needs one`);
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, spots };
}

export async function judgeSpots(
  request: SpotRequest
): Promise<SpotJudgeResult> {
  const messages: ModelMessage[] = [
    {
      role: "user",
      content: [{ kind: "text", text: renderSpotRequest(request) }],
    },
  ];
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    let res: Awaited<ReturnType<typeof generateToolCalls>>;
    try {
      res = await generateToolCalls({
        customSystemPrompt: systemPrompt(request.narrationLanguage),
        cacheSystemPrompt: true,
        messages,
        tools: [submitSpotsTool],
        toolChoice: { name: submitSpotsTool.name },
        allowParallelCalls: false,
        modelClass: ModelClass.SMALL,
        operation: "spot-judgement",
      });
    } catch (err) {
      return {
        ok: false,
        failure: `model error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const call = res.toolCalls.find((c) => c.name === submitSpotsTool.name);
    if (!call) return { ok: false, failure: "the model made no submission" };
    const validated = validateSpotJudgement(
      call.unreadableArgs ? undefined : call.args,
      request
    );
    if (validated.ok) return { ok: true, spots: validated.spots };
    if (turn === MAX_TURNS - 1) {
      return {
        ok: false,
        failure: `still invalid after a repair: ${validated.errors.join("; ")}`,
      };
    }
    messages.push(res.assistantMessage);
    messages.push({
      role: "tool",
      results: [
        {
          toolCallId: call.id,
          content: [
            "REJECTED. Fix these and send EVERY entry again:",
            ...validated.errors.map((e) => `- ${e}`),
          ].join("\n"),
        },
      ],
    });
  }
  return { ok: false, failure: "turn budget spent" };
}

// ==================== 3. What code writes ====================

/** A `character.spot` for every judged spot that is not the one they had. */
export function spotChanges(
  judged: readonly SpotCandidate[],
  spots: ReadonlyMap<string, string>
): StateChange[] {
  const out: StateChange[] = [];
  for (const c of judged) {
    const spot = spots.get(c.characterId);
    if (spot === undefined) continue;
    if (!c.newPlace && spot === normalizeSpot(c.spotBefore)) continue;
    out.push({ kind: "character.spot", characterId: c.characterId, spot });
  }
  return out;
}

/** SPOT_JUDGEMENT=off turns the step off (tests do); anything else is on.
 *  Off means nobody's spot changes inside a place — there is no other
 *  writer. */
export function spotJudgementOn(): boolean {
  return process.env.SPOT_JUDGEMENT?.trim().toLowerCase() !== "off";
}
