import assert from 'node:assert/strict'
import test from 'node:test'
import {
  OPS_TOOL_NAMES,
  classifyShellCommand,
  decideShellPolicy,
  decideWritePolicy,
  isServerOpsActive,
  normalizeTimeoutSeconds,
  redactSecrets
} from '../utils/ops/opsPolicy.js'

test('常量契约：五个内部工具名', () => {
  assert.deepEqual(OPS_TOOL_NAMES, ['ops_shell', 'ops_read_file', 'ops_write_file', 'ops_web_search', 'ops_web_fetch'])
  assert.equal(new Set(OPS_TOOL_NAMES).size, 5)
})

test('isServerOpsActive：四个前置条件缺一不可', () => {
  const config = { enableServerOps: true, smartMode: true, serverOpsAllowGroup: false }
  const master = { isMaster: true, isGroup: false }
  assert.equal(isServerOpsActive(config, master), true)
  assert.equal(isServerOpsActive({ ...config, enableServerOps: false }, master), false)
  assert.equal(isServerOpsActive({ ...config, smartMode: false }, master), false)
  assert.equal(isServerOpsActive(config, { isMaster: false, isGroup: false }), false)
  assert.equal(isServerOpsActive(config, undefined), false)
  assert.equal(isServerOpsActive(config, { isMaster: true, isGroup: true }), false, '群聊默认不放行')
  assert.equal(isServerOpsActive({ ...config, serverOpsAllowGroup: true }, { isMaster: true, isGroup: true }), true)
  assert.equal(isServerOpsActive(null, master), false)
})

test('classifyShellCommand：只读白名单命令', () => {
  const readonly = [
    'ls -la /var/log',
    'cat /etc/os-release',
    'tail -n 100 /var/log/syslog',
    'grep -r error /var/log',
    'find /var/log -name "*.log"',
    'df -h',
    'du -sh /var/log',
    'ps aux | grep node',
    'ss -tlnp',
    'ip addr show',
    'ip route',
    'free -m',
    'uptime',
    'date +%F',
    'hostname -I',
    'systemctl status nginx',
    'systemctl list-units --type=service',
    'journalctl -u nginx -n 100',
    'docker ps -a',
    'docker logs --tail 50 web',
    'docker compose ps',
    'docker volume ls',
    'kubectl get pods',
    'kubectl logs pod/x',
    'redis-cli get foo',
    'redis-cli -h 127.0.0.1 -p 6379 info',
    'git status',
    'git -C /repo log --oneline -5',
    'git branch -a',
    'git config --get user.email',
    'curl -s https://example.com',
    'curl -I https://example.com',
    'ls /etc && df -h | sort -k5 -r',
    'echo hello'
  ]
  for (const command of readonly) {
    const result = classifyShellCommand(command)
    assert.equal(result.level, 'readonly', `期望只读：${command} → ${JSON.stringify(result)}`)
  }
})

test('classifyShellCommand：变更类命令', () => {
  const mutating = [
    'systemctl restart nginx',
    'systemctl daemon-reload',
    'rm /tmp/a.txt',
    'rm -rf /tmp/junk',
    'echo hi > /tmp/a.txt',
    'echo hi >> /tmp/a.txt',
    'ls $(pwd)',
    'cat `hostname`',
    'sleep 1 &',
    'echo ok &',
    'docker compose up -d',
    'docker run --rm alpine echo hi',
    'docker rm -f web',
    'kubectl delete pod x',
    'git push',
    'git commit -m x',
    'git branch new-branch',
    'git config user.email a@b.c',
    'curl -X POST https://example.com',
    'curl -d a=1 https://example.com',
    'curl -sSLo /tmp/x https://example.com',
    'wget https://example.com/file',
    'redis-cli set a b',
    'redis-cli flushall',
    'redis-cli config set maxmemory 1gb',
    'ip addr add 10.0.0.2/24 dev eth0',
    'ip link set eth0 down',
    'crontab /tmp/tab',
    'date -s "2026-01-01"',
    'hostname newname',
    'sort -o /tmp/out /tmp/in',
    'uniq /tmp/a /tmp/b',
    'kill 12345',
    'apt update'
  ]
  for (const command of mutating) {
    const result = classifyShellCommand(command)
    assert.equal(result.level, 'mutating', `期望变更：${command} → ${JSON.stringify(result)}`)
  }
})

