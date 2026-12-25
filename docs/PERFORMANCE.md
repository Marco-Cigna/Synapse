# Performance

[Overview](../README.md) · [Roadmap](ROADMAP.md) · [Context and usage](CONTEXT.md)

These numbers come from one **reference PC**, a Windows 11 desktop with a 12-core processor, 32 GB of memory and a graphics card with 10 GB. Yours will differ. Run [the benchmark](../tools/bench.py) on your own model before changing GPU layers or threads:

```powershell
.venv\Scripts\python tools\bench.py C:\llama.cpp C:\Models\model.gguf --layers 40 --threads 4,8
```

Replace both paths with your own. The first is the folder that contains `llama-bench.exe`. The Synapse installer does not include that program. To get it, unpack a [llama.cpp release](https://github.com/ggml-org/llama.cpp/releases). The second is a GGUF model file on your PC. In PowerShell, put quotes around a path that contains spaces:

```powershell
.venv\Scripts\python tools\bench.py "C:\AI tools\llama.cpp" "D:\AI models\example model.gguf" --layers 40 --threads 4,8
```

To see all options, run `.venv\Scripts\python tools\bench.py --help`. The script needs the engine's packages, which [the setup steps](../CONTRIBUTING.md#set-up) install in `.venv`.

## Throughput · 20 December 2026

llama.cpp b13529, 128 prompt tokens, 24 generated tokens, 2 repeats, batch 128 and micro-batch 64. Rates are tokens per second. Each is a short throughput sample.

| Model | Backend | CPU threads | GPU layers | Prompt | Decode |
|---|---|---:|---:|---:|---:|
| Swift 27B IQ2_XS | Vulkan | 4 | 40 | 219.53 | 4.86 |
| Swift 27B IQ2_XS | Vulkan | 8 | 40 | 213.87 | **6.98** |
| Swift 27B IQ2_XS | CUDA | 4 | 40 | 275.26 | 4.93 |
| Swift 27B IQ2_XS | CUDA | 8 | 40 | **284.87** | 6.67 |
| Qwen 4B | Vulkan | 4 | 99 requested | 2,905.64 | 154.10 |
| Qwen 4B | CUDA | 4 | 99 requested | 3,500.82 | 167.04 |

**What this shows.** A 27B model that does not fit in 10 GB of graphics memory gained about 44% decode speed from 8 threads instead of 4. CUDA read the short prompt faster, and neither backend was faster at everything.

**Automatic GPU layers** are the default because they suit PCs that have not been measured. They leave 1 GiB of graphics memory free. A model much larger than the card can still leave little memory for other programs, as an earlier trial with the 27B model did, so set the layers by hand for those.

### End-to-end samples

One arithmetic reply followed by a small Python addition function through the actual local LangGraph node. Both models returned 42 for 17 + 25 and a correct short function. Cold time includes Python imports and model loading. The warm first-token interval starts inside the worker. These are different prompts and single measurements, not percentile estimates.

| Model on Vulkan | Cold total | Warm first visible token | Warm total |
|---|---:|---:|---:|
| Swift 27B | 36.08 s | 1.42 s | 4.67 s |
| Qwen 4B | 9.97 s | 0.05 s | 0.22 s |

Stopping a reply takes effect at the next token and keeps the model loaded. The next request on the 4B model then began answering in 0.1 s. Before 22 December, stopping unloaded the model and the next request took about 5 s.

### Windows build

- Interface size: 98 kB of JavaScript and 6 kB of CSS, both gzip. Sample data is a separate 3 kB file that only the browser preview loads.
- The native release created and then reopened a local workspace. The SQLite file modification time stayed unchanged on restart. A second launch retained one app instance. No tracked children remained after exit.
- The engine loads LangGraph in the background once the window has opened. This took 1.5 to 2.5 s and added 46 MiB to its memory. A message sent before it finishes waits for the rest.
- A 12-second idle sample with the local model unloaded averaged 0.033% total CPU across the host, Python and WebView process tree. This short check does not establish the five-minute CPU, memory or write budgets.

## Local CLI response times

Expand the duration beside a new CLI reply to see how long each step took to reach. The times are cumulative. The duration in seconds covers the engine request, including cleanup.

| Milestone | What Synapse measured |
|---|---|
| Sign-in checked | The CLI returned its account status |
| CLI launched | Synapse prepared the temporary folder and started the process |
| CLI reused | Synapse selected a compatible running process and rechecked sign-in |
| CLI prepared while typing | Sign-in, process and session were ready. Anything above 0 ms is time spent waiting for them to finish |
| Message sent to CLI | The session was open and Synapse passed the message on |
| First CLI event | The engine read the first JSON event after that, which may be setup information |
| First reply text | The engine received the first non-blank answer text. Codex may deliver a whole message at once |
| Text received by desktop | The window received that text, before rendering |
| Text on screen | Approximate time the text appeared, measured with a timer after rendering |

Each reply shows **CLI launched**, **CLI reused** or **CLI prepared while typing**. The time between **Message sent to CLI** and **First reply text** belongs to the CLI and its provider. Engine timings start when the engine begins the CLI request. The desktop timing starts when the window dispatches it. Stopped and failed requests show only the steps they reached. Older messages may have only a total duration.

For an authorised comparison, keep the CLI version, model, reasoning effort, prompt and history setting fixed. Codex reads your settings only with **Keep warm** on, so its reasoning effort can differ between the two modes. Record each run separately.

### From the CLI to the screen

A stand-in for a CLI writes 100 words in two seconds. Each word is the time at which it was written, and the window notes when it has drawn the word. The table shows the range of four runs in each place on 23 December 2026, in milliseconds.

| Where | Median | 95 of 100 | Longest |
|---|---:|---:|---:|
| Installed app | 5 to 7 | 8 to 20 | 10 to 26 |
| Microsoft Edge, with the same engine | 6 to 10 | 9 to 33 | 13 to 73 |

**What this shows.** A 60 Hz screen shows a new frame every 17 ms. Synapse drew most words within one frame and 95 of 100 within two. The rest of the wait for a CLI belongs to the steps above. The installer and interface [tests](../apps/desktop/tests) repeat this measurement and print the result.

### What Keep warm saves

[Keep warm](INTEGRATION.md#keeping-a-cli-ready) does the work before a message while you type it. When you start, the window sends the engine one request to prepare. The table shows the median milliseconds from that request until the CLI was ready, over two first starts and four follow-ups per CLI on 23 December 2026. No prompt was sent. Before each follow-up, the session was discarded as a finished message would do.

| CLI | First message | Follow-up | Memory while idle |
|---|---:|---:|---:|
| Codex 0.166.0 | 797 | 193 | 38 MB |
| Claude Code 2.1.354 | 365 | 562 | 163 MB |
| Antigravity 1.6.3 | 3,173 | 749 | 148 MB |

**What this shows.** If you type for longer than this, the message leaves at once. In these runs at most 0.1 ms of preparation was left. Claude Code takes longer for a follow-up because its previous process has to close first. Codex needs about 0.6 s more to connect to its provider, or 1.4 s after a first start, also in the background.

**Live replies.** Codex and Claude Code each received five short sums through the engine on the same day and answered all of them correctly. The table shows the milliseconds from sending the message to the first text. "Not prepared" is a follow-up sent without typing first, as **Retry** does.

| CLI | Keep warm off | Warm, not prepared | Warm, prepared |
|---|---:|---:|---:|
| Codex 0.166.0 | 6,741 | 3,815 and 4,323 | 2,488 and 2,962 |
| Claude Code 2.1.354 | 2,030 | 2,509 | 1,280 and 1,328 |

With earlier turns included, a prepared Claude Code took 1,181 ms. On average, preparation saved 1.3 s with Codex and 1.2 s with Claude Code. That is more than the steps before sending, because the CLI also finishes starting and connecting before the message arrives.

These are single observations, too few to give a typical saving. With Keep warm off, Codex ignores your settings and used about 8,000 more input tokens, so its first figure is not a like-for-like comparison. What remains is mostly the provider's answer, which depends on the model, its settings and the provider's load. Antigravity has not been measured live with preparation.

## Still to measure

Collect p50 and p95 for cold and warm Enter-to-first-visible-token, sustained decode at 1,024 tokens, key-to-paint with actual offload, plus peak RAM and VRAM. Compare a fixed coding set before favouring speed over answer accuracy. Warm launch stretch target is 800 ms.

## What to measure

Use a Windows release build, an empty data folder and a fixed fixture. Record commit, hardware, OS, WebView2 version, display scale, power mode and background workload with the results. Exclude dev servers and developer tools from idle measurements.

| Measure | Initial target | Test |
|---|---|---|
| First usable view | Warm p95 ≤ 1.5 s | Time process launch through first painted, selectable task. Use 20 launches after one warm-up. Separately record the first launch after a reboot. |
| Initial JavaScript | ≤ 200 KiB gzip | Sum boot chunks from the production manifest. Report CSS separately. Confirm the diff renderer is absent on launch. |
| Queue interaction | p95 ≤ 100 ms | Move through 1,000 seeded tasks for 100 selections. Measure input to the next paint with the correct inspector content. |
| Long conversation | p95 ≤ 100 ms key to paint | Replay 5,000 messages with a synthetic stream of 50 chunks per second for 60 seconds. Type while streaming and confirm that scrolling up holds the reading position. |
| Idle shell | Mean < 1% total CPU, ≤ 250 MiB private working set | After 30 seconds settling, sample the host and its WebView2 process tree every second for five minutes. Keep the worker idle with the model unloaded. |
| Idle storage | < 1 MiB app-owned writes in five minutes | Observe writes to the app profile, logs and database after startup. Report WebView cache writes separately. No model reads or recursive project scans. |
| Stop and exit | Stop feedback ≤ 150 ms, owned processes gone ≤ 5 s after exit | Close during a local run. Check child process IDs, listeners and GPU memory. Repeat five times, including once with a stalled stream. |

## Keep the shell cheap

- Render only visible queue rows and a bounded portion of the transcript. Load older turns in pages and preserve the scroll anchor. Measure before adding a virtualisation library.
- Buffer model fragments for up to 40 ms and flush immediately at completion. Update the active reply only. Highlight code after a fenced block closes. Keep the composer responsive during Markdown rendering.
- Read task summaries first and fetch diffs on demand. For large patches, load one file at a time. Cancel stale reads when selection changes.
- Keep logs bounded, batch persistence and avoid idle database writes. Minimise polling. Collect resource samples only while the monitor is open.
- Start with one run at a time. Do not preload the model on launch. Offer an explicit unload action and show whether quiet mode is waiting for an active run.

## Separate interface cost from model cost

1. **Shell only** — run the fixture tests with no worker. This establishes the frontend baseline.
2. **Deterministic replay** — send the same recorded synthetic stream through the worker twice. Compare timestamps at emission and paint to isolate rendering delay.
3. **Local model** — run the same fixed prompt with identical model file, context, seed, output cap and GPU settings. Measure cold load, warm first token, output tokens per second, peak RAM, peak VRAM and end-to-end time separately. Report answer correctness as well as speed.
4. **Team trial** — later, use a disposable checkout at a fixed revision with the same tests and provider for each run. Compare one and two workers on independent tasks. Count completed, accepted tasks per hour, retries, build minutes, bytes written by drive and tokens per accepted change. Stop if tests regress or tasks corrupt each other.

## Decision rule

Record raw observations, median and p95 where the sample size supports it. Repeat a missed target in the same conditions. Investigate the largest contributor before adding dependencies or increasing concurrency. Keep the simpler configuration unless the alternative improves accepted work per hour without degrading foreground responsiveness or correctness.

| Commit | Scenario | Fixture | Samples | Median | p95 | Target | Outcome / notes |
|---|---|---|---|---|---|---|---|
| — | Shell launch | 1,000 tasks | — | — | — | 1.5 s | Pending 1,000-task run |
