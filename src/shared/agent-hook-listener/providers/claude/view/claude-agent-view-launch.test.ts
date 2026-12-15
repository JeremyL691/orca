import { describe, expect, it } from 'vitest'
import { clearEnvCommand } from '../../../../agent-launch/startup/tui-agent-startup-shell'
import { withClaudeAgentViewPlugin } from './claude-agent-view-launch'

const MAC_PLUGIN_DIR =
  '/Users/dev/Library/Application Support/orca/claude-agent-view/843c8369f39e6a9d4c63/orca-agent-view'

describe('withClaudeAgentViewPlugin', () => {
  it('places --plugin-dir after all permission, resume, fork, and MCP flags', () => {
    expect(
      withClaudeAgentViewPlugin(
        "claude '--dangerously-skip-permissions' '--resume' 'sess-1' '--fork-session'",
        MAC_PLUGIN_DIR,
        'posix'
      )
    ).toBe(
      `claude '--dangerously-skip-permissions' '--resume' 'sess-1' '--fork-session' --plugin-dir '${MAC_PLUGIN_DIR}'`
    )

    expect(
      withClaudeAgentViewPlugin(
        "claude '--mcp-config=/tmp/mcp.json' --permission-mode auto --resume sess-1",
        MAC_PLUGIN_DIR,
        'posix'
      )
    ).toBe(
      `claude '--mcp-config=/tmp/mcp.json' --permission-mode auto --resume sess-1 --plugin-dir '${MAC_PLUGIN_DIR}'`
    )

    expect(
      withClaudeAgentViewPlugin(
        'claude --allow-dangerously-skip-permissions --model opus',
        MAC_PLUGIN_DIR,
        'posix'
      )
    ).toBe(
      `claude --allow-dangerously-skip-permissions --model opus --plugin-dir '${MAC_PLUGIN_DIR}'`
    )
  })

  it('handles bare claude, optional-value flags, variadic flags, short clusters, and unknown flags', () => {
    expect(withClaudeAgentViewPlugin('claude', '/tmp/p', 'posix')).toBe(
      "claude --plugin-dir '/tmp/p'"
    )
    expect(withClaudeAgentViewPlugin('claude --resume', '/tmp/p', 'posix')).toBe(
      "claude --resume --plugin-dir '/tmp/p'"
    )
    expect(withClaudeAgentViewPlugin('claude --resume --fork-session', '/tmp/p', 'posix')).toBe(
      "claude --resume --fork-session --plugin-dir '/tmp/p'"
    )
    expect(withClaudeAgentViewPlugin('claude --add-dir /a /b', '/tmp/p', 'posix')).toBe(
      "claude --add-dir /a /b --plugin-dir '/tmp/p'"
    )
    expect(withClaudeAgentViewPlugin('claude -cr sess-1 -nwork', '/tmp/p', 'posix')).toBe(
      "claude -cr sess-1 -nwork --plugin-dir '/tmp/p'"
    )
    expect(
      withClaudeAgentViewPlugin(
        'claude --future-flag --dangerously-skip-permissions',
        '/tmp/p',
        'posix'
      )
    ).toBe("claude --future-flag --dangerously-skip-permissions --plugin-dir '/tmp/p'")
  })

  it('places --plugin-dir before -- while respecting option values that literally equal --', () => {
    expect(
      withClaudeAgentViewPlugin(
        "claude --dangerously-skip-permissions --resume sess-1 -- '--not-a-flag'",
        MAC_PLUGIN_DIR,
        'posix'
      )
    ).toBe(
      `claude --dangerously-skip-permissions --resume sess-1 --plugin-dir '${MAC_PLUGIN_DIR}' -- '--not-a-flag'`
    )

    expect(withClaudeAgentViewPlugin("claude -- 'prompt'", '/tmp/p', 'posix')).toBe(
      "claude --plugin-dir '/tmp/p' -- 'prompt'"
    )

    expect(
      withClaudeAgentViewPlugin(
        "claude --append-system-prompt -- --dangerously-skip-permissions -- 'prompt'",
        '/tmp/p',
        'posix'
      )
    ).toBe(
      "claude --append-system-prompt -- --dangerously-skip-permissions --plugin-dir '/tmp/p' -- 'prompt'"
    )

    expect(withClaudeAgentViewPlugin("claude --add-dir /a /b -- 'prompt'", '/tmp/p', 'posix')).toBe(
      "claude --add-dir /a /b --plugin-dir '/tmp/p' -- 'prompt'"
    )
  })

  it('places --plugin-dir after positional prompts and interspersed options', () => {
    expect(
      withClaudeAgentViewPlugin(
        "claude --dangerously-skip-permissions --model opus 'fix --dangerously-skip-permissions'",
        MAC_PLUGIN_DIR,
        'posix'
      )
    ).toBe(
      `claude --dangerously-skip-permissions --model opus 'fix --dangerously-skip-permissions' --plugin-dir '${MAC_PLUGIN_DIR}'`
    )

    expect(
      withClaudeAgentViewPlugin(
        "claude 'fix bug' --dangerously-skip-permissions",
        MAC_PLUGIN_DIR,
        'posix'
      )
    ).toBe(`claude 'fix bug' --dangerously-skip-permissions --plugin-dir '${MAC_PLUGIN_DIR}'`)
  })

  it('handles subcommands safely without injecting unsupported options', () => {
    expect(
      withClaudeAgentViewPlugin(
        'claude agents --dangerously-skip-permissions',
        MAC_PLUGIN_DIR,
        'posix'
      )
    ).toBe(`claude agents --dangerously-skip-permissions --plugin-dir '${MAC_PLUGIN_DIR}'`)

    expect(withClaudeAgentViewPlugin('claude attach 1234', '/tmp/p', 'posix')).toBe(
      "claude --plugin-dir '/tmp/p' attach 1234"
    )

    expect(withClaudeAgentViewPlugin('claude attach --help', '/tmp/p', 'posix')).toBe(
      'claude attach --help'
    )
    expect(withClaudeAgentViewPlugin('claude mcp list', '/tmp/p', 'posix')).toBe('claude mcp list')
    expect(withClaudeAgentViewPlugin('claude doctor', '/tmp/p', 'posix')).toBe('claude doctor')
    expect(withClaudeAgentViewPlugin('claude accept-program /usr/bin/git', '/tmp/p', 'posix')).toBe(
      'claude accept-program /usr/bin/git'
    )
    expect(withClaudeAgentViewPlugin('claude -- mcp list', '/tmp/p', 'posix')).toBe(
      'claude -- mcp list'
    )
  })

  it('preserves setup prefixes, draft cleanup suffixes, and cross-platform quoting', () => {
    const posixDraft = `cd '/repo/sub && dir' && CLAUDE_CONFIG_DIR='/alt' claude --permission-mode auto --resume sess-1; ${clearEnvCommand('ORCA_DRAFT', 'posix')}`
    expect(withClaudeAgentViewPlugin(posixDraft, "/tmp/bob's plugin", 'posix')).toBe(
      `cd '/repo/sub && dir' && CLAUDE_CONFIG_DIR='/alt' claude --permission-mode auto --resume sess-1 --plugin-dir '/tmp/bob'"'"'s plugin'; ${clearEnvCommand('ORCA_DRAFT', 'posix')}`
    )

    expect(
      withClaudeAgentViewPlugin(
        "Set-Location -LiteralPath 'C:\\repo\\sub; 1'; & 'claude.exe' --dangerously-skip-permissions --resume sess-1",
        "C:\\Users\\dev\\bob's plugin",
        'powershell'
      )
    ).toBe(
      "Set-Location -LiteralPath 'C:\\repo\\sub; 1'; & 'claude.exe' --dangerously-skip-permissions --resume sess-1 --plugin-dir 'C:\\Users\\dev\\bob''s plugin'"
    )

    expect(
      withClaudeAgentViewPlugin(
        'cd /d "C:\\Program Files\\repo" && claude.exe --permission-mode auto --resume sess-1',
        'C:\\Users\\dev\\AppData\\Roaming\\orca\\orca-agent-view',
        'cmd'
      )
    ).toBe(
      'cd /d "C:\\Program Files\\repo" && claude.exe --permission-mode auto --resume sess-1 --plugin-dir "C:\\Users\\dev\\AppData\\Roaming\\orca\\orca-agent-view"'
    )
  })

  it('leaves malformed, dangling, compound, and PowerShell --% commands unchanged', () => {
    expect(withClaudeAgentViewPlugin('claude --model', '/tmp/p', 'posix')).toBe('claude --model')
    expect(withClaudeAgentViewPlugin('claude --add-dir', '/tmp/p', 'posix')).toBe(
      'claude --add-dir'
    )
    expect(withClaudeAgentViewPlugin('claude -cn', '/tmp/p', 'posix')).toBe('claude -cn')
    expect(
      withClaudeAgentViewPlugin('claude --resume sess-1 && echo done', '/tmp/p', 'posix')
    ).toBe('claude --resume sess-1 && echo done')
    expect(
      withClaudeAgentViewPlugin(
        'claude --% --dangerously-skip-permissions',
        'C:\\plugin',
        'powershell'
      )
    ).toBe('claude --% --dangerously-skip-permissions')
    expect(
      withClaudeAgentViewPlugin(
        "claude '--%' --dangerously-skip-permissions",
        'C:\\plugin',
        'powershell'
      )
    ).toBe("claude '--%' --dangerously-skip-permissions --plugin-dir 'C:\\plugin'")
  })
})
