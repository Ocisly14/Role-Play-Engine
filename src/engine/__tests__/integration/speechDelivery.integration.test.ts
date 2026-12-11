// Words are heard when they have been said — at the action's speechDueAt —
// not when the action ends, and never by the settlement. The Engine is a
// stub that starts what it is asked to and ends everything with no new
// result; the orchestrator, the clock and the delivery are real.

import { describe, expect, it } from "vitest";
import type { ActionCommand, Occurrence } from "../../actions/types.js";
import { createTickEngine } from "../../core/tickEngine.js";
import type { TickReport } from "../../core/types.js";
import type { RawTickResolution } from "../../resolution/worldDeltaSchema.js";
import { SubsystemRegistry } from "../../subsystem/registry.js";
import {
  makeIntegrationEngine,
  seedNpc,
  seedScene,
} from "./makeIntegrationEngine.js";

const START = "1985-07-08T19:00:00";

/** Starts every new command (an act with this duration in minutes; a say
 *  command with none — code clocks its words), ends every due action with no
 *  new result. */
function stubEngine(minutes?: number) {
  return (context: {
    actions: { newCommands: ActionCommand[] };
    trigger: { actionIds: string[] };
  }): RawTickResolution =>
    context.actions.newCommands.length > 0
      ? {
          starting: context.actions.newCommands.map((c) => ({
            actionId: `action_${c.commandId}`,
            ...(minutes !== undefined && !c.say
              ? { resolvedDurationSeconds: minutes * 60 }
              : {}),
          })),
          ending: [],
        }
      : {
          starting: [],
          ending: context.trigger.actionIds.map((actionId) => ({
            actionId,
            outcome: null,
          })),
        };
}

function world(minutes?: number) {
  const h = makeIntegrationEngine({
    initialTime: START,
    everySeconds: null,
    subsystemRegistry: new SubsystemRegistry(),
    resolveWith: stubEngine(minutes) as never,
  });
  seedScene(h.dgsm, "SCN_bar");
  seedNpc(h.dgsm, "anita", "SCN_bar");
  seedNpc(h.dgsm, "vance", "SCN_bar");
  const reports: TickReport[] = [];
  h.engine.on("tickCompleted", (r) => {
    reports.push(r);
  });
  return { ...h, reports };
}

/** Words alone (a say command), or — given what the actor does — an act
 *  whose words are said as it is done. */
const say = (
  actorId: string,
  utterance: string,
  description?: string
): ActionCommand => ({
  commandId: `c_${actorId}`,
  actorId,
  issuedAt: START,
  issuedSceneId: "SCN_bar",
  description: description ?? "I speak.",
  utterance,
  objectRefs: [],
  proposedDurationSeconds: 60,
  ...(description === undefined ? { say: true } : {}),
});

const wordsOf = (reports: TickReport[], actionId: string) =>
  reports.flatMap((r) =>
    r.occurrences
      .filter(
        (o: Occurrence) =>
          o.sourceActionIds.includes(actionId) &&
          o.facts.some((f) => f.type === "utterance")
      )
      .map((o) => ({ at: r.gameDateTime, occurrence: o }))
  );

async function runUntil(h: ReturnType<typeof world>, until: string) {
  for (let i = 0; i < 50 && h.dgsm.getGameDateTime() < until; i++) {
    await h.engine.tick();
  }
}

