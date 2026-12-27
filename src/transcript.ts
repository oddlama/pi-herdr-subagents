import { type FSWatcher, watch } from "node:fs";
import { type FileHandle, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export function clip(text: string, limit = 1200) {
  const clean = stripVTControlCharacters(text)
    .replace(/\p{Cc}/gu, (c) => (c === "\n" || c === "\t" ? c : " "))
    .trim();
  return clean.length <= limit ? clean : `${clean.slice(0, limit)}… [truncated]`;
}

export function usageLimit(message: string) {
  return /\b429\b|(?:usage|rate|request|spending)[ _-]?limit|insufficient[_ ]quota|quota.{0,30}(?:exceed|exhaust)|too many requests/i.test(
    message,
  );
}

interface Block {
  type: string;
  text?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

interface Entry {
  id: string;
  type: string;
  timestamp: string;
  parentSession?: string;
  modelId?: string;
  provider?: string;
  message?: {
    role: string;
    content?: string | Block[];
    stopReason?: string;
    errorMessage?: string;
    toolName?: string;
    isError?: boolean;
  };
}

function blocks(entry: Entry): Block[] {
  const content = entry.message?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

function describe(entry: Entry) {
  const m = entry.message;
  if (entry.type === "model_change") return `model ${entry.provider}/${entry.modelId}`;
  if (!m) return entry.type;
  if (m.role === "toolResult") return `${m.toolName} ${m.isError ? "failed" : "ok"}`;
  if (m.role !== "assistant") return m.role;
  const calls = blocks(entry)
    .filter((b) => b.type === "toolCall")
    .map((b) => {
      const arg = b.arguments?.path ?? b.arguments?.command;
      return typeof arg === "string" ? `${b.name} ${clip(arg, 100)}` : b.name;
    });
  return `assistant ${calls.length ? `→ ${calls.join(", ")}` : (m.stopReason ?? "")}`;
}

function detail(entry: Entry) {
  const text = blocks(entry)
    .map((b) => {
      if (b.type === "text") return b.text;
      if (b.type === "toolCall") return `${b.name} ${JSON.stringify(b.arguments)}`;
      return undefined;
    })
    .filter(Boolean)
    .join("\n");
  return clip([entry.message?.errorMessage, text].filter(Boolean).join("\n"), 16_000);
}

interface Row {
  id: string;
  event: string;
  offset: number;
  length: number;
  role?: string;
  stop?: string;
}

const MAX_RECORD = 8 * 1024 * 1024;

/** An index of offsets and short event names, never the full transcript. Only complete JSONL lines advance the cursor. */
export class Transcript {
  private path?: string;
  private inode?: number;
  private offset = 0;
  private forkTime = "";
  private rows: Row[] = [];
  private current?: Promise<void>;
  private dirty = false;
  private watcher?: FSWatcher;
  private timer?: ReturnType<typeof setTimeout>;
  private onEntry?: (entry: SessionEntry, forked: boolean) => void;
  private dir: string;
  private id: string;
  model?: string;

  constructor(dir: string, id: string, onEntry?: (entry: SessionEntry, forked: boolean) => void) {
    this.dir = dir;
    this.id = id;
    this.onEntry = onEntry;
  }

  /** Usage can arrive without a Herdr transition (cache warming or a grandchild's bill). */
  follow(warn: (error: unknown) => void) {
    if (this.watcher) return;
    try {
      this.watcher = watch(this.dir, (_event, file) => {
        if (file && !file.endsWith(`_${this.id}.jsonl`)) return;
        if (!this.watcher || this.timer) return;
        this.timer = setTimeout(() => {
          this.timer = undefined;
          this.refresh().catch(warn);
        }, 100);
      });
      this.watcher.on("error", (error) => {
        this.unfollow();
        warn(error);
      });
    } catch (error) {
      // A new worktree may not have a sessions directory until Pi starts up.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn(error);
    }
  }

  unfollow() {
    this.watcher?.close();
    this.watcher = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  refresh() {
    if (this.current) this.dirty = true;
    this.current ??= this.drain();
    return this.current;
  }

  private async drain() {
    try {
      do {
        this.dirty = false;
        await this.update();
      } while (this.dirty);
    } finally {
      this.current = undefined;
    }
  }

  private async update() {
    if (!this.path) {
      const files = await readdir(this.dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return []; // Pi may still be starting or at the trust dialog.
        throw error;
      });
      const file = files.find((f) => f.isFile() && f.name.endsWith(`_${this.id}.jsonl`));
      if (!file) return;
      this.path = join(this.dir, file.name);
    }
    const file = await open(this.path, "r");
    try {
      const { size, ino } = await file.stat();
      if (this.inode !== ino || size < this.offset) {
        this.offset = 0;
        this.rows = [];
        this.inode = ino;
        this.model = undefined;
        this.forkTime = "";
      }
      if (this.offset < size) await this.index(file, size);
    } finally {
      await file.close();
    }
  }

  private async index(file: FileHandle, size: number) {
    let parts: Buffer[] = [];
    let pos = this.offset;
    while (pos < size) {
      const buf = Buffer.allocUnsafe(Math.min(64 * 1024, size - pos));
      const { bytesRead } = await file.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      const chunk = buf.subarray(0, bytesRead);
      let start = 0;
      while (start < bytesRead) {
        const nl = chunk.indexOf(10, start);
        const end = nl === -1 ? bytesRead : nl;
        const length = pos + end - this.offset;
        if (length <= MAX_RECORD) parts.push(chunk.subarray(start, end));
        if (nl === -1) break;
        if (length <= MAX_RECORD) this.add(Buffer.concat(parts).toString("utf8"), length);
        else
          this.rows.push({
            id: `byte-${this.offset}`,
            event: `byte-${this.offset} oversize entry omitted`,
            offset: this.offset,
            length,
          });
        parts = [];
        this.offset = pos + end + 1;
        start = end + 1;
      }
      pos += bytesRead;
    }
  }

  private add(line: string, length: number) {
    let e: Entry;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (!e?.id || !e.type) return;
    if (e.type === "session") {
      if (e.id !== this.id) throw new Error("Unexpected Pi session header");
      if (e.parentSession) this.forkTime = e.timestamp;
      return;
    }
    // A fork copies its ancestor entries verbatim, including earlier completion messages.
    if (e.timestamp < this.forkTime) return;
    this.onEntry?.(e as SessionEntry, !!this.forkTime);
    if (e.type === "model_change") this.model = `${e.provider}/${e.modelId}`;
    if (e.type === "custom" || e.message?.role === "system") return;
    const event = clip(`${e.timestamp?.slice(11, 19)} ${e.id} ${describe(e)}`.replace(/\s+/g, " "), 240);
    this.rows.push({
      id: e.id,
      offset: this.offset,
      length,
      event,
      role: e.message?.role,
      stop: e.message?.stopReason,
    });
  }

  events(limit = 20, after?: string) {
    const i = after ? this.rows.findIndex((row) => row.id === after) : -1;
    if (after && i < 0) throw new Error(`Unknown event cursor: ${after}`);
    const rows = after ? this.rows.slice(i + 1, i + 1 + limit) : this.rows.slice(-limit);
    return rows.map((row) => row.event).join("\n") || "No new recorded events.";
  }

  async entry(id: string) {
    const row = this.rows.find((r) => r.id === id);
    if (!row) throw new Error(`Unknown session entry: ${id}`);
    return `${row.event}\n${await this.read(row)}`;
  }

  async last() {
    const row = this.rows.findLast((r) => r.role === "assistant");
    if (!row) return;
    const user = this.rows.findLast((r) => r.role === "user" && r.offset < row.offset);
    const followup = user && this.rows.find((r) => r.role === "user") !== user;
    return {
      id: row.id,
      stop: row.stop,
      text: await this.read(row),
      input: followup ? clip(await this.read(user), 240) : undefined,
    };
  }

  private async read(row: Row) {
    if (!this.path || row.length > MAX_RECORD) return "Record unavailable or larger than 8 MiB.";
    const file = await open(this.path, "r");
    try {
      const buf = Buffer.allocUnsafe(row.length);
      const { bytesRead } = await file.read(buf, 0, row.length, row.offset);
      const entry: Entry = JSON.parse(buf.toString("utf8", 0, bytesRead));
      if (entry.id !== row.id) throw new Error("Transcript changed; inspect again");
      return detail(entry);
    } finally {
      await file.close();
    }
  }
}
