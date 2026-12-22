# Prototype Instructions

Run the local server yourself and open the preview in the browser available to this environment. Do not give the user server-start instructions when you can run it.

Before making substantial visual changes, use the Product Design plugin's `get-context` skill when the visual source is unclear or no longer matches the current goal. When the user gives durable prototype-specific design feedback, preferences, or decisions, record them in `AGENTS.md`.

When implementing from a selected generated mock, treat that image as the source of truth for layout, component anatomy, density, spacing, color, typography, visible content, and hierarchy.

Build app UI in `src/`. Keep `.openai/hosting.json`, `worker/index.js`, `scripts/prepare-sites-build.mjs`, and `tests/sites-worker.test.mjs` intact so the same local prototype can be handed to Sites. Before a Sites handoff, run `npm run build` and `npm run test:sites`; the build must leave `dist/client/index.html`, `dist/server/index.js`, and `dist/.openai/hosting.json`.

Synapse uses [the running conversation view](../../docs/screens/conversation.png) as the visual reference. Keep one collapsible navigation shell across screens and use the mint accent sparingly.

Label installed tools **Local CLI** and on-device inference **Local model**. Use a terminal icon for CLIs. Explain provider processing in Settings. Once enabled, a CLI receives messages directly without a send confirmation. Keep earlier turns opt-in per message and preserve separate approvals for tests and patches.

This repository is meant to be public. Keep personal names, paths, projects and accounts out of code, sample data, tests and screenshots. Folders for one PC belong in `synapse.local.json`, which Git ignores.
