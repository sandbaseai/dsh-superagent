/** Tests for scripts/dsh-oncall against a temporary config directory, a stub kubectl and local CLS, Cloud Monitor, Prometheus and
 * Grafana servers. */
import { execFile } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { chmodSync, readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'dsh-oncall')
const SECRET_ID = 'AKIDtestsecretid0001'
const SECRET_KEY = 'testsecretkey-value-0002'
const GRAFANA_TOKEN = 'glsa_testtoken_value_0003'
let root: string
let server: Server | undefined
interface Recorded { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }
let requests: Recorded[] = []

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'oncall '))
  mkdirSync(join(root, 'config'), { mode: 0o700 }); mkdirSync(join(root, 'bin')); mkdirSync(join(root, 'worker-bin'))
  // The stub kubectl records that it ran and prints its argv as JSON.
  writeFileSync(join(root, 'bin', 'kubectl'), `#!/usr/bin/env python3\nimport json, sys\nopen(${JSON.stringify(join(root, 'ran'))}, 'w').close()\n`
    + 'print(json.dumps(sys.argv[1:]))\n', { mode: 0o755 })
  writeFileSync(join(root, 'worker-bin', 'kubectl'), '#!/bin/sh\necho blocked shim >&2\nexit 9\n', { mode: 0o755 })
  requests = []
})
afterEach(() => {
  server?.close(); server = undefined
  rmSync(root, { recursive: true, force: true })
})

/** Write `<env>.env` with mode 0600 (or `mode`). */
function config(env: string, lines: string[], mode = 0o600) {
  const path = join(root, 'config', `${env}.env`)
  writeFileSync(path, `# on-call\n\n${lines.join('\n')}\n`)
  chmodSync(path, mode)
}
const kubeConfig = (extra: string[] = []) => config('prod', ['KUBECONFIG=/tmp/kubeconfig', 'KUBE_CONTEXT="prod-ctx"',
  'KUBE_NAMESPACE=apps', ...extra])
function run(args: string[], path = `${join(root, 'worker-bin')}:${join(root, 'bin')}:${process.env.PATH}`, worker = {}):
  Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => execFile('python3', [SCRIPT, ...args],
    { env: { ...process.env, ...worker, PATH: path, DSH_ONCALL_CONFIG_DIR: join(root, 'config') }, timeout: 20_000 },
    (error, stdout, stderr) => resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr })))
}
/** Start a server that records every request and answers `answer`. */
async function serve(answer: unknown, status = 200): Promise<string> {
  server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, body })
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
    })
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
}
const kube = async (...args: string[]) => {
  const result = await run(['kube', '--env', 'prod', ...args])
  return { ...result, argv: result.code === 0 ? JSON.parse(JSON.parse(result.stdout).stdout) as string[] : [] }
}

it('is executable', () => {
  expect(statSync(SCRIPT).mode & 0o111).not.toBe(0)
})
it('refuses a config file group or others can read, without printing it', async () => {
  config('prod', [`CLS_SECRET_ID=${SECRET_ID}`, `CLS_SECRET_KEY=${SECRET_KEY}`, 'CLS_REGION=ap-singapore'], 0o644)
  const result = await run(['cls', '--env', 'prod', '--query', 'error'])
  expect(result.code).toBe(2)
  expect(result.stderr).toMatch(/^refused: .*prod\.env must not be accessible/)
  expect(result.stdout + result.stderr).not.toContain(SECRET_KEY)
})
it('refuses an environment without a config file, and a malformed name', async () => {
  expect(await run(['kube', '--env', 'staging', 'get', 'pods'])).toMatchObject({ code: 2, stderr: expect.stringContaining('staging.env') })
  expect(await run(['kube', '--env', '../x', 'get', 'pods'])).toMatchObject({ code: 2, stderr: expect.stringMatching(/^refused:/) })
})
it('lists environments with their tool groups and no values', async () => {
  config('prod', [`CLS_SECRET_ID=${SECRET_ID}`, `CLS_SECRET_KEY='${SECRET_KEY}'`, 'CLS_REGION=ap-singapore', 'KUBECONFIG=/k',
    'KUBE_CONTEXT=c', 'KUBE_NAMESPACE=n', 'GRAFANA_BASE_URL=https://grafana.example', `GRAFANA_TOKEN=${GRAFANA_TOKEN}`])
  config('test', ['GRAFANA_BASE_URL=https://grafana.example', `GRAFANA_TOKEN=${GRAFANA_TOKEN}`])
  const result = await run(['envs'])
  expect(result.code).toBe(0)
  expect(JSON.parse(result.stdout).envs).toEqual([{ name: 'prod', tools: ['cls', 'kube', 'grafana'], clsRegion: 'ap-singapore', kubeNamespace: 'n' },
    { name: 'test', tools: ['grafana'] }])
  for (const secret of [SECRET_ID, SECRET_KEY, GRAFANA_TOKEN, 'grafana.example']) expect(result.stdout + result.stderr).not.toContain(secret)
})
it('draws a range answer into a PNG in the current directory through CHART_PYTHON, and refuses a path as --out', async () => {
  const python = join(root, 'bin', 'chart-python')
  // The stub stands in for a Python with matplotlib: it records its arguments and stdin, and writes a PNG header.
  writeFileSync(python, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(join(root, 'chart-args'))}\ncat > ${JSON.stringify(join(root, 'chart-stdin'))}\n`
    + `out=""; while [ $# -gt 0 ]; do [ "$1" = --out ] && out="$2"; shift; done\nprintf '\\211PNG\\r\\n\\032\\n' > "$out"\n`, { mode: 0o755 })
  config('prod', [`PROM_URL=${await serve({ status: 'success', data: { resultType: 'matrix', result: [{ metric: { provider: 'a' }, values: [[1, '2']] }] } })}`,
    `PROM_TOKEN=${PROM_TOKEN}`, `CHART_PYTHON=${python}`])
  const cwd = join(root, 'ticket'); mkdirSync(cwd)
  const result = await new Promise<{ code: number; stdout: string }>(resolve => execFile('python3', [SCRIPT, 'prom', '--env', 'prod', 'chart', '--query', 'up',
    '--title', '首字 P95', '--out', 'ttft.png', '--label', 'provider', '--from', '-24h'],
  { cwd, env: { ...process.env, DSH_ONCALL_CONFIG_DIR: join(root, 'config') }, timeout: 20_000 },
  (error, stdout) => resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout })))
  expect(result.code).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ chart: 'ttft.png', series: 1, step: 79, reply: '[[chart:ttft.png]]' })
  expect(existsSync(join(cwd, 'ttft.png'))).toBe(true)
  expect(readFileSync(join(root, 'chart-args'), 'utf8')).toContain('首字 P95')
  expect(JSON.parse(readFileSync(join(root, 'chart-stdin'), 'utf8'))).toEqual([{ metric: { provider: 'a' }, values: [[1, '2']] }])
  for (const out of ['../x.png', '/tmp/x.png', 'X.png', 'chart.svg']) {
    expect(await run(['prom', '--env', 'prod', 'chart', '--query', 'up', '--title', 't', '--out', out])).toMatchObject({ code: 2 })
  }
})
it('prints the known-issues list the ticket digest keeps, or only the issues that mention given words, or says there is none yet', async () => {
  expect(await run(['known'])).toMatchObject({ code: 0, stdout: expect.stringContaining('No known-issues list yet') })
  writeFileSync(join(root, 'config', 'known-issues.md'), '# 已知问题\n- **provider-a 计费停用**\n')
  expect(await run(['known'])).toMatchObject({ code: 0, stdout: '# 已知问题\n- **provider-a 计费停用**\n' })
  writeFileSync(join(root, 'config', 'known-issues.md'), '# 已知问题\n\n新告警先对照这里。\n\n'
    + '- **provider-a 计费停用**（`a`）：`provider-a` 返回 402。\n- **/use-cases 返回 404**（`b`）：栏目整体 404。\n'
    + '- **Gemini 账号池耗尽**（`c`）：`cheapaimodel` 返回 503。\n')
  // With words, the issues that mention one in full and the others by title only.
  expect((await run(['known', 'PROVIDER-A', 'cheapaimodel'])).stdout).toBe('# 已知问题\n新告警先对照这里。\n\n'
    + '- **provider-a 计费停用**（`a`）：`provider-a` 返回 402。\n- **Gemini 账号池耗尽**（`c`）：`cheapaimodel` 返回 503。\n\n'
    + 'Other known issues (1), by title; run `dsh-oncall known <word>` for one: /use-cases 返回 404\n')
  expect((await run(['known', 'nothing-like-it'])).stdout).toContain('No known issue mentions nothing-like-it.')
  expect(await run(['known', 'x'])).toMatchObject({ code: 2 })
  expect(await run(['known', ...Array.from({ length: 9 }, (_, index) => `w${index}`)])).toMatchObject({ code: 2 })
})
it('lists the description, regions and topic names that route an alert, never topic ids or endpoints', async () => {
  config('prod-a', [`CLS_SECRET_ID=${SECRET_ID}`, `CLS_SECRET_KEY=${SECRET_KEY}`, 'CLS_REGION=ap-singapore',
    'CLS_TOPIC_ID=11111111-0000-4000-8000-000000000001', 'CLS_TOPICS=apiserver=22222222-0000-4000-8000-000000000002,gateway=33333333-0000-4000-8000-000000000003',
    `MONITOR_SECRET_ID=${SECRET_ID}`, `MONITOR_SECRET_KEY=${SECRET_KEY}`, 'MONITOR_REGION=ap-singapore',
    'DESCRIPTION=Production, Singapore; Prometheus groups example_alerts_*'])
  const result = await run(['envs'])
  expect(JSON.parse(result.stdout).envs).toEqual([{ name: 'prod-a', tools: ['cls', 'monitor', 'cdb'],
    description: 'Production, Singapore; Prometheus groups example_alerts_*', clsRegion: 'ap-singapore', clsTopics: ['apiserver', 'gateway'],
    monitorRegion: 'ap-singapore' }])
  for (const hidden of [SECRET_ID, SECRET_KEY, '11111111', '22222222', '33333333']) expect(result.stdout + result.stderr).not.toContain(hidden)
})

