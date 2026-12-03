// Self-contained HTML report shared by Layer 1 (Playwright reporter) and
// Layer 2 (live runner). Screenshots are embedded as downscaled JPEG data
// URLs (converted in headless Chromium) so the file opens anywhere; links to
// the full-size PNGs are kept as relative paths beside it.
import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Map each PNG path to a small JPEG data URL. Falls back to the PNG itself. */
export async function thumbnails(paths, { maxWidth = 560, quality = 0.74 } = {}) {
  const unique = [...new Set(paths.filter((p) => p && existsSync(p)))];
  const out = new Map();
  if (!unique.length) return out;
  let browser;
  try {
    const { chromium } = await import("@playwright/test");
    browser = await chromium.launch();
    const page = await browser.newPage();
    for (const path of unique) {
      const b64 = readFileSync(path).toString("base64");
      const url = await page.evaluate(
        async ({ b64, maxWidth, quality }) => {
          const img = new Image();
          img.src = `data:image/png;base64,${b64}`;
          await img.decode();
          const scale = Math.min(1, maxWidth / img.width);
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
          return canvas.toDataURL("image/jpeg", quality);
        },
        { b64, maxWidth, quality },
      );
      out.set(path, url);
    }
  } catch {
    for (const path of unique) if (!out.has(path)) out.set(path, `data:image/png;base64,${readFileSync(path).toString("base64")}`);
  } finally {
    await browser?.close();
  }
  return out;
}

const STYLE = `
:root{--bg:#f4f1ea;--card:#fffdf8;--ink:#23262b;--soft:#6a6f78;--line:#ddd6c8;--ok:#2f6b3f;--bad:#a3262f;--warn:#9a6a00}
@media (prefers-color-scheme:dark){:root{--bg:#1d1f22;--card:#26292d;--ink:#ebe6dc;--soft:#a5a9b0;--line:#3a3e44;--ok:#7cc48e;--bad:#ff8f95;--warn:#e5bc5c}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1180px;margin:0 auto;padding:28px 16px 60px}h1{font-size:26px;margin:0 0 4px}h2{font-size:18px;margin:0}
.meta{color:var(--soft);font-size:13px}.summary{display:flex;gap:12px;flex-wrap:wrap;margin:18px 0 26px}
.pill{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 14px;min-width:120px}
.pill b{display:block;font-size:22px}.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}
details.test{background:var(--card);border:1px solid var(--line);border-radius:10px;margin:10px 0;padding:0 16px}
details.test>summary{cursor:pointer;padding:12px 0;display:flex;gap:10px;align-items:baseline;list-style:none}
details.test>summary::-webkit-details-marker{display:none}.status{font-weight:700;min-width:54px}
.area{color:var(--soft);font-size:13px}.picture{border-top:1px solid var(--line);padding:14px 0}
.checks{margin:6px 0 10px;padding:0;list-style:none;font-size:13.5px}.checks li{padding:1px 0}
.imgs{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px}
figure{margin:0}figure img{width:100%;border:1px solid var(--line);border-radius:6px;background:#fff}
figcaption{font-size:12px;color:var(--soft)}pre{white-space:pre-wrap;font-size:12.5px;background:var(--bg);padding:10px;border-radius:6px;overflow:auto}
table{border-collapse:collapse;font-size:13px}td,th{border-bottom:1px solid var(--line);padding:4px 10px 4px 0;text-align:left;vertical-align:top}
`;

/**
 * @param {{title:string, subtitle?:string, environment?:Record<string,string>, entries:Array<object>, outputDir:string}} data
 * entries: { title, area?, status:'passed'|'failed'|'skipped', duration?, error?, notes?:string[], data?:object,
 *            pictures?: Array<{name, ok, checks, baseline, images:{actual?,baseline?,diff?,candidate?}}> }
 */
