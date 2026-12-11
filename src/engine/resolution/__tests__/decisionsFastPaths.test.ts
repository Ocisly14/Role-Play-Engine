import { describe, expect, it, vi } from "vitest";
import {
  type DecisionQuestion,
  type DecisionsTransport,
  setDecisionsTransport,
} from "../../../models/decisions.js";
import type { DynamicGameStateManager } from "../../../state/DynamicGameState.js";
import { type RoadNode, buildTopology } from "../../../state/topologyTypes.js";
import type { DynamicScene } from "../../../state/types.js";
import { placesAdjacent } from "../../actions/movementRuntime.js";
import {
  DURATION_BINS_SECONDS,
  decidePerceivers,
  decideSourcePerceivers,
  decideStarts,
  durationLabel,
  leanedCheckLevel,
  routeCandidates,
  rowSource,
  topGrade,
} from "../decisionsFastPaths.js";
import type { EngineResolutionContext } from "../types.js";
import { validateRawResolution } from "../worldDeltaValidator.js";

/** A hall with an open door to a kitchen, a study behind a concealed door
 *  off the kitchen, and a yard off the hall. */
function makeDgsm(): DynamicGameStateManager {
  const scene = (
    id: string,
    connections: Array<{ id: string; targetId: string; concealed?: boolean }>
  ) => ({ id, name: id, description: "", connections, items: [] });
  const scenes = new Map<string, unknown>([
    [
      "SCN_hall",
      scene("SCN_hall", [
        { id: "c.hall.kitchen", targetId: "SCN_kitchen" },
        { id: "c.hall.yard", targetId: "SCN_yard" },
      ]),
    ],
    [
      "SCN_kitchen",
      scene("SCN_kitchen", [
        { id: "c.kitchen.hall", targetId: "SCN_hall" },
        { id: "c.kitchen.study", targetId: "SCN_study", concealed: true },
      ]),
    ],
    ["SCN_study", scene("SCN_study", [])],
    [
      "SCN_yard",
      scene("SCN_yard", [{ id: "c.yard.hall", targetId: "SCN_hall" }]),
    ],
  ]);
  const roads = new Map<string, RoadNode>();
  return {
    getScene: (id: string) => scenes.get(id) ?? null,
    getTopology: () =>
      buildTopology(scenes as unknown as Map<string, DynamicScene>, roads),
  } as unknown as DynamicGameStateManager;
}

describe("DURATION_BINS_SECONDS", () => {
  it("has 47 bins in seconds, from five seconds to a week", () => {
    expect(DURATION_BINS_SECONDS).toHaveLength(47);
    expect(DURATION_BINS_SECONDS.slice(0, 4)).toEqual([5, 10, 20, 30]);
    expect(DURATION_BINS_SECONDS.slice(4, 12)).toEqual([
      60, 120, 180, 300, 600, 900, 1800, 3600,
    ]);
    expect(DURATION_BINS_SECONDS).toContain(86400);
    expect(DURATION_BINS_SECONDS.at(-1)).toBe(10080 * 60);
    expect([...DURATION_BINS_SECONDS].sort((a, b) => a - b)).toEqual([
      ...DURATION_BINS_SECONDS,
    ]);
    expect(new Set(DURATION_BINS_SECONDS).size).toBe(47);
  });

  it("labels bins in plain words", () => {
    expect(durationLabel(5)).toBe("5 s");
    expect(durationLabel(60)).toBe("1 min");
    expect(durationLabel(7200)).toBe("2 h");
    expect(durationLabel(3 * 86400)).toBe("3 day(s)");
  });
});

