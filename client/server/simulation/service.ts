import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PrismaClient } from "@prisma/client";
import { WebSocket } from "ws";
import { Applier } from "../../../src/engine/core/applier.js";
import type { StateChange } from "../../../src/engine/core/types.js";
import {
  WEATHER_FEATURE_ID,
  WEATHER_TRANSITION_EVENT,
  type WeatherRegionState,
  type WeatherType,
  buildWeatherSetChanges,
} from "../../../src/engine/subsystem/weather.js";
import {
  type WeatherJudgeFn,
  judgeWeather,
} from "../../../src/engine/weather/weatherEngine.js";
import {
  EMPTY_WEATHER_JUDGEMENT,
  buildWeatherJudgementRequest,
  weatherJudgementChanges,
} from "../../../src/engine/weather/weatherJudgement.js";
import { NpcMemoryManager } from "../../../src/memory/NpcMemoryManager.js";
import { ModelProviderName } from "../../../src/models/types.js";
import { resolveDisplayLocationName } from "../../../src/planning/sceneMapFormatter.js";
import { PLAYER_STATE_KEY } from "../../../src/player/playerState.js";
import { EmbeddingClient } from "../../../src/rag/embedding.js";
import { seedNpcLongTermIntents } from "../../../src/roleSim/seedIntents.js";
import { resolveModuleIdByName } from "../../../src/shared/agents/memory/database/moduleScope.js";
import { resolveEmailId } from "../../../src/shared/agents/memory/database/userContext.js";
import {
  PENDING_DELIVERY_KEY,
  SimulationRunner,
  WAKE_SCHEDULE_KEY,
} from "../../../src/simulation/SimulationRunner.js";
import {
  deleteSimulationRuntime,
  listSimulationRuntimeRecords,
  loadSimulationRuntime,
  runtimeToStatus,
} from "../../../src/simulation/runtimePersistence.js";
import type {
  SimulationConfig,
  SimulationEvent,
  SimulationStatus,
} from "../../../src/simulation/types.js";
import {
  type DynamicGameState,
  DynamicGameStateManager,
} from "../../../src/state/DynamicGameState.js";
import { initializeCompleteDynamicGameState } from "../../../src/state/DynamicGameStateLoader.js";
import { datePart, makeDateTime } from "../../../src/state/gameClock.js";
import { importModule } from "../../../src/state/moduleImporter.js";
import type { TownTopology } from "../../../src/state/topologyTypes.js";
import { WebSocketManager } from "../websocket/WebSocketManager.js";

const runners = new Map<string, SimulationRunner>();
const pendingRunnerLoads = new Map<
  string,
  Promise<SimulationRunner | undefined>
>();
const DEFAULT_WEATHER_INTENSITY = 3;

async function ensureModuleIdForSimulation(
  prisma: PrismaClient,
  moduleName: string,
  emailId?: string
): Promise<string | null> {
  const existingModuleId = await resolveModuleIdByName(moduleName, emailId);
  if (existingModuleId) {
    return existingModuleId;
  }

  const moduleDir = path.join(process.cwd(), "data", "Mods", moduleName);
  if (!fs.existsSync(moduleDir)) {
    return null;
  }

  await importModule({
    prisma,
    moduleDir,
    moduleName,
    emailId,
  });

  return resolveModuleIdByName(moduleName, emailId);
}

function resolveTopLevelLocationId(
  locationId: string,
  topology: TownTopology | null,
  dgsm: DynamicGameStateManager
): string | null {
  const scene = dgsm.getState().scenes.get(locationId);
  if (scene?.parentLocationId) return scene.parentLocationId;
  if (scene) return "OUTDOOR";

  const road = topology?.roads.get(locationId);
  if (road?.parentLocationId) return road.parentLocationId;

  if (locationId === "OUTDOOR") return locationId;
  return null;
}

/**
 * Wire WebSocket broadcast on a runner.
 * Events are persisted directly by SimulationRunner.
 */