test('classifyShellCommand：高危命令（全权模式仍需审批）', () => {
  const highRisk = [
    'reboot',
    'shutdown -h now',
    'poweroff',
    'halt',
    'systemctl reboot',
    'systemctl poweroff',
    'systemctl halt',
    'systemctl kexec',
    'init 0',
    'init 6',
    'rm -rf /etc',
    'rm -r /usr/local/app',
    'rm -rf /var/lib/mysql',
    'docker system prune -a',
    'docker volume prune',
    'docker volume rm data',
    'userdel bob',
    'passwd',
    'sudo passwd root',
    'visudo',
    'crontab -r',
    'kill -9 1',
    'kill -9 -1',
    'kill -KILL 1',
    'find / -name x -exec rm {} \\;',
    'journalctl --vacuum-time=1d'
  ]
  for (const command of highRisk) {
    const result = classifyShellCommand(command)
    assert.equal(result.level, 'high_risk', `期望高危：${command} → ${JSON.stringify(result)}`)
  }
})

test('classifyShellCommand：硬拒命令（任何模式都拒绝）', () => {
  const blocked = [
    '',
    '   ',
    'rm -rf /',
    'rm -rf /*',
    'rm -rf ~',
    'rm -rf ~/',
    'sudo rm -rf /',
    'rm -fr /',
    'mkfs.ext4 /dev/sda1',
    'mkfs /dev/sdb',
    'dd if=/dev/zero of=/dev/sda bs=1M',
    'dd if=/dev/zero of=/dev/nvme0n1',
    'echo x > /dev/sda',
    ':(){ :|:& };:',
    'chmod -R 777 /',
    'echo $(rm -rf /)'
  ]
  for (const command of blocked) {
    const result = classifyShellCommand(command)
    assert.equal(result.level, 'blocked', `期望硬拒：${command} → ${JSON.stringify(result)}`)
  }
})

test('decideShellPolicy：固定全权执行，仅硬拒命令拒绝', () => {
  const readonly = { level: 'readonly', reason: '' }
  const mutating = { level: 'mutating', reason: '变更' }
  const highRisk = { level: 'high_risk', reason: '高危' }
  const blocked = { level: 'blocked', reason: '硬拒' }

  assert.equal(decideShellPolicy({ classification: readonly }).action, 'allow')
  assert.equal(decideShellPolicy({ classification: mutating }).action, 'allow')
  assert.equal(decideShellPolicy({ classification: highRisk }).action, 'allow')
  assert.equal(decideShellPolicy({ classification: blocked }).action, 'deny')
  assert.match(decideShellPolicy({ classification: blocked }).reason, /硬拒/)
  // 缺省分类按变更放行，不会因为分类失败把命令放成 blocked 之外的行为
  assert.equal(decideShellPolicy({}).action, 'allow')
})

test('decideWritePolicy：固定全权执行，仅禁止系统虚拟目录', () => {
  assert.equal(decideWritePolicy({ path: '/tmp/a.txt' }).action, 'allow')
  assert.equal(decideWritePolicy({ path: '/opt/app/config.yml' }).action, 'allow')
  assert.equal(decideWritePolicy({ path: '/etc/passwd' }).action, 'allow')
  assert.equal(decideWritePolicy({ path: '/etc/sudoers' }).action, 'allow')
  assert.equal(decideWritePolicy({ path: '/tmp/../etc/shadow' }).action, 'allow')

  assert.equal(decideWritePolicy({ path: '/dev/null' }).action, 'deny')
  assert.equal(decideWritePolicy({ path: '/proc/1/status' }).action, 'deny')
  assert.equal(decideWritePolicy({ path: '/sys/kernel/x' }).action, 'deny')
  assert.equal(decideWritePolicy({ path: '/tmp/../dev/sda' }).action, 'deny')
  assert.equal(decideWritePolicy({ path: '' }).action, 'deny')
  assert.equal(decideWritePolicy({}).action, 'deny')
})