it("asks for timing but skips difficulty and opposition for a retired social skill", async () => {
  const transport = vi.fn<DecisionsTransport>(async (_url, { body }) => {
    const { questions } = JSON.parse(body) as {
      questions: DecisionQuestion[];
    };
    // An act carrying words: its duration is judged, nothing more.
    expect(questions.map((q) => q.name)).toEqual(["duration:action_probe"]);
    return {
      status: 200,
      json: async () => ({
        answers: [
          {
            type: "choice",
            name: "duration:action_probe",
            probabilities: [{ value: "60", probability: 0.99 }],
          },
        ],
      }),
    };
  });
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  setDecisionsTransport(transport);
  try {
    const context: EngineResolutionContext = {
      trigger: {
        triggers: [{ reason: "new_action", actionIds: ["action_probe"] }],
        actionIds: ["action_probe"],
      },
      tick: {
        tickId: "t",
        tickStartTime: "1923-04-02T09:00:00",
        durationSeconds: 60,
      },
      rules: {
        resolutionGuide: "src/engine/rules/world-action-resolution.md",
        outputSchemaVersion: 1,
        worldInvariants: [],
      },
      state: {
        graph: { places: [], edges: [] },
        blockedEdges: [],
        places: [],
        placeKinds: {},
        connectionIds: [],
        items: [],
        itemHolders: {},
        characters: [],
      },
      actions: {
        newCommands: [
          {
            commandId: "probe",
            actorId: "npc_1",
            issuedAt: "1923-04-02T09:00:00",
            issuedSceneId: "SCN_hall",
            description: "I ask him where he was last night.",
            utterance: "Where were you last night?",
            objectRefs: [{ kind: "character", id: "npc_2" }],
            proposedDurationSeconds: 60,
            declaredSkillId: "Social",
          },
        ],
        activeActions: [],
      },
      events: { objectiveWorldEvents: [], deterministicResults: [] },
    };
    const { rows } = await decideStarts(context, makeDgsm());
    expect(transport).toHaveBeenCalledTimes(1);
    expect(rows).toEqual([
      { actionId: "action_probe", resolvedDurationSeconds: 60 },
    ]);
  } finally {
    setDecisionsTransport(null);
    vi.unstubAllEnvs();
  }
});

describe("topGrade", () => {
  const ans = (p: Record<string, number>) => ({
    name: "x",
    type: "choice" as const,
    probabilities: p,
  });
  const SIGHT = ["none", "glimpse", "partial", "clear"] as const;
  const HEARING = ["none", "faint", "muffled", "clear"] as const;

  it("takes the most probable grade when Decisions is sure of it", () => {
    expect(topGrade(ans({ clear: 0.7, partial: 0.2 }), SIGHT)).toBe("clear");
    expect(topGrade(ans({ partial: 0.5, clear: 0.45 }), SIGHT)).toBe("partial");
    expect(topGrade(ans({ none: 0.63, faint: 0.33 }), HEARING)).toBe("none");
  });

  it("when unsure (top under 0.5), takes the clearer of the top two", () => {
    // trace 0302, 2026-12-05: someone on the next stool, a near-flat answer.
    expect(
      topGrade(
        ans({ none: 0.18, glimpse: 0.35, partial: 0.32, clear: 0.15 }),
        SIGHT
      )
    ).toBe("partial");
    expect(
      topGrade(ans({ none: 0.15, faint: 0.34, muffled: 0.31, clear: 0.2 }), HEARING)
    ).toBe("muffled");
    // Already the clearer of the two: kept.
    expect(topGrade(ans({ partial: 0.45, glimpse: 0.4 }), SIGHT)).toBe(
      "partial"
    );
    // Never further than the second most probable grade.
    expect(
      topGrade(ans({ none: 0.45, faint: 0.4, clear: 0.15 }), HEARING)
    ).toBe("faint");
  });

  it("no answer → none", () => {
    expect(topGrade(undefined, SIGHT)).toBe("none");
  });
});

describe("leanedCheckLevel", () => {
  const ans = (p: Record<string, number>) => ({
    name: "x",
    type: "choice" as const,
    probabilities: p,
  });

  it("takes the most probable level when the top two are apart", () => {
    expect(leanedCheckLevel(ans({ regular: 0.43, none: 0.27 }), 0.1)).toBe(
      "regular"
    );
    expect(leanedCheckLevel(ans({ none: 0.63, regular: 0.31 }), 0.1)).toBe(
      "none"
    );
  });

  it("a close call between no check and a bar takes the bar", () => {
    expect(leanedCheckLevel(ans({ none: 0.39, regular: 0.31 }), 0.1)).toBe(
      "regular"
    );
    expect(leanedCheckLevel(ans({ hard: 0.4, none: 0.35 }), 0.1)).toBe("hard");
  });

  it("a close call between two bars takes the lower", () => {
    expect(leanedCheckLevel(ans({ hard: 0.45, regular: 0.4 }), 0.1)).toBe(
      "regular"
    );
    expect(leanedCheckLevel(ans({ regular: 0.45, extreme: 0.4 }), 0.1)).toBe(
      "regular"
    );
  });

  it("no answer → null", () => {
    expect(leanedCheckLevel(undefined, 0.1)).toBeNull();
  });
});

