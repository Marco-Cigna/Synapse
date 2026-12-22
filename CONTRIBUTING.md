# Contributing

Issues and pull requests are welcome. For anything larger than a fix, open an issue first so the approach can be agreed.

## Set up

Install the tools listed in the [README](README.md#install), then:

```powershell
py -3.12 -m venv .venv
.venv\Scripts\python -m pip install --require-hashes --only-binary :all: -r engine\requirements.txt
.venv\Scripts\python -m unittest discover -s engine

cd apps\desktop
npm ci
npm run check
npm run build
npm test
```

The tests need no model, graphics card or account. They never contact a provider.

To run the desktop window from the source tree, build the interface and start a debug build:

```powershell
cd apps\desktop
npm run build
cargo run --manifest-path src-tauri\Cargo.toml
```

It uses `.venv` at the top of the repository and the same data folder as an installed Synapse. To keep them apart, create `synapse.local.json` with a different `data` folder. Git ignores that file.

## Where things are

| Path | Contents |
|---|---|
| `apps/desktop/src` | Interface in React and TypeScript. `demo.ts` holds the sample data for the browser preview. |
| `apps/desktop/src-tauri` | Desktop window. It starts the engine and passes messages. |
| `engine` | Python worker: models, context, usage, CLIs, patch review |
| `docs/profiles` | Settings and event schemas. Refresh them with `python tools/schemas.py`. |
| `tools` | Installer and benchmark |

## Rules

- **Nothing personal.** No real names, paths, projects, conversations or account details in code, tests, screenshots or sample data. Folders for one PC belong in `synapse.local.json`.
- **Local stays local.** A local request must not reach the network. Anything sent to a provider is shown to the user first.
- **Say what is known.** Show an estimate as an estimate. Leave a count blank if the provider did not report it.
- **Works on other PCs.** Defaults must not assume a graphics card, a drive letter or an installed CLI.
- Python is formatted with `ruff format`, TypeScript and CSS with Prettier, Rust with `rustfmt`.
- After changing `engine/requirements.in`, regenerate `requirements.txt` with the command at the top of that file.

Contributions are released under the project's [MIT licence](LICENSE).
