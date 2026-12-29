# Integration

[Overview](../README.md) · [Roadmap](ROADMAP.md) · [Context and usage](CONTEXT.md) · [Example settings](profiles/local.example.json) · [Settings schema](profiles/settings.schema.json) · [Event schema](profiles/event.schema.json)

## First model

The desktop sends `fit` with the selected `runtime` when no model file is set. A background thread runs the installed `llama-server.exe --list-devices` offline with a four-second timeout. Device probes run one at a time. The reply gives total and free physical memory in MiB, graphics devices with the same units, and eligible files with sizes in bytes. An empty device list means no devices were reported. A null list means the query failed or its output was unfamiliar.

The dated catalogue in `engine/fit.py` supplies publisher links. Only a user action opens one in the browser. The engine never fetches the catalogue or the files. Suggestions use the same system memory threshold as `Runtime.load`, even for dedicated graphics. Memory can change before the first message, so loading checks again. When changing the threshold, update both functions and run `engine/test_fit.py` to compare their boundaries.

## How the parts fit

```
Desktop window (Tauri, React)
   │  JSON lines over a private pipe
Engine (Python, LangChain, LangGraph)
   ├─ llama-server.exe on 127.0.0.1    local models
   ├─ codex, claude or agy             only after you allow it
   ├─ synapse.sqlite                   conversations, settings, token counts
   └─ synapse.log                      bounded local diagnostic log (< 1 MB)
```

The window starts the engine when it opens and stops it on exit. One foreground run can be active at a time. The engine can still handle requests such as `fit`, `details` and `limits` during that run. It starts llama.cpp on the first local request with a random port and a new key. It unloads the model when free memory runs low or after a configurable idle period (15 minutes by default). LangChain tracing is off.

Send the saved conversation ID as `thread` with preview, test, approve and apply. Include `task` for task actions, including generation. The engine records each step before starting work and marks unfinished steps interrupted at startup. It never repeats them automatically. A final `warning` can accompany a successful reply if saving the outcome failed.

The desktop tracks `generate`, `compact`, `preview`, `test` and `apply` by request ID until a terminal event or worker exit. Closing during any of them defaults to **Keep working**. Only **Close Synapse** interrupts the work. If Synapse is in the background after more than ten seconds, a terminal event flashes the taskbar button once, including when a preview is ready for a decision.

Chat without a task and standalone compaction have no recorded step. Restarting restores the last saved conversation without replaying either operation or offering a step decision. Generation linked to an existing task and standalone patch reviews have recorded steps and follow task recovery.

After an interruption, `init` returns `interrupted` with the step ID, action, start time, thread, task and review details. Send `decide` with `step`, `thread`, the matching `task` (null for standalone previews) and `decision` set to `retry` or `give up`.

- If Retry returns `retryStep`, echo it with the matching action after confirming the test or branch again when prompted. For a saved preview, the response includes the path and patch. The engine records the retry decision together with the replacement step. Until then, the choice remains pending.
- If a preview has no saved metadata, Retry records the decision immediately and returns `{}`. The window dismisses the interruption and opens a fresh patch form. Closing the form does not restore the pending choice.
- Give up records the decision immediately. For a preview, the engine removes the saved preview if present.

On first startup after an unfinished Apply, the engine checks the expected local branch. It records completion only if approval and a passing check match the exact tree at the tip and the base commit is its sole parent. This cannot establish who created the commit. If the project is unavailable, Git times out or someone has added a commit, the branch may exist while the task still says **In review**. Inspect the branch and preserve any later work before deciding how to continue.

If Apply finished but the window closed before the task was saved, the branch can already be recorded while the task still says **In review**. Open **Review** again to refresh the task. Synapse refuses a second Apply when the review already records a branch.

While answering, compacting a conversation, checking a CLI or previewing, testing or applying a patch, the engine asks Windows to keep the PC awake. The screen can still turn off. Windows may limit the request on battery, and you can still put the PC to sleep. The request ends with the work, even if a model or CLI stays loaded.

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

The configurable timeouts default to 180 seconds for the first token and 60 seconds for a stalled reply. Synapse allows 160 seconds to load and stops when free memory falls below 2,100 MiB or an eighth of the total, whichever is smaller. Batch sizes are fixed at 128 and 64 for now.

[profiles.py](../engine/profiles.py) adds rules the schema cannot express, such as leaving room for the prompt and requiring distinct names.

## Local models

Choose a compatible GGUF model on a local drive. The engine reads the file you choose and never searches the drive or downloads a model.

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

Expand the duration beside a CLI reply to see [sign-in, startup and response times](PERFORMANCE.md#local-cli-response-times). Version detection runs only during **Check sign-in** in Settings and, for enabled CLIs, when collecting **Copy details for a bug report**.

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
- Checking a patch creates a detached worktree from the last commit. Uncommitted changes in your checkout are not part of it. The engine accepts text patches of up to 300,000 characters. Avoid binaries, symlinks and submodules. A preview can fail if folder names differ only in case.
- Choose Gradle, Python `unittest` or `npm test` and confirm the run. The reviewed files must be unchanged afterwards. A Python run must find at least one test.
- **Check every relevant suite before approving.** Synapse 0.2 uses only the latest check on the review. If Python fails and a later npm test passes on the reviewed tree, you can approve even though Python still failed.
- **Verify what the tests loaded.** The built-in Python check uses the engine’s interpreter. An npm script can also call Python. An editable installation can point imports back to your original checkout and give a passing result for the wrong code. Check the imported modules’ file paths and run the suites against the proposed changes in a clean environment.
- Approval belongs to one version of the patch. A second confirmation commits it to a new `synapse/…` branch. Your current branch stays checked out.
- When you [delete a conversation](DATA.md#delete), Synapse tries to remove previews that no task or pending interruption references. A locked folder can remain with a warning until a later deletion. Branches already created in your project remain.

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

The installer defaults to `%LOCALAPPDATA%\Synapse`. The default program folders differ, but both builds open the same data, one at a time.

Keep custom `data` outside the entire program folder, `%LOCALAPPDATA%\app.synapse.workspace` and `%APPDATA%\app.synapse.workspace`. Back it up separately before replacing or removing either build. Updating or uninstalling can remove the entire installed `engine` folder. The box in the uninstaller, **Also delete all Synapse data**, deletes both of these folders. See [Uninstall](DATA.md#uninstall) for source removal and shortcut checks.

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
| `details` | Synapse, Windows, llama.cpp and enabled CLI versions (disabled CLIs are not started), total and free memory, graphics devices and recent safe log entries for a bug report. Shown in About before copying; never sent anywhere. |
| `history` | Send `task` to read its runs, steps and approvals, oldest first. |
| `files`, `preview`, `test` | Read source files, create a detached patch preview or run a confirmed check. Starting a check withdraws approval. |
| `review` | Send the review ID as `review` to refresh the engine's verification and approval state. |
| `approve`, `withdraw` | Send `review` and, for approval, the displayed Git `tree`, saved `thread` and optional `task`. Requesting changes withdraws approval. |
| `apply` | Send `review`, `thread`, optional `task` and `confirmed` set to `apply`. The engine checks the worktree, result of the most recent check and stored approval for the same tree before creating the branch. |

`phase`, `text` and `context` events report progress. `done`, `stopped` and `error` end a request. Reply events include `seconds` and available `usage` fields. An early failure can leave `usage` empty and `context` absent. Stopped and failed requests count in Usage when the model is known and the row was saved. A database write failure produces a `warning`.

File dialogs come from the desktop window itself.
