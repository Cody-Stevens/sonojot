// Simulated end-to-end encrypted sync for Layer 1.
//
// SyncRelay plays the server: it stores accounts, devices and opaque object
// revisions, and never sees a key or plaintext. SyncClient is one computer's
// sync engine behind the `sync_command` IPC command. Objects are sealed with
// AES-256-GCM under a key derived (scrypt) from the recovery code, so a second
// computer can only read them after it enters that code. Words merge per
// entry; meetings merge per field, and a field changed on both sides becomes
// a conflict the user must settle, as the app's own sync does.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";

const KEY_CHECK = "sonojot-e2e-key-check";

export class SyncRelay {
  accounts = new Map();
  requests = [];

  account(email) {
    return this.accounts.get(email);
  }
  log(device, operation, detail = "") {
    this.requests.push({ device, operation, detail });
  }
  /** Everything the server holds, for the "server sees only ciphertext" check. */
  dump() {
    return JSON.stringify(
      [...this.accounts.entries()].map(([email, account]) => ({
        email,
        salt: account.salt?.toString("base64") ?? null,
        keyCheck: account.keyCheck,
        devices: account.devices,
        objects: [...account.objects.entries()],
      })),
    );
  }
}

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function seal(key, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), body: body.toString("base64") };
}

function open(key, sealed) {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
  const text = Buffer.concat([decipher.update(Buffer.from(sealed.body, "base64")), decipher.final()]).toString("utf8");
  return JSON.parse(text);
}

function recoveryCode() {
  const alphabet = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
  const bytes = randomBytes(16);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]);
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join("")).join("-");
}

/** Synced meeting fields. Audio stays local unless uploads are turned on. */
const MEETING_FIELDS = ["title", "transcript", "cleanedTranscript", "notes", "createdAt", "durationSeconds", "source", "speakerCount"];

export class SyncClient {
  constructor({ relay, device, platform = "linux", email = "synthetic@example.test", backend }) {
    this.relay = relay;
    this.device = device;
    this.platform = platform;
    this.email = email;
    this.backend = backend;
    this.key = null;
    this.code = null;
    this.signedIn = false;
    this.recoveryPending = false;
    this.lastSync = undefined;
    /** objectId -> { rev, hash, value } as last agreed with the server. */
    this.base = new Map();
    this.wordConflicts = new Map();
    this.meetingState = new Map();
    this.audioDefault = false;
    this.alwaysDownload = false;
    this.missing = new Set();
  }

  get account() {
    return this.relay.account(this.email);
  }

  status() {
    const account = this.account;
    return {
      signedIn: this.signedIn,
      unlocked: this.signedIn && !!this.key,
      initialized: this.signedIn ? !!account?.keyCheck : null,
      server: "https://sync.e2e.invalid",
      ...(this.signedIn ? { email: this.email, device: this.device } : {}),
      recoveryPending: this.recoveryPending,
      ...(this.lastSync ? { lastSync: this.lastSync } : {}),
      conflicts: this.wordConflicts.size,
      meetings: { errors: 0, retryAt: 0, rateLimited: false, missing: this.missing.size },
      joins: [],
      error: null,
    };
  }

