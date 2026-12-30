import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, watch, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

function respond(res: ServerResponse, text: string, tool?: string, args?: object) {
  const delta = tool
    ? {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            type: "function",
            id: `call_${tool}`,
            function: { name: tool, arguments: JSON.stringify(args) },
          },
        ],
      }
    : { role: "assistant", content: text };
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [part, finish_reason] of [
    [delta, null],
    [{}, tool ? "tool_calls" : "stop"],
  ]) {
    const chunk = {
      id: "mock",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "mock",
      choices: [{ index: 0, delta: part, finish_reason }],
      usage: finish_reason
        ? {
            prompt_tokens: 16,
            completion_tokens: 4,
            total_tokens: 20,
            prompt_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 },
          }
        : undefined,
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}

function quota(res: ServerResponse) {
  res.writeHead(429, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      error: { message: "Usage limit reached. Resets at 12:00.", type: "insufficient_quota" },
    }),
  );
}

/** Wait on session writes, never scrape the screen or poll for model state. */
async function recorded(dir: string, marker: string, failure: Promise<never>) {
  const stop = new AbortController();
  const files = watch(dir, { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(20000)]) });
  try {
    for (;;) {
      const changed = files.next();
      changed.catch(() => {});
      const name = (await readdir(dir)).find((name) => name.endsWith(".jsonl"));
      if (name && (await readFile(join(dir, name), "utf8")).includes(marker)) return;
      await Promise.race([changed, failure]);
    }
  } finally {
    stop.abort();
    await files.return?.();
  }
}

interface Request {
  res: ServerResponse;
  input: string;
  model: string;
  messages: { content: string }[];
  tools: unknown;
  isParent: boolean;
  work: string;
  call: (tool: string, args: object) => void;
}

