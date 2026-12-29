# Integration

[Overview](../README.md) · [Roadmap](ROADMAP.md) · [Context and usage](CONTEXT.md) · [Example settings](profiles/local.example.json) · [Settings schema](profiles/settings.schema.json) · [Event schema](profiles/event.schema.json)

## How the parts fit

```
Desktop window (Tauri, React)
   │  JSON lines over a private pipe
Engine (Python, LangChain, LangGraph)
   ├─ llama-server.exe on 127.0.0.1    local models
   ├─ codex, claude or agy             only after you allow it
   └─ synapse.sqlite                   conversations, settings, token counts
```

The window starts the engine when it opens and stops it on exit. One request runs at a time. The engine starts llama.cpp on the first local request, with a random port and a new key, and unloads it after 15 idle minutes or when free memory runs low. LangChain tracing is off.

Every message and task runs through [one LangGraph workflow](../engine/workflow.py). The provider shown beside the message box sets its path, so no extra model call is needed to choose one. A local request first fits the conversation into the window, then answers. A CLI request goes to that CLI and nothing else. If a request fails, Synapse shows the error. It never repeats the request or switches to another provider. **Retry** sends it again to the provider of that reply, whichever is selected now.

## Settings

**Settings → Model profiles** edits a draft. **Test locally** sends a fixed sum through it. **Save profile** validates it and stores a new revision, and a running request keeps the revision it started with. **Load previous revision** brings back the last one.

| Setting | Default | Takes effect |
|---|---|---|
| Model file, backend, GPU layers, CPU threads, context window, flash attention, KV cache, prompt cache | Automatic layers and threads, 8,192 tokens | Next local request. The model reloads. |
| Max output, temperature, top P, minimum P, seed | 1,024 tokens, 0.3 | Next local request |
| Reasoning, beside the message box | Off | That message only. No reload. |
| Local instructions | Empty | Every local request. Never sent to a CLI. |
| Compact long conversations automatically | On | Next local request |
| CLI switch, model, context window | Off, account default | Next request to that CLI |

Limits that protect the PC: 180 seconds to the first token, 60 seconds for a stalled reply, 160 seconds to load, and a stop when free memory falls below 2,100 MiB or an eighth of the total, whichever is smaller. Batch sizes are fixed at 128 and 64 for now.

[profiles.py](../engine/profiles.py) adds rules the schema cannot express, such as leaving room for the prompt and requiring distinct names.

## Local models

A model is any GGUF file on a local drive. The engine reads the file you choose and never searches the drive or downloads a model.