it('injects the kubeconfig, context and namespace, and -A drops the namespace', async () => {
  kubeConfig([`KUBECTL=${join(root, 'bin', 'kubectl')}`])
  expect((await kube('get', 'pods')).argv).toEqual(['--kubeconfig', '/tmp/kubeconfig', '--context', 'prod-ctx', '-n', 'apps',
    '--request-timeout=30s', 'get', 'pods'])
  expect((await kube('get', 'pods', '-A')).argv).toEqual(['--kubeconfig', '/tmp/kubeconfig', '--context', 'prod-ctx',
    '--request-timeout=30s', 'get', 'pods', '-A'])
  expect((await kube('get', 'pods', '-n', 'other')).argv).not.toContain('apps')
})
it('adds log defaults and caps the tail', async () => {
  kubeConfig([`KUBECTL=${join(root, 'bin', 'kubectl')}`])
  expect((await kube('logs', 'api-1')).argv.slice(-3)).toEqual(['api-1', '--tail=200', '--since=1h'])
  expect((await kube('logs', 'api-1', '--tail', '99999', '--since-time=2026-11-11T00:00:00Z')).argv.slice(-2))
    .toEqual(['--tail=2000', '--since-time=2026-11-11T00:00:00Z'])
  expect((await kube('logs', 'api-1', '--tail=50', '--since=5m')).argv.slice(-2)).toEqual(['--tail=50', '--since=5m'])
})
it.each([
  ['delete', 'pods', 'x'], ['apply', '-f', 'x.yaml'], ['exec', 'api-1', '--', 'sh'], ['rollout', 'restart', 'deploy/api'],
  ['port-forward', 'api-1', '80'], ['get', 'pods', '--as', 'admin'], ['get', 'pods', '--kubeconfig=/other'], ['get', 'secrets'],
  ['get', 'secret/foo'], ['get', 'pods,Secrets.v1.'], ['describe', 'cm', 'x'], ['get', 'cm', '-o', 'yaml'], ['get', 'cm', '-ojson'],
  ['logs', '-f', 'api-1'], ['get', 'pods', '-w'], ['get', 'pods', '--raw=/api'], ['get', 'pods', '-s', 'https://x'],
  // Output formats and flags that read a local file and print it, or write one.
  ['get', 'pods', '-o', 'go-template-file=/tmp/other.env'], ['get', 'pods', '-ojsonpath-file=/tmp/x'], ['get', 'pods', '--output=templatefile=/tmp/x'],
  ['get', 'pods', '--output', 'custom-columns-file=/tmp/x'], ['get', 'pods', '-o', 'template', '--template=/tmp/x'],
  ['get', 'pods', '--template', '/tmp/x'], ['get', 'pods', '--profile=cpu', '--profile-output=/tmp/out'], ['get', 'pods', '--cache-dir=/tmp/c'],
  ['get', 'pods', '--client-key=/tmp/k'],
  // kubectl reads `_` in a long flag name as `-`; impersonation extras are refused too.
  ['get', 'pods', '--cache_dir=/tmp/c'], ['get', 'pods', '--insecure_skip_tls_verify'], ['get', 'pods', '--as_group=admins'],
  ['get', 'pods', '--as-user-extra=scopes=all'], ['get', 'pods', '--as_user_extra', 'scopes=all'],
])('refuses kubectl %s %s without running it', async (...args: string[]) => {
  kubeConfig([`KUBECTL=${join(root, 'bin', 'kubectl')}`])
  const result = await run(['kube', '--env', 'prod', ...args])
  expect(result).toMatchObject({ code: 2, stderr: expect.stringMatching(/^refused:/) })
  expect(existsSync(join(root, 'ran'))).toBe(false)
})
it('allows ConfigMap names, rollout status, auth can-i and inline templates', async () => {
  kubeConfig([`KUBECTL=${join(root, 'bin', 'kubectl')}`])
  for (const args of [['get', 'cm'], ['get', 'configmaps', '-o', 'name'], ['rollout', 'status', 'deploy/api'], ['auth', 'can-i', 'list', 'pods'],
    ['get', 'pods', '-o', 'go-template={{range .items}}{{.metadata.name}}{{end}}'], ['get', 'pods', '-o', 'jsonpath={.items[*].metadata.name}']])
    expect((await kube(...args)).code).toBe(0)
})
it('finds kubectl on PATH past the worker-bin shim directory', async () => {
  kubeConfig()
  const result = await kube('get', 'pods')
  expect(result.code).toBe(0)
  expect(result.argv).toContain('get')
})