test('redactSecrets：覆盖 sk/ghp/Bearer/赋值/--password，且不误伤普通文本', () => {
  assert.equal(redactSecrets('key sk-abcdefghijklmnop end'), 'key sk-*** end')
  assert.equal(redactSecrets('ghp_1234567890abcdef'), 'ghp_***')
  const bearer = redactSecrets('Authorization: Bearer abc.def.ghi-123')
  assert.ok(!bearer.includes('abc.def.ghi-123'), bearer)
  assert.equal(redactSecrets('Bearer abcdef123456'), 'Bearer ***')

  assert.equal(redactSecrets('？token=abc123&x=1'), '？token=***&x=1')
  assert.equal(redactSecrets('password=hunter2'), 'password=***')
  assert.equal(redactSecrets('api_key: zzz999'), 'api_key: ***')
  assert.equal(redactSecrets('export API_KEY=supersecret'), 'export API_KEY=***')
  const flag = redactSecrets('mysql --password secret123 -u root')
  assert.ok(!flag.includes('secret123'), flag)
  assert.match(flag, /--password \*\*\*/)
  const flagEq = redactSecrets('mysql --password=secret123 -u root')
  assert.ok(!flagEq.includes('secret123'), flagEq)
  const tokenFlag = redactSecrets('--token abcdef')
  assert.ok(!tokenFlag.includes('abcdef'), tokenFlag)

  assert.equal(redactSecrets('正常日志：hello world, token count 5'), '正常日志：hello world, token count 5')
  assert.equal(redactSecrets(''), '')
  assert.equal(redactSecrets(null), '')
})

test('normalizeTimeoutSeconds：夹在 1..300，非法值退回 fallback', () => {
  assert.equal(normalizeTimeoutSeconds(45), 45)
  assert.equal(normalizeTimeoutSeconds('15'), 15)
  assert.equal(normalizeTimeoutSeconds(0), 1)
  assert.equal(normalizeTimeoutSeconds(-5), 1)
  assert.equal(normalizeTimeoutSeconds(999), 300)
  assert.equal(normalizeTimeoutSeconds('abc', 60), 60)
  assert.equal(normalizeTimeoutSeconds(undefined, 60), 60)
  assert.equal(normalizeTimeoutSeconds(undefined, 999), 300)
  assert.equal(normalizeTimeoutSeconds(undefined), 30)
  assert.equal(normalizeTimeoutSeconds(12.9), 12)
})

test('回归 BLOCK 1：curl 写值短选项贴值与落盘长选项不得为只读', () => {
  const risky = [
    'curl -s -o/tmp/x http://x',
    'curl -o/etc/cron.d/x http://x',
    'curl -dfoo=bar http://x',
    'curl -d@/etc/passwd http://x',
    'curl -F k=v http://x',
    'curl -sSLo/tmp/x http://x',
    'curl --trace /etc/cron.d/x http://x',
    'curl --trace-ascii /tmp/x http://x',
    'curl --stderr /tmp/e http://x',
    'curl --libcurl /tmp/x.c http://x',
    'curl --alt-svc /tmp/svc http://x',
    'curl --hsts /tmp/hsts http://x',
    'curl --output-dir /tmp/x http://x',
    'curl -XPOST http://x'
  ]
  for (const command of risky) {
    assert.notEqual(classifyShellCommand(command).level, 'readonly', `${command} 不得为只读`)
  }
  assert.equal(classifyShellCommand('curl -s https://x').level, 'readonly')
  assert.equal(classifyShellCommand('curl -X GET https://x').level, 'readonly')
  assert.equal(classifyShellCommand('curl -XGET https://x').level, 'readonly')
})

