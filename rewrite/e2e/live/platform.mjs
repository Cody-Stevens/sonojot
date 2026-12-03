// Operating-system pieces of the Layer 2 live runner: finding the binary,
// an isolated environment, launching and stopping the app with its whole
// process tree, OS window screenshots and a clipboard guard.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const platform = process.platform;
const rewrite = fileURLToPath(new URL("../..", import.meta.url));
const exe = platform === "win32" ? ".exe" : "";

const has = (command) => {
  const probe = platform === "win32" ? spawnSync("where", [command], { stdio: "ignore" }) : spawnSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
  return probe.status === 0;
};

/** Candidate binaries, newest build first, installed app last. */
export function findBinary(explicit) {
  if (explicit) return existsSync(explicit) ? explicit : null;
  if (process.env.SONOJOT_BINARY && existsSync(process.env.SONOJOT_BINARY)) return process.env.SONOJOT_BINARY;
  const targets = [process.env.CARGO_TARGET_DIR, join(rewrite, "src-tauri", "target")].filter(Boolean);
  const built = targets.flatMap((t) => ["release", "debug"].map((profile) => join(t, profile, `sonojot${exe}`))).filter(existsSync);
  if (built.length) return built[0];
  const installed = {
    linux: ["/usr/bin/SonoJot", "/usr/local/bin/SonoJot", "/opt/SonoJot/SonoJot"],
    darwin: ["/Applications/SonoJot.app/Contents/MacOS/SonoJot", join(homedir(), "Applications/SonoJot.app/Contents/MacOS/SonoJot")],
    win32: [join(process.env.LOCALAPPDATA ?? "", "SonoJot", "SonoJot.exe"), join(process.env.LOCALAPPDATA ?? "", "Programs", "SonoJot", "SonoJot.exe"), join(process.env.ProgramFiles ?? "C:/Program Files", "SonoJot", "SonoJot.exe")],
  }[platform] ?? [];
  return installed.find(existsSync) ?? null;
}

/** The signed-in user's real SonoJot data folder (read only: settings template, models). */
export function userDataDir() {
  if (platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "SonoJot");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "SonoJot");
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "SonoJot");
}

/**
 * A private data parent, config, cache and runtime folder for this run.
 * LOCALAPPDATA wins on every platform (store::data_parent_from), so the app
 * and its CLI socket live under `<run>/data/SonoJot`. On Linux a private
 * XDG_RUNTIME_DIR also gives the run its own control socket and keeps it
 * away from Hyprland (no shortcut binds are written to the user's config).
 */
export function isolatedEnv(runDir, { testAudio, modelsDir }) {
  const dirs = {
    data: join(runDir, "data"),
    config: join(runDir, "config"),
    cache: join(runDir, "cache"),
    state: join(runDir, "state"),
    runtime: join(runDir, "rt"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  if (platform !== "win32") chmodSync(dirs.runtime, 0o700);
  const env = { ...process.env, LOCALAPPDATA: dirs.data, SONOJOT_TEST_AUDIO: testAudio, SONOJOT_MODELS: modelsDir };
  if (platform === "linux") {
    const realRuntime = process.env.XDG_RUNTIME_DIR;
    Object.assign(env, {
      XDG_CONFIG_HOME: dirs.config,
      XDG_CACHE_HOME: dirs.cache,
      XDG_STATE_HOME: dirs.state,
      XDG_DATA_HOME: dirs.data,
      XDG_RUNTIME_DIR: dirs.runtime,
    });
    delete env.HYPRLAND_INSTANCE_SIGNATURE;
    delete env.DBUS_SESSION_BUS_ADDRESS;
    // Keep the display reachable with an absolute socket path.
    if (realRuntime && process.env.WAYLAND_DISPLAY && !process.env.WAYLAND_DISPLAY.startsWith("/"))
      env.WAYLAND_DISPLAY = join(realRuntime, process.env.WAYLAND_DISPLAY);
    if (realRuntime && existsSync(join(realRuntime, "pulse", "native"))) env.PULSE_SERVER = `unix:${join(realRuntime, "pulse", "native")}`;
  }
  return { env, dirs };
}

/** Copy the speech, punctuation and runtime models the run needs (never touches the originals). */
export function stageModels(source, target, log) {
  mkdirSync(target, { recursive: true });
  if (!source || !existsSync(source)) {
    log(`No models folder at ${source}; the app will report missing models.`);
    return false;
  }
  cpSync(source, target, { recursive: true, force: false, errorOnExist: false, verbatimSymlinks: true });
  return true;
}

/** Launch the app in its own process group (Linux: inside a private D-Bus session). */
export function launch(binary, env, logFile) {
  const out = { stdio: ["ignore", "pipe", "pipe"], env, detached: platform !== "win32" };
  const args = platform === "linux" && has("dbus-run-session") ? ["dbus-run-session", ["--", binary]] : [binary, []];
  const child = spawn(args[0], args[1], out);
  const chunks = [];
  child.stdout.on("data", (d) => chunks.push(d));
  child.stderr.on("data", (d) => chunks.push(d));
  const flush = () => writeFileSync(logFile, Buffer.concat(chunks));
  child.on("exit", flush);
  return { child, flush, privateBus: args[0] === "dbus-run-session" };
}

/** Every live process descended from `root` (inclusive). */
export function processTree(root) {
  let table = [];
  try {
    if (platform === "linux") {
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
          const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
          table.push({ pid: Number(entry), ppid: Number(after[1]), name: comm });
        } catch {}
      }
    } else if (platform === "darwin") {
      table = execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" })
        .trim().split("\n").map((l) => l.trim().split(/\s+/)).map(([pid, ppid, ...name]) => ({ pid: +pid, ppid: +ppid, name: name.join(" ") }));
    } else {
      const json = execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      table = JSON.parse(json).map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name }));
    }
  } catch {
    return [];
  }
  const out = [];
  const queue = [root];
  while (queue.length) {
    const pid = queue.shift();
    const row = table.find((p) => p.pid === pid);
    if (row) out.push(row);
    for (const child of table.filter((p) => p.ppid === pid)) queue.push(child.pid);
  }
  return out;
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Stop the whole tree: process group on Unix, taskkill /T on Windows. */
export function killTree(pid) {
  if (platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" });
  else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {}
  }
}

