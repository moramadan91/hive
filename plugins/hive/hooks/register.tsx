import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { BLENDER_PY } from './blender'
import { QWEN_SERVER_SH } from './qwen-server'
import type { Blender, BlenderJob, Ext, Owner, PlanStep, Run, StepStatus, Sub, Use } from '../types'

const PANE = 'hive'
const TITLE = 'Hive'
const zero = (): Use => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
const fresh: Run = { on: false, title: '', startedAt: 0, steps: [], ext: [], subs: [], main: { ...zero(), turns: 0, model: '' }, byModel: {}, limits: [], at: 0, limits0: [], base: {} }
const run = atom({ plugin: 'hive', key: 'run' } as const, fresh, { shape: 'run-2' })
const tick = atom({ plugin: 'hive', key: 'tick' } as const, 0)

const EXTERNAL = ['codex', 'muse', 'antigravity', 'qwen'] as const
const OWNERS: Owner[] = ['opus', 'sonnet', 'haiku', ...EXTERNAL]
const mainUse: Record<string, Use> = {} // main thread, per model
const agentUse = new Map<string, { model: string; u: Use }[]>() // subagent id -> its usage, kept after it ends
const stepOf = new Map<string, number>() // subagent id -> plan step (from "S3 ..." in its description)
const locks = new Set<string>()
const handedOff = new Set<string>()
let lastUse = 0 // when the workers' limits were last read
let reading: Promise<void> | undefined // one read at a time; callers share it
let qwenBusy = false // not read from the pane state: a run cut off by a reload would look busy forever
const blenderSeen = new Map<number, number>() // Blender pid -> last time ps showed it

const fam = (m = '') => (/qwen/i.test(m) ? 'Qwen' : /muse/i.test(m) ? 'Muse' : /opus/i.test(m) ? 'Opus' : /sonnet/i.test(m) ? 'Sonnet' : /haiku/i.test(m) ? 'Haiku' : /gpt|codex|o\d/i.test(m) ? 'Codex' : m || '?')
const ownerName = (o: Owner) => o[0]!.toUpperCase() + o.slice(1)
const add = (a: Use, u: any) => ({ input: a.input + (u.input_tokens || 0), output: a.output + (u.output_tokens || 0), cacheRead: a.cacheRead + (u.cache_read_input_tokens || u.cached_input_tokens || u.cached || 0), cacheWrite: a.cacheWrite + (u.cache_creation_input_tokens || 0) })
const k = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n))
const clock = (ms: number) => { const s = Math.max(0, Math.round(ms / 1000)), m = Math.floor(s / 60); return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}` }
const hhmm = (iso?: string | number) => { if (!iso) return ''; const d = new Date(iso); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }
// reset time: clock today, otherwise "Dec 31"
const when = (at: string | number) => { const ms = typeof at === 'string' ? Date.parse(at) : at; return ms - Date.now() > 86400000 ? new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : hhmm(ms) }
const short = (s: string, n = 48) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t }
const base = (p: string) => p.split('/').pop() || p
const bar = (pct: number, w: number) => { const f = Math.round((Math.max(0, Math.min(100, pct)) / 100) * w); return ['█'.repeat(f), '░'.repeat(w - f)] as const }

async function setStep($: EngineInterface, i: number | undefined, status: StepStatus, note?: string) {
  if (!i) return
  await update($, run, r => ({
    ...r,
    steps: r.steps.map((s, j) => (j !== i - 1 ? s : {
      ...s, status, note: note ?? s.note,
      startedAt: status === 'running' ? s.startedAt ?? Date.now() : s.startedAt,
      endedAt: status === 'done' || status === 'failed' || status === 'skipped' ? Date.now() : undefined,
    })),
  }))
  const r = await read($, run)
  const fin = (s: PlanStep) => s.status === 'done' || s.status === 'failed' || s.status === 'skipped'
  if (r.steps.length && !r.endedAt && r.steps.every(fin)) {
    await poll($, true)
    await update($, run, x => ({ ...x, endedAt: Date.now(), limits1: x.limits, cost1: x.costUsd }))
    if (r.ext.some(x => x.who === 'qwen')) await stopQwen($)
  }
}

const sub = (a: Use, b?: Use): Use => ({ input: a.input - (b?.input ?? 0), output: a.output - (b?.output ?? 0), cacheRead: a.cacheRead - (b?.cacheRead ?? 0), cacheWrite: a.cacheWrite - (b?.cacheWrite ?? 0) })
const limName = (kind: string) => (kind === 'five_hour' ? '5-hour' : kind === 'seven_day' ? 'weekly' : kind)
// what this task cost: limits before and now/after, tokens per model since the plan was set
function taskReport(r: Run) {
  const used = Object.entries(r.byModel).map(([m, u]) => [m, sub(u, r.base[m])] as const).filter(([, u]) => u.input + u.output + u.cacheRead + u.cacheWrite > 0)
  const ext = EXTERNAL.map(w => [ownerName(w), r.ext.filter(x => x.who === w).reduce((a, x) => ({ i: a.i + x.tokensIn, o: a.o + x.tokensOut }), { i: 0, o: 0 })] as const).filter(([, t]) => t.i + t.o > 0)
  const after = r.limits1 ?? r.limits
  const limits = after.map(l => { const b = r.limits0.find(x => x.kind === l.kind); return { name: limName(l.kind), from: b?.pct, to: l.pct, delta: b ? Math.round((l.pct - b.pct) * 10) / 10 : undefined, resetsAt: l.resetsAt } })
  const cost = r.cost1 ?? r.costUsd, cost0 = r.cost0
  return { used, ext, limits, cost: cost !== undefined && cost0 !== undefined ? cost - cost0 : undefined }
}
function reportText(r: Run) {
  const t = taskReport(r), took = clock((r.endedAt ?? Date.now()) - r.startedAt)
  return [
    `Hive task "${r.title}" ${r.endedAt ? 'finished' : 'so far'} in ${took}.`,
    ...t.limits.map(l => `Claude ${l.name} limit: ${l.from ?? '?'}% -> ${l.to}% (${l.delta !== undefined ? `${l.delta >= 0 ? '+' : ''}${l.delta}%` : 'no reading before'})${l.resetsAt ? `, resets ${hhmm(l.resetsAt)}` : ''}`),
    ...t.used.map(([m, u]) => `${m}: ${k(u.input + u.cacheWrite)} in, ${k(u.cacheRead)} cached, ${k(u.output)} out`),
    ...t.ext.map(([m, x]) => `${m}: ${k(x.i)} in, ${k(x.o)} out (${m === 'Qwen' ? 'local, free' : 'its own plan'})`),
    ...(t.cost !== undefined ? [`Claude cost this task ~$${t.cost.toFixed(2)} (estimate)`] : []),
  ].join('\n')
}

async function patchExt($: EngineInterface, id: string, f: (x: Ext) => Partial<Ext>) {
  await update($, run, r => ({ ...r, ext: r.ext.map(x => (x.id === id ? { ...x, ...f(x) } : x)) }))
}

async function startExt($: EngineInterface, who: Ext['who'], a: any) {
  const id = `${who}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const x: Ext = { id, who, step: a.step, task: short(String(a.task || ''), 80), startedAt: Date.now(), now: 'starting', files: [], planned: a.files || [], cmds: 0, tools: 0, tokensIn: 0, tokensOut: 0 }
  await update($, run, r => ({ ...r, on: true, ext: [...r.ext.slice(-7), x] }))
  void $.ui.open({ id: PANE, title: TITLE })
  await setStep($, a.step, 'running')
  return id
}

