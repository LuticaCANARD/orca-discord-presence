/**
 * Drives `main.mjs` through a fake `orca` host — the same shape the real worker
 * runtime builds in `plugin-host-runtime.ts`. Discord is not running here, so
 * these also cover the path that matters most in practice: the plugin must stay
 * quiet and alive when there is nothing to connect to.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import test from 'node:test'

import { createFrameDecoder, encodeFrame, OP } from '../dist/lib/discord-ipc.mjs'
import activate, { deactivate, DEFAULT_CLIENT_ID } from '../dist/main.mjs'

function createFakeOrca({
  settings = {},
  capabilities,
  workspace = {
    branch: 'feat/presence',
    displayName: 'orca-discord-presence',
    terminals: []
  }
} = {}) {
  const storage = new Map()
  const calls = []
  const commands = new Map()
  const events = new Map()
  const logs = []
  const stored = { ...settings }
  let focusedWorkspace = workspace
  let onSettingChanged

  const orca = {
    grantedCapabilities: capabilities ?? [
      'workspace:read',
      'agent:read',
      'storage:own',
      'settings:own',
      'notifications:show'
    ],
    commands: { register: (id, handler) => commands.set(id, handler) },
    events: {
      on: (name, handler) => {
        const list = events.get(name) ?? []
        list.push(handler)
        events.set(name, list)
      }
    },
    settings: {
      onDidChange(listener) {
        onSettingChanged = listener
        return { dispose: () => { onSettingChanged = undefined } }
      }
    },
    host: {
      async call(method, params) {
        calls.push({ method, params })
        switch (method) {
          case 'settings.get':
            return { settings: stored }
          case 'settings.set':
            stored[params.key] = params.value
            return { ok: true }
          case 'storage.get':
            return { value: storage.get(params.key) ?? null }
          case 'storage.set':
            storage.set(params.key, params.value)
            return { ok: true }
          case 'storage.delete':
            storage.delete(params.key)
            return { ok: true }
          case 'workspace.readContext':
            return focusedWorkspace
          case 'notifications.show':
            return { delivered: true }
          default:
            throw new Error(`unexpected host method: ${method}`)
        }
      }
    },
    log: (line) => logs.push(line)
  }

  return {
    orca,
    calls,
    logs,
    storage,
    stored,
    emit: async (name, payload) => {
      for (const handler of events.get(name) ?? []) {
        await handler(payload)
      }
    },
    invoke: (id, args) => commands.get(id)?.(args),
    commandIds: () => [...commands.keys()],
    changeSetting(key, value) {
      stored[key] = value
      onSettingChanged?.({ key })
    },
    setWorkspace: (next) => {
      focusedWorkspace = next
    }
  }
}

/** Lets the runtime's own awaited chain settle without leaning on timers. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

test('activate registers the manifest commands and event handlers', async () => {
  const fake = createFakeOrca()
  await activate(fake.orca)
  await settle()
  assert.deepEqual(fake.commandIds().sort(), [
    'presence.header',
    'presence.privacy',
    'presence.reconnect',
    'presence.status',
    'presence.toggle'
  ])
  await deactivate()
})

test('survives with Discord absent', async () => {
  const fake = createFakeOrca()
  await activate(fake.orca)
  await settle()
  await fake.emit('workspace.created', {
    workspaceId: 'w1',
    path: '/repos/app',
    branch: 'feat/presence'
  })
  await fake.emit('agent.status.changed', {
    worktreeId: 'w1',
    paneKey: 'p1',
    state: 'working',
    receivedAt: Date.now()
  })
  await settle()

  const status = await fake.invoke('presence.status')
  assert.equal(status.connected, false)
  assert.equal(status.summary.working, 1)
  await deactivate()
})

test('the shipped application id is a plausible Discord snowflake', () => {
  // 17-20 digits: Discord ids are 64-bit snowflakes rendered in decimal.
  assert.match(DEFAULT_CLIENT_ID, /^\d{17,20}$/)
})

test('the shipped application id is used when settings name none', async () => {
  const fake = createFakeOrca()
  await activate(fake.orca)
  await settle()
  const status = await fake.invoke('presence.status')
  assert.equal(status.usingDefaultApplication, true)
  await deactivate()
})

test('a configured client id overrides the shipped one', async () => {
  const fake = createFakeOrca({ settings: { clientId: '987654321098765432' } })
  await activate(fake.orca)
  await settle()
  const status = await fake.invoke('presence.status')
  assert.equal(status.usingDefaultApplication, false)
  await deactivate()
})

test('a blank client id falls back rather than disabling the plugin', async () => {
  const fake = createFakeOrca({ settings: { clientId: '   ' } })
  await activate(fake.orca)
  await settle()
  const status = await fake.invoke('presence.status')
  assert.equal(status.usingDefaultApplication, true)
  await deactivate()
})

test('the Orca logo and header need no configuration', async () => {
  const fake = createFakeOrca()
  await activate(fake.orca)
  await settle()
  const status = await fake.invoke('presence.status')
  assert.equal(status.header, 'Orca')
  assert.equal(status.largeImage, 'orca')
  await deactivate()
})

test('settings can rename the header and swap the artwork', async () => {
  const fake = createFakeOrca({ settings: { header: ' Fleet ', largeImage: 'my-art' } })
  await activate(fake.orca)
  await settle()
  const status = await fake.invoke('presence.status')
  assert.equal(status.header, 'Fleet')
  assert.equal(status.largeImage, 'my-art')
  await deactivate()
})

test('blank strings turn the header and the logo off', async () => {
  const fake = createFakeOrca({ settings: { header: '', largeImage: '' } })
  await activate(fake.orca)
  await settle()
  const status = await fake.invoke('presence.status')
  assert.equal(status.header, '')
  assert.equal(status.largeImage, '')
  await deactivate()
})

test('the header command takes a string argument and persists it', async () => {
  const fake = createFakeOrca()
  await activate(fake.orca)
  await settle()

  assert.deepEqual(await fake.invoke('presence.header', 'My Fleet'), {
    header: 'My Fleet',
    headerText: 'My Fleet'
  })
  assert.equal(fake.stored.header, 'My Fleet')

  // Object forms a host or keybinding might send.
  await fake.invoke('presence.header', { header: 'Squad' })
  assert.equal(fake.stored.header, 'Squad')
  await fake.invoke('presence.header', { value: 'Crew' })
  assert.equal(fake.stored.header, 'Crew')

  // An empty string is a value: it hides the header.
  const hidden = await fake.invoke('presence.header', '')
  assert.equal(hidden.header, '')
  assert.equal(fake.stored.header, '')
  await deactivate()
})

test('the header command cycles the presets when given no argument', async () => {
  const fake = createFakeOrca()
  await activate(fake.orca)
  await settle()

  assert.equal((await fake.invoke('presence.header')).header, '{workspace}')
  assert.equal((await fake.invoke('presence.header')).header, '{workspace} · {branch}')
  assert.equal((await fake.invoke('presence.header')).header, '')
  assert.equal((await fake.invoke('presence.header')).header, 'Orca')
  await deactivate()
})

test('a workspace header resolves at full privacy and masks at minimal', async () => {
  const fake = createFakeOrca({ settings: { privacy: 'full', header: '{workspace} · {branch}' } })
  await activate(fake.orca)
  await settle()

  const full = await fake.invoke('presence.status')
  assert.equal(full.header, '{workspace} · {branch}')
  assert.equal(full.headerText, 'orca-discord-presence · feat/presence')

  // full → minimal: the template stays, its resolved names do not.
  await fake.invoke('presence.privacy')
  const masked = await fake.invoke('presence.status')
  assert.equal(masked.privacy, 'minimal')
  assert.equal(masked.header, '{workspace} · {branch}')
  assert.equal(masked.headerText, 'Orca')
  await deactivate()
})

test('status refreshes a changed focused workspace immediately', async () => {
  const fake = createFakeOrca({
    settings: { privacy: 'full', header: '{workspace} · {branch}' },
    workspace: { displayName: 'api', branch: 'main', terminals: [] }
  })
  await activate(fake.orca)
  await settle()

  assert.equal((await fake.invoke('presence.status')).headerText, 'api · main')
  fake.setWorkspace({ displayName: 'web', branch: 'feat/navigation', terminals: [{ id: 't1' }] })
  assert.equal((await fake.invoke('presence.status')).headerText, 'web · feat/navigation')
  await deactivate()
})

test('agent state is persisted so a reaped worker can rehydrate', async () => {
  const first = createFakeOrca()
  await activate(first.orca)
  await settle()
  await first.emit('agent.status.changed', {
    worktreeId: 'w1',
    paneKey: 'p1',
    state: 'blocked',
    receivedAt: Date.now()
  })
  await settle()
  await deactivate()

  const persisted = first.storage.get('presence-state')
  assert.ok(persisted, 'expected state in storage')

  // Simulate the re-fork: a fresh host whose storage already holds the state.
  const second = createFakeOrca()
  second.storage.set('presence-state', persisted)
  await activate(second.orca)
  await settle()
  const status = await second.invoke('presence.status')
  assert.equal(status.summary.blocked, 1)
  await deactivate()
})

test('the event that re-forks the worker merges into the restored state', async () => {
  const fake = createFakeOrca()
  const now = Date.now()
  fake.storage.set('presence-state', {
    worktrees: {},
    panes: {
      p1: { worktreeId: 'w1', state: 'working', receivedAt: now },
      p2: { worktreeId: 'w2', state: 'blocked', receivedAt: now }
    }
  })
  // No settle between activate and the event: the host delivers the event that
  // caused the fork while the worker is still restoring.
  activate(fake.orca)
  await fake.emit('agent.status.changed', {
    worktreeId: 'w3',
    paneKey: 'p3',
    state: 'waiting',
    receivedAt: now
  })
  await settle()
  await settle()
  const status = await fake.invoke('presence.status')
  assert.equal(status.summary.panes, 3)
  assert.deepEqual(Object.keys(fake.storage.get('presence-state').panes).sort(), ['p1', 'p2', 'p3'])
  await deactivate()
})

test('a busy stamp whose panes went stale is dropped on restore', async () => {
  const fake = createFakeOrca()
  const yesterday = Date.now() - 24 * 60 * 60 * 1000
  fake.storage.set('presence-state', {
    worktrees: {},
    panes: { p1: { worktreeId: 'w1', state: 'working', receivedAt: yesterday } }
  })
  fake.storage.set('busy-since', yesterday)
  await activate(fake.orca)
  await settle()
  await settle()
  assert.equal((await fake.invoke('presence.status')).busySince, 0)
  assert.equal(fake.storage.has('busy-since'), false)

  const before = Date.now()
  await fake.emit('agent.status.changed', {
    worktreeId: 'w1',
    paneKey: 'p2',
    state: 'working',
    receivedAt: Date.now()
  })
  await settle()
  assert.ok((await fake.invoke('presence.status')).busySince >= before)
  await deactivate()
})

test('toggle and privacy commands persist their settings', async () => {
  const fake = createFakeOrca()
  await activate(fake.orca)
  await settle()

  assert.deepEqual(await fake.invoke('presence.toggle'), { enabled: false })
  assert.equal(fake.stored.enabled, false)

  assert.deepEqual(await fake.invoke('presence.privacy'), { privacy: 'off' })
  assert.equal(fake.stored.privacy, 'off')

  assert.deepEqual(await fake.invoke('presence.privacy'), { privacy: 'full' })
  await deactivate()
})

test('the privacy command takes a level argument and persists it', async () => {
  const fake = createFakeOrca()
  await activate(fake.orca)
  await settle()

  assert.deepEqual(await fake.invoke('presence.privacy', 'full'), { privacy: 'full' })
  assert.equal(fake.stored.privacy, 'full')

  // Object forms a host or automation might send.
  await fake.invoke('presence.privacy', { privacy: 'off' })
  assert.equal(fake.stored.privacy, 'off')
  await fake.invoke('presence.privacy', { level: 'minimal' })
  assert.equal(fake.stored.privacy, 'minimal')

  // Anything that is not a level means "no argument", which cycles.
  assert.deepEqual(await fake.invoke('presence.privacy', 'sometimes'), { privacy: 'off' })
  await deactivate()
})

test('reconnect reports the connection state instead of throwing', async () => {
  const fake = createFakeOrca()
  await activate(fake.orca)
  await settle()
  await fake.emit('agent.status.changed', {
    worktreeId: 'w1',
    paneKey: 'p1',
    state: 'working',
    receivedAt: Date.now()
  })
  await settle()

  // Discord is not running here, so the reconnect fails — the command still
  // has to come back with a report rather than reject.
  const status = await fake.invoke('presence.reconnect')
  assert.equal(status.connected, false)
  assert.equal(status.summary.working, 1)
  assert.ok(status.lastError, 'expected the failed connect to be reported')
  await deactivate()
})

test('the report carries the host-stamped start of the current work', async () => {
  const fake = createFakeOrca()
  await activate(fake.orca)
  await settle()

  const startedAt = Date.now() - 600_000
  await fake.emit('agent.status.changed', {
    worktreeId: 'w1',
    paneKey: 'p1',
    state: 'working',
    receivedAt: Date.now(),
    mainAgent: { state: 'working', stateStartedAt: startedAt }
  })
  await settle()

  const status = await fake.invoke('presence.status')
  assert.equal(status.busySince, startedAt, 'the ten-minute-old start wins over "just noticed"')
  assert.equal(status.busySinceFromHost, true)
  assert.equal(status.summary.wrappingUp, 0)
  await deactivate()
})

test('a host with no main-agent fact falls back to local observation', async () => {
  const fake = createFakeOrca()
  await activate(fake.orca)
  await settle()
  await fake.emit('agent.status.changed', {
    worktreeId: 'w1',
    paneKey: 'p1',
    state: 'working',
    receivedAt: Date.now()
  })
  await settle()

  const status = await fake.invoke('presence.status')
  assert.ok(status.busySince > 0, 'the fleet is busy, so the timer has a start')
  assert.equal(status.busySinceFromHost, false)
  await deactivate()
})

test('a configured badge shows up in the status report', async () => {
  const fake = createFakeOrca({ settings: { smallImage: 'busy', smallText: 'Fleet busy' } })
  await activate(fake.orca)
  await settle()
  const status = await fake.invoke('presence.status')
  assert.equal(status.smallImage, 'busy')
  await deactivate()
})

test('no badge is published unless one is configured', async () => {
  const fake = createFakeOrca()
  await activate(fake.orca)
  await settle()
  const status = await fake.invoke('presence.status')
  assert.equal(status.smallImage, '')
  await deactivate()
})

test('stored settings are honoured on activate', async () => {
  const fake = createFakeOrca({ settings: { privacy: 'full', enabled: false } })
  await activate(fake.orca)
  await settle()
  const status = await fake.invoke('presence.status')
  assert.equal(status.privacy, 'full')
  assert.equal(status.enabled, false)
  await deactivate()
})

test('a narrowed capability grant skips every host call it cannot make', async () => {
  const fake = createFakeOrca({ capabilities: ['agent:read'] })
  await activate(fake.orca)
  await settle()
  await fake.emit('agent.status.changed', {
    worktreeId: 'w1',
    paneKey: 'p1',
    state: 'working',
    receivedAt: Date.now()
  })
  await settle()

  const status = await fake.invoke('presence.status')
  assert.equal(status.summary.working, 1)
  assert.deepEqual(fake.calls, [])
  await deactivate()
})

test('an explicitly empty capability grant is not treated as full access', async () => {
  const fake = createFakeOrca({ capabilities: [] })
  await activate(fake.orca)
  await settle()
  await fake.invoke('presence.status')
  assert.deepEqual(fake.calls, [])
  await deactivate()
})

test('malformed events do not take the worker down', async () => {
  const fake = createFakeOrca()
  await activate(fake.orca)
  await settle()
  await fake.emit('agent.status.changed', null)
  await fake.emit('workspace.created', { worktreeId: '' })
  await fake.emit('worktree.removed', undefined)
  await settle()
  const status = await fake.invoke('presence.status')
  assert.equal(status.summary.panes, 0)
  await deactivate()
})

test('applies settings changed through Orca without reactivating the worker', async () => {
  const fake = createFakeOrca()
  activate(fake.orca)
  await settle()
  fake.changeSetting('privacy', 'full')
  fake.changeSetting('header', '{workspace}')
  await settle()
  const status = await fake.invoke('presence.status')
  assert.equal(status.privacy, 'full')
  assert.equal(status.headerText, 'orca-discord-presence')
  await deactivate()
})

test('accepts current workspace lifecycle payloads and removes their agents', async () => {
  const fake = createFakeOrca({ settings: { privacy: 'full' } })
  activate(fake.orca)
  await fake.emit('workspace.created', { workspaceId: 'w1', path: '/repos/app', branch: 'main' })
  await fake.emit('agent.status.changed', {
    workspaceId: 'w1', paneKey: 'p1', state: 'working', receivedAt: Date.now()
  })
  await settle()
  const before = await fake.invoke('presence.status')
  assert.equal(before.summary.activeWorktrees, 1)
  assert.equal(before.summary.worktrees, 1)
  await fake.emit('workspace.removed', { workspaceId: 'w1', path: '/repos/app' })
  await settle()
  const after = await fake.invoke('presence.status')
  assert.equal(after.summary.panes, 0)
  assert.equal(after.summary.worktrees, 0)
  await deactivate()
})

test('a focus event supersedes a workspace read already in flight', async () => {
  const fake = createFakeOrca({ settings: { privacy: 'full', header: '{workspace}' } })
  activate(fake.orca)
  await settle()

  const report = fake.invoke('presence.status')
  await Promise.resolve()
  const event = fake.emit('workspace.changed', {
    context: { branch: 'main', displayName: 'new-focus', terminals: [] }
  })
  await event
  assert.equal((await report).headerText, 'new-focus')
  await deactivate()
})

// Exercise the real IPC client and its pending requests without contacting local Discord.
function discordPeer(t, { acknowledgeClear }) {
  const previous = process.env.XDG_RUNTIME_DIR
  const dir = mkdtempSync(join(tmpdir(), 'presence-'))
  writeFileSync(join(dir, 'discord-ipc-0'), '')
  process.env.XDG_RUNTIME_DIR = dir
  const [client, server] = duplexPair()
  t.after(() => {
    client.destroy()
    server.destroy()
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR
    else process.env.XDG_RUNTIME_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })
  t.mock.method(net, 'createConnection', () => {
    process.nextTick(() => client.emit('connect'))
    return client
  })
  const sent = []
  const decode = createFrameDecoder()
  server.on('data', (chunk) => {
    for (const { op, data } of decode(chunk)) {
      if (op === OP.HANDSHAKE) {
        server.write(encodeFrame(OP.FRAME, { evt: 'READY' }))
      } else if (op === OP.FRAME) {
        assert.equal(data.cmd, 'SET_ACTIVITY')
        sent.push(data.args.activity)
        if (data.args.activity !== null || acknowledgeClear) {
          server.write(encodeFrame(OP.FRAME, { nonce: data.nonce, data: {} }))
        }
      }
    }
  })
  return { client, sent }
}

test('shutdown stops publishing and closes even if Discord never acknowledges the clear', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, sent } = discordPeer(t, { acknowledgeClear: false })
  const fake = createFakeOrca()
  activate(fake.orca)
  await fake.emit('agent.status.changed', {
    paneKey: 'tab:1', workspaceId: null, state: 'working', receivedAt: Date.now()
  })
  assert.equal((await fake.invoke('presence.reconnect')).connected, true)
  assert.ok(sent[0])
  const stopped = deactivate()
  await settle()
  assert.deepEqual(sent.slice(1), [null])
  assert.equal(client.destroyed, false, 'give Discord time to acknowledge the clear')
  await fake.emit('agent.status.changed', {
    paneKey: 'tab:2', workspaceId: null, state: 'waiting', receivedAt: Date.now()
  })
  t.mock.timers.tick(1999)
  await settle()
  assert.equal(client.destroyed, true, 'close before Orca ends the worker at 2 s')
  await stopped
  t.mock.timers.tick(60_000)
  await settle()
  assert.deepEqual(sent.slice(1), [null])
  assert.equal(fake.storage.get('presence-state').panes['tab:2'], undefined)
})

test('a suppressed notification leaves the command result intact and is never retried', async (t) => {
  const fake = createFakeOrca({ settings: { privacy: 'full', header: '{workspace}' } })
  const call = fake.orca.host.call
  const notify = t.mock.fn(async () => ({ delivered: false }))
  fake.orca.host.call = (method, params) =>
    method === 'notifications.show' ? notify(params) : call(method, params)
  activate(fake.orca)
  t.after(deactivate)
  const status = await fake.invoke('presence.status')
  assert.equal(status.headerText, 'orca-discord-presence')
  assert.equal(notify.mock.callCount(), 1)
  assert.deepEqual(fake.logs, [])
  notify.mock.mockImplementation(async () => { throw new Error('parent disconnected') })
  assert.equal((await fake.invoke('presence.status')).headerText, status.headerText)
  assert.equal(notify.mock.callCount(), 2)
  assert.equal(fake.logs.length, 1)
  assert.doesNotMatch(fake.logs[0], /orca-discord-presence/)
})

test('projected agent metadata stays private and a null workspace stays unassigned', async (t) => {
  const fake = createFakeOrca()
  activate(fake.orca)
  t.after(deactivate)
  const identity = { workspaceId: 'w1', workspaceListId: 'identity:private-id', kind: 'worktree' }
  await fake.emit('workspace.created', { ...identity, path: '/repos/app', branch: 'main' })
  const receivedAt = Date.now()
  await fake.emit('agent.status.changed', {
    workspaceId: identity.workspaceId, workspaceListId: identity.workspaceListId,
    paneKey: 'tab:1', state: 'working', receivedAt,
    title: 'private-title', terminalId: 'private-terminal', sessionId: 'private-session',
    mainAgent: { state: 'done', stateStartedAt: receivedAt, outcome: 'success' }
  })
  await fake.emit('agent.status.changed', {
    workspaceId: null, worktreeId: 'w1', paneKey: 'tab:2', state: 'waiting', receivedAt
  })
  const { summary } = await fake.invoke('presence.status')
  assert.deepEqual(summary.activeWorktreeIds, ['w1'])
  assert.equal(summary.wrappingUp, 1)
  assert.equal(summary.waiting, 1)
  assert.doesNotMatch(JSON.stringify([...fake.storage, fake.calls]), /private-/)
  await fake.emit('workspace.removed', { ...identity, path: '/repos/app' })
  const after = await fake.invoke('presence.status')
  assert.equal(after.summary.panes, 1)
  assert.equal(after.summary.waiting, 1)
})

test('shutdown closes immediately after Discord acknowledges the clear', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, sent } = discordPeer(t, { acknowledgeClear: true })
  const fake = createFakeOrca()
  activate(fake.orca)
  assert.equal((await fake.invoke('presence.reconnect')).connected, true)
  await deactivate()
  assert.equal(client.destroyed, true)
  assert.deepEqual(sent.slice(1), [null])
  t.mock.timers.tick(10_000)
  await settle()
  assert.deepEqual(sent.slice(1), [null])
})