  async command(operation, args = {}) {
    this.relay.log(this.device, operation);
    switch (operation) {
      case "status":
      case "remote_status":
        return this.status();
      case "cancel":
      case "reset_cancel":
        return { cancelled: true };
      case "recovery_copy":
        if (!this.code) throw new Error("No recovery code on this computer.");
        this.backend.clipboard = this.code;
        return { copied: true };
      case "recovery_print":
        return { printed: true };
      case "recovery_download": {
        if (!this.code) throw new Error("No recovery code on this computer.");
        const { writeFileSync } = await import("node:fs");
        const { basename, join } = await import("node:path");
        const file = join(this.backend.outputDir, basename(String(args.path ?? "SonoJot-recovery.txt").replace(/\\/g, "/")));
        writeFileSync(file, `${this.code}\n`);
        return { saved: true };
      }
      case "signin": {
        let account = this.account;
        if (!account) {
          account = { salt: null, keyCheck: null, devices: [], objects: new Map() };
          this.relay.accounts.set(this.email, account);
        }
        if (!account.devices.some((d) => d.id === this.device))
          account.devices.push({ id: this.device, platform: this.platform, joinedAt: Math.floor(Date.now() / 1000) });
        this.signedIn = true;
        return { opened: true };
      }
      case "setup": {
        if (!args.confirmed) throw new Error("Confirm before creating the key.");
        const account = this.account;
        if (account.keyCheck) throw new Error("This account already has an encryption key.");
        this.code = recoveryCode();
        account.salt = randomBytes(16);
        this.key = scryptSync(this.code, account.salt, 32);
        account.keyCheck = seal(this.key, KEY_CHECK);
        this.recoveryPending = true;
        return { unlocked: true };
      }
      case "recovery_show":
        if (!this.code) throw new Error("No recovery code on this computer.");
        return { code: this.code };
      case "recovery_ack":
        this.recoveryPending = false;
        return { saved: true };
      case "recovery_use": {
        const account = this.account;
        const code = String(args.code ?? "").trim().toUpperCase();
        let key;
        try {
          key = scryptSync(code, account.salt, 32);
          if (open(key, account.keyCheck) !== KEY_CHECK) throw new Error();
        } catch {
          throw new Error("That recovery code doesn't match this account.");
        }
        this.key = key;
        this.code = code;
        return { unlocked: true };
      }
      case "pair_wait":
        return this.key ? { unlocked: true } : { waiting: true, advanced: false };
      case "devices":
        return this.account?.devices.map((d) => ({ id: d.id, platform: d.platform, revoked_at: null })) ?? [];
      case "signout":
        this.signedIn = false;
        this.key = null;
        return { signedOut: true };
      case "now":
        return this.syncNow();
      case "conflicts":
        return [...this.wordConflicts.values()].map(({ id, local }) => ({ id, heard: local.heard, written: local.written }));
      case "use_local": {
        const conflict = this.wordConflicts.get(args.id);
        if (!conflict) throw new Error("This conflict is already settled.");
        // Adopt the server revision as the base so the next push wins.
        this.base.set(`word/${args.id}`, { rev: conflict.remoteRev, hash: hash(conflict.remote), value: conflict.remote });
        this.wordConflicts.delete(args.id);
        return { resolved: true };
      }
      case "meeting_status":
        return this.meetingStatus(args.id);
      case "meeting_storage":
        return { used: this.usedBytes(), quota: 100_000_000_000, audio: { audioDefault: this.audioDefault, alwaysDownload: this.alwaysDownload } };
      case "meeting_preferences":
        if ("audioDefault" in args) this.audioDefault = !!args.audioDefault;
        if ("alwaysDownload" in args) this.alwaysDownload = !!args.alwaysDownload;
        return { audioDefault: this.audioDefault, alwaysDownload: this.alwaysDownload };
      case "meeting_audio": {
        const state = this.stateFor(args.id ?? this.backend.currentMeetingId);
        state.audioOverride = args.enabled ?? null;
        return { saved: true };
      }
      case "meeting_field_resolve": {
        const id = args.id ?? this.backend.currentMeetingId;
        const state = this.stateFor(id);
        const field = String(args.field).split("/").at(-1);
        const other = state.fieldConflicts[args.field];
        if (args.useOther) this.backend.patchMeeting(id, { [field]: other });
        delete state.fieldConflicts[args.field];
        return { resolved: true };
      }
      case "meeting_resolve": {
        const state = this.stateFor(args.id ?? this.backend.currentMeetingId);
        state.conflicts = [];
        return { resolved: true };
      }
      case "meeting_delete_resolve": {
        const id = args.id ?? this.backend.currentMeetingId;
        const state = this.stateFor(id);
        state.deleteConflict = false;
        if (args.keep) state.status = "localOnly";
        else {
          state.status = "deleted";
          this.backend.removeMeeting(id);
        }
        return { resolved: true };
      }
      case "meeting_missing_resolve": {
        const account = this.account;
        for (const id of this.missing) {
          if (args.deleteEverywhere) {
            const sealed = seal(this.key, { deleted: true });
            const rev = (account.objects.get(`meeting/${id}`)?.rev ?? 0) + 1;
            account.objects.set(`meeting/${id}`, { rev, ...sealed, by: this.device });
            this.base.set(`meeting/${id}`, { rev, hash: hash({ deleted: true }), value: { deleted: true } });
          } else {
            // Keep: stop asking; the server copy stays for other computers.
            this.base.delete(`meeting/${id}`);
            this.stateFor(id).status = "localOnly";
          }
        }
        this.missing.clear();
        return { resolved: true };
      }
      case "meeting_prioritize":
        return { prioritized: true };
      case "meeting_download":
        return { downloaded: true };
      case "join_ack":
      case "journal_ack":
        return this.status();
      default:
        throw new Error(`The simulated sync engine has no "${operation}" operation.`);
    }
  }

