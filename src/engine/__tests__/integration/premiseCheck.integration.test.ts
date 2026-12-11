// A premise broken while an action runs: Dolores sets out to pull Vance out
// from under the table; Vance comes out and stands up by himself first. The
// premise check (stubbed Decisions) interrupts her action the next second.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActionCommand } from "../../actions/types.js";
import type { TickReport } from "../../core/types.js";
import type { PremiseCandidate } from "../../resolution/premiseCheck.js";
import type { RawTickResolution } from "../../resolution/worldDeltaSchema.js";
import { SubsystemRegistry } from "../../subsystem/registry.js";
import {
  makeIntegrationEngine,
  seedNpc,
  seedScene,
} from "./makeIntegrationEngine.js";

const START = "1985-07-08T19:00:00";
const PULL = "action_c_dolores";
const STAND = "action_c_vance";

function stub(context: {
  actions: { newCommands: ActionCommand[] };
  trigger: { actionIds: string[]; reason?: string };
}): RawTickResolution {
  if (context.actions.newCommands.length > 0) {
    return {
      starting: context.actions.newCommands.map((c) => ({
        actionId: `action_${c.commandId}`,
        resolvedDurationSeconds: c.actorId === "dolores" ? 300 : 60,
      })),
      ending: [],
    };
  }
  const ids = context.trigger.actionIds;
  return {
    starting: [],
    ending: ids.map((actionId) => ({
      actionId,
      outcome: actionId === STAND ? "Vance crawls out and stands up." : null,
    })),
    ...(ids.includes(STAND)
      ? {
          occurrences: [
            {
              actionIds: [STAND],
              perceivers: [
                { characterId: "dolores", sight: "clear", hearing: "clear" },
              ],
              content: "Vance crawls out from under the table and stands up.",
            },
          ],
        }
      : {}),
  } as RawTickResolution;
}

const cmd = (
  actorId: string,
  description: string,
  names: string[]
): ActionCommand => ({
  commandId: `c_${actorId}`,
  actorId,
  issuedAt: START,
  issuedSceneId: "SCN_bar",
  description,
  objectRefs: names.map((id) => ({ kind: "character" as const, id })),
  proposedDurationSeconds: 60,
});

function world(
  decidePremisesFn: (
    d: unknown,
    c: readonly PremiseCandidate[]
  ) => Promise<Array<{ actionId: string; reason: string }>>
) {
  const h = makeIntegrationEngine({
    initialTime: START,
    everySeconds: null,
    subsystemRegistry: new SubsystemRegistry(),
    resolveWith: stub as never,
    decidePremisesFn: decidePremisesFn as never,
  });
  seedScene(h.dgsm, "SCN_bar");
  seedNpc(h.dgsm, "dolores", "SCN_bar");
  seedNpc(h.dgsm, "vance", "SCN_bar");
  const reports: TickReport[] = [];
  h.engine.on("tickCompleted", (r) => {
    reports.push(r);
  });
  return { ...h, reports };
}

async function runUntil(h: ReturnType<typeof world>, until: string) {
  for (let i = 0; i < 50 && h.dgsm.getGameDateTime() < until; i++) {
    await h.engine.tick();
  }
}

describe("premise check", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("a premise judged broken interrupts the action at this instant and wakes its actor", async () => {
    vi.stubEnv("DECISIONS_PREMISE", "on");
    const asked: string[][] = [];
    const h = world(async (_d, candidates) => {
      asked.push(candidates.map((c) => c.action.id));
      return candidates.some((c) => c.action.id === PULL)
        ? [{ actionId: PULL, reason: "Vance is already standing." }]
        : [];
    });
    await h.engine.submitCommand(
      cmd("dolores", "I pull Vance out from under the table.", ["vance"])
    );
    await h.engine.submitCommand(cmd("vance", "I crawl out and stand up.", []));
    await runUntil(h, "1985-07-08T19:01:01");
    expect(asked).toContainEqual([PULL]);
    const cut = h.reports.flatMap((r) =>
      r.transitions
        .filter((t) => t.actionId === PULL && t.to === "interrupted")
        .map(() => r.gameDateTime)
    );
    expect(cut).toEqual(["1985-07-08T19:01:01"]);
  });

  it("shadow mode logs and interrupts nothing", async () => {
    vi.stubEnv("DECISIONS_PREMISE", "shadow");
    const h = world(async () => [{ actionId: PULL, reason: "standing" }]);
    await h.engine.submitCommand(
      cmd("dolores", "I pull Vance out from under the table.", ["vance"])
    );
    await h.engine.submitCommand(cmd("vance", "I crawl out and stand up.", []));
    await runUntil(h, "1985-07-08T19:01:00");
    await h.engine.tick();
    // Nothing interrupted: the step after Vance stands runs on to Dolores's
    // own end, not to an interruption a second later.
    expect(
      h.reports
        .flatMap((r) => r.transitions)
        .some((t) => t.to === "interrupted")
    ).toBe(false);
    expect(h.reports.at(-1)?.gameDateTime).toBe("1985-07-08T19:05:00");
  });
});
