import { mount, tick } from "svelte";
import { app } from "./lib/app.svelte";
import App from "./App.svelte";
import TrustOverlay from "./views/TrustOverlay.svelte";
import "./brand/brand.css";
import "./styles.css";
import "./layout.css";
import "./quiet.css";
import "../../shared/typography-material.css";
import { mountTypographyMaterial } from "../../shared/typography-material";

const target = document.getElementById("app");
if (!target) throw new Error("The application root is missing.");
const view = new URLSearchParams(window.location.search).get("view");
const floating = ["overlay", "cursor", "trust", "permission"].includes(
  view ?? "",
);
if (!floating) {
  // Seed the shell before Svelte paints. The native snapshot remains the
  // authority and replaces this cached appearance when it arrives.
  const theme = document.documentElement.dataset.theme;
  if (theme === "fog" || theme === "slate") app.snapshot.settings.theme = theme;
  // The preload and CSS share the same variable font. Mounting after it loads
  // avoids a Georgia-to-Stationery layout jump without delaying floating UI.
  try {
    await document.fonts.load("400 18px Stationery");
  } catch {
    // A font failure still leaves a readable native serif fallback.
  }
}
if (view === "trust") {
  // Doubtful-word marks over another app: its own small view, no app shell.
  mount(TrustOverlay, { target });
} else {
  mount(App, { target });
}
if (!floating) {
  await tick();
  document.documentElement.dataset.hydrated = "true";
  const studio = target.querySelector<HTMLElement>(".studio");
  const rememberTheme = () => {
    const theme = studio?.dataset.theme;
    if (theme !== "fog" && theme !== "slate") return;
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("sonojot.theme", theme);
    } catch {
      // Theme changes still work when persistence is unavailable.
    }
  };
  rememberTheme();
  const themes = new MutationObserver(rememberTheme);
  if (studio)
    themes.observe(studio, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  const disposeMaterial = mountTypographyMaterial(target);
  import.meta.hot?.dispose(() => {
    themes.disconnect();
    disposeMaterial();
  });
}