function wireEventListener(runner: SimulationRunner, sessionId: string): void {
  runner.setBroadcastCallback((events) => {
    const wsManager = WebSocketManager.getInstance();
    if (!wsManager) return;
    const clients = wsManager.getSimulationClients(sessionId);
    for (const event of events) {
      const message = JSON.stringify({ type: "simulation_event", event });
      for (const [, client] of clients) {
        if (client.ws.readyState === WebSocket.OPEN) {
          try {
            client.ws.send(message);
          } catch {
            // ignore send errors
          }
        }
      }
    }
  });
}

function buildSimulationBundle(params: {
  prisma: PrismaClient;
  gameState: DynamicGameState;
  config: SimulationConfig;
  language: string;
}): {
  runner: SimulationRunner;
  dgsm: DynamicGameStateManager;
  memoryManager: NpcMemoryManager;
} {
  const dgsm = new DynamicGameStateManager(params.gameState);
  const provider =
    (process.env.MODEL_PROVIDER as ModelProviderName) ??
    ModelProviderName.OPENAI;
  const embedClient = new EmbeddingClient(provider);
  const memoryManager = new NpcMemoryManager(
    params.prisma,
    embedClient,
    params.language
  );

  const runner = new SimulationRunner({
    config: params.config,
    dgsm,
    language: params.language,
    memoryManager,
    prisma: params.prisma,
  });

  return { runner, dgsm, memoryManager };
}

export function getRunnerFromMemory(
  sessionId: string
): SimulationRunner | undefined {
  return runners.get(sessionId);
}

export async function getRunner(
  prisma: PrismaClient,
  sessionId: string
): Promise<SimulationRunner | undefined> {
  const existing = runners.get(sessionId);
  if (existing) return existing;

  // Status, player view and controls can reach a saved session together.
  // Share the same runner so its player operations use one tick lock.
  const pending = pendingRunnerLoads.get(sessionId);
  if (pending) return pending;
  const load = restoreRunner(prisma, sessionId);
  pendingRunnerLoads.set(sessionId, load);
  try {
    return await load;
  } finally {
    pendingRunnerLoads.delete(sessionId);
  }
}

async function restoreRunner(
  prisma: PrismaClient,
  sessionId: string
): Promise<SimulationRunner | undefined> {
  const runtime = await loadSimulationRuntime(prisma, sessionId);
  if (!runtime) return undefined;

  const persistedTickEngineState = (
    runtime.gameState as Record<string, unknown>
  )._tickEngine as
    | {
        queue: unknown[];
        dexByActor: Record<string, number>;
      }
    | undefined;
  const gameState = DynamicGameStateManager.deserialize(runtime.gameState);
  const { runner } = buildSimulationBundle({
    prisma,
    gameState,
    config: runtime.config,
    language: runtime.language,
  });
  runner.hydrateFromRuntime({
    state: runtime.simulationState,
    ticksExecuted: runtime.tick,
    stopReason: runtime.stopReason,
    persistedTickEngineState: persistedTickEngineState as
      | Parameters<
          typeof runner.hydrateFromRuntime
        >[0]["persistedTickEngineState"]
      | undefined,
    persistedPlayerState: (runtime.gameState as Record<string, unknown>)[
      PLAYER_STATE_KEY
    ],
    persistedPendingDelivery: (runtime.gameState as Record<string, unknown>)[
      PENDING_DELIVERY_KEY
    ],
    persistedWakeSchedule: (runtime.gameState as Record<string, unknown>)[
      WAKE_SCHEDULE_KEY
    ],
  });
  runner.setModuleName(runtime.moduleName ?? "");
  if (runtime.simulationState === "running") {
    await runner.saveRuntime();
  }
  wireEventListener(runner, sessionId);
  runners.set(sessionId, runner);
  return runner;
}

