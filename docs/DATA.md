# Your data

[Overview](../README.md) · [Context and usage](CONTEXT.md) · [Integration](INTEGRATION.md) · [Security](../SECURITY.md)

Everything Synapse stores is in one folder on your PC, `%LOCALAPPDATA%\app.synapse.workspace\data` unless you [chose another](INTEGRATION.md#folders-on-this-pc). To back it up, close Synapse and copy the folder.

| In the folder | Contents |
|---|---|
| `synapse.sqlite` | Conversations, notes, projects, tasks, settings and token counts |
| `synapse.previous.sqlite` | The same, from before the last update that changed the database |
| `worktrees` | For each patch review: the patch, its test output and a copy of the project |

## Export

Open **Export or delete** from the menu beside a conversation, from **Project details** or with Ctrl+K. **Usage** has its own buttons at the end of the page.

| Format | Contents |
|---|---|
| Markdown | The messages, with the author and any recorded timestamp |
| JSON | Everything stored about the conversation or project, including notes, tasks, reviews and folder paths |
| CSV, for usage | One row per request: time in UTC, provider, model, status, token counts, cost and duration |

Exports are plain files, so look through them before you share them. A JSON export has `"format": "synapse.export"` and a `version`, then `projects`, `threads` and `tasks`, or `usage`.

## Delete

Deleting a conversation removes its messages, notes, tasks and patch reviews. Deleting a project does this for everything in it. Usage records are deleted by age or all at once. None of it can be undone.

Clearing Usage removes its records and exports made afterwards omit them. Figures saved beside replies remain in conversation exports until you delete the conversation.

Synapse attempts to clear deleted content from the current and previous databases. Check any warnings about incomplete cleanup. Other copies can survive, including:

- token totals, which no longer show the conversation they came from
- titles and briefs copied to separate tasks
- your project folder, branches and Git objects written during patch preview, even if you never approve the patch
- files you exported or backed up, and anything a CLI provider keeps
- traces that any deleted file leaves in the free space of a drive

## Update or go back

An update keeps your data, and so does going back to an earlier version. To go back, run the earlier installer and leave **Replace it** selected. **Uninstall it first** keeps your data too, unless you select the box that deletes it.

The database has a version number. When a new Synapse needs to change the database, it first copies it to `synapse.previous.sqlite`. The change then happens completely or not at all, so an interrupted update leaves the database as it was.

| You open the database with | What happens |
|---|---|
| The same or a newer Synapse | It opens. An older database is copied, then updated. |
| An older Synapse, same format | It opens. Anything it does not know is left alone. |
| An older Synapse, newer format | It is left as it is, and Synapse tells you how to go back. |

In the last case you can install the newer version again, or go back to the earlier copy: close Synapse and replace `synapse.sqlite` with `synapse.previous.sqlite`. What you saved after the update is then missing.

Every change is [tested in both directions](../tools/rollback.py) against each earlier release. Synapse 0.1 has one limit. It refuses to start while **Keep warm** is on, so turn that off before you go back to 0.1.

## Uninstall

Uninstalling removes the program and keeps your data. If you select **Also delete all Synapse data, including your conversations**, the whole folder `%LOCALAPPDATA%\app.synapse.workspace` goes, with the llama.cpp builds and the worktrees in it. So does a folder of that name in `%APPDATA%`. A data folder anywhere else stays, and so does whatever a link leads to. Delete those yourself.

The installer and the uninstaller recognise Synapse's own files by `updates-replace-this-folder.txt` in the `engine` folder. Without it they change nothing and say so. If the files really are Synapse's, delete `engine` yourself, then uninstall Synapse and install it again. Your data stays.

## Changing what is stored

For contributors. The steps that build and update the database are in [store.py](../engine/store.py). Each has a number, and the hundreds are the format.

| The change | Do this |
|---|---|
| A new table, or a new column that may be empty | Add a step with the next number |
| A new setting with a default | Nothing. Older versions ignore it. |
| A new allowed value, or a new meaning for something stored | Add a step that starts the next hundred |

A step runs once, in a transaction with the ones before it, and is never edited after a release. Run `python tools/rollback.py` before you open a pull request.
