// The two local wire protocols SonoJot accepts from outside its window, with
// clients used by both harness layers and servers used by the Layer 1 bridge.
//
// Control socket (control.rs, Linux): one line "press", "release" or "toggle",
//   reply "ok" or "unknown request". `SonoJot --shortcut <action>` is this client.
// CLI channel (cli_protocol.rs, every platform): one JSON request line
//   {version:1, command, args, detach}, one JSON response line
//   {ok, result?, error?}. A Unix socket at <data>/SonoJot/cli.sock, or the
//   named pipe \\.\pipe\SonoJot-cli-<user> on Windows.
import net from "node:net";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

export const CLI_PROTOCOL_VERSION = 1;

function request(endpoint, line, { timeoutMs = 5000, maxBytes = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(endpoint);
    let reply = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`No reply from ${endpoint} within ${timeoutMs} ms.`));
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(line));
    socket.on("data", (chunk) => {
      reply += chunk;
      if (reply.length > maxBytes) socket.destroy(new Error("Reply too large."));
      if (reply.includes("\n")) socket.end();
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(reply.split("\n")[0]);
    });
  });
}

/** Send "press", "release" or "toggle" as `SonoJot --shortcut <action>` does. */
export async function sendShortcut(endpoint, action, options) {
  if (!["press", "release", "toggle"].includes(action)) throw new Error("Use toggle, press or release.");
  const reply = await request(endpoint, `${action}\n`, options);
  if (reply.trim() !== "ok") throw new Error(`SonoJot did not accept the shortcut: ${reply.trim()}`);
  return reply.trim();
}

/** Call one app command over the CLI channel. Resolves with `result`. */
export async function cliInvoke(endpoint, command, args = {}, { detach = false, ...options } = {}) {
  const line = JSON.stringify({ version: CLI_PROTOCOL_VERSION, command, args, detach }) + "\n";
  const raw = await request(endpoint, line, options);
  let response;
  try {
    response = JSON.parse(raw);
  } catch {
    throw new Error(`Malformed CLI reply: ${raw.slice(0, 200)}`);
  }
  if (!response.ok) throw new Error(response.error ?? "The command failed.");
  return response.result ?? null;
}

/** A private endpoint path for a test server: Unix socket or Windows pipe. */
export function privateEndpoint(name) {
  const unique = `${name}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  if (process.platform === "win32") return `\\\\.\\pipe\\sonojot-e2e-${unique}`;
  // Unix socket paths are limited to ~104 bytes; keep them short.
  const dir = join(tmpdir(), "sj-e2e");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, `${unique}.sock`);
}

function lineServer(endpoint, handle) {
  if (process.platform !== "win32" && existsSync(endpoint)) rmSync(endpoint);
  if (process.platform !== "win32") mkdirSync(dirname(endpoint), { recursive: true });
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", async (chunk) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const line = buffer.slice(0, end);
      buffer = "";
      let reply;
      try {
        reply = await handle(line);
      } catch (error) {
        reply = `error: ${error.message}`;
      }
      socket.end(`${reply}\n`);
    });
    socket.on("error", () => {});
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () =>
      resolve({
        endpoint,
        close: () =>
          new Promise((done) =>
            server.close(() => {
              if (process.platform !== "win32" && existsSync(endpoint)) rmSync(endpoint, { force: true });
              done();
            }),
          ),
      }),
    );
  });
}

/** Layer 1: a control socket with control.rs semantics. */
export function serveControlSocket(endpoint, onShortcut) {
  return lineServer(endpoint, async (line) => {
    const action = line.trim();
    if (!["press", "release", "toggle"].includes(action)) return "unknown request";
    await onShortcut(action);
    return "ok";
  });
}

/** Layer 1: a CLI channel with cli_server.rs semantics. */
export function serveCli(endpoint, onCommand) {
  return lineServer(endpoint, async (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return JSON.stringify({ ok: false, error: "Malformed request." });
    }
    if (message.version !== CLI_PROTOCOL_VERSION)
      return JSON.stringify({ ok: false, error: "This CLI and app versions do not match." });
    try {
      const result = await onCommand(message.command, message.args ?? {});
      return JSON.stringify({ ok: true, result: result ?? null });
    } catch (error) {
      return JSON.stringify({ ok: false, error: error.message });
    }
  });
}

/** The real app's CLI endpoint for a data parent (LOCALAPPDATA) and user. */
export function appCliEndpoint({ dataParent, flavorName = "SonoJot", user = process.env.USERNAME ?? "user" }) {
  if (process.platform === "win32") {
    const safe = [...user].filter((c) => /[A-Za-z0-9._-]/.test(c)).slice(0, 64).join("") || "user";
    return `\\\\.\\pipe\\${flavorName}-cli-${safe}`;
  }
  return join(dataParent, flavorName, "cli.sock");
}

/** The real app's control socket (Linux only) for an XDG_RUNTIME_DIR. */
export function appControlEndpoint({ runtimeDir, slug = "sonojot" }) {
  return join(runtimeDir, slug, "control.sock");
}
