// src/engine/core/tickOrchestrator.ts
//
// Step driver for the action engine. The world steps from event to event
// (`nextEvent.ts`), not by the minute. One step, in order:
//
//   1  drain the command inbox at the instant the actors decided on
//   2  (conditional) the START JUDGEMENT — the Engine's first function, one
//       session over that same instant: clock, bar and route for every new
//       command, committed as active from then; no commands → no call
//   2b the ONSETS — one row per action just begun, perceived by whoever is
//       there; a perceived onset ends the step a second on
//   3  advance the clock to the next event
//   4  advance deterministic movement runtimes (a walk that just started
//       takes its first step; blocked → interruption); spend the step on
//       every active action
//   4c the WORDS — every line said by now (`speechDueAt`) is delivered,
//       once, whatever its action goes on to do
//   5  collect settlement triggers (due / replacement / interrupted)
//   6  (conditional) the SETTLEMENT — the Engine's second function, one
//       session over the new instant; no triggers → no call
//   8  anchor subsystems + scripted events (unchanged relative order)
//   8c (conditional) the SPOT JUDGEMENT — where inside their place everyone
//       whose action ended now is; nobody ended → no call
//   11 single Applier flush (StateChanges + settlement WorldDeltas)
//   12 commit the settlement's lifecycle transitions, emit TickReport
//
// A command is judged the instant its actor decided it. Deciding takes no
// game time: the actor perceived the world at 09:00:00 and acted; the start
// judgement runs on that world before the clock moves, so `startedAt` is
// 09:00:00 and its clock runs from there.
//
// There is no queued-step activation, no plannedOutcome commit, no cancel
// re-resolve: replacement and interruption are settled by the Engine on the
// same snapshot as everything else that ends.

import type { DynamicGameStateManager } from "../../state/DynamicGameState.js";
import {
  addSeconds,
  diffDays,
  diffSeconds,
  earlierOf,
  timePart,
} from "../../state/gameClock.js";
import { charactersAtSameLocation } from "../../state/perceivedLocation.js";
import type { CharacterPosition } from "../../state/topologyTypes.js";
import type { ActionStore } from "../actions/actionStore.js";
import { actionIdForCommand } from "../actions/actionStore.js";
import { resolveCheck } from "../actions/adjudication/skillAdjudicator.js";
import type { CommandInbox } from "../actions/commandInbox.js";
import {
  advanceMovement,
  getMovementRuntime,
  initMovementRuntime,
  secondsToNextStepBoundary,
} from "../actions/movementRuntime.js";
import { buildOnsetOccurrences } from "../actions/onsetOccurrences.js";
import { resolveSkillValue, rollSkill } from "../actions/skillRollService.js";
import {
  buildSpeechOccurrence,
  speechOccurrenceId,
} from "../actions/speechOccurrences.js";
import { speechSeconds } from "../actions/speechTime.js";
import type {
  ActionCommand,
  ActionTransition,
  EngineAction,
  Occurrence,
  OccurrencePerceiver,
} from "../actions/types.js";
import {
  MAX_UNATTENDED_CHECKS,
  type UnattendedProcess,
  dropProcess,
  dueProcesses,
  getProcess,
  isDueOnItsOwn,
  isProcessId,
  itemWhereabouts,
  itemsAtPlaces,
  listProcesses,
  markChecked,
  markNeedsJudgement,
  nextProcessRecord,
  putProcess,
  relevantPlaceIds,
} from "../processes/unattendedProcesses.js";
import { buildEngineResolutionContext } from "../resolution/contextBuilder.js";
import {
  decideProcesses,
  decideSourcePerceivers,
  decideStarts,
} from "../resolution/decisionsFastPaths.js";
import type { ProcessCandidateInput } from "../resolution/decisionsInputs.js";
import {
  type DecidePremisesFn,
  decidePremises,
  premiseCandidates,
  premiseMode,
} from "../resolution/premiseCheck.js";
import type {
  ObjectiveWorldEvent,
  ResolutionTrigger,
  WorldActionEngineResult,
} from "../resolution/types.js";
import type { EngineResolutionContext } from "../resolution/types.js";
import {
  type WorldActionEngineDeps,
  resolveTick,
} from "../resolution/worldActionEngine.js";
import type { RawActionStart } from "../resolution/worldDeltaSchema.js";
import {
  finalizeResolution,
  isSpent,
  validateRawResolution,
} from "../resolution/worldDeltaValidator.js";
import { catalogSkillName } from "../rules/skillCatalog.js";
import {
  effectiveSkillValue,
  getCharacterConditionPenalties,
} from "../shared/characterConditionPenalties.js";
import { fastPathMode, recordShadow } from "../shared/fastPath.js";
import {
  type SelectMovedFn,
  type SpotAction,
  type SpotCandidate,
  type SpotJudgeFn,
  type SpotRequest,
  judgeSpots,
  selectMoved,
  spotChanges,
  spotJudgementOn,
} from "../spot/spotJudgement.js";
import type { SubsystemRegistry } from "../subsystem/registry.js";
import type { AnchorSubsystem } from "../subsystem/types.js";
import {
  WEATHER_TRANSITION_EVENT,
  type WeatherRegionState,
  type WeatherTransitionEventData,
} from "../subsystem/weather.js";
import type { CodeToolRegistry } from "../tools/codeTool.js";
import { type WeatherJudgeFn, judgeWeather } from "../weather/weatherEngine.js";
import {
  EMPTY_WEATHER_JUDGEMENT,
  buildWeatherJudgementRequest,
  weatherJudgementChanges,
} from "../weather/weatherJudgement.js";
import type { Applier } from "./applier.js";
import {
  implicitRegionIds,
  makeDGSMFeatureReadContext,
} from "./featureReadContext.js";
import {
  type EventSource,
  MIN_STEP_SECONDS,
  type NextEvent,
  nextEventAt,
} from "./nextEvent.js";
import {
  type OccurrenceHistory,
  SINCE_STARTED_MAX_ROWS,
  sinceStartedRows,
} from "./occurrenceHistory.js";
import type { ScriptedEventRunner } from "./scriptedEventRunner.js";
import type {
  CharacterAction,
  GameTime,
  StateChange,
  TickReport,
} from "./types.js";

let warnedProcessesShadow = false;
/** DECISIONS_PROCESSES has no LLM answer to shadow: `shadow` runs as `on`
 *  (design 2026-11-20 §5.6) — every record is logged when DECISIONS_SHADOW_LOG
 *  is set either way. */
function processesMode(): "on" | "off" {
  const mode = fastPathMode("DECISIONS_PROCESSES");
  if (mode === "shadow" && !warnedProcessesShadow) {
    warnedProcessesShadow = true;
    console.warn(
      "[TickOrchestrator] DECISIONS_PROCESSES=shadow runs as on: there is no model answer to compare a process record with"
    );
  }
  return mode === "off" ? "off" : "on";
}

export type ResolveTickFn = (
  context: EngineResolutionContext,
  deps: WorldActionEngineDeps
) => Promise<WorldActionEngineResult>;

export interface OrchestratorDeps {
  dgsm: DynamicGameStateManager;
  applier: Applier;
  scriptedEventRunner: ScriptedEventRunner;
  subsystemRegistry: SubsystemRegistry;
  inbox: CommandInbox;
  actionStore: ActionStore;
  codeTools: CodeToolRegistry;
  /** Injectable for tests; defaults to the real World Action Engine. */
  resolveTickFn?: ResolveTickFn;
  /** Injectable for tests; defaults to the real weather engine. */
  weatherJudgeFn?: WeatherJudgeFn;
  /** Language every Engine session composes its prose in. Default English. */
  narrationLanguage?: string;
  /** Injectable for tests; defaults to the Decisions start judgement. */
  decideStartsFn?: typeof decideStarts;
  /** Injectable for tests; defaults to the Decisions process question. */
  decideProcessesFn?: typeof decideProcesses;
  /** Injectable for tests; defaults to the Decisions "did they move" gate. */
  selectMovedFn?: SelectMovedFn;
  /** Injectable for tests; defaults to the spot judgement model call. */
  judgeSpotsFn?: SpotJudgeFn;
  /** Injectable for tests; defaults to the Decisions perceivers of a source
   *  (an onset, a line being said). */
  decideSourcePerceiversFn?: typeof decideSourcePerceivers;
  /** Every step's occurrences, kept while an action that began before them
   *  is live: a settlement is shown what touched each action since it
   *  started. Absent in tests that do not care. */
  history?: OccurrenceHistory;
  /** Injectable for tests; defaults to the Decisions premise check. */
  decidePremisesFn?: DecidePremisesFn;
}

interface PendingInterruption {
  actionId: string;
  reason: string;
}

/** What Phase 1b closed: the settlement, its transitions and rows, and what
 *  its own flush applied. Empty when nothing was cut short. */
interface Closing {
  settlement?: WorldActionEngineResult & { ok: true };
  transitions: ActionTransition[];
  occurrences: Occurrence[];
  applied?: ReturnType<Applier["flush"]>;
}

/** A command the start judgement could not take goes back on the inbox and
 *  is not an event again until this many seconds later — otherwise the
 *  clock would step a second at a time, asking the model each step. */
export const REQUEUE_DELAY_SECONDS = 60;

export class TickOrchestrator {
  private pendingInterruptions: PendingInterruption[] = [];
  /** Actions their actor turned away from whose closing was refused or put
   *  off by a refused settlement: closed at the next closing that runs. */
  private pendingReplacements: string[] = [];
  /** After a rejected settlement, nothing is settled again before this
   *  instant: what stayed due is retried REQUEUE_DELAY_SECONDS later, not
   *  every second (each try can spend MAX_PROVIDER_CALLS calls). */
  private settlementRetryAt: GameTime | null = null;
  /** Sources outside the engine that say when the world next needs a step
   *  (the controller's character wakes). */
  private externalSources: EventSource[] = [];
  private tickCounter = 0;
  private activeAnchorInstances = new Set<string>();
  private anchorInstancesRehydrated = false;

  constructor(private deps: OrchestratorDeps) {}

