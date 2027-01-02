import { expect, mock, test } from 'claude-code/testing'

test('every prompt carries the live limits, and a full worker reads FULL', async ($, on) => {
  const soon = Date.now() + 3600000
  mock.env(on, { HOME: '/home/x' })
  on('clock.sleep', () => new Promise(() => {})) // the reads answer first
  on('session.usage', () => ({ value: { startedAt: 0, context: {}, rateLimits: [{ kind: 'five_hour', percentUsed: 30 }] } }) as any)
  on('process.spawn', async function* () {
    // the answer arrives in two pieces, as a pipe may cut it
    yield { stream: 'stdout', text: '{"id":1,"result":{}}\n{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":100,' } as const
    yield { stream: 'stdout', text: `"windowDurationMins":43200,"resetsAt":${Math.round(soon / 1000)}},"secondary":null}}}\n` } as const
    return { code: 0, signal: null }
  } as any)
  on('process.run', (_, e) => {
    if (e.argv[0]!.endsWith('/agy')) throw new Error('not installed')
    if (e.argv[0] === 'curl') throw new Error('server off')
    if (e.argv[0] === 'pgrep') throw new Error('no Blender')
    return { value: { exitCode: 0, stdout: JSON.stringify({ allowance: { window: { usedPercent: 0 }, weekly: { usedPercent: 93 } } }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  let seen: readonly string[] = []
  on('prompt.submit', (_, e) => { seen = e.context ?? []; return { text: e.text, context: e.context } })
  await $.prompt.submit({ text: 'build it' } as any)
  const text = seen.join('\n')
  for (const line of [/Claude .*: available \(5-hour 70% left\)/, /Codex: FULL, do not use \(30d 0% left, resets /, /Muse: NEARLY OUT.*week 7% left/, /Antigravity: no reading/, /Qwen \(local\): OFF/]) expect(text).toMatch(line)
})