/** Recompute the TC3-HMAC-SHA256 Authorization of a recorded Tencent Cloud API request for `service`. */
function tc3(request: Recorded, service = 'cls'): string {
  const timestamp = Number(request.headers['x-tc-timestamp'])
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10)
  const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
  const canonical = ['POST', '/', '', `content-type:${request.headers['content-type']}`, `host:${request.headers.host}`, '',
    'content-type;host', sha(request.body)].join('\n')
  const scope = `${date}/${service}/tc3_request`
  const toSign = ['TC3-HMAC-SHA256', String(timestamp), scope, sha(canonical)].join('\n')
  const mac = (key: string | Buffer, text: string) => createHmac('sha256', key).update(text, 'utf8').digest()
  const signing = mac(mac(mac(`TC3${SECRET_KEY}`, date), service), 'tc3_request')
  return `TC3-HMAC-SHA256 Credential=${SECRET_ID}/${scope}, SignedHeaders=content-type;host, `
    + `Signature=${createHmac('sha256', signing).update(toSign, 'utf8').digest('hex')}`
}
const clsConfig = (url: string) => config('prod', [`CLS_SECRET_ID=${SECRET_ID}`, `CLS_SECRET_KEY=${SECRET_KEY}`,
  'CLS_REGION=ap-singapore', 'CLS_TOPIC_ID=topic-default', 'CLS_TOPICS=api=topic-api,web=topic-web', `CLS_ENDPOINT=${url}`])

it('prints the rows of a SQL analysis from AnalysisResults, and from AnalysisRecords in an older answer', async () => {
  const pairs = (row: Record<string, string>) => ({ Data: Object.entries(row).map(([Key, Value]) => ({ Key, Value })) })
  clsConfig(await serve({ Response: { RequestId: 'r1', ListOver: true, Analysis: true, Results: [], AnalysisRecords: [],
    AnalysisResults: [pairs({ provider: 'provider-a', n: '120' }), pairs({ provider: 'null', n: '7' })] } }))
  const grouped = JSON.parse((await run(['cls', '--env', 'prod', '--query', '* | select provider, count(*) as n group by provider'])).stdout)
  expect(grouped.analysis).toEqual([{ provider: 'provider-a', n: '120' }, { provider: 'null', n: '7' }])
  clsConfig(await serve({ Response: { RequestId: 'r2', ListOver: true, Analysis: true, Results: [], AnalysisRecords: ['{"n":"3"}'] } }))
  expect(JSON.parse((await run(['cls', '--env', 'prod', '--query', '* | select count(*) as n'])).stdout).analysis).toEqual([{ n: '3' }])
})
it('signs a SearchLog request and prints the parsed results', async () => {
  clsConfig(await serve({ Response: { RequestId: 'r1', ListOver: true, Analysis: false,
    Results: [{ Time: 1762800000000, Source: '10.0.0.1', LogJson: '{"level":"error","msg":"boom"}' },
      { Time: 1762800000001, Source: '10.0.0.2', LogJson: 'x'.repeat(5000) }] } }))
  const result = await run(['cls', '--env', 'prod', '--query', 'level:error', '--topic', 'api', '--from', '1762790000000',
    '--to', '2026-11-11T00:00:00Z', '--limit', '20', '--sort', 'asc'])
  expect(result.code).toBe(0)
  const request = requests[0]!
  expect(request).toMatchObject({ method: 'POST', url: '/' })
  expect(request.headers).toMatchObject({ 'x-tc-action': 'SearchLog', 'x-tc-version': '2020-10-16', 'x-tc-region': 'ap-singapore',
    'content-type': 'application/json; charset=utf-8' })
  expect(JSON.parse(request.body)).toEqual({ TopicId: 'topic-api', From: 1762790000000, To: Date.parse('2026-11-11T00:00:00Z'),
    Query: 'level:error', Limit: 20, Sort: 'asc', SyntaxRule: 1 })
  expect(request.headers.authorization).toBe(tc3(request))
  const output = JSON.parse(result.stdout)
  expect(output).toMatchObject({ topic: 'topic-api', count: 2, listOver: true,
    results: [{ time: 1762800000000, source: '10.0.0.1', content: { level: 'error', msg: 'boom' } }, { truncated: true }] })
  expect(output.results[1].content).toHaveLength(4000)
  expect(result.stdout + result.stderr).not.toContain(SECRET_KEY)
})
it('reports a CLS error without the secret', async () => {
  clsConfig(await serve({ Response: { RequestId: 'r2', Error: { Code: 'AuthFailure.SignatureFailure', Message: `bad key ${SECRET_KEY}` } } }))
  const result = await run(['cls', '--env', 'prod', '--query', 'error'])
  expect(result.code).toBe(1)
  expect(JSON.parse(result.stdout).error).toEqual({ code: 'AuthFailure.SignatureFailure', message: 'bad key ***' })
  expect(result.stdout + result.stderr).not.toContain(SECRET_KEY)
  expect(JSON.parse(requests[0]!.body).TopicId).toBe('topic-default')
})
it.each([['syntax error near', 'syntax'], ['column cannot be resolved', 'schema']])('records CLS failure separately and suggests a bounded check for %s', async (message, category) => {
  clsConfig(await serve({ Response: { RequestId: 'private-request', Error: { Code: 'FailedOperation.Query', Message: message + ' private-text' } } }))
  const result = await run(['cls', '--env', 'prod', '--query', 'private-query'], undefined,
    { DSH_SUPERAGENT_DIR: root, DSH_SUPERAGENT_TICKET: 'abcdef123456' })
  expect(result.code).toBe(1)
  expect(requests).toHaveLength(1)
  const payload = JSON.parse(result.stdout)
  expect(payload).toMatchObject({ category, failureId: expect.stringMatching(/^ev-[a-f0-9]{24}$/) })
  expect(payload.nextCheck).not.toContain('private')
  expect(payload.evidenceId).toBeUndefined()
  const raw = readFileSync(join(root, '.oncall-evidence', payload.failureId), 'utf8')
  expect(raw).not.toMatch(/private|topic-default|testsecret/)
  expect(JSON.parse(raw)).toMatchObject({ failed: true, complete: false, tool: 'cls' })
})
it('allows plain HTTP to CLS only on loopback', async () => {
  clsConfig('http://cls.example.com')
  expect(await run(['cls', '--env', 'prod', '--query', 'error'])).toMatchObject({ code: 2, stderr: expect.stringMatching(/^refused:/) })
})