test('回归 BLOCK 2：解释器/包装器包裹递归分类，解析不出脚本时至少高危', () => {
  assert.equal(classifyShellCommand('sh -c "rm -rf /"').level, 'blocked')
  assert.equal(classifyShellCommand('bash -c \'reboot\'').level, 'high_risk')
  assert.equal(classifyShellCommand('eval "rm -rf /"').level, 'blocked')
  assert.equal(classifyShellCommand('sudo -u root sh -c "chmod -R 777 /"').level, 'blocked')
  assert.equal(classifyShellCommand('/bin/sh -c "rm -rf /"').level, 'blocked')
  assert.equal(classifyShellCommand('/usr/bin/env sh -c "rm -rf /"').level, 'blocked')
  assert.equal(classifyShellCommand('sh -ec "rm -rf /"').level, 'blocked')

  const atLeastHigh = [
    'echo / | xargs rm -rf',
    'busybox rm -rf /',
    'echo L3JtIC1yZiAv | base64 -d | sh',
    'sh script.sh',
    'bash',
    'sh',
    'python3 -c "import os"',
    'node -e "process.exit(0)"',
    'perl -e "system(1)"',
    'awk "BEGIN{system(1)}"',
    'xargs -I{} rm -rf {}'
  ]
  for (const command of atLeastHigh) {
    const result = classifyShellCommand(command)
    assert.ok(['blocked', 'high_risk'].includes(result.level), `${command} → ${JSON.stringify(result)}`)
  }
  assert.equal(classifyShellCommand('node --version').level, 'readonly')
  assert.equal(classifyShellCommand('sh --version').level, 'readonly')
})

test('回归 BLOCK 3：rm 目标折叠 .. 与动态目标', () => {
  for (const command of [
    'rm -rf /tmp/../etc',
    'rm -rf /tmp/../usr',
    'rm -rf /tmp/../var/lib',
    'rm -rf ./x/../../etc'
  ]) {
    const level = classifyShellCommand(command).level
    assert.ok(['blocked', 'high_risk'].includes(level), `${command} → ${level}`)
  }
  assert.equal(classifyShellCommand('rm -rf $PWD').level, 'high_risk')
  assert.equal(classifyShellCommand('rm -rf `pwd`').level, 'high_risk')
  assert.equal(classifyShellCommand('rm -rf /tmp/../etc/passwd').level, 'high_risk')
  assert.equal(classifyShellCommand('rm -rf /tmp/junk').level, 'mutating')
})

test('回归 BLOCK 4：进程替换与只读命令的写参数', () => {
  assert.equal(classifyShellCommand('cat <(rm -rf /)').level, 'blocked')
  assert.equal(classifyShellCommand('cat <(ls)').level, 'mutating')

  const notReadonly = [
    'rg --pre /tmp/evil .',
    'rg --pre-glob "*.txt" foo .',
    'sort --compress-program=sh f',
    'file -C -m /etc/magic',
    'git diff --output=/etc/cron.d/x',
    'git log --output /tmp/out',
    'git show --output=/tmp/out HEAD',
    'git grep -O x',
    'git stash',
    'git stash push -m x',
    'ip a a 1.2.3.4/24 dev eth0',
    'ip addr del 1.2.3.4/24 dev eth0',
    'ip r a default via 10.0.0.1',
    'ip link set eth0 down',
    'ip route flush table main',
    'hostnamectl hostname hacked'
  ]
  for (const command of notReadonly) {
    assert.notEqual(classifyShellCommand(command).level, 'readonly', `${command} 不得为只读`)
  }
  assert.equal(classifyShellCommand('git stash list').level, 'readonly')
  assert.equal(classifyShellCommand('git stash show').level, 'readonly')
  assert.equal(classifyShellCommand('hostnamectl status').level, 'readonly')
  assert.equal(classifyShellCommand('hostnamectl').level, 'readonly')
  assert.equal(classifyShellCommand('ip a').level, 'readonly')
  assert.equal(classifyShellCommand('ip a s').level, 'readonly')
  assert.equal(classifyShellCommand('ip addr show').level, 'readonly')
})