describe("concealed passages and stated routes", () => {
  it("a concealed passage joins nothing without its grant", () => {
    const dgsm = makeDgsm();
    expect(placesAdjacent(dgsm, "SCN_kitchen", "SCN_study")).toBe(false);
    expect(
      placesAdjacent(dgsm, "SCN_kitchen", "SCN_study", "c.kitchen.study")
    ).toBe(true);
    expect(placesAdjacent(dgsm, "SCN_hall", "SCN_kitchen")).toBe(true);
  });

  it("routes are built only from the places the actor cited", () => {
    const dgsm = makeDgsm();
    // Cited the kitchen: one step.
    expect(routeCandidates(dgsm, "SCN_hall", ["SCN_kitchen"])).toEqual([
      ["SCN_kitchen"],
    ]);
    // Cited the study behind the concealed door: no candidate walks there.
    expect(
      routeCandidates(dgsm, "SCN_hall", ["SCN_kitchen", "SCN_study"])
    ).toEqual([["SCN_kitchen"]]);
    // Cited nothing: nothing to walk.
    expect(routeCandidates(dgsm, "SCN_hall", [])).toEqual([]);
  });

  it("offers the implied first step onto the way when the first cited place is one step further", () => {
    const dgsm = makeDgsm();
    const routes = routeCandidates(dgsm, "SCN_yard", ["SCN_kitchen"]);
    expect(routes).toContainEqual(["SCN_hall", "SCN_kitchen"]);
  });
});

describe("decideStarts reads the top answer, except for the check level", () => {
  /** A one-command start context in SCN_hall; the command declares `skill`
   *  when given. */
  function startContext(skill?: string): EngineResolutionContext {
    return {
      trigger: {
        triggers: [{ reason: "new_action", actionIds: ["action_c1"] }],
        actionIds: ["action_c1"],
      },
      tick: {
        tickId: "t",
        tickStartTime: "1923-04-02T09:00:00",
        durationSeconds: 60,
      },
      rules: {
        resolutionGuide: "x",
        outputSchemaVersion: 1,
        worldInvariants: [],
      },
      state: {
        graph: { places: [], edges: [] },
        blockedEdges: [],
        places: [],
        placeKinds: {},
        connectionIds: [],
        items: [],
        itemHolders: {},
        characters: [],
      },
      actions: {
        newCommands: [
          {
            commandId: "c1",
            actorId: "npc_1",
            issuedAt: "1923-04-02T09:00:00",
            issuedSceneId: "SCN_hall",
            description: "I count the till against the ledger.",
            objectRefs: [],
            proposedDurationSeconds: 600,
            ...(skill ? { declaredSkillId: skill } : {}),
          },
        ],
        activeActions: [],
      },
      events: { objectiveWorldEvents: [], deterministicResults: [] },
    } as unknown as EngineResolutionContext;
  }

  function answering(answers: unknown[]): DecisionsTransport {
    return async () => ({ status: 200, json: async () => ({ answers }) });
  }

  it("a spread duration still gives a row, at its most probable bin", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    setDecisionsTransport(
      answering([
        {
          type: "choice",
          name: "duration:action_c1",
          probabilities: [
            { value: "600", probability: 0.35 },
            { value: "300", probability: 0.17 },
            { value: "900", probability: 0.3 },
          ],
        },
      ])
    );
    try {
      const { rows } = await decideStarts(startContext(), makeDgsm());
      expect(rows).toEqual([
        { actionId: "action_c1", resolvedDurationSeconds: 600 },
      ]);
    } finally {
      setDecisionsTransport(null);
      vi.unstubAllEnvs();
    }
  });

  it("a close call between no check and a bar rolls the dice", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    setDecisionsTransport(
      answering([
        {
          type: "choice",
          name: "duration:action_c1",
          probabilities: [{ value: "600", probability: 0.9 }],
        },
        {
          type: "choice",
          name: "check:action_c1",
          probabilities: [
            { value: "none", probability: 0.39 },
            { value: "regular", probability: 0.31 },
            { value: "hard", probability: 0.23 },
          ],
        },
      ])
    );
    try {
      const { rows, decided } = await decideStarts(
        startContext("Knowledge & Craft"),
        makeDgsm()
      );
      expect(rows).toEqual([
        {
          actionId: "action_c1",
          resolvedDurationSeconds: 600,
          check: { requiredLevel: "regular" },
        },
      ]);
      expect(decided.has("action_c1")).toBe(true);
    } finally {
      setDecisionsTransport(null);
      vi.unstubAllEnvs();
    }
  });
});

