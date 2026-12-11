import { afterEach, describe, expect, it, vi } from "vitest";
import type { DynamicGameStateManager } from "../../../state/DynamicGameState.js";
import type { EngineAction, Occurrence } from "../../actions/types.js";
import {
  decidePremises,
  premiseCandidates,
  premiseMode,
} from "../premiseCheck.js";

function action(id: string, actorId: string, names: string[]): EngineAction {
  return {
    id,
    command: {
      commandId: `c_${id}`,
      actorId,
      issuedAt: "t",
      issuedSceneId: "SCN_bar",
      description: "I pull him out from under the table.",
      objectRefs: names.map((n) => ({ kind: "character", id: n })),
      proposedDurationSeconds: 300,
    },
    status: "active",
    submittedAt: "t",
    startedAt: "1985-07-08T19:00:00",
    progressSeconds: 0,
  } as EngineAction;
}

function row(
  id: string,
  source: string,
  actor: string,
  type = "action_result"
): Occurrence {
  return {
    id,
    tickId: "t",
    sourceActionIds: [source],
    facts: [
      { id: `${id}#f0`, type, content: `${actor} stands up.`, entityRefs: [] },
    ],
    participants: [{ characterId: actor, role: "actor" }],
    perceivers: [],
    signals: [],
  } as Occurrence;
}

describe("premiseCandidates", () => {
  it("an action naming someone whose own action just ended is a candidate; an onset alone is not", () => {
    const pulling = action("act_dolores", "dolores", ["vance"]);
    expect(
      premiseCandidates([pulling], [row("stood", "act_vance", "vance")]).map(
        (c) => c.action.id
      )
    ).toEqual(["act_dolores"]);
    expect(
      premiseCandidates([pulling], [row("o", "act_vance", "vance", "onset")])
    ).toEqual([]);
  });

  it("an action that ends this step is never a candidate", () => {
    const done = {
      ...action("act_dolores", "dolores", ["vance"]),
      status: "completed",
    } as EngineAction;
    expect(
      premiseCandidates([done], [row("stood", "act_vance", "vance")])
    ).toEqual([]);
  });
});

describe("premiseCandidates and the step's closings", () => {
  // Dolores turned from backing off to grabbing his wrist at 19:01:13. What
  // came of backing off is closed at that instant: it never counts against
  // the grab, which began then — only against what was already under way.
  const closedAt = "1985-07-08T19:01:13";
  const backedOff = row("backed", "act_backing_off", "dolores");

  it("a closing does not touch an action that began at its instant", () => {
    const grab = {
      ...action("act_grab", "dolores", ["vance"]),
      startedAt: closedAt,
    } as EngineAction;
    expect(
      premiseCandidates([grab], [], { at: closedAt, rows: [backedOff] })
    ).toEqual([]);
  });

  it("a closing touches what was under way before it", () => {
    const picking = {
      ...action("act_picking", "vance", ["dolores"]),
      startedAt: "1985-07-08T19:01:12",
    } as EngineAction;
    expect(
      premiseCandidates([picking], [], { at: closedAt, rows: [backedOff] }).map(
        (c) => c.touching.map((o) => o.id)
      )
    ).toEqual([["backed"]]);
  });

  it("rows after the closing touch an action that began at its instant", () => {
    const grab = {
      ...action("act_grab", "dolores", ["vance"]),
      startedAt: closedAt,
    } as EngineAction;
    expect(
      premiseCandidates([grab], [row("stood", "act_vance", "vance")], {
        at: closedAt,
        rows: [backedOff],
      }).map((c) => c.touching.map((o) => o.id))
    ).toEqual([["stood"]]);
  });
});

describe("decidePremises", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("a failed Decisions request interrupts nothing", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const dgsm = {
      getNpcProfile: (id: string) => ({ id, name: id }),
      getCharacterPosition: () => ({ type: "scene", sceneId: "SCN_bar" }),
      resolveLocationId: () => "SCN_bar",
      getScene: () => ({ name: "bar" }),
    } as unknown as DynamicGameStateManager;
    const pulling = action("act_dolores", "dolores", ["vance"]);
    expect(
      await decidePremises(dgsm, [
        { action: pulling, touching: [row("stood", "act_vance", "vance")] },
      ])
    ).toEqual([]);
  });

  it("is on unless switched off or to shadow", () => {
    expect(premiseMode({})).toBe("on");
    expect(premiseMode({ DECISIONS_PREMISE: "shadow" })).toBe("shadow");
    expect(premiseMode({ DECISIONS_PREMISE: "off" })).toBe("off");
  });
});