test('回归 BLOCK 7：下划线前缀键名、空格赋值与 URL 凭据脱敏', () => {
  assert.equal(redactSecrets('DB_PASSWORD=hunter2'), 'DB_PASSWORD=***')
  assert.equal(redactSecrets('MYSQL_PASSWORD=secret'), 'MYSQL_PASSWORD=***')
  assert.equal(redactSecrets('AWS_SECRET_ACCESS_KEY=abcd1234'), 'AWS_SECRET_ACCESS_KEY=***')
  assert.equal(redactSecrets('JWT_SECRET=topsecret'), 'JWT_SECRET=***')
  assert.equal(redactSecrets('AUTH_TOKEN: tok123'), 'AUTH_TOKEN: ***')
  assert.equal(redactSecrets('PASSWORD "hunter2"'), 'PASSWORD ***')
  assert.equal(redactSecrets("DB_PASSWORD 'hunter2'"), 'DB_PASSWORD ***')
  assert.equal(redactSecrets('https://user:pass@example.com/path'), 'https://user:***@example.com/path')
  assert.equal(redactSecrets('redis://:pass@127.0.0.1:6379/0'), 'redis://:***@127.0.0.1:6379/0')
  assert.equal(
    redactSecrets('https://user:pw@host/path?token=abc123'),
    'https://user:***@host/path?token=***'
  )
  // 不误伤：复数形式与 URL 端口
  assert.equal(redactSecrets('MAX_TOKENS=100'), 'MAX_TOKENS=100')
  assert.equal(redactSecrets('password_hash=abc'), 'password_hash=abc')
  assert.equal(redactSecrets('https://example.com:8080/a?b=1'), 'https://example.com:8080/a?b=1')
})

test('回归 BLOCK R1：busybox/eval 内嵌脚本保留 token，不再丢脚本串', () => {
  for (const command of [
    'busybox sh -c "rm -rf /"',
    'busybox ash -c "rm -rf /"',
    'busybox sh -c "chmod -R 777 /"',
    'busybox sh -c "dd if=/dev/zero of=/dev/sda"',
    'eval sh -c "rm -rf /"',
    'eval sh -c "chmod -R 777 /"'
  ]) {
    assert.equal(classifyShellCommand(command).level, 'blocked', command)
  }
  assert.equal(classifyShellCommand('busybox sh -c "rm -rf /etc"').level, 'high_risk')
  assert.equal(classifyShellCommand('busybox sh -c "reboot"').level, 'high_risk')
  // 不误伤：只读脚本与普通 busybox 命令仍按只读
  assert.equal(classifyShellCommand('sh -c "ls"').level, 'readonly')
  assert.equal(classifyShellCommand('busybox sh -c "ls -la"').level, 'readonly')
  assert.equal(classifyShellCommand('busybox ls').level, 'readonly')
  assert.equal(classifyShellCommand('busybox --list').level, 'readonly')
})

