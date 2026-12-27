import { strict as assert } from "node:assert";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canClose, launchArgs, owns, type Terminal, textMessage } from "../src/herdr.ts";
import { Transcript, usageLimit } from "../src/transcript.ts";

const parent = { owner: "lead", terminal: "t2", agentDir: "/agent", cwd: "/src", model: "provider/default" };
const child = {
  parent: "t2",
  sessionId: "sid",
  terminalId: "t3",
  sessionDir: "/sessions",
  cwd: "/work",
  model: "provider/default",
};

test("isolated interactive argv by default, prompt never interpolated into a shell", () => {
  const prompt = '-x "$(echo hello)"\nsecond line';
  const { args, sessionDir } = launchArgs(parent, { prompt }, "/src/work tree", "sid");
  assert.equal(sessionDir, "/agent/sessions/--src-work tree--");
  assert.equal(args.at(-1), prompt);
  assert.equal(args.at(-2), "--");
  for (const arg of [
    "--bg",
    "--no-notify",
    "provider/default",
    "PI_HERDR_LEAF=1",
    "subagent_*",
    "--session-id",
  ])
    assert.ok(args.includes(arg));
  for (const arg of ["--fork", "--approve", "-p", "--no-extensions", "--outlive-parent"])
    assert.ok(!args.includes(arg));
  assert.throws(() => launchArgs(parent, { prompt, fork: true }, "/", "sid"), /ephemeral/);
  const fork = launchArgs(
    { ...parent, file: "/parent.jsonl" },
    { prompt, fork: true, model: "other/override", allowSubagents: true },
    "/",
    "sid",
  );
  assert.equal(fork.args[fork.args.indexOf("--fork") + 1], "/parent.jsonl");
  assert.ok(fork.args.includes("other/override"));
  assert.ok(!fork.args.includes("--exclude-tools"));
  assert.equal(textMessage(" /quit"), "Task:\n /quit");
  assert.throws(() => textMessage("   "));
});

test("close is for settled Pi turns or exited terminals, never startup, work or approval prompts", () => {
  const t: Terminal = { address: "t3", state: "live", labels: {}, parent: "t2", turn: 1 };
  for (const state of ["working", "blocked", "done", "idle", "error"] as const) {
    assert.equal(canClose({ ...t, status: { app: "pi", state } }), !["working", "blocked"].includes(state));
  }
  assert.ok(!canClose({ ...t, turn: 0, status: { state: "idle", app: "pi" } }));
  assert.ok(!canClose({ ...t, status: { state: "done", app: "other" } }));
  assert.ok(!canClose(t));
  assert.ok(canClose({ ...t, state: "finished" }));
});

test("addresses alone never confer ownership", () => {
  const term = {
    address: "t3",
    state: "live" as const,
    turn: 0,
    parent: "t2",
    labels: { "pi.owner": "lead", "pi.child": "sid" },
  };
  assert.ok(owns("lead", child, term));
  assert.ok(!owns("fork", child, term));
  assert.ok(!owns("lead", child, { ...term, parent: "t1" }));
  assert.ok(!owns("lead", child, { ...term, labels: { ...term.labels, "pi.child": "other" } }));
});

test("transcript ignores fork history and partial writes, indexes UTF-8 by byte, and only returns requested content", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "transcript-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "now_sid.jsonl");
  const transcript = new Transcript(dir, "sid");
  const row = (id: string, role: string, content: unknown, fields = {}, timestamp = "2026-02-02") =>
    JSON.stringify({ id, type: "message", timestamp, message: { role, content, ...fields } });
  const header = JSON.stringify({
    type: "session",
    id: "sid",
    parentSession: "other",
    timestamp: "2026-01-02",
  });
  await writeFile(
    path,
    [
      header,
      row("old", "assistant", "old answer", {}, "2025-01-01"),
      row("a", "user", "prompt"),
      row(
        "b",
        "assistant",
        [
          { type: "thinking", thinking: "private" },
          { type: "toolCall", name: "read", arguments: { path: "🦊" } },
        ],
        { stopReason: "toolUse" },
      ),
      row("c", "toolResult", "big data".repeat(25000), { toolName: "read" }),
      "invalid",
      row("d", "user", "please investigate"),
      row("e", "assistant", [{ type: "text", text: "final answer" }], { stopReason: "stop" }),
    ].join("\n"),
  );
  await transcript.refresh();
  assert.doesNotMatch(transcript.events(), /old|big data|prompt|private|final|stop/);
  assert.match(transcript.events(1, "a"), /read 🦊/);
  await appendFile(path, "\n");
  await transcript.refresh();
  assert.equal((await transcript.last())?.input, "please investigate");
  assert.equal((await transcript.last())?.text, "final answer");
  assert.match(await transcript.entry("c"), /big data.*truncated/);
  assert.doesNotMatch(await transcript.entry("b"), /private/);
  assert.equal(transcript.events(1, "e"), "No new recorded events.");
  assert.throws(() => transcript.events(1, "old"));
  await writeFile(
    path,
    `${header}\n${row("f", "assistant", [], { stopReason: "error", errorMessage: "Usage limit reached; resets at 14:00" })}\n`,
  );
  await transcript.refresh();
  assert.ok(usageLimit((await transcript.last())?.text ?? ""));
  assert.equal(transcript.events().split("\n").length, 1);
});