  usedBytes() {
    let total = 0;
    for (const [id, object] of this.account?.objects ?? []) if (id.startsWith("meeting/")) total += object.body.length;
    return total;
  }

  stateFor(id) {
    if (!this.meetingState.has(id))
      this.meetingState.set(id, { status: "pending", audioOverride: null, deleteConflict: false, conflicts: [], fieldConflicts: {} });
    return this.meetingState.get(id);
  }

  meetingStatus(id) {
    const state = this.stateFor(id);
    return {
      status: state.status,
      direction: state.status === "pending" ? "upload" : null,
      audioOverride: state.audioOverride,
      audioEnabled: state.audioOverride ?? this.audioDefault,
      audioAvailable: false,
      deleteConflict: state.deleteConflict,
      conflicts: state.conflicts,
      fieldConflicts: state.fieldConflicts,
    };
  }

  /** One round: pull what changed elsewhere, merge, then push local edits. */
  syncNow() {
    if (!this.key) throw new Error("Unlock sync on this computer first.");
    const account = this.account;
    const words = this.backend.vocabulary;
    const localWords = new Map(words.map((entry) => [entry.id, entry]));
    // Words: per entry three-way merge.
    const wordIds = new Set([...localWords.keys()]);
    for (const id of account.objects.keys()) if (id.startsWith("word/")) wordIds.add(id.slice(5));
    for (const [id] of this.base) if (id.startsWith("word/")) wordIds.add(id.slice(5));
    const nextWords = [];
    for (const id of wordIds) {
      const key = `word/${id}`;
      const remoteObject = account.objects.get(key);
      const remote = remoteObject ? open(this.key, remoteObject) : undefined;
      const base = this.base.get(key);
      const local = localWords.get(id);
      const localChanged = hash(local ?? null) !== (base?.hash ?? hash(null));
      const remoteChanged = (remoteObject?.rev ?? 0) !== (base?.rev ?? 0);
      if (remoteChanged && localChanged && hash(remote ?? null) !== hash(local ?? null) && local && remote && !remote.deleted) {
        this.wordConflicts.set(id, { id, local, remote, remoteRev: remoteObject.rev });
        nextWords.push(local);
        continue;
      }
      if (remoteChanged && !localChanged) {
        if (remote && !remote.deleted) nextWords.push(remote);
        this.base.set(key, { rev: remoteObject.rev, hash: hash(remote?.deleted ? null : remote), value: remote });
        continue;
      }
      if (localChanged) {
        const value = local ?? { deleted: true };
        const rev = (remoteObject?.rev ?? 0) + 1;
        account.objects.set(key, { rev, ...seal(this.key, value), by: this.device });
        this.base.set(key, { rev, hash: hash(local ?? null), value });
        this.relay.log(this.device, "push", key);
      }
      if (local) nextWords.push(local);
    }
    this.backend.replaceVocabulary(nextWords);

    // Meetings: per field merge, deletions need a choice.
    const meetings = this.backend.meetings;
    const ids = new Set(meetings.map((m) => m.id));
    for (const id of account.objects.keys()) if (id.startsWith("meeting/")) ids.add(id.slice(8));
    for (const id of ids) {
      if (this.missing.has(id)) continue;
      const key = `meeting/${id}`;
      const remoteObject = account.objects.get(key);
      const remote = remoteObject ? open(this.key, remoteObject) : undefined;
      const base = this.base.get(key);
      const meeting = meetings.find((m) => m.id === id);
      const state = this.stateFor(id);
      if (state.status === "localOnly" || state.status === "deleted") continue;
      if (meeting && ["recording", "transcribing"].includes(meeting.status)) continue;
      const local = meeting ? Object.fromEntries(MEETING_FIELDS.map((f) => [f, meeting[f] ?? null])) : null;
      const remoteChanged = (remoteObject?.rev ?? 0) !== (base?.rev ?? 0);
      if (remote?.deleted) {
        if (meeting && remoteChanged) {
          // Deleted elsewhere: never delete a local copy silently.
          state.deleteConflict = true;
          state.status = "deletedElsewhere";
        }
        this.base.set(key, { rev: remoteObject.rev, hash: hash(null), value: remote });
        continue;
      }
      if (!meeting) {
        if (remote && remoteChanged) {
          this.backend.addSyncedMeeting({ id, ...remote });
          this.base.set(key, { rev: remoteObject.rev, hash: hash(remote), value: remote });
          state.status = "synced";
        } else if (base && !base.value?.deleted) {
          // Deleted here on purpose: tell the other computers.
          const rev = (remoteObject?.rev ?? 0) + 1;
          account.objects.set(key, { rev, ...seal(this.key, { deleted: true }), by: this.device });
          this.base.set(key, { rev, hash: hash(null), value: { deleted: true } });
          this.relay.log(this.device, "push", `${key} (deleted)`);
        }
        continue;
      }
      const baseValue = base?.value ?? null;
      let merged = { ...local };
      let changedLocally = false;
      if (remote && remoteChanged) {
        for (const field of MEETING_FIELDS) {
          const before = baseValue?.[field] ?? null;
          const mine = local[field];
          const theirs = remote[field];
          const mineChanged = baseValue ? JSON.stringify(mine) !== JSON.stringify(before) : false;
          const theirsChanged = JSON.stringify(theirs) !== JSON.stringify(before);
          if (theirsChanged && mineChanged && JSON.stringify(mine) !== JSON.stringify(theirs)) {
            // Show the synced value, keep this computer's value for the choice.
            state.fieldConflicts[`head/fields/${field}`] = mine;
            merged[field] = theirs;
          } else if (theirsChanged && !mineChanged) merged[field] = theirs;
        }
        this.backend.patchMeeting(id, merged);
      }
      changedLocally = hash(merged) !== (base?.hash ?? "");
      if (changedLocally && !(remote && remoteChanged && hash(merged) === hash(remote))) {
        const rev = (remoteObject?.rev ?? 0) + 1;
        account.objects.set(key, { rev, ...seal(this.key, merged), by: this.device });
        this.base.set(key, { rev, hash: hash(merged), value: merged });
        this.relay.log(this.device, "push", key);
      } else if (remoteObject) this.base.set(key, { rev: remoteObject.rev, hash: hash(merged), value: merged });
      if (!state.deleteConflict) state.status = "synced";
    }
    this.lastSync = Math.floor(Date.now() / 1000);
    return { synced: true, meetings: { errors: 0, retryAt: 0, rateLimited: false, missing: this.missing.size } };
  }

  /** Meetings whose local files vanished (moved drive, deleted outside the app). */
  markMissing(id) {
    this.missing.add(id);
  }
}
