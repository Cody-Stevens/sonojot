<script lang="ts">
  import type { Snippet } from "svelte";
  import Icon from "../Icon.svelte";
  import { playPaperSound } from "../../lib/paper-sounds";

  let {
    title,
    detail = "",
    open = $bindable(false),
    class: className = "",
    ontoggle,
    children,
  }: {
    title: string;
    detail?: string;
    open?: boolean;
    class?: string;
    ontoggle?: (open: boolean) => void;
    children: Snippet;
  } = $props();
  let initialized = false;
</script>

<details
  class={`ui-disclosure ${className}`}
  bind:open
  ontoggle={(event) => {
    const isOpen = event.currentTarget.open;
    if (initialized) {
      playPaperSound(isOpen ? "disclosure-open" : "disclosure-close");
    }
    initialized = true;
    ontoggle?.(isOpen);
  }}
>
  <summary class="disclosure-summary">
    <span class="disclosure-title" data-text-surface="emboss">{title}</span>
    {#if detail}
      <span class="disclosure-detail" data-text-surface="flat">{detail}</span>
    {/if}
    <span class="disclosure-chevron" aria-hidden="true">
      <Icon name="chevron-right" size={15} />
    </span>
  </summary>
  <div class="disclosure-body">
    {@render children()}
  </div>
</details>

<style>
  .ui-disclosure {
    margin: 0;
  }
  .disclosure-summary {
    display: flex;
    align-items: center;
    gap: 14px;
    width: 100%;
    padding: 15px 10px;
    cursor: pointer;
    list-style: none;
    user-select: none;
    border-radius: var(--r-inner);
    transition: background-color var(--motion-control) linear;
  }
  .disclosure-summary:hover {
    background-color: var(--well);
  }
  .disclosure-summary::-webkit-details-marker {
    display: none;
  }
  .disclosure-summary:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .disclosure-title {
    font-size: 16px;
    font-weight: 600;
    color: var(--ink);
  }
  .disclosure-detail {
    font-size: 14px;
    color: var(--soft-ink);
  }
  .disclosure-chevron {
    margin-left: auto;
    display: grid;
    place-items: center;
    color: var(--soft-ink);
    transition: transform var(--motion-control) var(--ease-settle);
  }
  .ui-disclosure[open] > .disclosure-summary .disclosure-chevron {
    transform: rotate(90deg);
  }
  .disclosure-body {
    border-top: 1px solid var(--line);
    padding: 14px 0 4px;
    animation: disclosure-unfold 200ms var(--ease-settle);
  }
  @keyframes disclosure-unfold {
    0% {
      opacity: 0;
      transform: translate3d(0, -4px, 0);
    }
    100% {
      opacity: 1;
      transform: translate3d(0, 0, 0);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .disclosure-chevron {
      transition: none;
    }
    .disclosure-body {
      animation: none;
    }
  }
</style>
