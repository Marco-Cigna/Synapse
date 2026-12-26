# Your data

[Overview](../README.md) · [Context and usage](CONTEXT.md) · [Integration](INTEGRATION.md) · [Security](../SECURITY.md)

Everything Synapse stores is in one folder on your PC, `%LOCALAPPDATA%\app.synapse.workspace\data` unless you [chose another](INTEGRATION.md#folders-on-this-pc). To back it up, close Synapse and copy the folder.

| In the folder | Contents |
|---|---|
| `synapse.sqlite` | Conversations, notes, projects, tasks and their runs, settings and token counts |
| `synapse.previous.sqlite` | The same, from before the last update that changed the database |
| `synapse.log` | Small diagnostic log: request time, Synapse version, request type, duration, outcome, error type, and the exit code and safe diagnostic lines of a failed program (stays below 1 MB; oldest entries go first) |
| `worktrees` | For each patch review: the patch, its test output and a copy of the project |

## Diagnostic log

`synapse.log` records only technical details needed to investigate a failure (routine successful status polls are omitted). It never holds prompts, replies, titles, project or file names, environment values, accounts or session IDs. Any reference to your home folder appears as `%USERPROFILE%`, and unrecognised lines of error output are omitted.

**Settings → About & updates → Copy details for a bug report** shows Synapse, Windows, llama.cpp and enabled CLI versions (disabled CLIs are not started or checked), total and free memory, graphics devices and the last log entries so you can review them before copying. Nothing is sent anywhere.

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

Synapse attempts to clear deleted content from the current and previous databases. Check any warnings about incomplete cleanup. Other copies can survive, including:

- token totals, which no longer show the conversation they came from
- titles and briefs copied to separate tasks
- your project folder, branches and Git objects written during patch preview, even if you never approve the patch
- files you exported or backed up, and anything a CLI provider keeps
- traces that any deleted file leaves in the free space of a drive

## Update or go back

Synapse 0.2.0 stores each message in a separate row. Version 0.1 cannot open this format. Back up your data folder before updating, especially if you might need to return to 0.1.

The database has a version number. When a new Synapse needs to change the database, it first copies it to `synapse.previous.sqlite`. The change then happens completely or not at all, so an interrupted update leaves the database as it was.

| You open the database with | What happens |
|---|---|
| The same or a newer Synapse | It opens. An older database is copied, then updated. |
| An older Synapse, same format | It opens. Anything it does not know is left alone. |
| An older Synapse, newer format | It is left as it is, and Synapse tells you how to go back. |

To keep all later changes, reopen the database with the newer version. To return to 0.1 instead, follow these steps.

1. Close Synapse and back up the entire data folder separately. The backup preserves changes made since the update.
2. Find a copy from before the format change. Immediately after upgrading from 0.1, this is `synapse.previous.sqlite`. A later database update may have replaced it. A new installation has no earlier copy.
3. With Synapse closed, copy the older database over `synapse.sqlite` in the data folder. Run the earlier installer or launch the earlier executable. Only data from the restored copy will appear.

Every change is [tested in both directions](../tools/rollback.py) against each earlier release. Synapse 0.1 has one limit. It refuses to start while **Keep warm** is on, so turn that off before you go back to 0.1.

## Uninstall

Uninstalling removes the program and keeps your data. If you select **Delete the application data**, `%LOCALAPPDATA%\app.synapse.workspace` goes as well, including your conversations, `synapse.log` and the llama.cpp builds in it. Deleting the data folder removes `synapse.log` too. A data folder in another place is never removed. Delete it yourself.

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
