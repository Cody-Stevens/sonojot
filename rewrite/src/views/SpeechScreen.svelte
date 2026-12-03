<script lang="ts">
  import { onMount } from "svelte";
  import SettingRow from "../components/SettingRow.svelte";
  import SegmentedControl from "../components/quiet/SegmentedControl.svelte";
  import RecommendedSetup from "../components/quiet/RecommendedSetup.svelte";
  import CompareModels from "../components/quiet/CompareModels.svelte";
  import InfoTip from "../components/quiet/InfoTip.svelte";
  import Sheet from "../components/quiet/Sheet.svelte";
  import Toggle from "../components/Toggle.svelte";
  import ModelDownload from "../components/ModelDownload.svelte";
  import { app } from "../lib/app.svelte";
  import { ai } from "../lib/ai.svelte";
  import { library } from "../lib/model-library.svelte";
  import { modelStorage } from "../lib/model-storage.svelte";
  import { profiles } from "../lib/setup-profiles.svelte";
  import { profileChanges } from "../lib/setup-profiles";
  import { speechChoice } from "../lib/speech-choice.svelte";
  import {
    speechChoices,
    speechScore,
    waitText,
    memoryObservation,
    memoryText,
    speechLine,
    speechDetail,
    speechSources,
    languageText,
    speechViews,
    viewName,
    viewScore,
    viewTestShort,
    otherRunScore,
    meetingPathScore,
  } from "../lib/speech-chart";
  import { researchEntryForAppModel } from "../lib/research-benchmarks";
  import { researchBenchmarks } from "../lib/research-benchmarks.svelte";
  import {
    checking,
    discoverable,
    installed,
    installing,
    modelUnavailableReason,
    formatBytes,
    GRANITE_SPEECH_MODEL,
    type ModelEntry,
    type ModelsTarget,
  } from "../lib/model-library";
  import { openRouter } from "../lib/openrouter.svelte";
  import { call, chooseModelsFolder } from "../lib/api";
  import { LIVE_PREVIEW_SUMMARY } from "../lib/live-preview";
  import {
    systemAudioState,
    systemAudioFixable,
    meetingSourceWarning,
  } from "../lib/meeting-source";
  import { fixSystemAudio, watchSystemAudio } from "../lib/system-audio.svelte";
  let {
    meeting = false,
    onmanage,
  }: {
    meeting?: boolean;
    onmanage?: (target: ModelsTarget) => void;
  } = $props();
  let all = $state(false);
  let force = $state<ModelEntry | null>(null);
  let compare = $state(false);
  let reset = $state(false);
  let diskDismissed = $state("");
  const settings = $derived(app.snapshot.settings);
  const models = $derived(library.data?.models ?? []);
  const hardware = $derived(profiles.hardware);
  const mac = $derived(hardware?.hardware.appleSilicon ?? false);
  const hardwareText = $derived(
    hardware
      ? [
          hardware.hardware.appleSilicon
            ? "Apple Silicon"
            : hardware.hardware.gpuName || "no supported graphics card",
          !mac && hardware.hardware.totalVramBytes
            ? `${(hardware.hardware.totalVramBytes / 1e9).toFixed(1)} GB graphics memory`
            : "",
          hardware.hardware.totalRamBytes
            ? `${(hardware.hardware.totalRamBytes / 1e9).toFixed(1)} GB ${mac ? "unified memory" : "RAM"}`
            : "memory unknown",
        ]
          .filter(Boolean)
          .join(" · ")
      : "",
  );
  const recommended = $derived(
    hardware?.recommendations.balanced.asrModel ?? "",
  );
  const frontier = $derived(
    meeting
      ? (hardware?.frontier.meetings ?? [])
      : (hardware?.frontier.dictation ?? []),
  );
  const current = $derived(
    meeting
      ? settings.meetingAsrModel ||
          (ai.data?.connected && ai.data.speechModel
            ? "openrouter"
            : settings.asrModel)
      : settings.asrModel,
  );
  const rows = $derived(
    speechChoices(
      models,
      frontier,
      current,
      hardware?.frontier.otherLanguages ?? "",
      all,
    ).sort(
      (a, b) => Number(b.id === recommended) - Number(a.id === recommended),
    ),
  );
  const granite = $derived(
    models.find((model) => model.id === GRANITE_SPEECH_MODEL),
  );
  const dictation = $derived(
    models.find((model) => model.id === settings.asrModel),
  );
  const runnable = $derived(
    models.filter(
      (model) =>
        model.kind === "asr" &&
        model.roles.includes("asr") &&
        discoverable(model) &&
        !modelUnavailableReason(model),
    ),
  );
  const helper = $derived(
    meeting
      ? models.find((model) => model.id === "nemotron-3-diarization")
      : undefined,
  );
  const locked = $derived(speechChoice.locked || !!modelStorage.pending);
  const removeLocked = $derived(speechChoice.locked || modelStorage.locked);
  const changes = $derived(
    hardware
      ? profileChanges(
          settings,
          hardware.recommendations.balanced,
          ai.data,
          app.snapshot.localProofreaderAvailable,
        )
      : [],
  );
  const download = $derived(
    models.find(
      (model) => model.id === speechChoice.pending || installing(model),
    ),
  );
  const system = $derived(
    systemAudioState(
      app.snapshot.capabilities.systemAudioStatus,
      app.snapshot.capabilities.platform,
    ),
  );
  const diskFailure = $derived(
    speechChoice.failure &&
      /disk space|disk full|not enough.*space/i.test(
        speechChoice.failure.message,
      ) &&
      speechChoice.failure.message !== diskDismissed
      ? speechChoice.failure
      : null,
  );
  const sourceOptions = [
    { value: "both" as const, label: "Both" },
    { value: "microphone" as const, label: "You" },
    { value: "system" as const, label: "Others" },
  ];
  onMount(() => {
    const release = library.acquire();
    void profiles.check();
    void ai.refresh();
    void researchBenchmarks.ensure();
    const stop = meeting ? watchSystemAudio() : () => {};
    return () => {
      release();
      stop();
    };
  });
  async function changeFolder() {
    await app.perform("models-location", async () => {
      const path = await chooseModelsFolder();
      if (!path) return;
      await call("locate_models", { path });
      app.apply(await call("get_snapshot"));
      await library.refresh();
      await profiles.check();
    });
  }
  function choose(model: ModelEntry) {
    if (locked || model.id === current) return;
    if (
      !frontier.includes(model.id) &&
      model.id !== hardware?.frontier.otherLanguages
    )
      force = model;
    else void speechChoice.use(model, meeting ? "meeting" : "dictation");
  }
  function canRemove(model: ModelEntry): boolean {
    if (
      !installed(model) ||
      !model.removable ||
      checking(model) ||
      installing(model)
    )
      return false;
    if (modelStorage.pending === model.id) return true;
    return !modelStorage.removal(model).blocked;
  }
  function status(model: ModelEntry): string {
    return checking(model)
      ? "Checking…"
      : installing(model)
        ? "Downloading"
        : installed(model)
          ? model.id === current
            ? ""
            : "Installed"
          : model.installable
            ? `↓ ${formatBytes(model.diskBytes)}`
            : "Unavailable";
  }
  function errorsText(model: ModelEntry, meetingScore: boolean): string {
    const score = speechScore(model.id, mac, meetingScore);
    if (!score) return "Not measured on this kind of computer";
    return `${score.value} per 100 words on ${
      meetingScore
        ? "AMI meeting room recordings"
        : mac
          ? "a TED holdout through the Mac app"
          : "12 TED talks"
    }`;
  }
  async function source(value: "both" | "microphone" | "system") {
    if (locked) return;
    await app.saveSettings({ meetingSource: value });
    if (
      value !== "microphone" &&
      systemAudioFixable(app.snapshot.capabilities.systemAudioStatus)
    )
      await app.perform("system-audio", fixSystemAudio);
  }
