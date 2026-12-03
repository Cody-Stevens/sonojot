import bundledRaw from "./research-data.json";
import type { ModelEntry } from "./model-library";
import { gpuModel } from "./speech-chart";

export type ResearchMetric = "fast5" | "oa7" | "edacc" | "amiSdm";
export type ResearchAvailability = "in-app" | "unreleased" | "reference";

export interface ResearchMeta {
  schemaVersion: number;
  updatedAt: string;
  pagesUrl: string;
  repoUrl: string;
  provenanceNote: string;
}

export interface ResearchEntry {
  id?: string;
  name: string;
  shortName?: string;
  kind: string;
  license?: string | null;
  version?: string | null;
  device?: "cpu" | "gpu" | null;
  appIds?: string[];
  chartPrimary?: boolean | null;
  sizeMb?: number | null;
  ramMb?: number | null;
  oa7?: number | null;
  fast5?: number | null;
  edacc?: number | null;
  amiSdm?: number | null;
  fleurs?: number | null;
  speed?: string | null;
  src?: string | null;
}

export interface ResearchDataset {
  meta: ResearchMeta;
  benchmarks: {
    english: ResearchEntry[];
  };
}

export interface ComparedModel {
  key: string;
  name: string;
  shortName: string;
  kind: string;
  isSonoJot: boolean;
  availability: ResearchAvailability;
  matchedAppModel: ModelEntry | null;
  appIds: string[];
  version: string | null;
  license: string | null;
  gpu: boolean;
  sizeMb: number | null;
  ramMb: number | null;
  speed: string | null;
  src: string | null;
  chartPrimary: boolean;
  scores: Partial<Record<ResearchMetric | "fleurs", number>>;
  isCurrent: boolean;
  isRecommended: boolean;
}

export interface ResearchPoint {
  key: string;
  model: ComparedModel;
  name: string;
  errors: number;
  sizeMb: number;
  gpu: boolean;
}

export interface MetricInfo {
  id: ResearchMetric;
  label: string;
  shortLabel: string;
  description: string;
}

export const RESEARCH_METRICS: readonly MetricInfo[] = [
  {
    id: "fast5",
    label: "Fast-5",
    shortLabel: "Fast-5",
    description:
      "Fast-5 macro word error rate across five public English sets, all run through the same harness.",
  },
  {
    id: "oa7",
    label: "OpenASR-7",
    shortLabel: "OpenASR-7",
    description:
      "Average word error rate on the seven English sets of the Open ASR Leaderboard.",
  },
  {
    id: "edacc",
    label: "Accented",
    shortLabel: "Accented (EDACC)",
    description:
      "Word error rate on EDACC, conversational English across a wide range of accents.",
  },
  {
    id: "amiSdm",
    label: "Meetings",
    shortLabel: "Meetings (AMI-SDM)",
    description:
      "Word error rate on AMI-SDM far-field meeting room microphones.",
  },
];

export function metricInfo(metric: ResearchMetric): MetricInfo {
  return (
    RESEARCH_METRICS.find((item) => item.id === metric) ?? RESEARCH_METRICS[0]
  );
}

/**
 * Bundled offline copy of `research-data.json`, used before the async live
 * fetch finishes or when this computer is offline.
 */
export const BUNDLED_RESEARCH: ResearchDataset = bundledRaw as ResearchDataset;

/**
 * Fallback mapping from benchmark display names to app catalog IDs for feeds
 * that predate schema v2's explicit `appIds` field.
 */
const FALLBACK_APP_IDS: Record<string, string[]> = {
  "sonojot micro (68.5 mb)": ["sonojot-micro-en-v2", "sonojot-micro-en-v1"],
  "sonojot mobile en v1": ["sonojot-mobile-en-v1"],
  "sonojot desktop live en v1": ["sonojot-desktop-en-v1"],
  "sonojot ultra g2 (standalone)": ["sonojot-ultra-en-v1"],
  "sonojot ultra + ctc-rescore": ["sonojot-ultra-ctc-en-v1"],
  "moonshine-v2 medium": ["moonshine-medium"],
  "nvidia parakeet-tdt-0.6b-v2": [
    "parakeet-tdt-0.6b-v2",
    "parakeet-tdt-0.6b-v2-fp16-cuda",
  ],
  "openai whisper-large-v3-turbo": [
    "whisper-large-v3-turbo",
    "whisper-turbo-metal",
    "whisper-large-v3-turbo-fp32-cuda",
  ],
  "qwen3-asr-1.7b (stock bf16)": [
    "qwen3-asr-1.7b-q8-cuda",
    "qwen3-asr-1.7b-q4-cpu",
    "qwen3-asr-1.7b-q8-metal",
    "qwen3-asr-1.7b-q4-metal",
    "qwen3-asr-1.7b",
    "qwen3-asr-1.7b-fp16-cuda",
  ],
};

