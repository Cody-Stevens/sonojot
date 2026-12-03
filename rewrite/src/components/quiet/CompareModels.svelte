<script lang="ts">
  import { onMount } from "svelte";
  import Sheet from "./Sheet.svelte";
  import SegmentedControl from "./SegmentedControl.svelte";
  import Disclosure from "./Disclosure.svelte";
  import {
    RESEARCH_METRICS,
    availabilityLabel,
    formatSizeMb,
    formatUpdatedDate,
    metricInfo,
    placeChartLabels,
    researchParetoFrontier,
    researchParetoPoints,
    resolveResearchModels,
    sizeRange,
    sizeTicks,
    unmatchedAppModels,
    type ComparedModel,
    type ResearchMetric,
    type ResearchPoint,
    type Segment,
  } from "../../lib/research-benchmarks";
  import { researchBenchmarks } from "../../lib/research-benchmarks.svelte";
  import {
    speechScore,
    viewScore,
    waitText,
    shortSpeechName,
    gpuModel,
  } from "../../lib/speech-chart";
  import { formatBytes, type ModelEntry } from "../../lib/model-library";
  import { call, native } from "../../lib/api";

  let {
    models,
    mac,
    current,
    recommended,
    hardwareText,
    onclose,
  }: {
    models: ModelEntry[];
    mac: boolean;
    current: string;
    recommended: string;
    hardwareText: string;
    onclose: () => void;
  } = $props();

  let layout = $state<"chart" | "table">("chart");
  let metric = $state<ResearchMetric>("fast5");
  let active = $state("");
  let showExtras = $state(false);

  onMount(() => {
    void researchBenchmarks.ensure();
  });

  const dataset = $derived(researchBenchmarks.data);
  const compared = $derived(
    resolveResearchModels(dataset, models, current, recommended),
  );
  const extras = $derived(unmatchedAppModels(compared, models));
  const points = $derived(researchParetoPoints(compared, metric));
  const frontier = $derived(researchParetoFrontier(points));
  const activeMetric = $derived(metricInfo(metric));

  // Plot geometry in viewBox units; compact enough to fit 1060x760 without scrolling.
  const W = 600,
    H = 304,
    left = 48,
    right = 18,
    top = 20,
    bottom = 244;

  const sizes = $derived(points.map((point) => point.sizeMb));
  const xRange = $derived(sizeRange(sizes));
  const xMin = $derived(xRange[0]);
  const xMax = $derived(xRange[1]);

  const errors = $derived(points.map((point) => point.errors));
  const ySpan = $derived(
    errors.length ? Math.max(...errors) - Math.min(...errors) : 10,
  );
  const yStep = $derived(
    ySpan <= 3 ? 0.5 : ySpan <= 8 ? 1 : ySpan <= 18 ? 2 : 5,
  );
  const yMin = $derived(
    errors.length
      ? Math.max(
          0,
          Math.floor((Math.min(...errors) - yStep * 0.45) / yStep) * yStep,
        )
      : 0,
  );
  const yMax = $derived(
    errors.length
      ? Math.ceil((Math.max(...errors) + yStep * 0.45) / yStep) * yStep
      : 10,
  );

  const x = (sizeMb: number) =>
    left +
    ((Math.log(sizeMb) - Math.log(xMin)) / (Math.log(xMax) - Math.log(xMin))) *
      (W - left - right);
  const y = (value: number) =>
    top + ((value - yMin) / (yMax - yMin || 1)) * (bottom - top);

  const yTicks = $derived.by(() => {
    const out: number[] = [];
    const count = Math.round((yMax - yMin) / yStep);
    for (let i = 0; i <= count; i++) {
      const value = Number((yMin + i * yStep).toFixed(2));
      out.push(value);
    }
    return out.filter((_, idx, all) => all.length <= 7 || idx % 2 === 0);
  });

  const radius = (point: ResearchPoint) =>
    point.model.isCurrent || point.model.isRecommended
      ? 6.5
      : point.model.isSonoJot
        ? 5.8
        : point.model.availability === "in-app"
          ? 5.2
          : 4.5;

  const frontierPoints = $derived(
    frontier
      .map((key) => points.find((point) => point.key === key))
      .filter((point): point is ResearchPoint => !!point),
  );
  const line = $derived(
    frontierPoints
      .map(
        (point) =>
          `${x(point.sizeMb).toFixed(1)},${y(point.errors).toFixed(1)}`,
      )
      .join(" "),
  );
  const frontierSegments = $derived.by<Segment[]>(() => {
    const segs: Segment[] = [];
    for (let i = 0; i + 1 < frontierPoints.length; i++) {
      const a = frontierPoints[i];
      const b = frontierPoints[i + 1];
      segs.push([x(a.sizeMb), y(a.errors), x(b.sizeMb), y(b.errors)]);
    }
    return segs;
  });

  let canvasCtx: CanvasRenderingContext2D | null = null;
  function measureLabelWidth(text: string, size: number, bold = false): number {
    if (typeof document !== "undefined") {
      if (!canvasCtx) {
        canvasCtx = document.createElement("canvas").getContext("2d");
      }
      if (canvasCtx) {
        canvasCtx.font = `${bold ? 600 : 400} ${size}px "Source Serif 4", "Iowan Old Style", Georgia, serif`;
        return canvasCtx.measureText(text).width * 1.06 + 4;
      }
    }
    let units = 0;
    for (const ch of text) {
      if ("ilI1.,·:;|!'` ".includes(ch)) units += 0.34;
      else if ("mwMW@%".includes(ch)) units += 0.88;
      else if (ch >= "A" && ch <= "Z") units += 0.72;
      else units += 0.56;
    }
    return units * size * (bold ? 1.07 : 1.02) + 4;
  }

  function chartSublabel(model: ComparedModel): string | undefined {
    if (model.isRecommended && model.isCurrent) return "Recommended · In use";
    if (model.isRecommended) return "Recommended";
    if (model.isCurrent) return "In use";
    if (model.availability === "unreleased") return "Unreleased";
    return undefined;
  }

  const labelled = $derived(
    points.filter(
      (point) =>
        point.model.isSonoJot ||
        point.model.isCurrent ||
        point.model.isRecommended ||
        frontier.includes(point.key),
    ),
  );

  const placedLabels = $derived(
    placeChartLabels(
      labelled.map((point) => ({
        id: point.key,
        x: x(point.sizeMb),
        y: y(point.errors),
        r: radius(point) + (point.model.isCurrent ? 4 : 0),
        label: point.name,
        sublabel: chartSublabel(point.model),
        priority:
          (point.model.isCurrent ? 40 : 0) +
          (point.model.isRecommended ? 30 : 0) +
          (point.model.isSonoJot ? 20 : 0) +
          (frontier.includes(point.key) ? 10 : 0),
      })),
      points.map((point) => ({
        id: point.key,
        x: x(point.sizeMb),
        y: y(point.errors),
        r: radius(point) + (point.model.isCurrent ? 4 : 0),
      })),
      { x0: left + 4, x1: W - 8, y0: 8, y1: bottom - 4 },
      frontierSegments,
      measureLabelWidth,
    ),
  );

  const shown = $derived(
    points.find((point) => point.key === active) ??
      points.find((point) => point.model.isCurrent) ??
      points.find((point) => point.model.isRecommended) ??
      points.find(
        (point) => point.model.isSonoJot && frontier.includes(point.key),
      ) ??
      points[0],
  );

  const percent = (value: number) => `${value.toFixed(2)}%`;

  function readout(point: ResearchPoint): string {
    const model = point.model;
    const tag = availabilityLabel(model);
    const statusText =
      model.availability === "unreleased"
        ? "Unreleased, not in this build yet"
        : tag;
    const parts = [
      `${model.shortName} (${statusText})`,
      `${point.errors.toFixed(2)} word errors per 100 words`,
      `${formatSizeMb(point.sizeMb)}`,
      model.speed ? model.speed : "",
      model.matchedAppModel &&
      waitText(model.matchedAppModel.id, mac) !== "not measured"
        ? `waits ${waitText(model.matchedAppModel.id, mac)}`
        : "",
      frontier.includes(point.key) ? "on the line" : "",
    ];
    return parts.filter(Boolean).join(" · ");
  }

  const tableRows = $derived(
    [...compared]
      .filter((model) => model.chartPrimary)
      .sort((a, b) => {
        const sa = a.scores[metric] ?? 1000;
        const sb = b.scores[metric] ?? 1000;
        return sa - sb || (a.sizeMb ?? 1e9) - (b.sizeMb ?? 1e9);
      }),
  );

  const updatedLabel = $derived(formatUpdatedDate(dataset.meta.updatedAt));
  const missingOnMetric = $derived(
    compared.filter(
      (model) => model.chartPrimary && model.scores[metric] == null,
    ).length,
  );

  function localSummary(model: ModelEntry): string {
    const everyday = viewScore(model.id, mac, "everyday");
    const talks =
      viewScore(model.id, mac, "talks") ?? speechScore(model.id, mac, false);
    const parts: string[] = [];
    if (everyday) parts.push(`${everyday.value}% everyday`);
    else if (talks) parts.push(`${talks.value}% talks`);
    const wait = waitText(model.id, mac);
    if (wait !== "not measured") parts.push(`${wait} wait`);
    return parts.length ? parts.join(" · ") : "Not in current benchmark suite";
  }

  async function openResearchPortal() {
    if (!native) return;
    try {
      await call("open_legal_link", { url: "https://sonojot.com/research" });
    } catch {
      /* ignore */
    }
  }
