# Security

## Report a problem

[Report a vulnerability privately](https://github.com/Marco-Cigna/Synapse/security/advisories/new) through GitHub. Include the affected version, impact and steps to reproduce with sample data. Keep sensitive details out of public issues and pull requests. Only the latest version is supported.

## What Synapse protects

- The interface talks to the engine through a private pipe. Nothing listens on the network except the llama.cpp server, which accepts connections from this PC only, on a random port with a new key each time it starts.
- Messages, model output and patches are shown as text. HTML in them does not run.
- Local CLIs are off by default. Once enabled, sending a message or running a task passes its text directly to the selected CLI for processing by its provider. This includes text attached to the prompt. Earlier turns and compacted notes are excluded unless you select **Include earlier turns** for that message. With **Keep warm** on, the CLI starts when you begin typing and may contact its provider. It does not receive your draft until you send it. Opening **Usage** asks each enabled CLI for its plan limits, without a prompt or any of your text.
- A CLI runs in an empty temporary folder with a reduced environment. API keys in environment variables are not passed on. Synapse stores no keys or passwords.
- Patches are applied in a separate Git worktree. Your checked-out branch is not changed and nothing is pushed.
- The engine requires the latest check on the review to pass and explicit approval for the same Git tree. [Verify all relevant suites](docs/INTEGRATION.md#tasks-and-patch-review) yourself. An npm pass can follow a Python failure, and external dependencies can load code from the original checkout. A new check withdraws approval. After a detected change, restore the preview and repeat tests and approval, or create a fresh preview. Files ignored by project rules, including installed dependencies, can affect tests. Only run checks in trusted projects. Saved window flags cannot grant approval. Older reviews may need fresh tests and approval.
- Synapse attempts to clear a deleted conversation from the current and previous databases. Check any cleanup warning and review separate backups. [What deletion covers](docs/DATA.md#delete).
- The local diagnostic log (`synapse.log`) stays below 1 MB in the data folder and keeps only safe technical facts (request type, duration, error type, exit code and recognised diagnostic lines, with the user's home folder shown as `%USERPROFILE%`). Prompts, replies, titles, project or file names, environment values, accounts and session IDs are excluded, and unrecognised error output is omitted. **Copy details for a bug report** checks versions only for CLIs you have enabled (disabled CLIs are never started), shows the report for review and copies it only when you select **Copy**. Synapse does not submit the report.
- Every download that goes into a build is pinned to a checksum: Python, its packages, llama.cpp, the interface packages and the Rust crates.
- Synapse looks for an update only when you ask. The in-app updater looks for a newer version and verifies the downloaded installer with the project's public update key. This signature is separate from the [Windows publisher signature](docs/RELEASING.md#windows-signature).

## What it does not protect

- **Project tests are not sandboxed.** They run with your Windows permissions. A worktree separates files, not access.
- **Git settings of a project can run programs,** for example content filters. Synapse turns off hooks, but only open repositories you trust.
- **Stored data is not encrypted.** Anyone who can read your Windows profile can read your conversations.
- **The installer has no Windows signature yet,** so Windows cannot tell you who made it. Download it only from the [releases page](https://github.com/Marco-Cigna/Synapse/releases) of this project.
- **The program folder belongs to your account.** The installer needs no administrator, so other programs that run as you can change Synapse.
- **CLIs follow their own rules** for tools, storage and data retention.
- **Model files are parsed by native code.** Download them from sources you trust.
- **Approval is a safety step for the user, not a barrier.** Another program running as you could start the engine itself or change its files.
