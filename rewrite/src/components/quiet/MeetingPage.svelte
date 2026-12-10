<script lang="ts">
  import { tick } from "svelte";
  import { app } from "../../lib/app.svelte";
  import type { MeetingSession } from "../../lib/meeting-session.svelte";
  import { duration } from "../../lib/protocol";
  import { meetingClock, outageLabel } from "../../lib/meeting-notices";
  import { serializeTranscript } from "../../lib/meeting-transcript";
  import type { ErrorAction } from "../../lib/errors";
  import ErrorBanner from "../ErrorBanner.svelte";
  import ModelDownload from "../ModelDownload.svelte";
  import { openRouter } from "../../lib/openrouter.svelte";
  import PageHeader from "./PageHeader.svelte";
  import SegmentedControl from "./SegmentedControl.svelte";
  import ProcessingBand from "./ProcessingBand.svelte";
  import MeetingMenu from "./MeetingMenu.svelte";
  import Sheet from "./Sheet.svelte";
  import Icon from "../Icon.svelte";
  import { sync } from "../../lib/sync.svelte";
  import {
    meetingSyncStatus,
    syncGlyph,
  } from "../../lib/meeting-sync-status.svelte";
  import { parseTranscript } from "../../lib/meeting-transcript";
  import {
    parseNotesMarkdown,
    type InlineSpan,
  } from "../../lib/notes-markdown";
  import {
    installed,
    installing,
    checking,
    formatBytes,
  } from "../../lib/model-library";
  import { scrollEdges } from "../../lib/scroll-edges";
  let {
    session,
    onerroraction,
  }: {
    session: MeetingSession;
    onerroraction?: (action: ErrorAction) => void;
  } = $props();
  let menu = $state<
    "menu" | "formats" | "notes" | "transcribe" | "sync" | null
  >(null);
  let anchor = $state<HTMLButtonElement | null>(null);
  let syncButton = $state<HTMLButtonElement | null>(null);
  let menuAnchor = $state<HTMLElement | null>(null);
  let editingNotes = $state(false);
  let passage = $state<string | null>(null);
  let naming = $state<{
    from: string;
    clock: string | null;
    anchor: HTMLElement;
  } | null>(null);
  let speakerName = $state("");
  const speakerPassages = $derived(
    parseTranscript(session.selected?.transcript ?? "")
      .filter((block) => block.timecode && block.speaker !== "Transcript")
      .reduce(
        (counts, block) =>
          counts.set(block.speaker, (counts.get(block.speaker) ?? 0) + 1),
        new Map<string, number>(),
      ),
  );
  const speakers = $derived([...speakerPassages.keys()]);
  const meetingSync = meetingSyncStatus(
    () => session.selected?.id ?? "",
    () => session.refresh(),
  );
  const syncShown = $derived(
    app.snapshot.capabilities.sync && !!sync.status?.unlocked,
  );
  const glyph = $derived(
    syncGlyph(meetingSync.status, meetingSync.busy === "meeting_download"),
  );
  const prioritized = $derived(meetingSync.busy === "meeting_prioritize");
  const detail = $derived(session.selected);
  const meetingId = $derived(session.selected?.id);
  const locked = $derived(
    session.processing ||
      session.writing ||
      session.recording ||
      app.busy("meeting-speakers"),
  );
  const notesBlocks = $derived(parseNotesMarkdown(session.notes));
  const docTabs = [
    {
      value: "notes" as const,
      label: "Notes",
      id: "meeting-tab-notes",
      controls: "meeting-document-panel",
    },
    {
      value: "transcript" as const,
      label: "Transcript",
      id: "meeting-tab-transcript",
      controls: "meeting-document-panel",
    },
  ];
  $effect(() => {
    const id = meetingId;
    if (id) {
      editingNotes = false;
      passage = null;
      naming = null;
    }
  });
  $effect(() => {
    if (session.notesOpen && menu) menu = "notes";
  });
  function useOpenRouter() {
    menu = null;
    session.notesOpen = false;
    openRouter.open("notes");
  }
  function closeNotesSetup() {
    menu = null;
    session.notesOpen = false;
  }
  async function openPassage(id: string) {
    passage = id;
    await tick();
    document.getElementById(`passage-${id}`)?.focus();
  }
  let renameButton = $state<HTMLButtonElement>();
  async function startRename() {
    session.renameOpen = true;
    await tick();
    const input = document.getElementById("meeting-title");
    if (input instanceof HTMLInputElement) {
      input.focus();
      input.select();
    }
  }
  function cancelRename() {
    if (detail) session.title = detail.title;
    session.renameOpen = false;
    void tick().then(() => renameButton?.focus());
  }
  const canSave = $derived(
    app.native &&
      !locked &&
      !!session.title.trim() &&
      !session.transcriptConflict,
  );
  async function save() {
    const wasRenaming = session.renameOpen;
    await session.saveChanges();
    if (!session.error) {
      editingNotes = false;
      passage = null;
      if (wasRenaming && !session.renameOpen) {
        await tick();
        renameButton?.focus();
      }
    }
  }
  function openSpeaker(event: MouseEvent, from: string, clock: string | null) {
    naming = { from, clock, anchor: event.currentTarget as HTMLElement };
    speakerName = from;
  }
  async function applySpeaker(scope: "all" | "one") {
    if (!naming) return;
    const to = speakerName.trim();
    const done =
      scope === "one" && naming.clock
        ? await session.reassignPassage(naming.clock, naming.from, to)
        : await session.renameSpeaker(naming.from, to);
    if (done) naming = null;
  }
  function syncClick() {
    if (
      meetingSync.status?.direction === "download" &&
      glyph?.icon === "cloud-down"
    )
      void meetingSync.act("meeting_prioritize");
    else {
      menuAnchor = syncButton;
      menu = "sync";
    }
  }