const FALLBACK_SHORT_NAMES: Record<string, string> = {
  "sonojot micro (68.5 mb)": "SonoJot Micro",
  "sonojot micro (74.8 mb)": "Micro 74.8 MB",
  "sonojot mobile en v1": "SonoJot Mobile",
  "sonojot desktop live en v1": "Desktop Live",
  "sonojot ultra g2 (standalone)": "SonoJot Ultra",
  "sonojot ultra + ctc-rescore": "Ultra + CTC",
  "fermionresearch phonon-2": "Phonon-2",
  "moonshine-v2 medium": "Moonshine Medium",
  "nvidia parakeet-tdt-0.6b-v2": "Parakeet v2",
  "openai whisper-large-v3-turbo": "Whisper Turbo",
  "ibm granite-5.0-470m-turboctc": "Granite 470M",
  "cohere transcribe 03-2026 (2b)": "Cohere 2B",
  "qwen3-asr-1.7b (stock bf16)": "Qwen3-ASR 1.7B",
  "nvidia canary-qwen-2.5b": "Canary-Qwen 2.5B",
};

function inferAppIds(entry: ResearchEntry): string[] {
  if (entry.appIds && entry.appIds.length > 0) return entry.appIds;
  return FALLBACK_APP_IDS[entry.name.trim().toLowerCase()] ?? [];
}