export async function resolveSessionByModuleName(
  prisma: PrismaClient,
  moduleName: string,
  emailId?: string
): Promise<string | null> {
  const runtimes = await listSimulationRuntimeRecords(prisma, emailId);
  const match = runtimes.find((r) => r.moduleName === moduleName);
  return match?.sessionId ?? null;
}

export async function resolveSessionByModuleNamePublic(
  prisma: PrismaClient,
  moduleName: string
): Promise<string | null> {
  const runtimes = await listSimulationRuntimeRecords(prisma);
  const match = runtimes.find((r) => r.moduleName === moduleName);
  return match?.sessionId ?? null;
}

export async function listSimulations(
  prisma: PrismaClient,
  emailId?: string
): Promise<(SimulationStatus & { sessionId: string; moduleName?: string })[]> {
  const runtimes = await listSimulationRuntimeRecords(prisma, emailId);

  return runtimes.map((runtime) => {
    const liveRunner = runners.get(runtime.sessionId);
    const effectiveRuntime =
      !liveRunner && runtime.simulationState === "running"
        ? { ...runtime, simulationState: "paused" as const }
        : runtime;
    return {
      sessionId: runtime.sessionId,
      moduleName: liveRunner?.getModuleName() ?? runtime.moduleName,
      ...(liveRunner
        ? liveRunner.getStatus()
        : runtimeToStatus(effectiveRuntime)),
    };
  });
}

function getOutdoorWeatherRegionIds(dgsm: DynamicGameStateManager): string[] {
  const regionIds = new Set<string>();
  const state = dgsm.getState();

  for (const scene of state.scenes.values()) {
    if (!scene.indoor) {
      regionIds.add(scene.parentLocationId ?? "OUTDOOR");
    }
  }
  for (const [, road] of state.roads) {
    regionIds.add(road.parentLocationId ?? "OUTDOOR");
  }

  return Array.from(regionIds);
}

export async function applyGlobalWeather(
  dgsm: DynamicGameStateManager,
  weather: WeatherType,
  weatherJudgeFn: WeatherJudgeFn = judgeWeather
): Promise<void> {
  const regionIds = getOutdoorWeatherRegionIds(dgsm);
  const intensity = weather === "clear" ? 0 : DEFAULT_WEATHER_INTENSITY;
  const changes: StateChange[] = [];

  for (const regionId of regionIds) {
    const transitionChanges = buildWeatherSetChanges(
      regionId,
      weather,
      intensity,
      dgsm,
      true
    );
    const stateChange = transitionChanges.find(
      (change) =>
        change.kind === "feature.setState" &&
        change.featureId === WEATHER_FEATURE_ID &&
        change.key === regionId
    );
    if (!stateChange || stateChange.kind !== "feature.setState") continue;
    const state = stateChange.state as WeatherRegionState;
    const clear = weather === "clear" || intensity <= 0;
    const request = buildWeatherJudgementRequest(dgsm, regionId, state);
    const judged = clear
      ? { ok: true as const, judgement: EMPTY_WEATHER_JUDGEMENT }
      : await weatherJudgeFn(request);

    // The environment aggregate is rebuilt by the normal subsystem flush on
    // the next tick. Applying only weather's contribution here would erase
    // simultaneous sun/hazard contributions from the current reading.
    changes.push(
      ...transitionChanges.filter(
        (change) =>
          change.kind !== "environment.contribute" &&
          change.kind !== "environment.cap" &&
          (change.kind !== "event.emit" ||
            change.event.type !== WEATHER_TRANSITION_EVENT)
      )
    );
    if (judged.ok) {
      changes.push(
        ...weatherJudgementChanges(regionId, state, judged.judgement)
      );
    } else {
      console.warn(
        `[SimulationService] weather judgement for ${regionId} failed: ${judged.failure} — passages and conditions left as they were`
      );
    }
  }

  const applier = new Applier(
    dgsm,
    new Map([[WEATHER_FEATURE_ID, "region" as const]])
  );
  applier.flush(changes, dgsm.getGameDateTime());
}

