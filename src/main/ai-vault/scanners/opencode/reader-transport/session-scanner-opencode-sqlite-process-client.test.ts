import { fork, type ChildProcess } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type * as ProcessHost from '@orca/process-host'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createOpenCodeSqliteProcessClient,
  OPENCODE_SQLITE_PROCESS_TERMINATE_GRACE_MS,
  waitForOpenCodeSqliteProcessTerminations
} from './session-scanner-opencode-sqlite-process-client'

const { spawnProcessMock, setOnRealSpawn, notifyRealSpawn } = vi.hoisted(() => {
  let listener: ((child: ChildProcess) => void) | null = null
  return {
    spawnProcessMock: vi.fn(),
    setOnRealSpawn(next: ((child: ChildProcess) => void) | null): void {
      listener = next
    },
    notifyRealSpawn(child: ChildProcess): void {
      listener?.(child)
    }
  }
})

vi.mock('@orca/process-host', async (importOriginal) => {
  const actual = await importOriginal<typeof ProcessHost>()
  return {
    ...actual,
    spawnProcess: (...args: Parameters<typeof actual.spawnProcess>) => {
      if (spawnProcessMock.getMockImplementation()) {
        return spawnProcessMock(...args)
      }
      const child = actual.spawnProcess(...args)
      notifyRealSpawn(child)
      return child
    }
  }
})

type FakeChildProcess = EventEmitter & {
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  kill: ReturnType<typeof vi.fn>
  unref: ReturnType<typeof vi.fn>
  exit: (code: number | null, signal?: NodeJS.Signals | null) => void
}

const nullCode: number | null = null
const nullSignal: NodeJS.Signals | null = null

function createFakeChild(options?: { respondToRequests?: boolean }): FakeChildProcess {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child: FakeChildProcess = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    exitCode: nullCode,
    signalCode: nullSignal,
    kill: vi.fn(() => true),
    unref: vi.fn(),
    exit(code: number | null, signal: NodeJS.Signals | null = null) {
      child.exitCode = code
      child.signalCode = signal
      child.emit('exit', code, signal)
    }
  })
  if (options?.respondToRequests !== false) {
    let buffer = ''
    stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        const parsed: unknown = JSON.parse(line)
        if (typeof parsed === 'object' && parsed !== null && 'id' in parsed) {
          stdout.write(`${JSON.stringify({ id: parsed.id, ok: true, value: ['ses_1'] })}\n`)
        }
        newline = buffer.indexOf('\n')
      }
    })
  }
  return child
}

afterEach(async () => {
  spawnProcessMock.mockReset()
  setOnRealSpawn(null)
  vi.useRealTimers()
  await waitForOpenCodeSqliteProcessTerminations()
})