function inferShortName(entry: ResearchEntry): string {
  if (entry.shortName?.trim()) return entry.shortName.trim();
  const mapped = FALLBACK_SHORT_NAMES[entry.name.trim().toLowerCase()];
  if (mapped) return mapped;
  return entry.name
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .replace(/\s+EN\s+v\d+\b/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function inferGpu(entry: ResearchEntry): boolean {
  if (entry.device === "gpu") return true;
  if (entry.device === "cpu") return false;
  const speed = (entry.speed ?? "").toLowerCase();
  if (speed.includes("cpu") && !speed.includes("gpu")) return false;
  return speed.includes("gpu") || speed.includes("bf16");
}

function inferChartPrimary(entry: ResearchEntry): boolean {
  if (typeof entry.chartPrimary === "boolean") return entry.chartPrimary;
  return entry.name.trim().toLowerCase() !== "sonojot micro (74.8 mb)";
}

function stableKey(entry: ResearchEntry, index: number): string {
  if (entry.id?.trim()) return entry.id.trim();
  const slug = entry.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return slug || `research-${index}`;
}

function pickBestMatch(
  ids: string[],
  byId: Map<string, ModelEntry>,
  current: string,
  recommended: string,
): ModelEntry | null {
  const matched = ids
    .map((id) => byId.get(id))
    .filter((entry): entry is ModelEntry => !!entry);
  if (!matched.length) return null;
  return (
    matched.find((entry) => entry.id === current) ??
    matched.find((entry) => entry.id === recommended) ??
    matched[0]
  );
}

/**
 * Joins live `research-data.json` benchmark rows against the models runnable in
 * this build. Any SonoJot model present in research but missing from the app's
 * runnable catalog (such as SonoJot Ultra today, or a future v2/v4 release
 * added online before the app updates) is tagged `"unreleased"`.
 */
export function resolveResearchModels(
  dataset: ResearchDataset,
  appModels: ModelEntry[],
  current: string,
  recommended: string,
): ComparedModel[] {
  const byId = new Map(appModels.map((model) => [model.id, model]));
  return dataset.benchmarks.english.map((entry, index) => {
    const appIds = inferAppIds(entry);
    const matched = pickBestMatch(appIds, byId, current, recommended);
    const isSonoJot = entry.kind.toLowerCase() === "sonojot";
    const availability: ResearchAvailability = matched
      ? "in-app"
      : isSonoJot
        ? "unreleased"
        : "reference";
    const scores: ComparedModel["scores"] = {};
    if (typeof entry.fast5 === "number" && Number.isFinite(entry.fast5))
      scores.fast5 = entry.fast5;
    if (typeof entry.oa7 === "number" && Number.isFinite(entry.oa7))
      scores.oa7 = entry.oa7;
    if (typeof entry.edacc === "number" && Number.isFinite(entry.edacc))
      scores.edacc = entry.edacc;
    if (typeof entry.amiSdm === "number" && Number.isFinite(entry.amiSdm))
      scores.amiSdm = entry.amiSdm;
    if (typeof entry.fleurs === "number" && Number.isFinite(entry.fleurs))
      scores.fleurs = entry.fleurs;
    const isCurrent = !!matched && appIds.includes(current);
    const isRecommended = !!matched && appIds.includes(recommended);
    return {
      key: stableKey(entry, index),
      name: entry.name,
      shortName: inferShortName(entry),
      kind: entry.kind,
      isSonoJot,
      availability,
      matchedAppModel: matched,
      appIds,
      version: entry.version ?? null,
      license: entry.license ?? null,
      gpu: matched ? gpuModel(matched) : inferGpu(entry),
      sizeMb:
        typeof entry.sizeMb === "number" && entry.sizeMb > 0
          ? entry.sizeMb
          : null,
      ramMb:
        typeof entry.ramMb === "number" && entry.ramMb > 0 ? entry.ramMb : null,
      speed: entry.speed ?? null,
      src: entry.src ?? null,
      chartPrimary: inferChartPrimary(entry),
      scores,
      isCurrent,
      isRecommended,
    };
  });
}

/** App models not matched by any row in the live research benchmark suite. */
export function unmatchedAppModels(
  compared: ComparedModel[],
  appModels: ModelEntry[],
): ModelEntry[] {
  const covered = new Set<string>();
  for (const item of compared) {
    for (const id of item.appIds) covered.add(id);
  }
  return appModels.filter((model) => !covered.has(model.id));
}

/** Look up the primary research benchmark row for a single app catalog model. */
export function researchEntryForAppModel(
  dataset: ResearchDataset,
  modelId: string,
): ResearchEntry | null {
  for (const entry of dataset.benchmarks.english) {
    if (!inferChartPrimary(entry)) continue;
    if (inferAppIds(entry).includes(modelId)) return entry;
  }
  return null;
}

export function researchParetoPoints(
  compared: ComparedModel[],
  metric: ResearchMetric,
): ResearchPoint[] {
  return compared.flatMap((model) => {
    if (!model.chartPrimary) return [];
    const errors = model.scores[metric];
    if (errors == null || model.sizeMb == null || model.sizeMb <= 0) return [];
    return [
      {
        key: model.key,
        model,
        name: model.shortName,
        errors,
        sizeMb: model.sizeMb,
        gpu: model.gpu,
      },
    ];
  });
}

/**
 * Non-dominated accuracy-vs-size frontier (smaller download and fewer errors,
 * at least one strictly), ordered from smallest to largest model.
 */
export function researchParetoFrontier(points: ResearchPoint[]): string[] {
  return points
    .filter(
      (point) =>
        !points.some(
          (other) =>
            other !== point &&
            other.errors <= point.errors &&
            other.sizeMb <= point.sizeMb &&
            (other.errors < point.errors || other.sizeMb < point.sizeMb),
        ),
    )
    .sort((a, b) => a.sizeMb - b.sizeMb || a.errors - b.errors)
    .map((point) => point.key);
}

/** Pad a log download-size axis (in MB) so marks stay clear of edges. */
export function sizeRange(sizesMb: number[]): [number, number] {
  if (!sizesMb.length) return [50, 5000];
  let min = Math.min(...sizesMb) / 1.25;
  let max = Math.max(...sizesMb) * 1.28;
  const ratio = max / min;
  if (ratio < 2) {
    const grow = Math.sqrt(2 / ratio);
    min /= grow;
    max *= grow;
  }
  return [min, max];
}

export function sizeTicks(minMb: number, maxMb: number): number[] {
  const candidates = [50, 100, 250, 500, 1000, 2000, 5000];
  const inside = candidates.filter((tick) => tick >= minMb && tick <= maxMb);
  if (inside.length >= 3) return inside;
  return [25, 50, 100, 200, 500, 1000, 2500, 5000].filter(
    (tick) => tick >= minMb && tick <= maxMb,
  );
}

export function formatSizeMb(sizeMb: number | null): string {
  if (sizeMb == null || !Number.isFinite(sizeMb)) return "-";
  if (sizeMb >= 1000) {
    const gb = sizeMb / 1000;
    return `${gb >= 10 ? gb.toFixed(1) : gb.toFixed(2).replace(/\.00$/, "")} GB`;
  }
  return `${Number.isInteger(sizeMb) ? sizeMb : sizeMb.toFixed(1)} MB`;
}

export function formatUpdatedDate(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

export function availabilityLabel(model: ComparedModel): string {
  const parts: string[] = [];
  if (model.isRecommended) parts.push("Recommended");
  if (model.isCurrent) parts.push("In use");
  if (parts.length) return parts.join(" · ");
  if (model.availability === "unreleased") return "Unreleased";
  if (model.availability === "in-app") return "In app";
  return "Reference";
}

/* ---- 2D collision-free chart label placement --------------------------- */

export interface LabelDot {
  id: string;
  x: number;
  y: number;
  r: number;
}

export interface LabelTarget extends LabelDot {
  label: string;
  sublabel?: string;
  priority: number;
}

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface PlacedLabel {
  id: string;
  ax: number;
  baseY: number;
  subY: number;
  anchor: "start" | "middle" | "end";
  box: Rect;
  leader: { x1: number; y1: number; x2: number; y2: number } | null;
}

export type Segment = readonly [number, number, number, number];

function estimateTextWidth(
  text: string,
  fontSize: number,
  bold = false,
): number {
  let units = 0;
  for (const ch of text) {
    if ("ilI1.,·:;|!'` ".includes(ch)) units += 0.34;
    else if ("mwMW@%".includes(ch)) units += 0.88;
    else if (ch >= "A" && ch <= "Z") units += 0.72;
    else units += 0.56;
  }
  return units * fontSize * (bold ? 1.07 : 1.02) + 4;
}

function rectsOverlap(a: Rect, b: Rect, pad = 0): boolean {
  return (
    a.x0 < b.x1 + pad &&
    a.x1 + pad > b.x0 &&
    a.y0 < b.y1 + pad &&
    a.y1 + pad > b.y0
  );
}

function rectInside(box: Rect, bounds: Rect): boolean {
  return (
    box.x0 >= bounds.x0 &&
    box.x1 <= bounds.x1 &&
    box.y0 >= bounds.y0 &&
    box.y1 <= bounds.y1
  );
}

/** Liang-Barsky test: true if segment (x1,y1)-(x2,y2) intersects box. */
export function segmentIntersectsRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  box: Rect,
  pad = 0,
): boolean {
  const bx0 = box.x0 - pad;
  const bx1 = box.x1 + pad;
  const by0 = box.y0 - pad;
  const by1 = box.y1 + pad;
  let t0 = 0;
  let t1 = 1;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const p = [-dx, dx, -dy, dy];
  const q = [x1 - bx0, bx1 - x1, y1 - by0, by1 - y1];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return false;
    } else {
      const t = q[i] / p[i];
      if (p[i] < 0) {
        if (t > t1) return false;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return false;
        if (t < t1) t1 = t;
      }
    }
  }
  return true;
}

