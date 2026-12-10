<script lang="ts">
  import { recognitionProgressLabel } from "./lib/recognition-progress";
  import { onMount, tick } from "svelte";
  import DictationTab from "./views/DictationTab.svelte";
  import CleanupScreen from "./views/CleanupScreen.svelte";
  import OpenRouterSheet from "./components/quiet/OpenRouterSheet.svelte";
  import { openRouter } from "./lib/openrouter.svelte";
  import InputScreen from "./views/InputScreen.svelte";
  import OutputScreen from "./views/OutputScreen.svelte";
  import TrustScreen from "./views/TrustScreen.svelte";
  import Vocabulary from "./views/Vocabulary.svelte";
  import MeetingsTab from "./views/MeetingsTab.svelte";
  import MeetingNotesScreen from "./views/MeetingNotesScreen.svelte";
  import ReportView from "./views/Report.svelte";
  import {
    shouldShowCrash,
    crashHeading,
    type PendingCrash,
  } from "./lib/reports";
  import SpeechScreen from "./views/SpeechScreen.svelte";
  import Settings from "./views/Settings.svelte";
  import Onboarding from "./views/Onboarding.svelte";
  import Terms from "./views/Terms.svelte";
  import { needsTermsAcceptance } from "./lib/terms";
  import Icon from "./components/Icon.svelte";
  import Confirmation from "./components/Confirmation.svelte";
  import DownloadConsent from "./components/DownloadConsent.svelte";
  import {
    downloadConsent,
    ensureDownloadConsent,
  } from "./lib/download-consent.svelte";
  import ModelDownload from "./components/ModelDownload.svelte";
  import BrandMark from "./brand/BrandMark.svelte";
  import { paperScroll } from "./lib/paper-scroll";
  import ErrorBanner from "./components/ErrorBanner.svelte";
  import ModelUpdateNotice from "./components/ModelUpdateNotice.svelte";
  import Rail from "./components/Rail.svelte";
  import PageTurnOverlay from "./components/quiet/PageTurnOverlay.svelte";
  import Sheet from "./components/quiet/Sheet.svelte";
  import PageHeader from "./components/quiet/PageHeader.svelte";
  import UpdateSheet from "./components/quiet/UpdateSheet.svelte";
  import WhatsNewSheet from "./components/quiet/WhatsNewSheet.svelte";
  import { whatsNew } from "./lib/whats-new.svelte";
  import {
    createRouter,
    resolveRoute,
    backRoute,
    railTab,
    routeTitle,
    sameRoute,
    tabs as railTabs,
    type Route,
    type RouteTarget,
    type StageOrigin,
  } from "./lib/route.svelte";
  import type { ErrorAction } from "./lib/errors";
  import ScreenTab from "./components/ScreenTab.svelte";
  import PermissionHelper from "./components/PermissionHelper.svelte";
  import { listen } from "@tauri-apps/api/event";
  import WindowControls from "./components/WindowControls.svelte";
  import CursorIndicator from "./components/CursorIndicator.svelte";
  import { app, STATUS_NOTICE_MS } from "./lib/app.svelte";
  import { call } from "./lib/api";
  import {
    disposePaperSounds,
    playPaperSound,
    preparePaperSounds,
    setCaptureActive,
    setPaperSoundsEnabled,
    setSuppressionCheck,
  } from "./lib/paper-sounds";
  import { errorMessage } from "./lib/protocol";
  import {
    controlWindow,
    draggableHeader,
    watchWindowMaximized,
    type WindowAction,
  } from "./lib/window";
  import {
    checking,
    installed,
    installing,
    type ModelEntry,
    type ModelsTarget,
  } from "./lib/model-library";
  import { library } from "./lib/model-library.svelte";
  import { defaultMeetingModel } from "./lib/meeting-models";
  import { ai } from "./lib/ai.svelte";
  let dictationReviewSession = $state<number | null>(null);
  // Status notices clear themselves; errors stay until acted on.
  $effect(() => {
    const shown = app.notice;
    if (!shown) return;
    const timer = setTimeout(() => {
      if (app.notice === shown) app.notice = "";
    }, STATUS_NOTICE_MS);
    return () => clearTimeout(timer);
  });
  const query = new URLSearchParams(window.location.search);
  const initialThemeParam = query.get("theme");
  if (initialThemeParam === "slate" || initialThemeParam === "fog") {
    app.snapshot.settings.theme = initialThemeParam;
  }
  const syncTest = query.get("flavor") === "synctest";
  const overlay = query.get("view") === "overlay";
  const cursor = query.get("view") === "cursor";
  // macOS permission helper floating beside System Settings.
  const helper = query.get("view") === "permission";
  let maximized = $state(false);
  let closing = false;
  let onboardingMode = $state<"first-run" | "tour" | null>(null);
  let setupChecked = $state(!app.native);
  let mainWindowRevealed = false;
  let reportCrash = $state<PendingCrash | null>(null);
  let shownCrashId = $state<string | null>(null);
  type TurnDirection = "none" | "forward" | "back" | "down" | "up";
  let turnDirection = $state<TurnDirection>("none");
  let pageFrame = $state<HTMLDivElement>();
  let pageTurn = $state<ReturnType<typeof PageTurnOverlay>>();

  function routeDepth(target: Route): number {
    if (target.stage) return target.from ? 2 : 1;
    return 0;
  }

  function computeTurnDirection(from: Route, to: Route): TurnDirection {
    if (sameRoute(from, to)) return "none";
    if (sameRoute(to, backRoute(from))) return "back";
    const fromDepth = routeDepth(from);
    const toDepth = routeDepth(to);
    if (toDepth > fromDepth) return "forward";
    if (toDepth < fromDepth) return "back";
    const fromTab = railTabs.findIndex((item) => item.id === railTab(from));
    const toTab = railTabs.findIndex((item) => item.id === railTab(to));
    if (fromTab >= 0 && toTab >= 0 && fromTab !== toTab) {
      return toTab > fromTab ? "down" : "up";
    }
    return "forward";
  }

  const captureSuppressing = $derived(
    app.snapshot.meetingRecording ||
      app.snapshot.state === "loading" ||
      app.snapshot.state === "listening" ||
      app.busy("dictation-start") ||
      app.busy("meeting-record"),
  );
  $effect(() => {
    setPaperSoundsEnabled(
      !overlay && !cursor && !helper && app.snapshot.settings.uiSounds,
    );
  });
  $effect(() => {
    setCaptureActive(captureSuppressing);
  });
  let lastSoundDictationRev = app.dictationRevision;
  $effect(() => {
    const rev = app.dictationRevision;
    if (rev !== lastSoundDictationRev) {
      lastSoundDictationRev = rev;
      if (!overlay && !cursor && !helper && !captureSuppressing) {
        playPaperSound("ink-press");
      }
    }
  });

  function unlockSounds(event: Event): void {
    if (!event.isTrusted || overlay || cursor || helper) return;
    preparePaperSounds();
  }

  function handlePaperTap(event: MouseEvent): void {
    if (!event.isTrusted || overlay || cursor || helper) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const interactive = target.closest<HTMLElement>(
      'button:not(:disabled), a[href], [role="button"]:not([aria-disabled="true"]), summary',
    );
    if (!interactive) return;
    // Skip controls that emit their own dedicated sound (rail, segments, switches,
    // disclosures, sheet/picker triggers & options, window close/minimize, capture start).
    if (
      interactive.closest(
        ".rail-item, .seg-btn, .switch, .disclosure-summary, .picker-well, .picker-options, .window-button, .record-button",
      ) ||
      interactive.getAttribute("aria-label") === "Close sheet"
    ) {
      return;
    }
    playPaperSound("paper-tap");
  }

  function revealWindowAfterPaint(): void {
    if (!app.native || overlay || cursor || helper || mainWindowRevealed)
      return;
    mainWindowRevealed = true;
    const fontsReady = document.fonts?.ready ?? Promise.resolve();
    const fontCap = new Promise<void>((resolve) => setTimeout(resolve, 120));
    void Promise.race([fontsReady, fontCap]).then(() => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          void call("reveal_main_window").catch(() => {});
        });
      });
    });
  }
  const termsRequired = $derived(
    app.native && app.ready && needsTermsAcceptance(app.snapshot.settings),
  );
  const router = createRouter(
    syncTest
      ? { tab: "settings", stage: "sync" }
      : (resolveRoute(query.get("page")) ?? { tab: "dictation" }),
    beforeNavigate,
  );
  const route = $derived(
    router.current.tab === "settings" &&
      router.current.stage === "sync" &&
      !app.snapshot.capabilities.sync
      ? { tab: "settings" as const }
      : router.current,
  );
  const pageRoute = $derived(route.sheet ? backRoute(route) : route);
  const parentTitle = $derived(routeTitle(backRoute(pageRoute)));
  const pageKey = $derived(`${pageRoute.tab}:${pageRoute.stage ?? ""}`);
  const scrollPositions = new Map<string, number>();
  let cancelScrollRestore: (() => void) | null = null;
  function stopScrollRestore(): void {
    cancelScrollRestore?.();
    cancelScrollRestore = null;
  }
  function scheduleScrollRestore(content: HTMLElement, target: number): void {
    stopScrollRestore();
    if (target <= 0) {
      content.scrollTo({ top: 0 });
      return;
    }
    const apply = () => {
      content.scrollTo({ top: target });
      return (
        content.scrollHeight - content.clientHeight >= target - 1 &&
        content.scrollTop >= target - 2
      );
    };
    if (apply()) return;
    const flow = content.firstElementChild ?? content;
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
      content.removeEventListener("wheel", stop);
      content.removeEventListener("pointerdown", stop);
      content.removeEventListener("keydown", stop);
      if (cancelScrollRestore === stop) cancelScrollRestore = null;
    };
    const observer = new ResizeObserver(() => {
      if (apply()) stop();
    });
    observer.observe(flow);
    content.addEventListener("wheel", stop, { passive: true });
    content.addEventListener("pointerdown", stop, { passive: true });
    content.addEventListener("keydown", stop);
    const timer = window.setTimeout(stop, 1200);
    cancelScrollRestore = stop;
  }
  $effect(() => {
    if (
      shouldShowCrash(
        app.pendingCrash,
        setupChecked,
        onboardingMode !== null,
        termsRequired,
      ) &&
      app.pendingCrash &&
      shownCrashId !== app.pendingCrash.id
    ) {
      shownCrashId = app.pendingCrash.id;
      const crash = app.pendingCrash;
      void navigate("report").then((arrived) => {
        if (arrived) reportCrash = crash;
      });
    }
  });
  // After an update, What's new takes the place the crash notice used to,
  // once, after setup and terms. A real crash report still comes first.
  let whatsNewShown = false;
  $effect(() => {
    if (
      !whatsNewShown &&
      whatsNew.state.pending &&
      setupChecked &&
      onboardingMode === null &&
      !termsRequired &&
      !app.pendingCrash &&
      !overlay &&
      !cursor &&
      !helper
    ) {
      whatsNewShown = true;
      whatsNew.showInstalled();
    }
  });
  let dismissedError = $state("");
  const error = $derived(
    app.error ||
      (app.snapshot.error === dismissedError ? "" : app.snapshot.error || ""),
  );
  const statusText = $derived(
    !app.native
      ? "Browser preview"
      : !app.ready &&
          app.snapshot.state === "idle" &&
          !app.snapshot.meetingRecording
        ? ""
        : app.snapshot.meetingRecording
          ? "Meeting recording"
          : (recognitionProgressLabel(app.snapshot) ??
            {
              idle: "Idle",
              loading: "Preparing…",
              listening: "Listening",
              finishing: "Finishing…",
              cleaning: "Cleaning up text…",
              error: "Needs attention",
            }[app.snapshot.state]),
  );
  const listening = $derived(
    ["loading", "listening"].includes(app.snapshot.state) ||
      app.snapshot.meetingRecording,
  );

  onMount(() => {
    let disposed = false;
    if (!overlay && !cursor && !helper) {
      setSuppressionCheck(
        () =>
          app.snapshot.meetingRecording ||
          app.snapshot.state === "loading" ||
          app.snapshot.state === "listening" ||
          app.busy("dictation-start") ||
          app.busy("meeting-record"),
      );
    }
    let cleanup: (() => void) | undefined;
    let cleanupWindow: (() => void) | undefined;
    let cleanupNavigation: (() => void) | undefined;
    if (app.native && !overlay && !cursor && !helper) {
      void listen<string>("navigate-page", ({ payload }) => {
        if (resolveRoute(payload)) void navigate(payload);
      }).then((unlisten) => {
        if (disposed) unlisten();
        else cleanupNavigation = unlisten;
      });
    }
    const isMainWindow = app.native && !overlay && !cursor && !helper;
    const initPromise = app.initialize();
    const onboardingPromise = isMainWindow
      ? call("begin_onboarding")
          .then((needed) => ({ ok: true as const, needed }))
          .catch((failure: unknown) => ({ ok: false as const, failure }))
      : Promise.resolve({ ok: true as const, needed: false });
    const crashPromise = isMainWindow
      ? app
          .checkPendingCrash()
          .then(() => ({ ok: true as const }))
          .catch((failure: unknown) => ({ ok: false as const, failure }))
      : Promise.resolve({ ok: true as const });

    void Promise.all([initPromise, onboardingPromise, crashPromise]).then(
      ([unlisten, onboardingResult, crashResult]) => {
        if (disposed) {
          unlisten();
          return;
        }
        cleanup = unlisten;
        if (isMainWindow && app.ready) {
          if (onboardingResult.ok) {
            if (onboardingResult.needed) onboardingMode = "first-run";
          } else {
            app.error = errorMessage(onboardingResult.failure);
            if (app.snapshot.settings.setupProfile === null)
              onboardingMode = "first-run";
          }
          if (!crashResult.ok) {
            app.error = errorMessage(crashResult.failure);
          }
        }
        setupChecked = true;
        revealWindowAfterPaint();
        if (isMainWindow && app.ready) {
          void whatsNew.check().catch(() => {
            // What's new is a courtesy; the app works without it.
          });
        }
      },
    );
    if (!overlay && !cursor && !helper) {
      void watchWindowMaximized(
        (value) => {
          maximized = value;
        },
        (error) => {
          app.error = errorMessage(error);
        },
      )
        .then((unlisten) => {
          if (disposed) unlisten();
          else cleanupWindow = unlisten;
        })
        .catch((error: unknown) => {
          app.error = errorMessage(error);
        });
    }
    if (!app.native) {
      if (query.get("theme") === "slate") app.snapshot.settings.theme = "slate";
      if (query.get("material") === "off")
        app.snapshot.settings.material = false;
    }
    return () => {
      disposed = true;
      stopScrollRestore();
      releaseGlobalLibrary?.();
      releaseGlobalLibrary = null;
      cleanup?.();
      cleanupWindow?.();
      cleanupNavigation?.();
      if (!overlay && !cursor && !helper) disposePaperSounds();
    };
  });
  async function beforeNavigate(): Promise<boolean> {
    if (onboardingMode || termsRequired) return false;
    if (
      app.dirty &&
      !(await app.confirm(
        "Leave these changes?",
        "This page has changes that have not been saved.",
      ))
    )
      return false;
    if (route.sheet === "report" && reportCrash) {
      try {
        await app.dismissPendingCrash();
      } catch (failure: unknown) {
        app.error = errorMessage(failure);
        return false;
      }
    }
    return true;
  }
  async function navigate(next: RouteTarget | string): Promise<boolean> {
    const resolved = resolveRoute(next);
    if (resolved && sameRoute(resolved, route)) return true;
    const nextUnderlying = resolved
      ? resolved.sheet
        ? backRoute(resolved)
        : resolved
      : null;
    const sameUnderlyingPage =
      !!nextUnderlying && sameRoute(nextUnderlying, pageRoute);
    const previousPage = pageRoute;
    const previousKey = pageKey;
    const contentBefore = document.querySelector<HTMLElement>(".page-content");
    if (!sameUnderlyingPage && contentBefore) {
      scrollPositions.set(previousKey, contentBefore.scrollTop);
    }
    const returningBack =
      !!nextUnderlying && sameRoute(nextUnderlying, backRoute(pageRoute));
    const nextDirection =
      !sameUnderlyingPage && nextUnderlying
        ? computeTurnDirection(previousPage, nextUnderlying)
        : "none";
    if (!sameUnderlyingPage && nextDirection !== "none" && pageFrame) {
      pageTurn?.captureBeforeNavigate(pageFrame);
    }
    if (!(await router.go(next))) {
      pageTurn?.cancelTurn();
      return false;
    }
    if (!sameUnderlyingPage && nextDirection !== "none") {
      turnDirection = nextDirection;
      if (nextDirection === "forward" || nextDirection === "back") {
        playPaperSound("page-turn", { direction: nextDirection });
      }
    }
    reportCrash = null;
    dictationReviewSession = null;
    app.error = "";
    app.notice = "";
    dismissedError = "";
    await tick();
    if (!sameUnderlyingPage) {
      const content = document.querySelector<HTMLElement>(".page-content");
      const restored = returningBack ? (scrollPositions.get(pageKey) ?? 0) : 0;
      if (content) {
        if (returningBack && restored > 0) {
          scheduleScrollRestore(content, restored);
        } else {
          stopScrollRestore();
          content.scrollTo({ top: 0 });
        }
        const deepLinkedInput =
          pageRoute.tab === "dictation" &&
          pageRoute.stage === "input" &&
          (pageRoute.item === "microphone" || pageRoute.item === "shortcuts");
        if (!route.sheet && !deepLinkedInput) {
          content.focus({ preventScroll: true });
        }
      }
      if (nextDirection !== "none" && pageFrame) {
        await pageTurn?.playTurn(
          pageFrame,
          nextDirection === "down"
            ? "tab-down"
            : nextDirection === "up"
              ? "tab-up"
              : nextDirection,
        );
      }
    }
    return true;
  }
  async function manageModels(target: ModelsTarget): Promise<void> {
    const origin: StageOrigin | undefined =
      pageRoute.tab === "settings" && pageRoute.stage === "disk"
        ? "settings-disk"
        : pageRoute.tab === "settings" &&
            (pageRoute.stage === "dictation" || pageRoute.stage === "meetings")
          ? "settings-group"
          : route.from;
    if (target === "punctuation" || target === "disk")
      await navigate({ tab: "settings", stage: "disk" });
    else if (target === "notes")
      await navigate({ tab: "meetings", stage: "notes", from: origin });
    else if (target === "meeting" || target === "speakers")
      await navigate({ tab: "meetings", stage: "speech", from: origin });
    else
      await navigate({
        tab: "dictation",
        stage:
          target === "cleanup"
            ? "cleanup"
            : target === "dictationAudio"
              ? "output"
              : "speech",
        from: origin,
      });
  }
  async function reviewMicrophoneTest(resultSessionId: number): Promise<void> {
    if (await navigate("dictation")) dictationReviewSession = resultSessionId;
  }
  let globalDownloadId = $state<string | null>(null);
  let releaseGlobalLibrary: (() => void) | null = null;
  const globalDownloadModel = $derived.by((): ModelEntry | undefined => {
    if (!globalDownloadId) return undefined;
    const entry = library.data?.models.find((m) => m.id === globalDownloadId);
    if (!entry) return undefined;
    return installing(entry) ||
      checking(entry) ||
      !!entry.error ||
      ["cancelled", "canceled", "failed"].includes(entry.state)
      ? entry
      : undefined;
  });
  $effect(() => {
    if (!globalDownloadId) return;
    const entry = library.data?.models.find((m) => m.id === globalDownloadId);
    if (entry && installed(entry) && !installing(entry) && !checking(entry)) {
      const doneName = entry.name;
      globalDownloadId = null;
      releaseGlobalLibrary?.();
      releaseGlobalLibrary = null;
      app.error = "";
      dismissedError = app.snapshot.error || "";
      app.notice = `${doneName} downloaded and ready.`;
    }
  });
  async function startGlobalModelDownload(
    id: string,
    fallbackRoute: RouteTarget,
  ): Promise<void> {
    if (!app.native) {
      await navigate(fallbackRoute);
      return;
    }
    if (
      app.busy("model-install") ||
      app.snapshot.meetingRecording ||
      !["idle", "error"].includes(app.snapshot.state)
    ) {
      await navigate(fallbackRoute);
      return;
    }
    if (!releaseGlobalLibrary) releaseGlobalLibrary = library.acquire();
    if (!library.data) await library.refresh();
    const entry = library.data?.models.find((model) => model.id === id);
    if (!entry || installed(entry) || !entry.installable) {
      releaseGlobalLibrary?.();
      releaseGlobalLibrary = null;
      await navigate(fallbackRoute);
      return;
    }
    if (library.data?.models.some((m) => installing(m) || checking(m))) {
      globalDownloadId =
        library.data.models.find((m) => installing(m) || checking(m))?.id ??
        null;
      return;
    }
    if (!(await ensureDownloadConsent([entry.id]))) {
      releaseGlobalLibrary?.();
      releaseGlobalLibrary = null;
      return;
    }
    globalDownloadId = entry.id;
    app.error = "";
    dismissedError = app.snapshot.error || "";
    await app.perform("model-install", async () => {
      library.downloadId = entry.id;
      library.apply(await call("start_model_install", { id: entry.id }));
    });
  }
  async function errorAction(action: ErrorAction): Promise<void> {
    if (action === "copy-text") {
      await app.copy(!app.snapshot.interimText && !app.snapshot.outputText);
      return;
    }
    if (action === "retry") {
      await app.initialize();
      return;
    }
    if (action === "restart") {
      app.notice =
        app.snapshot.capabilities.platform === "macos"
          ? "Quit SonoJot from its menu bar, then open it again."
          : "Quit SonoJot from its tray menu, then open it again.";
      return;
    }
    if (action === "connect-openrouter") {
      openRouter.open("notes");
      return;
    }
    if (action === "download-notes-model") {
      const targetId = app.snapshot.settings.notesModel;
      if (targetId === "openrouter") {
        openRouter.open("notes");
        return;
      }
      await startGlobalModelDownload(targetId, {
        tab: "meetings",
        stage: "notes",
      });
      return;
    }
    if (action === "download-speech-model") {
      const inMeetings = pageRoute.tab === "meetings";
      const targetId = inMeetings
        ? defaultMeetingModel(app.snapshot.settings, ai.data)
        : app.snapshot.settings.asrModel;
      if (targetId === "openrouter") {
        openRouter.open("meeting");
        return;
      }
      await startGlobalModelDownload(targetId, {
        tab: inMeetings ? "meetings" : "dictation",
        stage: "speech",
      });
      return;
    }
    if (action === "download-diarization-model") {
      await startGlobalModelDownload("nemotron-3-diarization", {
        tab: "meetings",
        stage: "speech",
      });
      return;
    }
    if (action === "install-media") {
      if (!app.native) {
        await navigate({ tab: "settings", stage: "disk" });
        return;
      }
      await app.perform("install-media", async () => {
        if (!(await ensureDownloadConsent(["ffmpeg"]))) return;
        await call("install_media_support");
        app.error = "";
        dismissedError = app.snapshot.error || "";
        app.notice = "Media converter installed. Import the recording again.";
      });
      return;
    }
    if (action === "converter" || action === "open-disk") {
      await navigate({ tab: "settings", stage: "disk" });
      return;
    }
    if (action === "open-notes") {
      await navigate({ tab: "meetings", stage: "notes" });
      return;
    }
    if (action === "open-speech") {
      await navigate({
        tab: pageRoute.tab === "meetings" ? "meetings" : "dictation",
        stage: "speech",
      });
      return;
    }
    if (action === "open-cleanup") {
      await navigate({ tab: "dictation", stage: "cleanup" });
      return;
    }
    await navigate(action);
  }
  function keyboard(event: KeyboardEvent): void {
    if (overlay || helper) return;
    if (
      event.defaultPrevented ||
      app.confirmation ||
      document.querySelector("dialog[open]")
    )
      return;
    if (event.key === "Escape" && app.snapshot.state === "cleaning") {
      event.preventDefault();
      void app.dictation("stop-cleanup");
      return;
    }
    if (
      event.key === "Escape" &&
      ["loading", "listening", "finishing"].includes(app.snapshot.state)
    ) {
      event.preventDefault();
      void app.dictation("cancel");
    }
  }
  function beforeUnload(event: BeforeUnloadEvent): void {
    if (app.dirty && !closing) event.preventDefault();
  }
  async function windowAction(action: WindowAction): Promise<void> {
    if (
      action === "close" &&
      app.dirty &&
      !(await app.confirm(
        "Close without saving?",
        "This page has changes that have not been saved.",
        "Close without saving",
      ))
    )
      return;
    await app.perform("window", async () => {
      closing = action === "close";
      try {
        if (closing && route.sheet === "report" && reportCrash)
          await app.dismissPendingCrash();
        await controlWindow(action);
      } catch (error: unknown) {
        closing = false;
        throw error;
      }
    });
  }