async function startPi(t: TestContext, reply: (request: Request) => void) {
  const home = await mkdtemp(join(tmpdir(), "pi-hc-"));
  const profile = join(home, "agent");
  const log = join(home, "parent-log");
  const work = join(home, "child worktree");
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: process.env.PATH,
    USER: process.env.USER,
    SHELL: process.env.SHELL,
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    HC_SESSION: `test${process.pid}`,
  };
  for (const key of ["RUNTIME_DIR", "DATA_HOME", "CACHE_HOME", "CONFIG_HOME", "STATE_HOME"])
    env[`XDG_${key}`] = join(home, key);
  for (const dir of [
    profile,
    log,
    work,
    ...Object.entries(env)
      .filter(([k]) => k.startsWith("XDG_"))
      .map(([, v]) => String(v)),
  ])
    await mkdir(dir, { mode: 0o700 });
  const hc = async (...args: string[]) => {
    const r = await exec("hc", args, { cwd: home, env, timeout: 12000 });
    return JSON.parse(r.stdout);
  };
  const { promise: failure, reject } = Promise.withResolvers<never>();
  failure.catch(() => {});
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { messages, tools, model } = JSON.parse(body);
      const input = JSON.stringify(messages.at(-1));
      const isParent = tools?.some(
        (tool: { function: { name: string } }) => tool.function.name === "subagent_spawn",
      );
      const call = (tool: string, args: object) => respond(res, "", `subagent_${tool}`, args);
      reply({ res, input, model, messages, tools, isParent, work, call });
    } catch (error) {
      reject(error);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let started = false;
  t.after(async () => {
    try {
      if (started) await hc("server", "stop");
    } finally {
      server.closeAllConnections();
      server.close();
      await rm(home, { recursive: true, force: true });
    }
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const dummy = {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: "mock",
    api: "openai-completions",
    models: ["one", "two"].map((id) => ({
      id,
      cost: { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000 },
    })),
  };
  await writeFile(join(profile, "models.json"), JSON.stringify({ providers: { dummy } }));
  await writeFile(
    join(profile, "settings.json"),
    JSON.stringify({
      packages: [process.cwd()],
      defaultProjectTrust: "never",
      retry: { enabled: false },
      cacheWarming: "off",
    }),
  );
  await hc("server", "start");
  started = true;
  const { address: parent } = await hc(
    "run",
    "--bg",
    "--json",
    "--",
    "pi",
    "--offline",
    "--agent-dir",
    profile,
    "--session-id",
    "lead",
    "--session-dir",
    log,
    "--model",
    "dummy/one",
    "--",
    "parent request",
  );
  const waitFor = (marker: string) => recorded(log, marker, failure);
  const charges = async () => {
    const name = (await readdir(log)).find((name) => name.endsWith(".jsonl"));
    assert.ok(name);
    const data = await readFile(join(log, name), "utf8");
    return data
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((e) => e.type === "usage" && e.kind === "subagent");
  };
  return { hc, work, parent, waitFor, charges };
}

test("real interactive Pi and hc: fork, wake, inspect, send, hold during quota, change model, continue and close", {
  timeout: 60000,
}, async (t) => {
  let parentStep = 0;
  let childStep = 0;
  let child = "";
  const { hc, work, parent, waitFor, charges } = await startPi(
    t,
    ({ isParent, messages, tools, input, model, res, work, call }) => {
      if (!isParent) {
        childStep++;
        assert.doesNotMatch(JSON.stringify(tools ?? []), /subagent_/);
        assert.match(JSON.stringify(messages), /parent request/);
        assert.doesNotMatch(JSON.stringify(messages[0]), /herdr-subagents/);
        if (childStep === 1) {
          assert.match(input, /child assignment/);
          assert.equal(model, "one");
          return respond(res, "child ready");
        }
        if (childStep === 2) {
          assert.match(input, /investigate/);
          return quota(res);
        }
        assert.equal(model, "two");
        if (childStep === 3) {
          assert.match(input, /continue now/);
          return respond(res, "child recovered");
        }
        assert.equal(childStep, 4);
        assert.match(input, /human steer/);
        return respond(res, "pane reply");
      }
      parentStep++;
      switch (parentStep) {
        case 1:
          assert.match(JSON.stringify(messages[0]), /herdr-subagents\/SKILL.md/);
          return call("spawn", { name: "parser", prompt: "child assignment", fork: true, cwd: work });
        case 2:
          assert.match(input, /terminalId/);
          child = JSON.parse(messages[messages.length - 1].content).terminalId;
          return respond(res, "parent resting");
        case 3:
          assert.match(input, /child ready/);
          return call("inspect", { id: child, view: "events" });
        case 4:
          assert.match(input, /assistant stop/);
          assert.doesNotMatch(input, /subagent_spawn/);
          return call("send", { id: child, message: "investigate" });
        case 5:
          assert.match(input, /Submitted/);
          return respond(res, "parent resting again");
        case 6:
          assert.match(input, /usage_limit/);
          return quota(res);
        case 7:
          assert.match(input, /usage_limit/);
          return call("control", { id: child, action: "set_model", model: "dummy/two" });
        case 8:
          assert.match(input, /Selected dummy\/two/);
          return call("send", { id: child, message: "continue now" });
        case 9:
          assert.match(input, /Submitted/);
          return respond(res, "parent resumed");
        case 10:
          assert.match(input, /child recovered/);
          return respond(res, "ready for takeover");
        case 11:
          assert.match(input, /Latest input in pane: human steer/);
          assert.match(input, /pane reply/);
          return call("stop", { id: child, mode: "close" });
        case 12:
          assert.match(input, /Terminal closed and removed/);
          return respond(res, "integration complete");
        default:
          throw new Error(`Unexpected wake: ${input}`);
      }
    },
  );
  try {
    await waitFor('"held":true');
    assert.equal(parentStep, 6);
    const before = await hc("get", child);
    assert.equal(before.state, "live");
    assert.equal(before.parent, parent);
    assert.equal(before.cwd, work);
    assert.equal(before.notify, false);
    await hc("send", parent, "/reload");
    await hc("send", parent, "/subagents retry");
    await waitFor("ready for takeover");
    await hc("send", parent, "/subagents pause parser");
    await waitFor('"paused":true');
    await hc("send", child, "human steer");
    await waitFor("pane reply");
    assert.equal(parentStep, 10);
    await hc("send", parent, "/subagents resume parser");
    await waitFor("integration complete");
    await assert.rejects(hc("get", child), { code: 3 });
    const records = await charges();
    assert.equal(records.length, 3); // no inherited history, zero-usage errors or duplicate imports on reload
    assert.equal(new Set(records.map((e) => e.note)).size, 3);
    for (const { usage } of records) {
      assert.deepEqual([usage.input, usage.output, usage.cacheRead, usage.cacheWrite], [11, 4, 2, 3]);
      assert.equal(usage.cost.total, 0.02);
    }
    assert.equal(childStep, 4);
    assert.equal(parentStep, 12);
  } catch (error) {
    console.error(`Last request: parent ${parentStep}, child ${childStep}`);
    for (const id of [parent, child].filter(Boolean)) {
      const screen = await hc("read", "--json", id).catch(() => undefined);
      if (screen) console.error(screen.text.replace(/\s+/g, " ").slice(-1800));
    }
    throw error;
  }
});

test("a policy block reaches a busy parent during an earlier report, before the next tool turn", {
  timeout: 30000,
}, async (t) => {
  const busy = Promise.withResolvers<ServerResponse>();
  let step = 0;
  const { waitFor } = await startPi(t, ({ isParent, input, messages, res, call }) => {
    if (!isParent) {
      if (input.includes("first task")) return respond(res, "first result");
      assert.match(input, /second task/);
      void busy.promise.then(() => {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "Request flagged for potential cybersecurity risk. Private diagnostic." },
          }),
        );
      });
      return;
    }
    switch (++step) {
      case 1:
        return call("spawn", { name: "first", prompt: "first task" });
      case 2:
        return respond(res, "resting");
      case 3:
        assert.match(input, /first result/);
        return call("spawn", { name: "second", prompt: "second task" });
      case 4:
        assert.match(input, /terminalId/);
        return busy.resolve(res);
      case 5:
        assert.match(input, /second\] Provider blocked the request \(cybersecurity risk\)/);
        assert.doesNotMatch(input, /Private diagnostic|first result/);
        return call("list", { ids: ["second"] });
      case 6:
        assert.match(input, /second policy_blocked/);
        assert.equal(
          messages.filter((m) => JSON.stringify(m).includes("Provider blocked the request")).length,
          1,
        );
        return respond(res, "parent saw blocker");
      default:
        throw new Error(`Unexpected alert: ${input}`);
    }
  });
  await waitFor('"state":"policy_blocked"');
  // Hold the provider stream open across the 250ms batching window. The parent
  // never settles between spawning the second child and its next tool call.
  await delay(500);
  respond(await busy.promise, "", "subagent_list", { mode: "ids" });
  await waitFor("parent saw blocker");
  assert.equal(step, 6);
});

