// An unattended process end to end (design:
// docs/superpowers/specs/2026-11-20-unattended-processes-design.md): a pot
// left on a lit burner comes due with nobody acting, its settlement reads how
// long it was left, writes what that did sourced to the process id, and the
// bookkeeping after the flush asks Decisions again.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type UnattendedProcess,
  getProcess,
  processIdFor,
  putProcess,
} from "../../processes/unattendedProcesses.js";
import type { ProcessCandidateInput } from "../../resolution/decisionsInputs.js";
import type { EngineResolutionContext } from "../../resolution/types.js";
import type { RawTickResolution } from "../../resolution/worldDeltaSchema.js";
import { validateRawResolution } from "../../resolution/worldDeltaValidator.js";
import {
  makeIntegrationEngine,
  seedNpc,
  seedScene,
} from "./makeIntegrationEngine.js";

const START = "1985-09-12T14:59:00";
const POT = "item.pot";

function potProcess(over: Partial<UnattendedProcess> = {}): UnattendedProcess {
  return {
    id: processIdFor(POT),
    itemId: POT,
    untouchedSince: "1985-09-12T12:00:00",
    dueAt: "1985-09-12T15:00:00",
    checks: 0,
    ...over,
  };
}

const burnt = (context: EngineResolutionContext): RawTickResolution => ({
  itemChanges: [
    {
      sourceActionId: context.processes?.[0]?.processId ?? "missing",
      itemId: POT,
      operation: { kind: "set", description: "锅底的汤熬干了，结了一层焦黑。" },
    },
  ],
  occurrences: [
    {
      actionIds: [context.processes?.[0]?.processId ?? "missing"],
      content: "锅底噼啪作响，后厨飘出一股焦糊味。",
      perceivers: [
        { characterId: "npc_anita", sight: "none", hearing: "faint" },
      ],
    },
  ],
});

function setup(opts: {
  resolveWith?: (c: EngineResolutionContext) => RawTickResolution;
  decide?: (p: {
    candidates: readonly ProcessCandidateInput[];
  }) => Promise<Map<string, { changing: boolean; seconds: number }> | null>;
}) {
  const contexts: EngineResolutionContext[] = [];
  const asked: ProcessCandidateInput[][] = [];
  const harness = makeIntegrationEngine({
    initialTime: START,
    resolveWith: (context) => {
      contexts.push(context);
      return opts.resolveWith?.(context) ?? {};
    },
    decideProcessesFn: async (params) => {
      asked.push([...params.candidates]);
      return (await opts.decide?.(params)) ?? new Map();
    },
  });
  seedScene(harness.dgsm, "SCN_kitchen", {
    items: [
      { id: POT, name: "汤锅" },
      { id: "item.range", name: "煤气灶" },
    ],
  });
  seedScene(harness.dgsm, "SCN_upstairs");
  seedNpc(harness.dgsm, "npc_anita", "SCN_upstairs");
  putProcess(harness.dgsm, potProcess());
  return { ...harness, contexts, asked };
}