  /** External interruption signal (e.g. actor died mid-action). The action
   *  is resolved — not silently dropped — on the next tick. */
  requestInterruption(actionId: string, reason: string): void {
    this.pendingInterruptions.push({ actionId, reason });
  }

  /** Whether this action is to be stopped at the next step's closing: an
   *  interruption is waiting for it and no refused settlement is holding
   *  closings back. Its actor decides once the ending is told. */
  isInterruptionPending(actionId: string): boolean {
    const retryAt = this.settlementRetryAt;
    if (retryAt !== null && this.deps.dgsm.getGameDateTime() < retryAt) {
      return false;
    }
    return (
      this.deps.actionStore.get(actionId)?.status === "active" &&
      this.pendingInterruptions.some((p) => p.actionId === actionId)
    );
  }

  addEventSource(source: EventSource): () => void {
    this.externalSources.push(source);
    return () => {
      this.externalSources = this.externalSources.filter((s) => s !== source);
    };
  }

  /** Everything inside the engine that changes by itself, as event sources.
   *  Each reads the state as it stands; nothing is cached. */
  private engineSources(): EventSource[] {
    const { dgsm, actionStore, inbox, scriptedEventRunner, subsystemRegistry } =
      this.deps;
    const earliest = (times: Array<GameTime | null | undefined>) => {
      let best: GameTime | null = null;
      for (const t of times) {
        if (t === undefined) return undefined;
        if (t !== null && (best === null || t < best)) best = t;
      }
      return best;
    };
    // While a rejected settlement waits for its retry, what is already due
    // (a past end, a pending interruption, an overdue process) is next due
    // at the retry; what falls due later is an event as usual.
    const settleable = (now: GameTime, t: GameTime | null | undefined) =>
      t !== null &&
      t !== undefined &&
      this.settlementRetryAt !== null &&
      t <= now &&
      this.settlementRetryAt > now
        ? this.settlementRetryAt
        : t;
    return [
      {
        name: "actions",
        nextAt: (now) =>
          earliest(
            actionStore.liveActions().flatMap((a) => {
              if (a.status !== "active" || !a.startedAt) return [];
              const out: GameTime[] = [];
              if (a.durationSeconds !== undefined) {
                const end = settleable(
                  now,
                  addSeconds(a.startedAt, a.durationSeconds)
                );
                if (end) out.push(end);
              }
              if (a.speechDueAt !== undefined && !a.speechDelivered) {
                out.push(a.speechDueAt);
              }
              return out;
            })
          ),
      },
      {
        name: "movement",
        nextAt: (now) =>
          earliest(
            actionStore.liveActions().flatMap((a) => {
              if (a.status !== "active") return [];
              const movement = getMovementRuntime(a);
              return movement
                ? [addSeconds(now, secondsToNextStepBoundary(movement))]
                : [];
            })
          ),
      },
      { name: "inbox", nextAt: (now) => inbox.earliestReady(now) },
      {
        name: "interruptions",
        nextAt: (now) =>
          this.pendingInterruptions.some(
            (p) => actionStore.get(p.actionId)?.status === "active"
          ) ||
          this.pendingReplacements.some(
            (id) => actionStore.get(id)?.status === "active"
          )
            ? settleable(now, now)
            : null,
      },
      {
        name: "processes",
        nextAt: (now) =>
          processesMode() === "on"
            ? earliest(
                listProcesses(dgsm).map((p) =>
                  p.needsJudgement
                    ? addSeconds(now, 60)
                    : settleable(now, p.dueAt)
                )
              )
            : null,
      },
      {
        name: "scripted",
        nextAt: (now) => scriptedEventRunner.nextCheckAt(dgsm, now),
      },
      {
        name: "subsystems",
        nextAt: () => {
          this.rehydrateAnchorInstancesFromDGSM(subsystemRegistry);
          const times: Array<GameTime | null | undefined> = [];
          for (const sub of subsystemRegistry.getAnchorSubsystems()) {
            const ctx = makeDGSMFeatureReadContext(dgsm, {
              callerFeatureId: sub.id,
              callerScope: sub.anchorKind,
            });
            for (const anchorId of this.anchorIdsFor(sub.anchorKind)) {
              // An instance not yet alive may be about to spawn: a subsystem
              // that cannot say when gets the default minute.
              if (!this.activeAnchorInstances.has(`${sub.id}:${anchorId}`)) {
                times.push(sub.shouldExist(anchorId, ctx) ? undefined : null);
                continue;
              }
              times.push(sub.nextChangeAt?.(anchorId, ctx));
            }
          }
          return earliest(times);
        },
      },
    ];
  }

  /** When the world next changes, asked of everything that changes by
   *  itself. Read-only: callers may peek as often as they like. */
  nextEvent(now: GameTime = this.deps.dgsm.getGameDateTime()): NextEvent {
    return nextEventAt(now, [...this.engineSources(), ...this.externalSources]);
  }