describe("decideStarts: a say command is clocked by its words", () => {
  function talking(say: boolean): EngineResolutionContext {
    return {
      trigger: {
        triggers: [{ reason: "new_action", actionIds: ["action_c1"] }],
        actionIds: ["action_c1"],
      },
      tick: {
        tickId: "t",
        tickStartTime: "1923-04-02T09:00:00",
        durationSeconds: 0,
      },
      rules: {
        resolutionGuide: "x",
        outputSchemaVersion: 1,
        worldInvariants: [],
      },
      state: {
        graph: { places: [], edges: [] },
        blockedEdges: [],
        places: [],
        placeKinds: {},
        connectionIds: [],
        items: [],
        itemHolders: {},
        characters: [],
      },
      actions: {
        newCommands: [
          {
            commandId: "c1",
            actorId: "npc_1",
            issuedAt: "1923-04-02T09:00:00",
            issuedSceneId: "SCN_hall",
            description: say
              ? "I speak."
              : "I lean on the counter and call over to the man at the window table.",
            utterance: "店里还有人吗？",
            objectRefs: [],
            proposedDurationSeconds: 60,
            ...(say ? { say: true } : {}),
          },
        ],
        activeActions: [],
      },
      events: { objectiveWorldEvents: [], deterministicResults: [] },
    } as unknown as EngineResolutionContext;
  }

  async function run(say: boolean) {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    let asked: Array<{ name: string }> | undefined;
    setDecisionsTransport(async (_url, init) => {
      asked = (JSON.parse(init.body) as { questions: Array<{ name: string }> })
        .questions;
      return {
        status: 200,
        json: async () => ({
          answers: [
            {
              type: "choice",
              name: "duration:action_c1",
              probabilities: [{ value: "120", probability: 0.9 }],
            },
          ],
        }),
      };
    });
    try {
      const { rows } = await decideStarts(talking(say), makeDgsm());
      return { rows, asked };
    } finally {
      setDecisionsTransport(null);
      vi.unstubAllEnvs();
    }
  }

  it("a say command is decided without a request and carries no duration", async () => {
    const { rows, asked } = await run(true);
    // Nothing to ask: no duration, no departure, no opposition.
    expect(asked).toBeUndefined();
    expect(rows).toEqual([{ actionId: "action_c1" }]);
  });

  it("a say row passes the start gate", async () => {
    // The orchestrator validates the Decisions rows before it finalizes
    // them; one refused row sends the whole batch to the model.
    const { rows } = await run(true);
    expect(validateRawResolution({ starting: rows }, talking(true))).toEqual(
      []
    );
  });

  it("an act carrying words is never asked whether it is only talk — its duration is judged", async () => {
    const { rows, asked } = await run(false);
    expect(asked?.map((q) => q.name)).not.toContain("speechOnly:action_c1");
    expect(asked?.map((q) => q.name)).toContain("duration:action_c1");
    expect(rows).toEqual([
      { actionId: "action_c1", resolvedDurationSeconds: 120 },
    ]);
  });
});

describe("decideStarts asks whether an uncited action leaves the place", () => {
  /** "I push through the door into the kitchen", citing nothing, by an
   *  actor standing in SCN_hall. */
  function uncited(): EngineResolutionContext {
    return {
      trigger: {
        triggers: [{ reason: "new_action", actionIds: ["action_c1"] }],
        actionIds: ["action_c1"],
      },
      tick: {
        tickId: "t",
        tickStartTime: "1923-04-02T09:00:00",
        durationSeconds: 60,
      },
      rules: {
        resolutionGuide: "x",
        outputSchemaVersion: 1,
        worldInvariants: [],
      },
      state: {
        graph: { places: [], edges: [] },
        blockedEdges: [],
        places: [],
        placeKinds: {},
        connectionIds: [],
        items: [],
        itemHolders: {},
        characters: [
          {
            id: "npc_1",
            name: "npc_1",
            locationId: "SCN_hall",
            alive: true,
            conditions: [],
          },
        ],
      },
      events: { objectiveWorldEvents: [], deterministicResults: [] },
      actions: {
        newCommands: [
          {
            commandId: "c1",
            actorId: "npc_1",
            issuedAt: "1923-04-02T09:00:00",
            issuedSceneId: "SCN_hall",
            description: "I push through the swinging door into the kitchen.",
            objectRefs: [],
            proposedDurationSeconds: 60,
          },
        ],
        activeActions: [],
      },
    } as unknown as EngineResolutionContext;
  }

  function run(leaves: number) {
    const asked: string[] = [];
    const transport = vi.fn<DecisionsTransport>(async (_url, { body }) => {
      const { questions } = JSON.parse(body) as {
        questions: DecisionQuestion[];
      };
      asked.push(...questions.map((q) => q.name));
      return {
        status: 200,
        json: async () => ({
          answers: [
            {
              type: "predicate",
              name: "leaves:action_c1",
              probability: leaves,
            },
            {
              type: "choice",
              name: "duration:action_c1",
              probabilities: [{ value: "60", probability: 0.95 }],
            },
          ],
        }),
      };
    });
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    setDecisionsTransport(transport);
    return {
      asked,
      result: decideStarts(uncited(), makeDgsm()).finally(() => {
        setDecisionsTransport(null);
        vi.unstubAllEnvs();
      }),
    };
  }

  it("asks it in the same request as the duration — no call of its own", async () => {
    const { asked, result } = run(0.1);
    await result;
    expect(asked).toEqual(["leaves:action_c1", "duration:action_c1"]);
  });

  it("a likely departure gets no row and is reported to be refused", async () => {
    const { result } = run(0.9);
    const { rows, decided, uncitedDepartures } = await result;
    expect(rows).toEqual([]);
    expect(decided.size).toBe(0);
    expect([...uncitedDepartures]).toEqual(["action_c1"]);
  });

  it("an unlikely one starts as an ordinary action", async () => {
    const { result } = run(0.1);
    const { rows, uncitedDepartures } = await result;
    expect(rows).toEqual([
      { actionId: "action_c1", resolvedDurationSeconds: 60 },
    ]);
    expect(uncitedDepartures.size).toBe(0);
  });
});

