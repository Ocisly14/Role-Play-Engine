import { describe, expect, it, vi } from "vitest";
import type {
  DecisionRequest,
  DecisionResult,
} from "../../../models/decisions.js";
import { MAX_SPOT_LENGTH } from "../../../state/characterSpot.js";
import {
  type SpotCandidate,
  type SpotRequest,
  selectMoved,
  spotChanges,
  validateSpotJudgement,
} from "../spotJudgement.js";

const candidate = (over: Partial<SpotCandidate> = {}): SpotCandidate => ({
  characterId: "npc_dolores",
  name: "Dolores",
  placeId: "SCN_dining",
  newPlace: false,
  spotBefore: "柜台里侧，收银机旁",
  actions: [
    {
      description: "走到最里那张卡座边，把杯子收进托盘",
      ended: "completed",
      happened: ["Dolores 走到角落卡座，收走了两只杯子。"],
    },
  ],
  ...over,
});

const request = (candidates: SpotCandidate[]): SpotRequest => ({
  places: [{ id: "SCN_dining", name: "堂座", setting: "一间狭长的临街大屋。" }],
  candidates,
  bystanders: [],
});

/** A Decisions stub answering P(moved) per question in order. */
function decideWith(probabilities: number[]) {
  return vi.fn(
    async (req: DecisionRequest): Promise<DecisionResult> => ({
      ok: true,
      answers: new Map(
        req.questions.map((q, i) => [
          q.name,
          { name: q.name, type: "predicate", probability: probabilities[i] },
        ])
      ),
    })
  );
}

describe("selectMoved — who might have moved", () => {
  it("judges someone who changed place, or has no spot, without asking", async () => {
    const decideFn = decideWith([]);
    const arrived = candidate({ newPlace: true, spotBefore: "" });
    const unplaced = candidate({ characterId: "npc_anita", spotBefore: "" });
    const out = await selectMoved(request([arrived, unplaced]), decideFn);
    expect(out).toEqual([arrived, unplaced]);
    expect(decideFn).not.toHaveBeenCalled();
  });

  it("asks one predicate per person with a spot and leans toward yes", async () => {
    const stayed = candidate({ characterId: "npc_a" });
    const maybe = candidate({ characterId: "npc_b" });
    const walked = candidate({ characterId: "npc_c" });
    const decideFn = decideWith([0.05, 0.25, 0.9]);
    const out = await selectMoved(request([stayed, maybe, walked]), decideFn);
    expect(out.map((c) => c.characterId)).toEqual(["npc_b", "npc_c"]);
    const asked = decideFn.mock.calls[0][0];
    expect(asked.questions).toHaveLength(3);
    // The question names where they were, so "elsewhere" has a reference.
    expect(asked.questions[0].instructions).toContain("柜台里侧，收银机旁");
  });

  it("judges everyone when Decisions fails or leaves a question unanswered", async () => {
    const a = candidate({ characterId: "npc_a" });
    const b = candidate({ characterId: "npc_b" });
    const failed = await selectMoved(request([a, b]), async () => ({
      ok: false,
      reason: "no_key",
    }));
    expect(failed).toEqual([a, b]);
    const partial = await selectMoved(request([a, b]), async (req) => ({
      ok: true,
      answers: new Map([
        [
          req.questions[0].name,
          {
            name: req.questions[0].name,
            type: "predicate" as const,
            probability: 0.01,
          },
        ],
      ]),
    }));
    expect(partial).toEqual([b]);
  });
});

describe("validateSpotJudgement", () => {
  const req = request([
    candidate(),
    candidate({ characterId: "npc_vance", name: "Vance" }),
  ]);

  it("accepts one phrase per person and normalizes it", () => {
    const out = validateSpotJudgement(
      {
        spots: [
          { characterId: "npc_dolores", spot: " 最里那个角落的卡座旁 " },
          { characterId: "npc_vance", spot: "[柜台]前的转凳上" },
        ],
      },
      req
    );
    expect(out).toEqual({
      ok: true,
      spots: new Map([
        ["npc_dolores", "最里那个角落的卡座旁"],
        ["npc_vance", "柜台前的转凳上"],
      ]),
    });
  });

  it("refuses a stranger, an empty spot and a paragraph", () => {
    const out = validateSpotJudgement(
      {
        spots: [
          { characterId: "npc_nobody", spot: "门口" },
          { characterId: "npc_dolores", spot: "   " },
          { characterId: "npc_vance", spot: "a".repeat(MAX_SPOT_LENGTH + 1) },
        ],
      },
      req
    );
    const errors = out.ok ? "" : out.errors.join("\n");
    expect(errors).toContain("npc_nobody");
    expect(errors).toContain("npc_dolores: spot is empty");
    expect(errors).toContain("it is a phrase, not a description");
  });

  it("refuses two entries for one person", () => {
    const out = validateSpotJudgement(
      {
        spots: [
          { characterId: "npc_dolores", spot: "卡座旁" },
          { characterId: "npc_dolores", spot: "门口" },
          { characterId: "npc_vance", spot: "转凳上" },
        ],
      },
      req
    );
    expect(out.ok ? "" : out.errors.join("\n")).toContain(
      "npc_dolores has two entries"
    );
  });

  it("refuses an answer that leaves someone out", () => {
    const out = validateSpotJudgement(
      { spots: [{ characterId: "npc_dolores", spot: "卡座旁" }] },
      req
    );
    expect(out.ok ? "" : out.errors.join("\n")).toContain(
      "npc_vance has no entry"
    );
  });
});

describe("spotChanges", () => {
  it("writes only spots that differ, and always for a new place", () => {
    const stayed = candidate({ characterId: "npc_a" });
    const moved = candidate({ characterId: "npc_b" });
    const arrived = candidate({
      characterId: "npc_c",
      newPlace: true,
      spotBefore: "",
    });
    const changes = spotChanges(
      [stayed, moved, arrived],
      new Map([
        ["npc_a", "柜台里侧，收银机旁"],
        ["npc_b", "最里那个角落的卡座旁"],
        ["npc_c", "后厨门口"],
      ])
    );
    expect(changes).toEqual([
      {
        kind: "character.spot",
        characterId: "npc_b",
        spot: "最里那个角落的卡座旁",
      },
      { kind: "character.spot", characterId: "npc_c", spot: "后厨门口" },
    ]);
  });
});
