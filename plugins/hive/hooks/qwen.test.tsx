import { expect, mock, test } from 'claude-code/testing'

const okModels = { exitCode: 0, stdout: JSON.stringify({ data: [{ id: 'Qwen4-35B', context_length: 65536 }] }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
const emptyRun = { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }

test('qwen server answering /v1/models reports available with 64k context', async ($, on) => {
  mock.env(on, { HOME: '/home/x' })
  on('clock.sleep', () => new Promise(() => {}))
  on('session.usage', () => ({ value: { startedAt: 0, context: {}, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] } }) as any)
  on('process.spawn', async function* () { yield { stream: 'stdout', text: '\n' } as const; return { value: { code: 0, signal: null } } } as any)
  on('process.run', (_, e) => {
    if (e.argv[0] === 'curl') return { value: okModels }
    if (e.argv[0]!.endsWith('/agy')) throw new Error('not installed')
    return { value: emptyRun }
  })
  let seen: readonly string[] = []
  on('prompt.submit', (_, e) => { seen = e.context ?? []; return { text: e.text, context: e.context } })
  await $.prompt.submit({ text: 'build it' } as any)
  expect(seen.join('\n')).toMatch(/Qwen \(local\): available .*64k context/)
})

test('mcp__hive__qwen write run unsets oauth token, escapes Next.js path, tracks only succeeded edits', async ($, on) => {
  mock.env(on, { HOME: '/home/x' })
  on('clock.sleep', () => new Promise(() => {}))
  on('fs.exists', () => ({ value: false }) as any)
  on('session.usage', () => ({ value: { startedAt: 0, context: {}, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] } }) as any)
  on('ui.open', () => ({ value: undefined }) as any)
  on('process.run', (_, e) => {
    if (e.argv[0] === 'curl') return { value: okModels }
    if (e.argv[0] === 'find') return { value: { ...emptyRun, stdout: '/proj/app/[id]/page.tsx\n/proj/stray.ts\n' } }
    return { value: emptyRun }
  })
  let spawnArgv: string[] = []
  on('process.spawn', async function* (_, e) {
    if (e.argv[0] === 'env') {
      spawnArgv = [...e.argv]
      yield { stream: 'stdout', text: '{"type":"system","subtype":"thinking_tokens"}\n' } as const
      yield { stream: 'stdout', text: JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/proj/app/[id]/page.tsx' } }, { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/proj/secret.ts' } }], usage: { input_tokens: 1000, cache_read_input_tokens: 500 } } }) + '\n' } as const
      yield { stream: 'stdout', text: JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false }, { type: 'tool_result', tool_use_id: 't2', is_error: true }] } }) + '\n' } as const
      yield { stream: 'stdout', text: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Updated page.tsx', usage: { input_tokens: 1000, cache_read_input_tokens: 500, output_tokens: 120 }, permission_denials: [] }) + '\n' } as const
    } else yield { stream: 'stdout', text: '\n' } as const
    return { value: { code: 0, signal: null } }
  } as any)
  const out = await $.tool.run({ tool: 'mcp__hive__qwen', task: 'fix page', cwd: '/proj', files: ['app/[id]/page.tsx'] } as any)
  expect(spawnArgv).toContain('-u')
  expect(spawnArgv).toContain('CLAUDE_CODE_OAUTH_TOKEN')
  const settings = JSON.parse(spawnArgv[spawnArgv.indexOf('--settings') + 1]!)
  expect(settings.permissions.allow).toContain('Edit(//proj/app/\\[id\\]/page.tsx)')
  expect(settings.sandbox.allowUnsandboxedCommands).toBe(false)
  expect(out.result).toContain('1000 in / 120 out')
  expect(out.result).toContain('/proj/app/[id]/page.tsx')
  expect(out.result).not.toContain('/proj/secret.ts')
  expect(out.result).toMatch(/Files changed: \/proj\/app\/\[id\]\/page\.tsx\n/)
  expect(out.result).toMatch(/NOT in the ticket.*\/proj\/stray\.ts/)
})

test('mcp__hive__qwen returns not running and never spawns when server is off', async ($, on) => {
  mock.env(on, { HOME: '/home/x' })
  on('clock.sleep', () => new Promise(() => {}))
  on('fs.exists', () => ({ value: false }) as any)
  on('session.usage', () => ({ value: { startedAt: 0, context: {}, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] } }) as any)
  on('process.run', (_, e) => {
    if (e.argv[0] === 'curl') throw new Error('connection refused')
    return { value: emptyRun }
  })
  let spawned = false
  on('process.spawn', async function* (_, e) {
    if (e.argv[0] === 'env') spawned = true
    yield { stream: 'stdout', text: '\n' } as const
    return { value: { code: 0, signal: null } }
  } as any)
  const out = await $.tool.run({ tool: 'mcp__hive__qwen', task: 'fix page', cwd: '/proj', files: ['a.ts'] } as any)
  expect(out.result).toContain('not running')
  expect(spawned).toBe(false)
})

test('Qwen is paused while Blender runs, and nothing starts', async ($, on) => {
  mock.env(on, { HOME: '/home/x' })
  on('clock.sleep', () => new Promise(() => {}))
  on('session.usage', () => ({ value: { startedAt: 0, context: {}, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] } }) as any)
  on('process.run', (_, e) => ({ value: e.argv[0] === 'curl' ? okModels : e.argv[0] === 'pgrep' ? { ...emptyRun, stdout: '4242\n' } : emptyRun }))
  let spawned = false
  on('process.spawn', async function* (_, e) {
    if (e.argv[0] === 'env') spawned = true
    yield { stream: 'stdout', text: '\n' } as const
    return { value: { code: 0, signal: null } }
  } as any)
  const out = await $.tool.run({ tool: 'mcp__hive__qwen', task: 'fix page', cwd: '/proj', files: ['a.ts'] } as any)
  expect(out.result).toContain('Qwen is paused')
  expect(out.result).toMatch(/Qwen \(local\): PAUSED.*server is still on/)
  expect(spawned).toBe(false)
})

test('a sleeping server is started by the first ticket', async ($, on) => {
  mock.env(on, { HOME: '/home/x' })
  on('clock.sleep', () => ({ value: undefined }) as any)
  on('session.usage', () => ({ value: { startedAt: 0, context: {}, rateLimits: [] } }) as any)
  on('ui.open', () => ({ value: undefined }) as any)
  on('fs.exists', () => ({ value: true }) as any)
  let up = false
  on('process.run', (_, e) => {
    if (e.argv[0] === 'curl') { if (!up) throw new Error('connection refused'); return { value: okModels } }
    if (e.argv.includes('/home/x/lamq/serve.sh')) up = true
    return { value: emptyRun }
  })
  on('process.spawn', async function* (_, e) {
    yield { stream: 'stdout', text: (e.argv[0] === 'env' ? JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: {} }) : '') + '\n' } as const
    return { value: { code: 0, signal: null } }
  } as any)
  const out = await $.tool.run({ tool: 'mcp__hive__qwen', task: 'fix page', cwd: '/proj', files: ['a.ts'] } as any)
  expect(up).toBe(true)
  expect(out.result).toContain('Qwen finished.')
})
