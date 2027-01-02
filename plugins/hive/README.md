# Hive

A Claude Code plugin that splits the work between models to save tokens, with a live side pane.

- **Opus** (your main chat) plans, decides and reviews.
- **Haiku** (`hive:runner`) runs commands, tests, builds and searches.
- **Sonnet** (`hive:worker`) handles multi-step chores that need judgement.
- **Codex** (OpenAI) writes and fixes code, and reviews diffs read-only, through the `mcp__hive__codex` tool.
- **Antigravity** (Google, optional) writes code or reviews read-only on Gemini models, through the `mcp__hive__antigravity` tool.
- **Qwen** (local, optional) is a free, private local model for small, exact edits or read-only reviews, through the `mcp__hive__qwen` tool.

The **Hive** pane shows the plan, which model works on what right now, Codex's files and commands, and your Claude 5-hour and weekly limits. It opens by itself when the plan is set. `/hive-pane` opens it by hand.

**Blender progress:** run `/hive-blender` once. It adds one file, `hive_progress.py`, to Blender's user startup scripts, and the pane then shows every render (samples, frames, time left), bake and export, whoever started it. Blender reports nothing during a scripted bake, so its percentage is an estimate from the last run. `/hive-blender off` removes the file. Runs with `--factory-startup` show only the script name, time and CPU.

**Live limits:** with every message, Claude gets one short line per model (free, nearly out, or full and until when), so it never plans work for a model that has run out. Works whether or not the pane is open.

When Claude's 5-hour or weekly limit reaches 95%, Hive writes a HANDOFF.md handoff in the project root (goal, done, numbered next steps, decisions, verify commands, open questions) so Codex or Muse can continue. Set `HIVE_HANDOFF_PCT` to change the threshold. Works whether or not the pane is open.

## Use
Type `/hive` in any chat, then say what you want built.

## Needs
- `codex` CLI logged in with ChatGPT, on PATH. No API keys.
- Optional: `agy` CLI, signed in once with `agy login`.
- Optional: any Anthropic-compatible local server (default `http://127.0.0.1:8080`, override with `HIVE_QWEN_URL`) whose `/v1/models` lists a Qwen model with `context_length`. When `~/lamq/serve.sh` exists and `HIVE_QWEN_URL` is not set, Hive starts it with the first ticket and stops it when the plan ends, after 5 idle minutes, or when Blender opens. Qwen is paused while Blender is running, because both need a lot of memory.
- Optional env (in `~/.claude/settings.json` under `env`): `HIVE_CODEX_MODEL`, `HIVE_CODEX_PROVIDER` (for example `openai` when your Codex config points at another provider), `HIVE_CODEX_EFFORT` (default `medium`).
- Haiku and Sonnet agents run with `effort: medium`.
- Optional: `uv tool install "graphifyy[mcp]"`. When a project has `graphify-out/`, the agents ask the graph before reading files.

Token and cost figures are client-side estimates, not your bill.
