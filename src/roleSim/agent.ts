// src/roleSim/agent.ts
//
// RoleSimAgent — the per-NPC behavior layer interface. Phase F implementation
// is `LLMRoleSimAgent` (llmAgent.ts), which runs an agent-loop using
// generateText + parseJsonResponse. Engine handles never appear in
// agent-facing types: the engine is the source of truth for in-flight state;
// controller queries it on demand instead of mirroring it.

import type { ActionObjectRef } from "../engine/actions/types.js";
import type { GameTime } from "../engine/core/types.js";
import type { NpcMemoryType } from "../memory/types.js";
import type { FriendNote, PlayerMode } from "../player/playerState.js";
import type { DynamicNPCProfile } from "../state/types.js";

export type RoleSimDecision =
  | {
      tool: "act";
      /** Structured intent (plan 2026-08-26 D2). Untrusted model output —
       *  the controller's commandBuilder validates and wraps it into a
       *  trusted ActionCommand. */
      description: string;
      objectRefs: ActionObjectRef[];
      proposedDurationSeconds: number;
      skillId?: string;
      language?: string;
      utterance?: string;
      replyNow?: string;
      /** Player character only: this act is going to sleep. Present only
       *  when the model set it to `true`; NPCs are never offered the field. */
      sleep?: boolean;
    }
  | {
      /** Nothing but words. The controller writes the command around them
       *  (`say: true`, a code-written description), so whether it is only
       *  talk is the command's kind, never inferred. Untrusted like `act`. */
      tool: "say";
      /** Handles of the people spoken to — tags from this tick's
       *  perception; empty for whoever is there. */
      to: string[];
      words: string;
      /** A learned tongue, when the words are said in one. */
      language?: string;
    }
  | { tool: "continue"; reason?: string; replyNow?: string }
  | {
      /** Player character in delegated mode only: ask the off-world player
       *  for advice. Terminal — the decision ends waiting for the answer. */
      tool: "askFriend";
      question: string;
    }
  | {
      tool: "writeMemory";
      type: NpcMemoryType;
      content?: string;
      targetId?: string;
    };

export interface RoleSimContext {
  npcId: string;
  currentTime: GameTime;
  npcProfile: DynamicNPCProfile;
  currentScene: string;
  /** Words just heard in a nearby manual exchange, eligible for a short
   *  reply within the same minute. */
  manualSpeech?: string;
  /** In-flight action, if any. Intent + progress + timing only — NO engine
   *  ids or runtime internals. When the agent decides `act` while
   *  currentAction is defined, the controller submits a replacement command
   *  (old action is interrupted at resolution time, never pre-cancelled). */
  currentAction?: {
    description: string;
    startedAt?: GameTime;
    progressSeconds?: number;
    /** Engine-decided total duration in seconds. */
    durationSeconds?: number;
  };
  /** The action that ended THIS minute, told to the character directly —
   *  not left for them to infer from the rendered paragraph. Without it a
   *  character whose action closed while the prose still showed them at it
   *  (a letter "read line by line, still open in her hands") took itself to
   *  be mid-task, chose `continue`, and was idle from then on. */
  justEnded?: {
    description: string;
    status: "completed" | "failed" | "interrupted" | "cancelled";
    /** The settlement's reason, when it gave one. */
    reason?: string;
  };
  /** Everything this character remembers, injected whole — there is no
   *  recall tool, so a memory absent from the prompt does not exist for
   *  them. Chronological order is applied by the formatter. */
  memories: ReadonlyArray<{
    /** Store row id — what the revise/retract path addresses. */
    id: string;
    /** The short name the character cites, minted when the memory was
     *  written and stored on the row. */
    handle: string;
    type: string;
    content: string;
    gameDateTime: string;
    /** Human-readable location name (resolved from sceneId), if known.
     *  Surfaced inline in the memory section to give spatial context. */
    location?: string;
  }>;
  /** Renderer-layer perception output (G1 / G6). One first-person citation-
   *  annotated paragraph that subsumes the prior `reviseTriggers` god-eye
   *  list — the agent reads what just happened from the rendered narrative,
   *  not from a parallel structured trigger list. */
  perception?: {
    narrative: string;
    /** Scene id it reached the character in. */
    location?: string;
  };
  /** Everything this NPC has perceived before this tick, in chronological
   *  order (oldest first) and uncapped — the current tick is in
   *  `perception.narrative`. Controller maintains the per-NPC log; only
   *  successful renders enter it. */
  recentPerceptions?: ReadonlyArray<{
    gameDateTime: GameTime;
    /** Scene id the character was in when it reached them. */
    location?: string;
    narrative: string;
  }>;
  /** Set on a retry pass: the intake rejected the agent's previous `act`
   *  command with this structured reason (invalid ref, bad duration, unknown
   *  skill, …). Rendered as factual feedback so the agent can re-decide. */
  rejectionFeedback?: string;
  /** Set only for the player's own character. Absent for every NPC, and an
   *  absent field leaves the prompt and the tool set exactly as they are. */
  player?: {
    mode: PlayerMode;
    /** Delegated: what the friend has said, oldest first. */
    friendLog?: ReadonlyArray<FriendNote>;
  };
}

export interface RoleSimAgent {
  decideNext(ctx: RoleSimContext): Promise<RoleSimDecision>;
}