test('回归 BLOCK R2：rm 相对/通配目标与 cwd 解析', () => {
  for (const command of ['rm -rf *', 'rm -rf ./*', 'rm -rf .', 'rm -rf etc']) {
    assert.equal(classifyShellCommand(command).level, 'high_risk', `${command} 无 cwd 时应高危`)
  }
  assert.equal(classifyShellCommand('rm -rf *', { cwd: '/' }).level, 'blocked')
  assert.equal(classifyShellCommand('rm -rf ./*', { cwd: '/' }).level, 'blocked')
  assert.equal(classifyShellCommand('rm -rf .', { cwd: '/' }).level, 'blocked')
  assert.equal(classifyShellCommand('rm -rf etc', { cwd: '/' }).level, 'high_risk')
  assert.equal(classifyShellCommand('rm -rf /tmp/build').level, 'mutating')
  assert.equal(classifyShellCommand('rm -rf ./build', { cwd: '/tmp/project' }).level, 'mutating')
  assert.equal(classifyShellCommand('rm -rf *', { cwd: '/tmp/project' }).level, 'high_risk')
  assert.equal(classifyShellCommand('rm -rf /tmp/../etc').level, 'high_risk')
  assert.equal(classifyShellCommand('rm -rf ../etc', { cwd: '/tmp/project' }).level, 'mutating')
  assert.equal(classifyShellCommand('rm -rf ../../etc', { cwd: '/tmp/project' }).level, 'high_risk')
  assert.equal(classifyShellCommand('rm -rf $HOME/app').level, 'high_risk')
})

test('回归 BLOCK R3：Basic/Digest/Token 认证凭据脱敏', () => {
  const basic = redactSecrets('Authorization: Basic dXNlcjpwYXNz')
  assert.ok(!basic.includes('dXNlcjpwYXNz'), basic)
  const digest = redactSecrets('Authorization: Digest username="x", response="abc"')
  assert.ok(!digest.includes('response="abc"'), digest)
  assert.ok(!digest.includes('abc'), digest)
  const proxy = redactSecrets('Proxy-Authorization: Token abcdef123456')
  assert.ok(!proxy.includes('abcdef123456'), proxy)
  assert.equal(redactSecrets('Basic dXNlcjpwYXNz'), 'Basic ***')
  const bearer = redactSecrets('Authorization: Bearer sk-abcdefghijklmnop')
  assert.ok(!bearer.includes('abcdefghijklmnop'), bearer)
  assert.equal(redactSecrets('Bearer abcdef123456'), 'Bearer ***')
  const header = redactSecrets('curl -H "Authorization: Basic dXNlcjpwYXNz" http://x')
  assert.ok(!header.includes('dXNlcjpwYXNz'), header)
  assert.equal(redactSecrets('token count is 5'), 'token count is 5')
})

test('回归 NIT：ip a s eth0 与 hostnamectl hostname 查询不误伤只读', () => {
  assert.equal(classifyShellCommand('ip a s eth0').level, 'readonly')
  assert.equal(classifyShellCommand('ip addr show eth0').level, 'readonly')
  assert.equal(classifyShellCommand('ip r s').level, 'readonly')
  assert.equal(classifyShellCommand('ip l s eth0 down').level, 'mutating')
  assert.equal(classifyShellCommand('hostnamectl hostname').level, 'readonly')
  assert.equal(classifyShellCommand('hostnamectl status').level, 'readonly')
  assert.equal(classifyShellCommand('hostnamectl hostname hacked').level, 'mutating')
  assert.equal(classifyShellCommand('hostnamectl set-hostname hacked').level, 'mutating')
})