test("native session totals include a paused grandchild exactly once, even after closing both panes", {
  timeout: 60000,
}, async (t) => {
  let root = 0,
    middle = 0;
  const leaf = Promise.withResolvers<ServerResponse>();
  const { hc, parent, waitFor, charges } = await startPi(t, ({ isParent, model, input, res, call }) => {
    if (!isParent) {
      assert.match(input, /leaf assignment/);
      return leaf.resolve(res);
    }
    if (model === "two") {
      switch (++middle) {
        case 1:
          return call("spawn", { name: "worker", prompt: "leaf assignment", fork: true });
        case 2:
          assert.match(input, /terminalId/);
          return respond(res, "nested launched");
        case 3:
          assert.match(input, /leaf done/);
          return call("stop", { id: "worker", mode: "kill" });
        case 4:
          assert.match(input, /Terminal ended/);
          return call("stop", { id: "worker", mode: "close" });
        case 5:
          assert.match(input, /closed and removed/);
          return respond(res, "supervision complete");
      }
    } else {
      switch (++root) {
        case 1:
          return call("spawn", {
            name: "middle",
            prompt: "delegate",
            model: "dummy/two",
            allowSubagents: true,
            fork: true,
          });
        case 2:
          assert.match(input, /terminalId/);
          return respond(res, "root resting");
        case 3:
          assert.match(input, /nested launched/);
          return call("stop", { id: "middle", mode: "close" });
        case 4:
          assert.match(input, /still supervises live children/);
          return respond(res, "waiting for leaf");
        case 5:
          assert.match(input, /supervision complete/);
          return call("stop", { id: "middle", mode: "close" });
        case 6:
          assert.match(input, /closed and removed/);
          return respond(res, "nested complete");
      }
    }
    throw new Error(`Unexpected turn: ${model} ${input}`);
  });
  await waitFor("waiting for leaf");
  await hc("send", "middle", "/subagents pause worker");
  const worker = await hc("get", "worker");
  const note = `herdr:${worker.labels["pi.child"]}:`;
  respond(await leaf.promise, "leaf done");
  // Neither supervisor receives a new prompt while worker is paused, but its bill still propagates.
  await waitFor(note);
  assert.equal(root, 4);
  assert.equal(middle, 2);
  await hc("send", "middle", "/subagents resume worker");
  await waitFor("nested complete");
  const records = await charges();
  assert.equal(records.length, 6);
  assert.equal(records.filter((e) => e.note.startsWith(note)).length, 1);
  await hc("send", parent, "/session");
  await hc("send", parent, "/subagents usage");
  const screen = (await hc("read", "--json", parent)).text.replace(/\s+/g, " ");
  assert.match(screen, /Total: 240/);
  assert.match(screen, /Total: \$0\.240/);
  assert.match(screen, /Descendants: \$0\.12000/);
  assert.match(screen, /Combined: \$0\.24000 · 240 tokens/);
});