  async tick(): Promise<TickReport> {
    const { dgsm, applier, scriptedEventRunner, subsystemRegistry } = this.deps;
    this.tickCounter += 1;
    const resolveFn = this.deps.resolveTickFn ?? resolveTick;
    const engineDeps: WorldActionEngineDeps = {
      dgsm,
      codeTools: this.deps.codeTools,
    };

    // Phase 1 — drain the inbox at the clock the actors decided on. The
    // world still stands at the minute they perceived; nothing has moved.
    const decidedAt = dgsm.getGameDateTime();
    const drained = this.deps.inbox.drain(decidedAt);
    const newCommands: ActionCommand[] = [];
    const preTransitions: ActionTransition[] = [];
    for (const command of drained) {
      if (!dgsm.isNpcAlive(command.actorId)) {
        const action = this.deps.actionStore.getByCommandId(command.commandId);
        if (action) {
          action.status = "failed";
          preTransitions.push({
            actionId: action.id,
            actorId: command.actorId,
            from: "queued",
            to: "failed",
            progressDeltaSeconds: 0,
            reason: "actor is dead",
          });
        }
        continue;
      }
      newCommands.push(command);
    }

    // Phase 1b — CLOSINGS. What its actor turned away from, and what was
    // stopped before this step, ends here: at the instant the successor was
    // decided, before it starts, so the start judgement sees the world the
    // old action left and nothing the old action did is "since" the new one.
    const closing = await this.closeCutShort(
      decidedAt,
      newCommands,
      resolveFn,
      engineDeps
    );

    // Phase 2 — the START JUDGEMENT: the Engine's first function, one
    // session over the world at `decidedAt`. It sets each new action's
    // clock, bar and route, and the action is committed as active from THIS
    // minute — `startedAt` is the minute the actor decided, not a minute
    // later — so the clock that advances next spends its first minute on it.
    // No new command → no session, no model call.
    const startTransitions: ActionTransition[] = [];
    if (newCommands.length > 0) {
      const startContext = (commands: ActionCommand[]) =>
        buildEngineResolutionContext({
          dgsm,
          tickId: `tick_${this.tickCounter}_${decidedAt}_start`,
          tickStartTime: decidedAt,
          durationSeconds: 0,
          triggers: [
            {
              actionIds: commands.map((c) => actionIdForCommand(c.commandId)),
              reason: "new_action",
            },
          ],
          newCommands: commands,
          activeActions: this.activeActions(),
          objectiveWorldEvents: [],
          narrationLanguage: this.deps.narrationLanguage,
        });

      // Phase 2a — DECISIONS_STARTS (design §6.2). Commands whose every start
      // field the Decisions API answers with confidence get their rows from
      // it, checked by the same gate as a model's; the rest go to the model.
      let llmCommands = newCommands;
      let shadowRows: RawActionStart[] = [];
      const startsMode = fastPathMode("DECISIONS_STARTS");
      if (startsMode !== "off") {
        const decided = await (this.deps.decideStartsFn ?? decideStarts)(
          startContext(newCommands),
          dgsm
        );
        if (startsMode === "on" && decided.uncitedDepartures.size > 0) {
          for (const command of newCommands) {
            const id = actionIdForCommand(command.commandId);
            if (!decided.uncitedDepartures.has(id)) continue;
            const refused = this.refuseUncitedDeparture(command, decidedAt);
            if (refused) startTransitions.push(refused);
          }
          llmCommands = llmCommands.filter(
            (c) =>
              !decided.uncitedDepartures.has(actionIdForCommand(c.commandId))
          );
        }
        if (startsMode === "shadow") {
          shadowRows = decided.rows;
        } else if (decided.rows.length > 0) {
          const subset = newCommands.filter((c) =>
            decided.decided.has(actionIdForCommand(c.commandId))
          );
          const subContext = startContext(subset);
          const raw = { starting: decided.rows };
          const errors = validateRawResolution(raw, subContext);
          if (errors.length === 0) {
            const finalized = finalizeResolution(raw, subContext);
            startTransitions.push(
              ...this.commitStarts(
                {
                  ok: true,
                  resolution: finalized.resolution,
                  movementInits: finalized.movementInits,
                  checkInits: finalized.checkInits,
                  codeToolInvocations: [],
                },
                decidedAt,
                subset
              )
            );
            llmCommands = llmCommands.filter(
              (c) => !decided.decided.has(actionIdForCommand(c.commandId))
            );
          } else {
            console.warn(
              `[TickOrchestrator] Decisions start rows refused (${errors[0].message}); the model judges them`
            );
          }
        }
      }

      if (llmCommands.length > 0) {
        const result = await resolveFn(startContext(llmCommands), engineDeps);
        if (result.ok) {
          if (shadowRows.length > 0) {
            this.recordStartsShadow(shadowRows, result, decidedAt);
          }
          startTransitions.push(
            ...this.commitStarts(result, decidedAt, llmCommands)
          );
        } else {
          // The Engine produced nothing usable. The commands go back: drained
          // commands have queued actions that no trigger would pick up again,
          // and putting them back is what makes "nothing happened" true
          // rather than "this tick silently ate two commands". They start
          // REQUEUE_DELAY_SECONDS late — not at the very next step, which
          // would come a second later and ask the model again.
          const notBefore = addSeconds(decidedAt, REQUEUE_DELAY_SECONDS);
          for (const command of llmCommands) {
            this.deps.inbox.add({ ...command, notBefore });
          }
        }
      }
    }

    // Phase 2b — ONSETS. The start of an action is an event: whoever is
    // there sees someone get up, reach out, turn to speak. One row per action
    // just committed active (a refused start began nothing), perceived by
    // everyone at the actor's place — or, with DECISIONS_PERCEIVERS, as
    // Decisions grades them from where each stands.
    const onsets = await this.buildOnsets(startTransitions, decidedAt);

    // Phase 3 — clock. Every action that is active now, the ones judged a
    // moment ago included, spends this step.
    // The clock jumps to the next thing that happens — asked now, after the
    // starts, so a line just begun counts. An onset someone perceives is
    // itself the next thing: the step ends a second on, so they can answer
    // what they saw begin rather than what it later became.
    // A closing is the same: whoever was stopped decides on its ending a
    // second on, not at whatever happens next.
    const perceivedOnset = onsets.some((o) => o.perceivers.length > 0);
    const nextTickTime =
      perceivedOnset || closing.transitions.length > 0
        ? earlierOf(
            this.nextEvent(decidedAt).at,
            addSeconds(decidedAt, MIN_STEP_SECONDS)
          )
        : this.nextEvent(decidedAt).at;
    const elapsedSeconds = diffSeconds(nextTickTime, decidedAt);
    dgsm.setGameDateTime(nextTickTime);
    const buffer: StateChange[] = [];

    // Phase 4 — deterministic movement advancement (no model calls). A walk
    // that just started takes its first step here, on the world its actor
    // saw. Blocked routes become interruption triggers; arrivals force the
    // action due now.
    const arrivedActionIds = new Set<string>();
    for (const action of this.deps.actionStore.liveActions()) {
      if (action.status !== "active") continue;
      const movement = getMovementRuntime(action);
      if (!movement) continue;
      const advanced = advanceMovement(
        dgsm,
        action.command.actorId,
        movement,
        elapsedSeconds
      );
      buffer.push(...advanced.stateChanges);
      if (advanced.status === "blocked") {
        this.pendingInterruptions.push({
          actionId: action.id,
          reason: advanced.blockedReason ?? "route blocked",
        });
      } else if (advanced.status === "arrived") {
        arrivedActionIds.add(action.id);
      }
    }

    // Phase 4b — time. Every action in flight advances by the seconds this
    // step spent, from the clock and nothing else. The Engine is never asked
    // how much time passed and cannot say: it decides how long a thing
    // SHOULD take, and this is where that estimate is spent.
    for (const action of this.deps.actionStore.liveActions()) {
      if (action.status !== "active") continue;
      action.progressSeconds += elapsedSeconds;
      action.lastAdvancedAt = nextTickTime;
    }

    // Dead actors with live actions → interruption triggers. Only active
    // actions: a settlement context cannot address a still-queued action (its
    // worklist silently drops the id), so a queued command of a dead actor is
    // left for the next drain, where the dead-actor check there fails it.
    for (const action of this.deps.actionStore.liveActions()) {
      if (
        action.status === "active" &&
        !dgsm.isNpcAlive(action.command.actorId)
      ) {
        this.pendingInterruptions.push({
          actionId: action.id,
          reason: "actor died",
        });
      }
    }

    // Phase 4c — WORDS. A line is heard the instant it has been said
    // (`speechDueAt`), whatever the action goes on to do — never when the
    // action ends, and never by the settlement. Delivered once.
    // A speaker cut off before now — an interruption waiting to be settled,
    // or a successor command from their own actor — never finishes the line.
    const cutOff = new Set<string>([
      ...this.pendingInterruptions.map((p) => p.actionId),
      ...newCommands
        .map((c) => c.replacesActionId)
        .filter((id): id is string => Boolean(id)),
    ]);
    const speech = await this.deliverSpeech(nextTickTime, cutOff);

    // Phase 5 — settlement triggers (plan §5 trigger policy): what is due,
    // what its actor cut short, what the world stopped.
    const activeActions = this.activeActions();
    const triggers: ResolutionTrigger[] = [];
    // Only "active" is eligible: a settlement context cannot address a
    // still-queued action (its worklist silently drops the id). An
    // interruption requested against an action that is still queued — a
    // command sent back by a failed start session — stays pending until the
    // action is active, rather than being dropped on the floor. Computed
    // before the due set so an arrival that is also being interrupted is
    // never mistaken for a plain one below.
    const interruptions = this.pendingInterruptions.filter((p) => {
      const action = this.deps.actionStore.get(p.actionId);
      return action !== undefined && action.status === "active";
    });
    this.pendingInterruptions = this.pendingInterruptions.filter(
      (p) => this.deps.actionStore.get(p.actionId)?.status === "queued"
    );
    const interruptedIds = new Set(interruptions.map((p) => p.actionId));
    let dueIds = activeActions
      .filter((a) => arrivedActionIds.has(a.id) || isSpent(a))
      .map((a) => a.id);
    // Everything due this minute, closed by code or not: an action whose time
    // is spent is never "replaced", whoever ends up settling it.
    const due = new Set(dueIds);

    // Phase 5a — a plain arrival closes in code (ENGINE_ARRIVAL_SKIP). A walk
    // that arrived with no check and no words has nothing for the Engine to
    // judge: the endings phase could only answer no_change, which sources no
    // change and no occurrence, and the walker's new position is already in
    // the movement runtime's state changes. `shadow` still settles it and
    // records whether the Engine agreed.
    const arrivalMode = fastPathMode("ENGINE_ARRIVAL_SKIP");
    const plainArrivals =
      arrivalMode === "off"
        ? []
        : dueIds.filter((id) =>
            this.isPlainArrival(id, arrivedActionIds, interruptedIds)
          );
    const codeTransitions: ActionTransition[] = [];
    if (arrivalMode === "on" && plainArrivals.length > 0) {
      const closed = new Set(plainArrivals);
      dueIds = dueIds.filter((id) => !closed.has(id));
      for (const id of plainArrivals) {
        const action = this.deps.actionStore.get(id);
        if (!action) continue;
        codeTransitions.push({
          actionId: id,
          actorId: action.command.actorId,
          from: "active",
          to: "completed",
          progressDeltaSeconds: 0,
        });
      }
    }
    // A replacement is the actor cutting an action short. An action whose
    // time is spent this very minute was not cut short — it ended on its own,
    // and its successor is simply the next thing the actor does — so it is
    // listed as due and never as replaced. Measured: told an action that was
    // also due had been cut short, the Engine wrote the old action's speech
    // row as if it were the new one's. Only "active" is eligible: a
    // settlement context cannot address a still-queued action (its worklist
    // silently drops the id), so a queued target is answered by the next
    // drain instead of being named here.
    const replacedIds = newCommands
      .map((c) => c.replacesActionId)
      .filter((id): id is string => {
        if (!id || due.has(id)) return false;
        const target = this.deps.actionStore.get(id);
        return target !== undefined && target.status === "active";
      });
    if (replacedIds.length > 0) {
      triggers.push({ actionIds: replacedIds, reason: "replacement" });
    }
    if (dueIds.length > 0) {
      triggers.push({ actionIds: dueIds, reason: "duration_reached" });
    }
    if (interruptions.length > 0) {
      triggers.push({
        actionIds: [...new Set(interruptions.map((p) => p.actionId))],
        reason: "interrupted",
      });
    }

    // Phase 5b — unattended processes (DECISIONS_PROCESSES). Those whose
    // time has come, plus — when this minute is settled anyway — those where
    // the settling actions take place or on an item they name: someone
    // lifting the lid must find what the hours did to the pot.
    const processesOn = processesMode() === "on";
    let settlingProcesses: UnattendedProcess[] = [];
    if (processesOn) {
      const settlingIds = new Set(triggers.flatMap((t) => t.actionIds));
      const placeIds = new Set<string>();
      const itemIds = new Set<string>();
      for (const id of settlingIds) {
        const command = this.deps.actionStore.get(id)?.command;
        if (!command) continue;
        const position = dgsm.getCharacterPosition(command.actorId);
        if (position) placeIds.add(dgsm.resolveLocationId(position));
        for (const ref of command.objectRefs ?? []) {
          if (ref.kind === "item") itemIds.add(ref.id);
        }
      }
      settlingProcesses = dueProcesses(
        dgsm,
        nextTickTime,
        settlingIds.size > 0 ? { placeIds, itemIds } : undefined
      );
      if (settlingProcesses.length > 0) {
        triggers.push({
          actionIds: [],
          processIds: settlingProcesses.map((p) => p.id),
          reason: "process_due",
        });
      }
    }

    // Phase 6 — the SETTLEMENT: the Engine's second function, one session
    // over the world at `nextTickTime`. No triggers → no model call.
    let settlement: (WorldActionEngineResult & { ok: true }) | undefined;
    const retryPending =
      this.settlementRetryAt !== null && nextTickTime < this.settlementRetryAt;
    if (triggers.length > 0 && retryPending) {
      // A settlement was refused moments ago: what is due waits for the
      // retry (its triggers are collected again then).
      this.pendingInterruptions.push(...interruptions);
    } else if (triggers.length > 0) {
      this.settlementRetryAt = null;
      // Dice, now that the bar is old news: the Engine set requiredLevel when
      // the action started and has not seen a number since. Rolling here puts
      // the result in the context it is about to read.
      this.rollDueChecks(triggers.flatMap((t) => t.actionIds));
      const objectiveWorldEvents: ObjectiveWorldEvent[] = interruptions.map(
        (p) => ({
          kind: "interruption",
          actionId: p.actionId,
          description: p.reason,
        })
      );
      const context = buildEngineResolutionContext({
        dgsm,
        tickId: `tick_${this.tickCounter}_${nextTickTime}`,
        tickStartTime: nextTickTime,
        durationSeconds: elapsedSeconds,
        triggers,
        newCommands: [],
        activeActions,
        objectiveWorldEvents,
        narrationLanguage: this.deps.narrationLanguage,
        dueProcesses: settlingProcesses,
        sinceStarted: this.sinceStarted(
          activeActions,
          new Set(triggers.flatMap((t) => t.actionIds))
        ),
      });
      const result = await resolveFn(context, engineDeps);
      if (result.ok) {
        settlement = result;
      } else {
        // Nothing it would have changed is applied. A due action stays due
        // and is asked about again REQUEUE_DELAY_SECONDS later; a swallowed
        // interruption would never fire twice, so it goes back.
        this.pendingInterruptions.push(...interruptions);
        this.settlementRetryAt = addSeconds(
          nextTickTime,
          REQUEUE_DELAY_SECONDS
        );
      }
    }
    if (arrivalMode === "shadow" && settlement) {
      this.recordArrivalShadow(plainArrivals, settlement, nextTickTime);
    }

    const transitions: ActionTransition[] = [
      ...preTransitions,
      ...closing.transitions,
      ...startTransitions,
      ...codeTransitions,
      ...(settlement?.resolution.transitions ?? []),
    ];

    // Failures outside the settlement need an actor-visible explanation.
    // The validator asks the Engine for this, but some terminal transitions
    // never reach the Engine at all — a command failed here because the actor
    // is dead, a movement leg whose route could not be planned, a resolution
    // the Engine could not deliver. Those would end silently, and a silent
    // failure is invisible: the actor's position and surroundings are
    // unchanged, so next tick's perception is identical and they re-issue the
    // same doomed action. Observed live as a seven-tick loop.
    const occurrences = [...(settlement?.resolution.occurrences ?? [])];
    const traced = new Set(occurrences.flatMap((occ) => occ.sourceActionIds));
    // The closings are the first thing in the step's account: they ended
    // before anything began. Then the onsets, which began at its start; then
    // the words said by now; then what came of things.
    occurrences.unshift(...closing.occurrences, ...onsets, ...speech);
    // A validated settlement may deliberately close an observation/wait with
    // no new result. Its transition still wakes the actor; do not synthesize
    // an event or an observation recap. Fallbacks are for transitions outside
    // the settlement (dead actor, failed route, failed resolution, etc.).
    // A plain arrival closed in code is settled too: it ended with nothing to
    // say, by the same rule as a no_change ending.
    const settled = new Set([
      ...closing.transitions.map((t) => t.actionId),
      ...(settlement?.resolution.transitions.map((t) => t.actionId) ?? []),
      ...codeTransitions.map((t) => t.actionId),
    ]);
    for (const t of transitions) {
      if (
        t.to === "active" ||
        traced.has(t.actionId) ||
        settled.has(t.actionId)
      )
        continue;
      const action = this.deps.actionStore.get(t.actionId);
      if (!action) continue;
      const occurrenceId = `occ_${nextTickTime}_fallback_${t.actionId}`;
      occurrences.push({
        id: occurrenceId,
        tickId: nextTickTime,
        sourceActionIds: [t.actionId],
        ...(action.command.issuedSceneId
          ? { locationId: action.command.issuedSceneId }
          : {}),
        facts: [
          {
            id: `${occurrenceId}#f0`,
            type: "action_result",
            content: this.fallbackFact(t, action),
            entityRefs: [{ kind: "character", id: t.actorId }],
          },
        ],
        participants: [{ characterId: t.actorId, role: "actor" }],
        // Only the actor: a failure nobody else could see stays private.
        perceivers: [
          { characterId: t.actorId, sight: "clear", hearing: "clear" },
        ],
        signals: [{ factIds: [`${occurrenceId}#f0`], channel: "direct" }],
      });
    }
    const commits: CharacterAction[] = [];
    const cancellations: CharacterAction[] = [];
    for (const t of transitions) {
      const action = this.deps.actionStore.get(t.actionId);
      if (!action) continue;
      if (t.to === "completed") {
        commits.push(this.toCharacterAction(action, t, nextTickTime));
      } else if (
        t.to === "interrupted" ||
        t.to === "cancelled" ||
        t.to === "failed"
      ) {
        cancellations.push(this.toCharacterAction(action, t, nextTickTime));
      }
    }

    // Phase 8 — anchor subsystems and scripted events (existing order).
    this.rehydrateAnchorInstancesFromDGSM(subsystemRegistry);
    this.runAnchorLifecyclePass(subsystemRegistry, buffer);
    this.runUnifiedOnTickPass(subsystemRegistry, buffer, elapsedSeconds);

    const currentTick =
      diffDays(
        nextTickTime,
        dgsm.getState().moduleSetup?.startDate ?? nextTickTime
      ) *
        1440 +
      this.minutesOfDay(timePart(nextTickTime));
    buffer.push(
      ...scriptedEventRunner.run({
        dgsm,
        currentTick,
        gameDateTime: nextTickTime,
        committedActionsThisTick: commits,
      })
    );

    // Phase 8b — weather judgement. A region whose weather changed this tick
    // (the subsystem's transition, its seeding, or a script's weather.set)
    // raised a transition event into the buffer; the weather engine says
    // which passages that weather closes and what each outdoor place is
    // like, and its answer joins this same flush. After the scripted events,
    // so a script's weather.set is judged in the tick it lands. Clear weather
    // is asked too: a clear sky closes nothing, but it still changes what an
    // outdoor place is like — light, long shadows, dry footing, sound that
    // carries — and the storm's own conditions have to be replaced by
    // something rather than merely deleted.
    const weatherTransitions = new Map<string, WeatherRegionState>();
    for (const c of buffer) {
      if (
        c.kind !== "event.emit" ||
        c.event.type !== WEATHER_TRANSITION_EVENT
      ) {
        continue;
      }
      const data = c.event.data as unknown as
        | WeatherTransitionEventData
        | undefined;
      if (data?.regionId && data.state) {
        weatherTransitions.set(data.regionId, data.state);
      }
    }
    for (const [regionId, state] of weatherTransitions) {
      const request = buildWeatherJudgementRequest(
        dgsm,
        regionId,
        state,
        this.deps.narrationLanguage
      );
      const judged = await (this.deps.weatherJudgeFn ?? judgeWeather)(request);
      let judgement = judged.ok ? judged.judgement : undefined;
      if (!judged.ok) {
        const clear = state.weatherType === "clear" || state.intensity <= 0;
        // Failing back to "leave it as it was" is right while the weather
        // still justifies what stands. Under a clear sky it is not: the
        // storm is over, and its closures and conditions would outlive it.
        // So a failed clear judgement still applies the empty one, which is
        // exactly what this phase did for every clear transition before.
        judgement = clear ? EMPTY_WEATHER_JUDGEMENT : undefined;
        console.warn(
          `[TickOrchestrator] weather judgement for ${regionId} failed: ${judged.failure} — ${
            clear
              ? "sky is clear, so its passages and conditions are lifted anyway"
              : "passages and conditions left as they were"
          }`
        );
      }
      if (!judgement) continue;
      buffer.push(...weatherJudgementChanges(regionId, state, judgement));
    }

    // Phase 8c — the spot judgement: where inside their place everyone whose
    // action ended this minute now is. After every position write is in the
    // buffer, so a person who changed place is placed in the place they are
    // arriving in; the Applier writes spots after positions in the flush.
    // A failed judgement leaves every spot as it was.
    if (spotJudgementOn()) {
      buffer.push(
        ...(await this.judgeSpotsThisMinute(
          [
            ...closing.transitions,
            ...codeTransitions,
            ...(settlement?.resolution.transitions ?? []),
          ],
          [
            ...(closing.settlement ? [closing.settlement] : []),
            ...(settlement ? [settlement] : []),
          ],
          buffer
        ))
      );
    }

    // `weather.transition` is an internal hand-off from the deterministic
    // subsystem to the weather judge, not an occurrence in the world. Remove
    // it before the Applier builds the public TickReport/event stream.
    const flushBuffer = buffer.filter(
      (change) =>
        change.kind !== "event.emit" ||
        change.event.type !== WEATHER_TRANSITION_EVENT
    );

    // Phase 11 — single flush. Engine WorldDeltas are consumed natively by
    // the Applier and apply ahead of the buffered StateChanges, so semantic
    // outcomes land first and deterministic execution (movement
    // interpolation) plus ambient subsystem effects replay after them.
    const engineDeltas = settlement
      ? [
          ...settlement.resolution.characterChanges,
          ...settlement.resolution.sceneChanges,
          ...settlement.resolution.itemChanges,
        ]
      : [];
    const applied = applier.flush(flushBuffer, nextTickTime, engineDeltas);

    // Phase 12 — the settlement's lifecycle commit, AFTER a successful flush.
    // (The starts were committed in Phase 2: they had nothing to flush.)
    for (const t of [
      ...codeTransitions,
      ...(settlement?.resolution.transitions ?? []),
    ]) {
      const action = this.deps.actionStore.get(t.actionId);
      if (!action) continue;
      this.applyTransition(action, t, nextTickTime);
    }

    // Phase 12b — unattended-process bookkeeping, after the flush: what this
    // settlement left changing by itself, read from the world as it now is.
    if (processesOn) {
      await this.keepProcessBooks(
        settlement,
        settlement ? settlingProcesses : [],
        nextTickTime
      );
    }

    // Phase 12c — premises. A live action this step's rows touched is asked
    // whether it can still be done as described; one that cannot is
    // interrupted at once (the interruption is an event: the next step comes
    // a second later), and its actor decides again on the world as it is.
    // A closing happened at `decidedAt`: it counts against what was already
    // under way then, never against what started at that same instant.
    const closingIds = new Set(closing.occurrences.map((o) => o.id));
    const laterRows = occurrences.filter((o) => !closingIds.has(o.id));
    const closingRows = { at: decidedAt, rows: closing.occurrences };
    await this.checkPremises(laterRows, closingRows);

    this.keepHistory(nextTickTime, laterRows, closingRows);

    return {
      gameDateTime: nextTickTime,
      elapsedSeconds,
      transitions,
      occurrences,
      commits,
      cancellations,
      featureEvents: [
        ...(closing.applied?.featureEvents ?? []),
        ...applied.featureEvents,
      ],
      stateChanges: [
        ...(closing.applied?.stateChanges ?? []),
        ...applied.stateChanges,
      ],
      damageReports: [
        ...(closing.applied?.damageReports ?? []),
        ...applied.damageReports,
      ],
    };
  }

