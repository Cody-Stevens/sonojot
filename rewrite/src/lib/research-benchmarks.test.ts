import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  BUNDLED_RESEARCH,
  availabilityLabel,
  formatSizeMb,
  placeChartLabels,
  researchEntryForAppModel,
  researchParetoFrontier,
  researchParetoPoints,
  resolveResearchModels,
  segmentIntersectsRect,
  sizeRange,
  unmatchedAppModels,
  type ResearchDataset,
  type ResearchMetric,
  type Segment,
} from "./research-benchmarks";
import type { ModelEntry } from "./model-library";

const model = (
  id: string,
  name: string,
  backend = "CPU",
  diskBytes = 270e6,
): ModelEntry =>
  ({
    id,
    name,
    kind: "asr",
    roles: ["asr"],
    family: id.startsWith("sonojot-") ? "SonoJot" : "Other",
    languages: ["en"],
    older: false,
    deprecated: false,
    diskBytes,
    ramMinBytes: 1e9,
    ramMaxBytes: 1.5e9,
    vramMinBytes: 0,
    vramMaxBytes: 0,
    memoryBasis: "",
    guidance: "",
    evidence: "",
    backend,
    compatibility: "",
    state: "available",
    downloadedBytes: 0,
    totalBytes: diskBytes,
    error: null,
    installable: true,
    removable: false,
    usedBy: [],
    revision: "v1",
    quantization: "int4",
    contextTokens: null,
    supported: true,
    stage: null,
  }) as ModelEntry;

test("resolveResearchModels maps installed v1 lineup and marks Ultra unreleased", () => {
  const appModels = [
    model("sonojot-desktop-en-v1", "SonoJot Desktop Live"),
    model("sonojot-mobile-en-v1", "SonoJot Mobile"),
    model("sonojot-micro-en-v1", "SonoJot Micro"),
    model("parakeet-tdt-0.6b-v2", "Parakeet TDT 0.6B v2"),
    model("parakeet-tdt-0.6b-v2-sonojot-ft2", "SonoJot Parakeet"),
    model("whisper-tiny", "Whisper Tiny"),
  ];
  const resolved = resolveResearchModels(
    BUNDLED_RESEARCH,
    appModels,
    "sonojot-desktop-en-v1",
    "sonojot-desktop-en-v1",
  );

  const desktop = resolved.find((m) => m.key === "sonojot-desktop-en-v1");
  assert.ok(desktop);
  assert.equal(desktop.availability, "in-app");
  assert.equal(desktop.isCurrent, true);
  assert.equal(desktop.isRecommended, true);
  assert.equal(availabilityLabel(desktop), "Recommended · In use");
  assert.equal(desktop.scores.fast5, 5.33);

  const ultra = resolved.find((m) => m.key === "sonojot-ultra-en-v1");
  assert.ok(ultra);
  assert.equal(ultra.availability, "unreleased");
  assert.equal(availabilityLabel(ultra), "Unreleased");

  const cohere = resolved.find((m) => m.key === "cohere-transcribe-03-2026");
  assert.ok(cohere);
  assert.equal(cohere.availability, "reference");
  assert.equal(availabilityLabel(cohere), "Reference");

  // Legacy models not in the research suite are separated cleanly into extras.
  const extras = unmatchedAppModels(resolved, appModels).map((m) => m.id);
  assert.deepEqual(extras, [
    "parakeet-tdt-0.6b-v2-sonojot-ft2",
    "whisper-tiny",
  ]);
});

