import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  canClose,
  HcError,
  hc,
  type Launch,
  launch,
  owns,
  sendCommand,
  type Terminal,
  watch,
} from "./herdr.ts";
import { type Child, hasAlert, observe, REPORT, Registry, recordNotice, STATE } from "./state.ts";
import { clip, type Transcript } from "./transcript.ts";
import { UsageLedger, usageSummary } from "./usage.ts";

export type Action = "send" | "interrupt" | "close" | "kill" | "set_model";
export interface Inspection {
  view?: "events" | "last" | "entry" | "screen";
  limit?: number;
  after?: string;
  entryId?: string;
}

/** One per active parent branch. All async callbacks belong to this lifetime, never to the next /resume. */
export class Supervisor {
  registry: Registry;
  private pi: ExtensionAPI;
  private ctx: ExtensionContext;
  private agentDir: string;
  private lifetime = new AbortController();
  private unwatch?: () => void;
  private refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private running = new Map<string, Promise<void>>();
  private logs = new Map<string, Transcript>();
  private usage: UsageLedger;
  private actions = new Map<string, AbortController>();
  private ending = new Set<string>();
  private batch?: ReturnType<typeof setTimeout>;
  private queued?: Map<string, string>;
  private delivered = new Map<string, string>();
  private dialog = false;
  private warning?: string;

  constructor(pi: ExtensionAPI, ctx: ExtensionContext, agentDir: string) {
    this.pi = pi;
    this.ctx = ctx;
    this.agentDir = agentDir;
    this.registry = new Registry(ctx.sessionManager.getSessionId(), ctx.sessionManager.getBranch(), (data) =>
      pi.appendEntry(STATE, data),
    );
    this.usage = new UsageLedger(
      ctx.sessionManager.getEntries(),
      (record) => pi.appendUsage(record),
      this.lifetime.signal,
    );
    for (const child of this.registry.children.values()) {
      if (child.state === "finished" && !child.usageFinalized) void this.finalizeUsage(child);
    }
    this.subscribe();
    this.render();
    this.schedule();
  }

  close() {
    this.lifetime.abort();
    for (const log of this.logs.values()) log.unfollow();
    this.unwatch?.();
    for (const timer of this.refreshTimers.values()) clearTimeout(timer);
    clearTimeout(this.batch);
    this.ctx.ui.setWidget(STATE, undefined);
  }

  private subscribe() {
    if (this.unwatch || !this.live().length) return;
    this.unwatch = watch(
      this.registry.owner,
      (address) => {
        for (const child of this.live()) if (!address || address === child.terminalId) this.request(child);
      },
      (message) => this.warn(message),
    );
  }

  private warn(message: string) {
    if (this.lifetime.signal.aborted || this.warning === message) return;
    this.warning = message;
    this.ctx.ui.notify(clip(message, 500), "warning");
  }

  live() {
    return [...this.registry.children.values()].filter((c) => c.state !== "finished");
  }

  private log(child: Child) {
    let log = this.logs.get(child.sessionId);
    if (!log) {
      log = this.usage.open(child, (id) => this.ctx.sessionManager.getEntry(id));
      this.logs.set(child.sessionId, log);
    }
    return log;
  }

  async spawn(options: Launch, ctx: ExtensionContext, signal?: AbortSignal) {
    const terminal = process.env.HC_TERMINAL_ID;
    if (!terminal) throw new Error("Start Pi in a Herdr terminal first.");
    const registration = await launch(
      {
        terminal,
        owner: this.registry.owner,
        cwd: ctx.cwd,
        file: ctx.sessionManager.getSessionFile(),
        agentDir: this.agentDir,
        sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR || this.pi.getSettings().sessionDir,
        model: ctx.model && `${ctx.model.provider}/${ctx.model.id}`,
      },
      options,
      signal,
    );
    this.lifetime.signal.throwIfAborted();
    const child = { ...registration, state: "starting", turn: 0 };
    this.registry.save(child);
    this.subscribe();
    this.request(child);
    this.render();
    return { terminalId: child.terminalId, sessionId: child.sessionId };
  }