  /**
   * Phase 8c: the `character.spot` changes for everyone whose action ended
   * this minute (completed, interrupted or failed) and who will be standing
   * in a scene once the flush lands. Code asks who might have moved, one
   * model call says where they now are, and only spots that differ are
   * written. Nobody ended, or the judgement failed → no changes.
   */
  private async judgeSpotsThisMinute(
    transitions: readonly ActionTransition[],
    settlements: ReadonlyArray<WorldActionEngineResult & { ok: true }>,
    buffer: readonly StateChange[]
  ): Promise<StateChange[]> {
    const { dgsm, actionStore } = this.deps;
    const ended = new Set(["completed", "interrupted", "failed"]);
    // Where each person stands once the flush lands: the settlement's own
    // position deltas, then the buffer (movement), which the Applier replays
    // after them.
    const positionAfter = new Map<string, CharacterPosition>();
    for (const { delta } of settlements.flatMap(
      (s) => s.resolution.characterChanges
    )) {
      if (delta.operation.kind === "position") {
        positionAfter.set(delta.characterId, delta.operation.position);
      }
    }
    for (const c of buffer) {
      if (c.kind === "character.position") {
        positionAfter.set(c.characterId, c.position);
      }
    }
    const happened = new Map<string, string[]>();
    for (const occ of settlements.flatMap((s) => s.resolution.occurrences)) {
      for (const id of occ.sourceActionIds) {
        happened.set(id, [
          ...(happened.get(id) ?? []),
          ...occ.facts.map((f) => f.content),
        ]);
      }
    }

    const nameOf = (id: string) => dgsm.getNpcProfile(id)?.name ?? id;
    const byActor = new Map<string, SpotCandidate>();
    /** Add one ended action to a person's entry, creating the entry when
     *  they will be standing in a scene once the flush lands. */
    const add = (characterId: string, entry: SpotAction): void => {
      if (!dgsm.isNpcAlive(characterId)) return;
      const known = byActor.get(characterId);
      if (known) {
        known.actions.push(entry);
        return;
      }
      const before = dgsm.getCharacterPosition(characterId);
      const after = positionAfter.get(characterId) ?? before;
      if (after?.type !== "scene" || !dgsm.getScene(after.sceneId)) return;
      const newPlace =
        before?.type !== "scene" || before.sceneId !== after.sceneId;
      byActor.set(characterId, {
        characterId,
        name: nameOf(characterId),
        placeId: after.sceneId,
        newPlace,
        ...(newPlace && before
          ? { cameFrom: dgsm.resolveLocationId(before) }
          : {}),
        spotBefore: newPlace ? "" : (dgsm.getCharacterSpot(characterId) ?? ""),
        actions: [entry],
      });
    };
    const endedById = new Map<string, ActionTransition>();
    for (const t of transitions) {
      if (!ended.has(t.to) || !actionStore.get(t.actionId)) continue;
      endedById.set(t.actionId, t);
    }
    const entryFor = (t: ActionTransition, by?: string): SpotAction => {
      const command = (actionStore.get(t.actionId) as EngineAction).command;
      const words = command.utterance?.trim();
      return {
        ...(by ? { by } : {}),
        description: command.description,
        ...(words ? { words } : {}),
        ended: t.to as SpotAction["ended"],
        happened: happened.get(t.actionId) ?? [],
      };
    };
    for (const t of endedById.values()) add(t.actorId, entryFor(t));
    // Someone an ended action moved — the one shoved, not the one shoving —
    // is placed too: the settlement names them as its target or as directly
    // affected. Once per (person, action), however many rows name them.
    const affected = new Set<string>();
    for (const occ of settlements.flatMap((s) => s.resolution.occurrences)) {
      for (const p of occ.participants) {
        if (p.role === "actor") continue;
        for (const id of occ.sourceActionIds) {
          const t = endedById.get(id);
          const key = `${p.characterId}|${id}`;
          if (!t || t.actorId === p.characterId || affected.has(key)) continue;
          affected.add(key);
          add(p.characterId, entryFor(t, nameOf(t.actorId)));
        }
      }
    }
    const candidates = [...byActor.values()];
    if (candidates.length === 0) return [];

    const placeIds = [...new Set(candidates.map((c) => c.placeId))];
    const request: SpotRequest = {
      places: placeIds.map((id) => {
        const scene = dgsm.getScene(id);
        return { id, name: scene?.name ?? id, setting: scene?.setting ?? "" };
      }),
      candidates,
      bystanders: placeIds.flatMap((placeId) =>
        dgsm
          .getCharactersInScene(placeId)
          .filter((id) => !byActor.has(id) && dgsm.isNpcAlive(id))
          .map((id) => ({
            characterId: id,
            name: dgsm.getNpcProfile(id)?.name ?? id,
            placeId,
            spot: dgsm.getCharacterSpot(id) ?? "",
          }))
      ),
      ...(this.deps.narrationLanguage
        ? { narrationLanguage: this.deps.narrationLanguage }
        : {}),
    };
    const moved = await (this.deps.selectMovedFn ?? selectMoved)(request);
    if (moved.length === 0) return [];
    const judged = await (this.deps.judgeSpotsFn ?? judgeSpots)({
      ...request,
      candidates: moved,
    });
    if (!judged.ok) {
      console.warn(
        `[TickOrchestrator] spot judgement failed: ${judged.failure} — spots left as they were`
      );
      return [];
    }
    return spotChanges(moved, judged.spots);
  }

