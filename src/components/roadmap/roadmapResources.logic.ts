import { msg } from "./i18n";

export type ResourceProfile = "light" | "medium" | "heavy";
export type PcAvailabilityMode = "full" | "light-only" | "exclusive";
export type PcModeOverride = "auto" | PcAvailabilityMode;

export interface ResourceCost {
  readonly cpu: number;
  readonly gpu: number;
  readonly ram: number;
}

export const RESOURCE_PROFILE_ORDER: readonly ResourceProfile[] = ["light", "medium", "heavy"];

export const RESOURCE_PROFILE_META: Readonly<
  Record<
    ResourceProfile,
    {
      readonly label: string;
      readonly shortLabel: string;
      readonly color: string;
      readonly cost: ResourceCost;
    }
  >
> = {
  light: {
    label: msg("Light (non-intrusive)"),
    shortLabel: msg("Light"),
    color: "#22c55e",
    cost: { cpu: 1, gpu: 0, ram: 1 },
  },
  medium: {
    label: msg("Medium (compile / test)"),
    shortLabel: msg("Med Load"),
    color: "#f59e0b",
    cost: { cpu: 2, gpu: 1, ram: 2 },
  },
  heavy: {
    label: msg("Heavy (full build / GPU)"),
    shortLabel: msg("Heavy"),
    color: "#f43f5e",
    cost: { cpu: 4, gpu: 3, ram: 4 },
  },
};

export const PC_CAPACITY_PRESETS: readonly {
  readonly id: string;
  readonly label: string;
  readonly capacity: ResourceCost;
}[] = [
  { id: "laptop", label: msg("Laptop"), capacity: { cpu: 4, gpu: 2, ram: 4 } },
  { id: "workstation", label: msg("Workstation"), capacity: { cpu: 6, gpu: 4, ram: 6 } },
  { id: "high-end", label: msg("High-End PC"), capacity: { cpu: 10, gpu: 6, ram: 10 } },
];

export const PC_MODE_LABELS: Readonly<Record<PcAvailabilityMode, string>> = {
  full: msg("Full Autonomy"),
  "light-only": msg("Light Tasks Only"),
  exclusive: msg("PC Exclusive"),
};

/** Day of week: 0 = Sun, 1 = Mon, ..., 6 = Sat (matches Date.getDay()). */
export type DayOfWeek = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export const DAY_OF_WEEK_ORDER: readonly DayOfWeek[] = [1, 2, 3, 4, 5, 6, 0];

export const DAY_SHORT_LABELS: Readonly<Record<DayOfWeek, string>> = {
  0: msg("Sun"),
  1: msg("Mon"),
  2: msg("Tue"),
  3: msg("Wed"),
  4: msg("Thu"),
  5: msg("Fri"),
  6: msg("Sat"),
};

export interface PcScheduleBlock {
  readonly id: string;
  readonly label: string;
  readonly days: readonly DayOfWeek[];
  /** Start time in minutes since midnight [0..1439]. */
  readonly startMinute: number;
  /** End time in minutes since midnight [0..1440]. May be < startMinute for overnight wrap. */
  readonly endMinute: number;
  readonly mode: Exclude<PcAvailabilityMode, "full">;
  readonly enabled: boolean;
}

export interface PcResourceSettings {
  readonly capacity: ResourceCost;
  readonly override: PcModeOverride;
  readonly blocks: readonly PcScheduleBlock[];
}

const RESOURCE_SETTINGS_STORAGE_KEY = "chudcode:roadmap-pc-resources:v1";

export function createDefaultPcResourceSettings(): PcResourceSettings {
  return {
    capacity: { cpu: 6, gpu: 4, ram: 6 },
    override: "auto",
    blocks: [
      {
        id: "block-focus-light",
        label: "Active PC Session (Light tasks ok)",
        days: [1, 2, 3, 4, 5],
        startMinute: 9 * 60,
        endMinute: 17 * 60,
        mode: "light-only",
        enabled: false,
      },
      {
        id: "block-gaming-exclusive",
        label: "Full PC Use / Gaming",
        days: [0, 1, 2, 3, 4, 5, 6],
        startMinute: 20 * 60,
        endMinute: 23 * 60,
        mode: "exclusive",
        enabled: false,
      },
    ],
  };
}

export function isResourceProfile(value: unknown): value is ResourceProfile {
  return value === "light" || value === "medium" || value === "heavy";
}

