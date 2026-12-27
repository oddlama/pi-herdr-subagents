# pi-herdr-subagents

**Run [Pi](https://pi.dev) subagents in [Herdr](https://herdr.dev).**
Each one is a regular Pi session. Open its pane to see what it's doing,
ask a question or take over. The parent can keep working or go idle.
Herdr wakes it when a child replies, gets stuck or exits.

[User guide](USAGE.md) · [Tools](USAGE.md#model-tools) · [Subscription pools](USAGE.md#subscription-pools) · [Development](USAGE.md#development)

## Quick start

With `pi` and `hc` on Herdr Core's PATH, install the extension and start
Pi in a Herdr terminal:

```sh
pi install git:github.com/oddlama/pi-herdr-subagents
pi
```

Then ask Pi:

> Give the parser and the formatter to separate agents. Use a Git worktree
> for each, review both diffs and ask for fixes. Leave the panes open for me.

Or go for a megaswarm:

> Use up to 50 agents to migrate the whole workspace to v2 of the parser
> API. Split the work by crate and give each agent its own worktree.
> Review and merge their patches, then run the full test suite and fix
> any regressions.

**A reply doesn't close the pane.** Use `/subagents` in the parent to
manage the children, or address one by name:

```text
/subagents pause parser    # take over without interrupting the child
/subagents resume parser   # hand it back to the parent
/subagents close parser    # keep the Pi session and worktree
```

`/session` includes the cost of the whole tree. `/subagents usage` shows
what the parent and its descendants spent separately.

## 🤖 LLM-ware

Most of this extension was written by an LLM.

## 📜 License

Licensed under the [MIT license](LICENSE).