  /** An arrival with nothing for the Engine to judge: the walk reached its
   *  destination this minute, no check was set when it started, it carries
   *  no words to deliver, and nothing is interrupting it. */
  /**
   * Unattended processes after the flush (design 2026-11-20 §5): count the
   * checks this settlement made, then ask Decisions about every item at the
   * places it touched — is it left changing by itself, and when to look
   * again — and write the records. A failed question re-asks next minute
   * without a settlement; nothing here changes the world.
   */
  private async keepProcessBooks(
    settlement: (WorldActionEngineResult & { ok: true }) | undefined,
    checked: readonly UnattendedProcess[],
    now: string
  ): Promise<void> {
    const dgsm = this.deps.dgsm;
    // A process whose item is gone goes with it.
    for (const p of listProcesses(dgsm)) {
      if (!dgsm.getItem(p.itemId)) dropProcess(dgsm, p.itemId);
    }
    const capped = new Set<string>();
    for (const p of checked) {
      const current = getProcess(dgsm, p.itemId);
      if (!current) continue;
      const next = markChecked(current, now, isDueOnItsOwn(p, now));
      if (next.checks >= MAX_UNATTENDED_CHECKS) {
        console.warn(
          `[TickOrchestrator] unattended process ${p.id} checked ${next.checks} times since ${next.untouchedSince}; dropped`
        );
        dropProcess(dgsm, p.itemId);
        capped.add(p.itemId);
      } else {
        putProcess(dgsm, next);
      }
    }

    const itemChanges = settlement?.resolution.itemChanges ?? [];
    const sceneChanges = settlement?.resolution.sceneChanges ?? [];
    const places = settlement
      ? relevantPlaceIds(
          dgsm,
          { itemChanges, sceneChanges },
          checked.map((p) => p.itemId)
        )
      : new Set<string>();
    const candidateIds = new Set(itemsAtPlaces(dgsm, places));
    for (const { delta } of itemChanges) {
      if (
        delta.domain === "item" &&
        delta.itemId &&
        dgsm.getItem(delta.itemId)
      ) {
        candidateIds.add(delta.itemId);
      }
    }
    for (const p of listProcesses(dgsm)) {
      if (p.needsJudgement) candidateIds.add(p.itemId);
    }
    for (const id of capped) candidateIds.delete(id);
    if (candidateIds.size === 0) return;

    // What changed each item this minute, and whether a person did it.
    const changedBy = new Map<string, string[]>();
    const touchedByActor = new Set<string>();
    for (const { source, delta } of itemChanges) {
      if (delta.domain !== "item" || !delta.itemId) continue;
      const by =
        source.kind === "action"
          ? (this.deps.actionStore.get(source.actionId)?.command.description ??
            source.actionId)
          : source.kind === "process"
            ? "time passing while nobody tended it"
            : source.kind;
      if (source.kind === "action" && !isProcessId(source.actionId)) {
        touchedByActor.add(delta.itemId);
      }
      const lines = changedBy.get(delta.itemId) ?? [];
      lines.push(`${delta.operation.kind} — ${by}`);
      changedBy.set(delta.itemId, lines);
    }

    const candidates: ProcessCandidateInput[] = [];
    const placeIds = new Set<string>();
    for (const itemId of candidateIds) {
      const where = itemWhereabouts(dgsm, itemId);
      if (!where) continue;
      if (where.placeId) placeIds.add(where.placeId);
      const existing = getProcess(dgsm, itemId);
      candidates.push({
        itemId,
        name: where.item.name,
        ...(where.item.description
          ? { description: where.item.description }
          : {}),
        ...(where.item.placement ? { placement: where.item.placement } : {}),
        ...(where.item.container ? { container: where.item.container } : {}),
        ...(where.item.quantity !== undefined
          ? { quantity: where.item.quantity }
          : {}),
        holder: where.holder,
        ...(where.placeId ? { placeId: where.placeId } : {}),
        changedBy: changedBy.get(itemId) ?? [],
        ...(existing
          ? {
              process: {
                untouchedSince: existing.untouchedSince,
                checks: existing.checks,
              },
            }
          : {}),
      });
    }
    if (candidates.length === 0) return;
    const placeRows = [...placeIds].map((id) => {
      const place = dgsm.getScene(id) ?? dgsm.getRoad(id);
      return {
        id,
        name: place?.name ?? id,
        ...(place?.setting ? { setting: place.setting } : {}),
      };
    });

    const decide = this.deps.decideProcessesFn ?? decideProcesses;
    const judged = await decide({
      places: placeRows,
      candidates,
      now,
    });
    for (const c of candidates) {
      const existing = getProcess(dgsm, c.itemId);
      const judgement = judged?.get(c.itemId);
      if (!judgement) {
        // Not answered: a process waits for a re-ask; a thing without one
        // stays unrecorded, as frozen as the world was before.
        if (existing) putProcess(dgsm, markNeedsJudgement(existing));
        continue;
      }
      const next = nextProcessRecord({
        itemId: c.itemId,
        existing,
        judgement,
        now,
        touchedByActor: touchedByActor.has(c.itemId),
      });
      if (next) {
        putProcess(dgsm, next);
      } else if (existing) {
        dropProcess(dgsm, c.itemId);
      }
      if (next || existing) {
        recordShadow("DECISIONS_PROCESSES", {
          tick: now,
          itemId: c.itemId,
          ...(next
            ? {
                recorded: true,
                dueAt: next.dueAt,
                untouchedSince: next.untouchedSince,
                checks: next.checks,
              }
            : { recorded: false, dropped: true }),
        });
      }
    }
  }