  /** Collapse status + turn into a single authoritative get; also catches a child that finished before registration. */
  private request(child: Child, retry = false) {
    const id = child.terminalId;
    if (this.lifetime.signal.aborted || this.refreshTimers.has(id) || child.state === "finished") return;
    this.refreshTimers.set(
      id,
      setTimeout(
        () => {
          this.refreshTimers.delete(id);
          const previous = this.running.get(id) ?? Promise.resolve();
          const next = previous
            .then(() => this.refresh(child))
            .catch((error) => {
              this.warn(`Could not refresh ${id}: ${error}`);
              // Retry a transient read once. Never poll a terminal whose ownership changed.
              if (!retry && error instanceof HcError) this.request(child, true);
            })
            .finally(() => {
              if (this.running.get(id) === next) this.running.delete(id);
            });
          this.running.set(id, next);
        },
        retry ? 1500 : 50,
      ),
    );
  }

  async usageOverview() {
    await Promise.all(this.live().map((c) => this.log(c).refresh()));
    this.lifetime.signal.throwIfAborted();
    return usageSummary(this.ctx.sessionManager.getEntries());
  }

  private async finalizeUsage(c: Child) {
    try {
      await this.usage.finalize(c, this.log(c));
      if (this.lifetime.signal.aborted) return;
      c.usageFinalized = true;
      this.registry.save(c);
    } catch (error) {
      this.warn(`Could not finalize usage for ${c.terminalId}: ${error}`);
    } finally {
      this.logs.delete(c.sessionId);
    }
  }

  private async get(c: Child, signal: AbortSignal) {
    const t = await hc<Terminal>(["get", "--json", c.terminalId], signal);
    if (!owns(this.registry.owner, c, t))
      throw new Error(`Herdr ownership mismatch for ${c.terminalId}; refusing access.`);
    return t;
  }

  private finish(c: Child, reason: string, expected = false) {
    if (c.state === "finished" || this.lifetime.signal.aborted) return;
    c.state = "finished";
    if (expected) c.pending = undefined;
    else recordNotice(c, "exit", `terminal exited: ${reason}. Check work before resuming.`);
    this.registry.save(c);
    if (!this.live().length) {
      this.unwatch?.();
      this.unwatch = undefined;
    }
    this.render();
    this.schedule();
    return this.finalizeUsage(c);
  }

  private async refresh(c: Child) {
    const signal = this.lifetime.signal;
    if (signal.aborted || c.state === "finished" || this.ending.has(c.terminalId)) return;
    let t: Terminal;
    try {
      t = await this.get(c, signal);
    } catch (error) {
      if (error instanceof HcError && error.missing) return this.finish(c, "removed");
      throw error;
    }
    if (signal.aborted || this.ending.has(c.terminalId) || !this.live().includes(c)) return;
    if (t.state === "finished") {
      const code = t.exit_code == null ? "" : `, code ${t.exit_code}`;
      return this.finish(c, `${t.reason ?? "unknown"}${code}`);
    }
    const log = this.log(c);
    let last: Awaited<ReturnType<Transcript["last"]>>;
    log.follow((error) => this.warn(`Cannot follow usage for ${c.terminalId}: ${error}`));
    try {
      await log.refresh();
      if (t.status?.state === "done" || t.status?.state === "error") last = await log.last();
    } catch (error) {
      this.warn(`Cannot read transcript for ${c.terminalId}: ${error}`);
    }
    if (signal.aborted || this.ending.has(c.terminalId) || !this.live().includes(c)) return;
    if (log.model) c.model = log.model;
    if (observe(c, t, last)) {
      this.registry.save(c);
      if (!c.paused && hasAlert(c) && this.registry.settings.held) {
        this.ctx.ui.notify(
          `Herdr ${c.terminalId}: ${c.state}. Reports held; use /subagents retry when ready.`,
          "warning",
        );
      }
      this.schedule();
    }
    this.render();
  }

