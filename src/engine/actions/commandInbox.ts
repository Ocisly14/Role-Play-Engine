// src/engine/actions/commandInbox.ts
//
// Holding pen for ActionCommands between submit and their first tick
// resolution. Commands are immutable here — the SkillRollRecord attached at
// creation is the only roll that ever exists for the command; drain, retry
// and rehydration all reuse it.

import type { ActionCommand } from "./types.js";

export class CommandInbox {
  /** Pending commands in submit order, keyed by commandId. */
  private pending = new Map<string, ActionCommand>();

  has(commandId: string): boolean {
    return this.pending.has(commandId);
  }

  /** Add a command. Re-adding the same commandId is a no-op (idempotent). */
  add(command: ActionCommand): void {
    if (this.pending.has(command.commandId)) return;
    this.pending.set(command.commandId, command);
  }

  /** Remove and return, in submit order, every pending command that may
   *  start at `now` (no `notBefore`, or one not after `now`). */
  drain(now: string): ActionCommand[] {
    const drained: ActionCommand[] = [];
    for (const [id, command] of this.pending) {
      if (command.notBefore !== undefined && command.notBefore > now) continue;
      drained.push(command);
      this.pending.delete(id);
    }
    return drained;
  }

  /** When the next pending command may start: `now` when one may already,
   *  null when the inbox is empty. */
  earliestReady(now: string): string | null {
    let best: string | null = null;
    for (const command of this.pending.values()) {
      const at =
        command.notBefore !== undefined && command.notBefore > now
          ? command.notBefore
          : now;
      if (best === null || at < best) best = at;
    }
    return best;
  }

  peek(): ReadonlyArray<ActionCommand> {
    return [...this.pending.values()];
  }

  get size(): number {
    return this.pending.size;
  }

  serialize(): ActionCommand[] {
    return [...this.pending.values()];
  }

  rehydrate(commands: ActionCommand[]): void {
    this.pending.clear();
    for (const c of commands) this.pending.set(c.commandId, c);
  }
}
