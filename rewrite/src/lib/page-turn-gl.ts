/** Native paper compositor and an isometric cylindrical page curl. */
export type TurnDirection = "forward" | "tab-down" | "tab-up" | "back";
export type TurnMode = "skip" | "webgl" | "crossfade";
export type Vec3 = readonly [number, number, number];
export interface CurlVertex {
  position: Vec3;
  normal: Vec3;
}
export interface CurlParameters {
  width: number;
  height: number;
  progress: number;
  direction: TurnDirection;
}
export interface PageGrid {
  uv: Float32Array;
  normals: Float32Array;
  indices: Uint16Array;
}
export const TURN_DURATION_MS = 420;
export const FALLBACK_DURATION_MS = 180;
const clamp = (n: number) =>
  Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0));
export function chooseTurnMode(
  reducedMotion: boolean,
  hasWebGL: boolean,
): TurnMode {
  return reducedMotion ? "skip" : hasWebGL ? "webgl" : "crossfade";
}
/** Critically damped travel, with zero velocity at both handoff boundaries. */
export function pageTurnEase(progress: number): number {
  const p = clamp(progress),
    t = p * p * (3 - 2 * p);
  return (1 - (1 + 6 * t) * Math.exp(-6 * t)) / (1 - 7 * Math.exp(-6));
}
export function createPageGrid(columns = 64, rows = 48): PageGrid {
  if (
    !Number.isInteger(columns) ||
    !Number.isInteger(rows) ||
    columns < 1 ||
    rows < 1 ||
    (columns + 1) * (rows + 1) > 65536
  )
    throw new RangeError("Page grid must fit unsigned 16-bit indices");
  const count = (columns + 1) * (rows + 1);
  const uv = new Float32Array(count * 2),
    normals = new Float32Array(count * 3),
    indices = new Uint16Array(columns * rows * 6);
  for (let y = 0; y <= rows; y++)
    for (let x = 0; x <= columns; x++) {
      const i = y * (columns + 1) + x;
      uv.set([x / columns, y / rows], i * 2);
      normals[i * 3 + 2] = 1;
      if (x < columns && y < rows) {
        const j = i + columns + 1;
        indices.set([i, j, i + 1, i + 1, j, j + 1], (y * columns + x) * 6);
      }
    }
  return { uv, normals, indices };
}
export function curlSettings({
  width,
  height,
  progress,
  direction,
}: CurlParameters) {
  const w = Math.max(1, Number.isFinite(width) ? width : 1),
    h = Math.max(1, Number.isFinite(height) ? height : 1);
  const amount = direction === "back" ? clamp(progress) : 1 - clamp(progress);
  const angle = ((direction === "tab-up" ? -1 : 1) * Math.PI) / 12;
  const cos = Math.cos(angle),
    sin = Math.sin(angle),
    radius = w * 0.095;
  const reach = w * cos + h * Math.abs(sin);
  const crease =
    w * cos +
    (h * Math.abs(sin)) / 2 -
    amount * (reach + Math.PI * radius + w * 0.12);
  return { width: w, height: h, amount, cos, sin, radius, crease };
}
/** The orthonormal axis, circular arc and straight continuation have unit
 * derivatives. x/y are CSS pixels from the upper-left; z faces the viewer. */
export function deformPageVertex(
  u: number,
  v: number,
  params: CurlParameters,
): CurlVertex {
  const { width, height, amount, cos, sin, radius, crease } =
    curlSettings(params);
  const x = u * width,
    y = v * height;
  if (amount === 0) return { position: [x, y, 0], normal: [0, 0, 1] };
  const s = x * cos + (y - height / 2) * sin,
    q = -x * sin + (y - height / 2) * cos;
  const distance = Math.max(0, s - crease),
    angle = Math.min(Math.PI, distance / radius);
  const rolled =
    distance > 0
      ? crease +
        radius * Math.sin(angle) -
        Math.max(0, distance - Math.PI * radius)
      : s;
  return {
    position: [
      rolled * cos - q * sin,
      rolled * sin + q * cos + height / 2,
      radius * (1 - Math.cos(angle)),
    ],
    normal: [-Math.sin(angle) * cos, -Math.sin(angle) * sin, Math.cos(angle)],
  };
}
type RGBA = readonly [number, number, number, number];
export interface PaperPalette {
  card: RGBA;
  ink: RGBA;
  contact: RGBA;
  light: RGBA;
  theme: "fog" | "slate";
}
const stockImages = new Map<string, HTMLImageElement>();
const pendingStock = new Map<string, Promise<void>>();
const materialTiles = new Map<string, HTMLCanvasElement>();
function cssURL(value: string): string | undefined {
  return /url\(["']?([^"')]+)["']?\)/.exec(value)?.[1];
}
function safeLocalURL(value: string, doc: Document): boolean {
  if (value.startsWith("data:image/"))
    return !value.startsWith("data:image/svg");
  try {
    return new URL(value, doc.baseURI).origin === new URL(doc.baseURI).origin;
  } catch {
    return false;
  }
}
/** Decode bundled CSS stock before navigation. Capture itself never fetches,
 * serializes HTML, or rasterizes foreignObject. */
