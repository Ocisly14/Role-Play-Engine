// A start that sets off for another place without citing one is refused the
// minute it was decided: no route can come from words that name no place,
// and settling it used to narrate the arrival while the actor stayed put.
// The Decisions start judgement is stubbed; the orchestrator, the fallback
// occurrence and the action store are real.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionCommand } from "../../actions/types.js";
import type { TickReport } from "../../core/types.js";
import type { DecidedStarts } from "../../resolution/decisionsFastPaths.js";
import type { EngineResolutionContext } from "../../resolution/types.js";
import {
  makeIntegrationEngine,
  seedNpc,
  seedScene,
} from "./makeIntegrationEngine.js";

const START = "1985-07-08T19:00:00";

function setup(decided: (actionIds: string[]) => DecidedStarts) {
  const resolved: EngineResolutionContext[] = [];
  const h = makeIntegrationEngine({
    initialTime: START,
    decideStartsFn: async (context) =>
      decided(context.actions.newCommands.map((c) => `action_${c.commandId}`)),
    resolveWith: (context) => {
      resolved.push(context);
      return { starting: [], ending: [] };
    },
  });
  seedScene(h.dgsm, "SCN_kitchen");
  seedNpc(h.dgsm, "npc_dolores", "SCN_kitchen");
  return { ...h, resolved };
}

const command: ActionCommand = {
  commandId: "c1",
  actorId: "npc_dolores",
  issuedAt: START,
  issuedSceneId: "SCN_kitchen",
  description: "推开弹簧门走进堂座。",
  objectRefs: [],
  proposedDurationSeconds: 60,
};

async function tickOnce(h: ReturnType<typeof setup>): Promise<TickReport> {
  let report: TickReport | undefined;
  const off = h.engine.on("tickCompleted", (r) => {
    report = r;
  });
  await h.engine.tick();
  off();
  if (!report) throw new Error("no tick report");
  return report;
}

describe("an uncited departure", () => {
  beforeEach(() => {
    vi.stubEnv("DECISIONS_STARTS", "on");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("fails at the start, spends no time, and tells the actor why", async () => {
    const h = setup((ids) => ({
      rows: [],
      decided: new Set(),
      uncitedDepartures: new Set(ids),
    }));
    await h.engine.submitCommand(command);
    const report = await tickOnce(h);

    const t = report.transitions.find((x) => x.actionId === "action_c1");
    expect(t).toMatchObject({
      to: "failed",
      uncitedDeparture: { fromId: "SCN_kitchen" },
    });
    // Neither the model nor a settlement ever sees it.
    expect(
      h.resolved.flatMap((c) => c.actions.newCommands.map((x) => x.commandId))
    ).not.toContain("c1");
    // Still where they were.
    expect(h.dgsm.getCharacterPosition("npc_dolores")).toMatchObject({
      sceneId: "SCN_kitchen",
    });
    const fact = report.occurrences
      .filter((o) => o.sourceActionIds.includes("action_c1"))
      .flatMap((o) => o.facts.map((f) => f.content))
      .join("\n");
    expect(fact).toContain("没有出发");
    expect(fact).toContain("没有指明");
    expect(fact).not.toContain("start refused");
  });

  it("is left alone when the start judgement does not call it one", async () => {
    const h = setup(() => ({
      rows: [],
      decided: new Set(),
      uncitedDepartures: new Set(),
    }));
    await h.engine.submitCommand(command);
    const report = await tickOnce(h);
    expect(
      report.transitions.find((x) => x.actionId === "action_c1")
        ?.uncitedDeparture
    ).toBeUndefined();
    // Undecided by Decisions → the model judges the start.
    expect(
      h.resolved.flatMap((c) => c.actions.newCommands.map((x) => x.commandId))
    ).toContain("c1");
  });
});