const grafanaConfig = (url: string) => config('prod', [`GRAFANA_BASE_URL=${url}`, `GRAFANA_TOKEN=${GRAFANA_TOKEN}`])
it('GETs an allow-listed Grafana path with the bearer token and params', async () => {
  grafanaConfig(await serve({ status: 'success', data: { result: [] } }))
  const result = await run(['grafana', '--env', 'prod', '/api/datasources/proxy/uid/prom_1/api/v1/query', '--param', 'query=up{job="api"}',
    '--param', 'time=1762800000'])
  expect(result.code).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ status: 200, body: { status: 'success', data: { result: [] } } })
  expect(requests).toHaveLength(1)
  expect(requests[0]!).toMatchObject({ method: 'GET', url: `/api/datasources/proxy/uid/prom_1/api/v1/query?query=${encodeURIComponent('up{job="api"}')
    .replace(/%20/g, '+')}&time=1762800000` })
  expect(requests[0]!.headers.authorization).toBe(`Bearer ${GRAFANA_TOKEN}`)
  expect(result.stdout + result.stderr).not.toContain(GRAFANA_TOKEN)
})
it('allows plain HTTP to Grafana only on loopback', async () => {
  grafanaConfig('http://grafana.example.com')
  const result = await run(['grafana', '--env', 'prod', '/api/health'])
  expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining('GRAFANA_BASE_URL may use http:// only') })
  expect(result.stdout + result.stderr).not.toContain(GRAFANA_TOKEN)
})
it.each(['/api/dashboards/db', '/api/admin/users', '/api/datasources/1', '/api/datasources/proxy/uid/p/api/v1/../../admin',
  '/api/search?query=x'])('refuses Grafana path %s without a request', async path => {
  grafanaConfig(await serve({}))
  expect(await run(['grafana', '--env', 'prod', path])).toMatchObject({ code: 2, stderr: expect.stringMatching(/^refused:/) })
  expect(requests).toHaveLength(0)
})

const PROM_TOKEN = 'prom_testtoken_value_0004'
const monitorConfig = (url: string) => config('prod', [`MONITOR_SECRET_ID=${SECRET_ID}`, `MONITOR_SECRET_KEY=${SECRET_KEY}`,
  'MONITOR_REGION=na-ashburn', `MONITOR_ENDPOINT=${url}`])
const monitorData = (span = 3600) => JSON.stringify({ Namespace: 'QCE/CDB', MetricName: 'MemoryUseRate', Period: 60,
  StartTime: new Date(Date.parse('2026-11-11T00:00:00Z') - span * 1000).toISOString(), EndTime: '2026-11-11T00:00:00Z',
  Instances: [{ Dimensions: [{ Name: 'InstanceId', Value: 'cdb-test0001' }] }] })

it('signs a GetMonitorData request with service monitor and prints the Response', async () => {
  monitorConfig(await serve({ Response: { RequestId: 'm1', Period: 60, MetricName: 'MemoryUseRate',
    DataPoints: [{ Dimensions: [{ Name: 'InstanceId', Value: 'cdb-test0001' }], Timestamps: [1, 2], Values: [91.5, 92] }] } }))
  const result = await run(['monitor', '--env', 'prod', '--action', 'GetMonitorData', '--params', monitorData(), '--region', 'ap-singapore'])
  expect(result.code).toBe(0)
  const request = requests[0]!
  expect(request).toMatchObject({ method: 'POST', url: '/' })
  expect(request.headers).toMatchObject({ 'x-tc-action': 'GetMonitorData', 'x-tc-version': '2018-07-24', 'x-tc-region': 'ap-singapore' })
  expect(JSON.parse(request.body)).toEqual(JSON.parse(monitorData()))
  expect(request.headers.authorization).toBe(tc3(request, 'monitor'))
  expect(JSON.parse(result.stdout)).toEqual({ action: 'GetMonitorData', region: 'ap-singapore', requestId: 'm1',
    response: { Period: 60, MetricName: 'MemoryUseRate', DataPoints: [{ Dimensions: [{ Name: 'InstanceId', Value: 'cdb-test0001' }],
      Timestamps: [1, 2], Values: [91.5, 92] }] } })
  expect(result.stdout + result.stderr).not.toContain(SECRET_KEY)
})
it('shrinks the largest list of a Monitor Response to fit the output limit', async () => {
  const histories = Array.from({ length: 3000 }, (_, index) => ({ AlarmId: `a${index}`, Content: 'x'.repeat(200) }))
  monitorConfig(await serve({ Response: { RequestId: 'm2', TotalCount: 3000, Histories: histories } }))
  const result = await run(['monitor', '--env', 'prod', '--action', 'DescribeAlarmHistories', '--params',
    JSON.stringify({ Module: 'monitor', PageSize: 100, StartTime: 1762800000, EndTime: 1762800000 + 3600 })])
  expect(result.code).toBe(0)
  const output = JSON.parse(result.stdout)
  expect(output.truncated).toBe(true)
  expect(output.response.TotalCount).toBe(3000)
  expect(output.response.Histories.length).toBeGreaterThan(100)
  expect(output.response.Histories.length).toBeLessThan(3000)
  expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(200 * 1024 + 1)
})
it.each([
  ['DeleteAlarmPolicy', '{"Module":"monitor"}'], ['ModifyAlarmPolicyStatus', '{}'], ['GetMonitorData', monitorData(25 * 3600)],
  ['GetMonitorData', monitorData().replace('"Period":60', '"Period":10')], ['GetMonitorData', '{"Period":60}'],
  ['DescribeAlarmHistories', JSON.stringify({ Module: 'monitor', PageSize: 500, StartTime: 1, EndTime: 3600 })],
  ['DescribeAlarmHistories', JSON.stringify({ Module: 'monitor', StartTime: 1, EndTime: 8 * 86400 })],
  ['DescribeAlarmHistories', '{"Module":"monitor"}'], ['DescribeBaseMetrics', '["x"]'], ['DescribeBaseMetrics', 'not json'],
  ['DescribeBaseMetrics', JSON.stringify({ Namespace: 'x'.repeat(9000) })],
])('refuses monitor %s %s without a request', async (action, params) => {
  monitorConfig(await serve({ Response: { RequestId: 'm3' } }))
  const result = await run(['monitor', '--env', 'prod', '--action', action, '--params', params])
  expect(result).toMatchObject({ code: 2, stderr: expect.stringMatching(/^refused:/) })
  expect(requests).toHaveLength(0)
})
const cdbConfig = (url: string) => config('prod', [`MONITOR_SECRET_ID=${SECRET_ID}`, `MONITOR_SECRET_KEY=${SECRET_KEY}`,
  'MONITOR_REGION=na-ashburn', `CDB_ENDPOINT=${url}`])
