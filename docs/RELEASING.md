# Releasing Synapse

[Overview](../README.md) · [Roadmap](ROADMAP.md) · [Contributing](../CONTRIBUTING.md) · [Security](../SECURITY.md)

For the maintainer. A release is a Windows installer on the GitHub releases page. Installed copies find it when someone selects **Check for updates**.

Two signatures are involved. One does not replace the other.

| Signature | Checked by | Without it |
|---|---|---|
| Update signature, made with a key that you create | Synapse, before it installs an update | Installed copies cannot update themselves |
| [Windows signature](#windows-signature), made with a certificate | Windows, when someone opens the installer | Windows can warn about an unknown publisher, and Smart App Control can block Synapse |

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

- Windows can show **Windows protected your PC**. People then have to select **More info** and **Run anyway**, unless a policy of their organisation prevents it. This starts again [with every version](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation), because an unsigned file has no reputation at first.
- [Smart App Control](https://support.microsoft.com/en-us/windows/security/threat-malware-protection/smart-app-control-frequently-asked-questions) blocks an unsigned program that Microsoft does not know. It allows no exception for a single app.

The [README](../README.md#with-the-installer) says so to everyone who downloads it.

**Apply** after the first release, [on this page](https://signpath.org/apply). SignPath decides which projects it accepts. [Its terms](https://signpath.org/terms) are what counts. They ask for this, among other things:

- An OSI-approved licence for every part except system libraries. Ask first whether the Visual C++ files that llama.cpp needs count as such.
- A project that is maintained, documented and has some reputation.
- Two-factor sign-in for everyone who takes part, a review of every outside change and a manual approval of each release.
- Builds that can be traced to their source, with the project's name and the same version in every signed file.
- A **Code signing policy** on the README and the releases page. It has SignPath's own wording, the authors, reviewers and approvers, and a privacy statement that also covers parts such as WebView2 and the CLIs. Add it when the project is accepted, not before.

**Change the build** once it is accepted. Windows then names SignPath Foundation as the publisher. The signing happens on its servers, through [an action](https://docs.signpath.io/trusted-build-systems/github) that sends an uploaded artifact and returns the signed one. [release.yml](../.github/workflows/release.yml) and [package.py](../tools/package.py) need these steps in this order:

1. Compile `synapse.exe` and have it signed. Today, `package.py` compiles and packs in one go. SignPath cannot reach the program afterwards, because NSIS installers are not among [the packages that it can open](https://docs.signpath.io/artifact-configuration/reference).
2. Pack the installer twice, without compiling again. NSIS makes the uninstaller during this step and seals it into the installer, so nobody can sign it afterwards. Tauri's `signCommand` runs in between. In the first run, let it copy the uninstaller out, and have that copy signed. In the second run, let it put the signed file in place. The command also gets every other program and library, and has to leave those alone. This order works with a test certificate.
3. Have the installer of the second run signed.
4. Run **Sign the update** on exactly the file that came back, because the update signature covers the finished file.
5. Check the Windows signatures of the program, the installer and the uninstaller that it installs.

SignPath signs only Synapse's own programs. Python and llama.cpp stay as they are, so Smart App Control can still block those.

The Microsoft Store is another [free way](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options). It signs the package itself, but Synapse would first need an MSIX package.

## Each release

1. Start a branch. Set `version` in `apps/desktop/src-tauri/Cargo.toml` and run `cargo check` there, which also updates `Cargo.lock`. In [CHANGELOG.md](../CHANGELOG.md), replace "Not released yet." with the date. Synapse shows this version's part to everyone who updates.
2. Run the [checks](../CONTRIBUTING.md#set-up) and rehearse the release:

   ```powershell
   .venv\Scripts\python tools\rollback.py
   .venv\Scripts\python tools\rehearse.py
   ```

   The rehearsal needs a Windows session without administrator rights and a copy of the repository without your own changes. It builds two versions with a temporary update key. Their name and identifier are new in every run, `Synapse Rehearsal <token>` and `app.synapse.rehearsal.<token>`, so your own Synapse stays as it is. The first run also downloads Python and llama.cpp.

   It clicks through the installer of the older version, measures how soon replies are on screen, updates from inside the app and by hand, goes back, interrupts updates and makes them fail, tries folders that belong to something else, and uninstalls. The app gets a private profile and a `synapse.json` that leads away from your data. Never start one of these installers or apps by hand, because these two are missing then.

   If a scenario fails, the others are skipped and the test folder stays for diagnosis. Check which processes belong to the run before you delete it. The uninstaller also removes `HKCU\Software\Synapse contributors` if nothing else is in it.

   Before tagging, run the [Release workflow](../.github/workflows/release.yml) by hand on the reviewed commit. GitHub offers this on the **Actions** page once `release.yml` is on `main`. Check that both jobs pass. A manual run stops after the build. Only a tag signs the update and creates the draft.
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

To update Python or llama.cpp, change the address and checksum in `downloads.json`. The build stops if a program needs a library that a clean Windows does not have, if a [licence text](../tools/licences) is missing or if a path is too long for Windows.

The installer's pages come from Tauri. [installer.english.nsh](../apps/desktop/src-tauri/installer.english.nsh) replaces all of their texts, so after an update of Tauri, add the ones that are new.
