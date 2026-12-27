import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { clip } from "./transcript.ts";

const exec = promisify(execFile);

export interface Terminal {
  address: string;
  labels: Record<string, string>;
  parent: string | null;
  state: "live" | "finished";
  status?: {
    app?: string;
    state: "idle" | "working" | "blocked" | "done" | "error";
    msg?: string;
    kind?: string;
  } | null;
  status_ms?: number;
  reason?: string;
  exit_code?: number;
  turn: number;
}

export interface Launch {
  prompt: string;
  cwd?: string;
  name?: string;
  model?: string;
  fork?: boolean;
  allowSubagents?: boolean;
}

export interface Parent {
  owner: string;
  terminal: string;
  cwd: string;
  file?: string;
  model?: string;
  agentDir: string;
  sessionDir?: string;
}

export interface Registration {
  terminalId: string;
  sessionId: string;
  parent: string;
  name?: string;
  cwd: string;
  model: string;
  sessionDir: string;
}

function expand(base: string, value: string) {
  return value === "~"
    ? homedir()
    : value.startsWith("~/")
      ? resolve(homedir(), value.slice(2))
      : resolve(base, value);
}

export function textMessage(text: string) {
  if (!text.trim() || text.includes("\0")) throw new Error("Expected non-empty task text (no NUL bytes)");
  // Pi treats @file, slash commands and shell escapes specially, even without a shell here.
  return /^\s*[@/!]/.test(text) ? `Task:\n${text}` : text;
}

export function launchArgs(parent: Parent, opts: Launch, cwd: string, sessionId: string) {
  const model = opts.model ?? parent.model;
  if (!model || /^-|\s/.test(model)) throw new Error("Supply a model as provider/model-id");
  const sessionDir = parent.sessionDir
    ? expand(parent.cwd, parent.sessionDir)
    : join(parent.agentDir, "sessions", `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
  const args = [
    "run",
    "--bg",
    "--json",
    "--no-notify",
    "--cwd",
    cwd,
    "--parent",
    parent.terminal,
    "--label",
    `pi.owner=${parent.owner}`,
    "--label",
    `pi.child=${sessionId}`,
  ];
  if (opts.name) args.push("--name", opts.name);
  args.push(
    "--",
    "env",
    `PI_HERDR_LEAF=${opts.allowSubagents ? "0" : "1"}`,
    "pi",
    "--agent-dir",
    parent.agentDir,
    "--session-id",
    sessionId,
    "--session-dir",
    sessionDir,
    "--model",
    model,
  );
  if (!opts.allowSubagents) args.push("--exclude-tools", "subagent_*");
  if (opts.name) args.push("--name", opts.name);
  if (opts.fork) {
    if (!parent.file) throw new Error("Cannot fork an ephemeral Pi session. Start a fresh child instead.");
    args.push("--fork", parent.file);
  }
  args.push("--", textMessage(opts.prompt));
  return { args, sessionDir, model };
}

export class HcError extends Error {
  missing = false;
}

export function canClose(t: Terminal) {
  if (t.state === "finished") return true;
  if (t.status?.app !== "pi") return false;
  // Startup idle precedes delivery of the launch prompt; it is not a stopped turn.
  return t.status.state === "done" || t.status.state === "error" || (t.status.state === "idle" && t.turn > 0);
}

export async function sendCommand(
  address: string,
  command: "/quit" | `/model ${string}`,
  signal: AbortSignal,
) {
  // Between two agents hc wraps text in <hc from=...>. A Pi slash command must arrive
  // literally, not become a paid prompt. Keep draft protection and the same core socket.
  const env = { ...process.env };
  if (env.HC_TERMINAL_SOCKET) env.HC_SOCKET = env.HC_TERMINAL_SOCKET;
  delete env.HC_TERMINAL_ID;
  await hc(["send", "--json", "--", address, command], signal, env);
}

export async function hc<T>(args: string[], signal?: AbortSignal, env = process.env): Promise<T> {
  let output: string;
  try {
    const result = await exec("hc", args, {
      env,
      signal,
      timeout: args[0] === "send" ? 85_000 : 15_000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf8",
    });
    output = result.stdout;
  } catch (error) {
    signal?.throwIfAborted();
    const { stderr, code } = error as { stderr?: string; code?: number | string };
    const failure = new HcError(`hc ${args[0]} failed: ${clip(stderr || String(code ?? "timed out"))}`);
    failure.missing = code === 3;
    throw failure;
  }
  try {
    return JSON.parse(output);
  } catch {
    throw new HcError(`hc ${args[0]} returned invalid JSON`);
  }
}

export async function launch(parent: Parent, opts: Launch, signal?: AbortSignal): Promise<Registration> {
  const cwd = await realpath(expand(parent.cwd, opts.cwd ?? "."));
  if (!(await stat(cwd)).isDirectory()) throw new Error(`Not a directory: ${cwd}`);
  const sessionId = randomUUID();
  const { args, sessionDir, model } = launchArgs(parent, opts, cwd, sessionId);
  signal?.throwIfAborted();
  // Once submitted, collect and register the address even if the calling turn is cancelled.
  const { address } = await hc<{ address: string }>(args);
  if (!/^t[a-z0-9]+$/.test(address))
    throw new Error(
      `No local Herdr address returned. Check hc ls --label pi.child=${sessionId} before retrying.`,
    );
  return { terminalId: address, sessionId, parent: parent.terminal, name: opts.name, cwd, model, sessionDir };
}

export function owns(owner: string, child: Registration, t: Terminal) {
  return (
    t.address === child.terminalId &&
    t.parent === child.parent &&
    t.labels?.["pi.owner"] === owner &&
    t.labels?.["pi.child"] === child.sessionId
  );
}

/** An initial or missed snapshot invalidates all cached terminal states. Never infer status from screen text. */
export function watch(owner: string, changed: (address?: string) => void, warn: (message: string) => void) {
  let stopped = false;
  let delay = 500;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stream: ReturnType<typeof spawn>;
  function connect() {
    const proc = spawn("hc", ["events", "--json", "--label", `pi.owner=${owner}`], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    stream = proc;
    let problem = "";
    proc.on("error", (error) => {
      problem = error.message;
    });
    proc.stderr.on("data", (chunk) => {
      problem = clip(String(chunk), 400);
    });
    const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (stopped) return;
      try {
        const { terminals, method, params } = JSON.parse(line);
        if (Array.isArray(terminals) || method === "missed" || params?.type === "missed") {
          delay = 500;
          changed();
        } else if (
          method === "event" &&
          ["status", "turn", "finished", "removed", "lost", "restarted", "labels"].includes(params?.type)
        ) {
          changed(params.terminal);
        }
      } catch {
        problem = "invalid event stream";
        proc.kill();
      }
    });
    proc.once("close", () => {
      lines.close();
      if (stopped) return;
      if (delay === 500) warn(`Herdr events disconnected; reconnecting. ${problem}`);
      timer = setTimeout(connect, delay);
      delay = Math.min(30000, delay * 2);
    });
  }
  connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    stream.kill();
  };
}
