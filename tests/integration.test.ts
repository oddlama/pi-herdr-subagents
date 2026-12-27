import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, watch, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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

test("real interactive Pi and hc: fork, wake, inspect, send, hold during quota, change model, continue and close", {
  timeout: 60000,
}, async (t) => {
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
  let parentStep = 0;
  let childStep = 0;
  let child = "";
  let parent = "";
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
      const call = (tool: string, args: object) => respond(res, "", `subagent_${tool}`, args);
      switch (parentStep) {
        case 1:
          assert.match(JSON.stringify(messages[0]), /herdr-subagents\/SKILL.md/);
          return call("spawn", { name: "parser", prompt: "child assignment", fork: true, cwd: work });
        case 2:
          assert.match(input, /terminalId/);
          child = JSON.parse(messages.at(-1).content).terminalId;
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
    models: [{ id: "one" }, { id: "two" }],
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
  try {
    parent = (
      await hc(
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
      )
    ).address;
    await recorded(log, '"held":true', failure);
    assert.equal(parentStep, 6);
    const before = await hc("get", child);
    assert.equal(before.state, "live");
    assert.equal(before.parent, parent);
    assert.equal(before.cwd, work);
    assert.equal(before.notify, false);
    await hc("send", parent, "/reload");
    await hc("send", parent, "/subagents retry");
    await recorded(log, "ready for takeover", failure);
    await hc("send", parent, "/subagents pause parser");
    await recorded(log, '"paused":true', failure);
    await hc("send", child, "human steer");
    await recorded(log, "pane reply", failure);
    assert.equal(parentStep, 10);
    await hc("send", parent, "/subagents resume parser");
    await recorded(log, "integration complete", failure);
    await assert.rejects(hc("get", child), { code: 3 });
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