interface Candidate {
  ax: number;
  baseY: number;
  subY: number;
  anchor: "start" | "middle" | "end";
  box: Rect;
  cost: number;
  leader: { x1: number; y1: number; x2: number; y2: number } | null;
}

/**
 * Places SVG labels around scatter-plot dots without clipping the viewport,
 * overlapping any dot (labelled or faded), overlapping another label, or
 * crossing the frontier polyline.
 */
export function placeChartLabels(
  targets: readonly LabelTarget[],
  allDots: readonly LabelDot[],
  bounds: Rect,
  frontierSegments: readonly Segment[],
  measureWidth: (
    text: string,
    size: number,
    bold?: boolean,
  ) => number = estimateTextWidth,
): Map<string, PlacedLabel> {
  const mainFs = 11.5;
  const subFs = 10;
  const asc = mainFs * 0.82;
  const desc = mainFs * 0.26;
  const subGap = 12.5;
  const dotBoxes = allDots.map((dot) => {
    const pad = dot.r + 3;
    return {
      id: dot.id,
      x0: dot.x - pad,
      y0: dot.y - pad,
      x1: dot.x + pad,
      y1: dot.y + pad,
    };
  });

  const metrics = new Map(
    targets.map((target) => {
      const mainW = measureWidth(target.label, mainFs, true);
      const subW = target.sublabel
        ? measureWidth(target.sublabel, subFs, false)
        : 0;
      const w = Math.max(mainW, subW);
      const h = asc + desc + (target.sublabel ? subGap : 0);
      return [target.id, { w, h, hasSub: !!target.sublabel }];
    }),
  );

  function buildBox(
    ax: number,
    topY: number,
    anchor: "start" | "middle" | "end",
    w: number,
    h: number,
  ): { box: Rect; baseY: number; subY: number } {
    const x0 = anchor === "start" ? ax : anchor === "end" ? ax - w : ax - w / 2;
    const baseY = topY + asc;
    return {
      box: { x0, y0: topY, x1: x0 + w, y1: topY + h },
      baseY,
      subY: baseY + subGap,
    };
  }

  function immediateCandidates(target: LabelTarget): Candidate[] {
    const { w, h } = metrics.get(target.id)!;
    const g = target.r + 6;
    const d = (target.r + 5) * 0.85;
    const raw: Array<[number, number, "start" | "middle" | "end", number]> = [
      // Above and below are strongly preferred for frontier points so text
      // stays clear of horizontal/shallow frontier segments.
      [target.x, target.y - g - h, "middle", 0.0],
      [target.x + g, target.y - h / 2, "start", 0.15],
      [target.x - g, target.y - h / 2, "end", 0.2],
      [target.x, target.y + g, "middle", 0.25],
      [target.x + d, target.y - d - h, "start", 0.3],
      [target.x - d, target.y - d - h, "end", 0.35],
      [target.x + d, target.y + d, "start", 0.4],
      [target.x - d, target.y + d, "end", 0.45],
    ];
    return raw.map(([ax, topY, anchor, cost]) => {
      const built = buildBox(ax, topY, anchor, w, h);
      return { ax, anchor, cost, leader: null, ...built };
    });
  }

  function leaderedCandidates(target: LabelTarget): Candidate[] {
    const { w, h } = metrics.get(target.id)!;
    const out: Candidate[] = [];
    const distances = [18, 28, 42, 58];
    const angles = [-90, -55, -125, -25, -155, 90, 55, 125, 25, 155, 0, 180];
    for (const dist of distances) {
      for (const deg of angles) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const ex = target.x + (target.r + dist) * c;
        const ey = target.y + (target.r + dist) * s;
        let anchor: "start" | "middle" | "end";
        let ax = ex;
        let topY: number;
        if (c > 0.35) {
          anchor = "start";
          ax = ex + 3;
          topY = ey - h / 2;
        } else if (c < -0.35) {
          anchor = "end";
          ax = ex - 3;
          topY = ey - h / 2;
        } else {
          anchor = "middle";
          topY = s < 0 ? ey - h - 2 : ey + 2;
        }
        const built = buildBox(ax, topY, anchor, w, h);
        const nx = Math.max(
          built.box.x0 - 2,
          Math.min(target.x, built.box.x1 + 2),
        );
        const ny = Math.max(
          built.box.y0 - 2,
          Math.min(target.y, built.box.y1 + 2),
        );
        const len = Math.hypot(nx - target.x, ny - target.y) || 1;
        const ux = (nx - target.x) / len;
        const uy = (ny - target.y) / len;
        out.push({
          ax,
          anchor,
          cost: 1.4 + dist * 0.04,
          leader: {
            x1: target.x + ux * (target.r + 2.5),
            y1: target.y + uy * (target.r + 2.5),
            x2: nx,
            y2: ny,
          },
          ...built,
        });
      }
    }
    return out;
  }

  function runOrder(order: readonly LabelTarget[]) {
    const placed = new Map<string, PlacedLabel>();
    const boxes: Rect[] = [];
    const leaders: Array<{ x1: number; y1: number; x2: number; y2: number }> =
      [];
    let totalCost = 0;

    const valid = (cand: Candidate, target: LabelTarget): boolean => {
      if (!rectInside(cand.box, bounds)) return false;
      for (const dot of dotBoxes) {
        if (rectsOverlap(cand.box, dot, 1.5)) return false;
      }
      for (const other of boxes) {
        if (rectsOverlap(cand.box, other, 4)) return false;
      }
      for (const line of leaders) {
        if (
          segmentIntersectsRect(line.x1, line.y1, line.x2, line.y2, cand.box, 2)
        )
          return false;
      }
      if (cand.leader) {
        const L = cand.leader;
        for (const dot of dotBoxes) {
          if (
            dot.id !== target.id &&
            segmentIntersectsRect(L.x1, L.y1, L.x2, L.y2, dot, 1)
          )
            return false;
        }
        for (const other of boxes) {
          if (segmentIntersectsRect(L.x1, L.y1, L.x2, L.y2, other, 2))
            return false;
        }
      }
      return true;
    };

    const frontierPenalty = (cand: Candidate): number => {
      let penalty = 0;
      for (const [x1, y1, x2, y2] of frontierSegments) {
        if (segmentIntersectsRect(x1, y1, x2, y2, cand.box, 3)) {
          penalty += 10;
        }
        if (cand.leader) {
          const L = cand.leader;
          const segBox: Rect = {
            x0: Math.min(x1, x2),
            y0: Math.min(y1, y2),
            x1: Math.max(x1, x2),
            y1: Math.max(y1, y2),
          };
          if (segmentIntersectsRect(L.x1, L.y1, L.x2, L.y2, segBox, 0)) {
            penalty += 0.5;
          }
        }
      }
      return penalty;
    };

    for (const target of order) {
      let best: Candidate | null = null;
      let bestScore = Infinity;

      const evaluate = (candidates: Candidate[]) => {
        for (const cand of candidates) {
          if (!valid(cand, target)) continue;
          const score = cand.cost + frontierPenalty(cand);
          if (score < bestScore) {
            best = cand;
            bestScore = score;
          }
        }
      };

      evaluate(immediateCandidates(target));
      if (!best || bestScore >= 6) {
        evaluate(leaderedCandidates(target));
      }

      if (!best) {
        // Clamped fallback: stay strictly inside viewport bounds even on tiny screens.
        const { w, h } = metrics.get(target.id)!;
        const clampedX = Math.max(
          bounds.x0,
          Math.min(bounds.x1 - w, target.x - w / 2),
        );
        const clampedY = Math.max(
          bounds.y0,
          Math.min(bounds.y1 - h, target.y - target.r - h - 5),
        );
        const built = buildBox(clampedX, clampedY, "start", w, h);
        best = {
          ax: clampedX,
          anchor: "start",
          cost: 50,
          leader: null,
          ...built,
        };
        bestScore = 50 + frontierPenalty(best);
      }

      const chosen = best as Candidate;
      boxes.push(chosen.box);
      if (chosen.leader) leaders.push(chosen.leader);
      placed.set(target.id, {
        id: target.id,
        ax: chosen.ax,
        baseY: chosen.baseY,
        subY: chosen.subY,
        anchor: chosen.anchor,
        box: chosen.box,
        leader: chosen.leader,
      });
      totalCost += bestScore;
    }

    return { placed, totalCost };
  }

  const crowd = (t: LabelTarget) =>
    allDots.filter(
      (dot) => dot.id !== t.id && Math.hypot(dot.x - t.x, dot.y - t.y) < 75,
    ).length;

  const orders: LabelTarget[][] = [
    [...targets].sort(
      (a, b) => b.priority - a.priority || crowd(b) - crowd(a) || a.x - b.x,
    ),
    [...targets].sort((a, b) => crowd(b) - crowd(a) || a.x - b.x),
    [...targets].sort((a, b) => a.x - b.x),
    [...targets].sort((a, b) => b.x - a.x),
    [...targets].sort((a, b) => a.y - b.y),
  ];

  let winning = runOrder(orders[0]);
  for (let i = 1; i < orders.length; i++) {
    const attempt = runOrder(orders[i]);
    if (attempt.totalCost < winning.totalCost) winning = attempt;
  }
  return winning.placed;
}
