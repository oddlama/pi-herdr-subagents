import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry, UsageRecord } from "@earendil-works/pi-coding-agent";
import { type Child, STATE } from "./state.ts";
import { Transcript } from "./transcript.ts";

// Match Pi's /session buckets, including model-free summaries and nested tool calls.
function charge(entry: SessionEntry) {
  if (entry.type === "usage") return entry;
  if (entry.type === "message" && entry.message.role === "assistant") {
    const m = entry.message;
    return { provider: m.provider, model: m.responseModel ?? m.model, usage: m.usage };
  }
  const usage =
    entry.type === "compaction" || entry.type === "branch_summary"
      ? entry.usage
      : entry.type === "message" && entry.message.role === "toolResult"
        ? entry.message.usage
        : undefined;
  if (usage) return { provider: "Tools", model: "summaries", usage };
}

function origin(entry: SessionEntry) {
  if (entry.type === "usage" && entry.kind === "subagent" && entry.note?.startsWith("herdr:"))
    return entry.note;
}

function valid(usage: Usage) {
  if (!usage?.cost) return false;
  const { input, output, cacheRead, cacheWrite, cost } = usage;
  const fields = [input, output, cacheRead, cacheWrite, cost.total];
  return fields.every((n) => Number.isFinite(n) && n >= 0) && fields.some((n) => n > 0);
}

/** A native usage entry is also its own durable receipt. Preserve its original identity through every hop. */
export class UsageLedger {
  private seen = new Set<string>();
  private descendants = new Map<string, Map<string, Child>>();
  private append: (record: UsageRecord) => void;
  private signal: AbortSignal;

  constructor(
    entries: ReadonlyArray<SessionEntry>,
    append: (record: UsageRecord) => void,
    signal: AbortSignal,
  ) {
    this.append = append;
    this.signal = signal;
    // Pi bills all branches, not just the current leaf. /tree must not re-charge an earlier import.
    for (const entry of entries) {
      const key = origin(entry);
      if (key) this.seen.add(key);
    }
  }

  open(child: Child, parentEntry?: (id: string) => SessionEntry | undefined) {
    const { sessionId, sessionDir } = child;
    // Inspecting a closed session must not charge later work done after an independent /resume.
    if (child.usageFinalized) return new Transcript(sessionDir, sessionId);
    return new Transcript(sessionDir, sessionId, (entry, forked) => {
      this.signal.throwIfAborted();
      // Fork copies keep IDs. A timestamp alone cannot resolve a copy in the same millisecond.
      if (forked && parentEntry?.(entry.id)?.timestamp === entry.timestamp) return;
      if (entry.type === "custom" && entry.customType === STATE) {
        const data = entry.data as { owner: string; child?: Child } | undefined;
        if (data?.owner === sessionId && data.child?.sessionId && data.child.sessionDir) {
          const nested = this.descendants.get(sessionId) ?? new Map<string, Child>();
          nested.set(data.child.sessionId, data.child);
          this.descendants.set(sessionId, nested);
        }
        return;
      }
      const bill = charge(entry);
      if (!bill || !valid(bill.usage)) return;
      const note = origin(entry) ?? `herdr:${sessionId}:${entry.id}`;
      if (this.seen.has(note)) return;
      const { provider, model, usage } = bill;
      this.append({ kind: "subagent", note, provider, model, usage });
      this.seen.add(note);
    });
  }

  /** A supervisor can die before forwarding a final charge. Reconcile unfinished links from disk on exit. */
  async finalize(child: Child, log: Transcript, visited = new Set<string>()) {
    if (visited.has(child.sessionId)) return;
    visited.add(child.sessionId);
    log.unfollow();
    await log.refresh();
    const children = this.descendants.get(child.sessionId);
    if (!children) return;
    for (const nested of children.values()) {
      if (!nested.usageFinalized) await this.finalize(nested, this.open(nested), visited);
    }
    this.descendants.delete(child.sessionId);
  }
}

/** The four token buckets are disjoint. Reasoning and long-cache writes are subsets, not extra tokens. */
export function usageSummary(entries: ReadonlyArray<SessionEntry>) {
  const empty = () => ({ input: 0, output: 0, read: 0, write: 0, cost: 0 });
  const totals = { Parent: empty(), Descendants: empty(), Combined: empty() };
  for (const entry of entries) {
    const u = charge(entry)?.usage;
    if (!u || !valid(u)) continue;
    for (const total of [origin(entry) ? totals.Descendants : totals.Parent, totals.Combined]) {
      total.input += u.input;
      total.output += u.output;
      total.read += u.cacheRead;
      total.write += u.cacheWrite;
      total.cost += u.cost.total;
    }
  }
  return Array.from(
    Object.entries(totals),
    ([label, t]) =>
      `${label}: $${t.cost.toFixed(5)} · ${t.input + t.output + t.read + t.write} tokens (${t.input} in, ${t.output} out, ${t.read} cache read, ${t.write} cache write)`,
  ).join("\n");
}