  private isPlainArrival(
    actionId: string,
    arrivedActionIds: ReadonlySet<string>,
    interruptedIds: ReadonlySet<string>
  ): boolean {
    if (!arrivedActionIds.has(actionId) || interruptedIds.has(actionId)) {
      return false;
    }
    const action = this.deps.actionStore.get(actionId);
    if (!action || action.check) return false;
    return !action.command.utterance?.trim();
  }

  /** Shadow record for DECISIONS_STARTS: the Decisions rows beside what the
   *  model set for the same commands. */
  private recordStartsShadow(
    rows: readonly RawActionStart[],
    result: WorldActionEngineResult & { ok: true },
    tickTime: GameTime
  ): void {
    for (const row of rows) {
      const t = result.resolution.transitions.find(
        (x) => x.actionId === row.actionId
      );
      const llmLevel = result.checkInits[row.actionId]?.requiredLevel ?? "none";
      const oursLevel = row.check?.requiredLevel ?? "none";
      const llmRoute = result.movementInits[row.actionId]?.route;
      const record: Record<string, unknown> = {
        tick: tickTime,
        actionId: row.actionId,
        check: {
          ours: oursLevel,
          llm: llmLevel,
          agree: oursLevel === llmLevel,
        },
      };
      if (row.movement) {
        record.route = {
          ours: row.movement.route,
          llm: llmRoute ?? null,
          agree:
            JSON.stringify(row.movement.route) === JSON.stringify(llmRoute),
        };
      } else {
        // Seconds, both sides.
        record.duration = {
          ours: row.resolvedDurationSeconds ?? null,
          llm: t?.durationSeconds ?? null,
        };
      }
      recordShadow("DECISIONS_STARTS", record);
    }
  }

  /** Shadow record for ENGINE_ARRIVAL_SKIP: what the Engine made of each
   *  arrival code would have closed as no_change. */
  private recordArrivalShadow(
    actionIds: readonly string[],
    settlement: WorldActionEngineResult & { ok: true },
    tickTime: GameTime
  ): void {
    for (const actionId of actionIds) {
      const t = settlement.resolution.transitions.find(
        (x) => x.actionId === actionId
      );
      const cited = settlement.resolution.occurrences.some((o) =>
        o.sourceActionIds.includes(actionId)
      );
      const llm = !t ? "unsettled" : t.reason || cited ? "result" : "no_change";
      recordShadow("ENGINE_ARRIVAL_SKIP", {
        tick: tickTime,
        actionId,
        predicted: "no_change",
        llm,
        agree: llm === "no_change",
      });
    }
  }

  private activeActions(): EngineAction[] {
    return this.deps.actionStore
      .liveActions()
      .filter((a) => a.status === "active");
  }

  /**
   * Apply an accepted start judgement to the store, at the minute the actors
   * decided. The bar is written once (it is not revisable: the whole point is
   * that it was chosen before any roll existed); each movement is planned
   * read-only and its clock DERIVED from the route — never the Engine's — or
   * the start fails outright when the route cannot be walked; then every
   * transition commits, so the action is under way from this minute.
   * Returns the transitions as committed, for the tick's report.
   */
  /** One onset row per action the start judgement just committed active. */
  private async buildOnsets(
    startTransitions: readonly ActionTransition[],
    at: GameTime
  ): Promise<Occurrence[]> {
    const started = startTransitions
      .filter((t) => t.to === "active")
      .map((t) => this.deps.actionStore.get(t.actionId))
      .filter((a): a is EngineAction => a !== undefined);
    const onsets = buildOnsetOccurrences(started, this.deps.dgsm, at);
    // An onset nobody perceives is not an event; the actor knows what they
    // are doing and is never among its perceivers.
    const perceived = (rows: Occurrence[]): Occurrence[] =>
      rows
        .map((o) => {
          const actor = this.deps.actionStore.get(o.sourceActionIds[0])?.command
            .actorId;
          return {
            ...o,
            perceivers: o.perceivers.filter((p) => p.characterId !== actor),
          };
        })
        .filter((o) => o.perceivers.length > 0);
    if (onsets.length === 0 || fastPathMode("DECISIONS_PERCEIVERS") !== "on") {
      return perceived(onsets);
    }
    const decided = await (
      this.deps.decideSourcePerceiversFn ?? decideSourcePerceivers
    )(
      this.sourceContext(
        started.map((a) => a.id),
        at
      ),
      onsets.map((o) => ({
        rowId: o.id,
        actionId: o.sourceActionIds[0],
        words: false,
      })),
      "Starting Actions (what the rows are the trace of: each has just begun, and nothing has come of it yet)"
    );
    if (!decided) return perceived(onsets);
    return perceived(
      onsets.map((o) => ({
        ...o,
        perceivers: decided.get(o.id) ?? o.perceivers,
      }))
    );
  }