</script>

<Sheet title="Compare models" {onclose}>
  {#if hardwareText}<p class="context" data-text-surface="flat">
      This computer: {hardwareText}
    </p>{/if}
  <div class="switches">
    <SegmentedControl
      label="Benchmark"
      options={RESEARCH_METRICS.map((item) => ({
        value: item.id,
        label: item.label,
      }))}
      value={metric}
      onchange={(item) => {
        metric = item;
        active = "";
      }}
    />
    <SegmentedControl
      label="Show as"
      options={[
        { value: "chart" as const, label: "Chart" },
        { value: "table" as const, label: "Table" },
      ]}
      value={layout}
      onchange={(next) => (layout = next)}
    />
  </div>
  {#if layout === "chart"}
    <p class="how" data-text-surface="flat">
      Up and left is better (fewer word errors, smaller download); the line
      joins models nothing else beats on both.
    </p>
    {#if points.length}
      <figure class="pareto">
        <svg
          viewBox="0 0 {W} {H}"
          role="group"
          aria-label="Word errors against download size for {points.length} models on {activeMetric.shortLabel}. Use Tab to read each model, or switch to Table."
        >
          {#each yTicks as tick}<g class="grid"
              ><line x1={left} x2={W - right} y1={y(tick)} y2={y(tick)} /><text
                x={left - 8}
                y={y(tick) + 4}
                text-anchor="end">{tick}%</text
              ></g
            >{/each}
          {#each sizeTicks(xMin, xMax) as tick}<g class="grid"
              ><line x1={x(tick)} x2={x(tick)} y1={top} y2={bottom} /><text
                x={x(tick)}
                y={bottom + 17}
                text-anchor="middle">{formatSizeMb(tick)}</text
              ></g
            >{/each}
          <text
            class="axis"
            x={(left + (W - right)) / 2}
            y={H - 10}
            text-anchor="middle">Download size (log scale)</text
          >
          <text
            class="axis"
            x={14}
            y={top}
            transform="rotate(-90 14 {top})"
            text-anchor="end">Fewer word errors →</text
          >
          {#if yMin > 0}<text class="axis-note" x={4} y={H - 10}
              >Axis starts at {yMin}%</text
            >{/if}
          {#if frontierPoints.length > 1}<polyline
              class="frontier"
              points={line}
            />{/if}
          {#each points as point (point.key)}{@const cx = x(
              point.sizeMb,
            )}{@const cy = y(point.errors)}{@const r = radius(point)}
            <g
              class="mark"
              class:sonojot={point.model.isSonoJot}
              class:unreleased={point.model.availability === "unreleased"}
              class:reference={point.model.availability === "reference"}
              class:gpu={point.gpu}
              class:faded={point.model.availability === "reference" &&
                !frontier.includes(point.key)}
              class:active={active === point.key}
              tabindex="0"
              role="button"
              aria-pressed={active === point.key}
              aria-label={readout(point)}
              data-chart-model={point.model.matchedAppModel?.id ?? point.key}
              data-research-key={point.key}
              data-availability={point.model.availability}
              onfocus={() => (active = point.key)}
              onmouseenter={() => (active = point.key)}
              onclick={() => (active = point.key)}
              onkeydown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  active = point.key;
                }
              }}
            >
              {#if point.model.isCurrent}<circle
                  class="in-use"
                  {cx}
                  {cy}
                  r={r + 4}
                />{/if}
              {#if point.gpu && !point.model.isSonoJot}<rect
                  class="dot"
                  x={cx - r * 0.9}
                  y={cy - r * 0.9}
                  width={r * 1.8}
                  height={r * 1.8}
                  transform="rotate(45 {cx} {cy})"
                />{:else}<circle class="dot" {cx} {cy} {r} />{/if}
              <circle class="hit" {cx} {cy} r={Math.max(14, r + 6)} />
            </g>
          {/each}
          {#each labelled as point (point.key)}{@const placed =
              placedLabels.get(point.key)}{@const sub = chartSublabel(
              point.model,
            )}
            {#if placed}
              <g
                class="label"
                class:sonojot={point.model.isSonoJot}
                class:unreleased={point.model.availability === "unreleased"}
                data-label-key={point.key}
                aria-hidden="true"
              >
                {#if placed.leader}<line
                    class="leader"
                    x1={placed.leader.x1}
                    y1={placed.leader.y1}
                    x2={placed.leader.x2}
                    y2={placed.leader.y2}
                  />{/if}
                <text x={placed.ax} y={placed.baseY} text-anchor={placed.anchor}
                  ><tspan class="name">{point.name}</tspan></text
                >
                {#if sub}<text
                    class="mark-word"
                    x={placed.ax}
                    y={placed.subY}
                    text-anchor={placed.anchor}>{sub}</text
                  >{/if}
              </g>
            {/if}
          {/each}
        </svg>
        <figcaption>
          <p class="readout" aria-live="polite" data-text-surface="flat">
            {shown ? readout(shown) : "Choose a mark to see its numbers."}
          </p>
          <p class="legend" data-text-surface="flat">
            <span class="key sonojot">●</span> SonoJot
            <span class="key unreleased">◌</span> Unreleased
            <span class="key app">●</span> Other in app
            <span class="key ref">●</span> Reference
            <span class="key ring">◯</span> In use
          </p>
        </figcaption>
      </figure>
    {:else}<p class="how">
        No models in the benchmark dataset have scores for {activeMetric.shortLabel}
        yet.
      </p>{/if}
  {:else}
    <div class="table-wrap">
      <table>
        <caption class="small" data-text-surface="flat"
          >{activeMetric.description} Lower word errors are better.</caption
        >
        <thead
          ><tr
            ><th scope="col">Model</th><th scope="col">Word errors</th><th
              scope="col">Speed</th
            ><th scope="col">Size</th><th scope="col">Source</th></tr
          ></thead
        >
        <tbody>
          {#each tableRows as model (model.key)}{@const score =
              model.scores[metric]}{@const status = availabilityLabel(model)}
            <tr
              data-table-model={model.matchedAppModel?.id ?? model.key}
              data-research-key={model.key}
              data-availability={model.availability}
            >
              <th scope="row"
                >{model.shortName}<small
                  class:unreleased={model.availability === "unreleased"}
                  class:reference={model.availability === "reference"}
                  >{status}</small
                ></th
              >
              <td class="num">{score != null ? percent(score) : "-"}</td>
              <td>{model.speed ?? "-"}</td>
              <td class="num">{formatSizeMb(model.sizeMb)}</td>
              <td class="src">{model.src ?? "-"}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    {#if extras.length}
      <div class="extras">
        <Disclosure
          title="Other models in this app ({extras.length})"
          bind:open={showExtras}
        >
          <p class="small extras-note" data-text-surface="flat">
            Older or secondary packages in this build were not run in the
            current research suite.
          </p>
          <ul class="extras-list">
            {#each extras as model (model.id)}
              <li data-extra-model={model.id}>
                <span class="extra-name"
                  >{shortSpeechName(model.id, model.name)}
                  <small>{gpuModel(model) ? "Graphics" : "Processor"}</small
                  ></span
                >
                <span class="extra-meta"
                  >{localSummary(model)} · {model.diskBytes
                    ? formatBytes(model.diskBytes)
                    : "-"}</span
                >
              </li>
            {/each}
          </ul>
        </Disclosure>
      </div>
    {/if}
  {/if}
  <p class="small foot" data-text-surface="flat">
    {activeMetric.description}{#if missingOnMetric}{` ${missingOnMetric} ${missingOnMetric === 1 ? "model has" : "models have"} no ${activeMetric.label} score.`}{/if}
  </p>
  <div class="meta-bar" data-text-surface="flat">
    <span class="small"
      >SonoJot Open ASR Research{#if updatedLabel}{` · Updated ${updatedLabel}`}{/if}{#if researchBenchmarks.source === "bundled" && native}{` · Offline copy`}{/if}</span
    >
    <span class="meta-actions">
      {#if native}<button
          type="button"
          class="text-action"
          disabled={researchBenchmarks.loading}
          onclick={() => void researchBenchmarks.refresh()}
          >{researchBenchmarks.loading ? "Updating…" : "Refresh"}</button
        ><button
          type="button"
          class="text-action"
          onclick={() => void openResearchPortal()}>Research page</button
        >{/if}
    </span>
  </div>
</Sheet>

<style>
  .context {
    margin: -8px 0 12px;
    color: var(--soft-ink);
    font-size: 14px;
  }
  .switches {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 12px;
    margin: 0 0 12px;
  }
  .how {
    margin: 0 0 8px;
    font-size: 14px;
  }
  .pareto {
    --sonojot-ink: var(--dye, #34432e);
    --app-ink: #926424;
    --ref-ink: var(--soft-ink);
    margin: 0;
  }
  :global([data-theme="slate"]) .pareto {
    --app-ink: #d4b573;
  }
  svg {
    display: block;
    width: 100%;
    height: auto;
    overflow: hidden;
  }
  .grid line {
    stroke: var(--line);
  }
  .grid text,
  .axis,
  .axis-note {
    fill: var(--soft-ink);
    font-size: 11px;
  }
  .axis {
    font-size: 11.5px;
  }
  .frontier {
    fill: none;
    stroke: var(--soft-ink);
    stroke-width: 1.5;
    stroke-opacity: 0.72;
  }
  .mark {
    color: var(--app-ink);
    cursor: pointer;
    outline: none;
  }
  .mark.sonojot {
    color: var(--sonojot-ink);
  }
  .mark.reference {
    color: var(--ref-ink);
  }
  .dot {
    fill: currentColor;
    stroke: var(--card);
    stroke-width: 1.2;
  }
  .mark.unreleased .dot {
    fill: var(--card);
    stroke: var(--sonojot-ink);
    stroke-width: 1.8;
    stroke-dasharray: 3 2;
  }
  .mark.faded .dot {
    opacity: 0.45;
  }
  .mark.active .dot,
  .mark:focus-visible .dot {
    opacity: 1;
    stroke: var(--ink);
    stroke-width: 2;
  }
  .mark.unreleased.active .dot,
  .mark.unreleased:focus-visible .dot {
    fill: var(--card);
    stroke: var(--ink);
    stroke-dasharray: 3 2;
  }
  .mark:focus-visible .hit {
    stroke: var(--focus);
    stroke-width: 2;
  }
  .hit {
    fill: transparent;
  }
  .in-use {
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
  }
  .label text {
    fill: var(--ink);
    font-size: 11.5px;
    paint-order: stroke;
    stroke: var(--card);
    stroke-width: 3.5px;
    stroke-linejoin: round;
  }
  .label .name {
    font-weight: 600;
  }
  .label.unreleased .name {
    font-weight: 500;
  }
  .label .mark-word {
    fill: var(--soft-ink);
    font-size: 10px;
  }
  .label.unreleased .mark-word {
    fill: var(--dye);
  }
  .leader {
    stroke: var(--soft-ink);
    stroke-width: 0.85;
    stroke-opacity: 0.75;
  }
  figcaption {
    margin-top: 6px;
  }
  .readout {
    min-height: 2.2em;
    margin: 0 0 4px;
    font-size: 13.5px;
  }
  .legend {
    margin: 0;
    font-size: 12px;
    color: var(--soft-ink);
  }
  .key {
    margin-left: 10px;
  }
  .key:first-child {
    margin-left: 0;
  }
  .key.sonojot,
  .key.unreleased {
    color: var(--dye);
  }
  .key.app {
    color: #926424;
  }
  :global([data-theme="slate"]) .key.app {
    color: #d4b573;
  }
  .key.ref {
    color: var(--soft-ink);
    opacity: 0.6;
  }
  .small {
    font-size: 12px;
    color: var(--soft-ink);
    margin: 6px 0 0;
  }
  .foot {
    margin-top: 6px;
  }
  .meta-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 4px 14px;
    margin-top: 4px;
  }
  .meta-bar .small {
    margin: 0;
  }
  .meta-actions {
    display: inline-flex;
    gap: 14px;
  }
  .meta-actions .text-action {
    font-size: 12px;
  }
  .table-wrap {
    overflow-x: auto;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13.5px;
  }
  caption {
    caption-side: top;
    text-align: left;
    margin: 0 0 8px;
  }
  th,
  td {
    text-align: left;
    padding: 7px 10px 7px 0;
    border-bottom: 1px solid var(--line);
    vertical-align: top;
  }
  thead th {
    font-weight: 600;
    color: var(--soft-ink);
    font-size: 12px;
  }
  tbody th {
    font-weight: 600;
  }
  tbody th small {
    display: block;
    font-weight: 400;
    font-size: 11.5px;
    color: var(--dye);
  }
  tbody th small.reference {
    color: var(--soft-ink);
  }
  tbody th small.unreleased {
    color: var(--dye);
    font-style: italic;
  }
  td.num {
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  td.src {
    font-size: 12px;
    color: var(--soft-ink);
  }
  .extras {
    margin-top: 14px;
  }
  .extras-note {
    margin: 0 0 8px;
  }
  .extras-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .extras-list li {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 4px 12px;
    font-size: 13px;
    padding: 4px 0;
    border-bottom: 1px solid var(--line);
  }
  .extra-name {
    font-weight: 500;
  }
  .extra-name small {
    font-weight: 400;
    color: var(--soft-ink);
    margin-left: 6px;
  }
  .extra-meta {
    color: var(--soft-ink);
    font-size: 12.5px;
  }
</style>
