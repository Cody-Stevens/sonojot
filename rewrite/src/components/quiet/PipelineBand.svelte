<script lang="ts">
  import type { Snippet } from "svelte";

  let {
    label,
    status = "",
    live = false,
    listening = false,
    class: className = "",
    icon,
    statusMeta,
    actions,
    stages,
    children,
  }: {
    label: string;
    status?: string;
    live?: boolean;
    listening?: boolean;
    class?: string;
    icon?: Snippet;
    statusMeta?: Snippet;
    actions?: Snippet;
    stages?: Snippet;
    children?: Snippet;
  } = $props();
</script>

<section
  class={`stock paper-card ui-card pipeline-band ${className}`}
  class:live
  aria-label={label}
>
  {#if status || icon || actions}
    <div class="band-head">
      <div class="band-state">
        {#if icon}<span class="state-ring" class:listening aria-hidden="true"
            >{@render icon()}</span
          >{/if}
        {#if status}
          <span
            class="band-status"
            role="status"
            aria-live="polite"
            data-text-surface="flat">{status}</span
          >
        {/if}
        {@render statusMeta?.()}
      </div>
      {#if actions}
        <div class="band-actions">{@render actions()}</div>
      {/if}
    </div>
  {/if}
  {#if stages}
    <div class="band-stages">{@render stages()}</div>
  {/if}
  {@render children?.()}
</section>

<style>
  .pipeline-band {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 18px;
    margin: 0 0 18px;
    border-radius: var(--r-card-die);
    transition: box-shadow var(--motion-sheet) var(--ease-settle);
  }
  .pipeline-band.live {
    box-shadow: var(--press);
  }
  .band-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px 12px;
    min-height: 36px;
  }
  .band-status {
    font-size: 18px;
    line-height: 24px;
    font-weight: 600;
    color: var(--ink);
  }
  .band-state {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 36px;
  }
  .state-ring {
    box-sizing: border-box;
    width: 36px;
    height: 36px;
    flex: none;
    display: grid;
    place-items: center;
    border: 2px solid color-mix(in srgb, var(--dye) 32%, transparent);
    border-radius: 50%;
    color: var(--dye);
    background-color: var(--well);
    box-shadow: var(--press);
  }
  .state-ring.listening {
    color: var(--danger);
    border-color: var(--danger);
  }
  .band-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .band-actions :global(.button) {
    box-sizing: border-box;
    height: 36px;
    min-height: 36px;
    padding: 0 13px;
    border-radius: var(--r-control);
    font-size: 15px;
    line-height: 1;
  }
  .band-actions :global(.icon-button) {
    width: 36px;
    height: 36px;
    padding: 0;
    border-radius: var(--r-control);
  }
  .band-stages {
    min-width: 0;
  }
  .band-stages:empty {
    display: none;
  }
  .band-stages :global(.stage-row) {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }
  /* Pair each arrow with its following chip so an arrow never dangles at line end. */
  .band-stages :global(.stage-step) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    white-space: nowrap;
  }
  .band-stages :global(.stage-arrow),
  .band-stages :global(.stage-dot) {
    color: var(--soft-ink);
    flex: none;
  }
  .band-stages :global(.quiet-chip) {
    min-width: 0;
    min-height: 32px;
    padding: 5px 11px;
    border-radius: var(--r-inner);
    font-size: 14px;
    line-height: 1.2;
    gap: 6px;
  }
  .band-stages :global(.chip-name) {
    min-width: 0;
    max-width: 150px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .band-stages :global(.health-dot) {
    width: 7px;
    height: 7px;
    flex: 0 0 7px;
    background: var(--warning-ink);
    border-radius: 50%;
  }
  :global(.studio[data-material="off"]) .state-ring {
    box-shadow: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .pipeline-band {
      transition: none;
    }
  }
</style>
