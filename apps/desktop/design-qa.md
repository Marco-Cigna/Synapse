# Synapse visual review · 23 December 2026

<!-- final result: passed -->
**The browser preview passed visual review.** These screenshots show the production build with sample data. The desktop window was checked separately.

| View | Size in CSS pixels | State |
|---|---|---|
| [Conversation](../../docs/screens/conversation.png) | 1320 × 848 | Reply tagged Local CLI, with its token counts and a patch ready for review. The next message goes to a local model. |
| [Context](../../docs/screens/context.png) | 1320 × 848 | Compacted conversation. Window in use, its parts and the notes. |
| [Usage](../../docs/screens/usage.png) | 1320 × 848 | 30 days, local models and two CLI providers |
| [Tasks](../../docs/screens/tasks.png) | 1320 × 848 | Six tasks in four groups, one selected |
| [Review](../../docs/screens/review.png) | 1320 × 848 | One file, seven additions, one removal. Approval is unavailable in the preview. |
| [Settings](../../docs/screens/settings.png) | 1320 × 848 | Two local models and three CLIs. The save bar stays visible. |
| [Make task](../../docs/screens/taskdialog.png) | 1320 × 848 | Opened from a message, with title, provider and brief filled in |
| [New chat](../../docs/screens/empty.png) | 1320 × 848 | Empty local conversation |
| [Narrow window](../../docs/screens/narrow.png) and [search](../../docs/screens/search.png) | 760 × 590 | The sidebar becomes an icon rail |

## Checked

- Also viewed the first run without a model, a missing llama.cpp folder, compaction in progress, notes open, a stopped reply, plan limits, and Usage and Context at 560 px wide.
- The production interface with a simulated engine sent CLI messages directly using Enter and the send button. Including earlier turns applied to one message and reset when switching providers.
- No horizontal page scrolling at 1320, 760 or 560 px.
- The daily chart works with the mouse and the arrow keys, and has a table with the same figures.
- Chart colours pass checks for contrast on the panel colour and for separation with common colour blindness.

## Checked on every change

[access.test.mjs](tests/ui/access.test.mjs) covers these with sample data:

| Check | How |
|---|---|
| Automatic WCAG 2.2 AA rules | axe-core on six pages and six dialogs |
| 200% scaling | The same pages at the space that a full screen window has on a 1920 × 1080 and a 1366 × 768 screen, plus a window 320 px wide. Every control can be brought into view. |
| Keyboard | Tab reaches each control once and shows where it is. A search, a task and a review work without a mouse. The focus returns when a dialog closes. |
| Screen reader | Names, roles, headings and announcements in the browser's accessibility tree |
| Contrast themes | What is chosen still has an outline |

## Still to do

- Listen to the key workflows with Narrator and NVDA. The accessibility tree shows what a screen reader receives, not how it sounds.
- Typing speed in a very long conversation.
