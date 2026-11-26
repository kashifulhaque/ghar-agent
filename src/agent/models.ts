import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import type { EffortLevel, ModelOption } from "../shared/protocol.ts";

export const EFFORT_ORDER: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

const ALL_LEVELS = [...EFFORT_ORDER];
const FEATURED = new Set(["sonnet", "opus", "haiku", "fable"]);

// Shown before any query has reported the real list.
export const FALLBACK_MODELS: ModelOption[] = [
  { value: "sonnet", label: "Sonnet 5.5", featured: true, effortLevels: ALL_LEVELS },
  { value: "opus", label: "Opus 5.5", featured: true, effortLevels: ALL_LEVELS },
  { value: "haiku", label: "Haiku 5.5", featured: true, effortLevels: ALL_LEVELS },
  { value: "fable", label: "Fable 5.2", featured: true, effortLevels: ALL_LEVELS },
];

const cap = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/**
 * Derives a label with a version from a resolved model ID. For example, claude-sonnet-5-5 gives
 * "Sonnet 5.5" and claude-haiku-4-5-20251001 gives "Haiku 4.5". Returns undefined for other shapes.
 */
export function labelFromResolved(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const modern = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[[^\]]*\])?$/.exec(id);
  if (modern) return `${cap(modern[1]!)} ${modern[2]}${modern[3] ? `.${modern[3]}` : ""}`;
  const legacy = /^claude-(\d+)(?:-(\d{1,2}))?-([a-z]+)(?:-\d{8})?$/.exec(id);
  if (legacy) return `${cap(legacy[3]!)} ${legacy[1]}${legacy[2] ? `.${legacy[2]}` : ""}`;
  return undefined;
}

export function buildModelOptions(models: ModelInfo[]): ModelOption[] {
  // "default" is the account's default model under another name (Opus 5.5 on
  // subscriptions), so listing it would show the same model twice.
  const featuredOrder = [...FEATURED];
  const rank = (v: string) => (FEATURED.has(v) ? featuredOrder.indexOf(v) : featuredOrder.length);
  const seen = new Set<string>();
  const unique = models
    .filter((m) => m.value !== "default")
    .sort((a, b) => rank(a.value) - rank(b.value))
    .filter((m) => {
      const key = m.resolvedModel ?? m.value;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return unique.map((m) => {
    const hasVersion = /\d/.test(m.displayName);
    const label = hasVersion ? m.displayName : (labelFromResolved(m.resolvedModel) ?? m.displayName);
    const effortLevels: EffortLevel[] = m.supportedEffortLevels ?? (m.supportsEffort ? ALL_LEVELS : []);
    return {
      value: m.value,
      resolved: m.resolvedModel,
      label,
      description: m.description || undefined,
      featured: FEATURED.has(m.value),
      effortLevels: [...effortLevels].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b)),
    };
  });
}

/** Finds the option for a model alias or full ID. */
export function findModel(options: ModelOption[], model: string): ModelOption | undefined {
  return options.find((o) => o.value === model || o.resolved === model);
}

/** Moves a level to the nearest supported one. Ties go to the lower level. */
export function clampEffort(
  level: EffortLevel,
  supported: EffortLevel[],
): { level: EffortLevel | null; clamped: boolean } {
  if (supported.length === 0) return { level: null, clamped: true };
  if (supported.includes(level)) return { level, clamped: false };
  const target = EFFORT_ORDER.indexOf(level);
  let best = supported[0]!;
  for (const s of supported) {
    const d = Math.abs(EFFORT_ORDER.indexOf(s) - target);
    const bd = Math.abs(EFFORT_ORDER.indexOf(best) - target);
    if (d < bd || (d === bd && EFFORT_ORDER.indexOf(s) < EFFORT_ORDER.indexOf(best))) best = s;
  }
  return { level: best, clamped: true };
}