test("a newer SonoJot model added online automatically displays as Unreleased", () => {
  const futureFeed: ResearchDataset = {
    meta: {
      ...BUNDLED_RESEARCH.meta,
      updatedAt: "2027-06-01T00:00:00Z",
    },
    benchmarks: {
      english: [
        ...BUNDLED_RESEARCH.benchmarks.english,
        {
          id: "sonojot-desktop-en-v4",
          name: "SonoJot Desktop Live EN v4",
          shortName: "Desktop Live v4",
          kind: "sonojot",
          version: "v4",
          device: "cpu",
          appIds: ["sonojot-desktop-en-v4"],
          sizeMb: 240,
          fast5: 4.1,
          oa7: 4.3,
          edacc: 10.9,
          amiSdm: 17.5,
          speed: "95× CPU",
          src: "Same-Harness",
        },
      ],
    },
  };
  const appModels = [model("sonojot-desktop-en-v1", "SonoJot Desktop Live")];
  const resolved = resolveResearchModels(
    futureFeed,
    appModels,
    "sonojot-desktop-en-v1",
    "sonojot-desktop-en-v1",
  );
  const v4 = resolved.find((m) => m.key === "sonojot-desktop-en-v4");
  assert.ok(v4);
  assert.equal(v4.availability, "unreleased");
  assert.equal(availabilityLabel(v4), "Unreleased");
  assert.equal(v4.shortName, "Desktop Live v4");

  const fast5Points = researchParetoPoints(resolved, "fast5");
  const frontier = researchParetoFrontier(fast5Points);
  assert.ok(
    frontier.includes("sonojot-desktop-en-v4"),
    "v4 should sit on the Fast-5 frontier",
  );
});

test("schema v1 feeds without appIds still map SonoJot and shipped models by name", () => {
  const schemaV1: ResearchDataset = {
    meta: {
      schemaVersion: 1,
      updatedAt: "2026-12-01T06:35:00Z",
      pagesUrl: "",
      repoUrl: "",
      provenanceNote: "",
    },
    benchmarks: {
      english: BUNDLED_RESEARCH.benchmarks.english.map((entry) => {
        const copy = { ...entry };
        delete copy.id;
        delete copy.appIds;
        delete copy.shortName;
        delete copy.device;
        delete copy.chartPrimary;
        return copy;
      }),
    },
  };
  const appModels = [
    model("sonojot-desktop-en-v1", "SonoJot Desktop Live"),
    model("moonshine-medium", "Moonshine Medium"),
    model("whisper-turbo-metal", "Whisper Turbo · Metal", "Metal"),
  ];
  const resolved = resolveResearchModels(
    schemaV1,
    appModels,
    "sonojot-desktop-en-v1",
    "sonojot-desktop-en-v1",
  );
  assert.equal(
    resolved.find((m) => m.name === "SonoJot Desktop Live EN v1")?.availability,
    "in-app",
  );
  assert.equal(
    resolved.find((m) => m.name === "Moonshine-v2 Medium")?.availability,
    "in-app",
  );
  assert.equal(
    resolved.find((m) => m.name === "OpenAI Whisper-large-v3-turbo")
      ?.availability,
    "in-app",
  );
  assert.equal(
    resolved.find((m) => m.name === "SonoJot Ultra g2 (Standalone)")
      ?.availability,
    "unreleased",
  );
  // Alternate Micro quantization stays off the chart even on schema v1.
  assert.equal(
    resolved.find((m) => m.name === "SonoJot Micro (74.8 MB)")?.chartPrimary,
    false,
  );
  assert.ok(researchEntryForAppModel(schemaV1, "sonojot-desktop-en-v1"));
});