// Codex writes code: one `codex exec --json` run, its events streamed into the pane.
async function runCodex($: EngineInterface, a: any) {
  const cwd = String(a.cwd || '')
  if (!cwd.startsWith('/')) return { result: 'cwd must be the absolute project path.' }
  const files: string[] = (a.files || []).map((f: string) => (f.startsWith('/') ? f : `${cwd.replace(/\/$/, '')}/${f}`))
  const home = (await $.env.get('HOME')) || '/tmp'
  const lockDir = `${home}/.claude/hive/locks`
  const held: string[] = []
  await $.process.run(['mkdir', '-p', lockDir])
  for (const f of files) {
    const l = `${lockDir}/${f.replace(/[^a-zA-Z0-9]+/g, '_').slice(-120)}`
    if (locks.has(f) || (await $.process.run(['mkdir', l])).exitCode !== 0) {
      for (const acquired of files.slice(0, held.length)) locks.delete(acquired)
      for (const h of held) await $.process.run(['rmdir', h])
      return { result: `LOCKED: ${f} is being written by another worker. Wait for it or pick other files.` }
    }
    locks.add(f); held.push(l)
  }
  const id = await startExt($, 'codex', a)
  const model = await $.env.get('HIVE_CODEX_MODEL'), provider = await $.env.get('HIVE_CODEX_PROVIDER')
  const effort = (await $.env.get('HIVE_CODEX_EFFORT')) || 'medium'
  const argv = ['codex', 'exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write', '-C', cwd,
    ...(provider ? ['-c', `model_provider="${provider}"`] : []), ...(model ? ['-m', model] : []), '-c', `model_reasoning_effort=${effort}`, String(a.task)]
  let buf = '', err = '', last = '', changed = new Set<string>(), code: number | null = null
  try {
    const p = $.process.spawn({ argv, cwd, input: '' })
    while (true) {
      const n = await p.next()
      if (n.done) { code = n.value.code; break }
      if (n.value.stream === 'stderr') { err = (err + n.value.text).slice(-3000); continue }
      buf += n.value.text
      const lines = buf.split('\n'); buf = lines.pop() || ''
      for (const line of lines) {
        let ev: any; try { ev = JSON.parse(line) } catch { continue }
        const it = ev.item || {}
        if (ev.type === 'item.started' && it.type === 'command_execution') await patchExt($, id, () => ({ now: `running ${short(String(it.command).replace(/^\/bin\/\w+ -lc /, ''), 40)}` }))
        else if (ev.type === 'item.completed' && it.type === 'command_execution') await patchExt($, id, x => ({ cmds: x.cmds + 1 }))
        else if (it.type === 'file_change') {
          for (const c of it.changes || []) if (c.path) changed.add(c.path)
          const names = [...changed]
          await patchExt($, id, () => ({ files: names, now: `editing ${base(names[names.length - 1] || '')}` }))
        } else if (ev.type === 'item.completed' && it.type === 'agent_message') { last = String(it.text || ''); await patchExt($, id, () => ({ now: short(last, 50) })) }
        else if (ev.type === 'turn.completed' && ev.usage) await patchExt($, id, x => ({ tokensIn: x.tokensIn + (ev.usage.input_tokens || 0), tokensOut: x.tokensOut + (ev.usage.output_tokens || 0) + (ev.usage.reasoning_output_tokens || 0), model: model || 'codex' }))
      }
    }
  } catch (e: any) { err += `\n${e?.message || e}` }
  finally {
    for (const f of files) locks.delete(f)
    for (const h of held) await $.process.run(['rmdir', h])
  }
  const ok = code === 0
  await patchExt($, id, () => ({ endedAt: Date.now(), ok, now: ok ? 'finished' : `failed (exit ${code})` }))
  await setStep($, a.step, ok ? 'done' : 'failed')
  const x = (await read($, run)).ext.find(e => e.id === id)
  return { result: [
    ok ? 'Codex finished.' : `Codex FAILED (exit ${code}). stderr tail:\n${err.slice(-1200)}`,
    `Files changed: ${[...changed].join(', ') || 'none reported'}`,
    `Tokens: ${x?.tokensIn ?? 0} in / ${x?.tokensOut ?? 0} out`,
    'Report:', last || '(no final message)',
  ].join('\n') }
}

// Muse writes code or reviews read-only, streaming its JSONL events into the pane.
async function runMuse($: EngineInterface, a: any) {
  const cwd = String(a.cwd || ''), readonly = a.mode === 'review'
  if (!cwd.startsWith('/')) return { result: 'cwd must be the absolute project path.' }
  if (!readonly && !Array.isArray(a.files)) return { result: 'files must be provided in write mode.' }
  const files: string[] = readonly ? [] : a.files.map((f: string) => (f.startsWith('/') ? f : `${cwd.replace(/\/$/, '')}/${f}`))
  const home = (await $.env.get('HOME')) || '/tmp', lockDir = `${home}/.claude/hive/locks`
  const bin = (await $.env.get('HIVE_MUSE_BIN')) || `${home}/.local/bin/muse`
  const effort = a.effort || (await $.env.get('HIVE_MUSE_EFFORT')) || 'medium', model = await $.env.get('HIVE_MUSE_MODEL')
  const argv = [bin, 'exec', '--json', '--workspace', cwd, '--no-foreign-personal-context', '--disable-approval', '--contributor-mode', 'off', '--reasoning-effort', effort,
    ...(model ? ['--model', model] : []), ...(readonly ? ['--disable-write', '--disable-shell'] : []), String(a.task)]
  const held = new Map<string, string>(), changed = new Set<string>()
  let id: string, buf = '', err = '', text = '', last = '', failure = '', code: number | null = null
  try {
    if (files.length) await $.process.run(['mkdir', '-p', lockDir])
    for (const f of files) {
      const l = `${lockDir}/${f.replace(/[^a-zA-Z0-9]+/g, '_').slice(-120)}`
      if (locks.has(f) || (await $.process.run(['mkdir', l])).exitCode !== 0) return { result: `LOCKED: ${f} is being written by another worker. Wait for it or pick other files.` }
      locks.add(f); held.set(f, l)
    }
    id = await startExt($, 'muse', readonly ? { ...a, files } : a)
    try {
      const p = $.process.spawn({ argv, cwd, input: '' })
      while (true) {
        const n = await p.next()
        if (n.done) buf += '\n'
        else if (n.value.stream === 'stderr') { err = (err + n.value.text).slice(-3000); continue }
        else buf += n.value.text
        const lines = buf.split('\n'); buf = lines.pop() || ''
        for (const line of lines) {
          let ev: any; try { ev = JSON.parse(line) } catch { continue }
          const type = ev?.payload_type, payload = ev?.payload || {}
          if (type === 'run.output.delta') { text += payload.text || ''; await patchExt($, id, () => ({ now: short(text.slice(-50), 50) })) }
          else if (typeof type === 'string' && type.includes('tool')) {
            const path = [payload.edit_facts?.path, payload.path, payload.file_path].find(v => typeof v === 'string')
            if (typeof path === 'string') changed.add(path)
            await patchExt($, id, () => ({ now: short(`${payload.edit_facts?.tool_name || payload.name || payload.tool_name || type}`, 40), files: [...changed] }))
          } else if (type === 'run.usage') {
            const models = payload.models || []
            await patchExt($, id, x => ({ tokensIn: models.reduce((n: number, m: any) => n + (m.input_tokens || 0), x.tokensIn), tokensOut: models.reduce((n: number, m: any) => n + (m.output_tokens || 0) + (m.reasoning_tokens || 0), x.tokensOut), model: models[0]?.model || 'muse' }))
          } else if (type === 'run.terminal.completed') {
            last = payload.text || text
            if (payload.terminal !== 'completed') failure = String(payload.reason || payload.terminal || 'unknown terminal status')
          }
        }
        if (n.done) { code = n.value.code; break }
      }
    } catch (e: any) { err += `\n${e?.message || e}` }
  } finally {
    for (const [f, l] of held) { locks.delete(f); await $.process.run(['rmdir', l]) }
  }
  const ok = code === 0 && !failure
  await patchExt($, id, () => ({ endedAt: Date.now(), ok, now: ok ? 'finished' : failure ? `failed (${short(failure, 40)})` : `failed (exit ${code})` }))
  await setStep($, a.step, ok ? 'done' : 'failed')
  const x = (await read($, run)).ext.find(e => e.id === id)
  return { result: [
    ok ? 'Muse finished.' : `Muse FAILED (exit ${code})${failure ? `: ${failure}` : ''}. stderr tail:\n${err.slice(-1200)}`,
    `Files changed: ${[...changed].join(', ') || 'none reported'}`,
    `Tokens: ${x?.tokensIn ?? 0} in / ${x?.tokensOut ?? 0} out`,
    'Report:', last || text || '(no final message)',
  ].join('\n') }
}

