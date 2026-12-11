import { describe, expect, it } from "vitest";
import type { EngineAction, Occurrence } from "../../actions/types.js";
import {
  OccurrenceHistory,
  sinceStartedRows,
  touches,
} from "../occurrenceHistory.js";

const T = (hms: string) => `1923-04-02T09:${hms}`;

const reaching: EngineAction = {
  id: "act_anna",
  command: {
    commandId: "c_anna",
    actorId: "anna",
    issuedAt: T("05:00"),
    issuedSceneId: "SCN_bar",
    description: "I hand the cup to Ben.",
    objectRefs: [
      { kind: "character", id: "ben" },
      { kind: "item", id: "ITEM_cup" },
    ],
    proposedDurationSeconds: 60,
  },
  status: "active",
  submittedAt: T("05:00"),
  startedAt: T("05:00"),
  progressSeconds: 0,
} as EngineAction;

function row(
  id: string,
  opts: {
    source?: string;
    actor?: string;
    refs?: Array<{ kind: "character" | "item" | "scene"; id: string }>;
    content?: string;
  }
): Occurrence {
  return {
    id,
    tickId: "t",
    sourceActionIds: opts.source ? [opts.source] : [],
    facts: [
      {
        id: `${id}#f0`,
        type: "action_result",
        content: opts.content ?? id,
        entityRefs: opts.refs ?? [],
      },
    ],
    participants: opts.actor
      ? [{ characterId: opts.actor, role: "actor" }]
      : [],
    perceivers: [],
    signals: [],
  } as Occurrence;
}

describe("OccurrenceHistory", () => {
  it("touching lists what happened to the action's named people since it started, oldest first", () => {
    const h = new OccurrenceHistory();
    h.record(T("05:03"), [
      row("ben_leaves", { source: "act_ben", actor: "ben" }),
    ]);
    h.record(T("05:04"), [
      row("cup_taken", {
        source: "act_carl",
        actor: "carl",
        refs: [{ kind: "item", id: "ITEM_cup" }],
      }),
      row("unrelated", { source: "act_dora", actor: "dora" }),
    ]);
    expect(
      h.touching(reaching, T("05:00"), 20).map((e) => e.occurrence.id)
    ).toEqual(["ben_leaves", "cup_taken"]);
  });

  it("touching leaves out the action's own occurrences and anything before startedAt", () => {
    const h = new OccurrenceHistory();
    h.record(T("04:59"), [row("earlier", { source: "act_ben", actor: "ben" })]);
    h.record(T("05:00"), [
      row("same_instant", { source: "act_ben", actor: "ben" }),
    ]);
    h.record(T("05:02"), [row("own", { source: "act_anna", actor: "anna" })]);
    expect(h.touching(reaching, T("05:00"), 20)).toEqual([]);
    expect(
      touches(reaching, row("own", { source: "act_anna", actor: "anna" }))
    ).toBe(false);
  });

  it("keeps only rows that touch a live action, and never an onset", () => {
    const h = new OccurrenceHistory();
    h.record(
      T("05:02"),
      [
        row("ben_leaves", { source: "act_ben", actor: "ben" }),
        row("elsewhere", { source: "act_dora", actor: "dora" }),
        {
          ...row("ben_begins", { source: "act_ben2", actor: "ben" }),
          facts: [
            { id: "f", type: "onset", content: "I stand up.", entityRefs: [] },
          ],
        } as Occurrence,
      ],
      [reaching]
    );
    expect(h.size).toBe(1);
    expect(
      h.touching(reaching, T("05:00"), 20).map((e) => e.occurrence.id)
    ).toEqual(["ben_leaves"]);
  });

  it("keeps only the most recent `limit` rows", () => {
    const h = new OccurrenceHistory();
    for (let i = 1; i <= 5; i++) {
      h.record(T(`05:0${i}`), [
        row(`r${i}`, { source: "act_ben", actor: "ben" }),
      ]);
    }
    expect(
      h.touching(reaching, T("05:00"), 2).map((e) => e.occurrence.id)
    ).toEqual(["r4", "r5"]);
  });

  it("prunes, and survives serialize/hydrate", () => {
    const h = new OccurrenceHistory();
    h.record(T("05:01"), [row("a", { actor: "ben" })]);
    h.record(T("05:03"), [row("b", { actor: "ben" })]);
    h.pruneBefore(T("05:02"));
    const back = OccurrenceHistory.hydrate(
      JSON.parse(JSON.stringify(h.serialize()))
    );
    expect(back.size).toBe(1);
    expect(OccurrenceHistory.hydrate("junk").size).toBe(0);
  });

  it("renders rows as time and fact text", () => {
    expect(
      sinceStartedRows([
        { at: T("05:03"), occurrence: row("x", { content: "Ben walks out." }) },
      ])
    ).toEqual([{ at: T("05:03"), facts: ["Ben walks out."] }]);
  });
});