test("placeChartLabels prevents clipping, dot overlaps, label overlaps, and frontier crossings across every metric", () => {
  const appModels = [
    model("sonojot-desktop-en-v1", "SonoJot Desktop Live"),
    model("sonojot-mobile-en-v1", "SonoJot Mobile"),
    model("sonojot-micro-en-v1", "SonoJot Micro"),
    model("parakeet-tdt-0.6b-v2", "Parakeet v2"),
    model("moonshine-medium", "Moonshine Medium"),
    model("qwen3-asr-1.7b-q4-cpu", "Qwen3-ASR 1.7B Q4"),
    model("whisper-large-v3-turbo", "Whisper Large v3 Turbo"),
  ];
  const resolved = resolveResearchModels(
    BUNDLED_RESEARCH,
    appModels,
    "sonojot-desktop-en-v1",
    "sonojot-desktop-en-v1",
  );

  const W = 600,
    left = 48,
    right = 18,
    top = 24,
    bottom = 278;
  const bounds = { x0: left + 4, x1: W - 8, y0: 8, y1: bottom - 4 };

  for (const metric of [
    "fast5",
    "oa7",
    "edacc",
    "amiSdm",
  ] as ResearchMetric[]) {
    const pts = researchParetoPoints(resolved, metric);
    const frontierKeys = researchParetoFrontier(pts);
    const [xMin, xMax] = sizeRange(pts.map((p) => p.sizeMb));
    const errs = pts.map((p) => p.errors);
    const span = Math.max(...errs) - Math.min(...errs);
    const step = span <= 3 ? 0.5 : span <= 8 ? 1 : span <= 18 ? 2 : 5;
    const yMin = Math.max(
      0,
      Math.floor((Math.min(...errs) - step * 0.45) / step) * step,
    );
    const yMax = Math.ceil((Math.max(...errs) + step * 0.45) / step) * step;
    const fx = (mb: number) =>
      left +
      ((Math.log(mb) - Math.log(xMin)) / (Math.log(xMax) - Math.log(xMin))) *
        (W - left - right);
    const fy = (e: number) =>
      top + ((e - yMin) / (yMax - yMin || 1)) * (bottom - top);

    const frontierPts = frontierKeys.map((k) => pts.find((p) => p.key === k)!);
    const frontierSegs: Segment[] = [];
    for (let i = 0; i + 1 < frontierPts.length; i++) {
      frontierSegs.push([
        fx(frontierPts[i].sizeMb),
        fy(frontierPts[i].errors),
        fx(frontierPts[i + 1].sizeMb),
        fy(frontierPts[i + 1].errors),
      ]);
    }

    const labelled = pts.filter(
      (p) =>
        p.model.isSonoJot ||
        p.model.isCurrent ||
        p.model.isRecommended ||
        frontierKeys.includes(p.key),
    );
    const placed = placeChartLabels(
      labelled.map((p) => ({
        id: p.key,
        x: fx(p.sizeMb),
        y: fy(p.errors),
        r: p.model.isCurrent ? 10.5 : 6,
        label: p.name,
        sublabel: p.model.isCurrent
          ? "Recommended · In use"
          : p.model.availability === "unreleased"
            ? "Unreleased"
            : undefined,
        priority: p.model.isCurrent ? 50 : p.model.isSonoJot ? 20 : 10,
      })),
      pts.map((p) => ({
        id: p.key,
        x: fx(p.sizeMb),
        y: fy(p.errors),
        r: p.model.isCurrent ? 10.5 : 6,
      })),
      bounds,
      frontierSegs,
    );

    const boxes = [...placed.values()];
    assert.equal(boxes.length, labelled.length, metric);
    for (const item of boxes) {
      assert.ok(
        item.box.x0 >= bounds.x0 &&
          item.box.x1 <= bounds.x1 &&
          item.box.y0 >= bounds.y0 &&
          item.box.y1 <= bounds.y1,
        `${metric}: label ${item.id} clipped bounds ${JSON.stringify(item.box)}`,
      );
      for (const [x1, y1, x2, y2] of frontierSegs) {
        assert.equal(
          segmentIntersectsRect(x1, y1, x2, y2, item.box, 0),
          false,
          `${metric}: label ${item.id} crossed frontier line`,
        );
      }
    }
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i].box;
        const b = boxes[j].box;
        const overlap =
          a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
        assert.equal(
          overlap,
          false,
          `${metric}: labels ${boxes[i].id} and ${boxes[j].id} overlap`,
        );
      }
    }
  }
});

test("formatSizeMb formats MB and GB cleanly", () => {
  assert.equal(formatSizeMb(68.5), "68.5 MB");
  assert.equal(formatSizeMb(1000), "1 GB");
  assert.equal(formatSizeMb(1370.6), "1.37 GB");
  assert.equal(formatSizeMb(null), "-");
});
