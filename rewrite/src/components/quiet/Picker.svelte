<script lang="ts">
  import { tick } from "svelte";
  import Icon from "../Icon.svelte";
  import { scrollEdges } from "../../lib/scroll-edges";
  import { playPaperSound } from "../../lib/paper-sounds";

  let {
    label,
    value,
    options,
    disabled = false,
    align = "end",
    onchange,
  }: {
    label: string;
    value: string;
    options: readonly { value: string; label: string }[];
    disabled?: boolean;
    align?: "start" | "end";
    onchange: (value: string) => void;
  } = $props();
  const id = $props.id();
  let open = $state(false);
  let openUp = $state(false);
  let root: HTMLDivElement;
  let trigger: HTMLButtonElement;
  let menu: HTMLDivElement | undefined;

  function place(): void {
    if (!open || !menu) return;
    const rect = trigger.getBoundingClientRect();
    if (
      !trigger.isConnected ||
      rect.width === 0 ||
      rect.height === 0 ||
      rect.bottom <= 0 ||
      rect.top >= window.innerHeight ||
      rect.right <= 0 ||
      rect.left >= window.innerWidth
    ) {
      close();
      return;
    }
    const widthLimit = Math.max(0, window.innerWidth - 24);
    menu.style.minWidth = `${Math.min(Math.max(rect.width, 200), widthLimit)}px`;
    menu.style.maxWidth = `${widthLimit}px`;
    const spaceBelow = Math.max(0, window.innerHeight - 12 - rect.bottom - 7);
    const spaceAbove = Math.max(0, rect.top - 12 - 7);
    const fullHeight =
      menu.scrollHeight + menu.offsetHeight - menu.clientHeight;
    openUp = spaceBelow < Math.min(300, fullHeight) && spaceAbove > spaceBelow;
    const available = openUp ? spaceAbove : spaceBelow;
    menu.style.maxHeight = `${Math.min(300, available)}px`;
    const width = menu.offsetWidth;
    const end = rect.right - width;
    const start = rect.left;
    const preferStart =
      align === "start" ||
      (end < 12 && start + width <= window.innerWidth - 12);
    menu.style.left = `${Math.max(12, Math.min(preferStart ? start : end, window.innerWidth - width - 12))}px`;
    menu.style.top = `${Math.max(12, Math.min(openUp ? rect.top - menu.offsetHeight - 7 : rect.bottom + 7, window.innerHeight - menu.offsetHeight - 12))}px`;
  }

  function positionMenu(node: HTMLDivElement): { destroy(): void } {
    menu = node;
    // Stay in the theme's DOM tree while escaping every ancestor's clipping.
    if (typeof node.showPopover === "function") node.showPopover();
    else node.removeAttribute("popover");
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    // Ancestor scrollports can hide the trigger while it is still on screen.
    const visibility = new IntersectionObserver(([entry]) => {
      if (!trigger.isConnected || !entry?.isIntersecting) close();
    });
    visibility.observe(trigger);
    return {
      destroy() {
        visibility.disconnect();
        window.removeEventListener("scroll", place, true);
        window.removeEventListener("resize", place);
        if (
          typeof node.hidePopover === "function" &&
          node.matches(":popover-open")
        )
          node.hidePopover();
        menu = undefined;
      },
    };
  }

  function focusOption(button: HTMLButtonElement | undefined): void {
    if (!button || !menu) return;
    // Scroll only the menu, never the page or the clipped card behind it.
    const bounds = menu.getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    const top = bounds.top + menu.clientTop + 7;
    const bottom = bounds.top + menu.clientTop + menu.clientHeight - 7;
    if (rect.top < top) menu.scrollTop += rect.top - top;
    else if (rect.bottom > bottom) menu.scrollTop += rect.bottom - bottom;
    button.focus({ preventScroll: true });
  }

  async function show(edge?: "first" | "last"): Promise<void> {
    if (disabled || open) return;
    open = true;
    playPaperSound("sheet-open", { intensity: 0.8 });
    await tick();
    if (!open || !menu) return;
    const buttons = [
      ...root.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ];
    const target =
      edge === "first"
        ? buttons[0]
        : edge === "last"
          ? buttons.at(-1)
          : (buttons.find(
              (button) => button.getAttribute("aria-selected") === "true",
            ) ?? buttons[0]);
    focusOption(target);
  }
  function close(returnFocus = false, silent = false) {
    if (open && !silent) playPaperSound("sheet-close", { intensity: 0.72 });
    if (
      menu &&
      typeof menu.hidePopover === "function" &&
      menu.matches(":popover-open")
    )
      menu.hidePopover();
    open = false;
    if (returnFocus && trigger.isConnected)
      trigger.focus({ preventScroll: true });
  }
  function keyboard(event: KeyboardEvent) {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      if (open) close(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    if (!open) {
      void show(
        event.key === "Home"
          ? "first"
          : event.key === "End"
            ? "last"
            : undefined,
      );
      return;
    }
    const buttons = [
      ...root.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) %
            buttons.length;
    focusOption(buttons[next]);
  }
  $effect(() => {
    if (disabled) close();
  });
</script>

<svelte:window
  onpointerdown={(event) => {
    if (open && event.target instanceof Node && !root.contains(event.target))
      close();
  }}
/>
<div class="picker" bind:this={root} role="group" aria-label={label}>
  <button
    bind:this={trigger}
    onkeydown={keyboard}
    type="button"
    class="picker-well"
    aria-label={label}
    aria-haspopup="listbox"
    aria-expanded={open}
    aria-controls={id}
    {disabled}
    onclick={() => (open ? close() : void show())}
  >
    <span class="picker-label"
      >{options.find((option) => option.value === value)?.label ?? value}</span
    >
    <span class="picker-chevron" class:open aria-hidden="true">
      <Icon name="chevron-down" size={15} />
    </span>
  </button>
  {#if open}<div
      class="stock paper-popover picker-options picker-menu"
      class:open-up={openUp}
      popover="manual"
      {id}
      role="listbox"
      aria-label={label}
      use:positionMenu
      use:scrollEdges
    >
      {#each options as option, index (`${index}:${option.value}`)}<button
          type="button"
          onkeydown={keyboard}
          role="option"
          aria-selected={value === option.value}
          onclick={() => {
            playPaperSound("paper-tap");
            onchange(option.value);
            close(true, true);
          }}
          ><span>{option.label}</span>{#if value === option.value}<Icon
              name="check"
              size={16}
            />{/if}</button
        >{/each}
    </div>{/if}
</div>

<style>
  .picker {
    position: relative;
    max-width: 100%;
  }
  .picker-well {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    width: 100%;
    min-width: min(230px, 100%);
    min-height: 36px;
    padding: 6px 12px;
    color: var(--ink);
    background-color: var(--well);
    border: 1px solid var(--line);
    border-radius: var(--r-control);
    box-shadow: var(--press);
    text-align: left;
    font-size: 15px;
  }
  .picker-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .picker-chevron {
    display: grid;
    place-items: center;
    flex: none;
    color: var(--soft-ink);
    transition: transform var(--motion-control) var(--ease-settle);
  }
  .picker-chevron.open {
    transform: rotate(180deg);
  }
  .picker-options {
    position: fixed;
    inset: auto;
    margin: 0;
    box-sizing: border-box;
    z-index: 20;
    width: max-content;
    max-height: 300px;
    overflow: auto;
    padding: 7px;
    border-radius: var(--r-control);
    box-shadow: var(--raise);
    transform-origin: top center;
    animation: picker-unfold 175ms cubic-bezier(0.22, 1.04, 0.34, 1);
  }
  .picker-options.open-up {
    transform-origin: bottom center;
    animation: picker-unfold-up 175ms cubic-bezier(0.22, 1.04, 0.34, 1);
  }
  @keyframes picker-unfold {
    0% {
      opacity: 0;
      transform: translate3d(0, -5px, 0) scale(0.985);
    }
    100% {
      opacity: 1;
      transform: translate3d(0, 0, 0) scale(1);
    }
  }
  @keyframes picker-unfold-up {
    0% {
      opacity: 0;
      transform: translate3d(0, 5px, 0) scale(0.985);
    }
    100% {
      opacity: 1;
      transform: translate3d(0, 0, 0) scale(1);
    }
  }
  .picker-options button {
    display: flex;
    align-items: center;
    gap: 18px;
    justify-content: space-between;
    width: 100%;
    padding: 10px 12px;
    border: 0;
    border-radius: var(--r-thumb);
    text-align: left;
    background: transparent;
    color: var(--ink);
    font-size: 15px;
  }
  @media (prefers-reduced-motion: reduce) {
    .picker-chevron {
      transition: none;
    }
    .picker-options,
    .picker-options.open-up {
      animation: none;
    }
  }
  /* Hover and keyboard highlight: "Raised selected paper" in styles.css. */
</style>
