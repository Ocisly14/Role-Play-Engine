import { describe, expect, it } from "vitest";
import {
  DynamicGameStateManager,
  initialDynamicGameState,
} from "../../../state/DynamicGameState.js";
import {
  seedNpc,
  seedScene,
} from "../../__tests__/integration/makeIntegrationEngine.js";
import { leanedShorterSeconds } from "../../resolution/decisionsFastPaths.js";
import {
  EARLY_LOOK_MIN_MINUTES,
  MAX_JUDGEMENT_RETRIES,
  type UnattendedProcess,
  dueProcesses,
  itemsAtPlaces,
  markChecked,
  markNeedsJudgement,
  nextProcessRecord,
  processIdFor,
  putProcess,
  relevantPlaceIds,
} from "../unattendedProcesses.js";

const T = (hhmm: string) => `1985-09-12T${hhmm}:00`;

function proc(itemId: string, over: Partial<UnattendedProcess> = {}) {
  return {
    id: processIdFor(itemId),
    itemId,
    untouchedSince: T("14:05"),
    dueAt: T("14:35"),
    checks: 0,
    ...over,
  } satisfies UnattendedProcess;
}

function world() {
  const dgsm = new DynamicGameStateManager(initialDynamicGameState());
  seedScene(dgsm, "SCN_kitchen", {
    items: [
      { id: "item.pot", name: "汤锅" },
      { id: "item.range", name: "煤气灶" },
    ],
  });
  seedScene(dgsm, "SCN_upstairs", {
    items: [{ id: "item.candle", name: "蜡烛" }],
  });
  seedNpc(dgsm, "npc_anita", "SCN_upstairs");
  dgsm.getState().npcInventories.npc_anita = [
    { id: "item.lighter", name: "打火机" },
  ];
  return dgsm;
}

describe("nextProcessRecord", () => {
  const now = T("15:00");

  it("records nothing when the thing is not changing", () => {
    expect(
      nextProcessRecord({
        itemId: "item.pot",
        existing: proc("item.pot"),
        judgement: { changing: false, seconds: 0 },
        now,
        touchedByActor: false,
      })
    ).toBeNull();
  });

  it("restarts the clock when a character's action touched it", () => {
    const next = nextProcessRecord({
      itemId: "item.pot",
      existing: proc("item.pot", { checks: 3, lastCheckedAt: T("14:35") }),
      judgement: { changing: true, seconds: 1800 },
      now,
      touchedByActor: true,
    });
    expect(next).toEqual({
      id: "PROC_item.pot",
      itemId: "item.pot",
      untouchedSince: now,
      dueAt: T("15:30"),
      checks: 0,
    });
  });

  it("keeps untouchedSince and the count when only time changed it", () => {
    const next = nextProcessRecord({
      itemId: "item.pot",
      existing: proc("item.pot", { checks: 2, lastCheckedAt: T("14:35") }),
      judgement: { changing: true, seconds: 600 },
      now,
      touchedByActor: false,
    });
    expect(next).toMatchObject({
      untouchedSince: T("14:05"),
      lastCheckedAt: T("14:35"),
      checks: 2,
      dueAt: T("15:10"),
    });
    expect(next?.needsJudgement).toBeUndefined();
  });

  it("starts a new record at now for a thing that had none", () => {
    const next = nextProcessRecord({
      itemId: "item.candle",
      judgement: { changing: true, seconds: 3600 },
      now,
      touchedByActor: false,
    });
    expect(next).toMatchObject({ untouchedSince: now, checks: 0 });
  });
});

describe("markChecked / markNeedsJudgement", () => {
  it("counts a check at the minute it was made", () => {
    expect(markChecked(proc("item.pot"), T("14:35"))).toMatchObject({
      lastCheckedAt: T("14:35"),
      checks: 1,
    });
  });

  it("waits for a re-ask, then gives up and carries on at its dueAt", () => {
    let p: UnattendedProcess = proc("item.pot");
    for (let i = 1; i < MAX_JUDGEMENT_RETRIES; i++) {
      p = markNeedsJudgement(p);
      expect(p.needsJudgement).toBe(true);
      expect(p.judgementFailures).toBe(i);
    }
    p = markNeedsJudgement(p);
    expect(p.needsJudgement).toBeUndefined();
    expect(p.judgementFailures).toBeUndefined();
    expect(p.dueAt).toBe(T("14:35"));
  });
});

