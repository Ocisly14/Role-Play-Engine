// Controller routing: perceiver-listed occurrences reach exactly the listed
// NPCs, ended actors and characters whose wake has come join the decide()
// set, busy NPCs without occurrences are skipped, and subjective memories come from the
// rendered perception (event for the actor, witness for perceivers).

import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildSpeechOccurrence } from "../../engine/actions/speechOccurrences.js";
import type {
  EngineAction,
  Occurrence,
  OccurrencePerceiver,
} from "../../engine/actions/types.js";
import type { TickReport } from "../../engine/core/types.js";

const render = vi.fn();
const buildPerceivedBundle = vi.fn((..._args: unknown[]) => ({ bundle: true }));
vi.mock("../renderer/index.js", () => ({
  render: (...args: unknown[]) => render(...args),
  buildPerceivedBundle: (...args: unknown[]) => buildPerceivedBundle(...args),
}));

const { NpcActionController } = await import("../npcActionController.js");

function makeReport(overrides: Partial<TickReport> = {}): TickReport {
  return {
    gameDateTime: "1923-04-02T09:05:00",
    elapsedSeconds: 60,
    transitions: [],
    occurrences: [],
    commits: [],
    cancellations: [],
    featureEvents: [],
    stateChanges: [],
    damageReports: [],
    ...overrides,
  };
}

/** A bare id is a `full` perceiver; pass an object to grade one. */
function occurrence(
  perceivers: ReadonlyArray<string | OccurrencePerceiver>
): Occurrence {
  return {
    id: "occ_1",
    tickId: "t",
    sourceActionIds: ["action_1"],
    locationId: "SCN_1",
    facts: [
      {
        id: "occ_1#f0",
        type: "speech",
        content: "npc_1 asks about the harbor",
        entityRefs: [],
      },
    ],
    participants: [{ characterId: "npc_1", role: "actor" }],
    perceivers: perceivers.map((p) =>
      typeof p === "string"
        ? { characterId: p, sight: "clear", hearing: "clear" }
        : p
    ),
    signals: [{ factIds: ["occ_1#f0"], channel: "sound" }],
  };
}

function harness(
  opts: {
    liveActions?: EngineAction[];
    /** Scene per NPC; anyone unlisted stands in SCN_1. */
    positions?: Record<string, string>;
    /** Action ids the engine will stop at the next step's closing. */
    stopping?: Set<string>;
  } = {}
) {
  let tickHandler: ((r: TickReport) => Promise<void>) | undefined;
  const engine = {
    on: (ev: string, cb: (r: TickReport) => Promise<void>) => {
      if (ev === "tickCompleted") tickHandler = cb;
      return () => {};
    },
    getActorActions: (actorId: string) =>
      (opts.liveActions ?? []).filter((a) => a.command.actorId === actorId),
    getAction: (id: string) =>
      (opts.liveActions ?? []).find((a) => a.id === id),
    submitCommand: vi.fn(async () => ({
      accepted: true,
      actionId: "a",
      status: "queued",
    })),
    requestInterruption: vi.fn(),
    isInterruptionPending: (id: string) => opts.stopping?.has(id) ?? false,
    addEventSource: vi.fn(() => () => undefined),
  };
  const memoryAdds: Array<Record<string, unknown>> = [];
  const memory = {
    add: vi.fn(async (entry: Record<string, unknown>) => {
      memoryAdds.push(entry);
    }),
    findLatestByType: vi.fn(async () => undefined),
    // Memory is injected whole now — the controller reads everything the
    // character holds, not just today.
    getAllByTypes: vi.fn(async () => []),
    ensureMapMemories: vi.fn(async () => 0),
  };
  const npcs = ["npc_1", "npc_2", "npc_3"];
  const dgsm = {
    getState: () => ({
      npcCharacters: npcs.map((id) => ({ id, name: id })),
    }),
    isNpcAlive: () => true,
    getNpcProfile: (id: string) => ({
      id,
      name: id,
      status: { conditions: [] },
    }),
    getGameDateTime: () => "1923-04-02T09:05:00",
    getCharacterPosition: (id: string) => ({
      type: "scene",
      sceneId: opts.positions?.[id] ?? "SCN_1",
    }),
    resolveLocationId: (pos: { sceneId: string }) => pos.sceneId,
    getScene: (id: string) => ({ id, name: id === "SCN_1" ? "Study" : id }),
  };
  const decisions: string[] = [];
  const agent = {
    decideNext: vi.fn(async (ctx: { npcId: string }) => {
      decisions.push(ctx.npcId);
      return { tool: "continue" as const };
    }),
  };
  const controller = new NpcActionController({
    engine: engine as never,
    agent: agent as never,
    memory: memory as never,
    dgsm: dgsm as never,
    sessionId: "s1",
    moduleId: "mod_1",
    language: "en",
    decideConcurrency: 3,
  });
  return {
    fire: (r: TickReport) => {
      if (!tickHandler) throw new Error("tickCompleted handler not registered");
      return tickHandler(r);
    },
    controller,
    decisions,
    memoryAdds,
    agent,
  };
}

