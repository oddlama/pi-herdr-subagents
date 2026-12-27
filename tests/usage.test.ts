import { strict as assert } from "node:assert";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { type Child, STATE } from "../src/state.ts";
import { UsageLedger, usageSummary } from "../src/usage.ts";

const usage = {
  input: 10,
  output: 6,
  reasoning: 2,
  cacheRead: 11,
  cacheWrite: 5,
  cacheWrite1h: 4,
  totalTokens: 32,
  cost: {
    input: 0.01,
    output: 0.02,
    cacheRead: 0.03,
    cacheWrite: 0.04,
    total: 0.25,
    totalFromProvider: true,
  },
};
const assistant = { role: "assistant", provider: "a", model: "router", responseModel: "physical", usage };
const stamp = "2026-03-01T10:00:00.000Z";
function jsonl(...entries: object[]) {
  return `${entries.map((e) => JSON.stringify({ timestamp: stamp, ...e })).join("\n")}\n`;
}
async function fixture(t: TestContext) {
  const sessionDir = await mkdtemp(join(tmpdir(), "bills-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const child = (sessionId: string): Child => ({
    sessionDir,
    sessionId,
    parent: "t1",
    terminalId: "t2",
    state: "finished",
    turn: 1,
    model: "a/model",
    cwd: "/work",
  });
  const path = (id: string) => join(sessionDir, `now_${id}.jsonl`);
  const entries: SessionEntry[] = [];
  const ledger = () =>
    new UsageLedger(
      entries,
      (record) =>
        entries.push({
          type: "usage",
          id: `receipt-${entries.length}`,
          parentId: null,
          timestamp: stamp,
          ...record,
        }),
      new AbortController().signal,
    );
  return { child, entries, path, ledger };
}

test("native charges preserve response model, provider prices and token splits across replay and forks", async (t) => {
  const { child, entries, path, ledger } = await fixture(t);
  const copied: SessionEntry = {
    type: "usage",
    id: "copied",
    parentId: null,
    timestamp: stamp,
    provider: "a",
    model: "router",
    kind: "cache_warm",
    usage,
  };
  const open = () => ledger().open(child("sub"), (id) => (id === copied.id ? copied : undefined));
  await writeFile(
    path("sub"),
    jsonl(
      { type: "session", id: "sub", parentSession: "parent.jsonl" },
      copied,
      { type: "message", id: "inherited", timestamp: "2026-01-01", message: assistant },
      { type: "message", id: "one", message: assistant },
      { type: "message", id: "nestedTool", message: { role: "toolResult", usage } },
      { type: "compaction", id: "summary", usage },
      { type: "branch_summary", id: "branch", usage },
      { type: "usage", id: "warm", kind: "cache_warm", provider: "b", model: "other", usage },
      { type: "message", id: "bad", message: { ...assistant, usage: { ...usage, input: -1 } } },
      { type: "message", id: "free", message: { role: "toolResult" } },
    ),
  );
  const log = open();
  await Promise.all([log.refresh(), log.refresh()]);
  assert.equal(entries.length, 5);
  const records = entries.filter((e) => e.type === "usage");
  assert.deepEqual(
    records.map((e) => `${e.provider}/${e.model}`),
    ["a/physical", "Tools/summaries", "Tools/summaries", "Tools/summaries", "b/other"],
  );
  for (const record of records) assert.deepEqual(record.usage, usage);
  await open().refresh();
  assert.equal(entries.length, 5);
  await appendFile(
    path("sub"),
    jsonl({ id: "extra", type: "message", message: { ...assistant, stopReason: "aborted" } }),
  );
  await log.refresh();
  assert.equal(entries.length, 6);
  await appendFile(path("sub"), jsonl({ id: "later", type: "message", message: assistant }));
  await ledger()
    .open({ ...child("sub"), usageFinalized: true })
    .refresh();
  assert.equal(entries.length, 6);
  const summary = usageSummary([
    ...entries,
    {
      type: "usage",
      kind: "cache_warm",
      provider: "b",
      model: "other",
      usage,
      id: "local",
      timestamp: stamp,
      parentId: null,
    },
  ]);
  assert.match(summary, /Parent: \$0\.25000 · 32 tokens/);
  assert.match(summary, /Descendants: \$1\.50000 · 192 tokens/);
  assert.match(summary, /Combined: \$1\.75000 · 224 tokens \(70 in, 42 out, 77 cache read, 35 cache write\)/);
});

test("exit recovers unforwarded grandchild usage without duplicating live imports or following inherited registrations", async (t) => {
  const { child, entries, path, ledger } = await fixture(t);
  const link = (owner: string, id: string) => ({
    type: "custom",
    customType: STATE,
    id: `to-${id}`,
    data: { owner, child: child(id) },
  });
  await writeFile(
    path("middle"),
    jsonl(
      { type: "session", id: "middle" },
      link("middle", "leaf"),
      link("other", "unrelated"),
      { type: "message", id: "same", message: assistant },
      {
        type: "usage",
        id: "copy",
        kind: "subagent",
        note: "herdr:leaf:same",
        usage,
        provider: "a",
        model: "physical",
      },
    ),
  );
  await writeFile(
    path("leaf"),
    jsonl(
      { type: "session", id: "leaf" },
      link("leaf", "middle"),
      { type: "message", id: "same", message: assistant },
      { type: "message", id: "missed", message: assistant },
    ),
  );
  await writeFile(
    path("unrelated"),
    jsonl({ type: "session", id: "unrelated" }, { type: "message", id: "bad", message: assistant }),
  );
  for (let i = 0; i < 2; i++) {
    const account = ledger();
    const middle = child("middle");
    await account.finalize(middle, account.open(middle));
  }
  assert.deepEqual(
    entries.map((e) => e.type === "usage" && e.note),
    ["herdr:middle:same", "herdr:leaf:same", "herdr:leaf:missed"],
  );
});
