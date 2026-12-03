<script lang="ts">
  import { onMount } from "svelte";
  import { modelUpdates } from "../lib/model-updates.svelte";
  import {
    noticeUpdates,
    updateAllLabel,
    updateLabel,
    updatePercent,
    updateRunning,
    updateStatus,
  } from "../lib/model-updates";
  /** `page`: the On disk page, inline above the list without Later. */
  let { place = "window" }: { place?: "window" | "page" } = $props();
  onMount(() => modelUpdates.acquire());
  const shown = $derived(
    noticeUpdates(modelUpdates.list).filter(
      (update) =>
        place === "page" ||
        updateRunning(update) ||
        !modelUpdates.dismissed.includes(update.id),
    ),
  );
  const waiting = $derived(
    shown.filter((update) => update.state === "available"),
  );
  const single = $derived(shown.length === 1 ? shown[0] : null);
  const hasRunning = $derived(shown.some(updateRunning));
  const hasFailed = $derived(shown.some((update) => update.state === "failed"));
  const popupTitle = $derived(
    hasFailed && !hasRunning
      ? "Model update failed"
      : hasRunning
        ? shown.length > 1
          ? "Updating models"
          : "Updating model"
        : shown.length > 1
          ? "Model updates"
          : "Model update",
  );
  const statusText = $derived(
    single
      ? updateStatus(single)
      : waiting.length > 1
        ? `Updates for ${waiting.length} models: ${waiting.map((update) => update.name).join(", ")}.`
        : shown.map(updateStatus).join(" "),
  );
  const progressPercent = $derived.by(() => {
    if (single) {
      return single.state === "downloading" ? updatePercent(single) : null;
    }
    const active = shown.filter((update) => update.state === "downloading");
    if (!active.length) return null;
    const total = active.reduce((sum, update) => sum + update.downloadBytes, 0);
    if (!total) return null;
    const done = active.reduce(
      (sum, update) => sum + update.downloadedBytes,
      0,
    );
    return Math.min(99, Math.floor((done / total) * 100));
  });
</script>

{#snippet actionButtons()}
  {#if single}
    {#if single.state === "available"}<button
        type="button"
        class="button primary small"
        onclick={() => modelUpdates.start(single.id)}
        >{updateLabel(single)}</button
      >{:else if single.state === "failed"}<button
        type="button"
        class="button primary small"
        onclick={() => modelUpdates.start(single.id)}>Try again</button
      >{:else if single.state === "downloading" || single.state === "queued"}<button
        type="button"
        class="button quiet small"
        onclick={() => modelUpdates.cancel(single.id)}>Cancel</button
      >{/if}
    {#if place === "window" && !updateRunning(single)}<button
        type="button"
        class="button quiet small"
        onclick={() => modelUpdates.dismiss([single.id])}
        >{single.state === "failed" ? "Close" : "Later"}</button
      >{/if}
  {:else}
    {#if waiting.length > 1}<button
        type="button"
        class="button primary small"
        onclick={() => modelUpdates.start()}>{updateAllLabel(waiting)}</button
      >{:else if waiting.length === 1}<button
        type="button"
        class="button primary small"
        onclick={() => modelUpdates.start(waiting[0].id)}
        >{updateLabel(waiting[0])}</button
      >{/if}
    {#if place === "window" && !hasRunning}<button
        type="button"
        class="button quiet small"
        onclick={() => modelUpdates.dismiss(shown.map((update) => update.id))}
        >Later</button
      >{/if}
  {/if}
{/snippet}

{#if shown.length > 0}
  {#if place === "page"}
    <div class="notice model-update" role="status">
      <span>{statusText}</span>
      <div class="actions">
        {@render actionButtons()}
      </div>
    </div>
  {:else}
    <aside
      class="stock model-update model-update-popup"
      role="status"
      aria-label={popupTitle}
    >
      <div class="popup-head">
        <span
          class="popup-mark"
          class:failed={hasFailed && !hasRunning}
          aria-hidden="true">{hasFailed && !hasRunning ? "!" : "↓"}</span
        >
        <strong class="popup-title">{popupTitle}</strong>
      </div>
      <p class="popup-body" data-text-surface="flat">{statusText}</p>
      {#if progressPercent !== null}
        <div class="popup-progress" aria-hidden="true">
          <span style:width={`${progressPercent}%`}></span>
        </div>
      {/if}
      <div class="actions">
        {@render actionButtons()}
      </div>
    </aside>
  {/if}
{/if}

<style>
  .notice.model-update {
    align-items: center;
    flex-wrap: wrap;
  }
  .notice.model-update > span {
    flex: 1 1 260px;
  }
  .model-update-popup {
    position: fixed;
    right: 27px;
    bottom: 27px;
    z-index: 40;
    width: min(376px, calc(100vw - 130px));
    display: flex;
    flex-direction: column;
    gap: 11px;
    padding: 16px 18px;
    background-color: var(--card);
    border: 1px solid var(--surface-border-color);
    border-radius: 16px 15px 17px 15px;
    box-shadow: var(--popover-shadow);
  }
  .popup-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .popup-mark {
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    flex: none;
    border-radius: 50%;
    background: var(--well);
    box-shadow: var(--press);
    color: var(--dye);
    font-size: 0.95rem;
    font-weight: 650;
  }
  .popup-mark.failed {
    color: var(--danger);
  }
  .popup-title {
    font-size: 16px;
    font-weight: 650;
    line-height: 1.25;
  }
  .popup-body {
    margin: 0;
    font-size: 14px;
    line-height: 1.45;
    color: var(--soft-ink);
    overflow-wrap: anywhere;
  }
  .popup-progress {
    height: 6px;
    border: 1px solid var(--line);
    border-radius: 5px;
    background: var(--well);
    box-shadow: var(--press);
    overflow: hidden;
  }
  .popup-progress > span {
    display: block;
    height: 100%;
    background: var(--dye);
    border-radius: 5px;
  }
  .actions {
    display: flex;
    gap: 9px;
    flex-wrap: wrap;
    align-items: center;
  }
  :global(.studio[data-material="off"]) .model-update-popup {
    background-image: none;
    box-shadow: none;
    border-color: var(--line);
  }
  :global(.studio[data-material="off"]) .popup-mark,
  :global(.studio[data-material="off"]) .popup-progress {
    box-shadow: none;
  }
  @media (prefers-contrast: no-preference) {
    :global(.studio[data-theme="slate"][data-material="on"])
      .model-update-popup {
      background-color: #141a18;
    }
  }
  @media (prefers-contrast: more) {
    .model-update-popup {
      background-image: none;
      box-shadow: none;
      border-color: currentColor;
    }
    .popup-mark,
    .popup-progress {
      box-shadow: none;
      border-color: currentColor;
    }
  }
</style>