describe('createOpenCodeSqliteProcessClient graceful teardown', () => {
  it('lets a real reader process exit cleanly on stdin EOF instead of sending SIGKILL', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-opencode-eof-'))
    const markerPath = join(dir, 'exit-marker.txt')
    let spawned: ChildProcess | undefined
    setOnRealSpawn((child) => {
      spawned = child
    })
    const onUnexpectedExit = vi.fn()
    const script = [
      "const fs = require('node:fs');",
      "let buf = '';",
      "process.stdin.on('data', (c) => {",
      "  buf += c.toString('utf8');",
      "  let i = buf.indexOf('\\n');",
      '  while (i >= 0) {',
      '    const req = JSON.parse(buf.slice(0, i));',
      '    buf = buf.slice(i + 1);',
      "    process.stdout.write(JSON.stringify({ id: req.id, ok: true, value: ['ses_real'] }) + '\\n');",
      "    i = buf.indexOf('\\n');",
      '  }',
      '});',
      `process.stdin.on('end', () => { fs.writeFileSync(${JSON.stringify(markerPath)}, 'eof'); process.exit(0); });`
    ].join('\n')

    const client = createOpenCodeSqliteProcessClient({
      executable: process.env.ORCA_TEST_NODE_EXECUTABLE ?? process.execPath,
      args: ['-e', script],
      beforeSpawn: async () => {},
      onUnexpectedExit
    })
    try {
      const ids = await client.readStoredSessionIds({
        dbPath: '/tmp/opencode.db',
        sessionIds: ['ses_real']
      })
      expect(ids).toEqual(['ses_real'])
      if (!spawned) {
        throw new Error('Expected reader child process to spawn.')
      }
      const closed = once(spawned, 'close')
      client.dispose()
      await waitForOpenCodeSqliteProcessTerminations()
      expect(await closed).toEqual([0, null])
      expect(await readFile(markerPath, 'utf8')).toBe('eof')
      expect(onUnexpectedExit).not.toHaveBeenCalled()
    } finally {
      client.dispose()
      spawned?.kill('SIGKILL')
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('ends stdin first on idle teardown, drains trailing stdout, and skips SIGKILL on clean exit', async () => {
    vi.useFakeTimers()
    const fake = createFakeChild()
    spawnProcessMock.mockReturnValue(fake)
    const onUnexpectedExit = vi.fn()
    const client = createOpenCodeSqliteProcessClient({
      executable: 'wsl.exe',
      args: ['--exec', 'node', 'opencode-sqlite-reader.cjs'],
      idleTeardownMs: 1_000,
      onUnexpectedExit
    })

    const ids = await client.readStoredSessionIds({
      dbPath: '/tmp/opencode.db',
      sessionIds: ['ses_1']
    })
    expect(ids).toEqual(['ses_1'])

    vi.advanceTimersByTime(1_000)
    expect(fake.stdin.writableEnded).toBe(true)
    expect(fake.kill).not.toHaveBeenCalled()
    expect(fake.stdout.destroyed).toBe(false)

    // Trailing bytes written while the guest shuts down are drained rather than raising faults.
    fake.stdout.write('not-valid-json\n')
    let terminationsSettled = false
    const terminations = waitForOpenCodeSqliteProcessTerminations().then(() => {
      terminationsSettled = true
    })
    await Promise.resolve()
    expect(terminationsSettled).toBe(false)

    fake.exit(0)
    await terminations
    expect(terminationsSettled).toBe(true)
    expect(fake.stdout.destroyed).toBe(true)
    expect(fake.stderr.destroyed).toBe(true)
    expect(onUnexpectedExit).not.toHaveBeenCalled()

    vi.advanceTimersByTime(OPENCODE_SQLITE_PROCESS_TERMINATE_GRACE_MS)
    expect(fake.kill).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('falls back to SIGKILL and destroys streams after the grace timeout when the guest ignores EOF', async () => {
    vi.useFakeTimers()
    const fake = createFakeChild()
    spawnProcessMock.mockReturnValue(fake)
    const client = createOpenCodeSqliteProcessClient({
      executable: 'wsl.exe',
      args: ['--exec', 'node', 'opencode-sqlite-reader.cjs']
    })

    await client.readStoredSessionIds({ dbPath: '/tmp/opencode.db', sessionIds: ['ses_1'] })
    client.dispose()

    expect(fake.stdin.writableEnded).toBe(true)
    vi.advanceTimersByTime(OPENCODE_SQLITE_PROCESS_TERMINATE_GRACE_MS - 1)
    expect(fake.kill).not.toHaveBeenCalled()
    expect(fake.stdout.destroyed).toBe(false)

    vi.advanceTimersByTime(1)
    expect(fake.kill).toHaveBeenCalledOnce()
    expect(fake.kill).toHaveBeenCalledWith('SIGKILL')
    expect(fake.stdin.destroyed).toBe(true)
    expect(fake.stdout.destroyed).toBe(true)
    expect(fake.stderr.destroyed).toBe(true)
    await waitForOpenCodeSqliteProcessTerminations()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('skips grace timers and SIGKILL when the child already exited or failed to spawn', async () => {
    vi.useFakeTimers()

    const exitedChild = createFakeChild()
    spawnProcessMock.mockReturnValueOnce(exitedChild)
    const client1 = createOpenCodeSqliteProcessClient({
      executable: 'wsl.exe',
      args: ['--exec', 'node', 'opencode-sqlite-reader.cjs']
    })
    await client1.readStoredSessionIds({ dbPath: '/tmp/opencode.db', sessionIds: ['ses_1'] })
    exitedChild.exit(0)
    client1.dispose()
    await waitForOpenCodeSqliteProcessTerminations()
    expect(exitedChild.kill).not.toHaveBeenCalled()
    expect(exitedChild.stdout.destroyed).toBe(true)
    expect(exitedChild.stderr.destroyed).toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    const spawnErrorChild = createFakeChild({ respondToRequests: false })
    spawnProcessMock.mockReturnValueOnce(spawnErrorChild)
    const client2 = createOpenCodeSqliteProcessClient({
      executable: 'missing-wsl.exe',
      args: []
    })
    const pending = client2.readStoredSessionIds({
      dbPath: '/tmp/opencode.db',
      sessionIds: ['ses_1']
    })
    spawnErrorChild.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
    await expect(pending).rejects.toThrow('spawn ENOENT')
    await waitForOpenCodeSqliteProcessTerminations()
    vi.advanceTimersByTime(OPENCODE_SQLITE_PROCESS_TERMINATE_GRACE_MS)
    expect(spawnErrorChild.kill).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    const lateErrorChild = createFakeChild({ respondToRequests: false })
    spawnProcessMock.mockReturnValueOnce(lateErrorChild)
    const client3 = createOpenCodeSqliteProcessClient({
      executable: 'missing-wsl.exe',
      args: []
    })
    const pendingLate = client3.readStoredSessionIds({
      dbPath: '/tmp/opencode.db',
      sessionIds: ['ses_1']
    })
    client3.dispose()
    await expect(pendingLate).rejects.toThrow('Worker request queue disposed')
    lateErrorChild.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
    await waitForOpenCodeSqliteProcessTerminations()
    vi.advanceTimersByTime(OPENCODE_SQLITE_PROCESS_TERMINATE_GRACE_MS)
    expect(lateErrorChild.kill).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits out the EOF grace after a stdin EPIPE fault and allocates no timer on synchronous exit', async () => {
    vi.useFakeTimers()

    const epipeChild = createFakeChild({ respondToRequests: false })
    spawnProcessMock.mockReturnValueOnce(epipeChild)
    const client1 = createOpenCodeSqliteProcessClient({
      executable: 'wsl.exe',
      args: ['--exec', 'node', 'opencode-sqlite-reader.cjs']
    })
    const pending = client1.readStoredSessionIds({
      dbPath: '/tmp/opencode.db',
      sessionIds: ['ses_1']
    })
    epipeChild.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    await expect(pending).rejects.toThrow('write EPIPE')
    expect(epipeChild.kill).not.toHaveBeenCalled()
    epipeChild.exit(0)
    await waitForOpenCodeSqliteProcessTerminations()
    vi.advanceTimersByTime(OPENCODE_SQLITE_PROCESS_TERMINATE_GRACE_MS)
    expect(epipeChild.kill).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    const syncExitChild = createFakeChild()
    vi.spyOn(syncExitChild.stdin, 'end').mockImplementationOnce(() => {
      syncExitChild.exit(0)
      return syncExitChild.stdin
    })
    spawnProcessMock.mockReturnValueOnce(syncExitChild)
    const client2 = createOpenCodeSqliteProcessClient({
      executable: 'wsl.exe',
      args: ['--exec', 'node', 'opencode-sqlite-reader.cjs']
    })
    await client2.readStoredSessionIds({ dbPath: '/tmp/opencode.db', sessionIds: ['ses_1'] })
    client2.dispose()
    expect(syncExitChild.kill).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    await waitForOpenCodeSqliteProcessTerminations()
  })

  it('aborts pending admission cleanly without spawning when disposed early', async () => {
    let aborted = false
    const admissionStarted = Promise.withResolvers<void>()
    const client = createOpenCodeSqliteProcessClient({
      executable: 'wsl.exe',
      args: ['--exec', 'node', 'opencode-sqlite-reader.cjs'],
      beforeSpawn: (signal) =>
        new Promise<void>((_resolve, reject) => {
          admissionStarted.resolve()
          signal.addEventListener(
            'abort',
            () => {
              aborted = true
              reject(signal.reason ?? new Error('aborted'))
            },
            { once: true }
          )
        })
    })
    const pending = client.readStoredSessionIds({
      dbPath: '/tmp/opencode.db',
      sessionIds: ['ses_1']
    })
    await admissionStarted.promise
    client.dispose()
    await expect(pending).rejects.toThrow('Worker request queue disposed')
    await waitForOpenCodeSqliteProcessTerminations()
    expect(aborted).toBe(true)
    expect(spawnProcessMock).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'disposed after IPC disconnect', preRetire: false },
    { label: 'already in idle teardown before IPC disconnect', preRetire: true }
  ])(
    'keeps a disconnected child process alive until a hung reader hits SIGKILL fallback ($label)',
    async ({ preRetire }) => {
      const dir = await mkdtemp(join(tmpdir(), 'orca-opencode-disconnect-'))
      const markerPath = join(dir, 'drained.txt')
      const moduleUrl = new URL(
        './session-scanner-opencode-sqlite-process-client.ts',
        import.meta.url
      ).href
      const readerScript = [
        "let buf = '';",
        "process.stdin.on('data', (c) => {",
        "  buf += c.toString('utf8');",
        "  let i = buf.indexOf('\\n');",
        '  while (i >= 0) {',
        '    const req = JSON.parse(buf.slice(0, i));',
        '    buf = buf.slice(i + 1);',
        "    process.stdout.write(JSON.stringify({ id: req.id, ok: true, value: [String(process.pid)] }) + '\\n');",
        "    i = buf.indexOf('\\n');",
        '  }',
        '});',
        "process.stdin.on('end', () => {});",
        'setInterval(() => {}, 60_000);'
      ].join('\n')
      const harnessSource = `
import { writeFileSync } from 'node:fs'
import {
  createOpenCodeSqliteProcessClient,
  waitForOpenCodeSqliteProcessTerminations
} from ${JSON.stringify(moduleUrl)}

// Match session-scanner-service-entry.ts: IPC keeps the child alive only while connected.
process.on('message', () => {})

const client = createOpenCodeSqliteProcessClient({
  executable: process.env.ORCA_TEST_NODE_EXECUTABLE ?? process.execPath,
  args: ['-e', ${JSON.stringify(readerScript)}],
  ${preRetire ? 'idleTeardownMs: 10,' : ''}
  terminateGraceMs: 250
})

const [readerPidText] = await client.readStoredSessionIds({
  dbPath: '/tmp/opencode.db',
  sessionIds: ['s1']
})
const readerPid = Number(readerPidText)
${preRetire ? 'await new Promise((resolve) => setTimeout(resolve, 40))' : ''}

process.once('disconnect', () => {
  void (async () => {
    ${preRetire ? '' : 'client.dispose()'}
    await waitForOpenCodeSqliteProcessTerminations()
    writeFileSync(${JSON.stringify(markerPath)}, 'drained')
  })()
})
process.send?.({ type: 'ready', readerPid })
`
      const harnessPath = join(dir, 'harness.mjs')
      await writeFile(harnessPath, harnessSource)
      let readerPid: number | null = null
      let stderr = ''
      const child = fork(harnessPath, [], {
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc']
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      try {
        const readyMessage = await new Promise<unknown>((resolve, reject) => {
          child.once('message', resolve)
          child.once('exit', (code) =>
            reject(new Error(`Harness exited before ready with code ${String(code)}: ${stderr}`))
          )
        })
        if (
          typeof readyMessage !== 'object' ||
          readyMessage === null ||
          !('readerPid' in readyMessage) ||
          typeof readyMessage.readerPid !== 'number'
        ) {
          throw new Error('Expected readerPid from harness.')
        }
        const spawnedReaderPid = readyMessage.readerPid
        readerPid = spawnedReaderPid
        const exited = once(child, 'exit')
        child.disconnect()
        const [code, signal] = await exited
        expect([code, signal]).toEqual([0, null])
        expect(await readFile(markerPath, 'utf8')).toBe('drained')
        expect(() => process.kill(spawnedReaderPid, 0)).toThrow()
      } finally {
        child.kill('SIGKILL')
        if (readerPid !== null) {
          try {
            process.kill(readerPid, 'SIGKILL')
          } catch {
            /* already gone */
          }
        }
        await rm(dir, { recursive: true, force: true })
      }
    }
  )
})
