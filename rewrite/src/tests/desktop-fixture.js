// This host exists only in the test bundle. It does not record audio or write files.
import { readFileSync } from "node:fs";
const downloadConsentCatalog = JSON.parse(
  readFileSync(
    new URL("../../legal/download-consent.json", import.meta.url),
    "utf8",
  ),
);
export const proofreaderCatalog = [
  ...[
    ["anthropic/claude-opus-5.5", "Claude Opus 5.5"],
    ["anthropic/claude-sonnet-5.5", "Claude Sonnet 5.5"],
    ["anthropic/claude-haiku-5.5", "Claude Haiku 5.5"],
  ].map(([id, name]) => ({
    id,
    name,
    contextLength: 32000,
    promptPrice: "0.000001",
    completionPrice: "0.000002",
    inputModalities: ["text"],
    supportedParameters: ["reasoning", "temperature"],
    trainingRequired: false,
  })),
  {
    id: "openai/gpt-6-luna",
    name: "GPT-6 Luna",
    contextLength: 32000,
    promptPrice: "0.000001",
    completionPrice: "0.000002",
    inputModalities: ["text"],
    supportedParameters: ["reasoning", "temperature"],
    trainingRequired: false,
  },
  {
    id: "mock/proofreader",
    name: "Another proofreading model",
    contextLength: 32000,
    promptPrice: "0.000001",
    completionPrice: "0.000002",
    inputModalities: ["text"],
    supportedParameters: ["temperature"],
    trainingRequired: false,
  },
  {
    id: "meta/muse-spark-1.3-contributor",
    name: "Muse Spark Contributor",
    contextLength: 32000,
    promptPrice: "0.000001",
    completionPrice: "0.000002",
    inputModalities: ["text"],
    supportedParameters: [],
    trainingRequired: true,
  },
  {
    id: "mock/another-training-model",
    name: "Another training model",
    contextLength: 32000,
    promptPrice: "0.000001",
    completionPrice: "0.000002",
    inputModalities: ["text"],
    supportedParameters: [],
    trainingRequired: true,
  },
];
export const structuredMeetingTranscript =
  "[0:12] You: Keep 4.6. Do not replace the backup.\n\n[0:31] Other speakers: I will check the release notes.\n\n[1:02:03] You: We can ship after the review.";

// Fixed Mac scenarios from profiles.rs; this fixture does not detect hardware
// or evaluate recommendation policy. Availability and free memory are simulated.
export function macProfileFixture(ramGiB = 16) {
  if (![8, 16, 24, 32].includes(ramGiB))
    throw new Error("Choose an 8, 16, 24 or 32 GiB Mac fixture.");
  const MiB = 2 ** 20;
  const GiB = 2 ** 30;
  const small = "whisper-small-metal";
  const q8 = "qwen3-asr-1.7b-q8-metal";
  const q4 = "qwen3-asr-1.7b-q4-metal";
  const notesModel = ramGiB < 16 ? "qwen3.5-2b" : "qwen3.5-4b";
  const apple =
    "Apple Silicon shares memory between speech and the rest of the app.";
  // Dictation (speech + punctuation + overhead) fits Qwen Q4 from about 7.9 GiB and Q8 from about 9.2 GiB;
  // Compact Notes fits separately within the 8 GiB unified-memory budget.
  const tight = ramGiB === 8;
  const lightNotesReason =
    "Qwen3.5-2B keeps meeting notes local with a compact 1.28 GB download under Apache-2.0.";
  const selection = (asrModel, steps) => ({
    asrModel,
    cleanupModel: "local-rules",
    notesModel,
    reasons: [
      apple,
      ...(tight ? steps : []),
      ...(tight ? [lightNotesReason] : []),
    ],
  });
  const libraryModels = [
    {
      id: q8,
      name: "Qwen3-ASR 1.7B (Q8 Metal)",
      diskBytes: 2520744288,
      ramMinBytes: 2_800_000_000,
      ramMaxBytes: 3600 * MiB,
      quantization: "Q8_0",
      rss: "2.8",
      workerRss: "2.91",
    },
    {
      id: q4,
      name: "Qwen3-ASR 1.7B (Q4 Metal)",
      diskBytes: 1638144896,
      ramMinBytes: 2_360_000_000,
      ramMaxBytes: 3000 * MiB,
      quantization: "Q4_K_M",
      rss: "2.36",
      workerRss: "2.35",
    },
  ].map(({ rss, workerRss, ...model }) => ({
    ...model,
    kind: "asr",
    roles: ["asr"],
    family: "Qwen3-ASR",
    languages: ["Multilingual"],
    older: false,
    vramMinBytes: 0,
    vramMaxBytes: 0,
    memoryBasis: `Observed on one M1 Pro 16 GiB: ${rss} GB direct-server RSS; later evaluator + worker + server peak RSS ${workerRss} GB. Planning adds headroom. Unified memory is counted once.`,
    evidence:
      "2026-09-28, bundled b10964 Metal, ctx 2048, load-mode none, -ngl 999, explicit English, 12 clips. See evaluation/BENCHMARK-MAC-METAL-2026-09-28.md. Fixture availability.",
    guidance: "Local speech on Apple Silicon.",
    backend: "llama.cpp b10964 Metal",
    compatibility: "Apple Silicon macOS",
    state: "available",
    downloadedBytes: 0,
    totalBytes: model.diskBytes,
    error: null,
    installable: true,
    removable: false,
    usedBy: [],
    revision: "fixture",
    contextTokens: 2048,
  }));
  libraryModels.push({
    id: small,
    name: "Whisper Small · Metal",
    kind: "asr",
    roles: ["asr"],
    family: "Whisper",
    languages: ["Multilingual"],
    older: false,
    diskBytes: 487601967,
    ramMinBytes: 1_000_000_000,
    ramMaxBytes: 2_000_000_000,
    vramMinBytes: 0,
    vramMaxBytes: 0,
    memoryBasis:
      "Provisional unified-memory estimate; no separate VRAM allocation.",
    evidence: "Planning estimate; fixture availability.",
    guidance: "Fast start, least speech memory.",
    backend: "whisper.cpp Metal",
    compatibility: "Apple Silicon macOS",
    state: "installed",
    downloadedBytes: 487601967,
    totalBytes: 487601967,
    error: null,
    installable: true,
    removable: false,
    usedBy: [],
    revision: "fixture",
    quantization: "F16",
    contextTokens: null,
  });
  return {
    settings: {
      setupProfile: null,
      asrModel: small,
      cleanupModel: "local-rules",
      notesModel,
    },
    capabilities: { platform: "macos", autoPaste: true, systemAudio: false },
    hardwareProfile: {
      frontier: {
        dictation: tight ? [small, q4] : [small, q4, q8],
        meetings: tight ? [small, q4] : [small, q4, q8],
        otherLanguages: q4,
      },
      hardware: {
        platform: "macos",
        appleSilicon: true,
        totalRamBytes: ramGiB * GiB,
        physicalCores: 8,
        logicalCores: 8,
        gpuName: null,
        gpuDriverVersion: null,
        gpuComputeCapability: null,
        totalVramBytes: null,
        cudaOk: false,
      },
      recommendations: {
        accurate: selection(tight ? q4 : q8, [
          "Qwen Q4 replaces Q8 because dictation memory would exceed 45% of unified memory.",
        ]),
        balanced: selection(q4, []),
        light: {
          asrModel: small,
          cleanupModel: "local-rules",
          notesModel: "qwen3.5-2b",
          reasons: [
            apple,
            "Whisper Small starts quickly and uses the least speech memory on this Mac.",
            lightNotesReason,
          ],
        },
      },
    },
    libraryHardware: {
      unifiedMemory: true,
      totalRamBytes: ramGiB * GiB,
      availableRamBytes: ramGiB * GiB * 0.75,
      dedicatedVramBytes: null,
      availableVramBytes: null,
    },
    libraryModels,
    modelPatches: {
      "lfm2.5-1.2b": {
        backend: "llama.cpp Metal",
        compatibility: "Apple Silicon macOS",
        ramMinBytes: 1350 * MiB,
        ramMaxBytes: 2150 * MiB,
        vramMinBytes: 0,
        vramMaxBytes: 0,
      },
      "qwen3.5-4b": {
        backend: "llama.cpp Metal",
        compatibility: "Apple Silicon macOS",
        vramMinBytes: 0,
        vramMaxBytes: 0,
      },
      "qwen3.5-2b": {
        backend: "llama.cpp Metal",
        compatibility: "Apple Silicon macOS",
        vramMinBytes: 0,
        vramMaxBytes: 0,
      },
      "qwen3-4b-instruct-2507": {
        backend: "llama.cpp Metal",
        compatibility: "Apple Silicon macOS",
        ramMinBytes: 3500 * MiB,
        ramMaxBytes: 4900 * MiB,
        vramMinBytes: 0,
        vramMaxBytes: 0,
      },
    },
    acceleration: {
      textGpu: {
        available: true,
        backend: "metal",
        devices: ["Apple test GPU"],
        detail: "Fixture: Apple Silicon uses unified memory.",
      },
      speechDetail: "Fixture: local Metal speech.",
    },
  };
}

// October 14 field report: a 16 GB Apple Silicon Mac set up as Balanced on
// 0.27.1, when Balanced meant Whisper Small. 0.28 recommends Qwen Q4 Metal for
// Balanced, which this Mac has not downloaded. Saved settings are unchanged.
export function macDriftFixture() {
  const fixture = macProfileFixture(16);
  return {
    ...fixture,
    settings: {
      ...fixture.settings,
      setupProfile: "balanced",
      asrModel: "whisper-small-metal",
      cleanupModel: "local-rules",
      notesModel: "lfm2.5-1.2b",
    },
  };
}

