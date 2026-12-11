import axios from "axios";
import type { SimulationEvent } from "../hooks/useSimulationWebSocket.js";
import { api } from "./api.js";

export type SimulationWeather =
  | "clear"
  | "rain"
  | "fog"
  | "storm"
  | "snow"
  | "extreme_heat"
  | "extreme_cold";

// Local type definition — mirrors backend CharacterPosition union.
// Do NOT import from src/ — that breaks Vite bundling.
export type CharacterPosition =
  | { type: "junction"; junctionId: string }
  | { type: "road"; roadId: string; position: number }
  | { type: "scene"; sceneId: string };

export interface TopologyResponse {
  junctions: Array<{
    id: string;
    name: string;
    parentLocationId: string;
    connectedSceneIds: string[];
  }>;
  roads: Array<{
    id: string;
    name: string;
    parentLocationId: string;
    endpointA: string;
    endpointB: string;
    travelTimeMinutes: number;
    alongConnections: Array<{ sceneId: string; position: number }>;
  }>;
  scenes: Array<{
    id: string;
    name: string;
    description: string;
    parentLocationId: string;
    conditions: Array<{
      description: string;
      mechanicalEffect?: {
        skillPenalty?: Array<{ skill: string; delta: number }>;
        blocked?: boolean;
      };
    }>;
    connections: Array<{ targetId: string; description?: string }>;
  }>;
  scenarioOutlines: Array<{
    id: string;
    name: string;
    description: string;
    entrySceneId?: string;
    residents?: string[];
    subSceneCount: number;
  }>;
  transportEdges: Array<{
    fromLocationId: string;
    toLocationId: string;
    streetSceneId: string;
    travelTimeMinutes: number;
  }>;
}

export interface NpcStatusInfo {
  npcId: string;
  name: string;
  hp: number;
  maxHp: number;
  san: number;
  maxSan: number;
  currentAction: string | null;
  location: string;
  inventory: Array<{ id: string; name: string; description?: string }>;
  isAlive: boolean;
  // Profile fields
  occupation?: string;
  age?: number;
  gender?: string;
  appearance?: string;
  personality?: string;
  background?: string;
  backstory?: string;
  residence?: string;
  longTermIntent?: string;
}

export interface SimulationStatus {
  state: "initializing" | "running" | "paused" | "stopped" | "completed";
  currentDateTime: string;
  ticksExecuted: number;
  stopReason?: string;
  moduleName?: string;
  mapsPrefix?: string;
  weather?: string;
  /** While running: the instant the next step runs the world to. */
  nextEventAt?: string;
  /** The player's speed (game minutes per real minute). */
  speed?: number;
  /** The world is running the player's act through, back to back. */
  followingThrough?: boolean;
}

export interface SimulationListItem {
  sessionId: string;
  moduleName?: string;
  state: "initializing" | "running" | "paused" | "stopped" | "completed";
  currentDateTime: string;
  ticksExecuted: number;
}

// Simulation lifecycle
export async function createSimulation(params: {
  moduleName: string;
  language?: string;
  config?: {
    tickIntervalMs?: number;
    maxDays?: number;
    weather?: SimulationWeather;
    syncRealTime?: boolean;
    realTimeBufferMinutes?: number;
  };
}): Promise<{ sessionId: string }> {
  const { data } = await api.post("/simulation", params);
  return data;
}

export async function listSimulations(): Promise<SimulationListItem[]> {
  const { data } = await api.get("/simulations");
  return data.simulations;
}

export async function resolveModuleName(moduleName: string): Promise<string> {
  const { data } = await api.get(
    `/simulation/resolve/${encodeURIComponent(moduleName)}`
  );
  return data.sessionId;
}

/** Public resolve — no auth headers, no 401 interceptor redirect. */
export async function resolveModuleNamePublic(
  moduleName: string
): Promise<string> {
  const { data } = await axios.get(
    `/api/simulation/resolve/${encodeURIComponent(moduleName)}`
  );
  return data.sessionId;
}

export async function deleteSimulation(sessionId: string): Promise<void> {
  await api.delete(`/simulation/${sessionId}`);
}

// Map viewer API calls
export async function fetchTopology(
  sessionId: string
): Promise<TopologyResponse> {
  const { data } = await api.get(`/simulation/${sessionId}/topology`);
  return data;
}

export async function fetchPositions(
  sessionId: string
): Promise<Record<string, CharacterPosition>> {
  const { data } = await api.get(`/simulation/${sessionId}/positions`);
  return data.positions;
}

export async function fetchNpcStatuses(
  sessionId: string
): Promise<NpcStatusInfo[]> {
  const { data } = await api.get(`/simulation/${sessionId}/npc-statuses`);
  return data.statuses;
}

export async function fetchStatus(
  sessionId: string
): Promise<SimulationStatus> {
  const { data } = await api.get(`/simulation/${sessionId}/status`);
  return data;
}

export async function startSimulation(sessionId: string): Promise<void> {
  await api.post(`/simulation/${sessionId}/start`);
}

export async function pauseSimulation(sessionId: string): Promise<void> {
  await api.post(`/simulation/${sessionId}/pause`);
}

export async function stepSimulation(
  sessionId: string,
  ticks = 1
): Promise<void> {
  await api.post(`/simulation/${sessionId}/step`, { ticks });
}

export async function stopSimulation(sessionId: string): Promise<void> {
  await api.post(`/simulation/${sessionId}/stop`);
}

export async function updateSpeed(
  sessionId: string,
  tickIntervalMs: number
): Promise<void> {
  await api.put(`/simulation/${sessionId}/config`, { tickIntervalMs });
}

export async function updateMaxDays(
  sessionId: string,
  maxDays: number
): Promise<void> {
  await api.put(`/simulation/${sessionId}/config`, { maxDays });
}

export async function updateWeather(
  sessionId: string,
  weather: SimulationWeather
): Promise<void> {
  await api.put(`/simulation/${sessionId}/config`, { weather });
}

export async function updateSyncRealTime(
  sessionId: string,
  syncRealTime: boolean,
  realTimeBufferMinutes?: number
): Promise<void> {
  await api.put(`/simulation/${sessionId}/config`, {
    syncRealTime,
    realTimeBufferMinutes,
  });
}

export interface PlaybackStatus {
  buffered: number;
  displayTick: number;
  simulationTick: number;
  isPlaying: boolean;
  displayStartTime?: number;
  timeUntilStart?: number;
  displayGameDateTime?: string;
}

export async function fetchPlaybackStatus(
  sessionId: string
): Promise<PlaybackStatus> {
  const { data } = await api.get(`/simulation/${sessionId}/playback-status`);
  return data;
}

export interface SimulationEventFilters {
  npcId?: string;
  gameDate?: string;
  startDate?: string;
  startTime?: string;
  endDate?: string;
  endTime?: string;
  maxTick?: number;
  parentLocationId?: string;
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

export interface NpcTimelineFilters {
  gameDate?: string;
  endTime?: string;
}

export async function fetchEvents(
  sessionId: string,
  filters?: SimulationEventFilters
): Promise<SimulationEvent[]> {
  const { data } = await api.get(`/simulation/${sessionId}/events`, {
    params: filters,
  });
  return data.events;
}

export async function fetchNpcTimeline(
  sessionId: string,
  npcId: string,
  filters?: NpcTimelineFilters
): Promise<NpcTimelineEntry[]> {
  const { data } = await api.get(
    `/simulation/${sessionId}/npcs/${encodeURIComponent(npcId)}/timeline`,
    {
      params: filters,
    }
  );
  return data.entries;
}
