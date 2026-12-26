# Changes

## 0.2.0

Not released yet.

- A small local diagnostic log in the data folder, clearer model and CLI error messages, and **Copy details for a bug report** in About & updates (shown for review before copying).
- Each message now has its own database row. Going back to 0.1 requires [restoring a copy from before the update](docs/DATA.md#update-or-go-back).

- Synapse suggests a first model based on free memory and links to the publisher for downloads.
- Synapse asks before closing during a reply, compaction, preview, project check or apply. If you switch away, the taskbar button flashes once when work lasting over ten seconds ends.
- After an interruption, choose Retry or Give up. Synapse checks for a finished branch before asking.
- Patch approvals survive a restart and apply only to the revision you tested and approved.
- Synapse asks Windows to stay awake during replies, compaction and project checks. The screen can still turn off.
- A Windows installer that includes Python and llama.cpp.
- Updates from inside the app, when you ask for them.
- Fixed a problem that stopped changes being saved after restarting with a large conversation history.
- Export and delete conversations, projects and usage records.
- Your data stays when you update and when you go back to an older version.
- CLI replies appear while they are written. **Keep warm** gets a CLI ready while you type.
- Plan limits of Codex, Claude Code and Antigravity on the Usage page.
- Stop project tests from Review. Tests also stop when they reach the five-minute limit.
- Review patches in projects with long file paths.
- Everything works with the keyboard, in Windows contrast themes and at 200% scaling. Screen readers hear names, places and changes.
- Ctrl+Plus and Ctrl+Minus change the size of the whole window.
- Replies format headings, lists, task lists, tables, quotes, links and highlighted code blocks, with safe link checks and streaming updates.
- Titles, file names and text sent to the engine never split characters or block saving.

## 0.1.0

- The first public version, installed from source.