export function forceKillTree(pid) {
  if (platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" });
  else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
}

/**
 * Screenshot the app's own windows. Linux: Hyprland geometry + grim, else
 * X11 (import/xwd) or a full-output grim/scrot. macOS: screencapture of the
 * window bounds from System Events. Windows: PowerShell CopyFromScreen of
 * each top-level window's rectangle. Returns [{ path, method, title }].
 */
export function captureWindows(pids, outBase) {
  const shots = [];
  const pidSet = new Set(pids);
  mkdirSync(dirname(outBase), { recursive: true });
  if (platform === "linux") {
    if (process.env.HYPRLAND_INSTANCE_SIGNATURE && has("hyprctl") && has("grim")) {
      try {
        const clients = JSON.parse(execFileSync("hyprctl", ["clients", "-j"], { encoding: "utf8" }));
        const ours = clients.filter((c) => pidSet.has(c.pid) && c.mapped !== false && !c.hidden && c.size[0] > 20 && c.size[1] > 20);
        ours.forEach((client, index) => {
          const path = `${outBase}-${index}.png`;
          const geometry = `${client.at[0]},${client.at[1]} ${client.size[0]}x${client.size[1]}`;
          const r = spawnSync("grim", ["-g", geometry, path]);
          if (r.status === 0) shots.push({ path, method: `grim -g ${geometry}`, title: client.title, size: client.size });
        });
        if (shots.length) return shots;
      } catch {}
    }
    if (process.env.DISPLAY && has("import")) {
      const path = `${outBase}-screen.png`;
      if (spawnSync("import", ["-window", "root", path]).status === 0) return [{ path, method: "import -window root", title: "screen" }];
    }
    if (process.env.DISPLAY && has("xwd") && has("convert")) {
      const xwd = `${outBase}.xwd`;
      if (spawnSync("xwd", ["-root", "-silent", "-out", xwd]).status === 0 && spawnSync("convert", [xwd, `${outBase}-screen.png`]).status === 0)
        return [{ path: `${outBase}-screen.png`, method: "xwd -root", title: "screen" }];
    }
    for (const [tool, args] of [["grim", []], ["scrot", ["-o"]]]) {
      const path = `${outBase}-screen.png`;
      if (has(tool) && spawnSync(tool, [...args, path]).status === 0) return [{ path, method: tool, title: "screen" }];
    }
    return shots;
  }
  if (platform === "darwin") {
    const script = 'tell application "System Events" to tell (first process whose name is "SonoJot") to get {position, size} of every window';
    const r = spawnSync("osascript", ["-e", script], { encoding: "utf8" });
    const numbers = (r.stdout ?? "").match(/-?\d+/g)?.map(Number) ?? [];
    for (let i = 0; i + 3 < numbers.length; i += 4) {
      const [x, y, w, h] = numbers.slice(i, i + 4);
      if (w < 20 || h < 20) continue;
      const path = `${outBase}-${i / 4}.png`;
      if (spawnSync("screencapture", ["-x", "-R", `${x},${y},${w},${h}`, path]).status === 0) shots.push({ path, method: `screencapture -R ${x},${y},${w},${h}`, title: "SonoJot" });
    }
    if (!shots.length && spawnSync("screencapture", ["-x", `${outBase}-screen.png`]).status === 0)
      shots.push({ path: `${outBase}-screen.png`, method: "screencapture -x", title: "screen" });
    return shots;
  }
  // Windows
  const ps = `
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public class W { public delegate bool E(IntPtr h, IntPtr p);
 [DllImport("user32.dll")] public static extern bool EnumWindows(E e, IntPtr p);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
 public struct R { public int L, T, Rt, B; } }
"@
$pids = @(${[...pidSet].join(",")})
$i = 0
[W]::EnumWindows({ param($h, $p) $id = 0; [void][W]::GetWindowThreadProcessId($h, [ref]$id)
  if ($pids -contains $id -and [W]::IsWindowVisible($h)) { $r = New-Object W+R; [void][W]::GetWindowRect($h, [ref]$r)
    $w = $r.Rt - $r.L; $hh = $r.B - $r.T
    if ($w -gt 20 -and $hh -gt 20) { $bmp = New-Object System.Drawing.Bitmap $w, $hh; $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($r.L, $r.T, 0, 0, $bmp.Size); $path = "${outBase.replace(/\\/g, "\\\\")}-$i.png"; $bmp.Save($path); $g.Dispose(); $bmp.Dispose()
      Write-Output "$path|$($r.L),$($r.T) $($w)x$($hh)"; $script:i++ } }
  return $true }, [IntPtr]::Zero) | Out-Null`;
  const r = spawnSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8" });
  for (const line of (r.stdout ?? "").split(/\r?\n/).filter(Boolean)) {
    const [path, geometry] = line.split("|");
    shots.push({ path, method: `CopyFromScreen ${geometry}`, title: "SonoJot" });
  }
  return shots;
}

/**
 * The app copies every delivered dictation to the clipboard. Save the
 * user's text clipboard first and put it back afterwards.
 */
export function clipboardGuard(log) {
  let saved = null;
  let kind = null;
  try {
    if (platform === "linux" && process.env.WAYLAND_DISPLAY && has("wl-paste")) {
      const types = spawnSync("wl-paste", ["--list-types"], { encoding: "utf8", timeout: 3000 }).stdout ?? "";
      if (/text\/plain|UTF8_STRING|TEXT/.test(types)) {
        saved = spawnSync("wl-paste", ["--no-newline"], { timeout: 3000 }).stdout;
        kind = "wl";
      } else log("Clipboard holds no text (or is empty); nothing to restore.");
    } else if (platform === "darwin") {
      saved = spawnSync("pbpaste", [], { timeout: 3000 }).stdout;
      kind = "mac";
    } else if (platform === "win32") {
      saved = spawnSync("powershell", ["-NoProfile", "-Command", "Get-Clipboard -Raw"], { timeout: 5000 }).stdout;
      kind = "win";
    }
  } catch (error) {
    log(`Could not read the clipboard: ${error.message}`);
  }
  return {
    restore() {
      if (saved === null || !kind) return false;
      try {
        if (kind === "wl") spawnSync("wl-copy", [], { input: saved, timeout: 3000 });
        else if (kind === "mac") spawnSync("pbcopy", [], { input: saved, timeout: 3000 });
        else spawnSync("powershell", ["-NoProfile", "-Command", "$input | Set-Clipboard"], { input: saved, timeout: 5000 });
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** Optional spoken fixture from a local text-to-speech engine. */
export function synthesizeSpeech(text, path) {
  if (platform === "darwin" && has("say")) {
    const r = spawnSync("say", ["-o", path, "--file-format=WAVE", "--data-format=LEI16@16000", text]);
    if (r.status === 0) return "macOS say";
  }
  if (platform === "win32") {
    const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo 16000, ([System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen), ([System.Speech.AudioFormat.AudioChannel]::Mono); $s.SetOutputToWaveFile('${path.replace(/'/g, "''")}', $f); $s.Speak('${text.replace(/'/g, "''")}'); $s.Dispose()`;
    if (spawnSync("powershell", ["-NoProfile", "-Command", ps]).status === 0 && existsSync(path)) return "Windows SAPI";
  }
  for (const tool of ["espeak-ng", "espeak"]) {
    if (has(tool) && spawnSync(tool, ["-w", path, text]).status === 0) return tool;
  }
  return null;
}
