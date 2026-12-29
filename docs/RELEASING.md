# Releasing Synapse

[Overview](../README.md) · [Roadmap](ROADMAP.md) · [Contributing](../CONTRIBUTING.md) · [Security](../SECURITY.md)

For the maintainer. A release is a Windows installer on the GitHub releases page. Installed copies find it when someone selects **Check for updates**.

Two signatures are involved. One does not replace the other.

| Signature | Checked by | Without it |
|---|---|---|
| Update signature, made with a key that you create | Synapse, before it installs an update | Installed copies cannot update themselves |
| [Windows signature](#windows-signature), made with a certificate | Windows, when someone opens the installer | Windows warns about an unknown publisher. Where Smart App Control is on, it blocks Synapse. |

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

### Windows signature

Synapse uses free signing only. The first release has no Windows signature, because [SignPath Foundation](https://signpath.org/terms), which signs open-source projects for free, only accepts projects that are already released in the form that it should sign. Until it signs Synapse:

- Windows shows **Windows protected your PC**. People have to select **More info** and then **Run anyway**. This comes back [with every version](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation), because a file without a signature starts without a reputation.
- Where [Smart App Control](https://learn.microsoft.com/en-us/windows/apps/develop/smart-app-control/overview) is on, Windows blocks Synapse.

The [README](../README.md#with-the-installer) says so to everyone who downloads it. After the first release, [apply](https://signpath.org/apply). SignPath decides which projects it accepts and expects:

- an open-source licence for everything in the installer except system libraries. Ask whether the Visual C++ files that llama.cpp needs count as such.
- two-factor sign-in on GitHub and SignPath for everyone who takes part, and your approval of each release.
- a **Code signing policy** on the README and the releases page with its own wording, the people who review and approve, and what Synapse sends over the internet. Add it when the project is accepted, not before.

Windows then names SignPath Foundation as the publisher. The signing happens on its servers. [Its step](https://docs.signpath.io/trusted-build-systems/github) in [release.yml](../.github/workflows/release.yml) sends an uploaded artifact and fetches the signed one:

- For the installer, put it before **Sign the update**, because the update signature covers the finished file.
- `synapse.exe` needs its own step before the installer is built. NSIS installers are not among [the packages that SignPath can open](https://docs.signpath.io/artifact-configuration/reference).

SignPath signs only Synapse's own programs. Python and llama.cpp stay as they are, so Smart App Control may still block those.

The Microsoft Store is another [free way](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options). It signs the package itself, but Synapse would first need an MSIX package.

## Each release

1. Start a branch. Set `version` in `apps/desktop/src-tauri/Cargo.toml` and run `cargo check` there, which also updates `Cargo.lock`. In [CHANGELOG.md](../CHANGELOG.md), replace "Not released yet." with the date. Synapse shows this version's part to everyone who updates.
2. Run the [checks](../CONTRIBUTING.md#set-up) and rehearse the release:

   ```powershell
   .venv\Scripts\python tools\rollback.py
   .venv\Scripts\python tools\rehearse.py
   ```

   The rehearsal builds two versions under another name. It installs the first, updates it from inside the app, goes back, makes an update fail and uninstalls. It leaves your own Synapse alone and takes about five minutes.
3. Merge the branch. Tag the merged commit and push the tag:

   ```powershell
   git tag v0.2.0
   git push origin v0.2.0
   ```

   The [Release workflow](../.github/workflows/release.yml) rehearses again, builds the installer and waits for approval if the environment is configured as above. Then it signs the update and creates a draft release with the installer, its `.sig` file and `latest.json`.
4. Download the installer from the draft. Try it on a PC without developer tools: install, send a message to a local model, select **Check for updates** and uninstall.
5. Publish the draft. Installed copies find it from that moment, because they ask for the latest published release. A pre-release is not offered to them.
6. After the first release, remove "The first installer has not been published yet" from the [README](../README.md#with-the-installer) and update the [roadmap](ROADMAP.md).

To try the workflow without a release, start it by hand on the **Actions** page. It then stops after the build. GitHub offers this once `release.yml` is on `main`.

To do it without GitHub, run `tools\package.py`, then `tools\sign.py` with the path of the installer, and upload the three files yourself.

## If a release is bad

Publish a fixed version with a higher number. Deleting the release only stops new updates, and installed copies do not go back by themselves. People can [install an earlier version](DATA.md#update-or-go-back) over the newer one.

## What the installer contains

| Part | Pinned in |
|---|---|
| Python, from [python-build-standalone](https://github.com/astral-sh/python-build-standalone), and llama.cpp | [downloads.json](../tools/downloads.json), with checksums |
| Python packages | [requirements.txt](../engine/requirements.txt), with checksums |
| Interface packages and Rust crates | `package-lock.json` and `Cargo.lock` |
| Visual C++ runtime files for llama.cpp | The Visual Studio build tools on the PC that builds |

To update Python or llama.cpp, change the address and checksum in `downloads.json`. The build stops if a program needs a library that a clean Windows does not have, or if a [licence text](../tools/licences) is missing.
