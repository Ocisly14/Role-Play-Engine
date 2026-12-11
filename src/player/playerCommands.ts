import { strangerName } from "../state/perceivableDirectory.js";
import type { DynamicNPCProfile } from "../state/types.js";

/** Player-facing handle -> what the player sees, for the four inputs. */
export interface MentionLabel {
  handle: string;
  label: string;
  kind: "character" | "item" | "scene";
}

export type PlayerInput =
  | { kind: "move"; to: string }
  | { kind: "say"; to: string[]; words: string; language?: string }
  | {
      kind: "act";
      target?: string;
      text: string;
      utterance?: string;
      skillId?: string;
      durationMinutes?: number;
    }
  | { kind: "sleep" };

export interface BuildInputDeps {
  labels: ReadonlyMap<string, MentionLabel>;
  nativeLanguages: readonly string[];
  language: "zh" | "en";
}

export type BuildInputResult =
  | { ok: true; rawArgs: Record<string, unknown>; unknownHandles: string[] }
  | { ok: false; reason: string };

/** `@[handle]` inside free action text. */
export const MENTION_TOKEN = /@\[([^\[\]\s]+)\]/g;

/** How an unknown character is named in the player's own interface and in
 *  a say command's description (`strangerName`). */
export function strangerLabel(
  profile: DynamicNPCProfile,
  language: "zh" | "en"
): string {
  return strangerName(profile, language);
}

/** The description of a `say` command, written by code: who is spoken to,
 *  and nothing else — the words are the whole act. Shared by the player's
 *  say input and an NPC's say tool. */
export function sayDescription(
  names: readonly string[],
  language: "zh" | "en"
): string {
  const zh = language === "zh";
  if (names.length === 0) return zh ? "我开口说话。" : "I speak.";
  const joined = names.join(zh ? "、" : ", ");
  return zh ? `我对${joined}说话。` : `I speak to ${joined}.`;
}

function ok(
  rawArgs: Record<string, unknown>,
  unknownHandles: string[] = []
): BuildInputResult {
  return { ok: true, rawArgs, unknownHandles };
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}

export function buildPlayerActArgs(
  input: PlayerInput,
  deps: BuildInputDeps
): BuildInputResult {
  const zh = deps.language === "zh";
  switch (input.kind) {
    case "move": {
      const target = deps.labels.get(input.to);
      if (!target) return { ok: false, reason: `unknown place: ${input.to}` };
      return ok({
        description: zh
          ? `我走向${target.label}。`
          : `I walk to ${target.label}.`,
        objectRefs: [{ id: input.to }],
      });
    }
    case "say": {
      const words = input.words.trim();
      if (!words) return { ok: false, reason: "empty words" };
      const handles = unique(input.to);
      const unknown = handles.filter((h) => !deps.labels.has(h));
      if (unknown.length > 0) {
        return { ok: false, reason: `unknown handle: ${unknown[0]}` };
      }
      const rawArgs: Record<string, unknown> = {
        description: sayDescription(
          handles.map((h) => deps.labels.get(h)?.label ?? h),
          deps.language
        ),
        objectRefs: handles.map((id) => ({ id })),
        utterance: words,
        say: true,
      };
      if (input.language && !deps.nativeLanguages.includes(input.language)) {
        rawArgs.skillId = "Languages";
        rawArgs.language = input.language;
      }
      return ok(rawArgs);
    }
    case "act": {
      const text = input.text.trim();
      const words = input.utterance?.trim();
      if (!text && !words) return { ok: false, reason: "empty action" };
      const target =
        input.target === undefined ? undefined : deps.labels.get(input.target);
      if (input.target !== undefined && (!target || target.kind === "scene")) {
        return { ok: false, reason: `unknown action target: ${input.target}` };
      }
      const refs: string[] = target ? [target.handle] : [];
      const unknownHandles: string[] = [];
      const action = text || (zh ? "我开口说话。" : "I speak.");
      const description = action.replace(
        MENTION_TOKEN,
        (whole, handle: string) => {
          const entry = deps.labels.get(handle);
          if (!entry) {
            unknownHandles.push(handle);
            return whole;
          }
          refs.push(handle);
          return entry.label;
        }
      );
      const rawArgs: Record<string, unknown> = {
        description: target
          ? `${description} (${zh ? "对象" : "target"}: ${target.label})`
          : description,
        objectRefs: unique(refs).map((id) => ({ id })),
        // The player's estimate, in the minutes the play page asks for. None
        // given, none put to the Engine.
        ...(input.durationMinutes !== undefined
          ? { proposedDurationSeconds: Math.round(input.durationMinutes * 60) }
          : {}),
      };
      if (words) rawArgs.utterance = words;
      // Words with nothing done: the same as saying them.
      if (words && !text && !input.skillId) rawArgs.say = true;
      if (input.skillId) rawArgs.skillId = input.skillId;
      return ok(rawArgs, unique(unknownHandles));
    }
    case "sleep":
      return ok({
        description: zh ? "我躺下睡觉。" : "I lie down to sleep.",
        objectRefs: [],
        sleep: true,
      });
  }
}
