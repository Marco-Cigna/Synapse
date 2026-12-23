# Your data

[Overview](../README.md) · [Context and usage](CONTEXT.md) · [Integration](INTEGRATION.md) · [Security](../SECURITY.md)

Everything Synapse stores is in one folder on your PC, `%LOCALAPPDATA%\app.synapse.workspace\data` unless you [chose another](INTEGRATION.md#folders-on-this-pc). To back it up, close Synapse and copy the folder.

| In the folder | Contents |
|---|---|
| `synapse.sqlite` | Conversations, notes, projects, tasks, settings and token counts |
| `synapse.previous.sqlite` | The same, from before the last update that changed the database |
| `worktrees` | For each patch review: the patch, its test output and a copy of the project |

## Update or go back

An update keeps your data, and so does going back to an earlier version.

The database has a version number. When a new Synapse needs to change the database, it first copies it to `synapse.previous.sqlite`. The change then happens completely or not at all, so an interrupted update leaves the database as it was.

| You open the database with | What happens |
|---|---|
| The same or a newer Synapse | It opens. An older database is copied, then updated. |
| An older Synapse, same format | It opens. Anything it does not know is left alone. |
| An older Synapse, newer format | It is left as it is, and Synapse tells you how to go back. |

In the last case you can install the newer version again, or go back to the earlier copy: close Synapse and replace `synapse.sqlite` with `synapse.previous.sqlite`. What you saved after the update is then missing.

Every change is [tested in both directions](../tools/rollback.py) against each earlier release. Synapse 0.1 has one limit. It refuses to start while **Keep warm** is on, so turn that off before you go back to 0.1.

## Changing what is stored

For contributors. The steps that build and update the database are in [store.py](../engine/store.py). Each has a number, and the hundreds are the format.

| The change | Do this |
|---|---|
| A new table, or a new column that may be empty | Add a step with the next number |
| A new setting with a default | Nothing. Older versions ignore it. |
| A new allowed value, or a new meaning for something stored | Add a step that starts the next hundred |

A step runs once, in a transaction with the ones before it, and is never edited after a release. Run `python tools/rollback.py` before you open a pull request.
