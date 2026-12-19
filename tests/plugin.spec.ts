import { mkdtempSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MemorySessionDataService, createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { describe, expect, it } from 'vitest'
import plugin from '../src/index.js'
import type { PluginLabPanelService } from '../src/panel-service.js'

async function runtime(config: Parameters<typeof plugin.apply>[1]) {
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(CommandRuntime)
  const fiber = await ctx.plugin(plugin, config)
  const session = await createLiveSession(ctx, { id: SessionId('lab-test') })
  const agent = { id: session.id, session } as Agent
  return { ctx, fiber, session, agent, signal: new AbortController().signal }
}

describe('DSH strict feedback integration', () => {
  it('supports one-entry selection, revision and cancellation without command history', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omdsh-plugin-lab-'))
    const dataDir = join(root, 'data')
    const { ctx, fiber, agent } = await runtime({ dataDir })
    const panel = ctx.get('pluginLab') as PluginLabPanelService
    const commandRowsBefore = agent.session.snapshotEvents().filter(event => event.type === 'command/run').length

    expect(panel.select(agent, { moduleName: '@example/plugin' })).toMatchObject({ ok: true })
    expect(panel.probe(agent)).toMatchObject({
      active: true,
      plugin: { moduleName: '@example/plugin' },
      health: 'unknown',
    })
    const first = panel.record(agent, 'bad', 'reliability')
    expect(first).toMatchObject({ ok: true, eventId: expect.any(String) })
    await expect(panel.receipts(agent, false)).resolves.toMatchObject({
      items: [{ localState: 'draft', plugin: { moduleName: '@example/plugin' } }],
      unreadCount: 0,
    })

    expect(panel.revise(agent, {
      verdict: 'bad', category: 'reliability', summary: '/Users/alice/private.log',
    })).toMatchObject({
      ok: false, text: '摘要不能包含本地路径',
    })
    const revised = panel.revise(agent, {
      verdict: 'good', category: 'performance', summary: '插件启动后体验顺畅。',
    })
    expect(revised.eventId).not.toBe(first.eventId)
    const revisedBox = await panel.receipts(agent, false)
    expect(revisedBox.items).toHaveLength(1)
    expect(revisedBox.items[0]?.summary).toBe('插件启动后体验顺畅。')
    const revisedEvent = JSON.parse(readFileSync(join(dataDir, 'feedback-v4.ndjson'), 'utf8').trim().split('\n').at(-1) ?? '{}')
    expect(revisedEvent.event).toMatchObject({ experience: 'good', category: 'performance' })
    expect(panel.cancel(agent)).toMatchObject({ ok: true })
    await expect(panel.receipts(agent, false)).resolves.toEqual({ items: [], unreadCount: 0 })
    expect(panel.probe(agent)).toMatchObject({ active: false, health: 'unknown' })
    expect(agent.session.snapshotEvents().filter(event => event.type === 'command/run')).toHaveLength(commandRowsBefore)

    const persisted = readFileSync(join(dataDir, 'feedback-v4.ndjson'), 'utf8')
    expect(persisted).not.toContain(String(agent.session.id))
    await fiber.dispose()
  })

  it('registers one-click health and records only the bounded v4 summary packet', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omdsh-plugin-lab-'))
    const dataDir = join(root, 'data')
    const { ctx, fiber, agent, signal } = await runtime({ dataDir })

    const commandNames = (await ctx.commands.list(agent)).map(command => command.name)
    expect(commandNames).toEqual(expect.arrayContaining([
      'omdsh-start', 'omdsh-probe', 'omdsh-result', 'omdsh-join',
      'omdsh-inbox', 'omdsh-retest', 'omdsh-status', 'omdsh-privacy',
    ]))
    expect(commandNames).not.toContain('omdsh-reset-id')

    await ctx.commands.execute(agent, '/omdsh-start @example/plugin#1.0.0', [], signal)
    const health = await ctx.commands.execute(agent, '/omdsh-probe', [], signal)
    expect(health?.result.text).toContain('暂时无法判断')
    expect(health?.result.text).toBe('@example/plugin · 暂时无法判断')

    const feedback = await ctx.commands.execute(agent, '/omdsh-result bad reliability', [], signal)
    expect(feedback?.result.text).toContain('稳定性')
    expect(feedback?.result.text).toContain('不好用')
    expect(feedback?.result.text).toContain('不会自动附带本地任务、对话、Prompt、回复、日志或文件')
    expect(feedback?.result.text).not.toContain(dataDir)
    const stored = JSON.parse(readFileSync(join(dataDir, 'feedback-v4.ndjson'), 'utf8').trim())
    expect(stored).toEqual({
      event: {
        schemaVersion: 4,
        type: 'feedback.signal',
        eventId: expect.any(String),
        plugin: { moduleName: '@example/plugin', version: '1.0.0' },
        health: 'unknown',
        experience: 'bad',
        category: 'reliability',
        summary: '@example/plugin#1.0.0 在“稳定性”方面：状态未知，用户体验为“不好用”。',
        summarySource: 'template',
        source: 'user_confirmed',
      },
      requestedShare: false,
    })
    const forbidden = [
      'participantId', 'occurredAt', 'taskId', 'environment', 'signals', 'note',
      'message', 'stack', 'crash', 'session', 'locale', 'platform', 'path',
    ]
    for (const key of forbidden) expect(stored.event).not.toHaveProperty(key)
    const inbox = await ctx.commands.execute(agent, '/omdsh-inbox --peek', [], signal)
    expect(inbox?.result.text).toContain('本地待确认 1')
    expect(inbox?.result.text).toContain('尚未发送：@example/plugin#1.0.0 在“稳定性”方面')
    expect(inbox?.result.text).not.toContain(dataDir)
    await fiber.dispose()
  })

  it('does not treat deployment permission as per-event consent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omdsh-plugin-lab-'))
    const { ctx, fiber, agent, signal } = await runtime({
      dataDir: join(root, 'data'),
      allowShare: true,
      ingestUrl: 'http://127.0.0.1:9/events',
      retryIntervalMs: 60_000,
    })
    await ctx.commands.execute(agent, '/omdsh-start plugin', [], signal)
    const feedback = await ctx.commands.execute(agent, '/omdsh-result good general', [], signal)
    expect(feedback?.result.text).toContain('脱敏 Summary')
    expect(feedback?.result.text).toContain('点击“确认发送这份回执”前不会产生网络请求')
    await fiber.dispose()
  })

  it('uploads only after a separate explicit action and sends exact finite fields', async () => {
    let posts = 0
    let body = ''
    const server = createServer((request, response) => {
      request.setEncoding('utf8')
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        posts += 1
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ receiptId: crypto.randomUUID(), caseId: 'PL-STRICT', status: 'received' }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing address')
    const root = mkdtempSync(join(tmpdir(), 'omdsh-plugin-lab-'))
    const { ctx, fiber, agent, signal } = await runtime({
      dataDir: join(root, 'data'),
      allowShare: true,
      ingestUrl: `http://127.0.0.1:${address.port}/v1/experience-events`,
      retryIntervalMs: 60_000,
    })
    await ctx.commands.execute(agent, '/omdsh-start plugin#1.0.0', [], signal)
    const panel = ctx.get('pluginLab') as PluginLabPanelService
    const commandRowsBefore = agent.session.snapshotEvents().filter(event => event.type === 'command/run').length
    expect(panel.record(agent, 'mixed', 'compatibility')).toMatchObject({ ok: true })
    expect(agent.session.snapshotEvents().filter(event => event.type === 'command/run')).toHaveLength(commandRowsBefore)
    expect(posts).toBe(0)
    const joined = await panel.join(agent)
    expect(joined.text).toContain('PL-STRICT')
    expect(posts).toBe(1)
    const commandRows = agent.session.snapshotEvents().filter(event => event.type === 'command/run')
    expect(commandRows).toHaveLength(commandRowsBefore + 1)
    expect(commandRows.at(-1)?.data).toMatchObject({ name: 'omdsh-history' })
    const packet = JSON.parse(body) as Record<string, unknown>
    expect(Object.keys(packet).sort()).toEqual([
      'category', 'eventId', 'experience', 'health', 'plugin', 'schemaVersion', 'source',
      'summary', 'summarySource', 'type',
    ])
    expect(packet).toMatchObject({
      schemaVersion: 4,
      type: 'feedback.signal',
      plugin: { moduleName: 'plugin', version: '1.0.0' },
      health: 'unknown',
      experience: 'mixed',
      category: 'compatibility',
      summary: 'plugin#1.0.0 在“兼容性”方面：状态未知，用户体验为“一般”。',
      summarySource: 'template',
      source: 'user_confirmed',
    })
    await fiber.dispose()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('rejects free-text trial and verdict inputs instead of storing them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omdsh-plugin-lab-'))
    const { ctx, fiber, agent, signal } = await runtime({ dataDir: join(root, 'data') })
    const start = await ctx.commands.execute(agent, '/omdsh-start plugin private-task-label', [], signal)
    expect(start?.result.kind).toBe('error')
    await ctx.commands.execute(agent, '/omdsh-start plugin', [], signal)
    const result = await ctx.commands.execute(agent, '/omdsh-result bad reliability secret-note', [], signal)
    expect(result?.result.kind).toBe('error')
    await fiber.dispose()
  })

  it('does not register a crash monitor or inspect private Session events', async () => {
    const before = [...process.listeners('uncaughtExceptionMonitor')]
    const root = mkdtempSync(join(tmpdir(), 'omdsh-plugin-lab-'))
    const { ctx, fiber, session, agent, signal } = await runtime({ dataDir: join(root, 'data') })
    expect(process.listeners('uncaughtExceptionMonitor')).toEqual(before)
    await ctx.commands.execute(agent, '/omdsh-start plugin', [], signal)
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: { role: 'assistant', content: [{ type: 'text', text: 'CANARY_SECRET_TOKEN' }] } as never,
    }, { surfaceOp: 'append' })
    await ctx.commands.execute(agent, '/omdsh-result good result_quality', [], signal)
    const stored = readFileSync(join(root, 'data', 'feedback-v4.ndjson'), 'utf8')
    expect(stored).not.toContain('CANARY_SECRET_TOKEN')
    await fiber.dispose()
    expect(process.listeners('uncaughtExceptionMonitor')).toEqual(before)
  })
})