// Antigravity (Google's own `agy` CLI, the user's Google login) writes code or reviews read-only.
// Only the unmodified CLI is started: Google's terms allow that and forbid using its login token elsewhere.
async function runAntigravity($: EngineInterface, a: any) {
  const cwd = String(a.cwd || ''), readonly = a.mode === 'review'
  if (!cwd.startsWith('/')) return { result: 'cwd must be the absolute project path.' }
  if (!readonly && !Array.isArray(a.files)) return { result: 'files must be provided in write mode.' }
  const files: string[] = readonly ? [] : a.files.map((f: string) => (f.startsWith('/') ? f : `${cwd.replace(/\/$/, '')}/${f}`))
  const home = (await $.env.get('HOME')) || '/tmp', lockDir = `${home}/.claude/hive/locks`
  const bin = (await $.env.get('HIVE_ANTIGRAVITY_BIN')) || `${home}/.local/bin/agy`
  const effort = a.effort || (await $.env.get('HIVE_ANTIGRAVITY_EFFORT')) || 'medium', model = await $.env.get('HIVE_ANTIGRAVITY_MODEL')
  // proceed-in-sandbox, not an allow rule: command(*) would also approve commands that leave the sandbox
  const settings = readonly ? { permissions: { deny: ['write_file(*)', 'command(*)'] } } : { enableTerminalSandbox: true, toolPermission: 'proceed-in-sandbox' }
  // a denied request ends a headless run with no report, so say up front what is not available
  const rules = readonly ? 'Read only: do not edit files or run commands. Give the review as your final answer.' : 'Commands run in a sandbox without network. Never ask to bypass it; report what it blocked instead.'
  const argv = [bin, '-p', `${String(a.task)}\n\n${rules}`, '--output-format', 'stream-json', '--sandbox', '--settings', JSON.stringify(settings),
    // a slug from `agy models` already names its effort, and agy refuses a second one
    ...(model ? ['--model', model] : []), ...(/-(low|medium|high|xhigh)$/.test(model ?? '') ? [] : ['--effort', effort]), ...(readonly ? [] : ['--mode', 'accept-edits'])]
  const held = new Map<string, string>(), changed = new Set<string>()
  let id: string, buf = '', err = '', last = '', failure = 'no result', code: number | null = null
  try {
    if (files.length) await $.process.run(['mkdir', '-p', lockDir])
    for (const f of files) {
      const l = `${lockDir}/${f.replace(/[^a-zA-Z0-9]+/g, '_').slice(-120)}`
      if (locks.has(f) || (await $.process.run(['mkdir', l])).exitCode !== 0) return { result: `LOCKED: ${f} is being written by another worker. Wait for it or pick other files.` }
      locks.add(f); held.set(f, l)
    }
    id = await startExt($, 'antigravity', { ...a, files })
    try {
      const p = $.process.spawn({ argv, cwd, input: '' })
      while (true) {
        const n = await p.next()
        if (n.done) buf += '\n'
        else if (n.value.stream === 'stderr') { err = (err + n.value.text).slice(-3000); continue }
        else buf += n.value.text
        const lines = buf.split('\n'); buf = lines.pop() || ''
        for (const line of lines) {
          let ev: any; try { ev = JSON.parse(line) } catch { continue }
          const s = ev?.step_update, r = ev?.result
          if (s?.step_type === 'tool') {
            const t = s.tool_info || {}, path = t.parameters?.Path, shell = s.tool_name === 'run_command'
            if (s.state === 'DONE' && typeof path === 'string' && /edit|write|replace|delete/.test(s.tool_name) && !path.includes('/.gemini/')) changed.add(path)
            const now = short(shell ? `running ${t.parameters?.CommandLine ?? ''}` : `${s.tool_name}${typeof path === 'string' ? ` ${base(path)}` : ''}`, 48)
            await patchExt($, id, x => ({ now, files: [...changed], cmds: x.cmds + (shell && s.state === 'DONE' ? 1 : 0) }))
          } else if (s?.text_delta) await patchExt($, id, () => ({ now: short(s.text_delta, 50) }))
          if (s?.usage && s.state === 'DONE') await patchExt($, id, x => ({ tokensIn: x.tokensIn + (s.usage.input_tokens || 0), tokensOut: x.tokensOut + (s.usage.output_tokens || 0), model: model || 'antigravity' }))
          if (r) {
            last = r.response || ''
            const denied = (r.denied_actions || []).map((d: any) => d.action).join(', ')
            // a run stopped by a denied permission still says SUCCESS, with an empty response
            failure = r.status !== 'SUCCESS' ? String(r.error || r.status) : !last && denied ? `permission denied: ${denied}` : ''
          }
        }
        if (n.done) { code = n.value.code; break }
      }
    } catch (e: any) { err += `\n${e?.message || e}` }
  } finally {
    for (const [f, l] of held) { locks.delete(f); await $.process.run(['rmdir', l]) }
  }
  const ok = code === 0 && !failure
  await patchExt($, id, () => ({ endedAt: Date.now(), ok, now: ok ? 'finished' : `failed (${short(failure || `exit ${code}`, 40)})` }))
  await setStep($, a.step, ok ? 'done' : 'failed')
  const x = (await read($, run)).ext.find(e => e.id === id)
  return { result: [
    ok ? 'Antigravity finished.' : `Antigravity FAILED (exit ${code})${failure ? `: ${failure}` : ''}. stderr tail:\n${err.slice(-1200)}`,
    `Files changed: ${[...changed].join(', ') || 'none reported'}`,
    `Tokens: ${x?.tokensIn ?? 0} in / ${x?.tokensOut ?? 0} out`,
    'Report:', last || '(no final message)',
  ].join('\n') }
}

const qwenUrl = async ($: EngineInterface) => ((await $.env.get('HIVE_QWEN_URL')) || 'http://127.0.0.1:8080').replace(/\/+$/, '')
const escGitignore = (p: string) => p.replace(/[\\[\]*?!]/g, '\\$&')

// Blender and the local model do not fit in memory together
const blenderRunning = async ($: EngineInterface) => !!(await $.process.run(['pgrep', '-ix', 'blender'])).stdout.trim()

async function qwenLimits($: EngineInterface): Promise<Run['qwenUsage']> {
  const url = await qwenUrl($)
  const out = await $.process.run(['curl', '-sf', '-m', '2', `${url}/v1/models`], { timeoutMs: 4000 })
  if (out.exitCode !== 0) return undefined
  const m = JSON.parse(out.stdout)?.data?.find((x: any) => /qwen/i.test(x?.id) && Number(x?.context_length) > 0)
  return m ? { context: Number(m.context_length), at: Date.now() } : undefined
}

const qwenDir = async ($: EngineInterface) => `${(await $.env.get('HOME')) || '/tmp'}/.claude/hive/qwen`
// the script Hive may start: none when the user points at a server of their own
async function qwenServe($: EngineInterface) {
  if (await $.env.get('HIVE_QWEN_URL')) return undefined
  const file = `${(await $.env.get('HOME')) || '/tmp'}/lamq/serve.sh`
  return (await $.fs.exists(file)) ? file : undefined
}
// its own watcher ends it: when asked here, 5 minutes after the last job, or when Blender opens
const stopQwen = async ($: EngineInterface) => { await $.process.run(['touch', `${await qwenDir($)}/stop`]).catch(() => undefined) }
async function startQwen($: EngineInterface, serve: string) {
  const dir = await qwenDir($)
  await $.process.run(['sh', '-c', 'nohup sh -c "$0" hive-qwen-server "$@" >/dev/null 2>&1 </dev/null &', QWEN_SERVER_SH, dir, serve, '300'])
  // the wait runs in a shell: $.clock.sleep counts against this hook's 10 seconds, a process does not
  await $.process.run(['sh', '-c', 'sleep 3; i=0; while [ $i -lt 90 ] && [ -e "$0/pid" ]; do curl -sf -m 2 "$1/v1/models" >/dev/null && exit 0; sleep 2; i=$((i+1)); done; exit 1', dir, await qwenUrl($)], { timeoutMs: 400000 }).catch(() => undefined)
  const q = await qwenLimits($).catch(() => undefined)
  if (q) return q
  await stopQwen($)
}