</script>

<svelte:window
  onkeydown={(event) => {
    unlockSounds(event);
    keyboard(event);
  }}
  onpointerdown={unlockSounds}
  onclick={handlePaperTap}
  onbeforeunload={beforeUnload}
/>
<svelte:head
  ><title
    >{helper ? "Permission helper" : overlay ? "Recording" : routeTitle(route)} ·
    SonoJot</title
  ></svelte:head
>

{#if cursor}
  <CursorIndicator />
{:else}<div
    class="studio type-material"
    class:overlay={overlay || helper}
    data-theme={app.snapshot.settings.theme}
    data-material={app.snapshot.settings.material ? "on" : "off"}
  >
    {#if overlay}
      <ScreenTab />
    {:else if helper}
      <PermissionHelper />
    {:else}
      {#if !onboardingMode}<a class="skip-link" href="#page-content"
          >Skip to page</a
        >{/if}
      <div class="stock sheet">
        <header
          class="sheet-head"
          use:draggableHeader={{
            onMaximize: () => {
              void windowAction("toggleMaximize");
            },
            onError: (error) => {
              app.error = errorMessage(error);
            },
          }}
        >
          <div class="brand">
            <BrandMark variant="lockup" />
            {#if syncTest}<span data-text-surface="flat">Sync Test</span>{/if}
          </div>
          <div class="header-end">
            {#if statusText}<div class="folio">
                <span class="connection-status" data-text-surface="flat"
                  ><span class="status-dot" class:recording={listening}
                  ></span>{statusText}</span
                >
              </div>{/if}
            <WindowControls
              {maximized}
              disabled={!app.native || app.busy("window")}
              onaction={windowAction}
            />
          </div>
        </header>
        {#if onboardingMode}
          <Onboarding
            mode={onboardingMode}
            onfinish={() => {
              onboardingMode = null;
              void navigate("dictation");
            }}
          />
        {:else if termsRequired}
          <Terms onclose={() => windowAction("close")} />
        {:else}<div class="sheet-body">
            <Rail {route} onnavigate={navigate} />
            <div class="stock mounted page-frame" bind:this={pageFrame}>
              <main
                id="page-content"
                class="page-content"
                tabindex="-1"
                use:paperScroll
              >
                <div class="page-flow">
                  <div class="page-notices">
                    {#if error}<ErrorBanner
                        {error}
                        canCopyText={app.snapshot.resultSessionId !== null &&
                          !!(
                            app.snapshot.interimText ||
                            app.snapshot.outputText ||
                            app.snapshot.originalText
                          )}
                        onaction={errorAction}
                        ondismiss={() => {
                          dismissedError = app.snapshot.error || "";
                          app.error = "";
                        }}
                      />{/if}
                    {#if globalDownloadModel}<ModelDownload
                        model={globalDownloadModel}
                        pending={app.busy("model-install") ||
                          app.busy("model-cancel")}
                        retryDisabled={app.busy("model-install") ||
                          app.snapshot.meetingRecording ||
                          !["idle", "error"].includes(app.snapshot.state)}
                        onretry={async (model) => {
                          await startGlobalModelDownload(model.id, {
                            tab: "settings",
                            stage: "disk",
                          });
                        }}
                        oncancel={async (model) => {
                          await app.perform("model-cancel", async () =>
                            library.apply(
                              await call("cancel_model_install", {
                                id: model.id,
                              }),
                            ),
                          );
                        }}
                      />{/if}
                    {#if app.notice}<div class="notice" role="status">
                        <span>{app.notice}</span><button
                          class="icon-button"
                          aria-label="Dismiss notification"
                          title="Dismiss notification"
                          data-help="Dismiss notification"
                          onclick={() => {
                            app.notice = "";
                          }}><Icon name="close" size={18} /></button
                        >
                      </div>{/if}
                    {#if !app.native}<div class="preview-notice">
                        <strong>Browser preview</strong><span
                          data-text-surface="flat"
                          >Explore the interface. Recording, files and saved
                          settings require the desktop app.</span
                        >
                      </div>{/if}
                  </div>
                  {#if app.native && (!setupChecked || !app.ready)}
                    <div class="boot-calm" aria-busy="true"></div>
                  {:else}
                    {#key pageKey}
                      <div class="page-view" data-turn={turnDirection}>
                        {#if (pageRoute.stage || pageRoute.from) && !(pageRoute.tab === "settings" && pageRoute.stage === "disk")}
                          <PageHeader
                            title={routeTitle(pageRoute)}
                            back={{
                              label: parentTitle,
                              onclick: () =>
                                void navigate(backRoute(pageRoute)),
                            }}
                          />
                        {/if}
                        {#if pageRoute.tab === "settings"}<Settings
                            route={pageRoute}
                            onnavigate={navigate}
                            onback={() => void navigate(backRoute(pageRoute))}
                            {parentTitle}
                            ontour={() => {
                              onboardingMode = "tour";
                            }}
                          />
                        {:else if pageRoute.tab === "dictation" && pageRoute.stage === "input"}<InputScreen
                            item={pageRoute.item}
                            onreview={reviewMicrophoneTest}
                          />
                        {:else if pageRoute.tab === "dictation" && pageRoute.stage === "output"}<OutputScreen
                          />
                        {:else if pageRoute.tab === "dictation" && pageRoute.stage === "trust"}<TrustScreen
                          />
                        {:else if pageRoute.tab === "dictation" && pageRoute.stage === "cleanup"}<CleanupScreen
                            onmanage={manageModels}
                          />
                        {:else if (pageRoute.tab === "dictation" || pageRoute.tab === "meetings") && pageRoute.stage === "speech"}<SpeechScreen
                            meeting={pageRoute.tab === "meetings"}
                            onmanage={manageModels}
                          />
                        {:else if pageRoute.tab === "meetings" && pageRoute.stage === "notes"}<MeetingNotesScreen
                            onmanage={manageModels}
                          />
                        {:else if pageRoute.tab === "dictation"}<DictationTab
                            onnavigate={navigate}
                            reviewSessionId={dictationReviewSession}
                          />{:else if pageRoute.tab === "words"}<Vocabulary
                            onmanage={manageModels}
                          />{:else if pageRoute.tab === "meetings"}<MeetingsTab
                            onnavigate={navigate}
                            onmanage={manageModels}
                            onerroraction={errorAction}
                          />{/if}
                      </div>
                    {/key}
                  {/if}
                </div>
              </main>
              <PageTurnOverlay bind:this={pageTurn} />
            </div>
          </div>{/if}
      </div>
    {/if}
    {#if route.sheet === "report" && (!app.native || setupChecked) && !termsRequired && !overlay && !helper && !onboardingMode}
      <Sheet
        title={reportCrash
          ? crashHeading(reportCrash.reason)
          : "Report a problem"}
        onclose={() => void navigate(backRoute(route))}
      >
        {#key reportCrash?.id ?? "bug"}<ReportView
            embedded
            crash={reportCrash}
            onclose={async () => {
              await navigate(backRoute(route));
            }}
          />{/key}
      </Sheet>
    {/if}
    {#if openRouter.request}{#key openRouter.request.role}<OpenRouterSheet
        />{/key}{/if}
    {#if app.confirmation}<Confirmation />{/if}
    {#if downloadConsent.groups.length}<DownloadConsent />{/if}
    {#if route.sheet === "update" && !overlay && !helper}
      <UpdateSheet onclose={() => void navigate(backRoute(route))} />
    {/if}
    {#if whatsNew.mode && !overlay && !helper}<WhatsNewSheet />{/if}
    {#if app.native && app.ready && setupChecked && !onboardingMode && !termsRequired && !overlay && !cursor && !helper && route.stage !== "disk"}
      <ModelUpdateNotice />
    {/if}
  </div>
{/if}