describe("decideProcesses", () => {
  // The live answer shape (2026-11-20 grayhaven run): for a thing it judges
  // not changing, Decisions REFUSES the "how long until worth noticing"
  // question. That refusal used to fail the whole request as incomplete, so
  // a pot at P(changing)=0.91 was never recorded.
  it("records the changing thing though another item's duration was refused", async () => {
    vi.stubEnv("OPENAI_API_KEY", "k");
    setDecisionsTransport(async () => ({
      status: 200,
      json: async () => ({
        answers: [
          { type: "predicate", name: "changing:0", probability: 0.02 },
          { type: "refusal", name: "next:0" },
          { type: "predicate", name: "changing:1", probability: 0.91 },
          {
            type: "choice",
            name: "next:1",
            choice: "300",
            probabilities: [
              { value: "180", probability: 0.18 },
              { value: "300", probability: 0.26 },
              { value: "600", probability: 0.22 },
            ],
          },
        ],
      }),
    }));
    const { decideProcesses } = await import("../decisionsFastPaths.js");
    const judged = await decideProcesses({
      places: [{ id: "SCN_kitchen", name: "kitchen" }],
      candidates: [
        {
          itemId: "item.oven",
          name: "oven",
          holder: "scene:SCN_kitchen",
          changedBy: [],
        },
        {
          itemId: "item.pot",
          name: "pot",
          holder: "scene:SCN_kitchen",
          changedBy: ["set — turned the flame up"],
        },
      ],
      now: "1985-07-08T19:04:00",
    });
    setDecisionsTransport(null);
    vi.unstubAllEnvs();
    expect(judged?.get("item.oven")).toEqual({ changing: false, seconds: 0 });
    expect(judged?.get("item.pot")).toEqual({ changing: true, seconds: 180 });
  });
});

