import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Terminal } from "../src/herdr.ts";
import { type Child, observe, Registry, recordNotice, STATE } from "../src/state.ts";

function child(id: string): Child {
  return {
    terminalId: id,
    sessionId: `pi-${id}`,
    name: `name-${id}`,
    parent: "t1",
    state: "starting",
    turn: 0,
    model: "dummy/one",
    sessionDir: "/tmp/log",
    cwd: "/work",
  };
}
function terminal(state: NonNullable<Terminal["status"]>["state"], turn: number): Terminal {
  return { address: "t2", labels: {}, parent: "t1", state: "live", status: { state, app: "pi" }, turn };
}
const answer = { id: "a", text: "result", stop: "stop", input: undefined };

test("child listings stay compact unless full metadata is requested", () => {
  const registry = new Registry("lead", [], () => {});
  assert.equal(registry.list(), "[]");
  registry.save({ ...child("t2"), state: "working" });
  registry.save({
    ...child("t3"),
    state: "done",
    paused: true,
    pending: { key: "k", count: 2, text: "private preview" },
  });
  registry.save({ ...child("t4"), state: "finished", name: undefined, removed: true });

  assert.equal(registry.list(), "t2 name-t2 working\nt3 name-t3 done [manual] [2 pending]\nt4 closed");
  assert.equal(registry.list("ids"), '["t2","t3","t4"]');
  assert.equal(registry.list("ids", ["pi-t3", "name-t2", "t3"]), '["t3","t2"]');
  assert.equal(registry.list("short", ["t4"]), "t4 closed");
  assert.deepEqual(registry.list("full", []), []);
  assert.throws(() => registry.list("full", ["unknown"]), /Not a child/);

  const all = registry.list("full");
  assert.ok(Array.isArray(all));
  assert.equal(all.length, 3);
  assert.deepEqual(registry.list("full", ["t3", "pi-t2"]), [all[1], all[0]]);
  assert.deepEqual(all[1], {
    terminalId: "t3",
    sessionId: "pi-t3",
    name: "name-t3",
    model: "dummy/one",
    cwd: "/work",
    state: "done",
    turn: 0,
    manual: true,
    removed: undefined,
    pending: 2,
  });
});

test("status words, tool calls, compactions and replay do not produce duplicate wakes", () => {
  const c = child("t2");
  assert.ok(!observe(c, terminal("idle", 0)));
  assert.ok(!observe(c, terminal("working", 0)));
  assert.ok(!observe(c, terminal("idle", 1), { ...answer, stop: "aborted" }));
  assert.ok(!observe(c, terminal("done", 2), { ...answer, stop: "toolUse" }));
  assert.equal(c.lastEvent, undefined);
  assert.ok(observe(c, terminal("done", 3), answer));
  assert.ok(!observe(c, terminal("done", 3), answer));
  assert.ok(!observe(c, terminal("done", 4), answer));
  assert.ok(observe(c, terminal("done", 5), { ...answer, id: "b", input: "human steering" }));
  assert.match(c.pending?.text ?? "", /human steering/);
});

test("permission dialogs, quota and process failure are distinct from a successful turn", () => {
  const c = child("t2");
  const blocked = terminal("blocked", 0);
  blocked.status = { state: "blocked", kind: "permission", msg: "Trust project folder?" };
  assert.ok(observe(c, blocked));
  assert.match(c.pending?.text ?? "", /Trust project/);
  assert.ok(!observe(c, blocked));
  assert.ok(observe(c, terminal("error", 1), { ...answer, stop: "error", text: "429: too many requests" }));
  assert.equal(c.state, "usage_limit");
  assert.ok(!observe(c, terminal("error", 1), { ...answer, stop: "error", text: "quota exceeded" }));
  assert.ok(observe(c, terminal("error", 2), { ...answer, stop: "error", text: "offline" }));
  assert.match(c.pending?.text ?? "", /^error/);
  assert.ok(recordNotice(c, "exit", "terminal exited"));
  assert.equal(c.pending?.count, 4);
});

test("policy errors are actionable without classifying normal replies or forwarding rejected text", () => {
  const c = child("t3");
  const text = "Flagged for potential cybersecurity risk. Sensitive details.";
  assert.ok(observe(c, terminal("done", 1), { ...answer, text }));
  assert.equal(c.state, "done");
  const problem = { ...answer, id: "b", stop: "error", text };
  assert.ok(observe(c, terminal("error", 2), problem));
  assert.equal(c.state, "policy_blocked");
  assert.match(c.pending?.text ?? "", /cybersecurity risk/);
  assert.doesNotMatch(c.pending?.text ?? "", /Sensitive details/);
  assert.ok(!observe(c, terminal("error", 2), problem));
  assert.ok(observe(c, terminal("error", 3), { ...problem, text: "Provider finish_reason: content_filter" }));
  assert.equal(c.state, "policy_blocked");
});

test("priority reports bypass routine backlogs without repeating in-flight keys or unpausing children", () => {
  const registry = new Registry("lead", [], () => {});
  for (let i = 0; i < 15; i++) {
    const c = child(`t${i}`);
    observe(c, terminal("done", 1), answer);
    registry.save(c);
  }
  assert.equal(registry.report({ alertsOnly: true }), undefined);
  const busy = child("t20");
  observe(busy, terminal("blocked", 0));
  registry.save(busy);
  assert.equal(registry.report()?.keys.keys().next().value, "t20");
  const first = registry.report({ alertsOnly: true });
  assert.ok(first);
  assert.deepEqual([...first.keys.keys()], ["t20"]);
  const remaining = () => registry.report({ alertsOnly: true, delivered: first.keys });
  assert.equal(remaining(), undefined);
  observe(busy, terminal("error", 1));
  assert.deepEqual([...(remaining()?.keys.keys() ?? [])], ["t20"]);
  busy.paused = true;
  assert.equal(remaining(), undefined);
  busy.paused = false;
  registry.configure({ held: true });
  assert.equal(remaining(), undefined);
});

test("inbox survives reload, never leaks into forks, batches reports and preserves newer notices during delivery", () => {
  const entries: { type: string; customType: string; data: unknown }[] = [];
  const restore = (owner = "lead") =>
    new Registry(owner, entries, (data) => entries.push({ type: "custom", customType: STATE, data }));
  const registry = restore();
  for (const id of ["t2", "t3", "t4"]) {
    const c = child(id);
    c.paused = id === "t4";
    observe(c, terminal("done", 1), answer);
    registry.save(c);
  }
  assert.equal(restore("fork").children.size, 0);
  assert.throws(() => registry.find("t123"), /Not a child/);
  assert.equal(registry.find("name-t4").terminalId, "t4");
  const first = registry.report();
  assert.ok(first);
  assert.equal(first.keys.size, 2);
  assert.doesNotMatch(first.content, /t4/);
  const next = registry.find("pi-t3");
  observe(next, terminal("done", 2), { ...answer, id: "b", text: "newer" });
  registry.save(next);
  registry.acknowledge(first.keys);
  registry.configure({ held: true });
  assert.equal(restore().report(), undefined);
  const resumed = restore();
  resumed.configure({ held: false });
  const second = resumed.report();
  assert.ok(second);
  assert.equal(second.keys.size, 1);
  assert.match(second.content, /newer/);
  resumed.acknowledge(second.keys);
  assert.equal(resumed.report(), undefined);
  const paused = resumed.find("t4");
  paused.paused = false;
  resumed.save(paused);
  assert.match(restore().report()?.content ?? "", /t4/);
});
