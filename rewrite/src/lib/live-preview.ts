import type { ModelEntry } from "./model-library";

/** Retired Moonshine helper ID; kept only so existing installs stay removable on disk. */
export const LIVE_PREVIEW_MODEL = "moonshine-tiny-streaming";

/** Legacy export retained for tests; every speech model now drafts its own preview. */
export const PARAKEET_PREVIEW_MODEL = "parakeet-tdt-0.6b-v2-sonojot-ft2";

/** Every dictation speech model drafts live text itself, with no extra helper download. */
export function previewBuiltIn(speechModel: string): boolean {
  return speechModel.trim().length > 0;
}

/**
 * The separate Moonshine Tiny Streaming helper is retired; every speech model
 * handles live preview natively, matching `live_preview::wanted` in Rust.
 */
export function previewHelperWanted(_speechModel: string): boolean {
  return false;
}

export const LIVE_PREVIEW_SUMMARY =
  "A quick draft of your words while you speak. It can be wrong and never reaches your text.";

/** Help for the Live preview switch. */
export function livePreviewHelpText(
  _model: ModelEntry | undefined,
  _speechModel: string,
): string {
  return `${LIVE_PREVIEW_SUMMARY} Uses your speech model, with no extra download.`;
}