export async function renderReport({ title, subtitle = "", environment = {}, entries, outputDir }) {
  const allImages = entries.flatMap((e) => (e.pictures ?? []).flatMap((p) => Object.values(p.images ?? {})));
  const thumbs = await thumbnails(allImages);
  const counts = { passed: 0, failed: 0, skipped: 0, "known defect": 0 };
  for (const entry of entries) counts[entry.status] = (counts[entry.status] ?? 0) + 1;
  const pictures = entries.flatMap((e) => e.pictures ?? []);
  const pictureFailures = pictures.filter((p) => !p.ok && !p.expectedFailure).length;
  const baselineMatches = pictures.filter((p) => p.baseline?.status === "match").length;
  const href = (path) => escapeHtml(relative(outputDir, path).split("\\").join("/"));
  const figure = (label, path) =>
    path && thumbs.has(path)
      ? `<figure><a href="${href(path)}"><img loading="lazy" alt="${escapeHtml(label)}" src="${thumbs.get(path)}"></a><figcaption>${escapeHtml(label)}</figcaption></figure>`
      : "";
  const renderPicture = (picture) => {
    const checks = (picture.checks ?? [])
      .map((c) => `<li class="${c.ok ? "ok" : "bad"}">${c.ok ? "✓" : "✗"} ${escapeHtml(c.label)}${c.detail ? ` <span class="meta">— ${escapeHtml(c.detail)}</span>` : ""}</li>`)
      .join("");
    const base = picture.baseline
      ? `<p class="meta">Baseline <code>${escapeHtml(picture.baseline.path)}</code>: ${escapeHtml(picture.baseline.status)}${picture.baseline.ratio !== undefined ? ` · ${(picture.baseline.ratio * 100).toFixed(3)}% differ (limit ${(picture.baseline.maxDiffRatio * 100).toFixed(2)}%, threshold ${picture.baseline.threshold})` : ""}</p>`
      : "";
    const layout = picture.layout?.findings?.ellipsis?.length
      ? `<p class="meta">Intentional ellipsis: ${escapeHtml(picture.layout.findings.ellipsis.join("; "))}</p>`
      : "";
    const mark = picture.ok ? "✓" : picture.expectedFailure ? "✗ (expected: engine self-test)" : "✗";
    return `<div class="picture"><h3 class="${picture.ok ? "ok" : picture.expectedFailure ? "warn" : "bad"}">${mark} ${escapeHtml(picture.name)}${picture.theme ? ` <span class="meta">(${escapeHtml(picture.theme === "slate" ? "Basalt" : "Fog")})</span>` : ""}</h3>
<ul class="checks">${checks}</ul>${base}${layout}<div class="imgs">${figure("Actual", picture.images?.actual)}${figure("Baseline", picture.images?.baseline)}${figure("Diff (red = changed, yellow = edge shift)", picture.images?.diff)}${figure("New baseline candidate", picture.images?.candidate)}</div></div>`;
  };
  const renderEntry = (entry) => {
    const cls = entry.status === "passed" ? "ok" : entry.status === "failed" ? "bad" : "warn";
    if (entry.status === "known defect") entry.error = entry.error ? `Expected failure (documented defect):\n${entry.error}` : entry.error;
    const notes = (entry.notes ?? []).map((n) => `<li>${escapeHtml(n)}</li>`).join("");
    const data = entry.data ? `<pre>${escapeHtml(JSON.stringify(entry.data, null, 2))}</pre>` : "";
    return `<details class="test" ${entry.status === "failed" ? "open" : ""}><summary><span class="status ${cls}">${escapeHtml(entry.status)}</span><span><h2>${escapeHtml(entry.title)}</h2><span class="area">${escapeHtml(entry.area ?? "")}${entry.duration !== undefined ? ` · ${(entry.duration / 1000).toFixed(1)} s` : ""}${entry.pictures?.length ? ` · ${entry.pictures.length} picture${entry.pictures.length > 1 ? "s" : ""}` : ""}</span></span></summary>
${entry.error ? `<pre class="bad">${escapeHtml(entry.error)}</pre>` : ""}${notes ? `<ul>${notes}</ul>` : ""}${data}${(entry.pictures ?? []).map(renderPicture).join("")}</details>`;
  };
  const env = Object.entries(environment).map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p class="meta">${escapeHtml(subtitle)}</p>
<div class="summary"><div class="pill"><b class="ok">${counts.passed}</b>passed</div><div class="pill"><b class="${counts.failed ? "bad" : "ok"}">${counts.failed}</b>failed</div><div class="pill"><b class="warn">${counts["known defect"]}</b>known defects</div><div class="pill"><b class="warn">${counts.skipped}</b>skipped</div><div class="pill"><b>${pictures.length}</b>pictures (${pictureFailures} failed)</div><div class="pill"><b>${baselineMatches}</b>baseline matches</div></div>
${env ? `<table>${env}</table>` : ""}
${entries.map(renderEntry).join("\n")}
</main></body></html>`;
}
