// Shared seeds and small flows for the Layer 1 specs. Made-up content only.
import { expect } from "@playwright/test";

export const WORDS = {
  grok: { id: "w-grok", kind: "replace", heard: "grock", written: "Grok", enabled: true, scope: null, aliases: ["grock"], context: [] },
  kestrel: { id: "w-kestrel", kind: "hint", heard: "Kestrel", written: "Kestrel", enabled: true, scope: null, aliases: [], context: [] },
};

/** The dictation fixture says "please ask grock about the castrel launch". */
export const RAW = "please ask grock about the castrel launch";
export const CLEAN_WITH_GROK = "Please ask Grok about the castrel launch.";

export const mainHeading = (page) => page.getByRole("main").getByRole("heading", { level: 1 }).first();

/** Run one full dictation with the given trigger functions. */
export async function dictate(sonojot, { start, stop, waitFor = "launch" }) {
  await start();
  await sonojot.waitForState("listening");
  await sonojot.waitForWords(waitFor);
  await stop();
  await sonojot.waitForState("idle");
  return sonojot.backend.lastDelivery;
}

export async function openSettingsStage(page, name) {
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("main").getByRole("button", { name: new RegExp(`^${name}`) }).click();
}

export async function expectCurrentTab(page, name) {
  await expect(
    page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name, exact: true }),
  ).toHaveAttribute("aria-current", "page");
}

/** Sample a value over time while `until` is false (or for `ms`). */
export async function sample(fn, { every = 60, ms = 3000 } = {}) {
  const values = [];
  const end = Date.now() + ms;
  while (Date.now() < end) {
    values.push(await fn());
    await new Promise((r) => setTimeout(r, every));
  }
  return values;
}

/**
 * Record every text a status element shows (MutationObserver in the page),
 * so short phases are not missed by polling.
 */
export async function recordText(locator, { key = "status", child = null } = {}) {
  await locator.evaluate(
    (el, [key, child]) => {
      window.__textLog ??= {};
      const read = () => ((child ? el.querySelector(child) : el)?.textContent ?? "").trim();
      const log = (window.__textLog[key] = [read()]);
      new MutationObserver(() => {
        const text = read();
        if (text !== log.at(-1)) log.push(text);
      }).observe(el, { subtree: true, childList: true, characterData: true });
    },
    [key, child],
  );
  return () => locator.page().evaluate((key) => window.__textLog[key], key);
}