export async function createSimulation(
  prisma: PrismaClient,
  moduleName: string,
  _userId: string,
  language = "en",
  config?: Partial<SimulationConfig> & { weather?: WeatherType }
): Promise<{ sessionId: string; status: SimulationStatus }> {
  const sessionId = randomUUID();
  const emailId = resolveEmailId();
  const moduleId = await ensureModuleIdForSimulation(
    prisma,
    moduleName,
    emailId
  );
  if (!moduleId) {
    throw new Error(`Module "${moduleName}" not found`);
  }

  const gameState = await initializeCompleteDynamicGameState({
    sessionId,
    moduleName,
    emailId,
    language,
  });
  if (!gameState) {
    throw new Error(
      `Failed to initialize game state for module "${moduleName}"`
    );
  }

  const { runner, dgsm, memoryManager } = buildSimulationBundle({
    prisma,
    gameState,
    config: {
      sessionId,
      moduleId,
      mode: config?.mode ?? "paused",
      tickIntervalMs: config?.tickIntervalMs,
      maxDays: config?.maxDays,
      stopEvents: config?.stopEvents,
      syncRealTime: config?.syncRealTime,
      realTimeBufferMinutes: config?.realTimeBufferMinutes,
    },
    language,
  });

  // Apply initial weather if specified
  if (config?.weather && config.weather !== "clear") {
    await applyGlobalWeather(dgsm, config.weather);
  }

  // Decision 22 — F3 helper writes long_term_intent memory entries directly.
  await seedNpcLongTermIntents({
    npcs: dgsm.getState().npcCharacters,
    sessionId,
    moduleId,
    memoryManager,
    gameDateTime: dgsm.getGameDateTime(),
  });
  if (config?.syncRealTime) {
    runner.enableRealTimeSync(config.realTimeBufferMinutes ?? 0);
  }
  runner.setModuleName(moduleName);
  await runner.saveRuntime();

  wireEventListener(runner, sessionId);
  runners.set(sessionId, runner);

  return { sessionId, status: runner.getStatus() };
}

async function requireRunner(
  prisma: PrismaClient,
  sessionId: string
): Promise<SimulationRunner> {
  const runner = await getRunner(prisma, sessionId);
  if (!runner) throw new Error(`Simulation ${sessionId} not found`);
  return runner;
}

export async function startSimulation(
  prisma: PrismaClient,
  sessionId: string
): Promise<void> {
  const runner = await requireRunner(prisma, sessionId);
  await runner.start();
}

export async function pauseSimulation(
  prisma: PrismaClient,
  sessionId: string
): Promise<void> {
  const runner = await requireRunner(prisma, sessionId);
  await runner.pauseAtTickBoundary();
}

export async function resumeSimulation(
  prisma: PrismaClient,
  sessionId: string
): Promise<void> {
  const runner = await requireRunner(prisma, sessionId);
  await runner.resume();
}

export async function stepSimulation(
  prisma: PrismaClient,
  sessionId: string,
  ticks = 1
): Promise<void> {
  const runner = await requireRunner(prisma, sessionId);
  await runner.step(ticks);
}

export async function stopSimulation(
  prisma: PrismaClient,
  sessionId: string
): Promise<void> {
  const runner = await requireRunner(prisma, sessionId);
  await runner.stop();
  runners.delete(sessionId);
}

export async function deleteSimulation(
  prisma: PrismaClient,
  sessionId: string
): Promise<void> {
  // Stop the runner if it's active in memory
  const runner =
    runners.get(sessionId) ??
    (await pendingRunnerLoads.get(sessionId)?.catch(() => undefined));
  if (runner) {
    try {
      await runner.stop();
    } catch {
      // Ignore stop errors — we're deleting anyway
    }
    runners.delete(sessionId);
  }
  // Delete session record (cascades to all related tables)
  await deleteSimulationRuntime(prisma, sessionId);
}

