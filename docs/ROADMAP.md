# Synapse roadmap

[Overview](../README.md) · [Context and usage](CONTEXT.md) · [Integration](INTEGRATION.md) · [Performance](PERFORMANCE.md)

The next milestone is a Windows preview you can install without developer tools. Priorities may change as people try Synapse on different PCs.

## Current

Synapse 0.1 [installs from source](../README.md#install) on Windows 10 and 11.

- Chat with a local GGUF model, see how much of its context window is in use and review the notes it keeps when a conversation gets long.
- Track token use by reply, conversation, day and model, and see the plan limits that Codex, Claude Code and Antigravity report.
- Optionally send messages through the local Codex, Claude Code or Antigravity CLI. [Keep a CLI ready](INTEGRATION.md#keeping-a-cli-ready) so that it starts while you type, and stream replies as they arrive.
- Expand a CLI reply’s duration to see [when the process started and when the answer arrived](PERFORMANCE.md#local-cli-response-times).
- Review a patch in a separate Git worktree, run tests and approve changes for a new local branch.

## Next

- **Installation and updates.** Ship a signed Windows installer with Python, llama.cpp and third-party licence notices. Test installation on a clean PC and updates from within the app.
- **Data controls.** Add export and deletion for conversations, projects and usage records. Test that upgrades and rollbacks preserve existing data.
- **CLI verification.** With permission from each account holder, compare token counts from a live request with the figures each provider reports.
- **Accessibility.** Check key workflows with a keyboard, a screen reader and 200% display scaling.

## Later

- Open long conversations faster by loading messages on demand and saving only what changed.
- Restore drafts and task history after a restart.
- Record patch approval in the engine and let users remove finished worktrees in the app.
- Measure startup time, model loading and responsiveness across more PCs against the [performance targets](PERFORMANCE.md#what-to-measure).

## Under consideration

- Reuse matching conversation history in Codex and Antigravity without resending it.
- Support project-specific test commands alongside Gradle, Python `unittest` and `npm test`.
- Benchmark larger prompt batches and 8-bit cache settings for long conversations on memory-constrained GPUs.

To suggest a change or take on an item, [read the contribution guide](../CONTRIBUTING.md) and open an issue. Please [report security problems privately](../SECURITY.md#report-a-problem).