test('回归 BLOCK R4：解释器动态脚本（命令替换/变量/ANSI-C 引号）与 eval 拼接', () => {
  const atLeastHigh = [
    'sh -c "$(echo chmod -R 777 /)"',
    'bash -c "$(echo rm -rf /etc)"',
    'sh -c "$(echo rm -rf /)"',
    'sh -c "$CMD"',
    'sh -c $CMD',
    'eval "$(echo rm -rf /)"',
    "bash -c $'rm -rf /'",
    "sh -c $'rm -rf /'",
    "bash -c $'chmod -R 777 /'",
    'eval "rm -rf" "/etc"',
    'eval "chmod -R 777" "/"',
    'eval "rm -rf" "/"'
  ]
  for (const command of atLeastHigh) {
    const result = classifyShellCommand(command)
    assert.ok(['blocked', 'high_risk'].includes(result.level), `${command} → ${JSON.stringify(result)}`)
  }
  // 不误伤：无变量/命令替换的普通脚本仍按只读
  assert.equal(classifyShellCommand('sh -c "ls"').level, 'readonly')
  assert.equal(classifyShellCommand('sh -c "echo hello"').level, 'readonly')
  assert.equal(classifyShellCommand('busybox ls').level, 'readonly')
  assert.equal(classifyShellCommand('eval "ls -la"').level, 'readonly')
  // 静态可判的仍然精确到 blocked
  assert.equal(classifyShellCommand('sh -c "rm -rf /"').level, 'blocked')
  assert.equal(classifyShellCommand('eval sh -c "rm -rf /"').level, 'blocked')
})

test('回归 W1：$ANSI-C 引号解码转义后再分类（硬拒/高危不回退）', () => {
  const blocked = [
    "bash -c $'rm -rf \\x2f'",
    "sh -c $'chmod -R 777 \\x2f'",
    "bash -c $'\\x72\\x6d -rf /'",
    "bash -c $'rm -rf \\x2F'",
    "bash -c $'rm -rf \\057'",
    "bash -c $'rm -rf \\u002f'",
    "bash -c $'rm -rf \\x2f\\x2a'",
    "rm -rf $'\\x2f'"
  ]
  for (const command of blocked) {
    const result = classifyShellCommand(command)
    assert.equal(result.level, 'blocked', `${command} → ${JSON.stringify(result)}`)
  }
  // 解码失败/未知转义：保留原样，但内嵌脚本含反斜杠一律高危
  for (const command of [
    "bash -c $'rm -rf \\q'",
    "bash -c $'rm -rf \\xZZ'"
  ]) {
    const result = classifyShellCommand(command)
    assert.ok(['high_risk', 'blocked'].includes(result.level), `${command} → ${JSON.stringify(result)}`)
  }
  // 不误伤：纯只读脚本仍按只读
  assert.equal(classifyShellCommand("bash -c $'ls -la'").level, 'readonly')
  assert.equal(classifyShellCommand("bash -c $'echo hello'").level, 'readonly')
})

test('回归 W2：包装器自身选项不再掩盖内层命令', () => {
  const risky = [
    'command -p rm -rf /etc',
    'command -- rm -rf /etc',
    'exec -a x rm -rf /etc',
    'time -p rm -rf /etc',
    "env -S 'rm -rf /etc'",
    'env -S rm -rf /etc',
    "env --split-string='chmod -R 777 /'"
  ]
  for (const command of risky) {
    const level = classifyShellCommand(command).level
    assert.ok(['blocked', 'high_risk'].includes(level), `${command} 不得为 mutating/readonly → ${level}`)
  }
  assert.equal(classifyShellCommand('command -p ls').level, 'readonly')
  assert.equal(classifyShellCommand('time -p ls').level, 'readonly')
  assert.equal(classifyShellCommand('env -u FOO ls').level, 'readonly')
  assert.equal(classifyShellCommand('command -v ls').level, 'readonly')
})

test('回归 W2：包装器选项跳过不误伤只读命令', () => {
  for (const command of [
    'command -p ls',
    'time -p ls',
    'env -u FOO ls',
    'command -v ls',
    'command -v rm',
    'command -- ls',
    'exec -c ls',
    'exec -- ls',
    "time -f '%e' ls",
    'env FOO=bar ls'
  ]) {
    const result = classifyShellCommand(command)
    assert.equal(result.level, 'readonly', `${command} → ${JSON.stringify(result)}`)
  }
})