const slowLog = (extra: Record<string, unknown> = {}) => JSON.stringify({ InstanceId: 'cdbro-test0001', StartTime: 1762800000,
  EndTime: 1762800000 + 3600, Limit: 100, ...extra })
it('reads a slow log with service cdb, masks SQL literals and connection details, and ranks the statements', async () => {
  const item = (sql: string, time: number, rows: number) => ({ SqlText: sql, QueryTime: time, RowsExamined: rows, Database: 'app',
    UserHost: '10.0.0.9', UserName: 'reporter', Md5: 'abc' })
  cdbConfig(await serve({ Response: { RequestId: 'c1', TotalCount: 3, Items: [
    item("SELECT * FROM t WHERE org_id = 'org-secret-1' AND n > 42", 2.5, 100),
    item("SELECT * FROM t WHERE org_id = 'org-secret-2' AND n > 7", 3, 200),
    item('UPDATE nothing', 9, 1)] } }))
  const result = await run(['cdb', '--env', 'prod', '--action', 'DescribeSlowLogData', '--params', slowLog()])
  expect(result.code, result.stderr).toBe(0)
  const request = requests[0]!
  expect(request.headers).toMatchObject({ 'x-tc-action': 'DescribeSlowLogData', 'x-tc-version': '2017-03-20', 'x-tc-region': 'na-ashburn' })
  expect(request.headers.authorization).toBe(tc3(request, 'cdb'))
  const output = JSON.parse(result.stdout)
  expect(output.response.Items[0]).toEqual({ SqlText: 'SELECT * FROM t WHERE org_id = ? AND n > ?', QueryTime: 2.5, RowsExamined: 100, Database: 'app' })
  expect(output.response.Summary).toEqual([
    { SqlText: 'UPDATE nothing', Count: 1, QueryTime: 9, RowsExamined: 1, Database: 'app' },
    { SqlText: 'SELECT * FROM t WHERE org_id = ? AND n > ?', Count: 2, QueryTime: 5.5, RowsExamined: 300, Database: 'app' }])
  for (const hidden of ['org-secret', '10.0.0.9', 'reporter', SECRET_KEY]) expect(result.stdout + result.stderr).not.toContain(hidden)
})
it('lists instances with only their ids, names, type and size', async () => {
  cdbConfig(await serve({ Response: { RequestId: 'c2', TotalCount: 1, Items: [{ InstanceId: 'cdbro-test0001', InstanceName: 'app_ro',
    InstanceType: 3, Status: 1, Vip: '10.0.0.8', Vport: 3306, UniqVpcId: 'vpc-x', MasterInfo: { InstanceId: 'cdb-test0002', Region: 'x' } }] } }))
  const output = JSON.parse((await run(['cdb', '--env', 'prod', '--action', 'DescribeDBInstances', '--params', '{"Limit":10}'])).stdout)
  expect(output.response.Items).toEqual([{ InstanceId: 'cdbro-test0001', InstanceName: 'app_ro', InstanceType: 3, Status: 1, MasterInstanceId: 'cdb-test0002' }])
})
it.each([
  ['ModifyDBInstanceName', '{}'], ['DescribeSlowLogData', slowLog({ InstanceId: 'x; drop' })],
  ['DescribeSlowLogData', slowLog({ EndTime: 1762800000 + 25 * 3600 })], ['DescribeSlowLogData', slowLog({ Limit: 500 })],
  ['DescribeSlowLogData', JSON.stringify({ InstanceId: 'cdbro-test0001' })], ['DescribeDBInstances', '{"Limit":1000}'],
])('refuses cdb %s %s without a request', async (action, params) => {
  cdbConfig(await serve({ Response: { RequestId: 'c3' } }))
  expect(await run(['cdb', '--env', 'prod', '--action', action, '--params', params])).toMatchObject({ code: 2, stderr: expect.stringMatching(/^refused:/) })
  expect(requests).toHaveLength(0)
})
/** A db environment whose kubectl stub listens on the forwarded port and whose mysql stub answers by statement. */
function dbConfig(readOnly = '1') {
  const kubectl = join(root, 'bin', 'kubectl-forward')
  writeFileSync(kubectl, `#!/usr/bin/env python3
import socket, sys, json
open(${JSON.stringify(join(root, 'forward.json'))}, 'w').write(json.dumps(sys.argv[1:]))
port = int(sys.argv[-1].split(':')[0]); s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(('127.0.0.1', port)); s.listen(5)
while True: s.accept()[0].close()
`, { mode: 0o755 })
  const mysql = join(root, 'bin', 'mysql-stub')
  writeFileSync(mysql, `#!/usr/bin/env python3
import sys, json
args = sys.argv[1:]; sql = args[args.index('-e') + 1]
cnf = [a for a in args if a.startswith('--defaults-extra-file=')][0].split('=', 1)[1]
with open(${JSON.stringify(join(root, 'mysql.log'))}, 'a') as log: log.write(json.dumps({'sql': sql, 'args': args, 'cnf': open(cnf).read()}) + '\\n')
if 'read_only' in sql: print('ro'); print(${JSON.stringify(readOnly)})
else: print('org_id\\tapi_key\\temail\\tnote'); print('org-1\\tsk-live-1\\ta@b.c\\tline\\\\tone'); print('org-2\\tNULL\\tNULL\\tx')
`, { mode: 0o755 })
  config('prod', ['KUBECONFIG=/tmp/kubeconfig', 'KUBE_CONTEXT=prod-ctx', 'KUBE_NAMESPACE=apps', `KUBECTL=${kubectl}`, `MYSQL=${mysql}`,
    'DB_READ_HOST=10.0.0.5', 'DB_NAME=app', 'DB_USER=reader', `DB_PASSWORD=${SECRET_KEY}`, 'DB_PROXY_NAMESPACE=oncall', 'DB_PROXY_POD=db-proxy'])
}
it('runs one SELECT through the proxy port-forward in a read-only session after checking read_only, and hides credential columns', async () => {
  dbConfig()
  const result = await run(['db', '--env', 'prod', '--query', 'SELECT org_id, api_key, email, note FROM t WHERE x = 1 LIMIT 20'])
  expect(result.code, result.stderr).toBe(0)
  const output = JSON.parse(result.stdout)
  expect(output).toMatchObject({ columns: ['org_id', 'api_key', 'email', 'note'], rowCount: 2, maskedColumns: ['api_key', 'email'],
    rows: [['org-1', '<hidden>', '<hidden>', 'line\tone'], ['org-2', null, null, 'x']] })
  const forward = JSON.parse(readFileSync(join(root, 'forward.json'), 'utf8')) as string[]
  expect(forward.slice(0, 7)).toEqual(['--kubeconfig', '/tmp/kubeconfig', '--context', 'prod-ctx', '-n', 'oncall', 'port-forward'])
  expect(forward[7]).toBe('pod/db-proxy')
  const calls = readFileSync(join(root, 'mysql.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { sql: string; args: string[]; cnf: string })
  expect(calls.map(call => call.sql)).toEqual(['SELECT @@global.read_only AS ro', 'SELECT org_id, api_key, email, note FROM t WHERE x = 1 LIMIT 20'])
  expect(calls[1]!.args).toContain('--init-command=SET SESSION TRANSACTION READ ONLY; SET SESSION MAX_EXECUTION_TIME=10000')
  expect(calls[1]!.args.join(' ')).not.toContain(SECRET_KEY)
  expect(calls[1]!.cnf).toContain(SECRET_KEY)
  expect(result.stdout + result.stderr).not.toContain(SECRET_KEY)
})
it('does not hide columns of a metadata statement such as EXPLAIN', async () => {
  dbConfig()
  const output = JSON.parse((await run(['db', '--env', 'prod', '--query', 'EXPLAIN SELECT 1 FROM t LIMIT 1'])).stdout)
  expect(output.rows[0]).toEqual(['org-1', 'sk-live-1', 'a@b.c', 'line\tone'])
  expect(output).not.toHaveProperty('maskedColumns')
})
it('runs nothing when the instance behind the proxy is not read-only', async () => {
  dbConfig('0')
  const result = await run(['db', '--env', 'prod', '--query', 'SHOW TABLES'])
  expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining('is not read-only') })
  expect(readFileSync(join(root, 'mysql.log'), 'utf8').trim().split('\n')).toHaveLength(1)
})
it.each([
  'DELETE FROM t LIMIT 1', 'SELECT * FROM t', 'SELECT * FROM t LIMIT 500', 'SELECT 1 LIMIT 1; DROP TABLE t',
  "SELECT * FROM t INTO OUTFILE '/tmp/x' LIMIT 1", 'SELECT * FROM t FOR UPDATE LIMIT 1', 'SELECT SLEEP(100) LIMIT 1',
  'WITH a AS (SELECT 1) SELECT * FROM a', 'SET @x = 1', 'SELECT id FROM provider_credentials LIMIT 1', 'SELECT * FROM agents_secrets LIMIT 1',
  'DESCRIBE api_keys', 'SELECT id FROM `user_password_credentials` LIMIT 1', 'SELECT p.id FROM t JOIN sandbase.oauth_tokens p LIMIT 1', '/* SELECT */ UPDATE t SET a = 1 LIMIT 1', 'x'.repeat(4001),
])('refuses db %s before connecting', async query => {
  dbConfig()
  expect(await run(['db', '--env', 'prod', '--query', query])).toMatchObject({ code: 2, stderr: expect.stringMatching(/^refused:/) })
  expect(() => readFileSync(join(root, 'forward.json'))).toThrow()
})
it('refuses a malformed monitor region without a request', async () => {
  monitorConfig(await serve({ Response: { RequestId: 'm4' } }))
  const result = await run(['monitor', '--env', 'prod', '--action', 'DescribeBaseMetrics', '--params', '{"Namespace":"QCE/CDB"}',
    '--region', 'evil.example.com'])
  expect(result).toMatchObject({ code: 2, stderr: expect.stringMatching(/^refused: region/) })
  expect(requests).toHaveLength(0)
})
it('reports a Cloud Monitor error without the secret', async () => {
  monitorConfig(await serve({ Response: { RequestId: 'm5', Error: { Code: 'AuthFailure.UnauthorizedOperation',
    Message: `denied for ${SECRET_ID} ${SECRET_KEY}` } } }))
  const result = await run(['monitor', '--env', 'prod', '--action', 'DescribeBaseMetrics', '--params', '{"Namespace":"QCE/CDB"}'])
  expect(result.code).toBe(1)
  expect(JSON.parse(result.stdout)).toEqual({ error: { code: 'AuthFailure.UnauthorizedOperation', message: 'denied for *** ***' },
    requestId: 'm5' })
  expect(requests[0]!.headers['x-tc-region']).toBe('na-ashburn')
  expect(result.stdout + result.stderr).not.toContain(SECRET_KEY)
})

