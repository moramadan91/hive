export type Owner = 'opus' | 'sonnet' | 'haiku' | 'codex' | 'muse' | 'antigravity' | 'qwen'
export type StepStatus = 'todo' | 'running' | 'done' | 'failed' | 'skipped'
export type PlanStep = { title: string; owner: Owner; status: StepStatus; note?: string; startedAt?: number; endedAt?: number }
// one external worker run started through the hive tools
export type Ext = {
  id: string; who: 'codex' | 'muse' | 'antigravity' | 'qwen'; step?: number; task: string; startedAt: number; endedAt?: number; ok?: boolean
  now: string; files: string[]; planned: string[]; cmds: number; tools: number; tokensIn: number; tokensOut: number; model?: string; ctx?: number
}
// one Claude subagent, as $.agent.list reports it
export type Sub = { id: string; type: string; model: string; label: string; status: string; startedAt: number; endedAt?: number; tokens: number; out: number; step?: number }
export type Use = { input: number; output: number; cacheRead: number; cacheWrite: number }
export type Limit = { kind: string; pct: number; resetsAt?: string }
// one Blender process: the report hive_progress.py writes, plus what ps says; no report = only ps
export type BlenderJob = { kind: string; name: string; startedAt: number; expectMs?: number; frame?: number; frames?: number; sample?: number; samples?: number; now?: string; left?: string }
export type Blender = {
  pid: number; script: string; startedAt: number; endedAt?: number; error?: string; ui?: boolean; cpu?: number; report: boolean
  job?: BlenderJob | null; done?: { kind: string; name: string; ms: number; ok: boolean }[]; count?: number
}
export type Run = {
  on: boolean; title: string; startedAt: number; steps: PlanStep[]; ext: Ext[]; subs: Sub[]
  main: Use & { turns: number; model: string }; byModel: Record<string, Use>; limits: Limit[]; costUsd?: number; at: number
  codexUsage?: { windows: { label: string; pct: number; resetsAt?: number }[]; plan?: string; credits?: string; at: number }
  museUsage?: { windows: { label: string; pct: number; resetsAt?: number }[]; plan?: string; at: number }
  antigravityUsage?: { windows: { label: string; group: string; pct: number; resetsAt?: number }[]; at: number }
  qwenUsage?: { context: number; at: number }
  qwenStart?: boolean // the server is off but Hive can start it
  blenderOn?: boolean // Qwen stays off while any Blender is open
  blender?: Blender[]
  // this task: limits and per-model tokens when the plan was set, limits when its last step ended
  endedAt?: number; limits0: Limit[]; limits1?: Limit[]; base: Record<string, Use>; cost0?: number; cost1?: number
}

declare module 'claude-code' {
  interface PluginState {
    hive: { run: Shaped<Run>; tick: number }
  }
}
