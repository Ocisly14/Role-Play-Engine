// Hard-coded mirror of src/engine/rules/skillCatalog.ts — the `id` is the
// catalog name the backend expects as `skillId`. Do NOT import server code.
export const SKILL_DOMAINS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "Knowledge & Craft", label: "学识与手艺" },
  { id: "Science & Nature", label: "科学与自然" },
  { id: "Investigation", label: "调查" },
  { id: "Athletics", label: "运动" },
  { id: "Swimming", label: "游泳" },
  { id: "Stealth & Security", label: "潜行与开锁" },
  { id: "Repair & Engineering", label: "修理与工程" },
  { id: "Land Vehicle Operation", label: "陆上驾驶" },
  { id: "Watercraft Operation", label: "驾船" },
  { id: "Aircraft Operation", label: "驾驶飞行器" },
  { id: "Survival & Navigation", label: "生存与导航" },
  { id: "Medicine", label: "医学" },
  { id: "Melee Combat", label: "格斗" },
  { id: "Ranged Combat", label: "射击" },
  { id: "Languages", label: "语言" },
  { id: "Occult", label: "神秘学" },
];

/** Where a new Grayhaven player may start (scene / road ids). */
export const START_RESIDENCES: ReadonlyArray<{ id: string; label: string }> = [
  { id: "SCN_motel", label: "汽车旅馆前院" },
  { id: "SCN_main_north", label: "主街北口" },
  { id: "ROAD_old_coast_road", label: "旧海岸公路" },
];

export const ATTRIBUTE_KEYS = [
  "STR",
  "CON",
  "DEX",
  "APP",
  "POW",
  "SIZ",
  "INT",
  "EDU",
] as const;

export type AttributeKey = (typeof ATTRIBUTE_KEYS)[number];

export const ATTRIBUTE_LABELS: Record<AttributeKey, string> = {
  STR: "力量",
  CON: "体质",
  DEX: "敏捷",
  APP: "外貌",
  POW: "意志",
  SIZ: "体型",
  INT: "智力",
  EDU: "教育",
};

/** Format an ISO gameDateTime as "YYYY-MM-DD HH:mm" (no timezone shift). */
export function formatGameTime(iso: string | undefined | null): string {
  if (!iso) return "—";
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
  return m ? `${m[1]} ${m[2]}` : iso;
}

/** Where the game clock stands `elapsedMs` of real time after `status` was
 *  read. The world steps from event to event; between two steps, while it
 *  runs at the player's speed (s game minutes per real minute = s game
 *  seconds per real second), the clock moves on — but never past the
 *  instant the next step runs to. Stopped, following through, or without a
 *  next step: the clock stands where the last step left it. */
export function interpolateClock(
  status: {
    state: string;
    currentDateTime: string;
    nextEventAt?: string;
    speed?: number;
    followingThrough?: boolean;
  },
  elapsedMs: number
): string {
  const { currentDateTime, nextEventAt, speed } = status;
  if (
    status.state !== "running" ||
    status.followingThrough ||
    !speed ||
    !nextEventAt ||
    nextEventAt <= currentDateTime
  ) {
    return currentDateTime;
  }
  const from = Date.parse(`${currentDateTime}Z`);
  const to = Date.parse(`${nextEventAt}Z`);
  if (Number.isNaN(from) || Number.isNaN(to)) return currentDateTime;
  const moved = Math.floor((Math.max(0, elapsedMs) / 1000) * speed) * 1000;
  return new Date(Math.min(to, from + moved)).toISOString().slice(0, 19);
}

/** A span of seconds in Chinese: "40 秒", "12 分钟", "2 小时 5 分钟". */
export function formatSpan(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} 秒`;
  const minutes = Math.round(s / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} 小时` : `${h} 小时 ${m} 分钟`;
}

/** Only the clock part, "HH:mm". */
export function formatClock(iso: string | undefined | null): string {
  if (!iso) return "";
  const m = /T(\d{2}:\d{2})/.exec(iso);
  return m ? m[1] : iso;
}

export type LabelLookup = (id: string) => string | undefined;