**Vulkan** and **CUDA** are two folders that each hold a llama.cpp build with `llama-server.exe`. Vulkan suits most graphics cards and comes with the installer. For CUDA, unpack the matching `llama-…-bin-win-cuda` and `cudart` archives from the [llama.cpp releases](https://github.com/ggml-org/llama.cpp/releases) into one folder. The engine only checks that `llama-server.exe` is there, so a CPU, ROCm or SYCL build also works in either folder. Synapse is tested with build b13529.

## CLIs

Turn on **Allow local CLIs**, then enable the CLI you want. Turning off **Allow local CLIs** disables all three. Sign in with the CLI itself in your own terminal. **Check sign-in** runs its status command and shows whether requests use a plan or API billing. It sends no prompt.

| | Codex | Claude Code | Antigravity |
|---|---|---|---|
| Sign-in check | `codex login status` | `claude auth status --json` | `agy login --status` |
| Plan limits | `account/rateLimits/read` in `codex app-server` | `claude -p /usage` in restricted mode | `agy usage --json` |
| Default | `codex exec`, read-only sandbox, no saved session, your config and rules ignored | `claude -p`, restricted mode, no tools, no MCP servers, no saved session | ACP over stdio in its sandbox, no MCP servers, permission requests refused |

Synapse looks for each program on `PATH`, then in the usual per-user install folders. It starts the native `.exe` only, because npm's `.cmd` shims would pass text through the Windows command line.

Each CLI process starts in an empty temporary folder. The CLI receives basic Windows variables plus proxy, certificate and CLI folder settings. API keys in environment variables are left out, so store a key in the CLI itself. Claude Code has to be signed in to Anthropic, with a plan or with API billing. Its restricted mode ignores the settings that lead to Amazon Bedrock and other cloud providers.

**Local CLI** means Synapse starts the command-line tool installed on your PC. Its provider processes the prompt remotely. **Send** and **Run task** pass the message or task brief directly to the enabled CLI without a confirmation dialog. To include earlier replies and compacted notes, select **Include earlier turns** below the draft for that message.

If a CLI reports that your quota is used up, Synapse shows an error and marks a task as failed. **Usage** lists the [plan limits](CONTEXT.md#what-each-provider-reports) of each enabled CLI. Reading them sends no prompt. Claude Code answers `/usage` itself, and Synapse names a model that does not exist, so the command cannot use up your plan.

Expand the duration beside a CLI reply to see [sign-in, startup and response times](PERFORMANCE.md#local-cli-response-times). Version detection runs only during **Check sign-in** in Settings.

### Keeping a CLI ready

In **Settings**, select the CLI, turn on **Keep warm** and save the profile. The switch defaults to off for each provider.

The CLI then gets ready when you start typing. Synapse checks sign-in, starts the CLI if it is not running and opens a fresh session, which leaves only the message to send. Your draft stays in the window until you send it. The CLI may contact its provider at this point, even if you never send the message. Sign-in is still checked for each message, at most about five minutes before you send it.

This removes the CLI's own startup from the wait, not the time its provider takes to answer. [See what it saves](PERFORMANCE.md#what-keep-warm-saves).

- **Codex** streams text through [app-server](https://developers.openai.com/codex/app-server/) over standard input and output. This mode reads your Codex settings, including the model and reasoning effort. Synapse disables hooks and plugins and requests a new ephemeral read-only thread in a separate folder for each message. Codex connects to its provider as soon as the thread opens.
- **Claude Code** uses [streaming JSON](https://code.claude.com/docs/en/cli-reference). Each message gets a fresh process, because a running one remembers its conversation. It continues that conversation only when **Include earlier turns** is selected for this message and the shared history matches. Select the option before you start typing. If you select it later, a fresh process receives the earlier turns in full.
- **Antigravity** opens a [new ACP session](https://agentclientprotocol.com/protocol/session-setup) in a separate folder for every message, even when it reuses the process.

**Retry**, **Continue** and tasks involve no typing, so their CLI is not prepared in advance.

Synapse keeps at most one idle CLI. Starting a warm CLI for another project, conversation or provider replaces it. **Workspace defaults & memory → Unload after** sets the idle limit. Saving settings, cancelling a run or closing the app also releases the process. If a CLI exits between turns, the next message starts a new process. If it fails during a turn, check the partial reply before retrying. Synapse never resends a failed prompt automatically.

All three adapters have streamed live replies. Their token counts come from the CLIs. [What has been compared](CONTEXT.md#what-each-provider-reports).

### Using a subscription

You sign in inside the CLI, with your own account. Synapse never reads the sign-in or its tokens, and it starts the unmodified program. This is what the providers' pages said in December 2026. It is a summary, not legal advice or an approval by any of them.

| Provider | What its page says |
|---|---|
| Anthropic | [You may sign in](https://code.claude.com/docs/en/legal-and-compliance) to the unmodified Claude Code with your own plan, API key or cloud account. Products that run Claude Code need Anthropic's Commercial Terms unless agreed otherwise. They may not restrict its sign-in methods, offer a Claude login of their own or route requests through a plan on behalf of their users. The page does not say whether an app that starts the copy you installed is such a product. |
| Google | [Section 6](https://antigravity.google/terms) allows unmodified Antigravity in a third-party interface, for example over the Agent Client Protocol, which Synapse uses. It forbids using Antigravity as a raw model proxy, using its sign-in outside Antigravity and sharing an account. |
| OpenAI | With OpenAI's models, [Codex offers two ways](https://learn.chatgpt.com/docs/auth) to sign in: with ChatGPT for your plan, or with an API key that is billed by use. For automation such as CI jobs, OpenAI recommends the API key. Members of a ChatGPT Enterprise workspace can also use access tokens for that, if their admin allows it. |

Your own agreement with the provider applies, and terms change. Use your own account and do not share it.

## Tasks and patch review

- A task starts from a message or from **New task**, and runs only when you select **Run task**. After a restart, unfinished tasks are marked as interrupted and are not repeated.
- Checking a patch creates a detached worktree from the last commit. Uncommitted changes in your checkout are not part of it. Text patches up to 300 KB are accepted, without binaries, symlinks or submodules.
- You choose the test suite and confirm before it runs: Gradle, Python `unittest` or `npm test`. The reviewed files must be unchanged afterwards. A Python run must find at least one test.
- Approval belongs to one version of the patch. A second confirmation commits it to a new `synapse/…` branch. Your current branch stays checked out.
- A worktree stays in the data folder until you [delete its conversation](DATA.md#delete).

## Folders on this PC

The defaults suit most PCs. To change them, start from [machine.example.json](profiles/machine.example.json) and keep the keys you need. Every key is optional.

- **With the installer**, choose the program folder while installing. Save the other keys as `synapse.json` beside `synapse.exe` and restart Synapse. Updates keep that file. They replace the whole `engine` folder beside it and put the old version into `synapse.old` until they are done, so keep nothing of your own in these two. To move Synapse later, uninstall it, install it in the other folder and take your `synapse.json` along. Your data stays where it is.
- **From source**, save the file as `synapse.local.json` in the repository, which Git ignores, and run `tools\install.ps1` again. It writes the keys the app needs to `synapse.json`.

| Key | Meaning | Default |
|---|---|---|
| `install` | Program folder, from source only. A new folder, or one with an earlier version | `%LOCALAPPDATA%\Programs\Synapse` |
| `data` | Conversations, settings and worktrees. Synapse does not start if this is inside `engine` or `synapse.old` in the program folder. | `%LOCALAPPDATA%\app.synapse.workspace\data` |
| `python` | Python 3.12 that already has the packages | The one from the installer, or an environment in the program folder |
| `runtimes.vulkan`, `runtimes.cuda` | llama.cpp folders | The Vulkan build from the installer, otherwise `%LOCALAPPDATA%\app.synapse.workspace\runtime\…` |
| `cli.codex`, `cli.claude`, `cli.antigravity` | Full path to a CLI | Found automatically |
| `env` | Variables for the build only. `PATH` is added in front of yours. | None |

The installer uses `%LOCALAPPDATA%\Synapse`, so it does not replace a version you built from source. Both open the same data, one at a time.

## Messages between the window and the engine

Each request is one JSON line with an `id` and an `op`. The engine answers with events that carry the same `id` and a rising `seq`.

| `op` | Purpose |
|---|---|
| `init`, `status` | Workspace, settings, llama.cpp folders, loaded model |
| `save` | Changed conversations, projects and tasks, in one transaction |
| `delete` | The same, with the records to remove for good |
| `forget` | Delete usage records older than a number of `days`, or all of them with 0 |
| `export` | Write a conversation, a project or the usage record to a chosen `path` |
| `settings`, `previous` | Save a revision, read the one before |
| `prepare` | Get a warm CLI ready while its next message is typed. Carries no draft text. |
| `generate`, `compact`, `cancel`, `unload` | Reply, make room, stop, free memory |
| `usage` | Token counts for a number of `days` or one `thread` |
| `limits` | Ask one enabled CLI, the `provider`, for its plan limits |
| `probe` | CLI sign-in |
| `files`, `preview`, `test`, `apply` | Source files, patch review |

`phase`, `text` and `context` events report progress. `done`, `stopped` and `error` end a request. Those three carry `usage`, `context` and `seconds` for a reply, so a stopped or failed request is still counted.

File dialogs come from the desktop window itself.