  /** What touched each settling action since it started, for the settlement
   *  context; actions with nothing are left out. */
  private sinceStarted(
    activeActions: readonly EngineAction[],
    settling: ReadonlySet<string>
  ): Record<string, Array<{ at: GameTime; facts: string[] }>> | undefined {
    const history = this.deps.history;
    if (!history) return undefined;
    const out: Record<string, Array<{ at: GameTime; facts: string[] }>> = {};
    for (const action of activeActions) {
      if (!settling.has(action.id) || !action.startedAt) continue;
      const rows = sinceStartedRows(
        history.touching(action, action.startedAt, SINCE_STARTED_MAX_ROWS)
      );
      if (rows.length > 0) out[action.id] = rows;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  /**
   * Phase 1b — closings. An action its actor has just turned away from (a
   * new command replaces it), and one something asked to stop before this
   * step (the premise check, a death), are settled here: at `decidedAt`, the
   * instant the successor was decided, spending no time, before any start
   * is judged. The successor's start judgement then reads the world the old
   * action left; the old action's rows date from before the successor began,
   * so they are never "since" it (premise check, `sinceStarted`); and the
   * old action stops where its actor left it instead of running on for the
   * step. One settlement session with its own flush and lifecycle commit; no
   * one cut short → no call.
   *
   * Refused (or held back by an earlier refusal): interruptions go back,
   * replaced actions wait in `pendingReplacements`, and all of them are
   * closed once `settlementRetryAt` has passed. Their successors start
   * regardless.
   */
  private async closeCutShort(
    decidedAt: GameTime,
    newCommands: readonly ActionCommand[],
    resolveFn: ResolveTickFn,
    engineDeps: WorldActionEngineDeps
  ): Promise<Closing> {
    const { dgsm, actionStore, applier } = this.deps;
    const none: Closing = { transitions: [], occurrences: [] };
    const live = (id: string) => {
      const action = actionStore.get(id);
      return action?.status === "active" ? action : undefined;
    };
    // An action whose time is already spent ended on its own: it is due,
    // not cut short, and is settled as due after the clock moves.
    const cutShort = (id: string | undefined): id is string => {
      if (!id) return false;
      const action = live(id);
      return action !== undefined && !isSpent(action);
    };
    const interruptions = this.pendingInterruptions.filter(
      (p) => live(p.actionId) !== undefined
    );
    const interruptedIds = new Set(interruptions.map((p) => p.actionId));
    const replacedIds = [
      ...new Set([
        ...this.pendingReplacements,
        ...newCommands.map((c) => c.replacesActionId),
      ]),
    ].filter(
      (id): id is string => cutShort(id) && !interruptedIds.has(id as string)
    );
    this.pendingReplacements = [];
    if (interruptions.length === 0 && replacedIds.length === 0) return none;

    const retryAt = this.settlementRetryAt;
    if (retryAt !== null && decidedAt < retryAt) {
      this.pendingReplacements = replacedIds;
      return none;
    }
    this.settlementRetryAt = null;
    this.pendingInterruptions = this.pendingInterruptions.filter(
      (p) => !interruptedIds.has(p.actionId)
    );

    const triggers: ResolutionTrigger[] = [];
    if (replacedIds.length > 0) {
      triggers.push({ actionIds: replacedIds, reason: "replacement" });
    }
    if (interruptedIds.size > 0) {
      triggers.push({ actionIds: [...interruptedIds], reason: "interrupted" });
    }
    const settling = new Set([...replacedIds, ...interruptedIds]);
    this.rollDueChecks([...settling]);
    const activeActions = this.activeActions();
    const context = buildEngineResolutionContext({
      dgsm,
      tickId: `tick_${this.tickCounter}_${decidedAt}_close`,
      tickStartTime: decidedAt,
      durationSeconds: 0,
      triggers,
      newCommands: [],
      activeActions,
      objectiveWorldEvents: interruptions.map((p) => ({
        kind: "interruption",
        actionId: p.actionId,
        description: p.reason,
      })),
      narrationLanguage: this.deps.narrationLanguage,
      sinceStarted: this.sinceStarted(activeActions, settling),
    });
    const result = await resolveFn(context, engineDeps);
    if (!result.ok) {
      this.pendingInterruptions.push(...interruptions);
      this.pendingReplacements = replacedIds;
      this.settlementRetryAt = addSeconds(decidedAt, REQUEUE_DELAY_SECONDS);
      return none;
    }
    const applied = applier.flush([], decidedAt, [
      ...result.resolution.characterChanges,
      ...result.resolution.sceneChanges,
      ...result.resolution.itemChanges,
    ]);
    for (const t of result.resolution.transitions) {
      const action = actionStore.get(t.actionId);
      if (action) this.applyTransition(action, t, decidedAt);
    }
    return {
      settlement: result,
      transitions: [...result.resolution.transitions],
      occurrences: [...result.resolution.occurrences],
      applied,
    };
  }

  private async checkPremises(
    occurrences: readonly Occurrence[],
    closing: { at: GameTime; rows: readonly Occurrence[] }
  ): Promise<void> {
    const mode = premiseMode();
    if (mode === "off") return;
    const candidates = premiseCandidates(
      this.activeActions(),
      occurrences,
      closing
    );
    if (candidates.length === 0) return;
    let broken: Array<{ actionId: string; reason: string }> = [];
    try {
      broken = await (this.deps.decidePremisesFn ?? decidePremises)(
        this.deps.dgsm,
        candidates
      );
    } catch (err) {
      console.warn(
        "[orchestrator] premise check failed; interrupting nothing:",
        err instanceof Error ? err.message : err
      );
      return;
    }
    if (mode === "shadow") {
      recordShadow("DECISIONS_PREMISE", {
        candidates: candidates.map((c) => c.action.id),
        wouldInterrupt: broken,
      });
      return;
    }
    for (const { actionId, reason } of broken) {
      this.requestInterruption(actionId, reason);
    }
  }

  /** Keep this step's occurrences; forget what no live action predates. */
  private keepHistory(
    at: GameTime,
    occurrences: readonly Occurrence[],
    closing: { at: GameTime; rows: readonly Occurrence[] }
  ): void {
    const history = this.deps.history;
    if (!history) return;
    const live = this.activeActions();
    history.record(closing.at, closing.rows, live);
    history.record(at, occurrences, live);
    let earliest: GameTime | undefined;
    for (const a of live) {
      if (!a.startedAt) continue;
      if (earliest === undefined || a.startedAt < earliest) {
        earliest = a.startedAt;
      }
    }
    if (earliest === undefined) history.clear();
    else history.pruneBefore(earliest);
  }

  /** Deliver every line said by `now`: one row per active action whose
   *  `speechDueAt` has come and whose words have not landed. Heard by
   *  everyone at the speaker's place, clear — or, with DECISIONS_PERCEIVERS,
   *  as Decisions grades them, the words included. */
  private async deliverSpeech(
    now: GameTime,
    cutOff: ReadonlySet<string> = new Set()
  ): Promise<Occurrence[]> {
    const { dgsm } = this.deps;
    const saying = this.deps.actionStore
      .liveActions()
      .filter(
        (a) =>
          a.status === "active" &&
          !cutOff.has(a.id) &&
          a.speechDueAt !== undefined &&
          !a.speechDelivered &&
          a.speechDueAt <= now &&
          dgsm.isNpcAlive(a.command.actorId)
      );
    if (saying.length === 0) return [];
    const placeOf = (a: EngineAction): string | undefined => {
      const position = dgsm.getCharacterPosition(a.command.actorId);
      return position ? dgsm.resolveLocationId(position) : undefined;
    };
    let graded: Map<string, OccurrencePerceiver[]> | null = null;
    if (fastPathMode("DECISIONS_PERCEIVERS") === "on") {
      graded = await (
        this.deps.decideSourcePerceiversFn ?? decideSourcePerceivers
      )(
        this.sourceContext(
          saying.map((a) => a.id),
          now
        ),
        saying.map((a) => ({
          rowId: speechOccurrenceId(a.id),
          actionId: a.id,
          words: true,
        })),
        "Speaking Actions (what the rows are the trace of: each is someone's words, said just now)"
      );
    }
    return saying.map((a) => {
      a.speechDelivered = true;
      const perceivers =
        graded?.get(speechOccurrenceId(a.id)) ??
        charactersAtSameLocation(a.command.actorId, dgsm).map(
          (characterId) => ({
            characterId,
            sight: "clear" as const,
            hearing: "clear" as const,
          })
        );
      return buildSpeechOccurrence(a, perceivers, now, placeOf(a));
    });
  }

  /** A settlement-shaped context over these actions — its Surroundings are
   *  measured from where their actors stand — read only for a perceivers
   *  question, never sent to the Engine. */
  private sourceContext(
    actionIds: string[],
    at: GameTime
  ): EngineResolutionContext {
    return buildEngineResolutionContext({
      dgsm: this.deps.dgsm,
      tickId: `tick_${this.tickCounter}_${at}_sources`,
      tickStartTime: at,
      durationSeconds: 0,
      triggers: [{ actionIds, reason: "duration_reached" }],
      newCommands: [],
      activeActions: this.activeActions(),
      objectiveWorldEvents: [],
      narrationLanguage: this.deps.narrationLanguage,
    });
  }

  private commitStarts(
    result: WorldActionEngineResult & { ok: true },
    now: GameTime,
    newCommands: readonly ActionCommand[]
  ): ActionTransition[] {
    const { dgsm } = this.deps;
    for (const [actionId, bar] of Object.entries(result.checkInits)) {
      const action = this.deps.actionStore.get(actionId);
      const skillId = action?.command.declaredSkillId;
      if (!action || action.check || !skillId || !catalogSkillName(skillId)) {
        continue;
      }
      action.check = {
        skillId,
        ...(action.command.declaredLanguage !== undefined
          ? { language: action.command.declaredLanguage }
          : {}),
        requiredLevel: bar.requiredLevel,
        ...(bar.opposedBy ? { opposedBy: bar.opposedBy } : {}),
      };
    }
    const movementStates = new Map<
      string,
      ReturnType<typeof initMovementRuntime>
    >();
    for (const [actionId, init] of Object.entries(result.movementInits)) {
      const actorId = this.deps.actionStore.get(actionId)?.command.actorId;
      if (!actorId) continue;
      movementStates.set(
        actionId,
        initMovementRuntime(
          dgsm,
          actorId,
          init.route,
          init.vehicleId,
          init.passBlockedConnectionId,
          init.viaConcealedConnectionId
        )
      );
    }
    // Only the transitions of the commands this session was asked about:
    // a start judgement answers its worklist and nothing else.
    const asked = new Set(
      newCommands.map((c) => actionIdForCommand(c.commandId))
    );
    const transitions = result.resolution.transitions.filter((t) =>
      asked.has(t.actionId)
    );
    for (const transition of transitions) {
      const planned = movementStates.get(transition.actionId);
      if (!planned || transition.to !== "active") continue;
      if (!planned.ok) {
        transition.to = "failed";
        transition.reason = planned.reason;
        if (planned.unstatedHop) transition.unstatedHop = planned.unstatedHop;
        if (planned.notAboard) transition.notAboard = planned.notAboard;
        transition.nextWakeAt = undefined;
        continue;
      }
      // Movement time is DERIVED, never the Engine's: the stated route (and
      // vehicle) determine it. Whatever duration the Engine set — or omitted
      // — the plan's own time is the action's clock, in whole seconds (a leg
      // partway along a road costs a fraction of a minute).
      transition.durationSeconds = Math.max(
        1,
        Math.round(planned.totalMinutes * 60)
      );
      transition.timingReason =
        transition.timingReason ?? "movement time derived from the route";
      transition.nextWakeAt = addSeconds(now, transition.durationSeconds);
    }
    for (const t of transitions) {
      const action = this.deps.actionStore.get(t.actionId);
      if (!action) continue;
      this.applyTransition(action, t, now);
      const planned = movementStates.get(t.actionId);
      if (planned?.ok && action.status === "active") {
        action.runtime = { ...(action.runtime ?? {}), movement: planned.state };
      }
      // Words are said as the action is done: start + its duration. A say
      // command is clocked by the time its words take to say, so for it that
      // is the instant they have been said.
      const words = action.command.utterance?.trim();
      if (action.status === "active" && words && !action.speechDueAt) {
        action.wordsOnly = action.command.say === true;
        action.speechDueAt = addSeconds(
          now,
          action.durationSeconds ?? speechSeconds(words)
        );
      }
    }
    return transitions;
  }

  /** Roll every declared-but-unrolled check among these actions. The record
   *  is written once and reused by retries and rehydration — an action is
   *  never rolled twice. */
  private rollDueChecks(actionIds: string[]): void {
    const { dgsm } = this.deps;
    const skillsOf = (characterId: string): Record<string, number> =>
      dgsm.getNpcProfile(characterId)?.skills ?? {};
    // A character's active conditions handicap the roll. Applied to the
    // RESOLVED value, not to the skills record, so an untrained domain (base
    // value) and a Languages check (learned tongues) cannot escape it.
    //
    // This is the deterministic code engine's dice, NOT the trust boundary:
    // a shaken character may still declare anything anyone could declare.
    // `commandValidator` and `commandBuilder` never read conditions and must
    // not start.
    const rollFor = (
      characterId: string,
      canonicalSkillId: string,
      rawValue: number
    ) => {
      const penalized = effectiveSkillValue(
        canonicalSkillId,
        rawValue,
        getCharacterConditionPenalties(characterId, dgsm)
      );
      const record = rollSkill(canonicalSkillId, penalized);
      return penalized === rawValue
        ? record
        : { ...record, skillValueBase: rawValue };
    };

    for (const actionId of new Set(actionIds)) {
      const action = this.deps.actionStore.get(actionId);
      if (!action?.check || action.checkOutcome) continue;

      const actorSkill = resolveSkillValue(
        action.check.skillId,
        skillsOf(action.command.actorId),
        dgsm.getNpcProfile(action.command.actorId)?.languages,
        action.check.language
      );
      if (!actorSkill) continue;

      const outcome = resolveCheck({
        actorRoll: rollFor(
          action.command.actorId,
          actorSkill.canonicalSkillId,
          actorSkill.value
        ),
        requiredLevel: action.check.requiredLevel,
        ...(action.check.opposedBy
          ? { opposedBy: action.check.opposedBy }
          : {}),
        rollDefender: (characterId, skillId) => {
          // A defender is never asked to defend in a language, so no tongue
          // is threaded here: an opposed Languages check is not a thing.
          const defense = resolveSkillValue(skillId, skillsOf(characterId));
          return defense
            ? {
                ok: true,
                record: rollFor(
                  characterId,
                  defense.canonicalSkillId,
                  defense.value
                ),
              }
            : { ok: false, reason: `unknown defense skill "${skillId}"` };
        },
      });
      if (outcome.ok) {
        action.checkOutcome = outcome.check;
      } else {
        // Never silent. A check that cannot be rolled discards BOTH sides'
        // dice and leaves the Engine judging the ending with no roll in
        // front of it; the validator refuses the known cause (a defense
        // skill outside the catalog), and anything that still reaches here
        // is a fault worth seeing.
        console.warn(
          `[TickEngine] ${actionId}: check not rolled — ${outcome.error}`
        );
      }
    }
  }

  // --- lifecycle helpers ---

  private applyTransition(
    action: EngineAction,
    t: ActionTransition,
    now: GameTime
  ): void {
    if (action.status === "queued" && t.to !== "queued") {
      action.startedAt = now;
    }
    action.status = t.to;
    action.lastAdvancedAt = now;
    if (t.durationSeconds !== undefined) {
      action.durationSeconds = t.durationSeconds;
    }
    if (t.to === "active") {
      if (t.nextWakeAt !== undefined) action.nextWakeAt = t.nextWakeAt;
    } else {
      action.nextWakeAt = undefined;
    }
  }

  /** A start that sets off for another place without citing one never
   *  starts: no route can be read from words that name no place, and
   *  settling it anyway narrated the arrival while the actor stayed put.
   *  It fails the minute it was decided, spends no time, and the actor is
   *  told why (`fallbackFact`). */
  private refuseUncitedDeparture(
    command: ActionCommand,
    now: GameTime
  ): ActionTransition | undefined {
    const action = this.deps.actionStore.get(
      actionIdForCommand(command.commandId)
    );
    const position = this.deps.dgsm.getCharacterPosition(command.actorId);
    if (!action || !position) return undefined;
    const fromId = this.deps.dgsm.resolveLocationId(position);
    const t: ActionTransition = {
      actionId: action.id,
      actorId: command.actorId,
      from: action.status,
      to: "failed",
      progressDeltaSeconds: 0,
      reason: `start refused: the action leaves ${fromId} but cites no place to go to`,
      uncitedDeparture: { fromId },
    };
    this.applyTransition(action, t, now);
    return t;
  }

  /** A place as the person standing in it would name it. */
  private placeName(id: string): string {
    const { dgsm } = this.deps;
    return (
      dgsm.getScene(id)?.name ?? dgsm.getTopology?.()?.roads.get(id)?.name ?? id
    );
  }

  /**
   * What the actor is told when an action ended without the Engine narrating
   * it. This is the only account they will get, so it has to be an account —
   * something that happened to them, in words about the world.
   *
   * The route case earns its own sentence. Handed the engine's own diagnostic
   * ("route hop … is not a single stretch"), the renderer had nothing
   * experiential to work with and rendered a dizzy spell; the character read
   * that as his own confusion and re-stated the SAME wrong route twice more.
   * The truth is narrower and far more useful to him: the way he had in mind
   * runs between two places that are not joined, and he never set off.
   */
  private fallbackFact(t: ActionTransition, action: EngineAction): string {
    const what = `「${action.command.description}」`;
    if (t.unstatedHop) {
      const from = this.placeName(t.unstatedHop.fromId);
      const to = this.placeName(t.unstatedHop.toId);
      // Not "you misremembered": in both observed cases every memory the
      // actor held was correct and they had joined two of them. Saying the
      // memory was wrong sends them to doubt their own head — which is
      // exactly what both of them then did.
      return `${t.actorId} 没有出发。他心里那条路要从「${from}」接到「${to}」，可这两处之间并没有一条路——不是他记错了什么，是这两段本来就接不上。他还在原地，${what} 一步也没有开始，时间也没有花掉；要去别处，得走一条他确实知道通向那里的路。`;
    }
    if (t.notAboard) {
      const vehicle =
        this.deps.dgsm.getVehicle?.(t.notAboard.vehicleId)?.name ??
        t.notAboard.vehicleId;
      // The same narrowness as the route case: not "the action failed" but
      // the one fact that lets him fix it — he is standing beside the
      // vehicle, not in it.
      return `${t.actorId} 没有出发。他不在「${vehicle}」里——车停在原地，他还站在车外，方向盘不在他手上。${what} 一步也没有开始，时间也没有花掉；要开这辆车，得先上车。`;
    }
    if (t.uncitedDeparture) {
      const here = this.placeName(t.uncitedDeparture.fromId);
      // Narrow again: not that the way is barred, but that they never named
      // where they were going — a place they did not point at is not a
      // place their feet can be set toward.
      return `${t.actorId} 没有出发。他要离开「${here}」去别处，却没有指明去的是哪一处地方——没有指明的去处，脚下就没有路。他还在「${here}」，${what} 一步也没有开始，时间也没有花掉；要去别处，得指明要去的那个地方。`;
    }
    if (t.to === "completed") {
      return `${t.actorId} 的行动${what}结束了${t.reason ? `：${t.reason}` : "，没有留下可见的变化"}`;
    }
    return `${t.actorId} 的行动${what}没有进行下去（${t.to}）${
      t.reason ? `：${t.reason}` : "，没有留下可见的变化"
    }`;
  }

  private toCharacterAction(
    action: EngineAction,
    t: ActionTransition,
    now: GameTime
  ): CharacterAction {
    const command = action.command;
    return {
      characterId: command.actorId,
      handleId: action.id,
      stepGroupId: action.id,
      stepIndex: 0,
      definitionId: "act",
      actionText: command.description,
      sceneId: command.issuedSceneId,
      referencedEntities: command.objectRefs.map((r) => ({
        id: r.id,
        kind: r.kind,
      })),
      impact: 2,
      activatedAt: action.startedAt ?? action.submittedAt,
      completedAt: now,
      outcome: {
        stateChanges: [],
        elapsedMinutes: Math.round(action.progressSeconds / 60),
        // The emitter has always read `narrative` into the persisted event's
        // `outcome`; nothing ever wrote it, so every failed row in the log
        // said only that something ended. The reason is the whole value of
        // the row.
        ...(t.reason ? { narrative: t.reason } : {}),
      },
    };
  }

  // --- anchor subsystem passes (unchanged mechanics) ---

  private anchorIdsFor(kind: AnchorSubsystem["anchorKind"]): string[] {
    const dgsm = this.deps.dgsm;
    switch (kind) {
      case "scene":
        return dgsm.getAllSceneIds().slice().sort();
      // Same rule as makeDGSMFeatureReadContext.getAllRegionIds — see
      // implicitRegionIds in featureReadContext.ts for why the outdoors
      // counts as a region even though no scene names it as a parent.
      case "region":
        return implicitRegionIds(dgsm);
      case "character":
        return dgsm
          .getState()
          .npcCharacters.filter((n) => dgsm.isNpcAlive(n.id))
          .map((n) => n.id)
          .sort();
      case "global":
        return ["global"];
    }
  }

  private rehydrateAnchorInstancesFromDGSM(registry: SubsystemRegistry): void {
    if (this.anchorInstancesRehydrated) return;
    this.anchorInstancesRehydrated = true;
    const dgsm = this.deps.dgsm;
    for (const sub of registry.getAnchorSubsystems()) {
      const all = dgsm.getAllScopedFeatureStates<unknown>(
        sub.id,
        sub.anchorKind
      );
      for (const { key } of all) {
        this.activeAnchorInstances.add(`${sub.id}:${key}`);
      }
    }
  }

  private runAnchorLifecyclePass(
    registry: SubsystemRegistry,
    buffer: StateChange[]
  ): void {
    const dgsm = this.deps.dgsm;
    for (const sub of registry.getAnchorSubsystems()) {
      const ctx = makeDGSMFeatureReadContext(dgsm, {
        callerFeatureId: sub.id,
        callerScope: sub.anchorKind,
      });
      const anchorIds = this.anchorIdsFor(sub.anchorKind);
      for (const anchorId of anchorIds) {
        const key = `${sub.id}:${anchorId}`;
        const shouldBe = sub.shouldExist(anchorId, ctx);
        const isActive = this.activeAnchorInstances.has(key);
        if (shouldBe && !isActive) {
          this.activeAnchorInstances.add(key);
          const existing = dgsm.getScopedFeatureState<unknown>(
            sub.id,
            sub.anchorKind,
            anchorId
          );
          if (existing === undefined) {
            buffer.push(...sub.initialState(anchorId, ctx));
          }
        } else if (!shouldBe && isActive) {
          this.activeAnchorInstances.delete(key);
          buffer.push({
            kind: "feature.removeState",
            featureId: sub.id,
            key: anchorId,
          });
        }
      }
    }
  }

  private runUnifiedOnTickPass(
    registry: SubsystemRegistry,
    buffer: StateChange[],
    elapsedSeconds: number
  ): void {
    const dgsm = this.deps.dgsm;
    for (const sub of registry.getAnchorSubsystems()) {
      const ctx = makeDGSMFeatureReadContext(dgsm, {
        callerFeatureId: sub.id,
        callerScope: sub.anchorKind,
        elapsedSeconds,
      });
      for (const anchorId of this.anchorIdsFor(sub.anchorKind)) {
        if (!this.activeAnchorInstances.has(`${sub.id}:${anchorId}`)) continue;
        buffer.push(...sub.onTick(anchorId, ctx));
      }
    }
  }

  // --- misc helpers ---

  private minutesOfDay(tickTime: string): number {
    const [h, m] = tickTime.split(":").map(Number);
    return h * 60 + m;
  }
}