function liveAction(actorId: string): EngineAction {
  return {
    id: `action_${actorId}`,
    command: {
      commandId: `c_${actorId}`,
      actorId,
      issuedAt: "t",
      issuedSceneId: "SCN_1",
      description: "busy doing something",
      objectRefs: [],
      proposedDurationSeconds: 300,
    },
    status: "active",
    submittedAt: "t",
    progressSeconds: 60,
  };
}

describe("occurrence routing", () => {
  beforeEach(() => {
    render.mockReset();
    buildPerceivedBundle.mockClear();
    render.mockResolvedValue({ narrative: "Something happens." });
  });

  it("wakes exactly the listed perceivers and hands them their occurrences", async () => {
    // npc_3 is busy and NOT a perceiver — must be skipped.
    const h = harness({ liveActions: [liveAction("npc_3")] });
    await h.fire(makeReport({ occurrences: [occurrence(["npc_1", "npc_2"])] }));

    expect(h.decisions.sort()).toEqual(["npc_1", "npc_2"]);
    const bundleCalls = buildPerceivedBundle.mock.calls.map(
      (c) => c[0] as { npcId: string; occurrencesForNpc?: Occurrence[] }
    );
    for (const call of bundleCalls) {
      expect(call.occurrencesForNpc).toHaveLength(1);
    }
  });

  it("runs co-located NPC pipelines concurrently from the same tick", async () => {
    const h = harness();
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    render.mockImplementation(async ({ npcId }: { npcId: string }) => {
      started.push(npcId);
      await gate;
      return { narrative: "Something happens." };
    });

    const pending = h.fire(
      makeReport({ occurrences: [occurrence(["npc_1", "npc_2", "npc_3"])] })
    );
    await vi.waitFor(() => expect(started).toHaveLength(3));
    release();
    await pending;
  });

  it("runs the initial bootstrap with the same bounded concurrency", async () => {
    const h = harness();
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    render.mockImplementation(async ({ npcId }: { npcId: string }) => {
      started.push(npcId);
      await gate;
      return { narrative: "The room around me." };
    });

    const pending = h.controller.bootstrap();
    await vi.waitFor(() => expect(started).toHaveLength(3));
    release();
    await pending;
  });

  it("a perceiver graded `trace` is still woken, with the same shared row", async () => {
    // The grade is the renderer's business; routing asks only whether the
    // character is listed. One row object reaches every perceiver — the
    // Engine writes no per-viewer copies.
    const h = harness({ liveActions: [liveAction("npc_3")] });
    const occ = occurrence([
      "npc_1",
      { characterId: "npc_2", sight: "none", hearing: "faint" },
    ]);
    await h.fire(makeReport({ occurrences: [occ] }));

    expect(h.decisions.sort()).toEqual(["npc_1", "npc_2"]);
    const forNpc2 = buildPerceivedBundle.mock.calls
      .map((c) => c[0] as { npcId: string; occurrencesForNpc?: Occurrence[] })
      .find((c) => c.npcId === "npc_2");
    expect(forNpc2?.occurrencesForNpc?.[0]).toBe(occ);
  });

  it("a busy NPC listed as perceiver IS woken (chance to replace its action)", async () => {
    const h = harness({ liveActions: [liveAction("npc_3")] });
    await h.fire(makeReport({ occurrences: [occurrence(["npc_3"])] }));
    expect(h.decisions).toContain("npc_3");
  });

  it("delivers events during a wait, then wakes the ending actor without replaying those events", async () => {
    const actions = [
      liveAction("npc_1"),
      liveAction("npc_2"),
      liveAction("npc_3"),
    ];
    const h = harness({ liveActions: actions });
    const occ = occurrence(["npc_3"]);
    await h.fire(makeReport({ occurrences: [occ] }));
    const calls = () =>
      buildPerceivedBundle.mock.calls.map(
        (c) => c[0] as { npcId: string; occurrencesForNpc?: Occurrence[] }
      );
    expect(
      calls().filter((c) => c.npcId === "npc_3")[0].occurrencesForNpc
    ).toEqual([occ]);
    buildPerceivedBundle.mockClear();
    h.decisions.length = 0;
    actions[2].status = "completed"; // The engine applies transitions before reporting them.
    await h.fire(
      makeReport({
        gameDateTime: "1923-04-02T09:06:00",
        occurrences: [],
        transitions: [
          {
            actionId: "action_npc_3",
            actorId: "npc_3",
            from: "active",
            to: "completed",
            progressDeltaSeconds: 0,
          },
        ],
      })
    );
    expect(h.decisions).toEqual(["npc_3"]);
    expect(calls()).toHaveLength(1);
    expect(calls()[0].occurrencesForNpc).toBeUndefined();
  });

  it("an NPC whose interaction ended and got no answer decides when the grace runs out, with what reached them held", async () => {
    // npc_1 finished speaking to npc_2. npc_2 answers now; npc_1 waits for
    // the answer, and with none by then decides at the end of the grace.
    const said = {
      ...liveAction("npc_1"),
      status: "completed",
    } as EngineAction;
    const h = harness({ liveActions: [said, liveAction("npc_3")] });
    const spoke: Occurrence = {
      ...occurrence(["npc_1", "npc_2"]),
      sourceActionIds: ["action_npc_1"],
      participants: [
        { characterId: "npc_1", role: "actor" },
        { characterId: "npc_2", role: "target" },
      ],
    };
    await h.fire(
      makeReport({
        occurrences: [spoke],
        transitions: [
          {
            actionId: "action_npc_1",
            actorId: "npc_1",
            from: "active",
            to: "completed",
            progressDeltaSeconds: 60,
          },
        ],
      })
    );
    expect(h.decisions).toEqual(["npc_2"]);

    buildPerceivedBundle.mockClear();
    h.decisions.length = 0;
    // Five seconds on, nothing has reached them: still waiting.
    await h.fire(makeReport({ gameDateTime: "1923-04-02T09:05:05" }));
    expect(h.decisions).not.toContain("npc_1");
    // RESPONSE_GRACE_SECONDS (10) after the end: they decide.
    await h.fire(makeReport({ gameDateTime: "1923-04-02T09:05:10" }));
    expect(h.decisions).toContain("npc_1");
    const forNpc1 = buildPerceivedBundle.mock.calls
      .map((c) => c[0] as { npcId: string; occurrencesForNpc?: Occurrence[] })
      .find((c) => c.npcId === "npc_1");
    expect(forNpc1?.occurrencesForNpc).toEqual([spoke]);
  });

  it("the actor of an ended interaction decides at the answer, with what was held", async () => {
    const said = {
      ...liveAction("npc_1"),
      status: "completed",
    } as EngineAction;
    const h = harness({ liveActions: [said, liveAction("npc_3")] });
    const spoke: Occurrence = {
      ...occurrence(["npc_1", "npc_2"]),
      sourceActionIds: ["action_npc_1"],
      participants: [
        { characterId: "npc_1", role: "actor" },
        { characterId: "npc_2", role: "target" },
      ],
    };
    await h.fire(
      makeReport({
        occurrences: [spoke],
        transitions: [
          {
            actionId: "action_npc_1",
            actorId: "npc_1",
            from: "active",
            to: "completed",
            progressDeltaSeconds: 60,
          },
        ],
      })
    );
    expect(h.decisions).toEqual(["npc_2"]);

    buildPerceivedBundle.mockClear();
    h.decisions.length = 0;
    const answer: Occurrence = {
      ...occurrence(["npc_1", "npc_2"]),
      id: "occ_answer",
      sourceActionIds: ["action_npc_2"],
      participants: [
        { characterId: "npc_2", role: "actor" },
        { characterId: "npc_1", role: "target" },
      ],
    };
    await h.fire(
      makeReport({
        gameDateTime: "1923-04-02T09:05:04",
        occurrences: [answer],
      })
    );
    expect(h.decisions).toContain("npc_1");
    const forNpc1 = buildPerceivedBundle.mock.calls
      .map((c) => c[0] as { npcId: string; occurrencesForNpc?: Occurrence[] })
      .find((c) => c.npcId === "npc_1");
    expect(forNpc1?.occurrencesForNpc?.map((o) => o.id)).toEqual([
      "occ_1",
      "occ_answer",
    ]);
  });

  it("an idle character is woken IDLE_RECHECK_SECONDS after it last decided, not every step", async () => {
    const h = harness({ liveActions: [liveAction("npc_3")] });
    await h.controller.bootstrap(); // decides at 09:05:00
    h.decisions.length = 0;
    await h.fire(makeReport({ gameDateTime: "1923-04-02T09:05:30" }));
    expect(h.decisions).toEqual([]);
    await h.fire(makeReport({ gameDateTime: "1923-04-02T09:06:00" }));
    // npc_3 is busy: its own action's end wakes it, not a recheck.
    expect(h.decisions.sort()).toEqual(["npc_1", "npc_2"]);
  });

  it("a seventh decision inside one minute is held to the next whole minute", async () => {
    const h = harness({
      liveActions: [liveAction("npc_2"), liveAction("npc_3")],
    });
    for (let i = 0; i < 7; i++) {
      await h.fire(
        makeReport({
          gameDateTime: `1923-04-02T09:05:0${i}`,
          occurrences: [{ ...occurrence(["npc_1"]), id: `occ_${i}` }],
        })
      );
    }
    // dgsm's clock stands at 09:05:00, so every decision counts in the same
    // minute: the seventh is refused and held.
    expect(h.decisions.filter((id) => id === "npc_1")).toHaveLength(6);
    const wakes = h.controller.serializeWakeSchedule() as {
      wakes: Record<string, { at: string; deferred: boolean }>;
    };
    expect(wakes.wakes.npc_1).toEqual({
      at: "1923-04-02T09:06:00",
      deferred: true,
    });
  });

  it("an NPC whose action ended with no one to answer decides at once", async () => {
    const done = {
      ...liveAction("npc_1"),
      status: "completed",
    } as EngineAction;
    const h = harness({ liveActions: [done, liveAction("npc_3")] });
    await h.fire(
      makeReport({
        occurrences: [
          {
            ...occurrence(["npc_1"]),
            sourceActionIds: ["action_npc_1"],
          },
        ],
        transitions: [
          {
            actionId: "action_npc_1",
            actorId: "npc_1",
            from: "active",
            to: "completed",
            progressDeltaSeconds: 60,
          },
        ],
      })
    );
    expect(h.decisions).toContain("npc_1");
  });

  it("writes NO memory itself — the character records its own via writeMemory", async () => {
    // Perception is injected raw and fades; nothing is persisted on the
    // character's behalf, whether they merely perceived something or their
    // own action just ended.
    const h = harness({ liveActions: [liveAction("npc_3")] });
    await h.fire(
      makeReport({
        transitions: [
          {
            actionId: "action_npc_1",
            actorId: "npc_1",
            from: "active",
            to: "completed",
            progressDeltaSeconds: 180,
          },
        ],
        occurrences: [occurrence(["npc_1", "npc_2"])],
      })
    );

    expect(h.decisions.length).toBeGreaterThan(0);
    expect(h.memoryAdds).toEqual([]);
  });

  it("adapts FeatureEvents into occurrence-shaped wake-ups (migration shim)", async () => {
    const h = harness({ liveActions: [liveAction("npc_3")] });
    // impact-5 global event propagates to everyone via findAffectedCharacters.
    await h.fire(
      makeReport({
        featureEvents: [
          {
            type: "character.died",
            impact: 5,
            description: "npc_2 died",
            characterId: "npc_2",
          },
        ],
      })
    );
    // Every NPC (including the busy one) received an occurrence-form event.
    expect(h.decisions.length).toBeGreaterThan(0);
    const bundleCalls = buildPerceivedBundle.mock.calls.map(
      (c) => c[0] as { occurrencesForNpc?: Occurrence[] }
    );
    const withOcc = bundleCalls.filter(
      (c) => (c.occurrencesForNpc?.length ?? 0) > 0
    );
    expect(withOcc.length).toBeGreaterThan(0);
    expect(withOcc[0].occurrencesForNpc?.[0].facts[0].content).toBe(
      "npc_2 died"
    );
  });

  it("shim grades a co-located NPC `full` and a remote one `trace`", async () => {
    // npc_3 is in another scene; a global (impact 5) event still reaches
    // them, but only as a trace. npc_1 shares the room with the event's
    // character and gets it whole.
    const h = harness({ positions: { npc_3: "SCN_far" } });
    await h.fire(
      makeReport({
        featureEvents: [
          {
            type: "character.died",
            impact: 5,
            description: "npc_2 died",
            characterId: "npc_2",
            sceneId: "SCN_1",
          },
        ],
      })
    );
    const withOcc = buildPerceivedBundle.mock.calls
      .map((c) => c[0] as { npcId: string; occurrencesForNpc?: Occurrence[] })
      .filter((c) => (c.occurrencesForNpc?.length ?? 0) > 0);
    expect(withOcc.map((c) => c.npcId).sort()).toEqual(["npc_1", "npc_3"]);
    const perceivers = withOcc[0].occurrencesForNpc?.[0].perceivers ?? [];
    expect(perceivers).toContainEqual({
      characterId: "npc_1",
      sight: "clear",
      hearing: "clear",
    });
    expect(perceivers).toContainEqual({
      characterId: "npc_3",
      sight: "none",
      hearing: "faint",
    });
    // The shim has no middle grades to offer — that is the Engine's judgement.
    expect(
      perceivers.some((p) => p.sight === "partial" || p.hearing === "muffled")
    ).toBe(false);
  });
});

