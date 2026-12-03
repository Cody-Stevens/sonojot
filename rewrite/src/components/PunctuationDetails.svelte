<script lang="ts">
  import { call, native } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import {
    PUNCTUATION_HELP,
    PUNCTUATION_MODEL,
    punctuationModelPage,
    punctuationVersion,
  } from "../lib/punctuation";

  /** `inline` prints the text directly, for a row that has its own Details. */
  let {
    id = PUNCTUATION_MODEL,
    inline = false,
  }: { id?: string; inline?: boolean } = $props();
  const version = $derived(punctuationVersion(id));
  // The format head is SonoJot's own Apache-2.0 model; earlier packages are
  // CC BY-SA 4.0 fine-tunes of mmBERT-small.
  const formatHead = $derived(id === PUNCTUATION_MODEL);
  const name = $derived(
    id.startsWith("sonojot-cleanup-")
      ? "SonoJot Cleanup"
      : "SonoJot Punctuation",
  );
  const help = $derived(
    id === "sonojot-punct-v1"
      ? "Fixes sentence breaks and commas in dictation; runs on CPU"
      : formatHead
        ? "Punctuation, capitals, numbers, dates and filler removal in one small model; runs on CPU"
        : PUNCTUATION_HELP,
  );

  function openModelPage(event: MouseEvent): void {
    if (!native) return;
    event.preventDefault();
    void app.perform("punctuation-model-page", () =>
      call("open_punctuation_model_page", { id }),
    );
  }
</script>

{#snippet source()}
  {#if formatHead}
    <p>
      SonoJot Formatting v1, trained by SonoJot on permissively licensed public
      speech transcripts (LibriSpeech, AMI, VoxPopuli, Common Voice, People's
      Speech and Loquacious), with Horizon-Labs/punctuation-restoration-base as
      a teacher. It reads text only; nothing is sent anywhere.
    </p>
    <p>
      Apache-2.0 · <a
        href={punctuationModelPage(id)}
        onclick={openModelPage}
        target="_blank"
        rel="noopener noreferrer">Model page ↗</a
      >
    </p>
  {:else}
    <p>
      {name}
      {version}, derived from Horizon-Labs/punctuation-restoration-small and
      jhu-clsp/mmBERT-small. Training labels use Rev.com Earnings-21{version ===
      "v1"
        ? ""
        : ` and Earnings-22; ${version} continues v1`}.
    </p>
    <p>
      Modified versions of these model weights must stay under CC BY-SA 4.0.
      Keep attribution, license and change notices with redistributed models.
      This condition does not by itself apply to every transcription or the
      whole app.
    </p>
    <p>
      CC BY-SA 4.0 · <a
        href={punctuationModelPage(id)}
        onclick={openModelPage}
        target="_blank"
        rel="noopener noreferrer">Model page ↗</a
      >
    </p>
  {/if}
{/snippet}

<p data-text-surface="flat">{help}</p>
{#if inline}
  <div data-text-surface="flat">{@render source()}</div>
{:else}
  <details data-text-surface="flat">
    <summary>Details</summary>
    {@render source()}
  </details>
{/if}

<style>
  p {
    margin: 9px 0;
  }
  p,
  details {
    color: var(--soft-ink);
  }
  summary {
    cursor: pointer;
    width: fit-content;
  }
  a {
    color: inherit;
    text-decoration: underline;
  }
</style>
