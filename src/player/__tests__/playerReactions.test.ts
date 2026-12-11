import { describe, expect, it } from "vitest";
import { buildSpeechOccurrence } from "../../engine/actions/speechOccurrences.js";
import type { EngineAction, Occurrence } from "../../engine/actions/types.js";
import { followThroughVerdict } from "../playerReactions.js";

const PLAYER = "pc_1";

const reply = {
  id: "act_vance",
  command: {
    commandId: "cmd_vance",
    actorId: "vance",
    issuedAt: "t",
    issuedSceneId: "SCN_bar",
    description: "I turn to the newcomer.",
    objectRefs: [{ kind: "character", id: PLAYER }],
    proposedDurationSeconds: 60,
  },
  status: "active",
  submittedAt: "t",
  progressSeconds: 0,
} as EngineAction;

function onset(perceivedBy: string): Occurrence {
  return {
    id: "occ_onset_act_vance",
    tickId: "t",
    sourceActionIds: ["act_vance"],
    locationId: "SCN_bar",
    facts: [
      {
        id: "occ_onset_act_vance#f0",
        type: "onset",
        content: "I turn to the newcomer.",
        entityRefs: [{ kind: "character", id: PLAYER }],
      },
    ],
    participants: [
      { characterId: "vance", role: "actor" },
      { characterId: PLAYER, role: "target" },
    ],
    perceivers: [
      { characterId: perceivedBy, sight: "clear", hearing: "clear" },
    ],
    signals: [],
  };
}

describe("followThroughVerdict", () => {
  it("an onset that names the player stops the follow-through", () => {
    expect(
      followThroughVerdict({
        playerId: PLAYER,
        report: { occurrences: [onset(PLAYER)] },
        hasLiveAction: true,
        quietSeconds: 0,
        getAction: (id) => (id === reply.id ? reply : undefined),
      })
    ).toBe("answered");
  });

  it("the player's follow-through stops when the answer lands, not when it starts", () => {
    const speaking = {
      ...reply,
      command: { ...reply.command, utterance: "What'll it be?" },
      speechDueAt: "1923-04-02T09:05:04",
    } as EngineAction;
    const getAction = (id: string) =>
      id === speaking.id ? speaking : undefined;
    // Vance starts saying it: not yet an answer.
    expect(
      followThroughVerdict({
        playerId: PLAYER,
        report: { occurrences: [onset(PLAYER)] },
        hasLiveAction: false,
        quietSeconds: 1,
        getAction,
      })
    ).toBe("hold");
    // The words land: that is the answer.
    const words = buildSpeechOccurrence(
      speaking,
      [{ characterId: PLAYER, sight: "clear", hearing: "clear" }],
      "1923-04-02T09:05:04"
    );
    expect(
      followThroughVerdict({
        playerId: PLAYER,
        report: { occurrences: [words] },
        hasLiveAction: false,
        quietSeconds: 4,
        getAction,
      })
    ).toBe("answered");
  });

  it("is quiet once the window has passed with nothing aimed at the player", () => {
    const base = {
      playerId: PLAYER,
      report: { occurrences: [] },
      hasLiveAction: false,
      getAction: () => undefined,
    };
    expect(followThroughVerdict({ ...base, quietSeconds: 299 })).toBe("hold");
    expect(followThroughVerdict({ ...base, quietSeconds: 300 })).toBe("quiet");
  });
});

describe("the player's dialogue and the speech row", () => {
  it("the player's waiting dialogue line completes from the new speech row", async () => {
    const { buildSpeechOccurrence } = await import(
      "../../engine/actions/speechOccurrences.js"
    );
    const { deliveredPlayerSpeech } = await import("../dialogue.js");
    const said = {
      ...reply,
      id: "act_player",
      command: {
        ...reply.command,
        commandId: "cmd_player",
        actorId: PLAYER,
        utterance: " 店里还有人吗？ ",
        objectRefs: [],
      },
    } as EngineAction;
    const row = buildSpeechOccurrence(
      said,
      [{ characterId: "vance", sight: "clear", hearing: "clear" }],
      "1985-07-08T19:00:02",
      "SCN_bar"
    );
    expect(
      deliveredPlayerSpeech(
        [row],
        {
          id: "act_player",
          words: "店里还有人吗？",
          status: "waiting",
        } as never,
        PLAYER
      )
    ).toEqual([row]);
  });
});