export function preparePageTurn(frame: HTMLElement): Promise<void> {
  const style = getComputedStyle(frame);
  const url =
    cssURL(style.backgroundImage) ??
    cssURL(style.getPropertyValue("--paper-image"));
  if (!url || stockImages.has(url) || !safeLocalURL(url, frame.ownerDocument))
    return Promise.resolve();
  const previous = pendingStock.get(url);
  if (previous) return previous;
  const task = (async () => {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    try {
      await img.decode();
      stockImages.set(url, img);
      const ratio = Math.min(
        2,
        frame.ownerDocument.defaultView?.devicePixelRatio ?? 1,
      );
      for (const element of [
        frame,
        ...frame.querySelectorAll<HTMLElement>(
          ".stock, .button, .quiet-chip, .pipeline-band",
        ),
      ]) {
        materialTile(getComputedStyle(element), ratio, frame.ownerDocument);
      }
    } catch {
      /* Flat material remains usable. */
    }
    pendingStock.delete(url);
  })();
  pendingStock.set(url, task);
  return task;
}
function canvasFor(
  doc: Document,
  width: number,
  height: number,
): HTMLCanvasElement {
  const canvas = doc.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(width));
  canvas.height = Math.max(1, Math.ceil(height));
  return canvas;
}
function color(ctx: CanvasRenderingContext2D, value: string): RGBA {
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = "transparent";
  ctx.fillStyle = value || "transparent";
  ctx.fillRect(0, 0, 1, 1);
  const p = ctx.getImageData(0, 0, 1, 1).data;
  return [p[0] / 255, p[1] / 255, p[2] / 255, p[3] / 255];
}
export function readPaperPalette(frame: HTMLElement): PaperPalette {
  const studio = frame.closest<HTMLElement>(".studio") ?? frame,
    s = getComputedStyle(studio);
  const ctx = canvasFor(frame.ownerDocument, 1, 1).getContext("2d");
  if (!ctx) throw new Error("Paper canvas unavailable");
  return {
    card: color(ctx, s.getPropertyValue("--card")),
    ink: color(ctx, s.getPropertyValue("--ink")),
    contact: color(ctx, s.getPropertyValue("--contact")),
    light: color(ctx, s.getPropertyValue("--light")),
    theme: studio.dataset.theme === "slate" ? "slate" : "fog",
  };
}
/** Split CSS layers without splitting functions or gradient stops. */
function layers(value: string): string[] {
  const result: string[] = [];
  let start = 0,
    depth = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "(") depth++;
    if (value[i] === ")") depth--;
    if (value[i] === "," && depth === 0) {
      result.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  result.push(value.slice(start).trim());
  return result;
}
const px = (value: string) => parseFloat(value) || 0;
type Box = { x: number; y: number; width: number; height: number };
function rounded(
  ctx: CanvasRenderingContext2D,
  b: Box,
  s: CSSStyleDeclaration,
  inset = 0,
) {
  const radius = (value: string) =>
    Math.max(
      0,
      (value.includes("%")
        ? (px(value) * Math.min(b.width, b.height)) / 100
        : px(value)) - inset,
    );
  const rs = [
    s.borderTopLeftRadius,
    s.borderTopRightRadius,
    s.borderBottomRightRadius,
    s.borderBottomLeftRadius,
  ].map(radius);
  const x = b.x + inset,
    y = b.y + inset,
    w = Math.max(0, b.width - inset * 2),
    h = Math.max(0, b.height - inset * 2);
  const [tl, tr, br, bl] = rs.map((r) => Math.min(r, Math.min(w, h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + tl, y);
  ctx.lineTo(x + w - tr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + tr);
  ctx.lineTo(x + w, y + h - br);
  ctx.quadraticCurveTo(x + w, y + h, x + w - br, y + h);
  ctx.lineTo(x + bl, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - bl);
  ctx.lineTo(x, y + tl);
  ctx.quadraticCurveTo(x, y, x + tl, y);
  ctx.closePath();
}
function gradient(
  ctx: CanvasRenderingContext2D,
  value: string,
  b: Box,
): CanvasGradient | undefined {
  if (!value.startsWith("linear-gradient(")) return;
  const stops = layers(value.slice(16, -1));
  let angle = Math.PI;
  if (/deg$/.test(stops[0]))
    angle = (px(stops.shift() ?? "180") * Math.PI) / 180;
  else if (stops[0].startsWith("to ")) {
    const to = stops.shift() ?? "";
    angle = to.includes("right")
      ? Math.PI / 2
      : to.includes("left")
        ? -Math.PI / 2
        : to.includes("top")
          ? 0
          : Math.PI;
  }
  const dx = Math.sin(angle),
    dy = -Math.cos(angle),
    length = Math.abs(b.width * dx) + Math.abs(b.height * dy);
  const g = ctx.createLinearGradient(
    b.x + b.width / 2 - (dx * length) / 2,
    b.y + b.height / 2 - (dy * length) / 2,
    b.x + b.width / 2 + (dx * length) / 2,
    b.y + b.height / 2 + (dy * length) / 2,
  );
  stops.forEach((stop, i) => {
    const m = /^(.*?)\s+([\d.]+)%$/.exec(stop);
    try {
      g.addColorStop(
        m ? clamp(Number(m[2]) / 100) : i / Math.max(1, stops.length - 1),
        m ? m[1] : stop,
      );
    } catch {
      /* Optional paint must not cancel navigation. */
    }
  });
  return g;
}
/** Bake the fixed stock tile once per material. Repeating an already blended
 * tile avoids a canvas readback for each multiply/soft-light background. */
function materialTile(
  s: CSSStyleDeclaration,
  ratio: number,
  doc: Document,
): HTMLCanvasElement | undefined {
  if (s.backgroundClip.includes("text")) return;
  const images = layers(s.backgroundImage);
  const url = images.map(cssURL).find(Boolean);
  const image = url ? stockImages.get(url) : undefined;
  if (!image) return;
  // Only uniform overlays are tileable. Directional gradients use normal paint.
  const overlays = images.filter((value) =>
    value.startsWith("linear-gradient("),
  );
  if (
    overlays.some((value) => {
      const stops = layers(value.slice(16, -1));
      return stops.length !== 2 || stops[0] !== stops[1];
    })
  )
    return;
  const key = [
    s.backgroundColor,
    s.backgroundImage,
    s.backgroundBlendMode,
    s.backgroundSize,
    ratio,
  ].join("|");
  const cached = materialTiles.get(key);
  if (cached) return cached;
  const sizes = layers(s.backgroundSize),
    blends = layers(s.backgroundBlendMode);
  const index = images.findIndex((value) => cssURL(value) === url);
  const size = sizes[index % sizes.length].split(/\s+/);
  const width =
    px(size[0]) || px(s.getPropertyValue("--paper-tile-size")) || 620;
  const height =
    px(size[1]) || (width * image.naturalHeight) / image.naturalWidth;
  const canvas = canvasFor(doc, width * ratio, height * ratio),
    ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return;
  ctx.fillStyle = s.backgroundColor;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (let i = images.length - 1; i >= 0; i--) {
    const blend = blends[i % blends.length];
    ctx.globalCompositeOperation =
      blend === "multiply" || blend === "soft-light" ? blend : "source-over";
    if (cssURL(images[i]) === url)
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    else if (images[i].startsWith("linear-gradient(")) {
      ctx.fillStyle = layers(images[i].slice(16, -1))[0];
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
  }
  if (materialTiles.size >= 8)
    materialTiles.delete(materialTiles.keys().next().value ?? "");
  materialTiles.set(key, canvas);
  return canvas;
}
function paintBackground(
  ctx: CanvasRenderingContext2D,
  b: Box,
  s: CSSStyleDeclaration,
) {
  if (s.backgroundClip.includes("text")) return;
  ctx.save();
  rounded(ctx, b, s);
  ctx.clip();
  const ratio = Math.min(2, Math.abs(ctx.getTransform().a));
  const baked = materialTile(s, ratio, ctx.canvas.ownerDocument);
  if (baked) {
    const pattern = ctx.createPattern(baked, "repeat");
    if (pattern) {
      pattern.setTransform(
        new DOMMatrix()
          .translate(
            b.x +
              (s.backgroundOrigin.startsWith("border-box")
                ? 0
                : px(s.borderLeftWidth)),
            b.y +
              (s.backgroundOrigin.startsWith("border-box")
                ? 0
                : px(s.borderTopWidth)),
          )
          .scale(1 / ratio),
      );
      ctx.fillStyle = pattern;
      ctx.fillRect(b.x, b.y, b.width, b.height);
    }
    ctx.restore();
    return;
  }
  ctx.fillStyle = s.backgroundColor;
  ctx.fillRect(b.x, b.y, b.width, b.height);
  const images = layers(s.backgroundImage),
    sizes = layers(s.backgroundSize),
    blends = layers(s.backgroundBlendMode);
  for (let i = images.length - 1; i >= 0; i--) {
    const value = images[i],
      url = cssURL(value),
      img = url ? stockImages.get(url) : undefined,
      blend = blends[i % blends.length];
    ctx.globalCompositeOperation =
      blend === "multiply" || blend === "soft-light" ? blend : "source-over";
    if (img) {
      const size = sizes[i % sizes.length].split(/\s+/),
        tile =
          px(size[0]) ||
          px(s.getPropertyValue("--paper-tile-size")) ||
          img.naturalWidth;
      const pattern = ctx.createPattern(img, "repeat");
      if (pattern) {
        const originX =
            b.x +
            (s.backgroundOrigin === "border-box" ? 0 : px(s.borderLeftWidth)),
          originY =
            b.y +
            (s.backgroundOrigin === "border-box" ? 0 : px(s.borderTopWidth));
        pattern.setTransform(
          new DOMMatrix()
            .translate(originX, originY)
            .scale(
              tile / img.naturalWidth,
              (px(size[1]) || (tile * img.naturalHeight) / img.naturalWidth) /
                img.naturalHeight,
            ),
        );
        ctx.fillStyle = pattern;
        ctx.fillRect(b.x, b.y, b.width, b.height);
      }
    } else {
      const fill = gradient(ctx, value, b);
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fillRect(b.x, b.y, b.width, b.height);
      }
    }
  }
  ctx.restore();
}
function shadowParts(value: string) {
  const match = /^(.*?)(-?[\d.]+px)\s+(-?[\d.]+px)(.*)$/.exec(
    value.replace(/\binset\b/g, "").trim(),
  );
  if (!match) return;
  const tail = match[4].trim().split(/\s+/);
  return {
    color: match[1].trim(),
    x: px(match[2]),
    y: px(match[3]),
    blur: Math.max(0, px(tail[0] ?? "0")),
    spread: px(tail[1] ?? "0"),
    inset: /\binset\b/.test(value),
  };
}
function paintShadows(
  ctx: CanvasRenderingContext2D,
  b: Box,
  s: CSSStyleDeclaration,
  inset: boolean,
) {
  for (const layer of layers(s.boxShadow).reverse()) {
    const p = shadowParts(layer);
    if (!p || p.inset !== inset) continue;
    ctx.save();
    ctx.shadowColor = p.color;
    ctx.shadowBlur = p.blur;
    const scale = Math.abs(ctx.getTransform().a);
    ctx.shadowOffsetX = p.x * scale;
    ctx.shadowOffsetY = p.y * scale;
    ctx.shadowBlur = p.blur * scale;
    if (inset) {
      rounded(ctx, b, s);
      ctx.clip();
      ctx.beginPath();
      ctx.rect(b.x - 80, b.y - 80, b.width + 160, b.height + 160);
      ctx.rect(
        b.x + p.spread,
        b.y + p.spread,
        Math.max(0, b.width - p.spread * 2),
        Math.max(0, b.height - p.spread * 2),
      );
      ctx.fillStyle = p.color;
      ctx.fill("evenodd");
    } else {
      const offset = b.x + b.width + p.blur * 4 + Math.abs(p.spread) * 2 + 32;
      ctx.shadowOffsetX += offset * scale;
      rounded(ctx, { ...b, x: b.x - offset }, s, -p.spread);
      ctx.fillStyle =
        s.backgroundColor === "rgba(0, 0, 0, 0)" ? p.color : s.backgroundColor;
      ctx.fill();
    }
    ctx.restore();
  }
}
function paintBorder(
  ctx: CanvasRenderingContext2D,
  b: Box,
  s: CSSStyleDeclaration,
) {
  const widths = [
      s.borderTopWidth,
      s.borderRightWidth,
      s.borderBottomWidth,
      s.borderLeftWidth,
    ].map(px),
    colors = [
      s.borderTopColor,
      s.borderRightColor,
      s.borderBottomColor,
      s.borderLeftColor,
    ];
  if (!widths.some(Boolean)) return;
  ctx.save();
  rounded(ctx, b, s);
  ctx.clip();
  if (
    widths.every((w) => w === widths[0]) &&
    colors.every((c) => c === colors[0])
  ) {
    rounded(ctx, b, s, widths[0] / 2);
    ctx.lineWidth = widths[0];
    ctx.strokeStyle = colors[0];
    ctx.stroke();
  } else {
    const boxes = [
      [b.x, b.y, b.width, widths[0]],
      [b.x + b.width - widths[1], b.y, widths[1], b.height],
      [b.x, b.y + b.height - widths[2], b.width, widths[2]],
      [b.x, b.y, widths[3], b.height],
    ];
    boxes.forEach(([x, y, w, h], i) => {
      ctx.fillStyle = colors[i];
      ctx.fillRect(x, y, w, h);
    });
  }
  ctx.restore();
}
function font(ctx: CanvasRenderingContext2D, s: CSSStyleDeclaration) {
  ctx.font = `${s.fontStyle} ${s.fontVariant} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.direction = s.direction === "rtl" ? "rtl" : "ltr";
  ctx.fillStyle = s.getPropertyValue("-webkit-text-fill-color") || s.color;
  if ("letterSpacing" in ctx)
    ctx.letterSpacing = s.letterSpacing === "normal" ? "0px" : s.letterSpacing;
  if ("fontKerning" in ctx) ctx.fontKerning = "normal";
}
function transformedText(text: string, s: CSSStyleDeclaration): string {
  return s.textTransform === "uppercase"
    ? text.toLocaleUpperCase()
    : s.textTransform === "lowercase"
      ? text.toLocaleLowerCase()
      : s.textTransform === "capitalize"
        ? text.replace(/\b\p{L}/gu, (c) => c.toLocaleUpperCase())
        : text;
}
function paintText(
  ctx: CanvasRenderingContext2D,
  node: Text,
  s: CSSStyleDeclaration,
  origin: DOMRect,
  range: Range,
) {
  if (!node.textContent?.trim()) return;
  font(ctx, s);
  const raw = node.textContent,
    whitespace =
      s.whiteSpace.startsWith("pre") || s.whiteSpace === "break-spaces";
  const draw = (text: string, rect: DOMRect) => {
    if (
      !rect.width ||
      !rect.height ||
      rect.bottom < origin.top ||
      rect.top > origin.bottom
    )
      return;
    const value = transformedText(
        whitespace ? text : text.replace(/\s+/g, " "),
        s,
      ),
      metric = ctx.measureText(value);
    const ascent = metric.fontBoundingBoxAscent ?? px(s.fontSize) * 0.8,
      descent = metric.fontBoundingBoxDescent ?? px(s.fontSize) * 0.2;
    const x = rect.left - origin.left,
      y = rect.top - origin.top + (rect.height - ascent - descent) / 2 + ascent;
    for (const shadow of layers(s.textShadow).reverse()) {
      const p = shadowParts(shadow);
      if (!p) continue;
      ctx.save();
      ctx.fillStyle = p.color;
      ctx.shadowColor = p.color;
      ctx.shadowBlur = p.blur;
      ctx.fillText(value, x + p.x, y + p.y);
      ctx.restore();
    }
    ctx.fillText(value, x, y);
  };
  range.selectNodeContents(node);
  const rects = range.getClientRects();
  if (rects.length <= 1) {
    if (rects[0]) draw(raw, rects[0]);
    return;
  }
  // Binary search line ends rather than querying every transcript character.
  let start = 0;
  if (rects[0]?.bottom < origin.top) {
    let low = 0,
      high = raw.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      range.setStart(node, mid);
      range.setEnd(node, mid + 1);
      if (range.getBoundingClientRect().bottom < origin.top) low = mid + 1;
      else high = mid;
    }
    start = low;
  }
  while (start < raw.length) {
    range.setStart(node, start);
    range.setEnd(node, Math.min(raw.length, start + 1));
    const first = range.getBoundingClientRect();
    if (first.top > origin.bottom) break;
    let low = start + 1,
      high = raw.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      range.setEnd(node, mid);
      const candidate = range.getClientRects();
      if (
        candidate.length <= 1 ||
        Math.abs(candidate[candidate.length - 1].top - first.top) < 1
      )
        low = mid;
      else high = mid - 1;
    }
    range.setEnd(node, low);
    draw(raw.slice(start, low), range.getBoundingClientRect());
    start = low;
  }
}
function paintSVG(ctx: CanvasRenderingContext2D, svg: SVGSVGElement, b: Box) {
  const view = svg.viewBox.baseVal;
  if (!view.width || !view.height) return;
  ctx.save();
  ctx.translate(b.x, b.y);
  ctx.scale(b.width / view.width, b.height / view.height);
  ctx.translate(-view.x, -view.y);
  const visit = (el: Element) => {
    ctx.save();
    if (el instanceof SVGGraphicsElement) {
      const transforms = el.transform.baseVal;
      for (let i = 0; i < transforms.numberOfItems; i++) {
        const m = transforms.getItem(i).matrix;
        ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
      }
    }
    const s = getComputedStyle(el),
      n = (key: string) => px(el.getAttribute(key) ?? "0");
    let path: Path2D | undefined;
    if (el.tagName === "path") path = new Path2D(el.getAttribute("d") ?? "");
    if (el.tagName === "circle" || el.tagName === "ellipse") {
      path = new Path2D();
      path.ellipse(
        n("cx"),
        n("cy"),
        n("r") || n("rx"),
        n("r") || n("ry"),
        0,
        0,
        Math.PI * 2,
      );
    }
    if (el.tagName === "rect") {
      path = new Path2D();
      path.rect(n("x"), n("y"), n("width"), n("height"));
    }
    if (el.tagName === "line") {
      path = new Path2D();
      path.moveTo(n("x1"), n("y1"));
      path.lineTo(n("x2"), n("y2"));
    }
    if (el.tagName === "polyline" || el.tagName === "polygon") {
      const points = (el.getAttribute("points") ?? "")
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      path = new Path2D();
      for (let i = 0; i + 1 < points.length; i += 2) {
        if (!i) path.moveTo(points[i], points[i + 1]);
        else path.lineTo(points[i], points[i + 1]);
      }
      if (el.tagName === "polygon") path.closePath();
    }
    if (path && s.visibility !== "hidden") {
      ctx.globalAlpha *= Number(s.opacity);
      if (s.fill !== "none") {
        ctx.fillStyle = s.fill === "currentcolor" ? s.color : s.fill;
        ctx.fill(path, s.fillRule === "evenodd" ? "evenodd" : "nonzero");
      }
      if (s.stroke !== "none") {
        ctx.strokeStyle = s.stroke === "currentcolor" ? s.color : s.stroke;
        ctx.lineWidth = px(s.strokeWidth);
        ctx.lineCap = s.strokeLinecap as CanvasLineCap;
        ctx.lineJoin = s.strokeLinejoin as CanvasLineJoin;
        ctx.stroke(path);
      }
    }
    for (const child of el.children) visit(child);
    ctx.restore();
  };
  for (const child of svg.children) visit(child);
  ctx.restore();
}
export interface CaptureOptions {
  pixelRatio?: number;
  paperOnly?: boolean;
}
/** Snapshot the visible scrollport without DOM mutation or network activity. */
export function capturePageTexture(
  frame: HTMLElement,
  options: CaptureOptions = {},
): HTMLCanvasElement {
  const bounds = frame.getBoundingClientRect();
  const dpr = Math.min(
    Math.max(
      1,
      options.pixelRatio ??
        frame.ownerDocument.defaultView?.devicePixelRatio ??
        1,
    ),
    3,
    4096 / Math.max(1, bounds.width, bounds.height),
  );
  const canvas = canvasFor(
      frame.ownerDocument,
      bounds.width * dpr,
      bounds.height * dpr,
    ),
    ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Paper canvas unavailable");
  ctx.scale(dpr, dpr);
  const range = frame.ownerDocument.createRange();
  const visit = (el: Element, root = false) => {
    if (
      el.hasAttribute("data-page-turn-overlay") ||
      el.matches("script, style, template")
    )
      return;
    const s = getComputedStyle(el);
    if (
      s.display === "none" ||
      s.visibility === "hidden" ||
      Number(s.opacity) === 0
    )
      return;
    const rect = root ? bounds : el.getBoundingClientRect();
    if (
      rect.bottom < bounds.top ||
      rect.top > bounds.bottom ||
      rect.right < bounds.left ||
      rect.left > bounds.right
    )
      return;
    const b = {
      x: rect.left - bounds.left,
      y: rect.top - bounds.top,
      width: rect.width,
      height: rect.height,
    };
    ctx.save();
    ctx.globalAlpha *= Number(s.opacity);
    paintShadows(ctx, b, s, false);
    paintBackground(ctx, b, s);
    paintShadows(ctx, b, s, true);
    paintBorder(ctx, b, s);
    if (options.paperOnly) {
      ctx.restore();
      return;
    }
    if (
      root ||
      /hidden|clip|scroll|auto/.test(`${s.overflowX} ${s.overflowY}`)
    ) {
      rounded(ctx, b, s);
      ctx.clip();
    }
    if (el instanceof SVGSVGElement) paintSVG(ctx, el, b);
    else if (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement
    ) {
      ctx.save();
      rounded(ctx, b, s);
      ctx.clip();
      font(ctx, s);
      const value =
        el instanceof HTMLSelectElement
          ? (el.selectedOptions[0]?.textContent ?? "")
          : el instanceof HTMLInputElement && el.type === "password"
            ? "•".repeat(el.value.length)
            : el.value || el.placeholder;
      const lineHeight = px(s.lineHeight) || px(s.fontSize) * 1.2,
        y =
          el instanceof HTMLTextAreaElement
            ? b.y + px(s.paddingTop) + px(s.fontSize)
            : b.y + (b.height + px(s.fontSize) * 0.7) / 2;
      value
        .split("\n")
        .forEach((line, i) =>
          ctx.fillText(
            line,
            b.x + px(s.paddingLeft) + px(s.borderLeftWidth) - el.scrollLeft,
            y + i * lineHeight - el.scrollTop,
          ),
        );
      ctx.restore();
    } else if (el instanceof HTMLImageElement) {
      if (
        el.complete &&
        el.naturalWidth &&
        safeLocalURL(el.currentSrc || el.src, frame.ownerDocument) &&
        !/\.svg(?:[?#]|$)/.test(el.currentSrc || el.src)
      )
        ctx.drawImage(el, b.x, b.y, b.width, b.height);
    } else
      for (const child of el.childNodes) {
        if (child.nodeType === Node.TEXT_NODE)
          paintText(ctx, child as Text, s, bounds, range);
        else if (child instanceof Element) visit(child);
      }
    ctx.restore();
  };
  visit(frame, true);
  return canvas;
}
const VERTEX = `
precision highp float;
attribute vec2 aUV;
uniform vec2 uSize;
uniform vec4 uCurl;
uniform float uRadius;
uniform float uPass;
varying vec2 vUV;
varying vec3 vNormal;
varying float vHeight;
void main() {
  vec2 xy = aUV * uSize;
  float c = uCurl.x, s = uCurl.y, crease = uCurl.z;
  float along = xy.x*c + (xy.y-uSize.y*.5)*s;
  float across = -xy.x*s + (xy.y-uSize.y*.5)*c;
  float d = max(0., along-crease) * uCurl.w;
  float theta = min(3.14159265359, d/uRadius);
  float rolled = d > 0. ? crease+uRadius*sin(theta)-max(0.,d-3.14159265359*uRadius) : along;
  vec3 p = vec3(rolled*c-across*s, rolled*s+across*c+uSize.y*.5, uRadius*(1.-cos(theta)));
  vNormal = vec3(-sin(theta)*c, sin(theta)*s, cos(theta));
  vHeight = p.z; vUV = aUV;
  if (uPass > .5) { p = vec3(xy,0.); }
  float camera = max(uSize.x,uSize.y)*3.;
  gl_Position = vec4(p.x/uSize.x*2.-1., 1.-p.y/uSize.y*2., -p.z/camera, 1.-p.z/camera);
}`;
const FRAGMENT = `
precision highp float;
uniform sampler2D uFrontTex;
uniform sampler2D uPaperTex;
uniform vec4 uContact;
uniform vec4 uLight;
uniform vec3 uInk;
uniform vec2 uSize;
uniform float uPass;
uniform float uShadowAlpha;
uniform vec4 uCurl;
uniform float uRadius;
varying vec2 vUV;
varying vec3 vNormal;
varying float vHeight;
void main() {
  if (uPass > .5) {
    vec2 xy = vUV*uSize;
    float along = xy.x*uCurl.x+(xy.y-uSize.y*.5)*uCurl.y;
    float lightSlope = .32*uCurl.x+.42*uCurl.y;
    float edge = uCurl.z+uRadius*(lightSlope+sqrt(1.+lightSlope*lightSlope));
    float distance = max(0.,along-edge);
    float softness = 2.+uRadius*.16;
    float shadow = exp(-distance*distance/(softness*softness));
    float contact = exp(-abs(along-uCurl.z)/(uRadius*.36));
    gl_FragColor = vec4(uContact.rgb,uShadowAlpha*shadow*(.78+.22*contact)*uCurl.w); return;
  }
  vec3 n = normalize(gl_FrontFacing ? vNormal : -vNormal);
  vec4 paper = gl_FrontFacing ? texture2D(uFrontTex,vUV) : texture2D(uPaperTex,vUV);
  float curve = 1.-abs(vNormal.z);
  vec3 key = normalize(vec3(-.45,.55,1.));
  float lighting = dot(n,key)-key.z;
  vec3 shade = mix(paper.rgb,uContact.rgb,clamp(-lighting*.26,0.,.23));
  shade = mix(shade,uLight.rgb,max(0.,lighting)*uLight.a*.24);
  shade = mix(shade,uInk,curve*.018*exp(-vHeight/40.));
  float ridge = pow(max(0.,dot(n,normalize(vec3(-.35,.45,1.)))),22.)*curve;
  shade = mix(shade,uLight.rgb,ridge*uLight.a*.13);
  vec2 edge = min(vUV,1.-vUV)*uSize;
  float rim = (1.-smoothstep(0.,1.2,min(edge.x,edge.y)))*smoothstep(0.,8.,vHeight);
  shade = mix(shade,uLight.rgb,rim*uLight.a*.35);
  gl_FragColor = vec4(shade,1.);
}`;
export interface PageTurnRenderer {
  render(progress: number): boolean;
  dispose(): void;
}
export interface RendererOptions {
  frame: HTMLElement;
  front: HTMLCanvasElement;
  paper: HTMLCanvasElement;
  underneath?: HTMLCanvasElement;
  direction: TurnDirection;
  /** Reuse one detached context between turns; its owner releases it on destroy. */
  retainContext?: boolean;
}
/** All GPU allocations belong to this overlay and are released on every exit. */
export function createPageTurnRenderer(
  canvas: HTMLCanvasElement,
  options: RendererOptions,
): PageTurnRenderer | null {
  let gl: WebGLRenderingContext | WebGL2RenderingContext | null = null;
  const buffers: WebGLBuffer[] = [],
    textures: WebGLTexture[] = [],
    programs: WebGLProgram[] = [],
    shaders: WebGLShader[] = [];
  let disposed = false;
  const dispose = (forceContextRelease = false) => {
    if (disposed) return;
    disposed = true;
    if (!gl) return;
    buffers.forEach((x) => gl?.deleteBuffer(x));
    textures.forEach((x) => gl?.deleteTexture(x));
    programs.forEach((x) => gl?.deleteProgram(x));
    shaders.forEach((x) => gl?.deleteShader(x));
    if (!options.retainContext || forceContextRelease)
      gl.getExtension("WEBGL_lose_context")?.loseContext();
  };
  try {
    const attrs: WebGLContextAttributes = {
      alpha: true,
      antialias: true,
      depth: true,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: "low-power",
    };
    gl = canvas.getContext("webgl2", attrs) as WebGL2RenderingContext | null;
    const version2 = !!gl;
    gl ??= canvas.getContext("webgl", attrs) as WebGLRenderingContext | null;
    if (!gl) return null;
    const context = gl;
    const compile = (type: number, source: string) => {
      const shader = context.createShader(type);
      if (!shader) throw new Error("Page shader allocation failed");
      shaders.push(shader);
      if (version2)
        source =
          "#version 300 es\n" +
          source
            .replace(/attribute /g, "in ")
            .replace(
              /varying /g,
              type === context.VERTEX_SHADER ? "out " : "in ",
            )
            .replace(/texture2D\(/g, "texture(")
            .replace(
              "precision highp float;",
              type === context.FRAGMENT_SHADER
                ? "precision highp float;\nout vec4 fragColor;"
                : "precision highp float;",
            )
            .replace(/gl_FragColor/g, "fragColor");
      context.shaderSource(shader, source);
      context.compileShader(shader);
      if (!context.getShaderParameter(shader, context.COMPILE_STATUS))
        throw new Error("Page shader compilation failed");
      return shader;
    };
    const program = context.createProgram();
    if (!program) throw new Error("Page program allocation failed");
    programs.push(program);
    context.attachShader(program, compile(context.VERTEX_SHADER, VERTEX));
    context.attachShader(program, compile(context.FRAGMENT_SHADER, FRAGMENT));
    context.linkProgram(program);
    if (!context.getProgramParameter(program, context.LINK_STATUS))
      throw new Error("Page program link failed");
    context.useProgram(program);
    const grid = createPageGrid();
    for (const [target, data] of [
      [context.ARRAY_BUFFER, grid.uv],
      [context.ELEMENT_ARRAY_BUFFER, grid.indices],
    ] as const) {
      const buffer = context.createBuffer();
      if (!buffer) throw new Error("Page buffer allocation failed");
      buffers.push(buffer);
      context.bindBuffer(target, buffer);
      context.bufferData(target, data, context.STATIC_DRAW);
    }
    const attr = context.getAttribLocation(program, "aUV");
    context.enableVertexAttribArray(attr);
    context.vertexAttribPointer(attr, 2, context.FLOAT, false, 0, 0);
    const names = [
      "uSize",
      "uCurl",
      "uRadius",
      "uPass",
      "uContact",
      "uLight",
      "uInk",
      "uShadowAlpha",
      "uFrontTex",
      "uPaperTex",
    ] as const;
    const uniforms = Object.fromEntries(
      names.map((name) => [name, context.getUniformLocation(program, name)]),
    ) as Record<(typeof names)[number], WebGLUniformLocation | null>;
    const upload = (source: HTMLCanvasElement) => {
      const texture = context.createTexture();
      if (!texture) throw new Error("Page texture allocation failed");
      textures.push(texture);
      context.bindTexture(context.TEXTURE_2D, texture);
      context.texParameteri(
        context.TEXTURE_2D,
        context.TEXTURE_MIN_FILTER,
        context.LINEAR,
      );
      context.texParameteri(
        context.TEXTURE_2D,
        context.TEXTURE_MAG_FILTER,
        context.LINEAR,
      );
      context.texParameteri(
        context.TEXTURE_2D,
        context.TEXTURE_WRAP_S,
        context.CLAMP_TO_EDGE,
      );
      context.texParameteri(
        context.TEXTURE_2D,
        context.TEXTURE_WRAP_T,
        context.CLAMP_TO_EDGE,
      );
      const max = context.getParameter(context.MAX_TEXTURE_SIZE) as number;
      let image = source;
      if (source.width > max || source.height > max) {
        const scale = max / Math.max(source.width, source.height);
        image = canvasFor(
          source.ownerDocument,
          source.width * scale,
          source.height * scale,
        );
        image
          .getContext("2d")
          ?.drawImage(source, 0, 0, image.width, image.height);
      }
      context.pixelStorei(context.UNPACK_FLIP_Y_WEBGL, false);
      context.texImage2D(
        context.TEXTURE_2D,
        0,
        context.RGBA,
        context.RGBA,
        context.UNSIGNED_BYTE,
        image,
      );
      return texture;
    };
    const front = upload(options.front),
      paper = upload(options.paper),
      underneath = options.underneath ? upload(options.underneath) : null;
    const palette = readPaperPalette(options.frame),
      rect = options.frame.getBoundingClientRect(),
      width = rect.width,
      height = rect.height;
    canvas.width = options.front.width;
    canvas.height = options.front.height;
    context.viewport(0, 0, canvas.width, canvas.height);
    context.uniform2f(uniforms.uSize, width, height);
    context.uniform4fv(uniforms.uContact, palette.contact);
    context.uniform4fv(uniforms.uLight, palette.light);
    context.uniform3f(
      uniforms.uInk,
      palette.ink[0],
      palette.ink[1],
      palette.ink[2],
    );
    context.uniform1i(uniforms.uFrontTex, 0);
    context.uniform1i(uniforms.uPaperTex, 1);
    context.activeTexture(context.TEXTURE1);
    context.bindTexture(context.TEXTURE_2D, paper);
    context.activeTexture(context.TEXTURE0);
    context.disable(context.CULL_FACE);
    context.clearColor(0, 0, 0, 0);
    context.blendFuncSeparate(
      context.SRC_ALPHA,
      context.ONE_MINUS_SRC_ALPHA,
      context.ONE,
      context.ONE_MINUS_SRC_ALPHA,
    );
    if (context.getError() !== context.NO_ERROR)
      throw new Error("Page GPU setup failed");
    const deform = (progress: number, direction: TurnDirection) => {
      const p = curlSettings({ width, height, progress, direction });
      context.uniform4f(
        uniforms.uCurl,
        p.cos,
        p.sin,
        p.crease,
        p.amount === 0 ? 0 : 1,
      );
      context.uniform1f(uniforms.uRadius, p.radius);
    };
    const draw = () =>
      context.drawElements(
        context.TRIANGLES,
        grid.indices.length,
        context.UNSIGNED_SHORT,
        0,
      );
    return {
      render(progress) {
        if (disposed || context.isContextLost()) return false;
        context.clear(context.COLOR_BUFFER_BIT | context.DEPTH_BUFFER_BIT);
        context.disable(context.DEPTH_TEST);
        context.disable(context.BLEND);
        context.uniform1f(uniforms.uPass, 0);
        if (underneath) {
          context.bindTexture(context.TEXTURE_2D, underneath);
          deform(1, "forward");
          draw();
        }
        deform(progress, options.direction);
        context.enable(context.BLEND);
        context.uniform1f(uniforms.uPass, 1);
        context.uniform1f(uniforms.uShadowAlpha, palette.contact[3] * 0.62);
        draw();
        context.uniform1f(uniforms.uPass, 0);
        context.disable(context.BLEND);
        context.bindTexture(context.TEXTURE_2D, front);
        context.enable(context.DEPTH_TEST);
        context.depthFunc(context.LEQUAL);
        draw();
        return true;
      },
      dispose,
    };
  } catch {
    dispose(true);
    return null;
  }
}
