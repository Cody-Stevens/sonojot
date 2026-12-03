// Structural layout checks that run inside the page (serialised by
// page.evaluate, so no module scope). Returns findings instead of throwing so
// the picture record can show every problem at once.
//
// - overlaps: two visible controls whose boxes intersect (neither contains
//   the other), so one covers part of the other.
// - clipped: a control or text box cut off by an overflow:hidden/clip
//   ancestor or by the window edge. Content inside a scrolling container is
//   allowed to be scrolled out of view.
// - truncated: text cut without an ellipsis (hard clipping). Intentional
//   ellipsis and line-clamp are reported separately as `ellipsis`.
// - pageScroll: content runs past the window (scrolling or hidden overflow).
// - white: design bible "No flat white" (same rule as src/tests/no-white.spec.js).
export function probeLayout({ scope = "body", minOverlap = 6, ignore = [] } = {}) {
  const root = document.querySelector(scope) ?? document.body;
  const skip = (el) => ignore.some((selector) => el.closest(selector));
  const label = (el) => {
    const name =
      el.getAttribute("aria-label") ||
      (el.labels && el.labels[0]?.textContent) ||
      el.getAttribute("placeholder") ||
      el.textContent ||
      "";
    const cls = String(el.className?.baseVal ?? el.className ?? "").split(/\s+/).filter(Boolean)[0];
    return `${el.tagName.toLowerCase()}${cls ? "." + cls : ""} "${name.replace(/\s+/g, " ").trim().slice(0, 48)}"`;
  };
  const shown = (el) => {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
    for (let node = el.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      if (node.getAttribute("aria-hidden") === "true" || node.inert) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width >= 4 && r.height >= 4;
  };
  const isScroller = (style) => /(auto|scroll)/.test(style.overflowX + style.overflowY);
  const isClipper = (style) => /(hidden|clip)/.test(style.overflowX + style.overflowY);

  /** The box actually visible after clipping ancestors, or null when scrolled away. */
  const visibleBox = (el) => {
    const r = el.getBoundingClientRect();
    let box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    let scrolled = false;
    for (let node = el.parentElement; node && node !== document.documentElement; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (!isScroller(style) && !isClipper(style)) continue;
      const c = node.getBoundingClientRect();
      if (isScroller(style) && (node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1)) {
        if (r.top < c.top - 1 || r.bottom > c.bottom + 1 || r.left < c.left - 1 || r.right > c.right + 1) scrolled = true;
      }
      box = {
        left: Math.max(box.left, c.left), top: Math.max(box.top, c.top),
        right: Math.min(box.right, c.right), bottom: Math.min(box.bottom, c.bottom),
      };
    }
    box = {
      left: Math.max(box.left, 0), top: Math.max(box.top, 0),
      right: Math.min(box.right, window.innerWidth), bottom: Math.min(box.bottom, window.innerHeight),
    };
    return { rect: r, box, scrolled };
  };
  const area = (b) => Math.max(0, b.right - b.left) * Math.max(0, b.bottom - b.top);

  const controlSelector =
    "button, a[href], input:not([type=hidden]), select, textarea, summary, [role=switch], [role=tab], [role=meter], [role=slider]";
  const controls = [...root.querySelectorAll(controlSelector)].filter((el) => !skip(el) && shown(el));
  const findings = { overlaps: [], clipped: [], truncated: [], ellipsis: [], pageScroll: [], white: [] };

  const boxes = controls.map((el) => ({ el, ...visibleBox(el) }));
  for (let i = 0; i < boxes.length; i++) {
    const a = boxes[i];
    if (a.scrolled || area(a.box) === 0) continue;
    for (let j = i + 1; j < boxes.length; j++) {
      const b = boxes[j];
      if (b.scrolled || area(b.box) === 0) continue;
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      // A label wrapping its input is one control.
      if (a.el.closest("label") && a.el.closest("label") === b.el.closest("label")) continue;
      const w = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
      const h = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
      if (w > 1 && h > 1 && w * h >= minOverlap) {
        // Only a real overlap if one is painted over the other at that spot.
        const x = Math.max(a.box.left, b.box.left) + w / 2;
        const y = Math.max(a.box.top, b.box.top) + h / 2;
        const top = document.elementFromPoint(x, y);
        if (top && (a.el.contains(top) || b.el.contains(top)))
          findings.overlaps.push(`${label(a.el)} overlaps ${label(b.el)} by ${Math.round(w)}×${Math.round(h)}px`);
      }
    }
    const full = (a.rect.right - a.rect.left) * (a.rect.bottom - a.rect.top);
    const seen = area(a.box);
    if (full > 0 && seen / full < 0.97) {
      findings.clipped.push(`${label(a.el)} shows ${Math.round((seen / full) * 100)}% of its box`);
    }
  }

  // Text boxes cut off by their own overflow.
  const texts = [...root.querySelectorAll("*")].filter(
    (el) => !skip(el) && el.children.length <= 3 && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()),
  );
  for (const el of texts) {
    if (!shown(el)) continue;
    const style = getComputedStyle(el);
    if (el.matches("textarea, input")) continue;
    const vb = visibleBox(el);
    if (vb.scrolled) continue;
    const hClip = /(hidden|clip)/.test(style.overflowX) && el.scrollWidth > el.clientWidth + 1;
    const vClip = /(hidden|clip)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 2;
    const clamp = style.webkitLineClamp && style.webkitLineClamp !== "none";
    if ((hClip && style.textOverflow === "ellipsis") || (vClip && clamp)) findings.ellipsis.push(label(el));
    else if (hClip || vClip) findings.truncated.push(`${label(el)} ${hClip ? "horizontally" : ""}${hClip && vClip ? " and " : ""}${vClip ? "vertically" : ""}`);
    else {
      const r = el.getBoundingClientRect();
      if (r.right > window.innerWidth + 1 || r.left < -1) findings.clipped.push(`${label(el)} runs past the window edge`);
    }
  }

  // The app hides overflow on html and body, so content wider or taller than
  // the window is cut off rather than scrolled. Either way it is a problem.
  const extentX = Math.max(document.scrollingElement.scrollWidth, document.body.scrollWidth);
  const extentY = Math.max(document.scrollingElement.scrollHeight, document.body.scrollHeight);
  if (extentX > window.innerWidth + 1) findings.pageScroll.push(`content runs past the window horizontally (${extentX}px > ${window.innerWidth}px)`);
  if (extentY > window.innerHeight + 1) findings.pageScroll.push(`content runs past the window vertically (${extentY}px > ${window.innerHeight}px)`);

  // No flat white (only inside the app shell; overlays have no .studio).
  const rgba = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return { r, g, b, a };
  };
  for (const el of document.querySelectorAll(".studio *")) {
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none") continue;
    const c = rgba(cs.backgroundColor);
    if (!c || c.a === 0) continue;
    const textured = cs.backgroundImage.includes("paper");
    if (!textured && c.a >= 0.5 && Math.min(c.r, c.g, c.b) >= 240) findings.white.push(`${label(el)}: flat ${cs.backgroundColor}`);
    if (textured && c.a < 0.5 && Math.max(c.r, c.g, c.b) < 80) findings.white.push(`${label(el)}: stock shows through ${cs.backgroundColor}`);
  }
  return { findings, controls: controls.length, viewport: { width: window.innerWidth, height: window.innerHeight } };
}
