# Synapse

A Windows desktop workspace for AI models that run on your own PC. Chat privately with a compatible GGUF model, bring in Codex, Claude Code or Antigravity when you choose to, and review code changes before they reach your project.

[Roadmap](docs/ROADMAP.md) · [Context and usage](docs/CONTEXT.md) · [Integration](docs/INTEGRATION.md) · [Performance](docs/PERFORMANCE.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

![A Synapse conversation with a reviewed patch, using sample data](docs/screens/conversation.png)

## What it does

- **Local chat.** Runs models through llama.cpp on your graphics card or CPU. Local inference runs on your PC. You can choose to share earlier turns with an enabled CLI.
- **Context you can see.** Shows how full the model's window is and compacts long conversations into notes, so they can continue.
- **Token usage.** Counts tokens per reply, conversation, day and model, for local models and CLIs. Shows the plan limits of your CLIs.
- **Local CLIs.** Enable an installed copy of Codex, Claude Code or Antigravity in Settings. Each CLI runs on your PC and sends prompts to its provider. Once enabled, it receives messages and task briefs directly. Earlier turns are optional.
- **Your data.** Export or delete conversations, projects and usage records. [Going back to 0.1](docs/DATA.md#update-or-go-back) requires a copy from before the update.
- **Tasks and review.** Turns a message into a task, checks a patch in a separate Git worktree, runs your tests and commits an approved change to a new local branch. Nothing is pushed.

Synapse runs on Windows. The [changelog](CHANGELOG.md) lists what is new, and the [roadmap](docs/ROADMAP.md) what comes next.

## Install

You need 64-bit Windows 11 or 10 on an Intel or AMD processor. With a current graphics driver, models run on the graphics card. To review patches, you also need [Git](https://git-scm.com/download/win) and whatever your project's tests use.

The installer and a build from source use the same [data folder](#your-data) by default. Back it up before you update.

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

Clone the repository in PowerShell, then run the installer from the repository folder. If you already have a clone, open PowerShell there and run only the last command.

```powershell
git clone https://github.com/Marco-Cigna/Synapse.git
cd Synapse
powershell -ExecutionPolicy Bypass -File tools\install.ps1 -GetRuntime
```

This builds and tests Synapse and installs it to `%LOCALAPPDATA%\Programs\Synapse` with its own Python environment. Open Synapse from the new desktop shortcut. If a Synapse shortcut already points to another copy, the script leaves it alone. Open `Synapse.exe` in the installation folder instead. `-GetRuntime` downloads the tested llama.cpp Vulkan build if the runtime is missing and verifies the download against its checksum. Vulkan works with NVIDIA, AMD and Intel graphics.

## First model

1. Open Synapse to see which GGUF files fit the current free memory check. If none fit, close other programs and select **Check again**.
2. Select **Get this model** to open the publisher's page in your browser. Download the suggested GGUF file there. Back in Synapse, select **Choose a model file**. In Settings, use the folder button beside **Model file** to open the download, then select **Save profile**.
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

By default, Synapse stores your data in `%LOCALAPPDATA%\app.synapse.workspace\data` without encryption. The folder contains your conversations, settings, token counts, patches, test output and a [local diagnostic log](docs/DATA.md#diagnostic-log). To back it up, close Synapse and copy that folder. You can [export or delete](docs/DATA.md) a conversation, a project or the usage record in the app.

Synapse has no telemetry. Enabled CLIs and update checks can use the internet. **Get this model** opens the publisher’s website in your browser. Building from source also downloads packages. The window is drawn by Microsoft WebView2, which [sends Microsoft some diagnostic data about itself](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/data-privacy). The optional part of it follows your Windows setting.

Running a project's tests runs its code with your Windows permissions. Only do that for projects and patches you trust. Before approving, [check all relevant test results](docs/INTEGRATION.md#tasks-and-patch-review). A later pass can hide an earlier failure. [SECURITY.md](SECURITY.md) explains the limits.

## Update, go back or uninstall

**Before updating or uninstalling**, close Synapse and back up your data separately. Keep custom data outside the program folder and both [application data folders](docs/DATA.md#uninstall). Even a normal uninstall or update can remove everything inside the installed `engine` folder.

**To return to 0.1**, save a separate copy of your newer data, [restore the pre-update database](docs/DATA.md#update-or-go-back) and use your 0.1 executable or rebuild it from source. Version 0.1 cannot open the new database. The restored copy excludes later changes.

| | With the installer | From source |
|---|---|---|
| Update | **Settings → About & updates → Check for updates** | Update your clone, close Synapse and run the install command again |
| Go back | Run the installer of an earlier version. For 0.1, follow the steps above. | Close Synapse and run `previous\Synapse.exe` if it is the version you need. Keep the parent folder in place for shared dependencies. |
| Uninstall | Use **Installed apps** in Windows settings. Select **Also delete all Synapse data** if [your data](docs/DATA.md#uninstall) should go too. | Move or back up any data inside the program folder first. Delete that program folder and only a shortcut whose target points to that copy. |

Synapse downloads an update when you agree and verifies the signature before installing it.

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