describe("dueProcesses", () => {
  it("returns those whose time has come, never one waiting on a re-ask", () => {
    const dgsm = world();
    putProcess(dgsm, proc("item.pot", { dueAt: T("14:35") }));
    putProcess(dgsm, proc("item.candle", { dueAt: T("16:00") }));
    putProcess(
      dgsm,
      proc("item.range", { dueAt: T("14:00"), needsJudgement: true })
    );
    expect(dueProcesses(dgsm, T("14:35")).map((p) => p.itemId)).toEqual([
      "item.pot",
    ]);
  });

  it("looks early at a process where this minute's settlement takes place, or on a named item", () => {
    const dgsm = world();
    putProcess(dgsm, proc("item.pot", { dueAt: T("17:00") }));
    putProcess(dgsm, proc("item.candle", { dueAt: T("17:00") }));
    expect(
      dueProcesses(dgsm, T("14:35"), {
        placeIds: new Set(["SCN_kitchen"]),
        itemIds: new Set(),
      }).map((p) => p.itemId)
    ).toEqual(["item.pot"]);
    expect(
      dueProcesses(dgsm, T("14:35"), {
        placeIds: new Set(),
        itemIds: new Set(["item.candle"]),
      }).map((p) => p.itemId)
    ).toEqual(["item.candle"]);
  });

  it("an early look by place waits EARLY_LOOK_MIN_MINUTES since it was last seen; a named item never waits", () => {
    expect(EARLY_LOOK_MIN_MINUTES).toBe(10);
    const dgsm = world();
    putProcess(
      dgsm,
      proc("item.pot", { dueAt: T("17:00"), lastCheckedAt: T("14:30") })
    );
    const atKitchen = {
      placeIds: new Set(["SCN_kitchen"]),
      itemIds: new Set<string>(),
    };
    expect(dueProcesses(dgsm, T("14:35"), atKitchen)).toEqual([]);
    expect(dueProcesses(dgsm, T("14:40"), atKitchen)).toHaveLength(1);
    expect(
      dueProcesses(dgsm, T("14:35"), {
        placeIds: new Set(),
        itemIds: new Set(["item.pot"]),
      })
    ).toHaveLength(1);
  });

  it("an early look updates when it was seen but not the count the cap reads", () => {
    expect(markChecked(proc("item.pot"), T("14:20"), false)).toMatchObject({
      lastCheckedAt: T("14:20"),
      checks: 0,
    });
  });

  it("skips a process whose item is gone", () => {
    const dgsm = world();
    putProcess(dgsm, proc("item.ghost", { dueAt: T("14:00") }));
    expect(dueProcesses(dgsm, T("14:35"))).toEqual([]);
  });
});

describe("which items are asked about", () => {
  it("every item at the places, carried ones included", () => {
    const dgsm = world();
    expect(itemsAtPlaces(dgsm, new Set(["SCN_upstairs"])).sort()).toEqual([
      "item.candle",
      "item.lighter",
    ]);
  });

  it("a touched place: where a changed item is, both ends of a move, a changed scene, a checked process", () => {
    const dgsm = world();
    seedScene(dgsm, "SCN_dining");
    seedScene(dgsm, "SCN_yard");
    const places = relevantPlaceIds(
      dgsm,
      {
        itemChanges: [
          {
            source: { kind: "action", actionId: "a1" },
            delta: {
              domain: "item",
              itemId: "item.range",
              operation: { kind: "set", description: "火开到最大" },
            },
          },
          {
            source: { kind: "action", actionId: "a1" },
            delta: {
              domain: "item",
              itemId: "item.x",
              operation: {
                kind: "move",
                from: "scene:SCN_dining",
                to: "npc_anita",
              },
            },
          },
        ],
        sceneChanges: [
          {
            source: { kind: "action", actionId: "a1" },
            delta: {
              domain: "scene",
              sceneId: "SCN_yard",
              operation: { kind: "setSetting", setting: "x" },
            },
          },
        ],
      },
      ["item.candle"]
    );
    expect([...places].sort()).toEqual([
      "SCN_dining",
      "SCN_kitchen",
      "SCN_upstairs",
      "SCN_yard",
    ]);
  });
});

describe("leanedShorterSeconds", () => {
  it("takes the top bin when nothing shorter is close", () => {
    expect(
      leanedShorterSeconds(
        { name: "n", type: "choice", probabilities: { "10": 0.2, "30": 0.6 } },
        0.1
      )
    ).toBe(30);
  });

  it("takes the shortest bin within the gap below the top", () => {
    expect(
      leanedShorterSeconds(
        {
          name: "n",
          type: "choice",
          probabilities: { "5": 0.31, "15": 0.33, "30": 0.36, "60": 0.35 },
        },
        0.1
      )
    ).toBe(5);
  });

  it("is null without an answer", () => {
    expect(leanedShorterSeconds(undefined, 0.1)).toBeNull();
  });
});
