import { describe, expect, it } from 'vitest'
import { classifyCommand, isReadonlyCommand, redactCommand } from '../src/command-policy.js'

describe('remote command read-only policy (TD-3)', () => {
  const readonly = [
    'pwd',
    'ls -la',
    'ls -la /tmp',
    'cat README.md',
    'head -n 20 app.log',
    'tail -f app.log',
    'df -h',
    'du -sh .',
    'ps aux',
    'git status',
    'git log --oneline -5',
    'git diff HEAD',
    'git branch -a',
    'git rev-parse HEAD',
    'git log --all --oneline',
    'git ls-files',
    'node -v',
    'python3 --version',
    'Get-ChildItem C:\\Users',
    'sw_vers',
    'ip addr',
    'ps aux | grep node',
  ]

  const mutating = [
    'rm -rf dist',
    'echo x > file.txt',
    'echo x >> file.txt',
    'cat a | tee b',
    'ls; rm x',
    'ls && rm x',
    'ls || rm x',
    'ls &',
    'ls\nrm x',
    'echo $(whoami)',
    'echo `whoami`',
    'env',
    'printenv',
    'set',
    'git branch -d old',
    'git commit -m x',
    'git push',
    'git reset --hard',
    'git checkout main',
    'zip -r dist.zip dist',
    'curl http://x',
    'kill 123',
    'chmod 777 x',
    'node script.js',
    'python -c "print(1)"',
    'ps aux | rm x',
    '',
    // P0-5: flags that write through a "read-only" subcommand.
    'git diff --output=/tmp/x HEAD',
    'git log --output=out.txt',
    'git -c core.pager=sh diff',
    'git log --ext-diff',
  ]

  it.each(readonly)('allows read-only command without approval: %s', command => {
    expect(classifyCommand(command).class).toBe('readonly')
    expect(isReadonlyCommand(command)).toBe(true)
  })

  it.each(mutating)('requires approval for: %s', command => {
    expect(classifyCommand(command).class).toBe('requires_approval')
    expect(isReadonlyCommand(command)).toBe(false)
    expect(classifyCommand(command).reason.length).toBeGreaterThan(0)
  })

  it('redacts credential-bearing fragments and truncates', () => {
    expect(redactCommand('curl --token=SECRET123 https://x')).toContain('--token=***')
    expect(redactCommand('curl -H "Authorization: Bearer abc" https://x')).toContain('Authorization: ***')
    expect(redactCommand(`echo ${'x'.repeat(300)}`)).toHaveLength(240)
  })
})