/** `actorId` is saying `words` to `targetId` (or to the room), started at
 *  09:05:00; the words land at `dueAt`. */
function speaking(
  actorId: string,
  targetId: string | undefined,
  dueAt: string
): EngineAction {
  const base = liveAction(actorId);
  return {
    ...base,
    command: {
      ...base.command,
      description: "says something",
      utterance: "A word with you.",
      objectRefs: targetId ? [{ kind: "character", id: targetId }] : [],
    },
    startedAt: "1923-04-02T09:05:00",
    speechDueAt: dueAt,
    wordsOnly: true,
  } as EngineAction;
}

function onsetOf(
  action: EngineAction,
  perceivers: ReadonlyArray<string>
): Occurrence {
  const id = `occ_onset_${action.id}`;
  const target = action.command.objectRefs.find((r) => r.kind === "character");
  return {
    id,
    tickId: "t",
    sourceActionIds: [action.id],
    locationId: "SCN_1",
    facts: [
      {
        id: `${id}#f0`,
        type: "onset",
        content: "says something",
        entityRefs: [],
      },
    ],
    participants: [
      { characterId: action.command.actorId, role: "actor" },
      ...(target ? [{ characterId: target.id, role: "target" as const }] : []),
    ],
    perceivers: perceivers.map((characterId) => ({
      characterId,
      sight: "clear",
      hearing: "clear",
    })),
    signals: [],
  };
}