export async function getSimulationStatus(
  prisma: PrismaClient,
  sessionId: string
): Promise<SimulationStatus> {
  const runner = await requireRunner(prisma, sessionId);
  return runner.getStatus();
}

export async function getSimulationEvents(
  prisma: PrismaClient,
  sessionId: string,
  filters?: {
    type?: string;
    npcId?: string;
    gameDate?: string;
    startDate?: string;
    startTime?: string;
    endDate?: string;
    endTime?: string;
    maxTick?: number;
    parentLocationId?: string;
  }
): Promise<SimulationEvent[]> {
  const where: Record<string, unknown> = { sessionId };
  if (filters?.type) where.type = filters.type;
  if (filters?.npcId) where.actorNpcId = filters.npcId;
  if (typeof filters?.maxTick === "number") {
    where.tick = { lte: filters.maxTick };
  }
  if (filters?.gameDate) {
    where.gameDateTime = { startsWith: filters.gameDate };
  } else if (filters?.startDate || filters?.endDate) {
    const gameDateTimeRange: Record<string, string> = {};
    if (filters?.startDate) {
      gameDateTimeRange.gte = makeDateTime(
        filters.startDate,
        filters.startTime ?? "00:00"
      );
    }
    if (filters?.endDate) {
      gameDateTimeRange.lte = makeDateTime(
        filters.endDate,
        filters.endTime ?? "23:59"
      );
    }
    where.gameDateTime = gameDateTimeRange;
  }

  const rows = await prisma.simulationEvent.findMany({
    where,
    orderBy: [{ tick: "asc" }, { timestamp: "asc" }],
  });

  let filteredRows = rows;

  if (filters?.parentLocationId) {
    const runner = await requireRunner(prisma, sessionId);
    const dgsm = runner.getDgsm();
    const topology = dgsm.getTopology();

    filteredRows = filteredRows.filter((row) => {
      const parentLocationId = resolveTopLevelLocationId(
        row.location,
        topology,
        dgsm
      );
      return parentLocationId === filters.parentLocationId;
    });
  }

  return filteredRows as unknown as SimulationEvent[];
}

export interface NpcTimelineEntry {
  id: string;
  npcId: string;
  type: "event" | "witness";
  content: string;
  gameDateTime: string;
  location: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export async function getNpcTimeline(
  prisma: PrismaClient,
  sessionId: string,
  npcId: string,
  filters?: {
    gameDate?: string;
    endTime?: string;
  }
): Promise<NpcTimelineEntry[] | null> {
  const runner = await getRunner(prisma, sessionId);
  if (!runner) return null;
  const dgsm = runner.getDgsm();

  let gameDate = filters?.gameDate;
  if (typeof gameDate !== "string") {
    const runtime = await loadSimulationRuntime(prisma, sessionId);
    const runtimeDateTime = runtime?.gameState.gameDateTime;
    gameDate =
      typeof runtimeDateTime === "string"
        ? datePart(runtimeDateTime)
        : undefined;
  }

  const where: Record<string, unknown> = {
    sessionId,
    npcId,
    type: { in: ["event", "witness"] },
  };

  if (typeof gameDate === "string") {
    where.gameDateTime = filters?.endTime
      ? {
          gte: makeDateTime(gameDate, "00:00"),
          lte: makeDateTime(gameDate, filters.endTime),
        }
      : { startsWith: gameDate };
  }

  const rows = await prisma.npcMemory.findMany({
    where,
    orderBy: [{ gameDateTime: "desc" }, { createdAt: "desc" }],
    take: 200,
  });

  return rows.map((row) => ({
    id: row.id,
    npcId: row.npcId,
    type: row.type as "event" | "witness",
    content: row.content,
    gameDateTime: row.gameDateTime,
    location: row.location
      ? resolveDisplayLocationName(dgsm, row.location)
      : null,
    metadata: (row.metadata as Record<string, unknown> | null) ?? null,
    createdAt: row.createdAt.toISOString(),
  }));
}
