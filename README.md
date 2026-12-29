# Synapse

A Windows desktop workspace for AI models that run on your own PC. Chat privately with any GGUF model, bring in Codex, Claude Code or Antigravity when you choose to, and review code changes before they reach your project.

[Roadmap](docs/ROADMAP.md) · [Context and usage](docs/CONTEXT.md) · [Integration](docs/INTEGRATION.md) · [Performance](docs/PERFORMANCE.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

![A Synapse conversation with a reviewed patch, using sample data](docs/screens/conversation.png)

## What it does

- **Local chat.** Runs models through llama.cpp on your graphics card or CPU. Local messages never leave the PC.
- **Context you can see.** Shows how full the model's window is and compacts long conversations into notes, so they can continue.
- **Token usage.** Counts tokens per reply, conversation, day and model, for local models and CLIs. Shows the plan limits of your CLIs.
- **Local CLIs.** Enable an installed copy of Codex, Claude Code or Antigravity in Settings. Each CLI runs on your PC and sends prompts to its provider. Once enabled, it receives messages and task briefs directly. Earlier turns are optional.
- **Your data.** Export or delete conversations, projects and usage records. Updating keeps them, and so does going back.
- **Tasks and review.** Turns a message into a task, checks a patch in a separate Git worktree, runs your tests and commits an approved change to a new local branch. Nothing is pushed.

Synapse runs on Windows. The [changelog](CHANGELOG.md) lists what is new, and the [roadmap](docs/ROADMAP.md) what comes next.

## Install

You need 64-bit Windows 11 or 10 on an Intel or AMD processor. With a current graphics driver, models run on the graphics card. To review patches, you also need [Git](https://git-scm.com/download/win) and whatever your project's tests use.

### With the installer

The first installer has not been published yet. Until then, install [from source](#from-source).

Download the file that ends in `-setup.exe` from the [releases page](https://github.com/Marco-Cigna/Synapse/releases) and open it. It brings Python and llama.cpp for NVIDIA, AMD and Intel graphics, so only a model is missing. It installs for your Windows account and needs no administrator. If your PC lacks Microsoft WebView2, which Windows 11 includes, the installer downloads it.

The installer has no Windows signature yet, so make sure that it comes from the page above. Windows may then show **Windows protected your PC**. Select **More info**, then **Run anyway**. Where [Smart App Control](https://support.microsoft.com/en-us/windows/security/threat-malware-protection/smart-app-control-frequently-asked-questions) is on, Windows 11 blocks unsigned programs that Microsoft does not know, and it allows no exception for a single one.

### From source

You need the [WebView2 runtime](https://developer.microsoft.com/microsoft-edge/webview2/), which Windows 11 includes, and:

- [Git](https://git-scm.com/download/win)
- [Node.js](https://nodejs.org) 24 or later
- [Rust](https://rustup.rs) 1.92 or later, with the Visual Studio C++ build tools
- [Python 3.12](https://www.python.org/downloads/), 64-bit, with the `py` launcher

In PowerShell:

```powershell
git clone https://github.com/Marco-Cigna/Synapse
cd Synapse
powershell -ExecutionPolicy Bypass -File tools\install.ps1 -GetRuntime
```

This builds and tests Synapse, installs it to `%LOCALAPPDATA%\Programs\Synapse` with its own Python environment and adds a desktop shortcut. `-GetRuntime` also downloads the tested llama.cpp Vulkan build (31 MB) and verifies its checksum. Vulkan works with NVIDIA, AMD and Intel graphics.

## First chat

1. Download a chat model in GGUF format. [Qwen3 4B](https://huggingface.co/Qwen/Qwen3-4B-GGUF) (`Q4_K_M`, 2.5 GB) is a good start for a card with 6 GB or more.
2. Open Synapse, select **Choose a model file** and save the profile.
3. Send a message. The first one loads the model.

GPU layers and CPU threads are chosen automatically. To free the memory again, click the model name at the top right and select **Unload**.

| Key | Action |
|---|---|
| Enter, Shift+Enter | Send, new line |
| Ctrl+K | Search chats and actions |
| Ctrl+N | New chat |
| Ctrl+B | Show or hide the sidebar |
| Ctrl+M | Choose a model |
| Esc | Stop the reply |
| Ctrl+Plus, Ctrl+Minus | Larger, smaller |
| `/context`, `/compact`, `/usage` | See the window, make room, see token usage |

## Your data

Everything is stored in `%LOCALAPPDATA%\app.synapse.workspace\data` as plain text: conversations, settings, token counts, patches and test output. To back it up, close Synapse and copy that folder. You can [export or delete](docs/DATA.md) a conversation, a project or the usage record in the app.

Synapse has no telemetry. It contacts the internet only through a CLI you enabled and when you check for an update. Building from source also downloads packages. The window is drawn by Microsoft WebView2, which [sends Microsoft some diagnostic data about itself](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/data-privacy). The optional part of it follows your Windows setting.

Running a project's tests runs its code with your Windows permissions. Only do that for projects and patches you trust. [SECURITY.md](SECURITY.md) explains the limits.

## Update, go back or uninstall

[Your data stays](docs/DATA.md#update-or-go-back) in every case, unless you ask for its deletion.

| | With the installer | From source |
|---|---|---|
| Update | **Settings → About & updates → Check for updates** | Update your clone, close Synapse and run the install command again |
| Go back | Run the installer of an earlier version | Close Synapse and run `previous\Synapse.exe` in the installation folder. Keep the parent folder in place for shared dependencies |
| Uninstall | **Installed apps** in the Windows settings. Select **Also delete your conversations and settings** if they should go too. | Delete the program folder and the shortcut |

An update downloads and installs only when you say so, and only if its signature is right.

To keep the program, data or models in [other folders](docs/INTEGRATION.md#folders-on-this-pc), use a small settings file.

## Contribute

[Report a bug or suggest a feature](https://github.com/Marco-Cigna/Synapse/issues/new/choose), [find a first issue](https://github.com/Marco-Cigna/Synapse/contribute) or [open a pull request](CONTRIBUTING.md#open-a-pull-request). For security concerns, [send a private report](SECURITY.md#report-a-problem).

## Develop

```powershell
cd apps\desktop
npm ci
npm run dev     # interface with sample data, in a browser
npm run check   # types
npm run build
npm test        # needs a build
```

[CONTRIBUTING.md](CONTRIBUTING.md) covers the engine, the desktop app and the project's rules.

## Licence

[MIT](LICENSE). Synapse is an independent project. It is not related to Razer Synapse, Matrix Synapse or Azure Synapse. Codex, Claude Code and Antigravity belong to OpenAI, Anthropic and Google, who do not make or endorse Synapse.
