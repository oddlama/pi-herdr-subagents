# Using pi-herdr-subagents

[Quick start](README.md#quick-start) · [Human control](#human-control) · [Model tools](#model-tools) · [Subscription pools](#subscription-pools) · [Usage and cost](#usage-and-cost)

## Install

Use local Herdr Core (`hc` 0.1.23) with interactive Pi (tested with 1.10.0 and 1.11.0). Both `pi` and `hc` must be on the core's PATH. Install the package globally so the same profile is available in independent worktrees:

```sh
pi install git:github.com/oddlama/pi-herdr-subagents
```

Start Pi inside Herdr, or `/reload` an existing session there. No separate daemon, `npm install`, `jq` or provider configuration is needed. To try it without installing, run `pi -e ./src/index.ts` from this checkout. Outside Herdr the extension does not register anything.

Try:

> Use the herdr-subagents skill. Give the parser and the documentation to two independent agents in separate worktrees. Hand off the relevant requirements and tests. Supervise them, review each diff and ask for corrections as needed. Leave both panes open for me.

Use `/skill:herdr-subagents` to open the workflow explicitly. It instructs the parent to create a separate Git worktree per child whenever possible. The tools never create, merge or delete worktrees themselves. A conversation fork does **not** copy uncommitted changes.

## Human control

Open any child terminal in Herdr App or use `hc attach t42`. You're using the same interactive Pi the parent is supervising. Herdr App controls pane placement; this extension doesn't rearrange your workspace. Typing in a pane does not implicitly pause supervision. Use the parent command before taking over exclusively:

| Parent command | Effect |
| --- | --- |
| `/subagents` | Choose a child, inspect it, send a message, switch models, interrupt, close or force-kill it. No model request needed. |
| `/subagents pause parser` | Hold this child's reports and prevent new model-driven sends, model switches, interrupts, closes and kills. Doesn't interrupt the child or recall already submitted input. |
| `/subagents resume parser` | Return control and deliver any pending report. |
| `/subagents close parser` | Gracefully quit a stopped Pi and remove its Herdr terminal, or remove an already exited terminal. Keep its saved session and worktree. |
| `/subagents kill parser` | Force termination, including dependent terminals. Retain the finished terminal until `close`. |
| `/subagents usage` | Show separate parent, descendant and combined cost and token totals, without a model request. |
| `/subagents widget` | Toggle the compact status display above the editor. |
| `/subagents retry` | Release a held inbox, e.g. after a quota reset. May start a parent turn. |

The menu also accepts `events`, `last`, `screen`, `model`, `send`, `interrupt`, `close` and `kill` followed by a child ID or name. The parent can read a paused child's activity. Don't repurpose a managed terminal with `/new` or `/resume`: terminal control addresses the original pane, transcript inspection addresses the original Pi session. End it and start another instead.

## Model tools

| Tool | Arguments |
| --- | --- |
| `subagent_spawn` | `prompt`, optional `cwd`, `name`, `model`, `fork`, `allowSubagents`. Returns `{terminalId, sessionId}` without waiting for the first answer. |
| `subagent_list` | One line per child, e.g. `t42 parser working`. `mode: "ids"` returns just terminal IDs. `mode: "full"` returns all cached metadata. Add `ids: ["t42", "docs"]` to filter any mode by terminal ID, Pi session ID or name. |
| `subagent_inspect` | `id`, `view`: `events` (default; last 20, `limit` up to 100, or `after` an entry ID), `entry` with `entryId`, `last`, or `screen`. |
| `subagent_send` | `id`, `message`: steer or start another turn, without waiting for completion. |
| `subagent_control` | `id`, `action: "set_model"`, `model: "provider/id"`. Switch a stopped child, check the session's recorded model, then send a separate continuation. |
| `subagent_stop` | `id`, `mode`: `interrupt` stops the current turn; `close` sends `/quit` to settled Pi, verifies exit and runs `hc rm`; `kill` forcibly ends a live child. Close refuses working, blocked or starting agents and supervisors with live children. No automatic force fallback. |

`id` accepts an owned Herdr address, full Pi session ID or name. Names must be unique among live Herdr terminals. Use IDs when reusing names. `cwd` defaults to the parent's working directory; relative paths resolve there. `model` defaults to the parent's currently selected provider/model. A fresh conversation is the default. `fork: true` requires a saved parent; Pi forks its on-disk conversation at launch, which can include a still-pending tool call.

## Subscription pools

With [pi-multi-pass](https://github.com/hjanuschka/pi-multi-pass) installed in the same Pi profile, choose a **member**, not a pool name. For example, if `openai-codex-2` belongs to your work pool, ask the parent to use `openai-codex-2/<model-id>` for the child. Omit `model` to start with the parent's current provider and model. A provider in an enabled pool participates automatically; there's no separate pool switch.

Multi-pass handles routing and retries in the child. A fresh session can be rebalanced by `quota-first`; a fork with existing messages normally keeps its starting member until failover. Each child reads `.pi/multi-pass.json` in **its own working directory**. Check the worktree's overrides and `allowedSubs` before sharing a task or forking history. An untracked config in the parent checkout won't follow a Git worktree.

Leave Multi-pass's optional `/subs intercept-model` off if the parent should switch models with `subagent_control`. It replaces `/model` with an interactive picker. This doesn't affect the initial choice at launch.

## Usage and cost

Pi's **footer and `/session` include all descendants**. Use `/subagents usage` for the split. It shows input, output, cache reads and cache writes separately. These four buckets sum to the total; Pi's `/session` groups cache activity under Input. Context-window fill still refers only to the current conversation.

Each supervisor follows its direct children's saved JSONL files, including while they are paused. It records usage with Pi's `appendUsage` API, not as messages or tool results. The source session and entry ID travel with each charge, so a grandchild's work rolls up once through every level. The extension skips inherited fork history, checks receipts across all branches on reload, and reconciles unforwarded charges on exit. Closing a pane does not subtract its usage. Billing updates never wake the model.

The numbers reflect what Pi recorded, including tool calls with usage, summaries and cache warming. Provider-reported costs are preserved when available; otherwise Pi uses its configured prices. Unreported usage, missing transcripts and skipped oversized records cannot be recovered. Don't sum a parent's totals with its children's totals a second time in external reports.

## Supervision and recovery

- A single `hc events` subscription per active supervisor watches only its labelled children. Herdr's own typed notes are disabled for these launches. Snapshot, reconnect and status changes trigger `hc get` reconciliation. No model calls for routine progress, no sleep/wait tool and no screen scraping for completion.
- Pi's status signals drive notifications. Results carry bounded text previews, including the latest follow-up input when recorded. Event inspection indexes complete JSONL lines incrementally, not a streaming token feed. Long entries are clipped, records above 8 MiB skipped, and thinking, images, system prompts and extension state are not returned by transcript inspection. Use `screen` deliberately: visible terminal content can be sensitive.
- A child waiting on a dialog, a terminal error or an unexpected exit wakes an idle parent. If the parent is busy, Pi delivers these alerts after the current tools finish, before the next model request, even during a previous report. Routine replies wait for idle. Paused children, a held inbox and parent dialogs still defer delivery.
- Nearby events are batched (up to 10 children), with alerts first. Multiple pending updates for one child collapse to the latest with a count. State is stored in hidden, branch-local Pi entries. Reload and resume restore the registry, not a copied parent's children. Recovery reconciles current state, not every intermediate event during a disconnect.
- `blocked` means a dialog needs attention. `policy_blocked` means the provider refused a request. The parent gets a short notice rather than the rejected text. Pi handles transient retries; policy and quota classification is best effort from provider errors. This extension never chooses a fallback provider. Other extensions such as Multi-pass may do so. An aborted or failed parent run holds pending reports, including unacknowledged ones. Change the parent model, complete a successful turn or use `/subagents retry` to resume. Reports can be repeated after an interrupted delivery. No timer guesses quota reset times.
- When the parent **terminal** ends, Herdr normally ends its children. `/reload` and session switches only stop the old observer. Don't run two supervisors on the same saved Pi session simultaneously.

## Boundaries

Children use `hc run --bg` with separate arguments, the same Pi agent directory, their own session ID and an interactive TUI. The extension respects Pi's project trust prompts; it never sends forced answers to blocked dialogs. Resolve these in the pane. Normal messages use `hc send`, which can wait for a human draft. Check uncertain sends before repeating them.

By default a child marker prevents registration of this extension's tools, skill and supervisor, and Pi excludes `subagent_*`. `allowSubagents: true` opts in to delegation if the package is installed in the child. This is **not a sandbox**: the child still has its ordinary tools, user permissions, other extensions and shell access. Forks can contain prior instructions. Prompts are command arguments visible in process and Herdr metadata; don't put secrets there. Child output is untrusted. Children and automatic follow-ups use normal model quota.

## Development

```sh
nix develop
biome check src tests
typecheck
npm test
nix fmt
nix flake check
```

For development, use `pi install .` from this checkout. The flake also builds a Pi package directory (`pi install ./result` after `nix build`). The test suite runs real interactive Pi processes against a loopback mock provider with temporary `HOME`, XDG paths, `HC_SESSION` and agent profile. It does not use a live provider or restart the user's core. The Nix check uses the pinned Pi host's types; no checked-in JavaScript build or bundled Pi dependencies.