async function runQwen($: EngineInterface, a: any) {
  const cwd = String(a.cwd || ''), readonly = a.mode === 'review'
  if (!cwd.startsWith('/')) return { result: 'cwd must be the absolute project path.' }
  if (!readonly && !Array.isArray(a.files)) return { result: 'files must be provided in write mode.' }
  if (qwenBusy) return { result: 'Qwen is busy: it runs one job at a time. Wait for it or use another worker.' }
  qwenBusy = true
  try {
    if (await blenderRunning($)) return { result: 'Qwen is paused: Blender is running and both do not fit in memory. Nothing was started. Use another worker.' }
    const url = await qwenUrl($)
    const serve = await qwenServe($)
    const q = (await qwenLimits($).catch(() => undefined)) ?? (serve ? await startQwen($, serve) : undefined)
    if (!q) return { result: serve ? `Qwen server did not start; see ${await qwenDir($)}/log. Use another worker.` : `Qwen server is not running at ${url}. Use another worker.` }
    const files: string[] = readonly ? [] : a.files.map((f: string) => (f.startsWith('/') ? f : `${cwd.replace(/\/$/, '')}/${f}`))
    const home = (await $.env.get('HOME')) || '/tmp', lockDir = `${home}/.claude/hive/locks`
    if (serve) await $.process.run(['touch', `${await qwenDir($)}/use`]).catch(() => undefined) // idle time counts from the last job
    const settings = {
      permissions: { allow: readonly ? [] : files.flatMap(f => [`Edit(/${escGitignore(f)})`, `Edit(/${escGitignore(f)}/**)`]) },
      sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, ...(readonly ? { filesystem: { denyWrite: ['/' + cwd] } } : {}) },
    }
    const rules = readonly
      ? 'Read only: do not edit files. Give the review as your final answer.'
      : `You may edit only these files: ${a.files.join(', ')}. Commands run in a sandbox without network. Do not work around a denied action; report it. End with a short report of what you changed.`
    // the real login tokens are unset so they are never sent to the local server
    const argv = ['env', '-u', 'CLAUDECODE', '-u', 'CLAUDE_CODE_OAUTH_TOKEN', '-u', 'ANTHROPIC_AUTH_TOKEN',
      `ANTHROPIC_BASE_URL=${url}`, 'ANTHROPIC_API_KEY=local', 'ANTHROPIC_MODEL=qwen-local', 'ANTHROPIC_DEFAULT_HAIKU_MODEL=qwen-local',
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1', `CLAUDE_CODE_MAX_CONTEXT_TOKENS=${q.context}`,
      'claude', '--bare', '-p', `${String(a.task)}\n\n${rules}`,
      '--tools', readonly ? 'Read,Bash' : 'Read,Edit,Write,Bash',
      '--permission-mode', 'dontAsk', '--settings', JSON.stringify(settings),
      '--output-format', 'stream-json', '--verbose', '--max-turns', '60', '--no-session-persistence']
    const held = new Map<string, string>(), changed = new Set<string>(), pending = new Map<string, string>()
    let id: string, buf = '', err = '', last = '', failure = 'no result', ctx = 0, denied: string[] = [], outside: string[] = [], code: number | null = null
    const mark = `${lockDir}/qwen-start-${Date.now()}` // files newer than this were written during the run
    try {
      if (files.length) await $.process.run(['mkdir', '-p', lockDir])
      for (const f of files) {
        const l = `${lockDir}/${f.replace(/[^a-zA-Z0-9]+/g, '_').slice(-120)}`
        if (locks.has(f) || (await $.process.run(['mkdir', l])).exitCode !== 0) return { result: `LOCKED: ${f} is being written by another worker. Wait for it or pick other files.` }
        locks.add(f); held.set(f, l)
      }
      if (!readonly) await $.process.run(['touch', mark])
      id = await startExt($, 'qwen', { ...a, files })
      try {
        const p = $.process.spawn({ argv, cwd, input: '' })
        while (true) {
          const n = await p.next()
          if (n.done) buf += '\n'
          else if (n.value.stream === 'stderr') { err = (err + n.value.text).slice(-3000); continue }
          else buf += n.value.text
          const lines = buf.split('\n'); buf = lines.pop() || ''
          for (const line of lines) {
            let ev: any; try { ev = JSON.parse(line) } catch { continue }
            if (ev?.type === 'system' && ev?.subtype === 'thinking_tokens') continue
            if (ev?.type === 'assistant') {
              const u = ev.message?.usage
              // this server's input_tokens already include the cached ones
              if (u) ctx = Math.max(ctx, u.input_tokens || 0)
              let now = '', cmdsAdd = 0
              for (const item of ev.message?.content || []) {
                if (item?.type === 'text' && item.text) now = short(String(item.text), 50)
                else if (item?.type === 'tool_use') {
                  if (item.name === 'Bash') { now = `running ${short(String(item.input?.command ?? ''), 40)}`; cmdsAdd++ }
                  else if (item.name === 'Edit' || item.name === 'Write') {
                    const fp = String(item.input?.file_path ?? '')
                    now = `editing ${base(fp)}`
                    if (item.id && fp) pending.set(item.id, fp)
                  } else if (item.name === 'Read') now = `reading ${base(String(item.input?.file_path ?? ''))}`
                }
              }
              await patchExt($, id, x => ({ ...(now ? { now } : {}), ...(cmdsAdd ? { cmds: x.cmds + cmdsAdd } : {}), ...(ctx ? { ctx } : {}) }))
            } else if (ev?.type === 'user' && Array.isArray(ev.message?.content)) {
              let added = false
              for (const item of ev.message.content) {
                if (item?.type === 'tool_result' && !item.is_error && pending.has(item.tool_use_id)) {
                  changed.add(pending.get(item.tool_use_id)!); pending.delete(item.tool_use_id); added = true
                }
              }
              if (added) await patchExt($, id, () => ({ files: [...changed] }))
            } else if (ev?.type === 'result') {
              last = String(ev.result || '')
              failure = ev.is_error || ev.subtype !== 'success' ? String(ev.result || ev.subtype) : ''
              const u = ev.usage || {}
              await patchExt($, id, () => ({ tokensIn: u.input_tokens || 0, tokensOut: u.output_tokens || 0, model: 'qwen', ...(ctx ? { ctx } : {}) }))
              if (Array.isArray(ev.permission_denials)) denied = ev.permission_denials.map((d: any) => short(`${d.tool_name} ${d.tool_input?.file_path || d.tool_input?.command || ''}`, 100))
            }
          }
          if (n.done) { code = n.value.code; break }
        }
      } catch (e: any) { err += `\n${e?.message || e}` }
      if (!readonly) {
        // it also writes files through shell commands, which no Edit event shows
        const found = await $.process.run(['find', cwd, '(', '-name', 'node_modules', '-o', '-name', '.git', '-o', '-name', '.claude', ')', '-prune', '-o', '-type', 'f', '-newer', mark, '-print'], { timeoutMs: 15000 }).catch(() => undefined)
        for (const f of (found?.stdout ?? '').split('\n').filter(Boolean)) files.some(t => f === t || f.startsWith(`${t.replace(/\/$/, '')}/`)) ? changed.add(f) : outside.push(f)
        await patchExt($, id, () => ({ files: [...changed] }))
      }
    } finally {
      for (const [f, l] of held) { locks.delete(f); await $.process.run(['rmdir', l]) }
      if (!readonly) await $.process.run(['rm', '-f', mark])
    }
    const ok = code === 0 && !failure
    await patchExt($, id, () => ({ endedAt: Date.now(), ok, now: ok ? 'finished' : `failed (${short(failure || `exit ${code}`, 40)})` }))
    await setStep($, a.step, ok ? 'done' : 'failed')
    const x = (await read($, run)).ext.find(e => e.id === id)
    return { result: [
      ok ? 'Qwen finished.' : `Qwen FAILED (exit ${code})${failure ? `: ${failure}` : ''}. stderr tail:\n${err.slice(-1200)}`,
      `Files changed: ${[...changed].join(', ') || 'none reported'}`,
      `Tokens: ${x?.tokensIn ?? 0} in / ${x?.tokensOut ?? 0} out`,
      `Context peak: ${ctx} of ${q.context} tokens (${Math.round((ctx / q.context) * 100)}%)`,
      ...(outside.length ? [`NOT in the ticket but modified during the run (by Qwen or another worker): ${outside.slice(0, 20).join(', ')}${outside.length > 20 ? ` and ${outside.length - 20} more` : ''}`] : []),
      ...(denied.length ? [`Denied: ${denied.join(', ')}`] : []),
      'Report:', last || '(no final message)',
    ].join('\n') }
  } finally {
    qwenBusy = false
  }
}