export async function installDesktopFixture(page, options = {}) {
  await page.addInitScript(
    (options) => {
      window.isTauri = true;
      const handlers = new Map();
      let maximized = false;
      let onboardingRequired =
        options.firstRun ?? options.settings?.setupProfile === null;
      let onboardingProfile = null;
      let microphoneActive = false;
      let permissionAssistantOpen = false;
      // Mock-only microphone permission (AVAuthorizationStatus words):
      // authorized unless a spec sets notDetermined or denied.
      let microphonePermission = options.microphonePermission ?? "authorized";
      let microphoneAssistantOpen = false;
      const modelUpdates = structuredClone(options.modelUpdates ?? []);
      // Mock-only: the user switches SonoJot on under Accessibility.
      window.__testGrantAccessibility = () => {
        options.permissionGranted = true;
        permissionAssistantOpen = false;
      };
      let nextCallback = 1;
      const callbacks = new Map();
      // Deterministic slow native responses, released explicitly by the spec.
      const heldCommands = new Map(
        (options.holdCommands ?? []).map((command) => {
          let release;
          const promise = new Promise((resolve) => {
            release = resolve;
          });
          return [command, { promise, release }];
        }),
      );
      window.__testReleaseCommand = (command) => {
        heldCommands.get(command)?.release();
        heldCommands.delete(command);
      };
      // Mock-only theme wiring: the real app keeps the saved theme, but the
      // isolated fixture applies ?theme=fog|slate so slate captures cannot
      // silently render Fog. Labelled mock behavior, not production logic.
      let initialTheme = "fog";
      try {
        const requested = new URLSearchParams(window.location.search).get(
          "theme",
        );
        if (requested === "fog" || requested === "slate")
          initialTheme = requested;
      } catch {
        initialTheme = "fog";
      }
      const state = {
        localProofreaderAvailable: Boolean(options.localProofreaderAvailable),
        revision: 1,
        meetingsRevision: 1,
        sessionId: null,
        tabVisible: true,
        tabExpanded: false,
        tabTemporary: false,
        canCopyLast: true,
        deliveryNotice: null,
        resultSessionId: 1,
        recognitionCompleteness: "complete",
        recognitionWarnings: [],
        settings: {
          termsAcceptedVersion: options.firstRun ? 0 : 1,
          termsAcceptedAt: options.firstRun ? null : "2026-10-12T12:00:00Z",
          meetingConsentAcknowledged: true,
          componentAcknowledgments: {},
          setupProfile: "custom",
          punctuationRecommendationAcknowledged: false,
          punctuationV2RecommendationAcknowledged: false,
          punctuationV3RecommendationAcknowledged: false,
          theme: initialTheme,
          material: true,
          uiSounds: true,
          cleanupMode: "clean",
          cleanupTrial: false,
          smartLayout: false,
          smartLayoutAppHint: false,
          proofreader: false,
          proofreaderModel: "openai/gpt-6-luna",
          proofreaderTrainingModels: [],
          writtenForm: true,
          sonojotPunctuation: true,
          launchAtLogin: false,
          hotkey: "Ctrl+Shift+D",
          hotkeyMode: "toggle",
          autoPaste: false,
          audioCues: true,
          livePreview: true,
          autoStopSeconds: 0,
          microphone: null,
          asrModel: "moonshine-medium",
          meetingAsrModel: "",
          cleanupModel: "lfm2.5-1.2b",
          notesModel: "qwen3.5-4b",
          textAcceleration: "auto",
          doNotSaveDictations: false,
          keepDictationAudio: false,
          updateChannel: "stable",
          learnFromCorrections: false,
          memoryMode: "overlap",
          modelRetention: "10m",
          startTabHidden: false,
          cursorIndicator: true,
          meetingSource: "both",
          meetingSourceMigrated: true,
          systemAudioDefaultApplied: true,
          autoMeetingTitles: true,
          meetingNotesPreset: null,
          meetingNotesInstructions: "",
          meetingSpeakerLabels: true,
          localProofreader: false,
          ...options.settings,
          ...(options.firstRun
            ? { setupProfile: null, hotkey: "Ctrl+Space", microphone: null }
            : {}),
        },
        state: "idle",
        originalText: "first keep grock 4.6",
        outputText: "First, keep Grok 4.6.",
        interimText: "",
        audioLevel: 0,
        error: null,
        models: [
          {
            id: "moonshine-medium",
            name: "Moonshine Medium",
            kind: "asr",
            ready: true,
            description: "Test model",
            sizeBytes: 1000000,
          },
          {
            id: "lfm2.5-1.2b",
            name: "LFM 2.5",
            kind: "cleanup",
            ready: true,
            description: "Test cleanup",
            sizeBytes: 1000000,
          },
        ],
        devices: [{ id: "mic", name: "Test microphone", isDefault: true }],
        meetingRecording: false,
        activeMeetingId: null,
        capabilities: {
          autoPaste: true,
          systemAudio: true,
          globalShortcut: true,
          sync: options.syncEnabled ?? false,
          platform: "Isolated UI test host",
          ...options.capabilities,
        },
        meetingSystemAudio: null,
        version: "0.22.0",
        update: {
          currentVersion: "0.22.0",
          status: { state: "idle" },
          restartBlockedReason: null,
          installing: false,
          noticeDismissed: false,
          ...options.update,
        },
      };
      let vocabulary = structuredClone(options.vocabulary ?? []);
      const seed = {
        id: "meeting-one",
        title: "Design review",
        createdAt: "2026-09-10T20:00:00Z",
        durationSeconds: 300,
        status: "ready",
        hasAudio: true,
        hasTranscript: true,
        audioOutages: [],
        missingSeconds: 0,
        cleanedTranscript: null,
        transcriptionStoppedAtSeconds: null,
        transcript:
          "Keep 4.6. Do not replace the backup. <img src=x onerror=alert(1)>",
        notes: "",
        source: "microphone",
        audioPath: "C:/test.wav",
        error: null,
        ...options.meeting,
      };
      const outageMeeting = {
        ...structuredClone(seed),
        id: "meeting-outage",
        title: "Client call",
        createdAt: "2026-09-09T20:00:00Z",
        durationSeconds: 2892,
        status: "transcribed",
        source: "both",
        speakerCount: 2,
        speakerLabels: true,
        transcript:
          "[12:31] Speaker 1: The main thing for us is the timeline in, in March.\n\n[12:55] You: Sorry, I lost you for a second. You were saying March?",
        cleanedTranscript:
          "[12:31] Speaker 1: The main thing for us is the timeline in March.\n\n[12:55] You: Sorry, I lost you for a second. You were saying March?",
        notes: "Discuss the March timeline.",
        audioOutages: [
          {
            source: "microphone",
            startSeconds: 760,
            endSeconds: 774,
            reason: "Microphone disconnected",
          },
        ],
        missingSeconds: 14,
        recordingWarnings: [],
        recognitionWarnings: [],
        error: null,
      };
      let meetingTrash = structuredClone(options.meetingTrash ?? []);
      let meetings = options.meetings
        ? structuredClone(options.meetings)
        : [structuredClone(seed), outageMeeting];
      const meetingRaw = new Map(
        meetings.map((meeting) => [
          meeting.id,
          meeting.rawTranscript ?? meeting.transcript,
        ]),
      );
      const speakerNames = new Map();
      // Mock Round 6 model library for UI tests only. Sizes and memory ranges
      // are illustrative placeholders, not measurements from this machine.
      const GB = 1024 * 1024 * 1024;
      const hardwareProfile = options.hardwareProfile ?? {
        frontier: {
          dictation: ["moonshine-medium", "mock-whisper-small-cuda"],
          meetings: [
            "moonshine-medium",
            "mock-whisper-small-cuda",
            "granite-speech-4.1-2b-nar-q8",
          ],
          otherLanguages: "mock-whisper-small-cuda",
        },
        hardware: {
          platform: "windows",
          appleSilicon: false,
          totalRamBytes: 32 * GB,
          physicalCores: 8,
          logicalCores: 16,
          gpuName: "NVIDIA test GPU",
          gpuDriverVersion: "fixture",
          gpuComputeCapability: "8.6",
          totalVramBytes: 8 * GB,
          cudaOk: true,
        },
        recommendations: {
          accurate: {
            asrModel: "qwen3-asr-1.7b-fp16-cuda",
            cleanupModel: "local-rules",
            notesModel: "mock-cleanup-2b-cuda",
            reasons: ["Fictional accuracy profile"],
          },
          balanced: {
            asrModel: "mock-whisper-small-cuda",
            cleanupModel: "local-rules",
            notesModel: "mock-cleanup-2b-cuda",
            reasons: ["Fictional balanced profile"],
          },
          light: {
            asrModel: "moonshine-medium",
            cleanupModel: "local-rules",
            notesModel: "qwen3.5-2b",
            reasons: ["Fictional light profile"],
          },
        },
      };
      let library = {
        hardware: {
          totalRamBytes: 32 * GB,
          availableRamBytes: 20 * GB,
          dedicatedVramBytes: 8 * GB,
          availableVramBytes: 6 * GB,
          ...options.libraryHardware,
        },
        guidance:
          "Mock estimates for UI tests only. Text weights support CPU or GPU; CUDA speech is a separate package.",
        models: [
          {
            id: "moonshine-medium",
            name: "Moonshine Medium",
            kind: "asr",
            roles: ["asr"],
            family: "Moonshine medium",
            languages: ["Multilingual"],
            older: false,
            diskBytes: 1 * GB,
            ramMinBytes: 1 * GB,
            ramMaxBytes: 2 * GB,
            vramMinBytes: null,
            vramMaxBytes: null,
            memoryBasis: "Mock estimate for UI tests, not a measurement.",
            guidance: "Mock speech entry. Runs on CPU.",
            evidence: "Unrated",
            backend: "cpu",
            compatibility:
              "Windows CPU. AMD GPU acceleration is not supported.",
            state: "installed",
            downloadedBytes: 1 * GB,
            totalBytes: 1 * GB,
            error: null,
            installable: false,
            removable: false,
            usedBy: ["asr"],
            revision: "mock-r1",
            quantization: "mock-int8",
            contextTokens: null,
          },
          {
            id: "lfm2.5-1.2b",
            name: "LFM 2.5",
            kind: "cleanup",
            roles: ["cleanup", "notes"],
            family: "Mock text 2B",
            languages: ["English"],
            older: false,
            diskBytes: 1 * GB,
            ramMinBytes: 2 * GB,
            ramMaxBytes: 3 * GB,
            vramMinBytes: null,
            vramMaxBytes: null,
            memoryBasis: "Mock estimate for UI tests, not a measurement.",
            guidance: "Mock text entry shared by cleanup and notes.",
            evidence: "Unrated",
            backend: "cpu",
            compatibility:
              "Windows CPU. AMD GPU acceleration is not supported.",
            state: "installed",
            downloadedBytes: 1 * GB,
            totalBytes: 1 * GB,
            error: null,
            installable: true,
            removable: true,
            usedBy: ["cleanup"],
            revision: "mock-r1",
            quantization: "mock-q4",
            contextTokens: 4096,
          },
          {
            id: "qwen3.5-4b",
            name: "Qwen3.5-4B",
            kind: "cleanup",
            roles: ["cleanup", "notes"],
            family: "Qwen3.5",
            languages: ["English"],
            older: false,
            diskBytes: 2740937888,
            ramMinBytes: 3400 * 2 ** 20,
            ramMaxBytes: 4600 * 2 ** 20,
            vramMinBytes: 3200 * 2 ** 20,
            vramMaxBytes: 4600 * 2 ** 20,
            memoryBasis: "Mock estimate for UI tests, not a measurement.",
            guidance: "Higher quality. Apache-2.0.",
            evidence: "Unrated",
            backend: "cpu",
            compatibility:
              "Windows CPU. AMD GPU acceleration is not supported.",
            state: "installed",
            downloadedBytes: 2740937888,
            totalBytes: 2740937888,
            error: null,
            installable: true,
            removable: true,
            usedBy: ["notes"],
            revision: "mock-r1",
            quantization: "Q4_K_M",
            contextTokens: 8192,
          },
          {
            id: "qwen3.5-2b",
            name: "Qwen3.5-2B",
            kind: "cleanup",
            roles: ["cleanup", "notes"],
            family: "Qwen3.5",
            languages: ["English"],
            older: false,
            diskBytes: 1280835840,
            ramMinBytes: 1650 * 2 ** 20,
            ramMaxBytes: 2500 * 2 ** 20,
            vramMinBytes: 1500 * 2 ** 20,
            vramMaxBytes: 2400 * 2 ** 20,
            memoryBasis: "Mock estimate for UI tests, not a measurement.",
            guidance: "Fast & compact. Apache-2.0.",
            evidence: "Unrated",
            backend: "cpu",
            compatibility:
              "Windows CPU. AMD GPU acceleration is not supported.",
            state: "installed",
            downloadedBytes: 1280835840,
            totalBytes: 1280835840,
            error: null,
            installable: true,
            removable: true,
            usedBy: ["notes"],
            revision: "mock-r1",
            quantization: "Q4_K_M",
            contextTokens: 8192,
          },
          {
            id: "qwen3-4b-instruct-2507",
            name: "Qwen3-4B-Instruct-2507",
            kind: "cleanup",
            roles: ["cleanup", "notes"],
            family: "Qwen3",
            languages: ["English"],
            older: true,
            diskBytes: 3 * GB,
            ramMinBytes: 4 * GB,
            ramMaxBytes: 5 * GB,
            vramMinBytes: null,
            vramMaxBytes: null,
            memoryBasis: "Mock estimate for UI tests, not a measurement.",
            guidance: "Mock notes entry.",
            evidence: "Unrated",
            backend: "cpu",
            compatibility:
              "Windows CPU. AMD GPU acceleration is not supported.",
            state: "installed",
            downloadedBytes: 3 * GB,
            totalBytes: 3 * GB,
            error: null,
            installable: true,
            removable: true,
            usedBy: ["notes"],
            revision: "mock-r1",
            quantization: "mock-q4",
            contextTokens: 8192,
          },
          {
            id: "mock-whisper-small-cpu",
            name: "Mock Whisper Small (CPU)",
            kind: "asr",
            roles: ["asr"],
            family: "Whisper small",
            languages: ["Multilingual"],
            older: false,
            diskBytes: 1 * GB,
            ramMinBytes: 2 * GB,
            ramMaxBytes: 3 * GB,
            vramMinBytes: null,
            vramMaxBytes: null,
            memoryBasis: "Mock estimate for UI tests, not a measurement.",
            guidance: "Mock speech entry. Runs on CPU.",
            evidence: "Unrated",
            backend: "cpu",
            compatibility:
              "Windows CPU. AMD GPU acceleration is not supported.",
            state: "installed",
            downloadedBytes: 1 * GB,
            totalBytes: 1 * GB,
            error: null,
            installable: true,
            removable: false,
            usedBy: ["asr"],
            revision: "mock-r1",
            quantization: "mock-int8",
            contextTokens: null,
          },
          {
            id: "mock-whisper-small-cuda",
            name: "Mock Whisper Small (NVIDIA CUDA)",
            kind: "asr",
            roles: ["asr"],
            family: "Whisper small",
            languages: ["Multilingual"],
            older: false,
            diskBytes: 1 * GB,
            ramMinBytes: 1 * GB,
            ramMaxBytes: 2 * GB,
            vramMinBytes: 2 * GB,
            vramMaxBytes: 3 * GB,
            memoryBasis: "Mock estimate for UI tests, not a measurement.",
            guidance:
              "Mock GPU variant, listed separately from the CPU package.",
            evidence: "Unrated",
            backend: "cuda",
            compatibility:
              "Requires an NVIDIA GPU with CUDA. AMD GPUs are not supported.",
            state: "available",
            downloadedBytes: 0,
            totalBytes: 1 * GB,
            error: null,
            installable: true,
            removable: true,
            usedBy: [],
            revision: "mock-r1",
            quantization: "mock-int8",
            contextTokens: null,
          },
          {
            id: "mock-cleanup-2b-cpu",
            name: "Mock Cleanup 2B (CPU)",
            kind: "cleanup",
            roles: ["cleanup", "notes"],
            family: "Mock text 2B",
            languages: ["English"],
            older: false,
            diskBytes: 2 * GB,
            ramMinBytes: 3 * GB,
            ramMaxBytes: 4 * GB,
            vramMinBytes: null,
            vramMaxBytes: null,
            memoryBasis: "Mock estimate for UI tests, not a measurement.",
            guidance: "Mock text entry shared by cleanup and notes.",
            evidence: "Unrated",
            backend: "cpu",
            compatibility:
              "Windows CPU. AMD GPU acceleration is not supported.",
            state: "installed",
            downloadedBytes: 2 * GB,
            totalBytes: 2 * GB,
            error: null,
            installable: true,
            removable: true,
            usedBy: ["cleanup", "notes"],
            revision: "mock-r1",
            quantization: "mock-q4",
            contextTokens: 4096,
          },
          {
            id: "mock-cleanup-2b-cuda",
            name: "Mock Cleanup 2B (NVIDIA CUDA)",
            kind: "cleanup",
            roles: ["cleanup", "notes"],
            family: "Mock text 2B",
            languages: ["English"],
            older: false,
            diskBytes: 2 * GB,
            ramMinBytes: 1 * GB,
            ramMaxBytes: 1 * GB,
            vramMinBytes: 3 * GB,
            vramMaxBytes: 4 * GB,
            memoryBasis: "Mock estimate for UI tests, not a measurement.",
            guidance:
              "Mock GPU variant, listed separately from the CPU package.",
            evidence: "Unrated",
            backend: "cuda",
            compatibility:
              "Requires an NVIDIA GPU with CUDA. AMD GPUs are not supported.",
            state: "available",
            downloadedBytes: 0,
            totalBytes: 2 * GB,
            error: null,
            installable: true,
            removable: true,
            usedBy: [],
            revision: "mock-r1",
            quantization: "mock-q4",
            contextTokens: 4096,
          },
          {
            id: "mock-cleanup-old-1b",
            name: "Mock Cleanup 1B (older)",
            kind: "cleanup",
            roles: ["cleanup"],
            family: "Mock text 1B",
            languages: ["English"],
            older: true,
            diskBytes: 1 * GB,
            ramMinBytes: null,
            ramMaxBytes: null,
            vramMinBytes: null,
            vramMaxBytes: null,
            memoryBasis: "Unrated in this mock.",
            guidance: "Older mock entry kept for disclosure, not recommended.",
            evidence: "Unrated",
            backend: "cpu",
            compatibility: "Windows CPU.",
            state: "failed",
            downloadedBytes: 0,
            totalBytes: 1 * GB,
            error: "Mock download failure for UI retry tests.",
            installable: true,
            removable: false,
            usedBy: [],
            revision: "mock-r0",
            quantization: "mock-q4",
            contextTokens: 2048,
          },
          {
            id: "local-rules",
            name: "SonoJot Punctuation with your vocabulary",
            kind: "cleanup",
            roles: ["cleanup"],
            family: "Rules",
            languages: ["en"],
            older: false,
            diskBytes: 0,
            ramMinBytes: null,
            ramMaxBytes: null,
            vramMinBytes: null,
            vramMaxBytes: null,
            memoryBasis: "Mock: host-only rules; no model weights.",
            guidance:
              "Mock rules-only entry. Immediate local rules; no language model.",
            evidence: "Host rules; no model rating applies.",
            backend: "local-rules",
            compatibility: "All platforms, CPU only, no download.",
            state: "installed",
            downloadedBytes: 0,
            totalBytes: 0,
            error: null,
            installable: false,
            removable: false,
            usedBy: [],
            revision: "host-rules-v4",
            quantization: "none",
            contextTokens: null,
          },
          {
            id: "qwen3-asr-1.7b",
            name: "Qwen3-ASR 1.7B (CPU int8)",
            kind: "asr",
            roles: ["asr"],
            family: "Qwen3-ASR",
            languages: ["multilingual"],
            older: false,
            diskBytes: 2 * GB,
            ramMinBytes: 3 * GB,
            ramMaxBytes: 4 * GB,
            vramMinBytes: null,
            vramMaxBytes: null,
            memoryBasis: "Mock estimate for UI tests, not a measurement.",
            guidance: "Mock CPU Qwen entry. Runs on CPU only.",
            evidence: "Unrated",
            backend:
              "sherpa-onnx-1.13.8-cpu (Offline, transcribe, CPU provider)",
            compatibility:
              "Windows x64 CPU via bundled sherpa-onnx v1.13.8; NVIDIA CUDA not used by this adapter; AMD has no CUDA path",
            state: "available",
            downloadedBytes: 0,
            totalBytes: 2 * GB,
            error: null,
            installable: true,
            removable: false,
            usedBy: [],
            revision: "mock-r1",
            quantization: "int8",
            contextTokens: null,
          },
          {
            id: "qwen3-asr-1.7b-fp16-cuda",
            name: "Qwen3-ASR 1.7B (FP16 CUDA)",
            kind: "asr",
            roles: ["asr"],
            family: "qwen",
            languages: ["Multilingual"],
            older: false,
            diskBytes: 5 * GB,
            ramMinBytes: null,
            ramMaxBytes: null,
            vramMinBytes: null,
            vramMaxBytes: null,
            memoryBasis: "Mock: Unmeasured on this machine.",
            guidance:
              "Mock NVIDIA-only entry. Needs CUDA runtime; third-party export, disclosed provenance.",
            evidence: "Unrated",
            backend:
              "sherpa-onnx-1.13.8-cuda13 (OfflineQwen3ASR fp16, transcribe, CUDA provider; VAD CPU)",
            compatibility:
              "Windows x64 NVIDIA CUDA 13.x + cuDNN 9.x via bundled sherpa-onnx v1.13.8 CUDA runtime; AMD has no CUDA path",
            state: "available",
            downloadedBytes: 0,
            totalBytes: 5 * GB,
            error: null,
            installable: true,
            removable: false,
            usedBy: [],
            revision: "mock-gpu-r1",
            quantization: "fp16",
            contextTokens: null,
          },
          {
            id: "whisper-tiny-fp32-cuda",
            name: "Whisper Tiny (FP32 CUDA)",
            kind: "asr",
            roles: ["asr"],
            family: "whisper",
            languages: ["Multilingual"],
            older: false,
            diskBytes: 153 * 1024 * 1024,
            ramMinBytes: null,
            ramMaxBytes: null,
            vramMinBytes: null,
            vramMaxBytes: null,
            memoryBasis: "Mock: Unmeasured on this machine.",
            guidance:
              "Mock small CUDA option; same CUDA runtime as the Qwen FP16 path.",
            evidence: "Unrated",
            backend:
              "sherpa-onnx-1.13.8-cuda13 (OfflineWhisper fp32, transcribe, CUDA provider; VAD CPU)",
            compatibility:
              "Windows x64 NVIDIA CUDA 13.x + cuDNN 9.x via bundled sherpa-onnx v1.13.8 CUDA runtime; AMD has no CUDA path",
            state: "available",
            downloadedBytes: 0,
            totalBytes: 153 * 1024 * 1024,
            error: null,
            installable: true,
            removable: false,
            usedBy: [],
            revision: "mock-gpu-r1",
            quantization: "fp32",
            contextTokens: null,
          },
        ],
      };
      if (options.diarization !== null) {
        library.models.push({
          id: "nemotron-3-diarization",
          name: "Nemotron 3 Diarization",
          kind: "diarization",
          roles: ["speakers"],
          family: "Nemotron 3 Diarization · CPU ONNX Runtime",
          languages: [],
          older: false,
          diskBytes: 103871648,
          ramMinBytes: null,
          ramMaxBytes: null,
          vramMinBytes: 0,
          vramMaxBytes: 0,
          memoryBasis: "Mock: Unmeasured on this machine.",
          guidance: "Separates voices on this computer after transcription.",
          evidence: "UI fixture only",
          backend: "CPU · ONNX Runtime",
          compatibility: "Windows CPU",
          state: "available",
          downloadedBytes: 0,
          totalBytes: 103871648,
          error: null,
          installable: true,
          removable: false,
          usedBy: [],
          revision: "mock-diarization-r1",
          quantization: "int8",
          contextTokens: null,
          ...options.diarization,
        });
      }
      // Installed by default so unrelated profile cases isolate their own downloads.
      // Punctuation tests explicitly request available/failed/checking states.
      if (options.punctuation !== null)
        library.models.push({
          id: "sonojot-format-head-en-v1",
          name: "SonoJot Formatting",
          kind: "punctuation",
          roles: ["punctuation"],
          family: "Format head",
          languages: ["English"],
          older: false,
          diskBytes: 6435190,
          totalBytes: 6435190,
          downloadedBytes: 6435190,
          ramMinBytes: null,
          ramMaxBytes: null,
          vramMinBytes: 0,
          vramMaxBytes: 0,
          memoryBasis: "Unmeasured; fixture only",
          guidance:
            "Punctuation, capitals, written numbers and filler removal for speech models that do not bring their own; English only.",
          evidence:
            "Apache-2.0; https://huggingface.co/SonoJot/sonojot-format-head-en-v1",
          backend: "CPU · ONNX Runtime",
          compatibility: "Windows x64 and Apple Silicon CPU",
          state: "installed",
          error: null,
          installable: true,
          removable: true,
          usedBy: [],
          revision: "fixture",
          quantization: "int8",
          contextTokens: null,
          ...options.punctuation,
        });
      // Text uses the same weights on CPU/GPU. These are fictional estimates.
      for (const model of library.models) {
        if (
          model.kind === "cleanup" &&
          model.id !== "local-rules" &&
          !model.older
        ) {
          model.vramMinBytes ??= model.diskBytes;
          model.vramMaxBytes ??= model.diskBytes + GB;
        }
      }
      // Optional catalog entries for focused visual fixtures; never native data.
      for (const model of options.libraryModels ?? []) {
        library.models = library.models.filter(
          (entry) => entry.id !== model.id,
        );
        library.models.push(structuredClone(model));
      }
      for (const model of library.models) {
        Object.assign(model, options.modelPatches?.[model.id] ?? {});
      }
      const syncUsedBy = () => {
        for (const model of library.models) {
          model.usedBy = ["asr", "cleanup", "notes"].filter(
            (role) => state.settings[`${role}Model`] === model.id,
          );
          if (state.settings.meetingAsrModel === model.id)
            model.usedBy.push("meetingSpeech");
        }
      };
      syncUsedBy();
      // Mock learned entries for UI tests only.
      let learned = [
        {
          id: "mock-learned-one",
          kind: "correction",
          text: "Grok",
          heard: "grock",
          scope: "AI model discussion",
          sourceIds: ["dictation-one"],
          sourceType: "dictation-correction",
          enabled: true,
          userPinned: false,
        },
      ];
      let learnedSeq = 2;
      // AI-only fixture options cover connected lists, explicit empty lists and
      // pre-migration responses (aiLegacySettings: true omits quickModels).
      let aiSettings = {
        backend: "local",
        model: "",
        speechModel: "",
        connected: false,
        supported: true,
        help: "Mock AI settings for UI tests.",
        ...options.aiSettings,
      };
      if (
        !Object.hasOwn(aiSettings, "quickModels") &&
        !options.aiLegacySettings
      ) {
        aiSettings.quickModels = [
          { id: aiSettings.model, role: "text" },
          { id: aiSettings.speechModel, role: "speech" },
        ].filter((entry) => entry.id);
      }
      const aiCatalog = options.aiCatalog ?? [
        {
          id: "mock/text",
          name: "Mock text model",
          contextLength: 32000,
          promptPrice: "0.000001",
          completionPrice: "0.000002",
          inputModalities: ["text"],
        },
        {
          id: "mock/audio",
          name: "Mock speech model",
          contextLength: 32000,
          promptPrice: "0.000001",
          completionPrice: "0.000002",
          inputModalities: ["text", "audio"],
        },
        {
          id: "mock/unknown",
          name: "Legacy catalog model",
          contextLength: 32000,
          promptPrice: null,
          completionPrice: null,
        },
      ];
      window.__testAiSettings = () => clone(aiSettings);
      window.__testPatchAiSettings = (patch) =>
        Object.assign(aiSettings, clone(patch));
      const aiErrors = new Map(Object.entries(options.aiErrors ?? {}));
      window.__testFailAiCommand = (command, message) =>
        aiErrors.set(command, message);
      function checkAiError(command) {
        if (!aiErrors.has(command)) return;
        const message = aiErrors.get(command);
        aiErrors.delete(command);
        throw new Error(message);
      }
      let aiConnectPending = null;
      window.__testCompleteAiConnect = () => {
        if (!aiConnectPending) return;
        aiSettings = { ...aiSettings, connected: true };
        aiConnectPending.resolve(clone(aiSettings));
        aiConnectPending = null;
      };
      window.__testLibrary = () => clone(library);
      const onboardingQueue = [];
      window.__testOnboarding = () => ({
        required: onboardingRequired,
        profile: onboardingProfile,
        queue: [...onboardingQueue],
        microphoneActive,
      });
      function queueOnboarding(profile, defaults = false, skip = []) {
        const choice =
          profile === "custom"
            ? state.settings
            : hardwareProfile.recommendations[profile];
        Object.assign(state.settings, {
          asrModel: choice.asrModel,
          cleanupModel: choice.cleanupModel,
          notesModel: choice.notesModel,
          setupProfile: onboardingRequired && !defaults ? null : profile,
          punctuationRecommendationAcknowledged: true,
          punctuationV2RecommendationAcknowledged: true,
          punctuationV3RecommendationAcknowledged: true,
        });
        if (defaults)
          Object.assign(state.settings, {
            microphone: null,
            hotkey: "Ctrl+Space",
            hotkeyMode: "toggle",
          });
        onboardingProfile = profile;
        // Mirrors onboarding.rs: unchecked profile downloads are skipped and
        // optional extras already queued stay behind the new profile's models.
        const extras = onboardingQueue.filter(
          (id) => id === "nemotron-3-diarization",
        );
        // SonoJot's own speech models bring their punctuation (onboarding.rs download_ids).
        const punctuation = /^sonojot-(desktop|mobile|micro|ultra)-/.test(
          choice.asrModel,
        )
          ? []
          : ["sonojot-format-head-en-v1"];
        onboardingQueue.splice(
          0,
          onboardingQueue.length,
          ...new Set(
            [choice.asrModel, ...punctuation, choice.notesModel]
              .filter((id) => id !== "openrouter" && !skip.includes(id))
              .concat(extras),
          ),
        );
        let downloading = false;
        for (const id of onboardingQueue) {
          const model = library.models.find((entry) => entry.id === id);
          if (
            model &&
            !["installed", "ready", "unloaded"].includes(model.state)
          ) {
            model.state = downloading ? "queued" : "downloading";
            downloading = true;
          }
        }
        if (profile !== "custom") aiSettings.backend = "local";
        syncUsedBy();
        emit();
      }
      let profileApplyError = null;
      let setupCompletionError = null;
      let modelInstallError = null;
      window.__testFailProfileApply = (message) => {
        profileApplyError = message;
      };
      window.__testFailSetupCompletion = (message) => {
        setupCompletionError = message;
      };
      window.__testFailModelInstall = (id, message) => {
        modelInstallError = { id, message };
      };
      window.__testPatchModel = (id, patch) => {
        const model = library.models.find((item) => item.id === id);
        if (!model) throw new Error(`Unknown mock model: ${id}`);
        Object.assign(model, clone(patch));
      };
      window.__testLibraryProgress = (id, downloadedBytes, state) => {
        const entry = library.models.find((item) => item.id === id);
        if (entry) {
          entry.downloadedBytes = downloadedBytes;
          entry.state = state;
          if (state === "installed") entry.removable = true;
        }
        emit();
      };
      // Kept dictation audio (the backend contract: count and bytes on disk).
      let dictationAudio = { count: 0, bytes: 0, ...options.dictationAudio };
      let history = options.history ?? [
        {
          id: "dictation-one",
          createdAt: "2026-09-10T20:00:00Z",
          raw: "first keep grock 4.6",
          published: "First, keep Grok 4.6.",
          recognitionCompleteness: "complete",
          recognitionWarnings: [],
        },
        {
          id: "dictation-incomplete",
          createdAt: "2026-09-10T20:01:00Z",
          raw: "Keep the first instruction. <thö Do not remove the backup.",
          published:
            "Keep the first instruction. <thö Do not remove the backup.",
          recognitionCompleteness: "incomplete",
          recognitionWarnings: [
            "segment two remained ambiguous after one retry",
          ],
        },
      ];
      let pending;
      let completeTranscription;
      window.__testCompleteTranscription = (patch = {}) =>
        completeTranscription?.(patch);
      let nextSession = 2;
      window.__testCalls = [];
      window.__testSyncChange = (patch) => {
        if (patch.status)
          options.syncStatus = { ...options.syncStatus, ...patch.status };
        if (patch.waits) options.syncWaits = clone(patch.waits);
        callbacks.get(handlers.get("sync-changed"))?.({
          event: "sync-changed",
          id: 1,
          payload: null,
        });
      };
      // Mock-only system audio permission: status follows capabilities unless
      // set; a request moves notDetermined to the scripted answer.
      state.capabilities.systemAudioStatus ??= state.capabilities.systemAudio
        ? "ready"
        : "unsupported";
      const publishSystemAudio = (status) => {
        state.capabilities.systemAudioStatus = status;
        state.capabilities.systemAudio = status === "ready";
      };
      window.__testSetSystemAudio = (status) => {
        publishSystemAudio(status);
        emit();
      };
      let systemAudioAssistantOpen = false;
      // Audio-export test controls (mock only): queued save-dialog results,
      // one-shot export failure, and extra meetings for selection-change cover.
      let dialogSaveQueue = [];
      let heldDialogResolve = null;
      let audioExportError = null;
      // Match Tauri's JSON boundary, including nested Svelte state proxies.
      const clone = (value) =>
        value === undefined ? undefined : JSON.parse(JSON.stringify(value));
      window.__testDialogSave = (value) => {
        dialogSaveQueue.push(value);
      };
      window.__testReleaseDialogSave = (value) => {
        if (heldDialogResolve) {
          const resolve = heldDialogResolve;
          heldDialogResolve = null;
          resolve(value);
        } else {
          dialogSaveQueue.push(value);
        }
      };
      window.__testFailAudioExport = (message) => {
        audioExportError = message;
      };
      // Structured ASR runtime override (mock only): null by default (nothing
      // resident, cpu/cpu). Tests set a resident CUDA object to cover the
      // truthful "NVIDIA CUDA loaded" label without claiming measured execution.
      let asrRuntimeOverride = null;
      window.__testAsrRuntime = (value) => {
        asrRuntimeOverride = value;
      };
      window.__testAddMeeting = (patch = {}) => {
        const meeting = { ...clone(seed), ...clone(patch) };
        meetings.push(meeting);
        state.meetingsRevision += 1;
        return clone(meeting);
      };
      window.__testUpdateMeetingById = (id, patch, notify = true) => {
        const meeting = meetings.find((item) => item.id === id);
        if (meeting) {
          Object.assign(meeting, clone(patch));
          state.meetingsRevision += 1;
        }
        if (notify) emit();
      };
      const emit = () => {
        state.revision += 1;
        const handler = handlers.get("app-state");
        if (handler)
          callbacks.get(handler)?.({
            event: "app-state",
            id: 1,
            payload: clone(state),
          });
      };
      window.__testPushSnapshot = (patch) => {
        Object.assign(state, clone(patch));
        emit();
      };
      window.__testNavigatePage = (page) => {
        const handler = handlers.get("navigate-page");
        if (handler)
          callbacks.get(handler)?.({
            event: "navigate-page",
            id: 1,
            payload: page,
          });
      };
      window.__testSnapshot = () => clone(state);
      // Drive checks, unknown/known download progress, ready and errors without timers.
      // Initial scenarios still use options.update; `installing` simulates a restart.
      window.__testUpdateStatus = (status, patch = {}) => {
        Object.assign(state.update, clone(patch), { status: clone(status) });
        emit();
      };
      window.__testUpdateMeeting = (patch, notify = true) => {
        Object.assign(meetings[0], clone(patch));
        state.meetingsRevision += 1;
        if (notify) emit();
      };
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener: (_, id) => callbacks.delete(id),
      };
      window.__TAURI_INTERNALS__ = {
        metadata: {
          currentWindow: { label: "main" },
          currentWebview: { label: "main", windowLabel: "main" },
        },
        transformCallback: (callback) => {
          const id = nextCallback++;
          callbacks.set(id, callback);
          return id;
        },
        invoke: async (command, args = {}) => {
          window.__testCalls.push({ command, args: clone(args) });
          if (heldCommands.has(command))
            await heldCommands.get(command).promise;
          switch (command) {
            case "sync_command": {
              const status = options.syncStatus ?? {
                signedIn: false,
                unlocked: false,
                server: "https://sync.example.invalid",
              };
              const meetingSync = (options.meetingSync ??= {
                status: "synced",
                audioOverride: null,
                audioEnabled: false,
                audioAvailable: false,
                deleteConflict: false,
                conflicts: [],
                fieldConflicts: {},
              });
              const audioPreferences = (options.meetingAudio ??= {
                audioDefault: false,
                alwaysDownload: false,
              });
              if (args.operation === "meeting_status")
                return clone(meetingSync);
              if (args.operation === "meeting_storage")
                return {
                  used: 1024 * 1024,
                  quota: options.meetingQuota ?? 100_000_000_000,
                  audio: clone(audioPreferences),
                };
              if (args.operation === "meeting_missing_resolve") {
                options.syncStatus = {
                  ...status,
                  meetings: { ...status.meetings, missing: 0 },
                };
                return { resolved: true };
              }
              if (args.operation === "now")
                return {
                  synced: true,
                  meetings: options.meetingResult ?? {
                    errors: 0,
                    retryAt: 0,
                    rateLimited: false,
                    missing: 0,
                  },
                };
              if (args.operation === "meeting_preferences") {
                Object.assign(audioPreferences, args.args);
                return clone(audioPreferences);
              }
              if (args.operation === "meeting_audio") {
                meetingSync.audioOverride = args.args.enabled;
                meetingSync.audioEnabled =
                  args.args.enabled ?? audioPreferences.audioDefault;
                return { saved: true };
              }
              if (args.operation === "meeting_resolve") {
                meetingSync.conflicts = [];
                return { resolved: true };
              }
              if (args.operation === "meeting_prioritize")
                return { prioritized: true };
              if (args.operation === "meeting_download")
                return { downloaded: true };
              if (args.operation === "meeting_field_resolve") {
                delete meetingSync.fieldConflicts[args.args.field];
                return { resolved: true };
              }
              if (args.operation === "meeting_delete_resolve") {
                meetingSync.deleteConflict = false;
                meetingSync.status = args.args.keep ? "localOnly" : "deleted";
                return { resolved: true };
              }
              // Automatic relay: the waiting computer only polls pair_wait.
              if (args.operation === "pair_wait") {
                if (options.syncPairError) {
                  const error = options.syncPairError;
                  options.syncPairError = null;
                  throw new Error(error);
                }
                const result = options.syncWaits?.length
                  ? options.syncWaits.length > 1
                    ? options.syncWaits.shift()
                    : options.syncWaits[0]
                  : { waiting: true, advanced: false };
                if (result.unlocked)
                  options.syncStatus = { ...status, unlocked: true };
                return clone(result);
              }
              if (args.operation === "join_ack") {
                options.syncStatus = {
                  ...status,
                  joins: (status.joins ?? []).filter(
                    (j) => j.id !== args.args.device,
                  ),
                };
                return clone(options.syncStatus);
              }
              if (args.operation === "recovery_use") {
                options.syncStatus = { ...status, unlocked: true };
                return { unlocked: true };
              }
              if (
                args.operation === "remove" &&
                args.args.device === status.device
              ) {
                options.syncStatus = {
                  signedIn: false,
                  unlocked: false,
                  server: status.server,
                };
                return { signedOut: true };
              }
              if (args.operation === "remove") {
                options.syncStatus = {
                  ...status,
                  joins: (status.joins ?? []).filter(
                    (j) => j.id !== args.args.device,
                  ),
                };
                return clone(options.syncStatus);
              }
              if (
                args.operation === "signout" ||
                args.operation === "account_delete"
              ) {
                options.syncStatus = {
                  signedIn: false,
                  unlocked: false,
                  server: status.server,
                };
                return { signedOut: true };
              }
              if (args.operation === "reset_cancel") {
                options.syncStatus = { ...status, pendingReset: null };
                return { cancelled: true };
              }
              if (args.operation === "recovery_show")
                return { code: "SYNTHETIC-RECOVERY-FIXTURE" };
              if (args.operation === "setup") {
                options.syncStatus = {
                  ...status,
                  unlocked: true,
                  recoveryPending: true,
                };
                return { unlocked: true };
              }
              if (args.operation === "recovery_ack") {
                options.syncStatus = { ...status, recoveryPending: false };
                return { saved: true };
              }
              if (args.operation === "devices")
                return [
                  {
                    id: "fixture-device",
                    platform: "Windows",
                    revoked_at: null,
                  },
                ];
              if (args.operation === "conflicts") return [];
              if (args.operation === "signin") {
                if (options.syncSigninStatus) {
                  options.syncStatus = clone(options.syncSigninStatus);
                  return { opened: true };
                }
                throw new Error("This sign-in provider is not configured yet.");
              }
              return clone(status);
            }
            // Mock-only What's new: options.whatsNew seeds { pending, latest };
            // options.updateChangelog answers the offer preview.
            case "get_whats_new":
              return clone(options.whatsNew ?? { pending: null, latest: null });
            case "dismiss_whats_new":
              options.whatsNew = {
                ...(options.whatsNew ?? { latest: null }),
                pending: null,
              };
              return clone(options.whatsNew);
            case "get_update_changelog":
              if (
                !["available", "downloading", "ready"].includes(
                  state.update.status.state,
                )
              )
                return null;
              return clone(options.updateChangelog ?? null);
            case "get_pending_crash":
              return clone(options.pendingCrash ?? null);
            case "reveal_main_window":
              return null;
            case "dismiss_crash":
              if (options.pendingCrash?.id === args.id)
                options.pendingCrash = null;
              return null;
            case "prepare_report":
              return {
                schema: 1,
                kind: args.kind,
                requestId: crypto.randomUUID(),
                app: options.pendingCrash?.app ?? {
                  version: state.version,
                  platform: state.capabilities.platform,
                  arch: "x86_64",
                  os: "Fixture OS",
                },
                notes: "",
                crash:
                  args.kind === "crash" ? options.pendingCrash.crash : null,
                diagnostics: args.includeDiagnostics
                  ? {
                      setupProfile: "balanced",
                      events: [
                        {
                          event: "decode-complete",
                          model: "moonshine-medium",
                          ms: 120,
                        },
                      ],
                    }
                  : null,
              };
            case "send_report":
              if (options.reportFailures > 0) {
                options.reportFailures--;
                throw new Error(
                  "Could not send the report. Try again or copy it below.",
                );
              }
              return { receiptId: "fixture-receipt", replayed: false };
            case "copy_report":
            case "open_report_issues":
              return null;
            case "plugin:event|listen":
              handlers.set(args.event, args.handler);
              return args.handler;
            case "plugin:window|is_maximized":
              return maximized;
            case "plugin:window|toggle_maximize":
              maximized = !maximized;
              callbacks.get(handlers.get("tauri://resize"))?.({
                event: "tauri://resize",
                id: 2,
                payload: { width: 1060, height: 760 },
              });
              return null;
            case "plugin:window|minimize":
            case "plugin:window|start_dragging":
              return null;
            case "plugin:window|close":
              microphoneActive = false;
              if (onboardingRequired) {
                queueOnboarding("balanced", true);
                onboardingRequired = false;
              }
              return null;
            case "plugin:event|unlisten":
              return null;
            case "install_media_support":
              // Mock install: later setup reads report the converter as installed.
              options.setup = {
                ...options.setup,
                mediaImport: { state: "installed", detail: null },
              };
              return clone({
                microphone: { state: "installed", detail: null },
                speech: { state: "installed", detail: null },
                shortcut: { state: "ready", detail: null },
                cleanup: { state: "installed", detail: null },
                modelsPath: "C:/Models",
                ...options.setup,
              });
            case "get_setup":
            case "install_asr_model":
            case "uninstall_asr_model":
            case "install_text_model":
            case "uninstall_text_model":
              return {
                microphone: { state: "installed", detail: null },
                speech: { state: "installed", detail: null },
                shortcut: { state: "ready", detail: null },
                cleanup: { state: "installed", detail: null },
                mediaImport: { state: "installed", detail: null },
                modelsPath: "C:/Models",
                ...clone(options.setup ?? {}),
              };
            case "get_snapshot":
              return clone(state);
            case "check_for_updates":
              if (
                ["checking", "available", "downloading", "ready"].includes(
                  state.update.status.state,
                ) ||
                state.update.installing
              )
                return clone(state);
              state.update.status = { state: "checking" };
              emit();
              return clone(state);
            case "download_update":
              if (
                ["downloading", "ready"].includes(state.update.status.state) ||
                state.update.installing
              )
                return clone(state);
              if (state.update.status.state !== "available")
                throw new Error("Check for updates before downloading.");
              state.update.status = { state: "downloading", percent: null };
              emit();
              return clone(state);
            case "dismiss_update_notice":
              state.update.noticeDismissed = true;
              emit();
              return clone(state);
            case "restart_to_update":
              if (state.update.restartBlockedReason)
                throw new Error(state.update.restartBlockedReason);
              if (state.update.status.state !== "ready")
                throw new Error("No update is ready.");
              state.update.installing = true;
              emit();
              return clone(state);
            case "get_hardware_profile":
              return clone(hardwareProfile);
            case "get_research_benchmarks":
              if (options.researchBenchmarks) {
                return clone(options.researchBenchmarks);
              }
              throw new Error("Offline in fixture");
            case "begin_onboarding":
              return onboardingRequired;
            case "confirm_onboarding_profile":
              if (profileApplyError) {
                const message = profileApplyError;
                profileApplyError = null;
                throw new Error(message);
              }
              queueOnboarding(args.profile, false, args.skip ?? []);
              return clone(state);
            case "finish_onboarding":
              if (setupCompletionError) {
                const message = setupCompletionError;
                setupCompletionError = null;
                throw new Error(message);
              }
              if (onboardingRequired && !onboardingProfile)
                throw new Error(
                  "Confirm a model profile before finishing setup.",
                );
              if (onboardingRequired) {
                state.settings.setupProfile = onboardingProfile;
                if (typeof args?.launchAtLogin === "boolean") {
                  state.settings.launchAtLogin = args.launchAtLogin;
                }
                onboardingRequired = false;
                emit();
              }
              return clone(state);
            case "onboarding_microphone":
              if (args.action === "start" && options.microphoneError)
                throw new Error(options.microphoneError);
              if (args.action === "start") microphoneActive = true;
              if (args.action === "stop") microphoneActive = false;
              return {
                level: microphoneActive ? (options.microphoneLevel ?? 0.12) : 0,
                active: microphoneActive,
              };
            case "open_permission_settings":
              return null;
            case "system_audio_status":
              return state.capabilities.systemAudioStatus;
            case "onboarding_paste_permission":
              return state.capabilities.platform === "macos"
                ? "Accessibility permission is not granted."
                : null;
            case "permission_status":
            case "permission_assistant":
            case "permission_reset": {
              // Mirrors permissions.rs: a reset clears the entry, asks macOS
              // again and reopens the pane with the helper.
              if (command === "permission_reset") {
                if (state.capabilities.platform !== "macos")
                  throw new Error("This permission is needed only on macOS.");
                if (options.permissionResetError)
                  throw new Error(options.permissionResetError);
              }
              if (args.kind === "microphone") {
                // Mirrors the microphone PermissionSpec: never asked shows
                // macOS's prompt (answered with options.microphoneAnswer);
                // denied opens Settings with a helper that has no drag icon.
                const mac = state.capabilities.platform === "macos";
                if (
                  command === "permission_reset" ||
                  (command === "permission_assistant" && args.action === "open")
                ) {
                  if (command === "permission_reset")
                    microphonePermission = "notDetermined";
                  if (
                    microphonePermission === "notDetermined" &&
                    options.microphoneAnswer
                  )
                    microphonePermission = options.microphoneAnswer;
                  microphoneAssistantOpen = microphonePermission === "denied";
                } else if (command === "permission_assistant")
                  microphoneAssistantOpen = false;
                return {
                  kind: "microphone",
                  required: mac,
                  granted: !mac || microphonePermission === "authorized",
                  assistantOpen: microphoneAssistantOpen,
                  title: "Allow SonoJot to use the microphone",
                  body: "Switch SonoJot on in the Microphone list.",
                  staleHint: "Already on but not hearing you?",
                  canReset: mac,
                  draggable: false,
                };
              }
              if (args.kind === "system_audio") {
                // Mirrors the system_audio PermissionSpec: an unanswered
                // permission shows the macOS prompt; a denied one opens Settings.
                const before = state.capabilities.systemAudioStatus;
                if (
                  command === "permission_assistant" &&
                  args.action === "open"
                ) {
                  if (before === "notDetermined" && options.systemAudioAnswer) {
                    publishSystemAudio(options.systemAudioAnswer);
                    emit();
                  }
                  systemAudioAssistantOpen = before === "denied";
                } else if (command === "permission_assistant")
                  systemAudioAssistantOpen = false;
                const current = state.capabilities.systemAudioStatus;
                return {
                  kind: "system_audio",
                  required: state.capabilities.platform === "macos",
                  granted: current === "ready" || current === "unsupported",
                  assistantOpen: systemAudioAssistantOpen,
                  title: "Allow SonoJot to record system audio",
                  body: "Switch SonoJot on under System Audio Recording Only. If it isn't listed, click + under that list and choose SonoJot in Applications, or drag this icon in.",
                  staleHint: "Already on but not recording?",
                  canReset: state.capabilities.platform === "macos",
                  draggable: true,
                };
              }
              if (command === "permission_assistant")
                permissionAssistantOpen =
                  args.action === "open" && !options.permissionGranted;
              if (command === "permission_reset")
                permissionAssistantOpen = !options.permissionGranted;
              const required = state.capabilities.platform === "macos";
              return {
                kind: args.kind,
                required,
                granted: !required || Boolean(options.permissionGranted),
                assistantOpen: permissionAssistantOpen,
                title: "Allow SonoJot to paste",
                body: "Switch SonoJot on in the list. If it isn't listed, click + under the list and choose SonoJot in Applications, or drag this icon into the list.",
                staleHint: "Already on but not working?",
                canReset: required,
                draggable: true,
              };
            }
            case "permission_drag":
              return null;
            case "apply_setup_profile": {
              if (profileApplyError) {
                const message = profileApplyError;
                profileApplyError = null;
                throw new Error(message);
              }
              const choice =
                args.profile === "custom"
                  ? state.settings
                  : hardwareProfile.recommendations[args.profile];
              const speech = library.models.find(
                (model) => model.id === choice?.asrModel,
              );
              if (
                (args.profile !== "custom" ||
                  state.settings.setupProfile === null) &&
                (!speech ||
                  !["installed", "ready", "unloaded"].includes(speech.state))
              ) {
                throw new Error(
                  "Install the selected speech model before applying a setup profile.",
                );
              }
              if (args.profile !== "custom") {
                if (state.settings.setupProfile === null) {
                  state.settings.punctuationRecommendationAcknowledged = true;
                  state.settings.punctuationV2RecommendationAcknowledged = true;
                  state.settings.punctuationV3RecommendationAcknowledged = true;
                }
                state.settings.asrModel = choice.asrModel;
                state.settings.cleanupModel = choice.cleanupModel;
                state.settings.notesModel = choice.notesModel;
                state.settings.proofreader = false;
                state.settings.localProofreader = false;
                state.settings.meetingAsrModel = "";
                aiSettings.backend = "local";
                aiSettings.model = "";
                aiSettings.speechModel = "";
              }
              state.settings.setupProfile = args.profile;
              syncUsedBy();
              emit();
              return clone(state);
            }
            case "get_model_acceleration":
              return {
                textGpu: {
                  available: true,
                  backend: "cuda",
                  devices: ["NVIDIA test GPU"],
                  detail:
                    "Compatible GPU detected. The same downloaded text model can run on CPU or GPU; no second model download is needed.",
                },
                textRuntime: null,
                cpuOnly: state.settings.textAcceleration === "cpu",
                asrRuntime: asrRuntimeOverride ?? {
                  modelId: null,
                  backend: null,
                  compatibility: null,
                  providerRequested: "cpu",
                  providerInitialized: "cpu",
                  deviceIndex: null,
                  executionProof: null,
                },
                speechDetail:
                  "Mock speech detail for UI tests. Installed CPU packages run on CPU. NVIDIA CUDA speech packages need NVIDIA hardware and runtime; runtime use is unverified until measured. AMD is unsupported.",
                ...clone(options.acceleration ?? {}),
              };
            case "set_screen_tab":
              state.tabVisible = args.visible;
              state.tabExpanded =
                args.visible && (args.expanded ?? state.tabExpanded);
              state.tabTemporary =
                state.tabTemporary &&
                args.visible &&
                !args.focus &&
                !args.pinned;
              emit();
              return clone(state);
            case "show_page":
              window.__testNavigatePage(args.page);
              return null;
            case "copy_last_dictation":
              return null;
            case "copy_smart_original":
              if (
                state.resultSessionId !== args.resultSessionId ||
                state.sessionId !== null ||
                !["idle", "error"].includes(state.state) ||
                state.meetingRecording ||
                !["smart_cleanup", "smart_layout", "proofread"].includes(
                  state.publicationStage,
                ) ||
                !state.preModelText ||
                state.preModelText === state.outputText ||
                state.recognitionCompleteness !== "complete"
              ) {
                throw new Error(
                  "This cleaned dictation is no longer current. Review it in Recent dictations.",
                );
              }
              window.__testClipboard = state.preModelText;
              return null;
            case "copy_history_pre_model": {
              const entry = history.find((entry) => entry.id === args.id);
              if (!entry?.preModelText)
                throw new Error("There is no original cleanup text to copy.");
              window.__testClipboard = entry.preModelText;
              return null;
            }
            case "complete_setup":
              if (setupCompletionError) {
                const message = setupCompletionError;
                setupCompletionError = null;
                throw new Error(message);
              }
              return null;
            case "get_download_requirements": {
              const platform =
                state.capabilities.platform === "macos" ? "macos" : "windows";
              return clone(
                options.downloadConsentGroups.filter(
                  (group) =>
                    (group.platform === "all" || group.platform === platform) &&
                    group.models.some((id) => args.ids.includes(id)) &&
                    state.settings.componentAcknowledgments[group.id] !==
                      group.version,
                ),
              );
            }
            case "acknowledge_download_terms":
              for (const { id, version } of args.acknowledgments) {
                const group = options.downloadConsentGroups.find(
                  (group) => group.id === id && group.version === version,
                );
                if (!group)
                  throw new Error(
                    "Review the changed terms before downloading.",
                  );
                state.settings.componentAcknowledgments[id] = version;
              }
              emit();
              return clone(state);
            case "save_settings":
              state.settings = clone(args.settings);
              syncUsedBy();
              emit();
              return clone(state);
            case "start_dictation":
            case "test_microphone":
              if (
                command === "start_dictation" &&
                state.settings.setupProfile === null
              ) {
                state.error =
                  "SETUP_INCOMPLETE: Finish setup to start dictating.";
                emit();
                throw new Error(state.error);
              }
              state.sessionId = nextSession++;
              state.resultSessionId = null;
              state.state = "listening";
              state.audioLevel = 0.45;
              state.interimText = "first keep grock 4.6";
              emit();
              return clone(state);
            case "screen_tab_record":
              if (state.settings.setupProfile === null) {
                state.error =
                  "SETUP_INCOMPLETE: Finish setup to start dictating.";
                state.state = "error";
                emit();
                throw new Error(state.error);
              }
              state.state = "listening";
              state.sessionId = nextSession++;
              emit();
              return clone(state);
            case "stop_dictation":
              state.resultSessionId = state.sessionId;
              state.sessionId = null;
              state.recognitionCompleteness = "complete";
              state.recognitionWarnings = [];
              state.state = "idle";
              state.audioLevel = 0;
              state.interimText = "";
              emit();
              return clone(state);
            case "cancel_dictation":
              state.sessionId = null;
              state.state = "idle";
              state.audioLevel = 0;
              state.interimText = "";
              emit();
              return clone(state);
            case "copy_text":
              window.__testClipboard = args.original
                ? state.originalText
                : state.outputText;
              return null;
            case "copy_history": {
              const entry = history.find((entry) => entry.id === args.id);
              if (!entry) throw new Error("This dictation is no longer saved.");
              window.__testClipboard = args.original
                ? entry.raw
                : entry.published;
              return null;
            }
            case "open_path":
            case "open_punctuation_model_page":
            case "open_model_license":
            case "open_legal_link":
            case "open_download_page":
            case "open_openrouter_privacy":
            case "open_download_license":
            case "export_meeting":
              return null;
            case "export_dictation": {
              const record = history.find((record) => record.id === args.id);
              if (!record)
                throw new Error("This dictation is no longer saved.");
              window.__testDictationExport = {
                id: record.id,
                path: args.path,
                text: record.published,
              };
              return null;
            }
            case "copy_shortcut_command":
              window.__testClipboard = "SonoJot --shortcut toggle";
              return null;
            case "export_meeting_audio": {
              if (audioExportError) {
                const message = audioExportError;
                audioExportError = null;
                throw new Error(message);
              }
              return null;
            }
            case "get_ai_settings":
              checkAiError(command);
              return clone(aiSettings);
            case "save_ai_settings":
              checkAiError(command);
              if (
                args.settings.backend === "local" &&
                state.settings.notesModel === "openrouter"
              )
                throw new Error(
                  "Choose a local Notes model before switching AI processing back to Local.",
                );
              aiSettings = {
                ...aiSettings,
                ...clone(args.settings),
                connected: aiSettings.connected,
                supported: aiSettings.supported,
                help: aiSettings.help,
              };
              return clone(aiSettings);
            case "connect_openrouter":
            case "connect_openrouter_key":
              checkAiError(command);
              if (!aiSettings.supported) throw new Error(aiSettings.help);
              if (options.aiConnectPending) {
                return new Promise((resolve, reject) => {
                  aiConnectPending = { resolve, reject };
                });
              }
              aiSettings = { ...aiSettings, connected: true };
              return clone(aiSettings);
            case "cancel_ai_connect":
              aiConnectPending?.reject(
                new Error("OpenRouter sign-in cancelled."),
              );
              aiConnectPending = null;
              return null;
            case "disconnect_openrouter":
              checkAiError(command);
              if (state.settings.notesModel === "openrouter")
                throw new Error(
                  "Choose a local Notes model before disconnecting OpenRouter.",
                );
              aiSettings = {
                ...aiSettings,
                backend: "local",
                connected: false,
              };
              return clone(aiSettings);
            case "list_ai_models":
              checkAiError(command);
              return clone(
                options.aiRecommendedModels ??
                  aiCatalog.filter((model) => model.id === "mock/text"),
              );
            case "list_ai_catalog":
              checkAiError(command);
              return clone(aiCatalog);
            case "check_ai_model":
              checkAiError(command);
              return clone(
                options.aiModelChecks?.[args.model] ?? {
                  availability: "unknown",
                  privacy: "unknown",
                  variant: null,
                  routes: 0,
                  activeRoutes: 0,
                },
              );
            case "suggest_vocabulary": {
              const suggestions = clone(options.vocabularySuggestions ?? []);
              for (const s of suggestions) {
                if (
                  !learned.some(
                    (e) =>
                      e.heard === s.heard &&
                      (e.text ?? e.written) === s.written,
                  )
                ) {
                  learned.push({
                    id: `mock-review-${learnedSeq++}`,
                    kind: "correction",
                    text: s.written,
                    heard: s.heard,
                    scope: null,
                    sourceIds: [],
                    sourceType: "review",
                    enabled: true,
                    userPinned: false,
                    tier: "suggested",
                    reason: s.reason || "Found in recent dictations",
                  });
                }
              }
              return suggestions;
            }
            case "cancel_vocabulary_suggestions":
              return null;
            case "get_model_library":
              return clone(library);
            case "get_model_updates":
              return clone(modelUpdates);
            case "start_model_update":
              for (const update of modelUpdates)
                if (!args.id || update.id === args.id) update.state = "queued";
              return clone(modelUpdates);
            case "cancel_model_update":
              for (const update of modelUpdates)
                if (update.id === args.id) update.state = "available";
              return clone(modelUpdates);
            case "start_model_install": {
              if (modelInstallError?.id === args.id) {
                const message = modelInstallError.message;
                modelInstallError = null;
                throw new Error(message);
              }
              const entry = library.models.find((item) => item.id === args.id);
              if (!entry) throw new Error(`Unknown mock model: ${args.id}`);
              if (entry.state === "checking")
                throw new Error("Mock guard: model check is still pending.");
              entry.error = null;
              entry.state = "downloading";
              entry.downloadedBytes = Math.floor(entry.totalBytes / 2);
              // Mock of an install job that starts, then stops with the native
              // installer's message (for example the free-space check).
              const jobError = options.installJobErrors?.[args.id];
              if (jobError) {
                entry.downloadedBytes = 0;
                setTimeout(() => {
                  entry.state = "failed";
                  entry.error = jobError;
                  emit();
                }, 200);
              }
              return clone(library);
            }
            case "queue_onboarding_download": {
              // Mock of the setup queue: optional extras wait behind the profile.
              const entry = library.models.find((item) => item.id === args.id);
              if (!entry) throw new Error(`Unknown mock model: ${args.id}`);
              if (!onboardingQueue.includes(args.id))
                onboardingQueue.push(args.id);
              if (!["installed", "ready", "unloaded"].includes(entry.state))
                entry.state = library.models.some(
                  (item) => item.state === "downloading",
                )
                  ? "queued"
                  : "downloading";
              return clone(library);
            }
            case "cancel_model_install": {
              const index = onboardingQueue.indexOf(args.id);
              if (index >= 0) onboardingQueue.splice(index, 1);
              const entry = library.models.find((item) => item.id === args.id);
              if (!entry) throw new Error(`Unknown mock model: ${args.id}`);
              entry.state = "available";
              entry.downloadedBytes = 0;
              entry.error = null;
              return clone(library);
            }
            case "remove_model": {
              if (!args.confirmed)
                throw new Error("Removal needs a confirmed choice.");
              const entry = library.models.find((item) => item.id === args.id);
              if (!entry) throw new Error(`Unknown mock model: ${args.id}`);
              const selectedRoles = ["asrModel", "cleanupModel", "notesModel"]
                .filter((key) => state.settings[key] === entry.id)
                .join(", ");
              if (selectedRoles)
                throw new Error(
                  `Mock guard: ${entry.name} is still selected for ${selectedRoles}. Choose a replacement first.`,
                );
              entry.state = "available";
              entry.downloadedBytes = 0;
              entry.usedBy = [];
              return clone(library);
            }
            case "delete_dictation": {
              if (!args.confirmed)
                throw new Error("Deletion needs a confirmed choice.");
              history = history.filter((item) => item.id !== args.id);
              learned = learned.filter(
                (item) => !item.sourceIds.includes(args.id),
              );
              return clone(state);
            }
            case "delete_all_dictations": {
              if (!args.confirmed)
                throw new Error("Deletion needs a confirmed choice.");
              const deletedCount = history.length;
              history = [];
              learned = learned.filter((item) => !item.userPinned);
              return { deletedCount, snapshot: clone(state) };
            }
            case "count_dictations":
              return history.length;
            case "get_dictation_audio_usage":
              return clone(dictationAudio);
            case "delete_dictation_audio": {
              const deleted = dictationAudio.count;
              dictationAudio = { count: 0, bytes: 0 };
              return { deleted };
            }
            case "save_dictation_correction": {
              const record = history.find((item) => item.id === args.id);
              if (!record)
                throw new Error("That dictation is no longer in history.");
              record.published = args.text;
              let learnedCount = 0;
              if (state.settings.learnFromCorrections) {
                learned.push({
                  id: `mock-learned-${learnedSeq++}`,
                  kind: "correction",
                  text: args.text.slice(0, 120),
                  heard: null,
                  scope: args.scope,
                  sourceIds: [args.id],
                  sourceType: "dictation-correction",
                  enabled: true,
                  userPinned: false,
                });
                learnedCount = 1;
              }
              return { record: clone(record), learnedCount };
            }
            case "get_learning":
              return clone(learned);
            case "save_learning":
              learned = clone(args.entries);
              return clone(learned);
            case "reset_learning": {
              if (!args.confirmed)
                throw new Error("Reset needs a confirmed choice.");
              learned = [];
              return null;
            }
            case "list_dictations":
              return clone(history);
            case "get_vocabulary":
              return clone(vocabulary);
            case "save_vocabulary":
              vocabulary = clone(args.entries);
              return clone(vocabulary);
            case "get_words_overview":
              return {
                words: clone(vocabulary),
                wordMeta: {},
                activeLearned: clone(learned)
                  .filter((e) => e.enabled && e.tier === "active")
                  .map((e) => ({
                    id: e.id,
                    kind: e.heard ? "alias" : "hint",
                    heard: e.heard ?? null,
                    written: e.text ?? e.written ?? "",
                    tier: "active",
                    risk: "nonword",
                    nearCues: [],
                    fixes: e.fixes ?? 2,
                    keeps: e.keeps ?? 0,
                    applied: e.applied ?? 0,
                    reverted: 0,
                    probationLeft: 0,
                    reason: e.reason ?? "You fixed this twice",
                    sources: [],
                    revision: 1,
                    promotedTo: null,
                  })),
                reviewItems: clone(learned)
                  .filter((e) => e.tier !== "active")
                  .map((e) => ({
                    id: e.id,
                    kind: e.heard ? "alias" : "hint",
                    heard: e.heard ?? null,
                    written: e.text ?? e.written ?? "",
                    tier: "suggested",
                    risk: "nonword",
                    nearCues: [],
                    fixes: e.fixes ?? 1,
                    keeps: 0,
                    applied: 0,
                    reverted: 0,
                    probationLeft: 0,
                    reason: e.reason ?? "Fixed once",
                    sources: [],
                    revision: 1,
                    promotedTo: null,
                  })),
                clusters: [],
                suppressedCount: 0,
                lexiconRevision: 1,
              };
            case "confirm_learned_word": {
              const idx = learned.findIndex((e) => e.id === args.id);
              const item = idx >= 0 ? learned.splice(idx, 1)[0] : null;
              const written = args.written || item?.text || "";
              const heard =
                args.kind === "hint"
                  ? written
                  : args.heard || item?.heard || written;
              vocabulary.push({
                id: `confirmed-${Date.now()}`,
                kind: args.kind ?? "replace",
                heard,
                written,
                enabled: true,
                aliases: args.kind === "hint" ? [] : [heard],
                context: args.context ?? [],
                scope: null,
              });
              return {
                overview: {
                  words: clone(vocabulary),
                  wordMeta: {},
                  activeLearned: [],
                  reviewItems: clone(learned).map((e) => ({
                    id: e.id,
                    kind: e.heard ? "alias" : "hint",
                    heard: e.heard ?? null,
                    written: e.text ?? e.written ?? "",
                    tier: "suggested",
                    risk: "nonword",
                    nearCues: [],
                    fixes: 1,
                    keeps: 0,
                    applied: 0,
                    reverted: 0,
                    probationLeft: 0,
                    reason: e.reason ?? "Fixed once",
                    sources: [],
                    revision: 1,
                    promotedTo: null,
                  })),
                  clusters: [],
                  suppressedCount: 0,
                  lexiconRevision: 2,
                },
                undoToken: "mock-undo",
                message: `Saved “${written}” to Words.`,
              };
            }
            case "ignore_learned_word": {
              const idx = learned.findIndex((e) => e.id === args.id);
              const item = idx >= 0 ? learned.splice(idx, 1)[0] : null;
              return {
                overview: {
                  words: clone(vocabulary),
                  wordMeta: {},
                  activeLearned: [],
                  reviewItems: [],
                  clusters: [],
                  suppressedCount: 1,
                  lexiconRevision: 2,
                },
                undoToken: "mock-undo",
                message: `SonoJot won’t suggest “${item?.text ?? ""}” again.`,
              };
            }
            case "confirm_spelling_cluster":
            case "ignore_spelling_cluster":
              return {
                overview: {
                  words: clone(vocabulary),
                  wordMeta: {},
                  activeLearned: [],
                  reviewItems: [],
                  clusters: [],
                  suppressedCount: 0,
                  lexiconRevision: 2,
                },
                undoToken: null,
                message: "Updated.",
              };
            case "undo_lexicon_action":
              return {
                words: clone(vocabulary),
                wordMeta: {},
                activeLearned: [],
                reviewItems: [],
                clusters: [],
                suppressedCount: 0,
                lexiconRevision: 3,
              };
            case "learn_correction":
              vocabulary.push({
                kind: args.kind ?? "replace",
                aliases: args.kind === "hint" ? [] : [args.heard],
                context: args.context ?? [],
                id: "learned",
                heard: args.heard,
                written: args.written,
                enabled: true,
                scope: null,
              });
              return clone(vocabulary);
            case "list_meeting_trash":
              return clone(meetingTrash);
            case "restore_meeting_trash": {
              const row = meetingTrash.find((row) => row.key === args.key);
              if (!row) throw new Error("Saved copy is unavailable.");
              meetings.push({
                ...clone(meetings[0]),
                id: row.id,
                title: row.title,
                status: "transcribed",
                hasAudio: false,
              });
              meetingTrash = meetingTrash.filter((row) => row.key !== args.key);
              state.meetingsRevision += 1;
              emit();
              return row.id;
            }
            case "delete_meeting_trash":
              meetingTrash = meetingTrash.filter((row) => row.key !== args.key);
              return null;
            case "list_meetings":
              return clone(meetings);
            case "search_meetings": {
              const query = args.query.trim().toLowerCase();
              return query
                ? meetings.flatMap((meeting) => {
                    const line = [
                      meeting.title,
                      meeting.notes,
                      meeting.transcript,
                    ]
                      .flatMap((text) => (text ?? "").split("\n"))
                      .find((line) => line.toLowerCase().includes(query));
                    return line ? [{ id: meeting.id, line }] : [];
                  })
                : [];
            }
            case "reassign_meeting_passage": {
              const meeting = meetings.find(
                (meeting) => meeting.id === args.id,
              );
              const relabel = (text, from) =>
                text
                  ?.split("\n")
                  .map((line) => {
                    const match = line.match(/^\[([\d:]+)\] ([^:]+):(.*)$/);
                    return match &&
                      match[1] === args.clock &&
                      (!from || match[2] === from)
                      ? `[${match[1]}] ${args.to}:${match[3]}`
                      : line;
                  })
                  .join("\n");
              meeting.transcript = relabel(meeting.transcript, args.from);
              meeting.cleanedTranscript = relabel(meeting.cleanedTranscript);
              state.meetingsRevision += 1;
              emit();
              return clone(meeting);
            }
            case "get_timed_transcript":
              return { rawTranscript: meetingRaw.get(args.id) ?? null };
            case "meeting_speakers": {
              const meeting = meetings.find(
                (meeting) => meeting.id === args.id,
              );
              return [
                ...new Set(
                  [
                    ...meeting.transcript.matchAll(/^\[[\d:]+\] ([^:]+):/gm),
                  ].map((match) => match[1]),
                ),
              ].map((label) => ({ label, passages: 1 }));
            }
            case "rename_meeting_speaker": {
              const meeting = meetings.find(
                (meeting) => meeting.id === args.id,
              );
              const rename = (text) =>
                text?.replace(
                  /^(\[[\d:]+\] )([^:]+):/gm,
                  (line, clock, name) =>
                    name === args.from ? `${clock}${args.to}:` : line,
                );
              meeting.transcript = rename(meeting.transcript);
              meeting.cleanedTranscript = rename(meeting.cleanedTranscript);
              const names = speakerNames.get(args.id) ?? {};
              for (const name of Object.keys(names))
                if (names[name] === args.from) names[name] = args.to;
              names[args.from] = args.to;
              speakerNames.set(args.id, names);
              state.meetingsRevision += 1;
              emit();
              return clone(meeting);
            }
            case "join_meetings": {
              const parts = args.ids.map((id) =>
                meetings.find((meeting) => meeting.id === id),
              );
              const joined = {
                ...clone(parts[0]),
                id: "joined-meeting",
                title: args.title ?? "Joined meeting",
                source: "joined",
                durationSeconds: parts.reduce(
                  (sum, part) => sum + part.durationSeconds,
                  0,
                ),
                transcript: parts.map((part) => part.transcript).join("\n\n"),
                notes: "",
                cleanedTranscript: null,
              };
              meetings.unshift(joined);
              state.meetingsRevision += 1;
              emit();
              return clone(joined);
            }
            case "discard_meeting": {
              if (!args.confirmed)
                throw new Error("Confirm before discarding the recording.");
              if (state.activeMeetingId !== args.id)
                throw new Error("The recording changed.");
              meetings = meetings.filter((meeting) => meeting.id !== args.id);
              state.meetingRecording = false;
              state.activeMeetingId = null;
              state.meetingLevels = null;
              state.meetingSystemAudio = null;
              state.meetingSourceStatus = [];
              state.meetingsRevision += 1;
              emit();
              return null;
            }
            case "get_meeting":
              return clone(meetings.find((meeting) => meeting.id === args.id));
            case "save_meeting": {
              const meeting = meetings.find(
                (meeting) => meeting.id === args.id,
              );
              Object.assign(meeting, args);
              state.meetingsRevision += 1;
              emit();
              return clone(meeting);
            }
            case "set_meeting_speaker_labels": {
              const meeting = meetings.find(
                (meeting) => meeting.id === args.id,
              );
              if (
                !args.confirmed &&
                (meeting.cleanedTranscript != null ||
                  meeting.transcript.includes("Edited."))
              )
                throw new Error(
                  "Changing speaker labels rebuilds the transcript and replaces your edits.",
                );
              meeting.speakerLabels = args.enabled;
              meeting.cleanedTranscript = null;
              meeting.transcript = args.enabled
                ? "[0:01] Speaker 1: Theirs.\n\n[0:02] You: Mine.\n\n[0:04] Speaker 2: Reply."
                : "[0:01] Other speakers: Theirs.\n\n[0:02] You: Mine.\n\n[0:04] Other speakers: Reply.";
              const names = speakerNames.get(args.id) ?? {};
              meeting.transcript = meeting.transcript.replace(
                /^(\[[\d:]+\] )([^:]+):/gm,
                (line, clock, name) =>
                  names[name] ? `${clock}${names[name]}:` : line,
              );
              state.meetingsRevision += 1;
              emit();
              return clone(meeting);
            }
            case "clean_meeting": {
              const meeting = meetings.find(
                (meeting) => meeting.id === args.id,
              );
              // Fixture output, not an implementation of the native Clean pipeline.
              meeting.cleanedTranscript = meeting.transcript.replace(
                "in, in March",
                "in March",
              );
              state.meetingsRevision += 1;
              emit();
              return clone(meeting);
            }
            case "generate_notes": {
              const meeting = meetings.find(
                (meeting) => meeting.id === args.id,
              );
              meeting.notes = "- Keep 4.6.\n- Preserve the backup.";
              state.meetingsRevision += 1;
              emit();
              return clone(meeting);
            }
            case "transcribe_meeting": {
              const meeting = meetings.find(
                (meeting) => meeting.id === args.id,
              );
              if (
                args.model === "openrouter" &&
                (!aiSettings.connected || !aiSettings.speechModel)
              )
                throw new Error("Choose an OpenRouter speech model in Setup.");
              const model =
                args.model === "openrouter"
                  ? `openrouter:${aiSettings.speechModel}`
                  : (args.model ??
                    (state.settings.meetingAsrModel ||
                      state.settings.asrModel));
              meeting.status = "transcribing";
              state.meetingsRevision += 1;
              emit();
              return new Promise((resolve) => {
                completeTranscription = (patch) => {
                  Object.assign(meeting, clone(patch), {
                    status: "transcribed",
                    transcriptionModel: model,
                    cleanedTranscript: null,
                  });
                  pending = undefined;
                  completeTranscription = undefined;
                  state.meetingsRevision += 1;
                  emit();
                  resolve(clone(meeting));
                };
                pending = () => {
                  completeTranscription = undefined;
                  meeting.status = "cancelled";
                  state.meetingsRevision += 1;
                  emit();
                  resolve(clone(meeting));
                };
              });
            }
            case "cancel_meeting":
              pending?.();
              pending = undefined;
              return null;
            case "delete_meeting":
              meetings = meetings.filter((meeting) => meeting.id !== args.id);
              state.meetingsRevision += 1;
              emit();
              return null;
            case "screen_tab_meeting":
            case "start_meeting": {
              if (
                state.settings.termsAcceptedVersion < 1 ||
                !state.settings.termsAcceptedAt
              ) {
                throw new Error(
                  "TERMS_REQUIRED: Open SonoJot and review the Terms of Use to continue.",
                );
              }
              if (state.settings.setupProfile === null) {
                state.error =
                  "SETUP_INCOMPLETE: Finish setup to record meetings.";
                emit();
                throw new Error(state.error);
              }
              if (!state.settings.meetingConsentAcknowledged) {
                throw new Error(
                  "MEETING_CONSENT_REQUIRED: Review the recording reminder before starting a meeting.",
                );
              }
              // Mirrors system_audio::recording_source and the recorder's notice.
              const status = state.capabilities.systemAudioStatus;
              const saved = state.settings.meetingSource;
              if (command === "start_meeting" && args.source !== saved) {
                throw new Error(
                  "Meeting audio source changed. Review Record from before starting.",
                );
              }
              if (saved === "system" && status === "unsupported") {
                throw new Error(
                  "Recording system audio needs macOS 14.2 or later. Choose Microphone only in Meetings.",
                );
              }
              const recorded =
                saved === "both" && status === "unsupported"
                  ? "microphone"
                  : saved;
              state.meetingSystemAudio =
                recorded !== saved
                  ? "unsupported"
                  : recorded !== "microphone" &&
                      (status === "notDetermined" || status === "denied")
                    ? "permission"
                    : null;
              state.meetingSourceStatus =
                state.meetingSystemAudio === "permission"
                  ? ["System audio is off. Allow it in System Settings."]
                  : [];
              const meeting = {
                ...clone(seed),
                id: "new-meeting",
                createdAt: new Date().toISOString(),
                title: args.title || "Untitled meeting",
                autoNamed: false,
                speakerCount: 0,
                source: recorded,
                status: "recording",
                durationSeconds: 0,
                notes: "",
                transcript: "",
                hasTranscript: false,
                cleanedTranscript: null,
                audioOutages: [],
                missingSeconds: 0,
                transcriptionStoppedAtSeconds: null,
              };
              meetings.push(meeting);
              state.meetingsRevision += 1;
              state.meetingRecording = true;
              state.activeMeetingId = meeting.id;
              emit();
              return clone(meeting);
            }
            case "stop_meeting": {
              const meeting = meetings.find(
                (meeting) => meeting.id === state.activeMeetingId,
              );
              meeting.status = "ready";
              meeting.durationSeconds = 31;
              state.meetingsRevision += 1;
              state.meetingSystemAudio = null;
              state.meetingSourceStatus = [];
              state.meetingRecording = false;
              state.activeMeetingId = null;
              emit();
              return clone(meeting);
            }
            case "import_media": {
              const meeting = {
                ...clone(seed),
                id: "imported",
                title: "Imported recording",
                source: "import",
              };
              meetings.push(meeting);
              state.meetingsRevision += 1;
              emit();
              return clone(meeting);
            }
            case "plugin:dialog|open":
              return "C:/fixture.wav";
            case "plugin:dialog|save": {
              if (dialogSaveQueue.length > 0) {
                const next = dialogSaveQueue.shift();
                if (next === "__HOLD__") {
                  return new Promise((resolve) => {
                    heldDialogResolve = resolve;
                  });
                }
                if (next instanceof Error) throw next;
                return next;
              }
              return "C:/fixture-export.pdf";
            }
            case "get_cli_path":
              return "C:/Program Files/Eavesdropper Next/sonojot-cli.exe";
            case "copy_cli_path":
              window.__testClipboard =
                "C:/Program Files/Eavesdropper Next/sonojot-cli.exe";
              return null;
            case "get_diagnostics":
              return "Isolated UI fixture. No native service was contacted.";
            default:
              throw new Error(`Unhandled test command: ${command}`);
          }
        },
      };
    },
    {
      ...options,
      downloadConsentGroups:
        options.downloadConsentGroups ?? downloadConsentCatalog.groups,
    },
  );
}
