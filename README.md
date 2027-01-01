# Hive

[English](#english) · [العربية](#العربية)

<a id="english"></a>

## English

**One model conducts. The rest play.** Hive is a Claude Code plugin that splits one task across several models, so your Claude tokens go to planning and review, and a live pane beside the chat shows who is doing what.

## How it works

| Who | Does |
| --- | --- |
| Opus (your main chat) | plans, decides, reviews the final result |
| Haiku (`hive:runner`) | commands, tests, builds, searches, reading many files |
| Sonnet (`hive:worker`) | multi-step chores that need judgement (docs, checklists) |
| Codex (OpenAI, `mcp__hive__codex`) | writes and fixes code, reviews diffs read-only |
| Muse Code (Meta, `mcp__hive__muse`) | writes code on independent files in parallel with Codex, takes over when Codex is out of quota, cross-reviews Codex |
| Antigravity (Google, `mcp__hive__antigravity`) | writes code on independent files or reviews read-only, on Gemini models |

The loop:
1. You say what to build. Claude makes a **plan** with a short title and steps, and each step has an owner.
2. Claude hands each step to its owner. Codex, Muse and Antigravity get a ticket with the files they may write; those files are locked while they run.
3. Claude checks every report: it has Haiku run the tests and `git diff --stat`, reads the parts that matter, and sends failures back to the same owner.
4. At the end the pane shows the task report: time, Claude limits before and after.

## The pane

The **Hive** pane shows, live:
- the plan, each step's owner and timer, overall percent and elapsed time;
- who is working now: Codex's file and command, Muse's files, each subagent's model, task and tokens;
- this task's Claude 5-hour and weekly limit before and after;
- your current Claude, Codex, Muse and Antigravity limits.

Claude sees those limits too, beside every message you send: who is free, who is nearly out, who is full and until when. So it picks a worker that can do the job before it plans. The readings come from each CLI itself and use no tokens; Codex needs a version with `codex app-server`.

Open it with `/hive-pane`. Turn the workflow on with `/hive`.

## Install

In Claude Code:

```
/plugin marketplace add moramadan91/hive
/plugin install hive@hive
```

Then type `/hive` in any chat and say what you want built.

Or drop [`Hive-Start.md`](Hive-Start.md) into any chat: Claude installs Hive if it is missing, checks Codex, and turns Hive on.

After an update, run `/plugin marketplace update hive` and `/plugin update hive@hive`, then restart Claude Code.

## Needs

- **Claude Code** with plugin hooks support (the pane and the Codex tool use them).
- **[Codex CLI](https://github.com/openai/codex)** logged in with your ChatGPT account, on your PATH. No API keys.
- **Muse Code CLI** (optional) logged in with your Meta account. Hive uses `~/.local/bin/muse` unless `HIVE_MUSE_BIN` is set.
- **[Antigravity CLI](https://antigravity.google/docs/cli)** (optional): run `agy login` once with your own Google account; Hive uses that plan's quota. Hive uses `~/.local/bin/agy` unless `HIVE_ANTIGRAVITY_BIN` is set. Hive only starts the unmodified CLI, which [Google's terms](https://antigravity.google/terms) permit, and never reads its login token. By default Google may use what you send to improve its products; turn that off in the Antigravity settings.
- **[graphify](https://pypi.org/project/graphifyy/)** (optional): `uv tool install "graphifyy[mcp]"`. When a project has `graphify-out/`, the Haiku and Sonnet agents ask the graph before reading files, and the plugin's `graphify` MCP server serves it. Without it they read files as usual.

Optional, in `~/.claude/settings.json` under `env`:
- `HIVE_CODEX_MODEL`: the Codex model to use.
- `HIVE_CODEX_PROVIDER`: for example `openai` when your Codex config points at another provider.
- `HIVE_CODEX_EFFORT`: reasoning effort, default `medium`.
- `HIVE_MUSE_MODEL` and `HIVE_MUSE_EFFORT`: Muse's model and default effort.
- `HIVE_ANTIGRAVITY_MODEL` (a slug from `agy models`) and `HIVE_ANTIGRAVITY_EFFORT`: Antigravity's model and default effort.
- `HIVE_HANDOFF_PCT`: the limit percent that makes Claude write `HANDOFF.md`, default `95`.

## Mac launcher

`plugins/hive/bin/Hive.command`: double-click, pick a project folder, and Claude Code opens there with Hive on.

Token and cost figures are client-side estimates, not your bill.

## License

MIT

---

<a id="العربية"></a>

## العربية

**موديل واحد يقود، والباقي يشتغلوا.** Hive إضافة (plugin) لـClaude Code بتقسّم الشغل على كذا موديل، علشان توكنز Claude تروح على التخطيط والمراجعة بس، وفي لوحة حيّة جنب الشات بتوريك مين شغّال على إيه.

## إزاي بيشتغل

| مين | بيعمل إيه |
| --- | --- |
| Opus (الشات الرئيسي عندك) | بيخطط، بيقرر، وبيراجع النتيجة النهائية |
| Haiku (`hive:runner`) | الأوامر، التستات، الـbuilds، البحث، وقراية ملفات كتير |
| Sonnet (`hive:worker`) | الشغل المتعدد الخطوات اللي محتاج تقدير (توثيق، قوائم مراجعة) |
| Codex (OpenAI، `mcp__hive__codex`) | بيكتب ويصلّح الكود، ويراجع الـdiffs للقراءة بس |
| Muse Code (Meta، `mcp__hive__muse`) | بيكتب كود على ملفات مستقلة بالتوازي مع Codex، وبياخد الشغل لو Codex خلص الحصة، وبيراجع شغل Codex |
| Antigravity (Google، `mcp__hive__antigravity`) | بيكتب كود على ملفات مستقلة أو بيراجع للقراءة بس، بموديلات Gemini |

الدورة بتشتغل كده:
1. انت بتقول عايز إيه. Claude يعمل **خطة** فيها عنوان قصير وخطوات، وكل خطوة ليها صاحب.
2. Claude بيدّي كل خطوة لصاحبها. Codex وMuse وAntigravity بياخدوا تذكرة فيها الملفات اللي مسموح لهم يكتبوها، والملفات دي بتتقفل وهما شغّالين.
3. Claude بيراجع كل تقرير: بيخلّي Haiku يشغّل التستات و`git diff --stat`، وبيقرا الأجزاء المهمة، ولو فيه فشل بيرجّعه لنفس الصاحب.
4. في الآخر اللوحة بتوريك تقرير المهمة: الوقت، حدود Claude قبل وبعد.

## اللوحة (The pane)

لوحة **Hive** بتوريك وانت شغّال:
- الخطة، وصاحب كل خطوة وعدّادها، ونسبة الإنجاز الكلية والوقت اللي فات؛
- مين شغّال دلوقتي: الملف والأمر بتوع Codex، ملفات Muse، موديل وشغل وتوكنز كل subagent؛
- حدود Claude لمدة 5 ساعات وأسبوعية للمهمة دي قبل وبعد؛
- حدودك الحالية في Claude وCodex وMuse وAntigravity.

وClaude نفسه بيشوف الحدود دي مع كل رسالة بتبعتها: مين فاضي، مين قرّب يخلص، ومين واقف ولحد إمتى. فبيختار اللي يقدر يشيل الشغل قبل ما يخطط. القراءة جاية من كل CLI نفسه ومن غير أي توكنز، وCodex محتاج إصدار فيه `codex app-server`.

افتح اللوحة بـ`/hive-pane`، وشغّل النظام بـ`/hive`.

## التثبيت

جوه Claude Code:

```
/plugin marketplace add moramadan91/hive
/plugin install hive@hive
```

بعدين اكتب `/hive` في أي شات وقول عايز إيه يتبنى.

أو حط ملف [`Hive-Start.md`](Hive-Start.md) في أي شات: Claude هيركّب Hive لو مش موجود، ويتأكد من Codex، ويشغّل Hive.

بعد أي تحديث، شغّل `/plugin marketplace update hive` و`/plugin update hive@hive`، وبعدين أعد تشغيل Claude Code.

## المتطلبات

- **Claude Code** بدعم plugin hooks (اللوحة وأداة Codex بيعتمدوا عليه).
- **[Codex CLI](https://github.com/openai/codex)** مسجّل دخول بحساب ChatGPT بتاعك، وموجود في الـPATH. مفيش API keys.
- **Muse Code CLI** (اختياري) مسجّل دخول بحساب Meta بتاعك. Hive بيستخدم `~/.local/bin/muse` إلا لو حطيت `HIVE_MUSE_BIN`.
- **[Antigravity CLI](https://antigravity.google/docs/cli)** (اختياري): شغّل `agy login` مرة واحدة بحساب Google بتاعك، وHive هيستخدم حصة اشتراكك. Hive بيستخدم `~/.local/bin/agy` إلا لو حطيت `HIVE_ANTIGRAVITY_BIN`. Hive بيشغّل الـCLI الأصلي زي ما هو، وده مسموح في [شروط Google](https://antigravity.google/terms)، وعمره ما بيقرا الـtoken. الافتراضي إن Google ممكن تستخدم اللي بتبعته في تحسين منتجاتها، وتقدر تقفل ده من إعدادات Antigravity.
- **[graphify](https://pypi.org/project/graphifyy/)** (اختياري): `uv tool install "graphifyy[mcp]"`. لو المشروع فيه `graphify-out/`، الـagents بتوع Haiku وSonnet بيسألوا الجراف قبل ما يقروا الملفات، وسيرفر `graphify` اللي في البلاجن بيقدّمه. من غيره بيقروا الملفات عادي.

اختياري، في `~/.claude/settings.json` تحت `env`:
- `HIVE_CODEX_MODEL`: موديل Codex اللي عايزه.
- `HIVE_CODEX_PROVIDER`: مثلاً `openai` لو إعداد Codex بتاعك بيشاور على provider تاني.
- `HIVE_CODEX_EFFORT`: مجهود التفكير، الافتراضي `medium`.
- `HIVE_MUSE_MODEL` و`HIVE_MUSE_EFFORT`: موديل Muse والمجهود الافتراضي.
- `HIVE_ANTIGRAVITY_MODEL` (اسم من `agy models`) و`HIVE_ANTIGRAVITY_EFFORT`: موديل Antigravity والمجهود الافتراضي.
- `HIVE_HANDOFF_PCT`: نسبة الحد اللي تخلّي Claude يكتب `HANDOFF.md`، الافتراضي `95`.

## لانشر الـMac

`plugins/hive/bin/Hive.command`: دبل كليك، اختار فولدر المشروع، وClaude Code هيفتح فيه وHive شغّال.

أرقام التوكنز والتكلفة تقديرية من جهازك، مش فاتورتك.

## الترخيص

MIT
