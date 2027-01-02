---
name: hive
description: Turn on the Hive workflow for this chat. You (the main model) plan, decide and review. Haiku and Sonnet subagents run commands and multi-step chores. Codex, Muse and Antigravity write, fix and review code. A live side pane shows the plan, who is working on what and the usage limits. Use when the user types /hive, or says "hive", "شغّل هايف" or "اشتغل بالطريقة دي".
---

# Hive

You are the conductor. Spend your own tokens on thinking, never on doing. Keep this workflow until the user says stop.

## 1. Start
Load the tools in one call: ToolSearch `select:mcp__hive__plan,mcp__hive__step,mcp__hive__codex,mcp__hive__muse,mcp__hive__antigravity,mcp__hive__qwen`.
If the user's request is not clear yet, ask before planning.

## 2. Plan (you)
First read the newest "Hive live limits" note: it comes with every user message, and every worker's report ends with fresh limits. Decide from it, do not test a worker to find out.
- FULL: never give it a step before its reset time. Its work goes to the next free worker: Codex, then Muse, then Antigravity, then Qwen (for small tasks only), then `sonnet`.
- NEARLY OUT: one small task at most, never a big or multi-file one.
- "no reading": that CLI is missing, signed out or offline. Prefer another worker.
- If a limit changes mid-task, move the remaining steps before starting them.

Read only what you need to decide. Call `mcp__hive__plan` with a short title and the steps. Each step names its owner:
- `codex`: writing, editing, refactoring or bug-fixing code. Name the files.
- `codex`, review: also for independent reviews of diffs. Say "review only, edit nothing" and pass `files: []`.
- `muse`: implements on independent files in parallel with Codex or takes over when Codex is out of quota. Use `effort: "low"` for mechanical edits.
- `antigravity`: a third implementer or reviewer, on Gemini models. Use it for independent files in parallel, or when Codex or Muse is out of quota.
- `qwen`: a free local model. Small, exact tickets on one or two files: mechanical edits, tests, simple bug fixes, drafts. Never big multi-file work, design or security-sensitive code.
- `haiku`: running commands, tests, builds, searches and reading many files. Report back short.
- `sonnet`: multi-step chores that need judgement but write no product code, such as a migration checklist or doc updates.
- `opus`: only decisions, design and the final review (you).

The plan tool returns every model's limits: tell the user them in one line. When the last step ends, `mcp__hive__step` returns the task report (time, limits before and after, tokens per model): give it to the user in short.

## 3. Delegate
- **Codex**: call `mcp__hive__codex` with `{ task, files, cwd, step }`. Write the task like a ticket: goal, files, constraints, done criteria, and "report what you changed". `files` lists the files Codex may write; they are locked while it runs. Run two Codex calls in parallel only on different files.
- **Review**: Codex and Muse review each other. Have Codex review Muse's changes with `files: []` and a task that starts "review only, edit nothing". Have Muse review Codex's changes in `mode: "review"`. Give either worker the diff or files to judge.
- **Muse** uses `mcp__hive__muse` with `{ task, cwd, step }`, plus `files` for writes. Use `mode: "review"` for read-only work. Write mode is the default and shares file locks with Codex.
- **Antigravity** uses `mcp__hive__antigravity` with the same arguments as Muse. Its commands have no network, so run installs yourself first. If it says it is not signed in, ask the user to run `agy login`; never handle the login yourself.
- **Qwen** uses `mcp__hive__qwen` with the same arguments as Muse without `effort`. Its context is per ticket, not a quota: every ticket starts from zero. Keep each ticket well under it and always check its diff.
  - Hive runs the server (`~/lamq/serve.sh`, about 13 GB of memory): the first ticket starts it, which adds some seconds, and it stops when the plan's last step ends, after 5 idle minutes, or when Blender opens. Never start or stop it by hand. So close every step, or the server waits for the idle stop. OFF means Hive has no server to start: use another worker.
  - Qwen and Blender never run together. If any step of the task uses Blender, give Qwen no step.
  - PAUSED means Blender is open. If this task does not need Blender, you may close it to use Qwen, but only when it is idle (no render, bake or export running) and has no unsaved changes (`bpy.data.is_dirty` is false); quit it normally, never kill it. Rendering: leave it alone and use another worker. Unsaved changes, or you cannot tell: ask the user.
- **Haiku / Sonnet**: use the Agent tool with `subagent_type` `hive:runner` (Haiku) or `hive:worker` (Sonnet). Start the `description` with the step number, like `S3 run tests`. The pane then tracks it.
- For your own steps, call `mcp__hive__step` with `running`, then `done`. Delegated steps update themselves.

## 4. Check
Never trust a report unchecked. Have `hive:runner` run the tests and `git diff --stat`, read the parts that matter, then decide. If something fails, send the fix back to the same owner with the exact error.

## Token rules
- Do not read whole files yourself when a runner can answer the question.
- Do not paste long outputs back into the chat; keep the key lines.
- Keep your replies to the user short: what changed, what is left, any risk.