describe("unattended process — a pot left on the burner", () => {
  beforeEach(() => {
    vi.stubEnv("DECISIONS_PROCESSES", "on");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is settled when due with nobody acting, and knows how long it was left", async () => {
    const { contexts, tickN } = setup({ resolveWith: burnt });
    await tickN(1);
    expect(contexts).toHaveLength(1);
    const context = contexts[0];
    expect(context.trigger.triggers).toEqual([
      { actionIds: [], processIds: ["PROC_item.pot"], reason: "process_due" },
    ]);
    expect(context.processes).toEqual([
      expect.objectContaining({
        processId: "PROC_item.pot",
        itemId: POT,
        placeId: "SCN_kitchen",
        untouchedSince: "1985-09-12T12:00:00",
        untouchedMinutes: 180,
      }),
    ]);
    expect(context.state.places.map((p) => p.id)).toContain("SCN_kitchen");
  });

  it("accepts the process id as a change's and an occurrence's source", async () => {
    const { contexts, tickN } = setup({ resolveWith: burnt });
    await tickN(1);
    const context = contexts[0];
    expect(validateRawResolution(burnt(context), context)).toEqual([]);
    const unknown: RawTickResolution = {
      itemChanges: [
        {
          sourceActionId: "PROC_item.range",
          itemId: "item.range",
          operation: { kind: "set", description: "x" },
        },
      ],
    };
    expect(
      validateRawResolution(unknown, context)
        .map((e) => e.message)
        .join(" ")
    ).toContain('"PROC_item.range" is unknown');
  });

  it("writes the result, places the row where the thing is, and asks again after the flush", async () => {
    const { dgsm, engine, asked } = setup({
      resolveWith: burnt,
      decide: async () => new Map([[POT, { changing: false, seconds: 0 }]]),
    });
    let report:
      | {
          occurrences: Array<{
            sourceActionIds: string[];
            locationId?: string;
            participants: unknown[];
          }>;
        }
      | undefined;
    engine.on("tickCompleted", (r) => {
      report = r as typeof report;
    });
    await engine.tick();
    expect(dgsm.getItem(POT)?.description).toBe(
      "锅底的汤熬干了，结了一层焦黑。"
    );
    const row = report?.occurrences.find((o) =>
      o.sourceActionIds.includes("PROC_item.pot")
    );
    expect(row?.locationId).toBe("SCN_kitchen");
    expect(row?.participants).toEqual([]);
    const pot = asked[0].find((c) => c.itemId === POT);
    expect(pot?.changedBy).toEqual([
      "set — time passing while nobody tended it",
    ]);
    expect(pot?.description).toBe("锅底的汤熬干了，结了一层焦黑。");
    expect(asked[0].map((c) => c.itemId)).toContain("item.range");
    // Decisions: no longer changing → the record is gone.
    expect(getProcess(dgsm, POT)).toBeUndefined();
  });

  it("still changing → the next check, the clock still running from when it was left", async () => {
    const { dgsm, tickN } = setup({
      resolveWith: burnt,
      decide: async () => new Map([[POT, { changing: true, seconds: 600 }]]),
    });
    await tickN(1);
    expect(getProcess(dgsm, POT)).toMatchObject({
      untouchedSince: "1985-09-12T12:00:00",
      lastCheckedAt: "1985-09-12T15:00:00",
      checks: 1,
      dueAt: "1985-09-12T15:10:00",
    });
  });

  it("a failed question re-asks next minute without another settlement", async () => {
    let calls = 0;
    const { dgsm, contexts, asked, tickN } = setup({
      resolveWith: burnt,
      decide: async () => {
        calls += 1;
        return calls === 1
          ? null
          : new Map([[POT, { changing: true, seconds: 1800 }]]);
      },
    });
    await tickN(1);
    expect(getProcess(dgsm, POT)).toMatchObject({
      needsJudgement: true,
      checks: 1,
      lastCheckedAt: "1985-09-12T15:00:00",
    });
    await tickN(1);
    expect(contexts).toHaveLength(1);
    expect(asked).toHaveLength(2);
    expect(asked[1].map((c) => c.itemId)).toEqual([POT]);
    const p = getProcess(dgsm, POT);
    expect(p?.needsJudgement).toBeUndefined();
    expect(p?.dueAt).toBe("1985-09-12T15:31:00");
  });

  it("is dropped once checked too many times", async () => {
    const { dgsm, asked, tickN } = setup({
      resolveWith: burnt,
      decide: async () => new Map([[POT, { changing: true, seconds: 600 }]]),
    });
    putProcess(dgsm, potProcess({ checks: 7 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await tickN(1);
    warn.mockRestore();
    expect(getProcess(dgsm, POT)).toBeUndefined();
    expect(asked[0].map((c) => c.itemId)).not.toContain(POT);
  });

  it("does nothing when the switch is off", async () => {
    vi.stubEnv("DECISIONS_PROCESSES", "off");
    const { contexts, asked, tickN } = setup({ resolveWith: burnt });
    await tickN(1);
    expect(contexts).toHaveLength(0);
    expect(asked).toHaveLength(0);
  });
});
