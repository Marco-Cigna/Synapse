# Synapse roadmap

[Overview](../README.md) · [Context and usage](CONTEXT.md) · [Integration](INTEGRATION.md) · [Performance](PERFORMANCE.md)

The next milestone is the first Windows installer on the releases page. Priorities may change as people try Synapse on different PCs.

## Current

Synapse [installs from source](../README.md#from-source) on Windows 10 and 11. The [changelog](../CHANGELOG.md) lists what each version adds.

- Chat with a local GGUF model, see how much of its context window is in use and review the notes it keeps when a conversation gets long.
- Track token use by reply, conversation, day and model, and see the plan limits that Codex, Claude Code and Antigravity report.
- Optionally send messages through the local Codex, Claude Code or Antigravity CLI. [Keep a CLI ready](INTEGRATION.md#keeping-a-cli-ready) so that it starts while you type, and stream replies as they arrive.
- Retry a reply with its original provider without losing your draft. Expand a CLI reply’s duration to see [when the process started and when the answer arrived](PERFORMANCE.md#local-cli-response-times).
- Review a patch in a separate Git worktree, run tests and approve changes for a new local branch.
- [Export or delete](DATA.md) conversations, projects and usage records. Data survives an update and going back to an earlier version.
- Use everything with the keyboard, in a Windows contrast theme and at 200% scaling.

## Next

- **First installer.** It includes Python, llama.cpp and the licences of third parties, and updates from inside the app. A [rehearsal](RELEASING.md#each-release) installs, updates and removes it automatically. Before it is published, it needs an update key, protected release tags and environment, and a test on a clean PC. The first release has [no Windows signature](RELEASING.md#windows-signature), because free signing is only open to projects that are already published.
- **CLI verification.** Two samples of Codex usage [have been compared](CONTEXT.md#what-each-provider-reports), one with Codex's own log and one with OpenAI's daily total. Repeat this for more days and PCs. Look for a token total from Anthropic and Google, whose CLIs report only the share of a plan that is used.
- **Screen readers.** Names, roles and announcements are checked automatically. Try the key workflows with Narrator and NVDA, ideally with people who use them every day.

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
