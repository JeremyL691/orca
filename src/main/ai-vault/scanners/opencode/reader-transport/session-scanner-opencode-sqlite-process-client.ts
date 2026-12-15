import { EventEmitter } from 'node:events'
import { spawnProcess } from '@orca/process-host'
import { waitForPromiseWithSignal } from '../../../../../shared/concurrency/abort-signal-reason'
import { unrefTimer } from '../../../../../shared/timers/unref-timer'
import type { WorkerRequestTransport } from '../../../../worker-threads/worker-thread-transport'
import { OpenCodeSqliteWorkerClient } from './session-scanner-opencode-sqlite-worker-client'
import {
  createOpenCodeSqliteLineDecoder,
  encodeOpenCodeSqliteFrame,
  OPENCODE_SQLITE_REQUEST_MAX_BYTES,
  OPENCODE_SQLITE_RESPONSE_MAX_BYTES
} from './session-scanner-opencode-sqlite-process-framing'

/** How long the reader process gets to exit on stdin EOF before being force-killed. */
export const OPENCODE_SQLITE_PROCESS_TERMINATE_GRACE_MS = 2_000

type ActiveTermination = {
  promise: Promise<number>
  ref: () => void
  unref: () => void
}

const activeTerminations = new Set<ActiveTermination>()
let terminationWaiters = 0

function refTimer(timer: ReturnType<typeof setTimeout>): void {
  const handle: unknown = timer
  if (
    typeof handle === 'object' &&
    handle !== null &&
    'ref' in handle &&
    typeof handle.ref === 'function'
  ) {
    handle.ref()
  }
}

/** Wait for retiring reader processes to finish their EOF exit or grace timeout. */
export async function waitForOpenCodeSqliteProcessTerminations(): Promise<void> {
  if (activeTerminations.size === 0) {
    return
  }
  terminationWaiters++
  try {
    while (activeTerminations.size > 0) {
      const batch = [...activeTerminations]
      for (const entry of batch) {
        entry.ref()
      }
      await Promise.allSettled(batch.map((entry) => entry.promise))
    }
  } finally {
    terminationWaiters--
    if (terminationWaiters === 0) {
      for (const entry of activeTerminations) {
        entry.unref()
      }
    }
  }
}

export type OpenCodeSqliteProcessOptions = {
  executable: string
  args: readonly string[]
  env?: NodeJS.ProcessEnv
  cwd?: string
  log?: (message: string) => void
  requestTimeoutMs?: number
  idleTeardownMs?: number
  terminateGraceMs?: number
  beforeSpawn?: (signal: AbortSignal) => Promise<void>
  /** The child exited without being retired, e.g. its WSL distro stopped under it. */
  onUnexpectedExit?: () => void
}

