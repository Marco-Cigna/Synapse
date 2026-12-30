# Your data

[Overview](../README.md) · [Context and usage](CONTEXT.md) · [Integration](INTEGRATION.md) · [Security](../SECURITY.md)

Synapse keeps its database, log and patch previews in `%LOCALAPPDATA%\app.synapse.workspace\data` unless you [chose another](INTEGRATION.md#folders-on-this-pc). To back it up, close Synapse and copy the folder.

| In the folder | Contents |
|---|---|
| `synapse.sqlite` | Conversations, notes, projects, tasks and their runs, settings and token counts |
| `synapse.previous.sqlite` | An earlier database copy, if still available. Deleting records can change or remove it. |
| `synapse.log` | Small diagnostic log: request time, Synapse version, request type, duration, outcome, error type, and the exit code and safe diagnostic lines of a failed program (stays below 1 MB; oldest entries go first) |
| `worktrees` | For each patch review: the patch, its test output and a copy of the project |

## Diagnostic log

`synapse.log` records only technical details needed to investigate a failure (routine successful status polls are omitted). It never holds prompts, replies, titles, project or file names, environment values, accounts or session IDs. Any reference to your home folder appears as `%USERPROFILE%`, and unrecognised lines of error output are omitted.

**Settings → About & updates → Copy details for a bug report** shows Synapse, Windows, llama.cpp and enabled CLI versions (disabled CLIs are not started or checked), total and free memory, graphics devices and up to 30 recent log entries. Review these details before sharing them. Select **Copy** to put the report on the clipboard, or **Close** to dismiss it. Synapse does not submit it.

## Export

Open **Export or delete** from the menu beside a conversation, from **Project details** or with Ctrl+K. **Usage** has its own buttons at the end of the page.

| Format | Contents |
|---|---|
| Markdown | The messages, with the author and any recorded timestamp |
| JSON | Everything stored about the conversation or project, including notes, tasks, task runs, approvals, reviews and folder paths |
| CSV, for usage | One row per request: time in UTC, provider, model, status, token counts, cost and duration |

Exports are plain files, so look through them before you share them. A JSON export has `"format": "synapse.export"` and a `version`, then `projects`, `threads`, `tasks`, `runs` and `approvals`, or `usage`.

## Delete

Deleting a conversation removes its messages, notes, tasks, task runs, approvals and patch reviews. Deleting a project does this for everything in it. Usage records are deleted by age or all at once. None of it can be undone.

Clearing Usage removes its records and exports made afterwards omit them. Figures saved beside replies remain in conversation exports until you delete the conversation.

A task run keeps its own token counts and times, because its limits are measured against them. Clearing Usage does not give a run its budget back. The counts go when you delete the conversation.

Deleting records or clearing usage can also change `synapse.previous.sqlite` or remove it altogether, even before another upgrade. Keep a separate pre-update backup for rollback. Check warnings about incomplete cleanup. If you want to erase data, remember that separate backups can still contain it.

Synapse tries to remove previews once no task or pending interruption refers to them. If another program locks a folder, Synapse warns you and tries again on a later deletion. Created branches remain in your project. Other traces can survive in the following places.

- token totals, which no longer show the conversation they came from
- titles and briefs copied to separate tasks
- your project folder, branches and Git objects written during patch preview, even if you never approve the patch
- files you exported or backed up, and anything a CLI provider keeps
- traces that any deleted file leaves in the free space of a drive

## Update or go back

An update keeps your data, and so does going back to an earlier version. To go back, run the earlier installer and leave **Replace it** selected. **Uninstall it first** keeps your data too, unless you select the box that deletes it. The earlier version can only open your data if it knows the database format.

Synapse 0.2.0 uses database format 200, which stores each message in a separate row. Version 0.1 cannot open this format. Back up your data folder before updating, especially if you might need to return to 0.1.

The database has a version number. When a new Synapse needs to change the database, it first copies it to `synapse.previous.sqlite`. The change then happens completely or not at all, so an interrupted update leaves the database as it was.

| You open the database with | What happens |
|---|---|
| The same or a newer Synapse | It opens. An older database is copied, then updated. |
| An older Synapse, same format | It opens. Anything it does not know is left alone. |
| An older Synapse, newer format | It is left as it is, and Synapse tells you how to go back. |

To keep all later changes, reopen the database with the newer version. To return to 0.1 instead, follow these steps.

1. Close Synapse and back up the entire data folder separately. The backup preserves changes made since the update.
2. Find your separate backup from before the format change. If you use `synapse.previous.sqlite`, first check that it still contains the 0.1 data you need. Deletions or a later database update may have changed, removed or replaced it. A fresh installation has no earlier copy.
3. With Synapse closed, copy the older database over `synapse.sqlite` in the data folder. Launch your 0.1 executable or build 0.1 from source. Only data from the restored copy will appear.

The [rollback check](../tools/rollback.py) compares conversations and instructions after upgrading and restoring a copy. Turning off **Keep warm** alone cannot make the new database readable by 0.1.

## Uninstall

Close Synapse and back up your data separately before updating or uninstalling. Uninstalling removes the program and keeps your data. If you select **Also delete all Synapse data, including your conversations**, these two folders go with everything in them:

- `%LOCALAPPDATA%\app.synapse.workspace`, which holds the default data folder with its log and worktrees, and the llama.cpp builds
- `%APPDATA%\app.synapse.workspace`

A data folder anywhere else stays, with the `synapse.log` in it, and so does whatever a link leads to. Delete those yourself. The installer does not put the program into either of the two folders above.

Keep your own files out of the program folder. An update or an ordinary uninstall deletes everything in its `engine` folder. Both stop if they find a Synapse database there.

The installer and the uninstaller recognise Synapse's own files by `updates-replace-this-folder.txt` in the `engine` folder. After an interruption they also accept `unfinished-installation.txt` in the program folder. Without either file they change nothing and say so. If the files really are Synapse's, first move everything of your own out of `engine` and `synapse.old`, such as a data folder. Then delete these two, uninstall Synapse and install it again. Data outside them stays.

A build from source uses the same default data, so deleting that data affects it too. To remove such a build, first move or back up any data under its program folder. Delete that program folder and remove the desktop shortcut only if its target points to that copy.

## Changing what is stored

For contributors. The steps that build and update the database are in [store.py](../engine/store.py). Each has a number, and the hundreds are the format.

| The change | Do this |
|---|---|
| A new table, or a new column that may be empty | Add a step with the next number |
| A new setting with a default | Nothing. Older versions ignore it. |
| A new allowed value, or a new meaning for something stored | Add a step that starts the next hundred |

A step runs once, in a transaction with the ones before it, and is never edited after a release. Run `python tools/rollback.py` before you open a pull request.

### Task runs

Only [records.py](../engine/records.py) writes task runs, their steps and approvals. In another thread, open the database with `store.connect`, because a plain connection can leave deleted text in the file.

- **The goal is the only text.** Everything else is an ID, a hash, a number, a known word or the type of an error. Replies, prompts, test output, error messages, environment values and the session IDs of a provider do not belong here.
- **A new word needs no step, unlike in the table above.** An older version lists a kind or status it does not know and never acts on it. Do not give a known word a new meaning. An older version would take a stored `check` that only installs packages for a passed test.
- **Runs go with their conversation or task.** Triggers on `items` do this, so it also works when an older version deletes something. A run cannot start before its conversation is stored, because nothing would delete it. A step that moves conversations out of `items` has to replace the triggers first, or it deletes every run.