const matrix = { status: 'success', data: { resultType: 'matrix', result: [{ metric: { provider: 'a' }, values: [[1762800000, '1']] }] } }
it('runs a range query through PROM_URL with Basic auth and a raised step', async () => {
  const url = await serve(matrix)
  config('prod', [`PROM_URL=${url}/prom/`, 'PROM_USER=1250000000', `PROM_TOKEN=${PROM_TOKEN}`])
  const result = await run(['prom', '--env', 'prod', 'range', '--query', 'sum(rate(x[5m])) by (provider)', '--from', '1762700000000',
    '--to', '1762786400000', '--step', '15'])
  expect(result.code).toBe(0)
  const parsed = new URL(requests[0]!.url!, 'http://h')
  expect(requests[0]!.method).toBe('GET')
  expect(parsed.pathname).toBe('/prom/api/v1/query_range')
  expect(Object.fromEntries(parsed.searchParams)).toEqual({ query: 'sum(rate(x[5m])) by (provider)', start: '1762700000',
    end: '1762786400', step: '79' })
  expect(requests[0]!.headers.authorization).toBe(`Basic ${Buffer.from(`1250000000:${PROM_TOKEN}`).toString('base64')}`)
  expect(JSON.parse(result.stdout)).toEqual({ status: 'success', step: 79, resultType: 'matrix', result: matrix.data.result })
  expect(result.stdout + result.stderr).not.toContain(PROM_TOKEN)
})
it('queries Prometheus through the Grafana datasource proxy with the bearer token', async () => {
  const url = await serve({ status: 'success', data: ['provider', 'model'] })
  config('prod', [`GRAFANA_BASE_URL=${url}`, `GRAFANA_TOKEN=${GRAFANA_TOKEN}`, 'GRAFANA_PROM_UID=prom_1'])
  const result = await run(['prom', '--env', 'prod', 'labels', '--from', '-30m'])
  expect(result.code).toBe(0)
  expect(requests[0]!.method).toBe('GET')
  expect(new URL(requests[0]!.url!, 'http://h').pathname).toBe('/api/datasources/proxy/uid/prom_1/api/v1/labels')
  expect(requests[0]!.headers.authorization).toBe(`Bearer ${GRAFANA_TOKEN}`)
  expect(JSON.parse(result.stdout)).toEqual({ status: 'success', result: ['provider', 'model'] })
  expect(await run(['prom', '--env', 'prod', 'label-values', '--label', 'provider'])).toMatchObject({ code: 0 })
  expect(new URL(requests[1]!.url!, 'http://h').pathname).toBe('/api/datasources/proxy/uid/prom_1/api/v1/label/provider/values')
  expect(result.stdout + result.stderr).not.toContain(GRAFANA_TOKEN)
})
it('reaches back seven days for a range query by raising the step, and refuses a longer window', async () => {
  config('prod', [`PROM_URL=${await serve(matrix)}`, `PROM_TOKEN=${PROM_TOKEN}`])
  const week = await run(['prom', '--env', 'prod', 'range', '--query', 'up', '--from', '-7d', '--step', '60'])
  expect(week.code, week.stderr).toBe(0)
  expect(JSON.parse(week.stdout).step).toBe(550)
  const longer = await run(['prom', '--env', 'prod', 'range', '--query', 'up', '--from', '-8d'])
  expect(longer).toMatchObject({ code: 2, stderr: expect.stringContaining('at most 7 days') })
})
it('cuts series, then points, of a large matrix to fit the output limit', async () => {
  const series = (n: number, points: number) => Array.from({ length: n }, (_, index) => ({ metric: { provider: `p${index}` },
    values: Array.from({ length: points }, (_, t) => [1762800000 + t * 60, '12345.678']) }))
  config('prod', [`PROM_URL=${await serve({ status: 'success', data: { resultType: 'matrix', result: series(50, 1440) } })}`,
    `PROM_TOKEN=${PROM_TOKEN}`])
  const output = JSON.parse((await run(['prom', '--env', 'prod', 'range', '--query', 'up', '--from', '-24h'])).stdout)
  expect(output.truncated).toBe(true)
  expect(output.result.length).toBeLessThan(50)
  expect(output.result[0].values).toHaveLength(1440)
})
it.each([
  ['range', '--query', 'up', '--from', '-8d'], ['series', '--match', 'up', '--from', '-7h'], ['series'], ['query'],
  ['query', '--query', 'x'.repeat(4001)], ['label-values', '--label', 'bad-name'], ['label-values', '--label', '../x'],
  ['rules', '--query', 'up'], ['delete'], ['range', '--query', 'up', '--from', 'now', '--to', '-1h'],
])('refuses prom %s before any request', async (...args: string[]) => {
  config('prod', [`PROM_URL=${await serve(matrix)}`, `PROM_TOKEN=${PROM_TOKEN}`])
  const result = await run(['prom', '--env', 'prod', ...args])
  expect(result).toMatchObject({ code: 2, stderr: expect.stringMatching(/^refused:/) })
  expect(requests).toHaveLength(0)
  expect(result.stdout + result.stderr).not.toContain(PROM_TOKEN)
})
it('reports a Prometheus error answer with exit 1, and refuses plain HTTP to a non-loopback PROM_URL', async () => {
  config('prod', [`PROM_URL=${await serve({ status: 'error', errorType: 'bad_data', error: 'parse error' }, 400)}`, `PROM_TOKEN=${PROM_TOKEN}`])
  const result = await run(['prom', '--env', 'prod', 'query', '--query', 'up{'])
  expect(result.code).toBe(1)
  expect(JSON.parse(result.stdout)).toMatchObject({ status: 'error', errorType: 'bad_data', error: 'parse error' })
  config('prod', ['PROM_URL=http://prom.example.com', `PROM_TOKEN=${PROM_TOKEN}`])
  expect(await run(['prom', '--env', 'prod', 'alerts'])).toMatchObject({ code: 2, stderr: expect.stringContaining('PROM_URL may use http://') })
})
it('lists monitor and prom only for complete configurations', async () => {
  config('a', [`MONITOR_SECRET_ID=${SECRET_ID}`, `MONITOR_SECRET_KEY=${SECRET_KEY}`, 'MONITOR_REGION=na-ashburn',
    'PROM_URL=https://prom.example', `PROM_TOKEN=${PROM_TOKEN}`])
  config('b', ['GRAFANA_BASE_URL=https://grafana.example', `GRAFANA_TOKEN=${GRAFANA_TOKEN}`, 'GRAFANA_PROM_UID=prom_1'])
  config('c', [`MONITOR_SECRET_ID=${SECRET_ID}`, `MONITOR_SECRET_KEY=${SECRET_KEY}`, 'PROM_URL=https://prom.example',
    `CLS_SECRET_ID=${SECRET_ID}`, `CLS_SECRET_KEY=${SECRET_KEY}`, 'CLS_REGION=na-ashburn'])
  const result = await run(['envs'])
  expect(JSON.parse(result.stdout).envs).toEqual([expect.objectContaining({ name: 'a', tools: ['monitor', 'cdb', 'prom'] }),
    expect.objectContaining({ name: 'b', tools: ['grafana', 'prom'] }), expect.objectContaining({ name: 'c', tools: ['cls'], clsRegion: 'na-ashburn' })])
  for (const secret of [SECRET_ID, SECRET_KEY, GRAFANA_TOKEN, PROM_TOKEN]) expect(result.stdout + result.stderr).not.toContain(secret)
})

