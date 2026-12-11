// The spot judgement end to end: an action ends in the settlement, Phase 8c
// asks who might have moved and where they now are, and the answer lands as
// `character.spot` in the same flush. The model seams are stubbed; what is
// real is the orchestrator, the settlement finalization and the Applier.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionCommand } from "../../actions/types.js";
import type { TickReport } from "../../core/types.js";
import type { EngineResolutionContext } from "../../resolution/types.js";
import type { RawTickResolution } from "../../resolution/worldDeltaSchema.js";
import type {
  SpotCandidate,
  SpotJudgeResult,
  SpotRequest,
} from "../../spot/spotJudgement.js";
import {
  makeIntegrationEngine,
  seedNpc,
  seedScene,
} from "./makeIntegrationEngine.js";

const START = "1985-07-08T19:00:00";

/** A one-minute action that settles in the same tick, with one occurrence
 *  saying what came of it. */
function settleWith(content: string) {
  return (context: EngineResolutionContext): RawTickResolution => {
    const raw: RawTickResolution = {
      starting: [],
      ending: [],
      occurrences: [],
    };
    for (const t of context.trigger.triggers) {
      for (const actionId of t.actionIds) {
        if (t.reason === "new_action") {
          raw.starting?.push({ actionId, resolvedDurationSeconds: 60 });
        } else {
          raw.ending?.push({ actionId, outcome: content });
          raw.occurrences?.push({
            actionIds: [actionId],
            content,
            perceivers: [
              { characterId: "npc_dolores", sight: "clear", hearing: "clear" },
            ],
          });
        }
      }
    }
    return raw;
  };
}

function setup(opts: {
  content: string;
  spots: Record<string, string>;
  moved?: (request: SpotRequest) => SpotCandidate[];
}) {
  const requests: SpotRequest[] = [];
  const judged: SpotRequest[] = [];
  const harness = makeIntegrationEngine({
    initialTime: START,
    resolveWith: settleWith(opts.content),
    selectMovedFn: async (request) => {
      requests.push(request);
      return opts.moved?.(request) ?? request.candidates;
    },
    judgeSpotsFn: async (request): Promise<SpotJudgeResult> => {
      judged.push(request);
      return { ok: true, spots: new Map(Object.entries(opts.spots)) };
    },
  });
  seedScene(harness.dgsm, "SCN_dining");
  seedNpc(harness.dgsm, "npc_dolores", "SCN_dining");
  seedNpc(harness.dgsm, "npc_vance", "SCN_dining");
  harness.dgsm.setCharacterSpot("npc_dolores", "柜台里侧，收银机旁");
  harness.dgsm.setCharacterSpot("npc_vance", "柜台前的转凳上");
  return { ...harness, requests, judged };
}

function command(over: Partial<ActionCommand> = {}): ActionCommand {
  return {
    commandId: "c1",
    actorId: "npc_dolores",
    issuedAt: START,
    issuedSceneId: "SCN_dining",
    description: "走到最里那张卡座边，把杯子收进托盘。",
    objectRefs: [],
    proposedDurationSeconds: 60,
    ...over,
  };
}

const spotWrites = (report: TickReport) =>
  report.stateChanges.filter((c) => c.kind === "character.spot");

/** Steps until an action ends (the onset a second in comes first), and
 *  returns that step's report. */
async function tickOnce(h: ReturnType<typeof setup>): Promise<TickReport> {
  let report: TickReport | undefined;
  const off = h.engine.on("tickCompleted", (r) => {
    report = r;
  });
  for (let i = 0; i < 10; i++) {
    report = undefined;
    await h.engine.tick();
    const step = report as TickReport | undefined;
    if (step?.transitions.some((t) => t.to !== "active")) break;
  }
  off();
  if (!report) throw new Error("no tick report");
  return report;
}

describe("spot judgement — Phase 8c", () => {
  beforeEach(() => {
    vi.stubEnv("SPOT_JUDGEMENT", "on");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("writes where an actor ended up, in the same flush as the settlement", async () => {
    const h = setup({
      content: "Dolores 走到角落卡座，收走了两只杯子。",
      spots: { npc_dolores: "最里那个角落的卡座旁" },
    });
    await h.engine.submitCommand(command());
    const report = await tickOnce(h);

    expect(h.requests).toHaveLength(1);
    const [c] = h.requests[0].candidates;
    expect(c).toMatchObject({
      characterId: "npc_dolores",
      placeId: "SCN_dining",
      newPlace: false,
      spotBefore: "柜台里侧，收银机旁",
    });
    expect(c.actions[0]).toMatchObject({
      description: "走到最里那张卡座边，把杯子收进托盘。",
      ended: "completed",
      happened: ["Dolores 走到角落卡座，收走了两只杯子。"],
    });
    // The one who did not act is reference, not a candidate.
    expect(h.requests[0].bystanders.map((b) => b.characterId)).toEqual([
      "npc_vance",
    ]);
    expect(spotWrites(report)).toEqual([
      expect.objectContaining({
        characterId: "npc_dolores",
        spot: "最里那个角落的卡座旁",
      }),
    ]);
    expect(h.dgsm.getCharacterSpot("npc_dolores")).toBe("最里那个角落的卡座旁");
  });

  it("writes nothing when the judgement gives the old spot back", async () => {
    const h = setup({
      content: "Dolores 朝转凳上的客人点了点头。",
      spots: { npc_dolores: "柜台里侧，收银机旁" },
    });
    await h.engine.submitCommand(command({ description: "朝客人点头。" }));
    const report = await tickOnce(h);
    expect(h.judged).toHaveLength(1);
    expect(spotWrites(report)).toEqual([]);
    expect(h.dgsm.getCharacterSpot("npc_dolores")).toBe("柜台里侧，收银机旁");
  });

  it("does not call the judgement when nobody might have moved", async () => {
    const h = setup({
      content: "Dolores 朝转凳上的客人点了点头。",
      spots: {},
      moved: () => [],
    });
    await h.engine.submitCommand(command({ description: "朝客人点头。" }));
    await tickOnce(h);
    expect(h.requests).toHaveLength(1);
    expect(h.judged).toHaveLength(0);
  });

  it("places the one an action moved, not only the one who acted", async () => {
    const h = setup({
      content: "Dolores 一把把客人从转凳上推开，他踉跄着退到门边。",
      spots: {
        npc_dolores: "柜台前，转凳旁",
        npc_vance: "店门内侧，背靠着玻璃门",
      },
    });
    await h.engine.submitCommand(
      command({
        description: "把客人从转凳上推开。",
        objectRefs: [{ kind: "character", id: "npc_vance" }],
      })
    );
    await tickOnce(h);
    const pushed = h.requests[0].candidates.find(
      (c) => c.characterId === "npc_vance"
    );
    expect(pushed?.actions[0]).toMatchObject({
      by: "npc_dolores",
      description: "把客人从转凳上推开。",
    });
    expect(h.dgsm.getCharacterSpot("npc_vance")).toBe("店门内侧，背靠着玻璃门");
  });

  it("leaves every spot alone when switched off", async () => {
    vi.stubEnv("SPOT_JUDGEMENT", "off");
    const h = setup({
      content: "Dolores 走到角落卡座，收走了两只杯子。",
      spots: { npc_dolores: "最里那个角落的卡座旁" },
    });
    await h.engine.submitCommand(command());
    await tickOnce(h);
    expect(h.requests).toHaveLength(0);
    expect(h.dgsm.getCharacterSpot("npc_dolores")).toBe("柜台里侧，收银机旁");
  });
});
