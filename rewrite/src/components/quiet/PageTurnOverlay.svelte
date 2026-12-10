<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import {
    capturePageTexture,
    chooseTurnMode,
    createPageTurnRenderer,
    FALLBACK_DURATION_MS,
    pageTurnEase,
    preparePageTurn,
    TURN_DURATION_MS,
    type PageTurnRenderer,
    type TurnDirection,
  } from "../../lib/page-turn-gl";
  let active = $state(false);
  let host = $state<HTMLDivElement>();
  let outgoing: HTMLCanvasElement | undefined;
  let renderer: PageTurnRenderer | null = null;
  let surface: HTMLCanvasElement | undefined;
  let animation = 0,
    generation = 0;
  let media: MediaQueryList | undefined;
  let observer: ResizeObserver | undefined;
  const reduced = () =>
    media?.matches ??
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  /** Also useful when a guarded navigation is declined. */
  export function cancelTurn(): void {
    generation += 1;
    cancelAnimationFrame(animation);
    animation = 0;
    observer?.disconnect();
    observer = undefined;
    renderer?.dispose();
    renderer = null;
    host?.replaceChildren();
    if (surface) {
      surface.width = 1;
      surface.height = 1;
    }
    outgoing = undefined;
    active = false;
  }
  /** Run before router.go, while outgoing DOM and scroll are intact. */
  export function captureBeforeNavigate(frameEl: HTMLElement): void {
    cancelTurn();
    if (chooseTurnMode(reduced(), false) === "skip") return;
    void preparePageTurn(frameEl);
    try {
      outgoing = capturePageTexture(frameEl);
    } catch {
      outgoing = undefined;
    }
  }
  /** Call after tick and after restoring the incoming scroll position. */
  export async function playTurn(
    frameEl: HTMLElement,
    direction: TurnDirection,
  ): Promise<void> {
    const previous = outgoing;
    cancelTurn();
    if (reduced() || !frameEl.isConnected || !previous) return;
    const bounds = frameEl.getBoundingClientRect();
    if (bounds.width < 1 || bounds.height < 1) return;
    const token = generation;
    let incoming: HTMLCanvasElement, paper: HTMLCanvasElement;
    try {
      incoming = capturePageTexture(frameEl);
      paper = capturePageTexture(frameEl, { paperOnly: true });
    } catch {
      return;
    }
    active = true;
    await tick();
    if (token !== generation || !host || reduced()) {
      if (token === generation) cancelTurn();
      return;
    }
    const canvas = (surface ??= frameEl.ownerDocument.createElement("canvas"));
    const frameStyle = getComputedStyle(frameEl);
    const styleCanvas = (el: HTMLCanvasElement) => {
      el.style.cssText = "position:absolute;display:block;pointer-events:none";
      el.style.left = `${-(parseFloat(frameStyle.borderLeftWidth) || 0)}px`;
      el.style.top = `${-(parseFloat(frameStyle.borderTopWidth) || 0)}px`;
      el.style.width = `${bounds.width}px`;
      el.style.height = `${bounds.height}px`;
    };
    styleCanvas(canvas);
    renderer = createPageTurnRenderer(canvas, {
      frame: frameEl,
      front: direction === "back" ? previous : incoming,
      paper,
      underneath: direction === "back" ? undefined : previous,
      direction,
      retainContext: true,
    });
    if (!renderer) surface = undefined;
    const mode = chooseTurnMode(false, !!renderer);
    // A failed GL canvas cannot become a 2D canvas. Fade the saved sheet to
    // reveal the live incoming DOM in either direction.
    const display = mode === "webgl" ? canvas : previous;
    styleCanvas(display);
    host.replaceChildren(display);
    const duration = mode === "webgl" ? TURN_DURATION_MS : FALLBACK_DURATION_MS,
      start = performance.now(),
      initial = frameEl.getBoundingClientRect();
    observer = new ResizeObserver(() => {
      if (token !== generation) return;
      const current = frameEl.getBoundingClientRect();
      if (
        Math.abs(initial.width - current.width) > 0.5 ||
        Math.abs(initial.height - current.height) > 0.5
      )
        cancelTurn();
    });
    observer.observe(frameEl);
    const render = (now: number) => {
      if (token !== generation) return;
      if (reduced() || !frameEl.isConnected) {
        cancelTurn();
        return;
      }
      const progress = Math.min(1, (now - start) / duration);
      if (renderer) {
        if (!renderer.render(pageTurnEase(progress))) {
          cancelTurn();
          return;
        }
      } else display.style.opacity = String(1 - progress);
      if (progress < 1) animation = requestAnimationFrame(render);
      else cancelTurn();
    };
    render(start);
  }
  onMount(() => {
    media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const changed = () => {
      if (media?.matches) cancelTurn();
    };
    media.addEventListener("change", changed);
    const frame = document.querySelector<HTMLElement>(".studio .page-frame");
    if (frame) void preparePageTurn(frame);
    return () => media?.removeEventListener("change", changed);
  });
  onDestroy(() => {
    cancelTurn();
    if (surface) {
      const gl = surface.getContext("webgl2") ?? surface.getContext("webgl");
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
      surface = undefined;
    }
  });
</script>

{#if active}
  <div
    bind:this={host}
    class="page-turn-overlay"
    data-page-turn-overlay
    aria-hidden="true"
  ></div>
{/if}

<style>
  .page-turn-overlay {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    overflow: hidden;
    pointer-events: none;
    z-index: 30;
    background: transparent;
  }
</style>