  async inspect(id: string, opts: Inspection, signal?: AbortSignal) {
    const c = this.registry.find(id);
    const cancel = this.signal(signal);
    if (opts.view === "screen") {
      await this.get(c, cancel);
      const screen = await hc<{ text: string }>(["read", "--json", "--lines", "0", c.terminalId], cancel);
      return clip(screen.text, 16000);
    }
    const log = this.log(c);
    await log.refresh();
    cancel.throwIfAborted();
    if (log.model) c.model = log.model;
    if (opts.view === "entry") {
      if (!opts.entryId) throw new Error("Supply entryId from the events view.");
      return log.entry(opts.entryId);
    }
    if (opts.view === "last") return (await log.last()) ?? "No child response recorded yet.";
    return log.events(opts.limit, opts.after);
  }

  private signal(signal?: AbortSignal) {
    return signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
  }

  private async end(child: Child, terminal: Terminal, action: "close" | "kill", signal: AbortSignal) {
    const id = child.terminalId;
    this.ending.add(id);
    try {
      if (action === "kill") {
        await hc(["kill", "--json", id], signal);
        await this.finish(child, "killed", true);
        return "Terminal ended; session and worktree retained.";
      }
      if (!canClose(terminal))
        throw new Error(
          `${id} is not settled. Close only stopped children; kill explicitly to force termination.`,
        );
      if (terminal.state === "live") {
        // Herdr ends dependent terminals when their parent exits, even if it is idle.
        const { terminals } = await hc<{ terminals: { address: string }[] }>(
          ["ls", "--json", "--label", `pi.owner=${child.sessionId}`],
          signal,
        );
        if (terminals.length) throw new Error(`${id} still supervises live children. Close them first.`);
        await sendCommand(id, "/quit", signal);
        const after = await this.get(child, signal);
        if (after.state !== "finished")
          throw new Error(`${id} did not exit. Inspect the pane; no force applied.`);
      }
      await this.finish(child, "closed", true);
      await hc(["rm", "--json", id], signal);
      signal.throwIfAborted();
      child.removed = true;
      child.pending = undefined;
      this.registry.save(child);
      this.render();
      return "Terminal closed and removed; session and worktree retained.";
    } finally {
      this.ending.delete(id);
    }
  }

  async control(id: string, action: Action, value?: string, signal?: AbortSignal, manual = false) {
    const child = this.registry.find(id);
    const address = child.terminalId;
    if (child.paused && !manual) throw new Error(`${address} is under manual control. Observe only.`);
    if (child.removed) throw new Error(`${address} has been removed.`);
    if (child.state === "finished" && action !== "close") throw new Error(`${address} has exited.`);
    const busy = this.actions.get(address);
    if (busy && (action !== "kill" || this.ending.has(address)))
      throw new Error(`${address} has a control operation in progress.`);
    busy?.abort();
    const controller = new AbortController();
    this.actions.set(address, controller);
    const cancel = AbortSignal.any([this.signal(signal), controller.signal]);
    try {
      const t = await this.get(child, cancel);
      cancel.throwIfAborted();
      if (action === "close") return await this.end(child, t, action, cancel);
      if (t.state !== "live") throw new Error(`${address} has exited.`);
      if (action === "kill") return await this.end(child, t, action, cancel);
      const state = t.status?.state;
      if (!state || state === "blocked" || t.status?.app !== "pi")
        throw new Error(`${address} is blocked or not ready. Inspect screen; do not bypass dialogs.`);
      if (action === "interrupt") {
        if (state !== "working") throw new Error(`${address} is not working.`);
        return await hc<{ outcome: string }>(["interrupt", "--json", address], cancel);
      }
      if (!value?.trim()) throw new Error("Supply a message or model.");
      if (action === "set_model") {
        if (state === "working") throw new Error("Interrupt the active turn before changing models.");
        if (!/^[a-zA-Z0-9._-]+\/[^\s\p{Cc}]+$/u.test(value))
          throw new Error("Use an exact provider/model-id.");
        await sendCommand(address, `/model ${value}`, cancel);
        const log = this.log(child);
        await log.refresh();
        cancel.throwIfAborted();
        if (log.model !== value)
          throw new Error("Model switch not confirmed. Inspect screen before continuing.");
        child.model = value;
        this.registry.save(child);
        return `Selected ${value}. Send a follow-up to continue.`;
      }
      const result = await hc<{ started?: boolean; status?: string }>(
        ["send", "--json", "--", address, value],
        cancel,
      );
      return result.started || result.status === "working"
        ? "Submitted to child; completion is asynchronous."
        : "Submission unconfirmed. Inspect before resending.";
    } finally {
      if (this.actions.get(address) === controller) this.actions.delete(address);
      this.request(child);
    }
  }

