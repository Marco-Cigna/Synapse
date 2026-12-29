# Context windows and token usage

[Overview](../README.md) · [Roadmap](ROADMAP.md) · [Integration](INTEGRATION.md)

A model can only read a limited number of tokens at once. Synapse measures that window before every local request, makes room when it fills up and records what each request used.

![Context dialog with the share of the window in use](screens/context.png)

## In the app

| Where | What it shows |
|---|---|
| Ring beside the send button | Share of the usable window in use, including your draft. Amber from 80%. It turns red at 100% when automatic compaction is off. |
| **Context** (click the ring, or type `/context`) | Tokens held by instructions, notes, conversation and draft, plus free space and the part held for the reply. |
| Line in the conversation | Where earlier messages were compacted. **View notes** shows exactly what the model kept. |
| Each reply | Time, tokens in and tokens out. Expand it for cache, reasoning, cost and model. |
| **Usage** (sidebar, or type `/usage`) | Totals, tokens per day, a table by model, and the plan limits of each enabled CLI. |

`/compact` makes room straight away. Add a focus to keep more detail on one subject: `/compact the database schema`. The same actions are in Ctrl+K.

## How the window is divided

With the default profile:

```
8,192 window = 7,136 usable + 1,024 held for the reply + 32 safety margin
```

Synapse reserves **Max output** tokens for the reply. The model can still reach that limit before finishing. The ring shows use of the remaining space. For the same provider, it caps its estimate at the training length when known. To fit the actual local request, Synapse uses the smaller of the configured window and the server’s `n_ctx`. The training length (`n_ctx_train`) is separate metadata.

## Before each local request

1. The full request is rendered with the model's own chat template and counted with its own tokenizer. In live tests this matched the token count the server reported afterwards on every request.
2. If it fits, it is sent unchanged.
3. If it does not fit and automatic compaction is on, Synapse tries to summarise older messages.
4. If the request still exceeds the limit, Synapse leaves out the oldest turns and reports how many messages it omitted.
5. A single message that is too large on its own is refused, with its size and the space available.

The app shows an estimate, marked with ≈, only for text the model has not measured yet.

## Compaction

Automatic compaction aims to keep recent turns word for word in about 35% of the usable window. Synapse estimates their share from message lengths and keeps the pending message even if it exceeds that share. It summarises earlier turns into notes.

- Your conversation is not changed. **Use the full history again** in the Context dialog removes the notes.
- New notes are added below earlier ones. They are only rewritten once they pass 2,048 tokens, or a quarter of a window smaller than 8,192.
- History that is larger than the window, for example from a model with a bigger one, is read in several passes.
- It always runs on a local model. A conversation with a CLI is never sent out to be summarised.
- The tokens it uses are counted like any other request.

Notes lose detail, and small models lose more. With Qwen3 4B and a 4,096 window, five compactions in a row kept 13 and 14 of 14 test facts in two runs. Rewriting the notes every time had kept 9 and 11. A larger window means fewer compactions.

## Choosing a window

Set it per model under **Settings → Context window**. A larger window uses more graphics memory. Measured on the [reference PC](PERFORMANCE.md) with Qwen3 4B Q4_K_M and automatic GPU layers:

| Window | Graphics memory | Time to read and answer |
|---:|---:|---|
| 8,192 | 3.9 GB | 8.2 s for 6,304 tokens |
| 16,384 | 4.8 GB | 10.5 s for 13,472 tokens |

If the graphics card runs out, llama.cpp keeps some layers on the CPU, which is slower. The `q8_0` KV cache with flash attention on needs less memory per token.

## What each provider reports

Input always includes cached tokens. A count that a provider does not report is shown as a dash and never guessed.

| | Local | Codex | Claude Code | Antigravity |
|---|---|---|---|---|
| Input, cached, output | Yes | Yes | Yes | When its version sends them |
| Reasoning tokens | Calculated from hidden output | Yes | When reported | When its version sends them |
| Context in use | Exact | Latest call when reported, otherwise single-call turns only | Yes | Yes |
| Window size | Yes | When reported in warm mode, otherwise set it in Settings | Yes | Yes |
| Cost | None | No | Estimate | When reported in US dollars |
| Plan limits | None | Yes | Yes | Yes |

- Codex adds up every model call in a turn. In warm mode Synapse uses the latest usage snapshot for the turn and the last model call for context. In one-shot mode the context is left blank after a tool call.
- When Claude Code reports cumulative usage for a reused process, Synapse subtracts the previous totals before recording the reply.
- Plan limits do not come with replies. Opening **Usage** [asks each enabled CLI](INTEGRATION.md#clis) for them, at most once a minute. This takes a few seconds and sends no prompt. It needs a sign-in with a plan, Claude Code 2.1.273 or later and Antigravity 1.5.22 or later. If a check fails, the last known figures stay until their limit resets.
- Cost is an estimate made by the CLI. Your bill comes from the provider.
- CLI counts come from the CLI, which gets them from its provider. Two samples have been compared for Codex. The counts of three live replies on 23 December 2026 matched Codex's own log of the same replies. Separately, everything that this log held on one PC for 22 December (UTC) came to within 0.1% of the total that OpenAI reports for the account and day. This does not prove other replies, days or PCs. OpenAI's total cannot check a single reply, because it covers every use of the account and arrives hours later. Claude Code and Antigravity report the share of the plan that is used, but no token total to compare with.

Select **Include earlier turns** below your draft to share earlier exchanges and compacted notes for that message. The option resets after sending or switching providers. With [Keep warm](INTEGRATION.md#keeping-a-cli-ready) enabled, Claude Code can continue a matching conversation in memory if you select the option before you start typing. Messages without that selection always start with fresh context.

## What is stored

Each saved usage row contains the time, provider, model, conversation, status, token counts, estimated cost and duration. Synapse also keeps the latest plan limits. It stores no prompts or replies in usage records. Stopped and failed requests count when Synapse has identified the model and saved the row. A stopped local reply shows no output count, since llama.cpp only reports it at the end. An early failure can leave no row or context. A database write failure produces a warning.

The code is in [context.py](../engine/context.py), [usage.py](../engine/usage.py), [quota.py](../engine/quota.py), `read_usage` in [agents.py](../engine/agents.py) and [tokens.ts](../apps/desktop/src/tokens.ts).