it('writes private ticket-local CLS receipts for distinct observations', async () => {
  const ticket = 'abcdef0123456789'
  const baseline = Date.now() - 600_000
  const worker = { ...process.env, DSH_ONCALL_CONFIG_DIR: join(root, 'config'), DSH_SUPERAGENT_DIR: root, DSH_SUPERAGENT_TICKET: ticket }
  function cli(file: string, ...args: string[]): Promise<{code: number; stdout: string; stderr: string}> {
    return new Promise(resolve => execFile('python3', [file, ...args], { env: worker, timeout: 10000 },
      (error, stdout, stderr) => resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr })))
  }
  const evidence = join(root, 'check.txt')
  writeFileSync(evidence, 'Verify the original route after release using the same log query and traffic.')
  const response = { Response: { ListOver: true, Results: [] as { Time: number; LogJson: string }[] } }
  const url = await serve(response)
  clsConfig(url)
  config('another', [`CLS_SECRET_ID=${SECRET_ID}`, `CLS_SECRET_KEY=${SECRET_KEY}`, 'CLS_REGION=ap-singapore', 'CLS_TOPIC_ID=topic-default', `CLS_ENDPOINT=${url}`])
  async function observe(statuses: number[], opts: { start?: number; env?: string; version?: string; path?: string; query?: string; complete?: boolean; width?: number } = {}) {
    const start = opts.start ?? baseline + 300_000
    response.Response.ListOver = opts.complete ?? true
    response.Response.Results = statuses.map((status, i) => ({ Time: start + i, LogJson: JSON.stringify({
      ...(opts.version === '' ? { request_uri: '/example', status_code: status }
        : { path: opts.path ?? '/example?private-data', version: opts.version ?? 'v2.0.1', status }), message: 'private response' }) }))
    const result = await cli(SCRIPT, 'cls', '--env', opts.env ?? 'prod', '--query', opts.query ?? 'private query', '--from', String(start), '--to', String(start + (opts.width ?? 60000)))
    expect(result.code, result.stderr).toBe(0)
    const id = JSON.parse(result.stdout).evidenceId
    expect(id).toMatch(/^ev-[a-f0-9]{24}$/)
    const file = join(root, '.oncall-evidence', id)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readFileSync(file, 'utf8')).not.toMatch(/private|topic-default|example|AKID|testsecret/)
    return id as string
  }
  const original = await observe([404], { start: baseline, version: 'v1.0.0' })
  expect(await observe([200])).not.toBe(original)

})