  pause(id: string, paused: boolean) {
    const c = this.registry.find(id);
    c.paused = paused;
    if (paused) this.actions.get(c.terminalId)?.abort();
    this.registry.save(c);
    this.render();
    this.schedule();
  }

  render() {
    const { settings, children } = this.registry;
    const rows = this.live();
    const pending = [...children.values()].filter((c) => c.pending).length;
    const lines = [
      `Herdr · ${rows.length} live${pending ? ` · ${pending} pending` : ""}${settings.held ? " · notifications held (/subagents retry)" : ""}`,
    ];
    for (const c of rows.slice(0, 6))
      lines.push(
        `  ${c.terminalId}  ${c.name ?? c.model}  ${c.state}  #${c.turn}${c.paused ? "  [manual]" : ""}`,
      );
    if (rows.length > 6) lines.push(`  +${rows.length - 6} more · /subagents`);
    this.ctx.ui.setWidget(STATE, settings.hidden || (!rows.length && !pending) ? undefined : lines);
  }

  setDialog(open: boolean) {
    this.dialog = open;
    if (!open) this.schedule();
  }

  private schedule() {
    if (this.batch || this.lifetime.signal.aborted || this.queued || this.registry.settings.held) return;
    this.batch = setTimeout(() => {
      this.batch = undefined;
      if (this.dialog) return;
      const busy = !this.ctx.isIdle();
      const report = this.registry.report({ alertsOnly: busy, delivered: this.delivered });
      if (!report) return;
      this.queued = report.keys;
      try {
        // A single Pi run can span hours of tool calls. Steering reaches the next
        // model request after the current tools, without aborting them.
        this.pi.sendMessage(
          { customType: REPORT, content: report.content, display: true },
          { triggerTurn: true, deliverAs: busy ? "steer" : "followUp" },
        );
      } catch (error) {
        this.warn(`Notification held: ${error}`);
        this.settled(false);
      }
    }, 250);
  }

  // Only a delivered report can be acknowledged. Let newer alerts through even
  // while the parent is still working on a previous report.
  reportDelivered() {
    if (!this.queued) return;
    for (const [id, key] of this.queued) this.delivered.set(id, key);
    this.queued = undefined;
    this.schedule();
  }

  settled(success: boolean) {
    if (success) this.registry.acknowledge(this.delivered);
    this.delivered.clear();
    this.queued = undefined;
    if (!this.registry.children.size) return;
    const held = !success;
    if (this.registry.settings.held !== held) this.registry.configure({ held });
    this.render();
    this.schedule();
  }

  retry() {
    // A provider can refuse to start a turn at all (e.g. missing credentials).
    if (this.ctx.isIdle()) this.queued = undefined;
    if (this.registry.settings.held) this.registry.configure({ held: false });
    this.render();
    this.schedule();
  }
}