function wordsOf(
  action: EngineAction,
  perceivers: ReadonlyArray<string>,
  at: string
): Occurrence {
  return buildSpeechOccurrence(
    action,
    perceivers.map((characterId) => ({
      characterId,
      sight: "clear",
      hearing: "clear",
    })),
    at
  );
}

function routedTo(npcId: string): string[] | undefined {
  return buildPerceivedBundle.mock.calls
    .map((c) => c[0] as { npcId: string; occurrencesForNpc?: Occurrence[] })
    .find((c) => c.npcId === npcId)
    ?.occurrencesForNpc?.map((o) => o.id);
}

describe("listening before answering", () => {
  beforeEach(() => {
    render.mockReset();
    buildPerceivedBundle.mockClear();
    render.mockResolvedValue({ narrative: "Something happens." });
  });

  it("a listener does not decide before the words addressed to them land", async () => {
    const line = speaking("npc_1", "npc_2", "1923-04-02T09:05:06");
    const h = harness({ liveActions: [line, liveAction("npc_3")] });
    const started = onsetOf(line, ["npc_2", "npc_3"]);
    await h.fire(
      makeReport({
        gameDateTime: "1923-04-02T09:05:01",
        occurrences: [started],
      })
    );
    // npc_3 saw npc_1 turn to npc_2 and may react; npc_2 listens.
    expect(h.decisions).toEqual(["npc_3"]);

    const glass: Occurrence = { ...occurrence(["npc_2"]), id: "occ_glass" };
    await h.fire(
      makeReport({ gameDateTime: "1923-04-02T09:05:03", occurrences: [glass] })
    );
    expect(h.decisions).not.toContain("npc_2");

    buildPerceivedBundle.mockClear();
    const words = wordsOf(line, ["npc_2", "npc_3"], "1923-04-02T09:05:06");
    await h.fire(
      makeReport({ gameDateTime: "1923-04-02T09:05:06", occurrences: [words] })
    );
    expect(h.decisions).toContain("npc_2");
    expect(routedTo("npc_2")).toEqual([started.id, "occ_glass", words.id]);
  });

  it("the speaker waiting for an answer keeps waiting while the answer is being said", async () => {
    const said = {
      ...liveAction("npc_1"),
      status: "completed",
    } as EngineAction;
    const answer = speaking("npc_2", "npc_1", "1923-04-02T09:05:41");
    const h = harness({ liveActions: [said, answer, liveAction("npc_3")] });
    const spoke: Occurrence = {
      ...occurrence(["npc_1", "npc_2"]),
      sourceActionIds: ["action_npc_1"],
      participants: [
        { characterId: "npc_1", role: "actor" },
        { characterId: "npc_2", role: "target" },
      ],
    };
    await h.fire(
      makeReport({
        occurrences: [spoke],
        transitions: [
          {
            actionId: "action_npc_1",
            actorId: "npc_1",
            from: "active",
            to: "completed",
            progressDeltaSeconds: 60,
          },
        ],
      })
    );
    expect(h.decisions).not.toContain("npc_1");

    // npc_2 starts a forty-second answer: npc_1 listens to it.
    await h.fire(
      makeReport({
        gameDateTime: "1923-04-02T09:05:01",
        occurrences: [onsetOf(answer, ["npc_1"])],
      })
    );
    // The grace (ten seconds) would have run out here.
    await h.fire(makeReport({ gameDateTime: "1923-04-02T09:05:10" }));
    await h.fire(makeReport({ gameDateTime: "1923-04-02T09:05:30" }));
    expect(h.decisions).not.toContain("npc_1");

    await h.fire(
      makeReport({
        gameDateTime: "1923-04-02T09:05:41",
        occurrences: [wordsOf(answer, ["npc_1"], "1923-04-02T09:05:41")],
      })
    );
    expect(h.decisions.filter((id) => id === "npc_1")).toHaveLength(1);
  });

  it("two speeches to the same listener: the listener decides when the later one lands", async () => {
    const first = speaking("npc_1", "npc_3", "1923-04-02T09:05:06");
    const second = speaking("npc_2", "npc_3", "1923-04-02T09:05:20");
    const h = harness({ liveActions: [first, second] });
    await h.fire(
      makeReport({
        gameDateTime: "1923-04-02T09:05:01",
        occurrences: [onsetOf(first, ["npc_3"]), onsetOf(second, ["npc_3"])],
      })
    );
    await h.fire(
      makeReport({
        gameDateTime: "1923-04-02T09:05:06",
        occurrences: [wordsOf(first, ["npc_3"], "1923-04-02T09:05:06")],
      })
    );
    expect(h.decisions).not.toContain("npc_3");
    await h.fire(
      makeReport({
        gameDateTime: "1923-04-02T09:05:20",
        occurrences: [wordsOf(second, ["npc_3"], "1923-04-02T09:05:20")],
      })
    );
    expect(h.decisions.filter((id) => id === "npc_3")).toHaveLength(1);
  });

  it("an interrupted speaker releases the listener in that step", async () => {
    const line = speaking("npc_1", "npc_2", "1923-04-02T09:05:30");
    const h = harness({ liveActions: [line, liveAction("npc_3")] });
    await h.fire(
      makeReport({
        gameDateTime: "1923-04-02T09:05:01",
        occurrences: [onsetOf(line, ["npc_2"])],
      })
    );
    expect(h.decisions).not.toContain("npc_2");
    line.status = "interrupted";
    await h.fire(
      makeReport({
        gameDateTime: "1923-04-02T09:05:05",
        transitions: [
          {
            actionId: line.id,
            actorId: "npc_1",
            from: "active",
            to: "interrupted",
            progressDeltaSeconds: 5,
          },
        ],
      })
    );
    expect(h.decisions).toContain("npc_2");
  });

  it("words said at the end of an action that does something hold nobody back", async () => {
    // npc_1 walks over to npc_2 and will speak once there: npc_2 may stand
    // up, turn, greet first — they are not made to wait two minutes.
    const walking = {
      ...speaking("npc_1", "npc_2", "1923-04-02T09:07:00"),
      wordsOnly: false,
    } as EngineAction;
    const h = harness({ liveActions: [walking, liveAction("npc_3")] });
    await h.fire(
      makeReport({
        gameDateTime: "1923-04-02T09:05:01",
        occurrences: [onsetOf(walking, ["npc_2"])],
      })
    );
    expect(h.decisions).toContain("npc_2");
  });

  it("a listener who is shoved decides at once", async () => {
    const line = speaking("npc_1", "npc_2", "1923-04-02T09:05:30");
    const h = harness({ liveActions: [line, liveAction("npc_3")] });
    await h.fire(
      makeReport({
        gameDateTime: "1923-04-02T09:05:01",
        occurrences: [onsetOf(line, ["npc_2"])],
      })
    );
    const shove: Occurrence = {
      ...occurrence(["npc_2"]),
      id: "occ_shove",
      sourceActionIds: ["action_npc_3"],
      participants: [
        { characterId: "npc_3", role: "actor" },
        { characterId: "npc_2", role: "directly_affected" },
      ],
    };
    await h.fire(
      makeReport({ gameDateTime: "1923-04-02T09:05:04", occurrences: [shove] })
    );
    expect(h.decisions).toContain("npc_2");
  });
});