it('keeps paged slow logs partial even if individual rows are available', async () => {
  cdbConfig(await serve({ Response: { TotalCount: 3, Items: [{ SqlText: 'select private', QueryTime: 1 }] } }))
  expect(await observation(['cdb', '--env', 'prod', '--action', 'DescribeSlowLogData', '--params', slowLog()]))
    .toMatchObject({ status: 'partial', samples: 1, start: 1762800000000, end: 1762803600000 })
})

it('does not mistake a series with no finite values for samples', async () => {
  const url = await serve({ status: 'success', data: { resultType: 'vector', result: [{ value: [123, 'NaN'] }] } })
  config('prod', [`PROM_URL=${url}`, 'PROM_USER=1250000000', `PROM_TOKEN=${PROM_TOKEN}`])
  expect(await observation(['prom', '--env', 'prod', 'query', '--query', 'private']))
    .toMatchObject({ status: 'empty', samples: 0, series: 1, time: expect.any(Number) })
})

it.each([['error', 'failed'], ['success', 'empty']])('records Grafana proxy %s and its window', async (status, expected) => {
  grafanaConfig(await serve({ status, data: { resultType: 'matrix', result: [] } }))
  expect(await observation(['grafana', '--env', 'prod', '/api/datasources/proxy/uid/prom_1/api/v1/query_range',
    '--param', 'query=private', '--param', 'start=1762800000', '--param', 'end=1762803600'], status === 'error'))
    .toMatchObject({ status: expected, start: 1762800000000, end: 1762803600000 })
})

it('keeps aggregate CLS rows distinct from the raw events they describe', async () => {
  clsConfig(await serve({ Response: { ListOver: true, Analysis: true, AnalysisRecords: ['{"count":0}'] } }))
  expect(await observation(['cls', '--env', 'prod', '--query', 'private']))
    .toMatchObject({ status: 'partial', samples: 0, aggregateRows: 1 })
})

it('keeps the default silent and only nudges a worker once on an unchanged historical investigation', async () => {
  const url = await serve({ Response: { RequestId: 'private', ListOver: true, Results: [] } })
  clsConfig(url)
  const worker = { DSH_SUPERAGENT_DIR: root, DSH_SUPERAGENT_TICKET: 'abcdef123456' }
  const query = async (limit: number, purpose = 'investigate') => {
    const result = await run(['cls', '--env', 'prod', '--query', 'private-query', '--from', '1762700000000',
      '--to', '1762700060000', '--limit', String(limit), '--purpose', purpose], undefined, worker)
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toContain('private')
    const payload = JSON.parse(result.stdout)
    expect(payload.evidenceId).toMatch(/^ev-/)
    return payload.nextCheck
  }
  for (let i = 0; i < 3; i++) expect(await query(20)).toBeUndefined()
  config('prod', [`CLS_SECRET_ID=${SECRET_ID}`, `CLS_SECRET_KEY=${SECRET_KEY}`, 'CLS_REGION=ap-singapore',
    'CLS_TOPIC_ID=topic-default', `CLS_ENDPOINT=${url}`, 'REPEAT_HINTS=1'])
  expect(await query(21)).toBeUndefined()
  expect(await query(21)).toBeUndefined()
  expect(await query(21)).toContain('independent source')
  expect(await query(21)).toBeUndefined()
  expect(await query(21, 'release')).toBeUndefined()
  expect(await query(21)).toBeUndefined()
  expect(await query(21)).toBeUndefined()
  expect(requests).toHaveLength(10)
}, 20000)

it('offers a Prometheus investigation hint without replacing a result and tolerates unreadable history', async () => {
  const url = await serve(matrix)
  config('prod', [`PROM_URL=${url}`, 'PROM_USER=1250000000', `PROM_TOKEN=${PROM_TOKEN}`, 'REPEAT_HINTS=1'])
  const worker = { DSH_SUPERAGENT_DIR: root, DSH_SUPERAGENT_TICKET: 'abcdef123456' }
  const query = async (q: string) => {
    const result = await run(['prom', '--env', 'prod', 'range', '--query', q, '--from', '1762700000000',
      '--to', '1762700060000', '--purpose', 'investigate'], undefined, worker)
    expect(result.code, result.stderr).toBe(0)
    const payload = JSON.parse(result.stdout)
    expect(payload.result).toEqual(matrix.data.result)
    return payload.nextCheck
  }
  for (const q of ['a', 'b', 'a', 'b', 'a']) expect(await query(q)).toBeUndefined()
  expect(await query('b')).toContain('Three rounds')
  writeFileSync(join(root, '.oncall-evidence', 'ev-' + 'a'.repeat(24)), '{}')
  expect(await query('a')).toBeUndefined()
  expect(requests).toHaveLength(7)
}, 20000)
async function observation(args: string[], failed = false) {
  const result = await run(args, undefined, { DSH_SUPERAGENT_DIR: root, DSH_SUPERAGENT_TICKET: 'abcdef123456' })
  expect(result.code, result.stderr).toBe(failed ? 1 : 0)
  const output = JSON.parse(result.stdout)
  const id = failed ? output.failureId : output.evidenceId
  expect(id).toMatch(/^ev-[0-9a-f]{24}$/)
  const raw = readFileSync(join(root, '.oncall-evidence', id), 'utf8')
  expect(raw).not.toMatch(/private|testsecret|cdbro-test0001/)
  return JSON.parse(raw)
}

it.each([[[], 0, 'empty'], [[null, 0, 1], 2, 'observed']] as const)('counts only numerical Monitor samples in %j', async (values, samples, status) => {
  monitorConfig(await serve({ Response: { DataPoints: [{ Timestamps: values.map((_, i) => i), Values: values }] } }))
  expect(await observation(['monitor', '--env', 'prod', '--action', 'GetMonitorData', '--params', monitorData()]))
    .toMatchObject({ status, samples, start: Date.parse('2026-11-10T23:00:00Z'), end: Date.parse('2026-11-11T00:00:00Z') })
})