describe("perceivers questions name the row's source", () => {
  /** Vance under a booth table in the dining room, listening; Dolores at
   *  the stove in the kitchen. One row, Vance's, whose text is all about
   *  the kitchen. */
  function context(): EngineResolutionContext {
    return {
      trigger: {
        triggers: [{ reason: "due", actionIds: ["action_v"] }],
        actionIds: ["action_v"],
      },
      tick: {
        tickId: "t",
        tickStartTime: "1985-07-08T19:03:00",
        durationSeconds: 60,
      },
      rules: {
        resolutionGuide: "x",
        outputSchemaVersion: 1,
        worldInvariants: [],
      },
      state: {
        graph: { places: [], edges: [] },
        blockedEdges: [],
        places: [
          { id: "SCN_dining", kind: "scene", name: "堂座", setting: "" },
          { id: "SCN_kitchen", kind: "scene", name: "后厨", setting: "" },
        ],
        placeKinds: {},
        connectionIds: [],
        items: [],
        itemHolders: {},
        characters: [
          {
            id: "npc_vance",
            name: "Walter Vance",
            locationId: "SCN_dining",
            spot: "under the corner booth's table",
            alive: true,
            conditions: [],
          },
          {
            id: "npc_dolores",
            name: "Dolores Medeiros",
            locationId: "SCN_kitchen",
            spot: "at the stove",
            alive: true,
            conditions: [],
          },
        ],
      },
      actions: {
        newCommands: [],
        activeActions: [
          {
            id: "action_v",
            status: "active",
            command: {
              commandId: "v",
              actorId: "npc_vance",
              issuedAt: "1985-07-08T19:01:00",
              issuedSceneId: "SCN_dining",
              description: "I keep still and listen.",
              objectRefs: [],
              proposedDurationSeconds: 120,
            },
          },
        ],
      },
      processes: [
        {
          processId: "PROC_pot",
          itemId: "item.pot",
          itemName: "stew pot",
          placeId: "SCN_kitchen",
          holder: "scene:SCN_kitchen",
          untouchedSince: "1985-07-08T19:00:00",
          untouchedMinutes: 3,
        },
      ],
      events: { objectiveWorldEvents: [], deterministicResults: [] },
    } as unknown as EngineResolutionContext;
  }

  const row = {
    actionIds: ["action_v"],
    content: "Only the kitchen is heard: a lid on iron, a spoon on a rim.",
  };

  it("names an actor with their place and spot", () => {
    expect(rowSource(context(), row as never)).toEqual({
      trace:
        'Walter Vance (npc_vance) acting in 堂座 [SCN_dining], from "under the corner booth\'s table"',
      subject: "Walter Vance do it",
    });
  });

  it("names an unattended process by its thing and place", () => {
    expect(rowSource(context(), { actionIds: ["PROC_pot"] } as never)).toEqual({
      trace: "stew pot (item.pot) changing by itself in 后厨 [SCN_kitchen]",
      subject: "it",
    });
  });

  it("asks what the other person gets of the source, not of the row's text", async () => {
    const asked: DecisionQuestion[] = [];
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    setDecisionsTransport(async (_url, { body }) => {
      asked.push(
        ...(JSON.parse(body) as { questions: DecisionQuestion[] }).questions
      );
      return {
        status: 200,
        json: async () => ({
          answers: [
            {
              type: "choice",
              name: "sight:0:npc_dolores",
              probabilities: [{ value: "none", probability: 0.95 }],
            },
            {
              type: "choice",
              name: "hearing:0:npc_dolores",
              probabilities: [{ value: "none", probability: 0.95 }],
            },
          ],
        }),
      };
    });
    try {
      const out = await decidePerceivers(context(), [
        { ...row, perceivers: [] } as never,
      ]);
      expect(asked.map((q) => q.instructions)).toEqual([
        'Row 0 is the trace of Walter Vance (npc_vance) acting in 堂座 [SCN_dining], from "under the corner booth\'s table". npc_dolores is in 后厨 [SCN_kitchen], at "at the stove". From there, what do they get by seeing Walter Vance do it?',
        'Row 0 is the trace of Walter Vance (npc_vance) acting in 堂座 [SCN_dining], from "under the corner booth\'s table". npc_dolores is in 后厨 [SCN_kitchen], at "at the stove". From there, what do they get by hearing Walter Vance do it?',
      ]);
      // The actor is listed clear by code; the one who got nothing is not.
      expect(out?.[0].perceivers).toEqual([
        { characterId: "npc_vance", sight: "clear", hearing: "clear" },
      ]);
    } finally {
      setDecisionsTransport(null);
      vi.unstubAllEnvs();
    }
  });

  it("says of an onset that its actor has only begun, and is still where they stand", async () => {
    const asked: DecisionQuestion[] = [];
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    setDecisionsTransport(async (_url, { body }) => {
      asked.push(
        ...(JSON.parse(body) as { questions: DecisionQuestion[] }).questions
      );
      return { status: 200, json: async () => ({ answers: [] }) };
    });
    try {
      await decideSourcePerceivers(
        context(),
        [{ rowId: "onset_v", actionId: "action_v", words: false }],
        "Starting Actions"
      );
      expect(asked[0]?.instructions).toBe(
        'Row 0 is the trace of Walter Vance (npc_vance) acting in 堂座 [SCN_dining], from "under the corner booth\'s table", just beginning it — still there, wherever it is meant to end. npc_dolores is in 后厨 [SCN_kitchen], at "at the stove". From there, what do they get by seeing Walter Vance do it?'
      );
    } finally {
      setDecisionsTransport(null);
      vi.unstubAllEnvs();
    }
  });
});