</script>

{#snippet notesRecovery()}
  <div class="notes-recovery">
    {#if session.remoteNotes}
      <p class="field-help">
        {session.aiSettings?.connected
          ? "Choose an OpenRouter model to write these notes."
          : "OpenRouter is not connected. Connect your account to write these notes."}
      </p>
      <button class="button primary" onclick={useOpenRouter}
        >{session.aiSettings?.connected
          ? "Choose OpenRouter model"
          : "Connect OpenRouter"}</button
      >
      <button class="text-action" onclick={() => onerroraction?.("open-notes")}
        >Use a local model</button
      >
    {:else if session.notesModel}
      <p class="field-help">
        {session.notesModel.name}
        <span class="quiet-tag amber">Not downloaded</span>
      </p>
      <p class="field-help">
        Download it to write notes on this computer. Your transcript stays
        saved.
      </p>
      {#if installing(session.notesModel) || checking(session.notesModel) || session.notesModel.error || session.recoveryDownload?.id === session.notesModel.id}
        <ModelDownload
          model={session.notesModel}
          pending={app.busy("model-install") || app.busy("model-cancel")}
          retryDisabled={session.downloadBlocked}
          onretry={session.downloadModel}
          oncancel={session.cancelDownload}
        />
      {:else if session.notesModel.installable}
        <button
          class="button primary"
          disabled={session.downloadBlocked}
          onclick={() =>
            session.notesModel && session.downloadModel(session.notesModel)}
          >Download {session.notesModel.name} · {formatBytes(
            session.notesModel.diskBytes,
          )}</button
        >
      {:else}
        <button
          class="button primary"
          onclick={() => onerroraction?.("open-notes")}
          >Choose notes model</button
        >
      {/if}
      <button class="text-action" onclick={useOpenRouter}>Use OpenRouter</button
      >
    {:else}
      <p class="field-help">
        Choose a notes model to write notes from this transcript.
      </p>
      <button
        class="button primary"
        onclick={() => onerroraction?.("open-notes")}
        >Open Notes settings</button
      >
      <button class="text-action" onclick={useOpenRouter}>Use OpenRouter</button
      >
    {/if}
  </div>
{/snippet}

{#if detail}
  <PageHeader
    title={detail.title}
    align="start"
    class="meeting-heading"
    back={{
      label: "Meetings",
      ariaLabel: "Back to Meetings",
      disabled: session.writing,
      onclick: session.back,
    }}
  >
    {#snippet titleSlot()}
      {#if session.renameOpen || session.processing}
        <h1 class="sr-only">{detail.title || "Untitled meeting"}</h1>
        <div class="title-edit-row">
          <input
            class="meeting-title"
            id="meeting-title"
            aria-label="Meeting title"
            placeholder="Name (optional)"
            bind:value={session.title}
            maxlength="200"
            disabled={session.writing}
            onkeydown={(event) => {
              if (event.key === "Escape" && session.renameOpen) {
                event.preventDefault();
                cancelRename();
              } else if (event.key === "Enter" && session.dirty && canSave) {
                event.preventDefault();
                void save();
              }
            }}
          />{#if session.renameOpen}<button
              class="button small"
              onclick={cancelRename}>Cancel</button
            >{/if}
        </div>
      {:else}
        <div class="title-block">
          <div class="title-heading-line">
            <h1 class="meeting-title-text" data-text-surface="emboss">
              {detail.title}
            </h1>
            <button
              bind:this={renameButton}
              type="button"
              class="rename-title"
              aria-label="Rename meeting"
              title="Rename"
              disabled={session.writing || session.recording}
              onclick={startRename}><Icon name="edit" size={16} /></button
            >
          </div>
          <div class="meeting-meta" data-text-surface="flat">
            <span>{session.date(detail.createdAt)}</span>
            <span aria-hidden="true">·</span>
            <span>{duration(detail.durationSeconds)}</span>
            {#if detail.speakerCount}
              <span aria-hidden="true">·</span>
              <span>{detail.speakerCount} speakers</span>
            {/if}
          </div>
        </div>
      {/if}
    {/snippet}
    {#snippet actions()}
      {#if syncShown && glyph}<button
          class="button small icon-square sync-glyph"
          class:attention={glyph.attention}
          bind:this={syncButton}
          aria-label={`Sync: ${glyph.label}`}
          title={glyph.icon === "cloud-down"
            ? prioritized
              ? "Downloading this meeting first"
              : "Downloading · select to download this meeting first"
            : glyph.label}
          onclick={syncClick}><Icon name={glyph.icon} size={18} /></button
        >{/if}
      <button
        class="button small icon-square share-button"
        bind:this={anchor}
        aria-label="Meeting options"
        title="Export and options"
        onclick={() => {
          menuAnchor = anchor;
          menu = "menu";
        }}><Icon name="share" size={18} /></button
      >
    {/snippet}
  </PageHeader>
  {#if session.renameOpen || session.processing}
    <div class="meeting-meta editing-meta" data-text-surface="flat">
      <span>{session.date(detail.createdAt)}</span>
      <span aria-hidden="true">·</span>
      <span>{duration(detail.durationSeconds)}</span>
      {#if detail.speakerCount}
        <span aria-hidden="true">·</span>
        <span>{detail.speakerCount} speakers</span>
      {/if}
    </div>
  {/if}
  {#if session.processing}<ProcessingBand {session} />{/if}
  {#if session.error}<ErrorBanner
      error={session.error}
      onaction={onerroraction}
      ondismiss={session.dismissError}
      savedMeetingAudio={detail.hasAudio}
    />{/if}
  {#if session.recoveryDownload && (session.tab !== "notes" || session.notes || session.notesReady) && !(menu && session.notesOpen && !session.notesReady)}<ModelDownload
      model={session.recoveryDownload}
      pending={app.busy("model-install") || app.busy("model-cancel")}
      retryDisabled={session.downloadBlocked}
      onretry={session.downloadModel}
      oncancel={session.cancelDownload}
    />{/if}
  {#if session.audioNotice && !session.structured}<p
      class="field-help"
      aria-label="Missing audio notice"
    >
      {session.audioNotice}
    </p>{/if}
  {#if detail.transcriptionStoppedAtSeconds !== null || ["interrupted", "cancelled", "canceled"].includes(detail.status)}<div
      class="stock paper-card ui-card stopped-notice"
    >
      <span
        >Transcription stopped{detail.transcriptionStoppedAtSeconds !== null
          ? ` at ${meetingClock(detail.transcriptionStoppedAtSeconds)}`
          : ""}. Audio is kept.</span
      ><button
        class="button small"
        disabled={session.transcribeBlocked}
        onclick={() => {
          session.openTranscribeSetup();
          menu = "transcribe";
        }}>Continue</button
      >
    </div>{/if}
  <div class="document-controls">
    <SegmentedControl
      label="Meeting document"
      mode="tabs"
      options={docTabs}
      value={session.tab}
      onchange={(next) => (session.tab = next)}
    />
    {#if session.dirty}<button
        class="button primary small"
        disabled={!canSave}
        onclick={save}>Save changes</button
      >{/if}
  </div>
  {#if session.transcriptConflict}<div class="notice" role="alert">
      <span
        >The transcript changed elsewhere. Your draft is still here; copy any
        text you want to keep before reloading.</span
      >
      <button
        class="button small"
        disabled={locked}
        onclick={session.reloadSaved}>Reload saved meeting</button
      >
    </div>{/if}
  <div
    id="meeting-document-panel"
    role="tabpanel"
    aria-labelledby={session.tab === "notes"
      ? "meeting-tab-notes"
      : "meeting-tab-transcript"}
  >
    <section
      class="stock paper-card ui-card meeting-document"
      aria-label={session.tab === "notes"
        ? "Meeting notes"
        : "Meeting transcript"}
    >
      {#if session.tab === "notes"}
        {#if detail.status === "processingNotes" && !session.notes}<p
            role="status"
          >
            Writing notes from the saved transcript…
          </p>
        {:else if !session.notes && !editingNotes}<div class="empty-document">
            <h2 data-text-surface="emboss">No notes yet</h2>
            <p class="field-help">
              Write a summary, tasks or your own format from this transcript.
            </p>
            {#if !session.notesReady}{@render notesRecovery()}{:else}<button
                class="button"
                disabled={session.processingBlocked}
                onclick={() => {
                  session.notesOpen = true;
                  void session.loadAiSettings();
                  menu = "notes";
                }}>Write notes</button
              >{/if}
          </div>
        {:else if editingNotes}<div class="scroll-edges-frame">
            <textarea
              id="meeting-notes"
              aria-label="Meeting notes"
              rows="15"
              bind:value={session.notes}
              disabled={locked}
              use:scrollEdges={{ frame: true }}></textarea>
          </div>
          <button
            class="text-action"
            onclick={() => {
              session.notes = detail.notes;
              editingNotes = false;
            }}>Cancel notes edit</button
          >
        {:else}<button
            class="notes-preview ink-reveal"
            aria-label="Edit notes"
            disabled={locked}
            onclick={async () => {
              editingNotes = true;
              await tick();
              document.getElementById("meeting-notes")?.focus();
            }}
            >{#snippet inline(
              spans: InlineSpan[],
            )}{#each spans as span}{#if span.kind === "strong"}<strong
                    >{span.text}</strong
                  >{:else if span.kind === "em"}<em>{span.text}</em
                  >{:else if span.kind === "code"}<code class="notes-code"
                    >{span.text}</code
                  >{:else}{span.text}{/if}{/each}{/snippet}{#each notesBlocks as block}{#if block.kind === "heading"}<span
                  class={`notes-heading level-${block.level}`}
                  data-text-surface="emboss">{@render inline(block.spans)}</span
                >{:else if block.kind === "task"}<span
                  class="notes-task"
                  class:checked={block.checked}
                  style={block.indent
                    ? `margin-left: ${12 + block.indent * 18}px`
                    : undefined}
                  ><span class="notes-check" aria-hidden="true"
                    >{block.checked ? "☑" : "☐"}</span
                  ><span class="notes-item-body"
                    >{@render inline(block.spans)}</span
                  ></span
                >{:else if block.kind === "bullet"}<span
                  class="notes-bullet"
                  style={block.indent
                    ? `margin-left: ${12 + block.indent * 18}px`
                    : undefined}
                  ><span class="notes-marker" aria-hidden="true">•</span><span
                    class="notes-item-body">{@render inline(block.spans)}</span
                  ></span
                >{:else if block.kind === "ordered"}<span
                  class="notes-bullet"
                  style={block.indent
                    ? `margin-left: ${12 + block.indent * 18}px`
                    : undefined}
                  ><span class="notes-marker">{block.marker}</span><span
                    class="notes-item-body">{@render inline(block.spans)}</span
                  ></span
                >{:else if block.kind === "rule"}<span
                  class="notes-rule"
                  aria-hidden="true"
                ></span>{:else if block.kind === "blank"}<span
                  class="notes-blank">&nbsp;</span
                >{:else}<span class="notes-line"
                  >{@render inline(block.spans)}</span
                >{/if}{/each}</button
          >{/if}
        {#if session.notes}<p class="generated-notice" data-text-surface="flat">
            Generated notes may contain mistakes · select to edit
          </p>{/if}
      {:else}
        <div class="version-label" data-text-surface="flat">
          {session.showRaw
            ? "As heard · read only"
            : session.showCleaned
              ? "Cleaned transcript"
              : "Edited transcript"}
        </div>
        {#if session.showRaw}
          {#if session.rawLoading}<p role="status">
              Loading original recognition…
            </p>{:else if session.rawError}<p role="alert">
              {session.rawError}
            </p>
            <button class="button" onclick={session.viewRaw}>Try again</button
            >{:else if session.rawTranscript === null}<p class="field-help">
              Original recognition is unavailable for this older meeting.
            </p>{:else}<div class="raw-transcript">
              {session.rawTranscript}
            </div>{/if}
        {:else if !detail.hasTranscript}<div class="empty-document">
            <h2 data-text-surface="emboss">Recording saved</h2>
            <p class="field-help">
              {detail.hasAudio
                ? "Turn the saved audio into a transcript."
                : "No audio file is available for this meeting."}
            </p>
            <button
              class="button"
              disabled={session.transcribeBlocked}
              onclick={() => {
                session.openTranscribeSetup();
                menu = "transcribe";
              }}>Transcribe recording</button
            >
          </div>
        {:else if session.structured}
          {#each session.entries as entry}
            {#if entry.kind === "outage"}<div
                class="transcript-gap"
                aria-label="Transcript gap"
              >
                {outageLabel(entry.outage)}
              </div>
            {:else}{@const block = entry.block}
              <div
                class="transcript-passage"
                class:chosen={passage === block.id}
              >
                <div class="passage-who">
                  {#if block.speaker !== "Transcript"}<button
                      class="speaker-label"
                      aria-label={`Rename speaker ${block.speaker}`}
                      title="Rename speaker"
                      disabled={locked}
                      onclick={(event) =>
                        openSpeaker(
                          event,
                          block.speaker,
                          block.timecode ?? null,
                        )}>{block.speaker}</button
                    >{/if}{#if block.timecode}<time>{block.timecode}</time>{/if}
                </div>
                <div class="passage-body">
                  {#if passage === block.id}<textarea
                      id={`passage-${block.id}`}
                      aria-label={`Edit ${block.speaker} passage`}
                      rows="3"
                      value={block.text}
                      disabled={locked}
                      oninput={(event) => {
                        block.text = event.currentTarget.value;
                        session.transcript = serializeTranscript(
                          session.transcriptBlocks,
                        );
                      }}></textarea>
                    <button class="text-action" onclick={() => (passage = null)}
                      >Close passage</button
                    >
                  {:else}<button
                      class="passage-text"
                      disabled={locked}
                      onclick={() => void openPassage(block.id)}
                      >{block.text}</button
                    >{/if}
                </div>
              </div>{/if}
          {/each}
        {:else}<div class="scroll-edges-frame">
            <textarea
              id="meeting-transcript"
              aria-label="Meeting transcript"
              rows="14"
              bind:value={session.transcript}
              disabled={locked}
              use:scrollEdges={{ frame: true }}></textarea>
          </div>{/if}
        {#each session.recognitionNotices as warning}<p class="field-help">
            {warning}
          </p>{/each}
      {/if}
    </section>
  </div>
  {#if menu && session.notesOpen && !session.notesReady}<Sheet
      title="Write notes"
      anchor={menuAnchor}
      onclose={closeNotesSetup}
    >
      {@render notesRecovery()}
    </Sheet>
  {:else if menu}<MeetingMenu
      {session}
      {meetingSync}
      anchor={menuAnchor}
      initial={menu}
      onclose={closeNotesSetup}
    />{/if}
  {#if naming}{@const from = naming.from}{@const count =
      speakerPassages.get(from) ?? 1}{@const name =
      speakerName.trim()}{@const unseparatedOther =
      from === "Other speakers" && detail.speakerCount < 2}<Sheet
      title={`Rename “${from}”`}
      anchor={naming.anchor}
      align="start"
      onclose={() => (naming = null)}
    >
      {#if unseparatedOther}<div class="speaker-detect-box">
          <p class="field-help">
            “Other speakers” groups everyone on the call audio together.
            {#if session.speakerModel && installed(session.speakerModel)}
              Detect individual voices to label each person separately.
            {:else if session.speakerLabelsAvailable}
              Install Speaker labels to identify individual voices on calls.
            {/if}
          </p>
          {#if session.speakerModel && installed(session.speakerModel) && detail.hasAudio}
            <button
              class="button small primary"
              disabled={locked || session.processingBlocked}
              onclick={async () => {
                naming = null;
                await session.rediarize();
              }}>Detect speakers</button
            >
          {:else if session.speakerLabelsAvailable && session.speakerModel && !installed(session.speakerModel)}
            <button
              class="button small primary"
              disabled={session.speakerInstallDisabled}
              onclick={async () => {
                naming = null;
                await session.installSpeakerLabels();
              }}
              >{session.speakerInstallPending
                ? "Installing speaker labels…"
                : "Install speaker labels"}</button
            >
          {/if}
        </div>{/if}
      <label class="speaker-picker-name"
        >Name<input
          aria-label="Speaker name"
          maxlength="48"
          bind:value={speakerName}
          disabled={locked}
          onkeydown={(event) => {
            if (event.key === "Enter" && name && name !== from && count === 1) {
              event.preventDefault();
              void applySpeaker("all");
            }
          }}
        /></label
      >
      {#if speakers.length > 1}<div
          class="speaker-choices"
          role="group"
          aria-label="Existing speakers"
        >
          {#each speakers.filter((other) => other !== from) as other}<button
              class="button small quiet"
              aria-pressed={name === other}
              onclick={() => (speakerName = other)}>{other}</button
            >{/each}
        </div>{/if}
      {#if session.dirty}<p class="field-help">
          Save your text edits before changing a speaker.
        </p>{/if}

      <div class="sheet-actions">
        {#if count > 1 && naming.clock}<button
            class="button"
            class:primary={unseparatedOther}
            disabled={locked ||
              session.processingBlocked ||
              !name ||
              name === from}
            onclick={() => void applySpeaker("one")}>Only this one</button
          >{/if}
        <button
          class="button"
          class:primary={!unseparatedOther}
          disabled={locked ||
            session.processingBlocked ||
            !name ||
            name === from}
          onclick={() => void applySpeaker("all")}
          >{count > 1 ? `All ${count} passages` : "Rename"}</button
        >
      </div>
    </Sheet>{/if}
{/if}

<style>
  .notes-recovery {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 12px;
    max-width: 100%;
  }
  .notes-recovery p {
    margin: 0;
  }
  .notes-recovery .button {
    white-space: normal;
    text-align: left;
  }

  .speaker-picker-name {
    display: grid;
    gap: 9px;
    margin-top: 6px;
    min-width: 340px;
  }
  .speaker-choices {
    display: flex;
    flex-wrap: wrap;
    gap: 9px;
    margin-top: 14px;
  }
  .speaker-choices button[aria-pressed="true"] {
    background-color: var(--well);
    color: var(--ink);
    box-shadow: var(--press);
    font-weight: 600;
  }
  .sheet-actions {
    display: flex;
    justify-content: flex-end;
    gap: 12px;
    margin-top: 24px;
  }
  .title-block {
    min-width: 0;
  }
  .title-heading-line {
    line-height: 36px;
  }
  .meeting-title-text {
    display: inline;
    margin: 0;
    font-size: 32px;
    line-height: 36px;
    font-weight: 650;
    letter-spacing: -0.015em;
    overflow-wrap: anywhere;
  }
  .rename-title {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    vertical-align: middle;
    margin-left: 8px;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 7px;
    background: transparent;
    box-shadow: none;
    color: var(--soft-ink);
    transition:
      color var(--motion-control) linear,
      background-color var(--motion-control) linear;
  }
  .rename-title:hover:not(:disabled) {
    color: var(--ink);
    background-color: var(--well);
  }
  .rename-title:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
  }
  .title-edit-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .meeting-title {
    flex: 1 1 auto;
    min-width: 100px;
    height: 36px;
    padding: 4px 12px;
    font-size: 20px;
  }
  .icon-square {
    width: 36px;
    height: 36px;
    padding: 0 !important;
    display: grid;
    place-items: center;
  }
  .sync-glyph {
    color: var(--soft-ink);
  }
  .sync-glyph.attention {
    color: var(--warning-ink);
  }
  .meeting-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: 14px;
    line-height: 18px;
    color: var(--soft-ink);
    font-variant-numeric: tabular-nums;
    margin: 6px 0 0;
  }
  .editing-meta {
    margin: -10px 0 18px;
  }
  .document-controls {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px 18px;
    justify-content: space-between;
    margin: 0 0 14px;
  }
  .meeting-document {
    position: relative;
    margin: 0;
    padding: 24px 36px 40px 90px;
    border-radius: var(--r-card-die);
    min-height: max(400px, calc(100dvh - 310px));
    box-shadow: var(--raise);
  }
  .meeting-document::before {
    content: "";
    position: absolute;
    inset: 0 auto 0 66px;
    border-left: 1px solid var(--margin-rule);
    pointer-events: none;
  }
  .meeting-document textarea {
    width: 100%;
    font-size: 17px;
    line-height: 1.65;
    resize: vertical;
  }
  .notes-preview {
    display: block;
    width: 100%;
    text-align: left;
    padding: 0;
    color: var(--ink);
    background: none;
    border: 0;
    box-shadow: none;
    line-height: 1.7;
  }
  .notes-heading {
    display: block;
    font-size: 21px;
    font-weight: 650;
    margin: 16px 0 8px;
  }
  .notes-heading.level-1 {
    font-size: 24px;
  }
  .notes-heading.level-3,
  .notes-heading.level-4 {
    font-size: 17px;
    margin: 12px 0 6px;
  }
  .notes-heading:first-child {
    margin-top: 2px;
  }
  .notes-bullet,
  .notes-task {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin: 5px 0 5px 12px;
  }
  .notes-task.checked .notes-item-body {
    color: var(--soft-ink);
    text-decoration: line-through;
  }
  .notes-marker,
  .notes-check {
    flex: none;
    color: var(--soft-ink);
    font-variant-numeric: tabular-nums;
  }
  .notes-item-body {
    flex: 1;
    min-width: 0;
  }
  .notes-code {
    font-family: var(--mono, ui-monospace, monospace);
    font-size: 0.9em;
    padding: 1px 5px;
    border-radius: 4px;
    background-color: var(--well);
  }
  .notes-rule {
    display: block;
    border-top: 1px solid var(--line);
    margin: 14px 0;
  }
  .notes-blank {
    display: block;
    height: 8px;
  }
  .notes-line {
    display: block;
    white-space: pre-wrap;
    margin: 4px 0;
  }
  .speaker-detect-box {
    display: grid;
    gap: 10px;
    justify-items: start;
    padding: 12px 14px;
    margin-bottom: 14px;
    border-radius: var(--r-inner);
    background-color: var(--well);
    max-width: 360px;
  }
  .speaker-detect-box p {
    margin: 0;
  }
  .generated-notice {
    font-size: 13px;
    color: var(--soft-ink);
    margin: 26px 0 0;
  }
  .transcript-passage {
    display: flex;
    gap: 24px;
    margin: 4px -12px;
    padding: 14px 12px;
    border-radius: var(--r-inner);
  }
  .transcript-passage.chosen {
    box-shadow: var(--press);
    background-color: var(--well);
  }
  .passage-who {
    width: 120px;
    flex: none;
    color: var(--dye);
    font-size: 15px;
  }
  .speaker-label {
    display: block;
    width: calc(100% + 12px);
    max-width: calc(100% + 12px);
    margin: -3px -6px;
    padding: 3px 6px;
    border: 0;
    border-radius: 6px;
    background: none;
    box-shadow: none;
    color: var(--dye);
    font: inherit;
    text-align: left;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  .speaker-label:is(:hover, :focus-visible):not(:disabled) {
    background-color: var(--card);
    background-image: var(--paper-image);
    background-size: var(--paper-tile-size);
    background-position: top left;
    background-blend-mode: multiply;
    box-shadow: var(--raise-sm);
  }
  .speaker-label:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .passage-who time {
    display: block;
    font-size: 12px;
    color: var(--soft-ink);
    margin-top: 4px;
    font-variant-numeric: tabular-nums;
  }
  .passage-body {
    flex: 1;
    min-width: 0;
  }
  .passage-text {
    width: 100%;
    background: none;
    box-shadow: none;
    border: 0;
    color: var(--ink);
    text-align: left;
    padding: 0;
    line-height: 1.65;
    white-space: pre-wrap;
  }
  .transcript-gap {
    border-block: 1px dashed var(--line);
    padding: 14px 0;
    margin: 18px 0;
    color: var(--warning-ink);
    font-size: 14px;
  }
  .version-label {
    font-size: 13px;
    color: var(--soft-ink);
    margin: 0 0 12px;
  }
  .raw-transcript {
    white-space: pre-wrap;
    line-height: 1.65;
  }
  .stopped-notice {
    display: flex;
    gap: 14px;
    align-items: center;
    justify-content: space-between;
    padding: 14px 20px;
  }
  .empty-document h2 {
    font-size: 23px;
  }
  .empty-document {
    padding: 30px 0;
  }
  .text-action {
    font-size: 14px;
    margin-top: 10px;
  }
  @media (max-width: 760px) {
    .meeting-title-text {
      font-size: 26px;
      line-height: 32px;
    }
    .meeting-document {
      padding: 22px;
    }
    .meeting-document::before {
      display: none;
    }
    .passage-who {
      width: 85px;
    }
    .transcript-passage {
      gap: 12px;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .rename-title {
      transition: none;
    }
  }
</style>