</script>

{#snippet details(model: ModelEntry, meetingScore: boolean)}
  {@const research = researchEntryForAppModel(
    researchBenchmarks.data,
    model.id,
  )}
  <p>{speechDetail(model)}</p>
  <dl>
    <dt>Languages</dt>
    <dd>{languageText(model)}</dd>
    {#if meetingScore}<dt>Word errors</dt>
      <dd>
        {errorsText(model, true)}
      </dd>{:else if research}{#if research.fast5 != null}<dt>Fast-5</dt>
        <dd>
          {research.fast5.toFixed(2)} per 100 words (same-harness)
        </dd>{/if}{#if research.oa7 != null}<dt>OpenASR-7</dt>
        <dd>
          {research.oa7.toFixed(2)} per 100 words
        </dd>{/if}{#if research.edacc != null}<dt>Accented</dt>
        <dd>
          {research.edacc.toFixed(2)} per 100 words (EDACC)
        </dd>{/if}{#if research.amiSdm != null}<dt>Meetings</dt>
        <dd>
          {research.amiSdm.toFixed(2)} per 100 words (AMI-SDM)
        </dd>{/if}{:else}{#each speechViews(mac) as view}{@const score =
          viewScore(model.id, mac, view)}{@const other = otherRunScore(
          model.id,
          mac,
          view,
        )}
        <dt>{viewName(view)}</dt>
        <dd>
          {score
            ? `${score.value} per 100 words (${viewTestShort(view, mac)})`
            : other
              ? `${other.value} per 100 words (12 TED talks, another run)`
              : "Not measured"}
        </dd>{/each}{/if}
    {#if !research && meetingPathScore(model.id, mac)}<dt>Meetings</dt>
      <dd>
        {meetingPathScore(model.id, mac)?.value} per 100 words (AMI, NOTSOFAR, DiPCo,
        pooled)
      </dd>{/if}
    {#if research?.speed}<dt>Speed</dt>
      <dd>{research.speed}</dd>{:else}<dt>Wait</dt>
      <dd>
        {waitText(model.id, mac) === "not measured"
          ? "Not measured on this kind of computer"
          : `${waitText(model.id, mac)} after you stop`}
      </dd>{/if}
    <dt>Memory</dt>
    <dd>{memoryText(model)}</dd>
    <dt>Download</dt>
    <dd>{formatBytes(model.diskBytes)}</dd>
  </dl>
  {#if research}<small
      >Source: SonoJot Open ASR Research{research.src
        ? ` · ${research.src}`
        : ""}</small
    >{:else if speechSources(model.id, mac).length}<small
      >Source: {speechSources(model.id, mac).join(" · ")}</small
    >{/if}
{/snippet}

<div class="speech-screen">
  {#if !hardware}<p class="field-help">
      {profiles.hardwareError || "Reading this computer…"}
    </p>
    <button
      class="button small"
      disabled={profiles.checking}
      onclick={() => profiles.check()}>Try again</button
    >{/if}
  {#if meeting}
    <section class="stock paper-card ui-card row-card">
      <SettingRow
        label="Records"
        layout="choice"
        help={meetingSourceWarning(settings.meetingSource) ||
          "You and the people you hear"}
      >
        <SegmentedControl
          label="Meeting sources"
          options={sourceOptions}
          value={settings.meetingSource}
          disabled={locked}
          onchange={(value) => void source(value)}
        />
      </SettingRow>
    </section>
    {#if settings.meetingSource !== "microphone" && system && app.snapshot.capabilities.systemAudioStatus !== "ready"}<p
        class="permission"
      >
        {system.label} · {system.detail}{#if system.action}<button
            class="button small"
            disabled={locked}
            onclick={() => app.perform("system-audio", fixSystemAudio)}
            >{system.action}</button
          >{/if}
      </p>{/if}
  {/if}
  <section
    class="stock paper-card ui-card option-card option-list model-list"
    role="group"
    aria-label="Speech models"
  >
    {#if meeting}
      {@const same = current === settings.asrModel && !settings.meetingAsrModel}
      <div class="option-row model-card" class:chosen={same}>
        <button
          class="card-choose"
          aria-pressed={same}
          disabled={locked}
          onclick={() => speechChoice.sameAsDictation()}
          ><span class="choice-dot" aria-hidden="true"></span><span
            class="model-copy"
            ><span class="title-line"
              ><strong data-text-surface="emboss">Same as dictation</strong
              ><small class="stamp">Recommended</small></span
            ><small>{dictation?.name ?? settings.asrModel}</small></span
          ></button
        >{#if dictation}<InfoTip label="About Same as dictation"
            ><p>
              Meetings use your dictation model, so there is nothing extra to
              download.
            </p>
            {@render details(dictation, true)}</InfoTip
          >{/if}
      </div>
      <div
        class="option-row model-card"
        class:chosen={current === GRANITE_SPEECH_MODEL}
        data-model-id={GRANITE_SPEECH_MODEL}
      >
        <button
          class="card-choose"
          aria-pressed={current === GRANITE_SPEECH_MODEL}
          disabled={locked ||
            !granite ||
            !!modelUnavailableReason(granite) ||
            checking(granite)}
          onclick={() => granite && choose(granite)}
          ><span class="choice-dot" aria-hidden="true"></span><span
            class="model-copy"
            ><span class="title-line"
              ><strong data-text-surface="emboss">Granite Speech 4.1</strong
              ><small class="stamp">Meetings only</small></span
            ><small
              >{!granite
                ? "Not available on this computer"
                : modelUnavailableReason(granite) ||
                  "Fewer errors on meeting room microphones."}</small
            ></span
          >{#if granite && !modelUnavailableReason(granite)}{@const meta =
              status(granite)}{#if meta}<span class="option-meta">{meta}</span
              >{/if}{:else}<span class="option-meta">Unavailable</span
            >{/if}</button
        >{#if granite && canRemove(granite)}<button
            type="button"
            class="text-action row-remove"
            aria-label="Remove {granite.name}"
            disabled={removeLocked}
            onclick={() => void modelStorage.remove(granite)}
            >{modelStorage.pending === granite.id
              ? "Removing…"
              : "Remove"}</button
          >{/if}{#if granite}<InfoTip label="About Granite Speech 4.1"
            ><p>
              Measured on AMI meeting room recordings. Your own voice may still
              favor Qwen.
            </p>
            {@render details(granite, true)}</InfoTip
          >{/if}
      </div>
      <div
        class="option-row model-card"
        class:chosen={current === "openrouter"}
      >
        <button
          class="card-choose"
          aria-pressed={current === "openrouter"}
          disabled={locked}
          onclick={() => openRouter.open("meeting")}
          ><span class="choice-dot" aria-hidden="true"></span><span
            class="model-copy"
            ><span class="title-line"
              ><strong data-text-surface="emboss">Online · OpenRouter</strong
              ></span
            ><small
              >{ai.data?.speechModel || "Audio leaves this computer."}</small
            ></span
          ><span class="option-meta" aria-hidden="true">›</span></button
        ><InfoTip label="About online speech"
          ><p>
            Sends meeting audio to the online model you choose through
            OpenRouter. Word errors and wait are not measured.
          </p></InfoTip
        >
      </div>
    {:else}
      {#each rows as model (model.id)}{@const edge =
          frontier.includes(model.id) ||
          model.id === hardware?.frontier.otherLanguages}{@const meta =
          status(model)}
        <div
          class="option-row model-card"
          class:chosen={model.id === current}
          class:dimmed={!edge}
          data-model-id={model.id}
        >
          <button
            class="card-choose"
            aria-pressed={model.id === current}
            disabled={locked ||
              !!modelUnavailableReason(model) ||
              checking(model)}
            onclick={() => choose(model)}
          >
            <span class="choice-dot" aria-hidden="true"></span><span
              class="model-copy"
              ><span class="title-line"
                ><strong data-text-surface="emboss">{model.name}</strong
                >{#if model.id === recommended}<small class="stamp"
                    >Recommended</small
                  >{/if}{#if current === model.id && current !== recommended}<small
                    class="stamp">Custom</small
                  >{/if}</span
              ><small
                >{modelUnavailableReason(model) ||
                  speechLine(model, { mac })}</small
              ></span
            >{#if meta}<span class="option-meta">{meta}</span>{/if}
          </button>
          {#if canRemove(model)}<button
              type="button"
              class="text-action row-remove"
              aria-label="Remove {model.name}"
              disabled={removeLocked}
              onclick={() => void modelStorage.remove(model)}
              >{modelStorage.pending === model.id
                ? "Removing…"
                : "Remove"}</button
            >{/if}
          <InfoTip label="About {model.name}"
            >{@render details(model, false)}</InfoTip
          >
        </div>
      {/each}
    {/if}
  </section>
  {#if !meeting}<div class="list-actions">
      <button class="button small" onclick={() => (compare = true)}
        >Compare models</button
      ><button
        class="text-action"
        aria-expanded={all}
        onclick={() => (all = !all)}
        >{all ? "Fewer models" : "More models"}</button
      >{#if onmanage}<button
          type="button"
          class="text-action"
          onclick={() => onmanage("disk")}>Manage on disk</button
        >{/if}{#if current !== recommended && recommended}<button
          class="text-action back-recommended"
          disabled={locked}
          onclick={() => {
            const model = models.find((m) => m.id === recommended);
            if (model) void speechChoice.use(model, "dictation");
          }}
          >Back to {models.find((m) => m.id === recommended)?.name ??
            "recommended speech"}</button
        >{/if}
    </div>{:else if onmanage}<div class="list-actions">
      <button type="button" class="text-action" onclick={() => onmanage("disk")}
        >Manage on disk</button
      >
    </div>{/if}
  {#if download && (installing(download) || checking(download))}<p
      class="field-help"
    >
      {speechChoice.pending === download.id &&
      speechChoice.pendingRole !== "helper"
        ? "Downloads here; switches when ready."
        : "Downloading model files."}
    </p>
    <ModelDownload
      model={download}
      pending={app.busy("model-cancel")}
      retryDisabled={locked}
      oncancel={(model) => speechChoice.cancel(model.id)}
      onretry={(model) =>
        speechChoice.use(model, meeting ? "meeting" : "dictation")}
    />{/if}
  {#if speechChoice.failure}<p role="alert">
      {speechChoice.failure.message}
    </p>
    <button
      class="button small"
      disabled={locked}
      onclick={() => {
        const m = models.find((model) => model.id === speechChoice.failure?.id);
        if (m && speechChoice.failure)
          void speechChoice.use(m, speechChoice.failure.role);
      }}>Retry</button
    >{/if}
  <section class="stock paper-card ui-card row-card helper-card">
    <SettingRow
      label={meeting ? "Speaker names" : "Live preview"}
      layout="action"
    >
      {#snippet info()}
        <p>
          {meeting ? "Labels voices in the transcript." : LIVE_PREVIEW_SUMMARY}
        </p>
        {#if !meeting}<p>
            Uses your speech model, with no extra download.
          </p>{:else if helper}<p>
            Uses {helper.name}, a {formatBytes(helper.diskBytes)} download.
          </p>{/if}
      {/snippet}
      {#if !meeting || (helper && installed(helper))}<Toggle
          label={meeting ? "Speaker names" : "Live preview"}
          checked={meeting
            ? settings.meetingSpeakerLabels
            : settings.livePreview}
          disabled={locked}
          onchange={(value) =>
            app.saveSettings(
              meeting
                ? { meetingSpeakerLabels: value }
                : { livePreview: value },
            )}
        />{:else if helper && !modelUnavailableReason(helper)}<button
          class="button small"
          disabled={locked || checking(helper)}
          onclick={() => speechChoice.use(helper, "helper")}
          >{checking(helper)
            ? "Checking…"
            : `Install · ${formatBytes(helper.diskBytes)}`}</button
        >{:else}<small class="field-help">Not available on this computer</small
        >{/if}
    </SettingRow>
  </section>
  {#if changes.length}<div class="list-footer reset-row">
      <span
        >Custom choices in {changes
          .map(
            (c) =>
              ({
                asr: "dictation speech",
                cleanup: "Cleanup",
                notes: "Notes",
                meetingSpeech: "meeting speech",
              })[c.role],
          )
          .join(", ")}</span
      ><button
        class="text-action"
        disabled={profiles.applyLocked || !!speechChoice.pending}
        onclick={() => (reset = true)}>Back to recommended setup…</button
      >
    </div>{/if}
  {#if profiles.failure}<p role="alert">{profiles.failure.message}</p>{/if}
  {#if profiles.busy}<p role="status">Preparing the recommended setup…</p>{/if}
</div>

{#if force}<Sheet title={force.name} onclose={() => (force = null)}
    ><p class="warning">Not recommended here</p>
    <p>
      This model is outside the tested choices for this computer. It may use
      more memory, take longer or have unmeasured accuracy.
    </p>
    <p>{memoryObservation(force, "ram")}</p>
    <p>{memoryObservation(force, "vram")}</p>
    <p>Wait after speech: {waitText(force.id, mac)}.</p>
    <div class="sheet-actions">
      <button class="button" onclick={() => (force = null)}>Cancel</button
      ><button
        class="button"
        disabled={locked}
        onclick={() => {
          const model = force;
          force = null;
          if (model)
            void speechChoice.use(model, meeting ? "meeting" : "dictation");
        }}>Use anyway</button
      >
    </div></Sheet
  >{/if}
{#if diskFailure}<Sheet
    title="Not enough disk space"
    onclose={() => (diskDismissed = diskFailure?.message ?? "")}
    ><p>{diskFailure.message}</p>
    <p>
      Download: {formatBytes(
        models.find((model) => model.id === diskFailure.id)?.diskBytes ?? null,
      )}. Choose a folder with more free space, then retry.
    </p>
    <div class="sheet-actions">
      <button
        class="button"
        onclick={() => (diskDismissed = diskFailure.message)}>Cancel</button
      ><button
        class="button"
        onclick={() => {
          diskDismissed = diskFailure.message;
          void changeFolder();
        }}>Change folder</button
      >
    </div></Sheet
  >{/if}
{#if reset}<RecommendedSetup onclose={() => (reset = false)} />{/if}
{#if compare}<CompareModels
    models={runnable}
    {mac}
    {current}
    {recommended}
    {hardwareText}
    onclose={() => (compare = false)}
  />{/if}

<style>
  .speech-screen {
    width: 100%;
  }
  .list-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 20px;
    margin: -4px 4px 18px;
  }
  .list-actions .text-action {
    font-size: 14px;
  }
  .row-remove {
    flex: none;
    font-size: 13px;
    line-height: 1.3;
    color: var(--soft-ink);
    white-space: nowrap;
    padding: 4px;
    border-radius: 5px;
  }
  .row-remove:hover:not(:disabled) {
    color: var(--danger);
  }
  .row-remove:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
    color: var(--danger);
  }
  .permission {
    font-size: 14px;
    margin: 0 0 14px;
  }
  .permission button {
    margin-left: 12px;
  }
  .sheet-actions {
    display: flex;
    justify-content: flex-end;
    gap: 12px;
    margin-top: 22px;
  }
  .warning {
    color: var(--danger);
  }
</style>
