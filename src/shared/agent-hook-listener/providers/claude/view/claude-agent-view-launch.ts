import { findClaudeExecutableIndex } from '../../../../agent-launch/startup/agent-resume-launch-command'
import { parsePlainAgentCommand } from '../../../../agent-launch/startup/agent-executable-args'
import {
  quoteStartupArg,
  type AgentStartupShell
} from '../../../../agent-launch/startup/tui-agent-startup-shell'
import { agentRequiredValueOptions } from '../../../../agent-session/options/launch/agent-session-option-agent-args'
import {
  NON_SESSION_SUBCOMMANDS,
  ROOT_OPTIONS,
  SESSION_SUBCOMMANDS,
  type OptionSpec,
  type OptionTable
} from '../../../../agent-status/title/claude-cli-option-grammar'

type OptionArity = OptionSpec['arity']

const NON_SESSION_COMMANDS: ReadonlySet<string> = new Set([
  ...NON_SESSION_SUBCOMMANDS,
  'accept-program'
])
const REQUIRED_ROOT_OPTIONS: ReadonlySet<string> = new Set(agentRequiredValueOptions('claude'))

const looksLikeOption = (token: string): boolean => token.length > 1 && token.startsWith('-')

/**
 * Returns the index in `args` after which `--plugin-dir <root>` goes (`-1` = right after `claude`),
 * or `null` when injecting would break the command. Claude Code 2.1.347+ refuses terminal starts
 * when CLI flags follow a `--plugin-dir` path under `~/Library/Application Support/<app>/`, so
 * `--plugin-dir` must land after all other CLI options and before any `--` option terminator.
 */
function findClaudePluginDirInsertAfterIndex(
  args: readonly string[],
  start = 0,
  table: OptionTable = ROOT_OPTIONS,
  fallbackRequired: ReadonlySet<string> | undefined = REQUIRED_ROOT_OPTIONS,
  allowSubcommands = true
): number | null {
  let variadicOpen = false
  let seenOperand = false
  let index = start

  const arityOf = (name: string): OptionArity | null =>
    table.get(name)?.arity ?? (fallbackRequired?.has(name) ? 'required' : null)

  const consumeValue = (arity: OptionArity): boolean => {
    if (arity === 'flag') {
      return true
    }
    if (arity === 'optional') {
      if (index < args.length && !looksLikeOption(args[index])) {
        index += 1
      }
      return true
    }
    if (index >= args.length || (arity === 'variadic' && looksLikeOption(args[index]))) {
      return false
    }
    index += 1
    variadicOpen = arity === 'variadic'
    return true
  }

  while (index < args.length) {
    const arg = args[index]
    if (arg === '--') {
      return allowSubcommands &&
        !seenOperand &&
        index + 1 < args.length &&
        NON_SESSION_COMMANDS.has(args[index + 1])
        ? null
        : index - 1
    }
    if (variadicOpen && !looksLikeOption(arg)) {
      index += 1
      continue
    }
    variadicOpen = false
    if (!looksLikeOption(arg)) {
      if (allowSubcommands && !seenOperand) {
        if (arg === 'agents') {
          const agentsOptions = SESSION_SUBCOMMANDS.get('agents')?.options
          return agentsOptions
            ? findClaudePluginDirInsertAfterIndex(args, index + 1, agentsOptions, undefined, false)
            : null
        }
        if (NON_SESSION_COMMANDS.has(arg)) {
          return null
        }
        if (SESSION_SUBCOMMANDS.has(arg)) {
          return args.slice(index + 1).some(looksLikeOption) ? null : index - 1
        }
      }
      seenOperand = true
      index += 1
      continue
    }

    const arity = arityOf(arg)
    index += 1
    if (arity !== null) {
      if (!consumeValue(arity)) {
        return null
      }
      continue
    }
    if (arg.startsWith('--')) {
      continue
    }
    for (let offset = 1; offset < arg.length; offset += 1) {
      const shortArity = arityOf(`-${arg[offset]}`)
      if (!shortArity || shortArity === 'flag') {
        continue
      }
      if (offset + 1 < arg.length) {
        break
      }
      if (!consumeValue(shortArity)) {
        return null
      }
      break
    }
  }
  return args.length - 1
}

export function withClaudeAgentViewPlugin(
  command: string,
  root: string,
  shell: AgentStartupShell
): string {
  const plain = parsePlainAgentCommand(command, shell, findClaudeExecutableIndex)
  if (!plain) {
    return command
  }
  // Bare PowerShell `--%` passes subsequent single quotes verbatim instead of unquoting them.
  if (
    shell === 'powershell' &&
    plain.spans.some((span) => plain.inner.slice(span.start, span.end) === '--%')
  ) {
    return command
  }
  const args = plain.tokens.slice(plain.executableIndex + 1)
  const insertAfter = findClaudePluginDirInsertAfterIndex(args)
  if (insertAfter === null) {
    return command
  }
  const spliceAt = plain.start + plain.spans[plain.executableIndex + 1 + insertAfter].end
  return `${command.slice(0, spliceAt)} --plugin-dir ${quoteStartupArg(root, shell)}${command.slice(spliceAt)}`
}
