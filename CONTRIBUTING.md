# Contributing

You can help by reproducing a bug, improving the docs or submitting a change. [Browse good first issues](https://github.com/Marco-Cigna/Synapse/contribute) for small tasks with a clear outcome.

## Choose a task

- **Security problem?** [Report it privately](SECURITY.md#report-a-problem). Keep details and fixes out of public issues and pull requests until coordinated with the maintainer.
- **Bug, feature or documentation gap?** [Search existing issues](https://github.com/Marco-Cigna/Synapse/issues?q=is%3Aissue), then [choose a report form](https://github.com/Marco-Cigna/Synapse/issues/new/choose). Give a reproducible example using sample data.
- **Small fix?** Open a pull request directly. For a larger change, check the [roadmap](docs/ROADMAP.md) and agree on the scope in an issue first. If someone is already working on it, coordinate there.

New reports start with `needs triage`. The maintainer checks for duplicates, requests missing details with `needs information` and removes the triage label once the next step is clear. `help wanted` means contributions are welcome. `good first issue` marks a small task with enough guidance to get started.

## Open a pull request

1. [Fork Synapse](https://github.com/Marco-Cigna/Synapse/fork) and clone your fork. Replace `YOUR-USERNAME` below with your GitHub username.

   ```powershell
   git clone https://github.com/YOUR-USERNAME/Synapse.git
   cd Synapse
   git remote add upstream https://github.com/Marco-Cigna/Synapse.git
   git fetch upstream
   git switch --no-track -c fix/context-meter upstream/main
   ```

2. Use a branch name that describes your change in place of `fix/context-meter`. For a documentation edit, preview the Markdown and check links. For code, [set up the project](#set-up) and run the relevant checks. Include a regression test for a bug where possible.
3. Review what will be published, then commit and push to your fork.

   ```powershell
   git status --short
   git add -p
   # Stage any new files individually with git add followed by the file path.
   git diff --cached
   git commit -m "Explain the change in a short sentence"
   git push -u origin HEAD
   ```

4. Open a pull request from your branch into `Marco-Cigna/Synapse:main`. Link the issue if there is one, explain how to verify the result and list the checks you ran. Use a draft for early feedback.
5. When ready for review, GitHub requests the maintainer's review. Respond to feedback by pushing to the same branch. Keep discussions respectful and focus on the change.

The maintainer reviews contributions and decides what to merge. First-time contributors may need the maintainer to start the workflow. Before merging, the branch must be up to date with `main`, the `windows` check must pass and review conversations must be resolved. To catch up, run `git fetch upstream`, `git merge upstream/main` and `git push` on your branch.

## Set up

Install the tools listed in the [README](README.md#install), then:

```powershell
py -3.12 -m venv .venv
.venv\Scripts\python -m pip install --require-hashes --only-binary :all: -r engine\requirements.txt
.venv\Scripts\python -m unittest discover -s engine
.venv\Scripts\python tools\schemas.py
git diff -- docs/profiles

cd apps\desktop
npm ci
npm run check
npm run build
npm test
npm run test:ui
rustfmt --check --edition 2021 src-tauri/src/main.rs
cargo check --locked --manifest-path src-tauri/Cargo.toml
cd ..\..
.venv\Scripts\python tools\notices.py
```

The tests need no model, graphics card or account. They never contact a provider. `npm run test:ui` opens the built interface in a hidden Microsoft Edge window, with the real engine and temporary data. It also checks the keyboard, the screen reader tree, contrast themes and 200% scaling. If you changed a schema, review and commit the regenerated files. The [Windows workflow](.github/workflows/checks.yml) checks that they match the code.

To run the desktop window from the source tree, build the interface and start a debug build:

```powershell
cd apps\desktop
npm run build
cargo run --manifest-path src-tauri\Cargo.toml
```

It uses `.venv` at the top of the repository and the same data folder as an installed Synapse. To keep them apart, create `synapse.local.json` with a different `data` folder. Git ignores that file.

To build the Windows installer, run `python tools/package.py`. After changing the installer, updates or the desktop window, run `python tools/rehearse.py` as well. It installs, updates and removes two test versions beside your own Synapse. Allow 5 GB of disk space. The first run downloads Python and llama.cpp. [Releasing](docs/RELEASING.md) describes the rest.

## Where things are

| Path | Contents |
|---|---|
| `apps/desktop/src` | Interface in React and TypeScript. `demo.ts` holds the sample data for the browser preview. |
| `apps/desktop/src-tauri` | Desktop window. It starts the engine and passes messages. |
| `engine` | Python worker: models, context, usage, CLIs, patch review |
| `docs/profiles` | Settings and event schemas. Refresh them with `python tools/schemas.py`. |
| `apps/desktop/tests` | `ui` uses the interface in a browser. `installer` uses the installed app. |
| `tools` | Building and rehearsing the installer, installing from source, licences, benchmark and rollback check |
| `tools/licences` | Licences of included parts that do not bring their own |

## Rules

- **Nothing personal.** No real names, paths, projects, conversations or account details in code, tests, screenshots or sample data. Folders for one PC belong in `synapse.local.json`.
- **Respect the selected provider.** Local model requests stay on the PC. CLIs must be enabled explicitly. Send only the current prompt unless the user includes earlier turns for that message.
- **Say what is known.** Show an estimate as an estimate. Leave a count blank if the provider did not report it.
- **Works on other PCs.** Defaults must not assume a graphics card, a drive letter or an installed CLI.
- Python is formatted with `ruff format`, TypeScript and CSS with Prettier, Rust with `rustfmt`.
- After changing what is stored, [add a database step](docs/DATA.md#changing-what-is-stored) and run `python tools/rollback.py`. It opens the same data with this version and with each earlier release, in both directions.
- **Everyone can use it.** Each control works with the keyboard, has a name for screen readers and shows its focus. Never use colour alone to say something.
- A new dependency needs a licence text. `python tools/notices.py` stops if one is missing.
- After changing `engine/requirements.in`, regenerate `requirements.txt` with the command at the top of that file.

Contributions are released under the project's [MIT licence](LICENSE).
