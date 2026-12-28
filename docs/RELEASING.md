# Releasing Synapse

[Overview](../README.md) · [Roadmap](ROADMAP.md) · [Contributing](../CONTRIBUTING.md) · [Security](../SECURITY.md)

For the maintainer. A release is a Windows installer on the GitHub releases page. Installed copies find it when someone selects **Check for updates**.

Two signatures are involved. One does not replace the other.

| Signature | Checked by | Without it |
|---|---|---|
| Update signature, made with a key that you create | Synapse, before it installs an update | Installed copies cannot update themselves |
| Windows signature, made with a certificate that you apply for | Windows, when someone opens the installer | Windows warns about an unknown publisher. Where Smart App Control is on, it blocks Synapse. |

## Before the first release

### Update key

A copy that was built without the public key can never update itself, so do this first.

1. Create the key and choose a password:

   ```powershell
   cd apps\desktop
   npx tauri signer generate -w $HOME\synapse-update.key
   ```

2. Copy the text of `synapse-update.key.pub` into `pubkey` in [tauri.installer.conf.json](../apps/desktop/src-tauri/tauri.installer.conf.json) and commit that file. This key is meant to be public.
3. On GitHub, open **Settings → Environments** and create `release`. Require your own approval, leave **Prevent self-review** off and allow only tags that match `v*`. Then add two secrets to it: `TAURI_SIGNING_PRIVATE_KEY` with the text of `synapse-update.key`, and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. If the environment is missing, GitHub creates one without any protection.
4. Protect `v*` tags with a ruleset restricting creation, updates and deletion to release maintainers. Keep signing secrets only in the protected environment. Before approving, check that the tag still names the reviewed commit on main and inspect its workflow and signing code. Manual runs build and rehearse only, even on a tag.
5. Store the key file and its password in two safe places that are not this repository.

If you lose the key, installed copies refuse every later version, and everyone has to download the next one by hand. If someone else gets the key and access to the releases page, they can put their own program on every PC that updates.

### Certificate

The certificate decides which name Windows shows as the publisher. For a person this is their legal name, so choose before you apply. The options in December 2026:

| Option | Who can get it | Name shown | Where it signs |
|---|---|---|---|
| [Azure Artifact Signing](https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart) | People in the US and Canada. Organisations there and in the EU, the UK and [some other countries](https://learn.microsoft.com/en-us/azure/artifact-signing/faq). | Yours | Any PC, or GitHub |
| [Certum Open Source Code Signing](https://shop.certum.eu/open-source-code-signing-on-simplysign.html) | People who maintain an open-source project | "Open Source Developer" and your name | Your PC, with the SimplySign app |
| [SignPath Foundation](https://signpath.org/terms) | Open-source projects that already have a release. Free. | SignPath Foundation | Its own servers, from a GitHub build |

A new certificate does not end the SmartScreen warning at once. That takes a history of downloads, [also with an EV certificate](https://v2.tauri.app/distribute/sign/windows/).

`SYNAPSE_SIGN_COMMAND` is the command that signs one file. `%1` stands for the file. The command is split at its spaces, so put the folder of `signtool.exe` on `PATH`:

```powershell
$env:SYNAPSE_SIGN_COMMAND = 'signtool sign /a /fd SHA256 /tr http://time.certum.pl /td SHA256 %1'
```

A build then signs about 75 files: Synapse, the installer, the uninstaller, and the parts of Python and llama.cpp that nobody has signed. Smart App Control checks each of them.

- **On GitHub**, give the `build` job in [release.yml](../.github/workflows/release.yml) `environment: release` and pass the command and its secrets to `tools/package.py`.
- **With SignPath**, the finished installer is signed. Do that before `tools/sign.py`, because the update signature covers the finished file. SignPath does not sign the parts that come from other projects.

## Each release

1. Start a branch. Set `version` in `apps/desktop/src-tauri/Cargo.toml` and run `cargo check` there, which also updates `Cargo.lock`. In [CHANGELOG.md](../CHANGELOG.md), replace "Not released yet." with the date. Synapse shows this version's part to everyone who updates.
2. Run the [checks](../CONTRIBUTING.md#set-up) and rehearse the release:

   ```powershell
   .venv\Scripts\python tools\rollback.py
   .venv\Scripts\python tools\rehearse.py
   ```

   Run the rehearsal from a fresh copy in a non-elevated Windows session. It builds two versions with the same temporary update key and a unique name and identifier for that run, `Synapse Rehearsal <token>` and `app.synapse.rehearsal.<token>`. Allow extra time for the first build and downloads. Prefer a disposable Windows account with no personal files or provider credentials. The uninstaller can remove an empty shared publisher key under `HKCU\Software\Synapse contributors`.

   Let the harness install the older version, check CLI latency, update in place with automatic restart and roll back. It then checks a failed update, an unrelated backup and a folder belonging to another program. The eighth scenario uninstalls the rolled-back copy while keeping data. If teardown checks pass, the final hook runs the uninstaller with `/DELETEAPPDATA` on that same path.

   Never start a rehearsal installer or app by hand. The harness supplies a private profile and verifies `synapse.json` beside the program. These safeguards reduce the risk of opening your usual data folder. The harness cannot confirm that the automatic restart inherits the private environment before initialization. If setup or shutdown fails, keep the workspace for diagnosis and check which processes belong to the run before attempting cleanup.

   Before tagging, run the [Release workflow](../.github/workflows/release.yml) manually on the reviewed revision. Verify that the hosted runner creates the standard account, both jobs pass and all eight installer scenarios complete, including automatic restart. Manual runs still sign both rehearsal payloads with the temporary key. Only tag runs perform the tag checks, production update signing and draft creation.
3. Merge the branch. Tag the merged commit and push the tag:

   ```powershell
   git tag v0.2.0
   git push origin v0.2.0
   ```

   The [Release workflow](../.github/workflows/release.yml) rehearses again, builds the installer and waits for approval if the environment is configured as above. Then it signs the update and creates a draft release with the installer, its `.sig` file and `latest.json`.
4. Download the installer from the draft. Try it on a PC without developer tools: install, send a message to a local model, select **Check for updates** and uninstall.
5. Publish the draft. Installed copies find it from that moment, because they ask for the latest published release. A pre-release is not offered to them.
6. After the first release, remove "The first installer has not been published yet" from the [README](../README.md#with-the-installer) and update the [roadmap](ROADMAP.md).

To do it without GitHub, run `tools\package.py`, then `tools\sign.py` with the path of the installer, and upload the three files yourself.

## If a release is bad

Publish a fixed version with a higher number. Deleting the release only stops new updates, and installed copies do not go back by themselves. Before recommending a downgrade, check the database format. Returning to 0.1 requires [restoring a pre-update copy](DATA.md#update-or-go-back). Back up the newer data separately to keep changes made after the update.

## What the installer contains

| Part | Pinned in |
|---|---|
| Python, from [python-build-standalone](https://github.com/astral-sh/python-build-standalone), and llama.cpp | [downloads.json](../tools/downloads.json), with checksums |
| Python packages | [requirements.txt](../engine/requirements.txt), with checksums |
| Interface packages and Rust crates | `package-lock.json` and `Cargo.lock` |
| Visual C++ runtime files for llama.cpp | The Visual Studio build tools on the PC that builds |

To update Python or llama.cpp, change the address and checksum in `downloads.json`. The build stops if a program needs a library that a clean Windows does not have, or if a [licence text](../tools/licences) is missing.
