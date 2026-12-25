import { expect, test } from 'claude-code/testing'

const PANE = { plugin: 'hive', component: 'Pane', requestId: 'hive', surface: 'desktop', props: { title: 'Hive', isFocused: false, bodyColumns: 50, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} } } as const
const run = (blender: unknown[]) => ({ on: true, title: '', startedAt: 0, steps: [], ext: [], subs: [], main: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, model: '' }, byModel: {}, limits: [], at: 0, limits0: [], base: {}, blender, antigravityUsage: { windows: [{ label: 'week', group: 'Gemini Models', pct: 40 }], at: 0 } })

test('the pane shows Blender runs and the Antigravity quota', async ($, on) => {
  const now = Date.now()
  on('state.get', (_, e) => ({ value: { value: e.key === 'run' ? { shape: 'run-2', value: run([
    { pid: 1, script: 'anim.py', startedAt: now, report: true, job: { kind: 'render', name: 'f_', startedAt: now, frame: 5, frames: 10, sample: 32, samples: 64 } },
    { pid: 2, script: 'build.py', startedAt: now, report: true, job: { kind: 'bake', name: 'room', startedAt: now - 30000, expectMs: 60000 } },
    { pid: 3, script: 'probe.py', startedAt: now, report: false },
  ]) } : 0, version: 1 } }))
  const ui = await $.ui.mount(PANE)
  for (const text of [/55%/, /frame 6\/10 · sample 32\/64/, /50%/, /estimate from last run/, /run \/hive-blender once/, /left 60% · Gemini Models/]) expect(await ui.find({ type: 'Text', text })).toBeDefined()
  await ui.unmount()
})
