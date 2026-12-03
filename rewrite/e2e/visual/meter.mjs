// Level meter verification from two independent sources: the DOM (bar
// geometry, lit classes, aria values) and the rendered pixels (which bars are
// actually painted in the meter colour). A meter passes only when both agree.
import { crop, decodePng, stats } from "../lib/png.mjs";

/** DOM view of a bar meter (src/components/Meter.svelte). */
export async function readBars(meter) {
  return meter.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const bars = [...el.children].map((bar) => {
      const r = bar.getBoundingClientRect();
      return { x: r.left - box.left, y: r.top - box.top, width: r.width, height: r.height, lit: bar.classList.contains("lit") };
    });
    const lit = bars.filter((b) => b.lit);
    const last = lit.at(-1);
    return {
      box: { x: box.left, y: box.top, width: box.width, height: box.height },
      count: bars.length,
      lit: lit.length,
      litFraction: bars.length ? lit.length / bars.length : 0,
      litExtentPx: last ? last.x + last.width : 0,
      barHeights: [...new Set(bars.map((b) => Math.round(b.height)))],
      valueNow: Number(el.getAttribute("aria-valuenow")),
      valueText: el.getAttribute("aria-valuetext"),
      bars,
    };
  });
}

/**
 * Pixel view: screenshot the meter with a few pixels of surrounding paper and
 * classify every bar by the colour of its centre column against that paper.
 * Unlit bars are ink at 11% opacity (a faint tint), lit bars the full dye.
 */
export async function readBarPixels(meter, dom) {
  dom ??= await readBars(meter);
  const page = meter.page();
  const margin = 3;
  const { box } = dom;
  const x0 = Math.max(0, Math.floor(box.x - margin));
  const y0 = Math.max(0, Math.floor(box.y - margin));
  const clip = { x: x0, y: y0, width: Math.ceil(box.x + box.width + margin) - x0, height: Math.ceil(box.y + box.height + margin) - y0 };
  const image = decodePng(await page.screenshot({ clip, animations: "disabled" }));
  const ox = box.x - clip.x;
  const oy = box.y - clip.y;
  // Paper: the strip just above the meter (and below, if the top is clipped).
  const above = stats(crop(image, { x: ox, y: 0, width: box.width, height: Math.max(1, Math.floor(oy) - 1) }));
  const below = stats(crop(image, { x: ox, y: Math.ceil(oy + box.height) + 1, width: box.width, height: margin - 1 }));
  const paper = above.count && above.spread < 0.08 ? above : below;
  const distance = (a, b) => Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
  // Chromium snaps each bar to whole pixels; test every column of the snapped
  // span and keep the strongest, so thin (1–2 px) bars are read correctly.
  const bars = dom.bars.map((bar) => {
    const left = Math.round(ox + bar.x);
    const right = Math.max(left + 1, Math.round(ox + bar.x + bar.width));
    let best = null;
    for (let column = left; column < right; column++) {
      const centre = stats(crop(image, { x: column, y: oy + bar.y + 2, width: 1, height: Math.max(1, bar.height - 4) }));
      const d = distance(centre, paper);
      if (!best || d > best.d) best = { d, centre };
    }
    if (bar.width < 0.5) best = { d: 0, centre: paper };
    return { distance: +best.d.toFixed(1), colour: [Math.round(best.centre.r), Math.round(best.centre.g), Math.round(best.centre.b)], width: +bar.width.toFixed(2) };
  });
  const lit = bars.map((b) => b.distance > 60);
  return {
    litBars: lit.filter(Boolean).length,
    litPattern: lit.map((v) => (v ? "█" : "·")).join(""),
    bars,
    paper: [Math.round(paper.r), Math.round(paper.g), Math.round(paper.b)],
  };
}

/** Both views of a meter; the pixel and DOM lit counts must agree. */
export async function meterReading(meter) {
  const dom = await readBars(meter);
  const pixels = await readBarPixels(meter, dom);
  return { ...dom, pixels, agree: Math.abs(pixels.litBars - dom.lit) <= 1 };
}

/**
 * The meeting recording band draws each source as an ink trace (SVG path of
 * vertical strokes whose length follows the level). Returns the drawn
 * amplitude from the path geometry and the painted ink height in pixels.
 */
export async function readTrace(svg) {
  const geometry = await svg.evaluate((el) => {
    const path = el.querySelector("path");
    const d = path?.getAttribute("d") ?? "";
    const numbers = [...d.matchAll(/[ML]([\d.]+),([\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
    const lengths = [];
    for (let i = 0; i + 1 < numbers.length; i += 2) lengths.push(Math.abs(numbers[i + 1][1] - numbers[i][1]));
    const view = el.viewBox.baseVal;
    const box = el.getBoundingClientRect();
    return {
      strokes: lengths.length,
      maxStroke: lengths.length ? Math.max(...lengths) : 0,
      lastStroke: lengths.at(-1) ?? 0,
      recent: lengths.slice(-4),
      viewHeight: view.height,
      pixelHeight: box.height,
    };
  });
  const image = decodePng(await svg.screenshot({ animations: "disabled" }));
  const rowsWithInk = [];
  const reference = stats(crop(image, { x: 0, y: 0, width: Math.max(1, Math.floor(image.width * 0.1)), height: 2 }));
  for (let y = 0; y < image.height; y++) {
    // A newly started trace has only a few strokes at its right edge. Averaging
    // an entire half-row dilutes their tips into the surrounding paper. Read
    // individual pixels, using the same ink/paper distance as the bar reader.
    for (let x = Math.floor(image.width * 0.5); x < image.width; x++) {
      const offset = (y * image.width + x) * 4;
      const distance = Math.hypot(
        image.data[offset] - reference.r,
        image.data[offset + 1] - reference.g,
        image.data[offset + 2] - reference.b,
      );
      if (distance > 60) {
        rowsWithInk.push(y);
        break;
      }
    }
  }
  const inkHeight = rowsWithInk.length ? rowsWithInk.at(-1) - rowsWithInk[0] + 1 : 0;
  return {
    ...geometry,
    amplitude: geometry.viewHeight ? geometry.maxStroke / geometry.viewHeight : 0,
    current: geometry.viewHeight ? Math.max(...(geometry.recent.length ? geometry.recent : [0])) / geometry.viewHeight : 0,
    inkHeightPx: inkHeight,
  };
}