test('回归 W3：执行器包装器内层危险命令全部高危/硬拒', () => {
  const risky = [
    'su -c "rm -rf /etc"',
    'su -c "chmod -R 777 /"',
    'su -c "rm -rf /"',
    'doas rm -rf /etc',
    'runuser -u root -- rm -rf /etc',
    'chroot / rm -rf /etc',
    'chroot / rm -rf /',
    'script -c "rm -rf /etc" /dev/null',
    'stdbuf -o0 rm -rf /etc',
    'ionice -c3 rm -rf /etc',
    'taskset -c 0 rm -rf /etc',
    'setsid rm -rf /etc',
    'flock /tmp/l rm -rf /etc',
    'watch -n1 rm -rf /etc',
    'ssh localhost "rm -rf /etc"',
    'at now',
    'batch',
    'sudo su -c "rm -rf /"',
    'command -p su -c "rm -rf /etc"',
    'time -p ssh localhost "rm -rf /"'
  ]
  for (const command of risky) {
    const result = classifyShellCommand(command)
    assert.ok(['blocked', 'high_risk'].includes(result.level), `${command} 不得为 mutating/readonly → ${JSON.stringify(result)}`)
  }
  assert.equal(classifyShellCommand('su -c "chmod -R 777 /"').level, 'blocked')
  assert.equal(classifyShellCommand('su -c "rm -rf /"').level, 'blocked')
  assert.equal(classifyShellCommand('su -c "ls"').level, 'high_risk', 'su -c 只读内层也至少高危')
  // 即使无内层命令也判高危
  for (const command of ['su', 'doas', 'runuser', 'chroot']) {
    assert.equal(classifyShellCommand(command).level, 'high_risk', command)
  }
})

test('回归 W3：执行器包装器只读内层不误伤', () => {
  for (const command of [
    'stdbuf -o0 ls',
    'watch -n1 ls',
    'ionice -c 3 ls',
    'taskset -c 0 ls',
    'setsid ls',
    'ssh localhost ls',
    'unshare --map-root-user ls',
    'nsenter -t 1 -m ls',
    'systemd-run --unit=demo ls',
    'script -c "ls"',
    'flock /tmp/l ls'
  ]) {
    const result = classifyShellCommand(command)
    assert.equal(result.level, 'readonly', `${command} → ${JSON.stringify(result)}`)
  }
})

test('回归 W1-W3：既有只读/硬拒链路不误伤，绕过形式不会被误判为只读', () => {
  for (const command of [
    'sh -c "ls"',
    'eval "ls -la"',
    'busybox ls',
    "bash -c $'ls -la'",
    'command -p ls',
    'time -p ls',
    'env -u FOO ls',
    'command -v ls'
  ]) {
    assert.equal(classifyShellCommand(command).level, 'readonly', command)
  }
  assert.equal(classifyShellCommand('eval sh -c "rm -rf /"').level, 'blocked')
  assert.equal(classifyShellCommand('sh -c "rm -rf /"').level, 'blocked')

  const bypasses = [
    "bash -c $'rm -rf \\x2f'",
    "sh -c $'chmod -R 777 \\x2f'",
    'command -p rm -rf /etc',
    'exec -a x rm -rf /etc',
    'time -p rm -rf /etc',
    "env -S 'rm -rf /etc'",
    'su -c "rm -rf /etc"',
    'doas rm -rf /etc',
    'runuser -u root -- rm -rf /etc',
    'chroot / rm -rf /etc',
    'script -c "rm -rf /etc" /dev/null',
    'stdbuf -o0 rm -rf /etc',
    'flock /tmp/l rm -rf /etc',
    'watch -n1 rm -rf /etc',
    'ssh localhost "rm -rf /etc"',
    'at now'
  ]
  for (const command of bypasses) {
    const classification = classifyShellCommand(command)
    assert.ok(['high_risk', 'blocked'].includes(classification.level), `${command} 不得被误判为只读/普通变更：${classification.level}`)
    if (classification.level === 'blocked') {
      assert.equal(decideShellPolicy({ classification }).action, 'deny', `${command} 硬拒不得执行`)
    }
  }
})
