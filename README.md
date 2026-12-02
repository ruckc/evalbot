# EvalBot

Design an evaluation rubric, upload PDF proposals, and have one or more LLM judges score them —
with precise, evidence-backed measures and an agentic chat that helps you tighten the rubric.

Runs locally on an evaluator workstation (WSL2). No authentication; do not expose it to a network.

## Features

- **Rubric designer** — sections and criteria with weights, score scales, level descriptors, and
  assumptions at the rubric and criterion level.
- **Precise scoring measures** — each criterion is _compiled_ by the assistant model into 3–8
  independently checkable measures (yes/no or anchored scale questions with evidence requirements).
  Criterion scores are computed deterministically from the measure answers.
- **Multiple judges** — Anthropic, OpenAI, Google Gemini, and any OpenAI-compatible local server
  (Ollama, vLLM, LM Studio, llama.cpp). Scores are averaged across judges; disagreement is flagged.
- **Evidence verification** — every quote a judge cites is checked against the PDF text and marked
  verified/unverified, with page numbers.
- **Agentic refinement chat** — the assistant surfaces ambiguous terms, implicit thresholds and
  unstated assumptions, asks clarifying questions, and proposes rubric edits you accept or reject.
- **Targeted regrading** — every criterion carries a content hash; when the rubric changes, only the
  affected document × criterion cells are marked stale and regraded.
- Live progress (Server-Sent Events), CSV/JSON export, JSON rubric import.

## Setup

```bash
# Tooling (Node LTS) via mise — https://mise.jdx.dev
mise install
mise exec -- npm install

# Optional: provide keys via environment instead of the Settings page
export ANTHROPIC_API_KEY=...   OPENAI_API_KEY=...   GEMINI_API_KEY=...

mise exec -- npm run dev       # http://localhost:5173
```

Production-style run:

```bash
mise exec -- npm run build
mise exec -- npm start         # http://localhost:3000
```

`npm start` (`scripts/start.js`) sets local-friendly defaults, each overridable via env:
`BODY_SIZE_LIMIT=512M` (max upload request size; adapter-node's own default is only 512K),
`HOST=127.0.0.1` (loopback only — there is no auth), `PORT=3000`, and `ORIGIN=http://localhost:$PORT`
(required for uploads to pass SvelteKit's CSRF check over plain http). If you browse via another
hostname or port, set `ORIGIN` to match.

Then open **Settings**:

1. **Add a provider** (Anthropic, OpenAI, Gemini, or OpenAI-compatible) and test the connection.
   Saving connects and fetches the provider's model list.
2. **Choose models** to expose — only exposed models can be used by judges. You can refresh the list
   or add a model id manually.
3. **Create judges** from exposed models, and pick the assistant model used for compiling measures
   and the refinement chat.

Then create a rubric, upload PDFs, compile, and grade. Databases from earlier versions are migrated
automatically: each existing judge's connection becomes a provider.

### Local models

Add a provider of kind **OpenAI-compatible** with base URL e.g. `http://localhost:11434/v1` (Ollama);
for Ollama the model list includes parameter size, quantization, and context length. From WSL2, a server running on Windows is usually reachable at the Windows host
IP (`ip route | awk '/default/ {print $3}'`) or via `localhost` with mirrored networking enabled.

## Data

Everything is stored under `./data` (SQLite via `node:sqlite` + uploaded PDFs). Set
`EVALBOT_DATA_DIR` to relocate it. API keys entered in Settings are stored in that database in plain
text on your machine — prefer environment variables on shared workstations.

## Development

```bash
mise exec -- npm run check   # svelte-check / types
mise exec -- npm test        # vitest
mise exec -- npm run lint
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the module layout and contracts.