describe("an action stopped or turned away from", () => {
  beforeEach(() => {
    render.mockReset();
    buildPerceivedBundle.mockClear();
    render.mockResolvedValue({ narrative: "Something happens." });
  });

  const seenBy = (npcId: string): string[][] =>
    buildPerceivedBundle.mock.calls
      .map((c) => c[0] as { npcId: string; occurrencesForNpc?: Occurrence[] })
      .filter((c) => c.npcId === npcId)
      .map((c) => (c.occurrencesForNpc ?? []).map((o) => o.id));

  function rowFrom(id: string, source: string, perceivers: string[]) {
    return {
      ...occurrence(perceivers),
      id,
      sourceActionIds: [source],
    };
  }

  it("someone whose action is about to be stopped decides once, on its ending, with what reached them meanwhile", async () => {
    const stopped = liveAction("npc_2");
    const stopping = new Set([stopped.id]);
    const h = harness({ liveActions: [stopped], stopping });

    await h.fire(
      makeReport({
        occurrences: [rowFrom("occ_a", "action_1", ["npc_1", "npc_2"])],
      })
    );
    expect(h.decisions).not.toContain("npc_2");

    stopping.clear();
    stopped.status = "interrupted";
    await h.fire(
      makeReport({
        transitions: [
          {
            actionId: stopped.id,
            actorId: "npc_2",
            from: "active",
            to: "interrupted",
            progressDeltaSeconds: 0,
          },
        ],
        occurrences: [rowFrom("occ_end", stopped.id, ["npc_2"])],
      })
    );
    expect(h.decisions.filter((id) => id === "npc_2")).toEqual(["npc_2"]);
    expect(seenBy("npc_2")).toEqual([["occ_a", "occ_end"]]);
  });

  it("a stop the engine could not settle releases them at once", async () => {
    const stopped = liveAction("npc_2");
    const stopping = new Set([stopped.id]);
    const h = harness({ liveActions: [stopped], stopping });

    await h.fire(
      makeReport({ occurrences: [rowFrom("occ_a", "action_1", ["npc_2"])] })
    );
    expect(h.decisions).not.toContain("npc_2");

    stopping.clear(); // still active: the closing was refused
    await h.fire(makeReport());
    expect(h.decisions.filter((id) => id === "npc_2")).toEqual(["npc_2"]);
    expect(seenBy("npc_2")).toEqual([["occ_a"]]);
  });

  it("what came of an action its actor turned away from does not wake them, and reaches them next time", async () => {
    const old = {
      ...liveAction("npc_2"),
      id: "action_old",
      status: "interrupted",
    } as EngineAction;
    const successor = {
      ...liveAction("npc_2"),
      id: "action_new",
      command: {
        ...liveAction("npc_2").command,
        commandId: "c_new",
        replacesActionId: "action_old",
      },
    } as EngineAction;
    const h = harness({ liveActions: [old, successor] });

    await h.fire(
      makeReport({
        transitions: [
          {
            actionId: "action_old",
            actorId: "npc_2",
            from: "active",
            to: "interrupted",
            progressDeltaSeconds: 0,
          },
        ],
        occurrences: [rowFrom("occ_old", "action_old", ["npc_1", "npc_2"])],
      })
    );
    // Everyone else perceives it as usual; its own actor is not woken.
    expect(h.decisions).not.toContain("npc_2");
    expect(seenBy("npc_1")[0]).toContain("occ_old");

    await h.fire(
      makeReport({ occurrences: [rowFrom("occ_next", "action_1", ["npc_2"])] })
    );
    expect(h.decisions.filter((id) => id === "npc_2")).toEqual(["npc_2"]);
    expect(seenBy("npc_2")).toEqual([["occ_old", "occ_next"]]);
  });
});