// "MM:SS", "HH:MM:SS" or "D-HH:MM:SS" from ps, in ms
const etimeMs = (t: string) => { const [d, c] = t.includes('-') ? t.split('-') : ['0', t]; return (Number(d) * 86400 + c!.split(':').reduce((n, x) => n * 60 + Number(x), 0)) * 1000 }
// Every Blender on this machine, whoever started it; the ones that ended stay 5 minutes.
async function blenders($: EngineInterface): Promise<Blender[]> {
  const dir = `${(await $.env.get('HOME')) || '/tmp'}/.claude/hive/blender`, now = Date.now(), out: Blender[] = []
  const ps = await $.process.run(['ps', '-axo', 'pid=,etime=,%cpu=,command=']).catch(() => undefined)
  const live = new Map<number, { startedAt: number; cpu: number; script: string }>()
  for (const line of (ps?.stdout ?? '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\S+)\s+([\d.]+)\s+(\S*\/)?blender(\s.*)?$/i)
    if (m) live.set(Number(m[1]), { startedAt: now - etimeMs(m[2]!), cpu: Math.round(Number(m[3])), script: m[5]?.match(/(?:-P|--python)\s+(?:\S*\/)?(\S+)/)?.[1] ?? m[5]?.match(/([^/\s]+\.blend)\b/)?.[1] ?? '' })
  }
  for (const f of await $.fs.list(dir).catch(() => [])) {
    const pid = Number(f.name.match(/^(\d+)\.json$/)?.[1])
    if (!pid) continue
    try {
      const b = JSON.parse(await $.fs.read(`${dir}/${f.name}`)), p = live.get(pid)
      if (p) blenderSeen.set(pid, now)
      // killed or crashed: no endedAt was written
      const endedAt = b.endedAt ?? (p || !ps ? undefined : blenderSeen.get(pid) ?? b.at)
      if (endedAt && now - endedAt > 300000) continue
      out.push({ ...b, endedAt, report: true, cpu: p?.cpu, ...(endedAt && !b.endedAt && (b.job || !b.ui) ? { error: 'stopped before it finished' } : {}) })
      live.delete(pid)
    } catch {}
  }
  for (const [pid, p] of live) out.push({ pid, ...p, report: false })
  return out.sort((a, b) => Number(!!a.endedAt) - Number(!!b.endedAt) || b.startedAt - a.startedAt).slice(0, 4)
}
// percent done; a bake has only the last run's time to go by, so it is an estimate that stops at 99
const jobPct = (j: BlenderJob, now: number) => {
  const part = j.samples ? (j.sample ?? 0) / j.samples : 0
  if (j.frames) return Math.min(100, Math.round((((j.frame ?? 0) + part) / j.frames) * 100))
  if (j.samples) return Math.round(part * 100)
  return j.expectMs ? Math.min(99, Math.round(((now - j.startedAt) / j.expectMs) * 100)) : undefined
}

// Live limits of the three workers, straight from their own CLIs: no model turn, no tokens, ~2 s.
const windowName = (min: number) => (min === 300 ? '5h' : min === 10080 ? 'week' : min >= 1440 ? `${Math.round(min / 1440)}d` : `${Math.round(min / 60)}h`)
async function codexLimits($: EngineInterface): Promise<Run['codexUsage']> {
  // the app-server quits when its input closes, so sleep holds it open; that is also the time limit
  const ask = ['{"id":1,"method":"initialize","params":{"clientInfo":{"name":"hive","version":"0"}}}', '{"method":"initialized"}', '{"id":2,"method":"account/rateLimits/read"}']
  let buf = ''
  for await (const { stream, text } of $.process.spawn({ argv: ['sh', '-c', `(printf '%s\\n' "$@"; sleep 8) | codex app-server`, 'sh', ...ask] })) {
    if (stream !== 'stdout') continue
    buf += text
    const line = buf.split('\n').slice(0, -1).find(l => l.startsWith('{"id":2,'))
    if (!line) continue
    const l = JSON.parse(line).result?.rateLimits
    // windows vary by plan: plus = 5h + week, free and go = one 30-day window; label each by its length
    const windows = [l?.primary, l?.secondary].filter((w: any) => w?.usedPercent != null).map((w: any) => ({ label: windowName(w.windowDurationMins), pct: Number(w.usedPercent), ...(w.resetsAt ? { resetsAt: Number(w.resetsAt) * 1000 } : {}) }))
    return windows.length ? { windows, ...(l.planType ? { plan: String(l.planType) } : {}), ...(Number(l.credits?.balance) > 0 ? { credits: String(l.credits.balance) } : {}), at: Date.now() } : undefined
  }
}
async function museLimits($: EngineInterface): Promise<Run['museUsage']> {
  const home = (await $.env.get('HOME')) || '/tmp'
  const out = await $.process.run([(await $.env.get('HIVE_MUSE_BIN')) || `${home}/.local/bin/muse`, 'usage', '--json'], { timeoutMs: 8000 })
  const a = out.exitCode === 0 ? JSON.parse(out.stdout).allowance : undefined
  const windows = a ? [['window', a.window], ['week', a.weekly]].filter(([, w]: any) => w?.usedPercent != null).map(([label, w]: any) => ({ label, pct: Number(w.usedPercent), ...(w.resetsAtMs ? { resetsAt: Number(w.resetsAtMs) } : {}) })) : []
  return windows.length ? { windows, ...(a.tier ? { plan: String(a.tier) } : {}), at: Number(a.asOfMs) || Date.now() } : undefined
}
async function antigravityLimits($: EngineInterface): Promise<Run['antigravityUsage']> {
  // /dev/null because each call would leave a log file
  const home = (await $.env.get('HOME')) || '/tmp'
  const out = await $.process.run([(await $.env.get('HIVE_ANTIGRAVITY_BIN')) || `${home}/.local/bin/agy`, '--log-file', '/dev/null', 'usage', '--json'], { timeoutMs: 8000 })
  const groups: any[] = out.exitCode === 0 ? JSON.parse(out.stdout).command?.data?.groups ?? [] : []
  const windows = groups.flatMap(g => (g.buckets || []).filter((b: any) => b.remaining_fraction != null).map((b: any) => ({ label: b.window === 'weekly' ? 'week' : String(b.window), group: String(g.name), pct: Math.round((1 - b.remaining_fraction) * 100), ...(b.reset_time ? { resetsAt: Date.parse(b.reset_time) } : {}) })))
  return windows.length ? { windows, at: Date.now() } : undefined
}
const readLimits = ($: EngineInterface) => reading ??= (async () => {
  const none = () => undefined // missing CLI, signed out or offline: "no reading", never an old number
  const [codexUsage, museUsage, antigravityUsage, qwenUsage, blenderOn, qwenStart] = await Promise.all([codexLimits($).catch(none), museLimits($).catch(none), antigravityLimits($).catch(none), qwenLimits($).catch(none), blenderRunning($).catch(() => false), qwenServe($).then(Boolean).catch(() => false)])
  await update($, run, r => ({ ...r, codexUsage, museUsage, antigravityUsage, qwenUsage, blenderOn, qwenStart }))
})().finally(() => { lastUse = Date.now(); reading = undefined })

// One line per model for the main model: who is free, who is nearly out, who is full and until when.
function limitsText(r: Run) {
  type W = { label: string; pct: number; resetsAt?: number | string }
  const row = (name: string, windows: W[] | undefined, credits?: string) => {
    if (!windows?.length) return `${name}: no reading`
    const top = Math.max(...windows.map(w => w.pct))
    const state = top >= 100 ? (credits ? 'FULL, only paid credits left, ask the user first' : 'FULL, do not use') : top >= 90 ? 'NEARLY OUT, small tasks only' : 'available'
    return `${name}: ${state} (${windows.map(w => `${w.label} ${Math.max(0, Math.round(100 - w.pct))}% left${w.resetsAt ? `, resets ${when(w.resetsAt)}` : ''}`).join('; ')})`
  }
  return [
    row('Claude (you, Sonnet, Haiku)', r.limits.map(l => ({ label: limName(l.kind), pct: l.pct, resetsAt: l.resetsAt }))),
    row('Codex', r.codexUsage?.windows, r.codexUsage?.credits),
    row('Muse', r.museUsage?.windows),
    // each model group has its own quota: one full group does not stop the others
    ...(r.antigravityUsage ? [...new Set(r.antigravityUsage.windows.map(w => w.group))].map(g => row(`Antigravity, ${g}`, r.antigravityUsage!.windows.filter(w => w.group === g))) : [row('Antigravity', undefined)]),
    r.blenderOn ? `Qwen (local): PAUSED, Blender is running, do not use${r.qwenUsage ? '; its server is still on, stop it to free memory' : ''}`
      : !r.qwenUsage ? (r.qwenStart ? 'Qwen (local): available (server asleep, starts by itself with the first ticket; no quota, one job at a time)' : 'Qwen (local): OFF, server not running')
      : qwenBusy ? 'Qwen (local): BUSY, one job at a time'
        : `Qwen (local): available (no quota, one job at a time, ${Math.round(r.qwenUsage.context / 1024)}k context)`,
  ].join('\n')
}
// a worker's report, then what is left after it
async function report($: EngineInterface, ran: Promise<{ result: string }>) {
  const { result } = await ran
  try {
    await reading // one that began before the worker ended has the old numbers
    await readLimits($)
    return { result: `${result}\n\nLimits now:\n${limitsText(await read($, run))}` }
  } catch { return { result } } // never lose the worker's report over a reading
}

// Subagents, usage and limits: read every 2 s while Hive is on.
async function poll($: EngineInterface, withUsage: boolean) {
  const agents = await $.agent.list()
  const subs: Sub[] = []
  for (const g of agents) {
    if (g.kind !== 'local_agent') continue
    if (g.usage?.length) agentUse.set(g.id, g.usage.map(u => ({ model: u.model, u: add(zero(), u) })))
    const out = (g.usage || []).reduce((n, u) => n + u.output_tokens, 0)
    const done = g.taskStatus !== 'running' && g.taskStatus !== 'pending'
    subs.push({ id: g.id, type: g.type, model: fam(g.model), label: short(g.label.split('\n').pop() || g.description, 60), status: g.status, startedAt: g.startTime, endedAt: done ? Date.now() : undefined, tokens: g.tokenCount, out, step: stepOf.get(g.id) })
  }
  const byModel: Record<string, Use> = {}
  const merge = (m: string, u: Use) => { const f = fam(m), b = byModel[f] ?? zero(); byModel[f] = { input: b.input + u.input, output: b.output + u.output, cacheRead: b.cacheRead + u.cacheRead, cacheWrite: b.cacheWrite + u.cacheWrite } }
  for (const [m, u] of Object.entries(mainUse)) merge(m, u)
  for (const list of agentUse.values()) for (const { model, u } of list) merge(model, u)
  const usage = withUsage ? await $.session.usage() : undefined
  if (Date.now() - lastUse >= 30000) await readLimits($)
  const blender = await blenders($)
  await update($, run, r => {
    const keep = r.subs.filter(s => !subs.some(n => n.id === s.id)).map(s => (s.endedAt ? s : { ...s, endedAt: Date.now(), status: 'completed' }))
    return {
      ...r, subs: [...keep, ...subs].slice(-8), byModel, blender, at: Date.now(),
      ...(usage ? { limits: usage.rateLimits.map(l => ({ kind: l.kind, pct: l.percentUsed, resetsAt: l.resetsAt })), costUsd: usage.cost?.usd } : {}),
    }
  })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'hive-pane', description: 'Show the Hive progress pane' })
    await $.command.register({ name: 'hive-blender', description: 'Show Blender render and bake progress in the Hive pane (adds one startup script to Blender; "off" removes it)' })
    const step = { type: 'integer', description: 'The plan step this run belongs to (1-based); the pane marks it running, then done or failed.' }
    await $.tool.register({
      name: 'plan',
      description: 'Hive: set the plan shown in the live pane (replaces the current one). Each step has an owner: opus (decisions, review), sonnet (multi-step chores), haiku (commands, tests, reads), codex (writes code), muse and antigravity (write code in parallel with codex, or review), qwen (small code tasks, local).',
      inputSchema: { type: 'object', required: ['title', 'steps'], properties: {
        title: { type: 'string' },
        steps: { type: 'array', items: { type: 'object', required: ['title', 'owner'], properties: { title: { type: 'string' }, owner: { type: 'string', enum: OWNERS } } } },
      } },
    })
    await $.tool.register({
      name: 'step',
      description: 'Hive: mark a plan step (1-based) running, done, failed or skipped, with an optional short note.',
      inputSchema: { type: 'object', required: ['index', 'status'], properties: { index: { type: 'integer' }, status: { type: 'string', enum: ['running', 'done', 'failed', 'skipped'] }, note: { type: 'string' } } },
    })
    await $.tool.register({
      name: 'codex',
      description: 'Hive: have Codex (OpenAI, the user\'s ChatGPT login) write or fix code. Blocks until Codex ends and returns its report, the files it changed and its tokens. The files listed are locked while it runs. Codex has no network.',
      inputSchema: { type: 'object', required: ['task', 'cwd', 'files'], properties: {
        task: { type: 'string', description: 'The full ticket: goal, files, constraints, done criteria, "report what you changed".' },
        cwd: { type: 'string', description: 'Absolute project path.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files (or folders) Codex may write, relative to cwd.' },
        step,
      } },
    })
    await $.tool.register({
      name: 'muse',
      description: 'Hive: have Muse Code (Meta, the user\'s Meta login) write or fix code (mode "write", default) or review read-only (mode "review"). Runs in parallel with Codex on different files. Blocks until it ends and returns its report, files changed and tokens.',
      inputSchema: { type: 'object', required: ['task', 'cwd'], properties: {
        task: { type: 'string', description: 'The full ticket or what to review.' },
        cwd: { type: 'string', description: 'Absolute project path.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files (or folders) Muse may write, relative to cwd. Required in write mode.' },
        mode: { type: 'string', enum: ['write', 'review'] },
        effort: { type: 'string', enum: ['low', 'medium', 'high'] },
        step,
      } },
    })
    await $.tool.register({
      name: 'antigravity',
      description: 'Hive: have Antigravity (Google, the user\'s Google login, Gemini models) write or fix code (mode "write", default) or review read-only (mode "review"). Runs in parallel with Codex and Muse on different files. Its commands run in a sandbox without network. Blocks until it ends and returns its report, files changed and tokens.',
      inputSchema: { type: 'object', required: ['task', 'cwd'], properties: {
        task: { type: 'string', description: 'The full ticket or what to review.' },
        cwd: { type: 'string', description: 'Absolute project path.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files (or folders) Antigravity may write, relative to cwd. Required in write mode.' },
        mode: { type: 'string', enum: ['write', 'review'] },
        effort: { type: 'string', enum: ['low', 'medium', 'high'] },
        step,
      } },
    })
    await $.tool.register({
      name: 'qwen',
      description: 'Hive: have Qwen (a local model on this Mac: free, private, no quota) write or fix code (mode "write", default) or review read-only (mode "review"). Best for small, exact tickets on one or two files. One job at a time, small context window, commands sandboxed without network. Hive starts its local server when needed and stops it after the task. Blocks until it ends and returns its report, files changed and tokens.',
      inputSchema: { type: 'object', required: ['task', 'cwd'], properties: {
        task: { type: 'string', description: 'The full ticket or what to review.' },
        cwd: { type: 'string', description: 'Absolute project path.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files (or folders) Qwen may write, relative to cwd. Required in write mode.' },
        mode: { type: 'string', enum: ['write', 'review'] },
        step,
      } },
    })
    void readLimits($) // ready before the first prompt
    let n = 0
    $.clock.every(1000, async () => {
      const r = await read($, run)
      if (!r.on) return
      await update($, tick, x => x + 1)
      if (++n % 2 === 0) await poll($, n % 20 === 0 || !r.limits.length)
    })
    return next(e)
  })

  on('command.run', { command: 'hive-pane' }, async $ => {
    await update($, run, r => ({ ...r, on: true }))
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: 'Hive pane opened.' }
  })

  on('command.run', { command: 'hive-blender' }, async ($, e) => {
    const home = await $.env.get('HOME')
    if (!home) return { text: 'HOME is not set.' }
    const roots = [`${home}/Library/Application Support/Blender`, `${home}/.config/blender`]
    const isVersion = (n: string) => /^\d+\.\d+$/.test(n)
    const off = e.args.trim() === 'off', touched: string[] = []
    // a Blender that was never opened has no user folder yet: take its version from the app
    const app = (await $.fs.list('/Applications/Blender.app/Contents/Resources').catch(() => [])).map(f => f.name).filter(isVersion)
    for (const [i, root] of roots.entries()) {
      const versions = new Set([...(await $.fs.list(root).catch(() => [])).map(f => f.name).filter(isVersion), ...(i === 0 ? app : [])])
      for (const v of versions) {
        const dir = `${root}/${v}/scripts/startup`, file = `${dir}/hive_progress.py`
        if (off) { if (await $.fs.exists(file)) { await $.process.run(['rm', file]); touched.push(file) } continue }
        await $.process.run(['mkdir', '-p', dir])
        await $.fs.write(file, BLENDER_PY)
        touched.push(file)
      }
    }
    if (!touched.length) return { text: off ? 'Blender progress was not installed.' : 'No Blender found. Open Blender once, then run /hive-blender again.' }
    return { text: `Blender progress is ${off ? 'off' : 'on'}, from the next Blender start. ${off ? 'Removed' : 'Added'}:\n${touched.join('\n')}` }
  })

  on('tool.run', { tool: 'mcp__hive__plan' }, async ($, e) => {
    const a = e as any
    const steps: PlanStep[] = (a.steps || []).map((s: any) => ({ title: String(s.title), owner: OWNERS.includes(s.owner) ? s.owner : 'opus', status: 'todo' }))
    await poll($, true) // fresh limits and totals: the "before" snapshot of this task
    await update($, run, r => {
      const same = r.title === a.title && r.startedAt > 0
      return { ...r, on: true, title: String(a.title || ''), steps, endedAt: undefined, limits1: undefined, cost1: undefined,
        ...(same ? {} : { startedAt: Date.now(), ext: [], limits0: r.limits, base: r.byModel, cost0: r.costUsd }) }
    })
    await $.ui.open({ id: PANE, title: TITLE })
    const r = await read($, run)
    return { result: `Plan set: ${steps.length} steps. Delegated steps update themselves; mark your own with mcp__hive__step. Tell the user these limits in one line now, and if a step's owner is FULL, set the plan again with another owner:\n${limitsText(r)}` }
  })
  on('tool.run', { tool: 'mcp__hive__step' }, async ($, e) => {
    const a = e as any
    await setStep($, a.index, a.status, a.note)
    const r = await read($, run)
    return { result: r.endedAt ? `All steps finished. Give the user this report:\n${reportText(r)}` : 'ok' }
  })
  on('tool.run', { tool: 'mcp__hive__codex' }, ($, e) => report($, runCodex($, e)))
  on('tool.run', { tool: 'mcp__hive__muse' }, ($, e) => report($, runMuse($, e)))
  on('tool.run', { tool: 'mcp__hive__antigravity' }, ($, e) => report($, runAntigravity($, e)))
  on('tool.run', { tool: 'mcp__hive__qwen' }, ($, e) => report($, runQwen($, e)))

  // The main model sees the live limits beside every prompt, before it plans anything.
  on('prompt.submit', async ($, e, next) => {
    const age = Date.now() - lastUse
    // up to 2 minutes old: answer at once and refresh behind; older: wait, at most 4 s
    if (age > 120000) await Promise.race([readLimits($), $.clock.sleep(4000)])
    else if (age > 30000) void readLimits($)
    const usage = await $.session.usage()
    // the wait ran out: say "no reading" rather than show old numbers as live
    const old = Date.now() - lastUse > 120000 ? { codexUsage: undefined, museUsage: undefined, antigravityUsage: undefined, qwenUsage: undefined } : {}
    const r = { ...(await read($, run)), ...old, limits: usage.rateLimits.map(l => ({ kind: l.kind, pct: l.percentUsed, resetsAt: l.resetsAt })) }
    return next({ ...e, context: [...(e.context ?? []), `Hive live limits at ${hhmm(Date.now())}. If this work will be delegated, choose owners from this before planning, and never plan a step for a FULL model. Otherwise ignore it.\n${limitsText(r)}`] })
  })

  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    const m = /^S(\d+)\b/i.exec(e.description)
    if (r.agentId && m) { stepOf.set(r.agentId, Number(m[1])); await setStep($, Number(m[1]), 'running') }
    return r
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId) {
      const s = stepOf.get(e.agentId)
      if (s) await setStep($, s, e.reason === 'answer' ? 'done' : 'failed')
    } else if (e.usage) {
      mainUse[e.usage.model] = add(mainUse[e.usage.model] ?? zero(), e.usage)
      const u = e.usage
      await update($, run, r => ({ ...r, main: { ...add(r.main, u), turns: r.main.turns + 1, model: u.model } }))
    }
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    const t = Number(await $.env.get('HIVE_HANDOFF_PCT')) || 95
    for (const l of (e as any).rateLimits || []) {
      if ((l.kind !== 'five_hour' && !String(l.kind).startsWith('seven_day')) || l.percentUsed < t) continue
      const key = `${l.kind}@${l.resetsAt ?? ''}`
      if (handedOff.has(key)) continue
      handedOff.add(key)
      await $.session.append({ type: 'user', content: [{ type: 'text', text: `Hive limit guard: Claude's ${limName(l.kind)} limit is at ${l.percentUsed}%${l.resetsAt ? ` (resets ${hhmm(l.resetsAt)})` : ''}. Stop starting new work. Right now, in the current project root, write HANDOFF.md so Codex or Muse can continue without you: 1) the goal in the user's words, 2) what is done (with file paths), 3) what is left as numbered steps, each small enough for one agent run, 4) decisions made and constraints/rules to keep, 5) how to verify (commands, expected result), 6) open questions. Keep it under 150 lines. Then tell the user, in their language, that it is written and they can continue in that folder with \`muse "Read HANDOFF.md and continue from the first unfinished step"\` or \`codex "Read HANDOFF.md and continue from the first unfinished step"\`, and that you will review their work when the limit resets.` }] })
      await $.ui.toast(`Hive: Claude ${limName(l.kind)} limit at ${l.percentUsed}% - writing HANDOFF.md`)
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    // one compact meter line: label, bar (max 20 wide), percent; 'cache' bars are good when high
    const meter = (label: string, pct: number, w: number, kind: 'limit' | 'cache' = 'limit') => {
      const [f, e] = bar(pct, Math.min(w, 20))
      const color = kind === 'cache' ? 'success' : pct >= 90 ? 'error' : pct >= 70 ? 'warning' : 'success'
      return <Text mono tabular>{label.padEnd(7)}<Text color={color}>{f}</Text><Text dimColor>{e}</Text> {pct}%</Text>
    }
    await read($, tick)
    const r = await read($, run)
    const now = Date.now(), w = Math.max(10, Math.min(30, (e.viewport?.columns ?? 44) - 20))
    const done = r.steps.filter(s => s.status === 'done' || s.status === 'skipped').length
    const live = r.ext.filter(x => !x.endedAt), recent = r.ext.filter(x => x.endedAt).slice(-3)
    const subsLive = r.subs.filter(s => !s.endedAt), subsDone = r.subs.filter(s => s.endedAt).slice(-3)
    const [pf, pe] = bar(r.steps.length ? (done / r.steps.length) * 100 : 0, w)
    const icon = (s: StepStatus) => (s === 'done' ? '✓' : s === 'running' ? '▶' : s === 'failed' ? '✗' : s === 'skipped' ? '–' : '·')
    const iconColor = (s: StepStatus) => (s === 'done' ? 'success' : s === 'running' ? 'warning' : s === 'failed' ? 'error' : undefined)
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>Hive{r.title ? ` · ${r.title}` : ''}</Text>
          {r.startedAt > 0 && (
            <Text mono tabular>
              <Text color={r.endedAt ? 'success' : 'warning'}>⏱ {clock((r.endedAt ?? now) - r.startedAt)}</Text>
              {r.steps.length > 0 && <Text bold> {Math.round((done / r.steps.length) * 100)}%</Text>}
              <Text dimColor> {r.endedAt ? 'finished' : 'running'}</Text>
            </Text>
          )}
          {!r.on && <Text dimColor>Off. Type /hive to start.</Text>}
        </Box>

        {r.steps.length > 0 && (
          <Box flexDirection="column">
            <Text bold>Plan <Text mono tabular>{done}/{r.steps.length}</Text></Text>
            <Text mono color="success">{pf}<Text dimColor>{pe}</Text></Text>
            {r.steps.map((s, i) => (
              <Text wrap="truncate-end">
                <Text color={iconColor(s.status)}>{icon(s.status)} </Text>
                <Text dimColor mono>{i + 1} </Text>{s.title} <Text dimColor>· {ownerName(s.owner)}</Text>
                {s.startedAt && <Text dimColor mono tabular> {clock((s.endedAt ?? now) - s.startedAt)}</Text>}
              </Text>
            ))}
          </Box>
        )}

        <Box flexDirection="column">
          <Text bold>Working now</Text>
          {!live.length && !subsLive.length && <Text dimColor>nobody · Opus is thinking or waiting</Text>}
          {live.map(x => (
            <Box flexDirection="column">
              <Text wrap="truncate-end"><Text color="warning">▶ {ownerName(x.who)}</Text>{x.step ? <Text dimColor> S{x.step}</Text> : ''} <Text dimColor mono tabular>{clock(now - x.startedAt)}</Text> {x.now}</Text>
              <Text dimColor mono tabular wrap="truncate-end">
                {'  '}files {x.planned.length ? `${Math.min(x.files.length, x.planned.length)}/${x.planned.length}` : x.files.length} · {x.cmds} cmds · {k(x.tokensIn)} in / {k(x.tokensOut)} out
              </Text>
            </Box>
          ))}
          {subsLive.map(s => (
            <Text wrap="truncate-end"><Text color="warning">▶ {s.model}</Text><Text dimColor> {s.type.replace(/^hive:/, '')}{s.step ? ` S${s.step}` : ''}</Text> <Text dimColor mono tabular>{clock(now - s.startedAt)} · {k(s.tokens)}</Text> {s.label}</Text>
          ))}
        </Box>

        {!!r.blender?.length && (
          <Box flexDirection="column">
            <Text bold>Blender</Text>
            {r.blender.map(b => {
              const j = b.endedAt ? undefined : b.job, pct = j ? jobPct(j, now) : undefined
              const left = j?.frames || !j ? undefined : j.left || (!j.samples && j.expectMs && j.expectMs > now - j.startedAt ? clock(j.expectMs - (now - j.startedAt)) : undefined)
              return (
                <Box flexDirection="column">
                  <Text wrap="truncate-end"><Text color={b.error ? 'error' : b.endedAt ? 'success' : 'warning'}>{!b.endedAt ? '▶' : b.error ? '✗' : '✓'}</Text> {b.script || 'Blender'} <Text dimColor mono tabular>{clock((b.endedAt ?? now) - b.startedAt)}{b.cpu !== undefined && !b.endedAt ? ` · CPU ${b.cpu}%` : ''}</Text></Text>
                  {j && <Text wrap="truncate-end">{'  '}{j.kind} · {j.name} <Text dimColor mono tabular>{clock(now - j.startedAt)}</Text></Text>}
                  {pct !== undefined && meter('', pct, w, 'cache')}
                  {j && <Text dimColor mono wrap="truncate-end">{'       '}{[
                    j.frames ? `frame ${Math.min((j.frame ?? 0) + 1, j.frames)}/${j.frames}` : '',
                    j.samples ? `sample ${j.sample ?? 0}/${j.samples}` : j.now ?? '',
                    left ? `${left} left` : '',
                    j.samples || j.frames || j.kind !== 'bake' ? '' : j.expectMs ? 'estimate from last run' : 'first run: no estimate yet',
                  ].filter(Boolean).join(' · ')}</Text>}
                  {!j && !b.endedAt && <Text dimColor>{'  '}{!b.report ? 'no details: run /hive-blender once' : b.ui ? 'open, not rendering' : 'running the script (building the scene)'}</Text>}
                  {b.error && <Text color="error" wrap="truncate-end">{'  '}{b.error}</Text>}
                  {(b.done ?? []).slice(-3).map(d => <Text dimColor wrap="truncate-end">{'  '}{d.ok ? '✓' : '✗'} {d.kind} · {d.name} <Text mono tabular>{clock(d.ms)}</Text></Text>)}
                </Box>
              )
            })}
          </Box>
        )}

        {(recent.length > 0 || subsDone.length > 0) && (
          <Box flexDirection="column">
            <Text bold>Just finished</Text>
            {recent.map(x => (
              <Text dimColor wrap="truncate-end"><Text color={x.ok ? 'success' : 'error'}>{x.ok ? '✓' : '✗'}</Text> {ownerName(x.who)} {clock((x.endedAt ?? now) - x.startedAt)} · {x.files.length} files · {x.task}</Text>
            ))}
            {subsDone.map(s => (
              <Text dimColor wrap="truncate-end"><Text color="success">✓</Text> {s.model} {s.type.replace(/^hive:/, '')} {clock((s.endedAt ?? now) - s.startedAt)} · {s.label}</Text>
            ))}
          </Box>
        )}

        {r.startedAt > 0 && (() => {
          const t = taskReport(r)
          return (
            <Box flexDirection="column">
              <Text bold>This task <Text dimColor>{r.endedAt ? 'before → after' : 'before → now'}</Text></Text>
              {!t.limits.length && <Text dimColor>no limit reading yet</Text>}
              {t.limits.map(l => (
                <Text mono tabular>
                  {l.name.padEnd(7)}{l.from ?? '?'}% → <Text bold>{l.to}%</Text>
                  {l.delta !== undefined && <Text color={l.delta > 5 ? 'warning' : 'success'}> {l.delta >= 0 ? '+' : ''}{l.delta}%</Text>}
                </Text>
              ))}
              {t.cost !== undefined && <Text dimColor>Claude ~${t.cost.toFixed(2)} this task (estimate)</Text>}
            </Box>
          )
        })()}

        <Box flexDirection="column">
          <Text bold>Claude limits</Text>
          {!r.limits.length && <Text dimColor>no reading yet (comes with the next reply)</Text>}
          {r.limits.map(l => (
            <Box flexDirection="column">
              {meter((l.kind === 'five_hour' ? '5-hour' : l.kind === 'seven_day' ? 'weekly' : l.kind), l.pct, w)}
              <Text dimColor mono>{'       '}left {Math.max(0, 100 - l.pct).toFixed(0)}%{l.resetsAt ? ` · resets ${when(l.resetsAt)}` : ''}</Text>
            </Box>
          ))}
          {r.codexUsage && <Box flexDirection="column">
            <Text bold>Codex</Text>
            {r.codexUsage.windows.map(x => (
              <Box flexDirection="column">
                {meter(x.label, x.pct, w)}
                <Text dimColor mono>{'       '}left {Math.max(0, 100 - x.pct).toFixed(0)}%{x.resetsAt ? ` · resets ${when(x.resetsAt)}` : ''}{r.codexUsage!.plan ? ` · ${r.codexUsage!.plan}` : ''}{Date.now() - r.codexUsage!.at > 600000 ? ` · as of ${hhmm(r.codexUsage!.at)}` : ''}</Text>
              </Box>
            ))}
          </Box>}
          {r.museUsage && <Box flexDirection="column">
            <Text bold>Muse</Text>
            {r.museUsage.windows.map(x => (
              <Box flexDirection="column">
                {meter(x.label, x.pct, w)}
                <Text dimColor mono>{'       '}left {Math.max(0, 100 - x.pct).toFixed(0)}%{x.resetsAt ? ` · resets ${when(x.resetsAt)}` : ''}</Text>
              </Box>
            ))}
            {r.museUsage.plan && <Text dimColor mono>{'       '}{r.museUsage.plan}</Text>}
          </Box>}
          {r.antigravityUsage && <Box flexDirection="column">
            <Text bold>Antigravity</Text>
            {r.antigravityUsage.windows.map(x => (
              <Box flexDirection="column">
                {meter(x.label, x.pct, w)}
                <Text dimColor mono>{'       '}left {100 - x.pct}%{x.resetsAt ? ` · resets ${when(x.resetsAt)}` : ''} · {x.group}</Text>
              </Box>
            ))}
          </Box>}
          {r.qwenUsage && (() => {
            const qx = [...r.ext].reverse().find(x => x.who === 'qwen' && x.ctx)
            return (
              <Box flexDirection="column">
                <Text bold>Qwen</Text>
                {qx && meter('ctx', Math.round((qx.ctx! / r.qwenUsage.context) * 100), w)}
                <Text dimColor mono>{'       '}local, no quota · {Math.round(r.qwenUsage.context / 1024)}k context · {r.blenderOn ? 'paused, Blender is running' : qwenBusy ? 'working' : 'ready'}</Text>
              </Box>
            )
          })()}
        </Box>
      </Box>
    )
  })
}