describe("words are heard when said", () => {
  it("the words of an action that does something land when it is done", async () => {
    const h = world(1);
    await h.engine.submitCommand(
      say("anita", "我先坐下了，你们聊。", "I pull out a chair and sit down.")
    );
    await h.engine.tick(); // the start and its onset, 19:00:01
    // She has only begun to sit: nothing said yet, and the next event is the
    // action's own end.
    expect(wordsOf(h.reports, "action_c_anita")).toHaveLength(0);
    expect(h.engine.peekNextEventAt()).toBe("1985-07-08T19:01:00");
    expect(h.engine.getAction("action_c_anita")?.wordsOnly).toBe(false);
    await runUntil(h, "1985-07-08T19:01:00");
    const delivered = wordsOf(h.reports, "action_c_anita");
    expect(delivered).toHaveLength(1);
    expect(delivered[0].at).toBe("1985-07-08T19:01:00");
    expect(delivered[0].occurrence.facts[0]).toMatchObject({
      type: "utterance",
      content: "我先坐下了，你们聊。",
    });
    expect(
      delivered[0].occurrence.perceivers.map((p) => p.characterId).sort()
    ).toEqual(["anita", "vance"]);
    // Said as she sat: the same step closes the action.
    expect(h.engine.getAction("action_c_anita")?.status).toBe("completed");
  });

  it("words are delivered once, never again at the action's end", async () => {
    const h = world(1);
    await h.engine.submitCommand(
      say("anita", "我先坐下了，你们聊。", "I wipe down the counter.")
    );
    await runUntil(h, "1985-07-08T19:01:00");
    expect(h.engine.getAction("action_c_anita")?.status).toBe("completed");
    expect(wordsOf(h.reports, "action_c_anita")).toHaveLength(1);
  });

  it("pure talk lasts as long as its words and ends when they land", async () => {
    const h = world();
    await h.engine.submitCommand(say("anita", "店里还有人吗？"));
    await runUntil(h, "1985-07-08T19:00:02");
    // 6 Han + 1 mark → 2 seconds; one step later the settlement closes it.
    expect(wordsOf(h.reports, "action_c_anita")).toHaveLength(1);
    expect(h.engine.getAction("action_c_anita")?.durationSeconds).toBe(2);
    expect(h.engine.getAction("action_c_anita")?.wordsOnly).toBe(true);
  });

  it("two characters speaking in the same second both reach each other once", async () => {
    const h = world();
    await h.engine.submitCommand(say("anita", "晚上好。"));
    await h.engine.submitCommand(say("vance", "晚上好。"));
    await runUntil(h, "1985-07-08T19:00:05");
    for (const [speaker, listener] of [
      ["anita", "vance"],
      ["vance", "anita"],
    ]) {
      const rows = wordsOf(h.reports, `action_c_${speaker}`);
      expect(rows).toHaveLength(1);
      expect(
        rows[0].occurrence.perceivers.filter((p) => p.characterId === listener)
      ).toHaveLength(1);
    }
  });

  it("a speaker cut off before the line is said never delivers it", async () => {
    const h = world();
    await h.engine.submitCommand(
      say(
        "anita",
        "店里还有人吗？我想问问今天的汤是什么，还有没有剩下的蛋挞可以带走。",
        "I call out across the room."
      )
    );
    await h.engine.tick(); // the start and its onset: 19:00:00 → :01
    // Shoved before the line is out: settled a second later, long before the
    // words would have landed.
    h.engine.requestInterruption("action_c_anita", "shoved off the stool");
    await runUntil(h, "1985-07-08T19:00:05");
    expect(
      h.reports
        .flatMap((r) => r.transitions)
        .some((t) => t.actionId === "action_c_anita" && t.to === "interrupted")
    ).toBe(true);
    expect(wordsOf(h.reports, "action_c_anita")).toHaveLength(0);
  });

  it("a saved speechDueAt still delivers after hydration", async () => {
    const h = world();
    await h.engine.submitCommand(say("anita", "我先坐下了，你们聊。"));
    await h.engine.tick(); // the start (and its onset), at 19:00:00 → :01
    expect(wordsOf(h.reports, "action_c_anita")).toHaveLength(0);
    const saved = JSON.parse(JSON.stringify(h.engine.serialize()));

    const restored = createTickEngine({
      dgsm: h.dgsm,
      subsystemRegistry: new SubsystemRegistry(),
      scriptedEvents: [],
      persistedState: saved,
      resolveTickFn: async (context) => {
        const { finalizeResolution } = await import(
          "../../resolution/worldDeltaValidator.js"
        );
        const finalized = finalizeResolution(
          stubEngine()(context as never),
          context
        );
        return {
          ok: true as const,
          resolution: finalized.resolution,
          movementInits: finalized.movementInits,
          checkInits: finalized.checkInits,
          codeToolInvocations: [],
        };
      },
    });
    const reports: TickReport[] = [];
    restored.on("tickCompleted", (r) => {
      reports.push(r);
    });
    await restored.tick();
    expect(reports[0].gameDateTime).toBe("1985-07-08T19:00:03");
    expect(wordsOf(reports, "action_c_anita")).toHaveLength(1);
  });
});