export function inferResourceProfile(input: {
  readonly projectName?: string;
  readonly title: string;
  readonly summary?: string;
  readonly ownedPaths?: readonly string[];
}): ResourceProfile {
  const hay =
    `${input.projectName ?? ""} ${input.title} ${input.summary ?? ""} ${(input.ownedPaths ?? []).join(" ")}`.toLowerCase();
  if (
    hay.includes("buildcookrun") ||
    hay.includes(".umap") ||
    hay.includes("shipping") ||
    hay.includes("soak") ||
    hay.includes("blender") ||
    hay.includes("lumen") ||
    hay.includes("standalone") ||
    hay.includes("render") ||
    hay.includes("docker") ||
    hay.includes("video")
  ) {
    return "heavy";
  }
  if (
    hay.includes("smoke") ||
    hay.includes("shader") ||
    hay.includes(".asmdef") ||
    hay.includes("compile") ||
    hay.includes("benchmark") ||
    hay.includes("e2e")
  ) {
    return "medium";
  }
  return "light";
}

export function formatMinutesAsTime(minutes: number): string {
  const clamped = Math.max(0, Math.min(24 * 60, Math.round(minutes)));
  const h = Math.floor(clamped / 60) % 24;
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function parseTimeToMinutes(value: string): number | null {
  const match = value.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match?.[1] || !match[2]) return null;
  const h = Number.parseInt(match[1], 10);
  const m = Number.parseInt(match[2], 10);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

function blockMatchesTime(block: PcScheduleBlock, day: DayOfWeek, minuteOfDay: number): boolean {
  if (!block.enabled || block.days.length === 0) return false;
  if (block.startMinute === block.endMinute) return false;
  if (block.startMinute < block.endMinute) {
    return (
      block.days.includes(day) && minuteOfDay >= block.startMinute && minuteOfDay < block.endMinute
    );
  }
  // Overnight wrap (e.g. 22:00 -> 06:00)
  if (minuteOfDay >= block.startMinute) {
    return block.days.includes(day);
  }
  const prevDay = ((day + 6) % 7) as DayOfWeek;
  return minuteOfDay < block.endMinute && block.days.includes(prevDay);
}

export interface ActivePcModeResolution {
  readonly mode: PcAvailabilityMode;
  readonly source: "override" | "schedule" | "default";
  readonly activeBlock: PcScheduleBlock | null;
  readonly effectiveCapacity: ResourceCost;
}

export function resolveActivePcMode(
  settings: PcResourceSettings,
  nowDate: Date,
): ActivePcModeResolution {
  let mode: PcAvailabilityMode = "full";
  let source: ActivePcModeResolution["source"] = "default";
  let activeBlock: PcScheduleBlock | null = null;

  if (settings.override !== "auto") {
    mode = settings.override;
    source = "override";
  } else {
    const day = nowDate.getDay() as DayOfWeek;
    const minuteOfDay = nowDate.getHours() * 60 + nowDate.getMinutes();
    // Exclusive blocks take precedence over light-only blocks if overlapping.
    const matching = settings.blocks.filter((b) => blockMatchesTime(b, day, minuteOfDay));
    const exclusive = matching.find((b) => b.mode === "exclusive");
    const lightOnly = matching.find((b) => b.mode === "light-only");
    if (exclusive) {
      mode = "exclusive";
      source = "schedule";
      activeBlock = exclusive;
    } else if (lightOnly) {
      mode = "light-only";
      source = "schedule";
      activeBlock = lightOnly;
    }
  }

  const effectiveCapacity: ResourceCost =
    mode === "exclusive"
      ? { cpu: 0, gpu: 0, ram: 0 }
      : mode === "light-only"
        ? {
            cpu: Math.max(1, Math.floor(settings.capacity.cpu * 0.35)),
            gpu: 0,
            ram: Math.max(1, Math.floor(settings.capacity.ram * 0.35)),
          }
        : settings.capacity;

  return { mode, source, activeBlock, effectiveCapacity };
}

export function sumResourceUsage(profiles: readonly ResourceProfile[]): ResourceCost {
  return profiles.reduce<ResourceCost>(
    (acc, profile) => {
      const cost = RESOURCE_PROFILE_META[profile].cost;
      return {
        cpu: acc.cpu + cost.cpu,
        gpu: acc.gpu + cost.gpu,
        ram: acc.ram + cost.ram,
      };
    },
    { cpu: 0, gpu: 0, ram: 0 },
  );
}

export interface TaskAdmissionResult {
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly shortReason: string | null;
}

export function evaluateTaskAdmission(input: {
  readonly taskProfile: ResourceProfile;
  readonly runningUsage: ResourceCost;
  readonly activeMode: ActivePcModeResolution;
}): TaskAdmissionResult {
  const { taskProfile, runningUsage, activeMode } = input;
  if (activeMode.mode === "exclusive") {
    return {
      allowed: false,
      reason: "PC Exclusive mode is active. Pause new tasks until this window ends.",
      shortReason: msg("PC Exclusive"),
    };
  }
  if (activeMode.mode === "light-only" && taskProfile !== "light") {
    return {
      allowed: false,
      reason: "Light Tasks Only mode is active. Only non-intrusive light tasks are allowed.",
      shortReason: msg("Light only"),
    };
  }
  const cost = RESOURCE_PROFILE_META[taskProfile].cost;
  const cap = activeMode.effectiveCapacity;
  const bottlenecks: string[] = [];
  if (runningUsage.cpu + cost.cpu > cap.cpu) {
    bottlenecks.push(`CPU (${runningUsage.cpu + cost.cpu}/${cap.cpu})`);
  }
  if (cost.gpu > 0 && runningUsage.gpu + cost.gpu > cap.gpu) {
    bottlenecks.push(`GPU (${runningUsage.gpu + cost.gpu}/${cap.gpu})`);
  }
  if (runningUsage.ram + cost.ram > cap.ram) {
    bottlenecks.push(`RAM (${runningUsage.ram + cost.ram}/${cap.ram})`);
  }
  if (bottlenecks.length > 0) {
    return {
      allowed: false,
      reason: `Exceeds live PC budget: ${bottlenecks.join(", ")}.`,
      shortReason: msg("Over budget"),
    };
  }
  return { allowed: true, reason: null, shortReason: null };
}

export function readPcResourceSettings(): PcResourceSettings {
  try {
    const raw = globalThis.localStorage?.getItem(RESOURCE_SETTINGS_STORAGE_KEY);
    if (!raw) return createDefaultPcResourceSettings();
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return createDefaultPcResourceSettings();
    const obj = parsed as Partial<PcResourceSettings>;
    const cap = obj.capacity;
    const capacity: ResourceCost = {
      cpu:
        typeof cap?.cpu === "number" && Number.isFinite(cap.cpu)
          ? Math.max(2, Math.min(16, Math.round(cap.cpu)))
          : 6,
      gpu:
        typeof cap?.gpu === "number" && Number.isFinite(cap.gpu)
          ? Math.max(1, Math.min(12, Math.round(cap.gpu)))
          : 4,
      ram:
        typeof cap?.ram === "number" && Number.isFinite(cap.ram)
          ? Math.max(2, Math.min(16, Math.round(cap.ram)))
          : 6,
    };
    const override: PcModeOverride =
      obj.override === "auto" ||
      obj.override === "full" ||
      obj.override === "light-only" ||
      obj.override === "exclusive"
        ? obj.override
        : "auto";
    const blocks: PcScheduleBlock[] = [];
    if (Array.isArray(obj.blocks)) {
      for (const rawBlock of obj.blocks) {
        if (typeof rawBlock !== "object" || rawBlock === null) continue;
        const b = rawBlock as Partial<PcScheduleBlock>;
        if (
          typeof b.id !== "string" ||
          typeof b.label !== "string" ||
          !Array.isArray(b.days) ||
          typeof b.startMinute !== "number" ||
          typeof b.endMinute !== "number" ||
          (b.mode !== "light-only" && b.mode !== "exclusive")
        ) {
          continue;
        }
        const days = b.days.filter(
          (d): d is DayOfWeek => typeof d === "number" && d >= 0 && d <= 6,
        );
        blocks.push({
          id: b.id,
          label: b.label,
          days,
          startMinute: Math.max(0, Math.min(1439, Math.round(b.startMinute))),
          endMinute: Math.max(0, Math.min(1440, Math.round(b.endMinute))),
          mode: b.mode,
          enabled: b.enabled === true,
        });
      }
    }
    return { capacity, override, blocks };
  } catch {
    return createDefaultPcResourceSettings();
  }
}

export function savePcResourceSettings(settings: PcResourceSettings): void {
  try {
    globalThis.localStorage?.setItem(RESOURCE_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}