function createProcessTransport(options: OpenCodeSqliteProcessOptions): WorkerRequestTransport {
  const child = spawnProcess({
    program: options.executable,
    args: options.args,
    env: options.env,
    cwd: options.cwd
  })
  const events = new EventEmitter()
  let retired = false
  let endedCode: number | null = null
  let terminating: Promise<number> | null = null
  const fault = (error: Error): void => {
    if (!retired) {
      events.emit('error', error)
    }
  }
  const decode = createOpenCodeSqliteLineDecoder(OPENCODE_SQLITE_RESPONSE_MAX_BYTES, (line) => {
    const response: unknown = JSON.parse(line)
    if (
      typeof response !== 'object' ||
      response === null ||
      !('id' in response) ||
      !Number.isSafeInteger(response.id) ||
      !('ok' in response) ||
      typeof response.ok !== 'boolean' ||
      (!response.ok && (!('error' in response) || typeof response.error !== 'string'))
    ) {
      throw new Error('Invalid OpenCode SQLite process response.')
    }
    events.emit('message', response)
  })
  const onStdoutData = (chunk: Buffer): void => {
    if (retired) {
      return
    }
    try {
      decode(chunk)
    } catch (error) {
      fault(error instanceof Error ? error : new Error(String(error)))
    }
  }
  const onChildError = (error: Error): void => {
    if (endedCode === null && child.exitCode === null && child.signalCode === null) {
      endedCode = 1
    }
    fault(error)
  }
  const onChildExit = (code: number | null): void => {
    endedCode = code ?? 1
    if (!retired) {
      options.onUnexpectedExit?.()
      events.emit('exit', endedCode)
    }
  }
  child.stdout.on('data', onStdoutData)
  // Diagnostics never share the framed response channel or accumulate in memory.
  child.stderr.resume()
  child.on('error', onChildError)
  child.stdin.on('error', fault)
  child.stdout.on('error', fault)
  child.stderr.on('error', fault)
  child.on('exit', onChildExit)
  const destroyStreams = (): void => {
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
  }
  const settledExitCode = (): number | null =>
    child.exitCode ?? (child.signalCode !== null ? 1 : endedCode)
  return Object.assign(events, {
    postMessage(request: unknown): void {
      if (retired || child.stdin.destroyed) {
        throw new Error('OpenCode SQLite reader process is unavailable.')
      }
      child.stdin.write(encodeOpenCodeSqliteFrame(request, OPENCODE_SQLITE_REQUEST_MAX_BYTES))
    },
    unref(): void {
      child.unref()
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        if ('unref' in stream && typeof stream.unref === 'function') {
          stream.unref()
        }
      }
    },
    terminate(): Promise<number> {
      if (terminating) {
        return terminating
      }
      retired = true
      child.stdout.off('data', onStdoutData)
      // Keep stdout draining while waiting for EOF exit so trailing output cannot backpressure the child.
      child.stdout.resume()
      const alreadyEnded = settledExitCode()
      if (alreadyEnded !== null) {
        child.off('exit', onChildExit)
        destroyStreams()
        terminating = Promise.resolve(alreadyEnded)
        return terminating
      }
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const pending = new Promise<number>((resolve) => {
        const finish = (code: number): void => {
          if (settled) {
            return
          }
          settled = true
          clearTimeout(timer)
          child.off('exit', onTerminateExit)
          child.off('error', onTerminateError)
          child.off('exit', onChildExit)
          destroyStreams()
          resolve(code)
        }
        const onTerminateExit = (code: number | null): void => finish(code ?? 1)
        const onTerminateError = (): void => finish(1)
        child.once('exit', onTerminateExit)
        child.once('error', onTerminateError)
        // EOF lets a WSL/SSH guest exit cleanly so wsl.exe tears down its session instead of leaking wslhost.exe.
        try {
          if (!child.stdin.destroyed && !child.stdin.writableEnded) {
            child.stdin.end()
          }
        } catch {
          /* pipe already closed */
        }
        const endedAfterEof = settledExitCode()
        if (settled || endedAfterEof !== null) {
          finish(endedAfterEof ?? 1)
          return
        }
        timer = setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGKILL')
            }
          } catch {
            /* already gone */
          } finally {
            finish(child.exitCode ?? 1)
          }
        }, options.terminateGraceMs ?? OPENCODE_SQLITE_PROCESS_TERMINATE_GRACE_MS)
        if (terminationWaiters === 0) {
          unrefTimer(timer)
        }
      })
      if (!settled) {
        const graceTimer = timer
        const entry: ActiveTermination = {
          promise: pending,
          ref: () => {
            if (graceTimer) {
              refTimer(graceTimer)
            }
          },
          unref: () => {
            if (graceTimer) {
              unrefTimer(graceTimer)
            }
          }
        }
        activeTerminations.add(entry)
        void pending.finally(() => activeTerminations.delete(entry))
      }
      terminating = pending
      return pending
    }
  })
}

export function createOpenCodeSqliteProcessClient(
  options: OpenCodeSqliteProcessOptions
): OpenCodeSqliteWorkerClient {
  return new OpenCodeSqliteWorkerClient({
    workerFactory: () =>
      options.beforeSpawn
        ? createAdmittedProcessTransport(options, options.beforeSpawn)
        : createProcessTransport(options),
    log: options.log,
    requestTimeoutMs: options.requestTimeoutMs,
    idleTeardownMs: options.idleTeardownMs
  })
}

/** Admission belongs to each process birth, including respawns queued after a failure. */
function createAdmittedProcessTransport(
  options: OpenCodeSqliteProcessOptions,
  admit: (signal: AbortSignal) => Promise<void>
): WorkerRequestTransport {
  const events = new EventEmitter()
  const controller = new AbortController()
  let transport: WorkerRequestTransport | undefined
  const ready = Promise.resolve().then(async () => {
    controller.signal.throwIfAborted()
    await waitForPromiseWithSignal(admit(controller.signal), controller.signal)
    controller.signal.throwIfAborted()
    transport = createProcessTransport(options)
    transport.on('message', (message) => events.emit('message', message))
    transport.on('error', (error) => events.emit('error', error))
    transport.on('exit', (code) => events.emit('exit', code))
    transport.unref()
    return transport
  })
  return Object.assign(events, {
    postMessage(request: unknown): void {
      void ready
        .then((processTransport) => {
          controller.signal.throwIfAborted()
          processTransport.postMessage(request)
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted) {
            events.emit('error', error instanceof Error ? error : new Error(String(error)))
          }
        })
    },
    unref(): void {},
    async terminate(): Promise<number> {
      controller.abort()
      transport?.removeAllListeners()
      return transport ? transport.terminate() : 0
    }
  })
}
