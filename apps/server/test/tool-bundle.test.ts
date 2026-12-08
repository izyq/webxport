import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { ToolSpec } from '@webxport/core'
import { buildApp, type AppHandle } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import { encryptString } from '../src/crypto.js'
import {
  MAX_BUNDLE_BYTES,
  MAX_BUNDLE_TOOLS,
  MAX_BUNDLE_VARIABLES,
} from '../src/tool-bundle.js'

process.env.WEBXPORT_LOG_LEVEL = 'silent'

const FIXTURE_TOKEN = 'fixture-token'
const AUTH = `Bearer ${FIXTURE_TOKEN}`

interface Fixture {
  readonly server: ReturnType<typeof createServer>
  readonly base: string
  readonly callCount: () => number
}

interface TestApp {
  readonly handle: AppHandle
  readonly base: string
  readonly cookie: string
  readonly config: ServerConfig
  readonly dataDir: string
}

async function getFreePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('无法分配端口')
  const port = address.port
  server.close()
  await once(server, 'close')
  return port
}

async function startFixture(): Promise<Fixture> {
  let calls = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    calls += 1
    const url = new URL(request.url ?? '/', 'http://fixture.local')
    if (url.pathname === '/items') {
      if (request.headers.authorization !== AUTH) {
        response.writeHead(401, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'bad token' }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          status: url.searchParams.get('status'),
          items: [{ id: 'o1' }, { id: 'o2' }],
        }),
      )
      return
    }
    if (url.pathname === '/export') {
      response.writeHead(200, {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="report.csv"',
      })
      response.end('id,total\no1,10\no2,20\n')
      return
    }
    response.writeHead(404, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ error: 'not found' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fixture 未绑定端口')
  return {
    server,
    base: `http://127.0.0.1:${address.port}`,
    callCount: () => calls,
  }
}

async function startTestApp(): Promise<TestApp> {
  const port = await getFreePort()
  const dataDir = mkdtempSync(path.join(tmpdir(), 'webxport-bundle-'))
  const config: ServerConfig = {
    host: '127.0.0.1',
    port,
    dataDir,
    publicUrl: `http://127.0.0.1:${port}`,
    masterKey: randomBytes(32),
    adminEmail: 'admin@test.local',
    adminPassword: 'test-password-123',
    recordingRetentionDays: 30,
    runRetentionDays: 90,
    webDistDir: null,
  }
  const handle = await buildApp(config)
  await handle.app.listen({ host: config.host, port: config.port })
  const base = `http://127.0.0.1:${port}`
  const login = await jsonCall(base, '', '/api/auth/login', 'POST', {
    email: config.adminEmail,
    password: config.adminPassword,
  })
  assert.equal(login.status, 200)
  assert.notEqual(login.cookie, '')
  return { handle, base, cookie: login.cookie, config, dataDir }
}

async function stopTestApp(app: TestApp): Promise<void> {
  await app.handle.close()
  rmSync(app.dataDir, { recursive: true, force: true })
}

async function closeFixture(fixture: Fixture): Promise<void> {
  fixture.server.closeAllConnections()
  fixture.server.close()
  await once(fixture.server, 'close')
}

interface JsonResponse {
  readonly status: number
  readonly body: unknown
  readonly cookie: string
}

async function jsonCall(
  base: string,
  cookie: string,
  pathname: string,
  method: string,
  body: unknown,
): Promise<JsonResponse> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (cookie !== '') headers.Cookie = cookie
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const setCookie = response.headers.get('set-cookie')
  const text = await response.text()
  return {
    status: response.status,
    body: text === '' ? null : (JSON.parse(text) as unknown),
    cookie: setCookie === null ? cookie : (setCookie.split(';')[0] ?? cookie),
  }
}

async function createEnvironment(
  app: TestApp,
  name: string,
  startUrl: string,
): Promise<{ id: string; apiSegment: string }> {
  const response = await jsonCall(app.base, app.cookie, '/api/environments', 'POST', {
    name,
    startUrl,
  })
  assert.equal(response.status, 200, JSON.stringify(response.body))
  return (response.body as { environment: { id: string; apiSegment: string } }).environment
}

async function putVars(
  app: TestApp,
  environmentId: string,
  vars: readonly { name: string; value: string }[],
): Promise<void> {
  const response = await jsonCall(
    app.base,
    app.cookie,
    `/api/environments/${environmentId}/vars`,
    'PUT',
    { vars },
  )
  assert.equal(response.status, 200, JSON.stringify(response.body))
}

function portable(spec: ToolSpec): Record<string, unknown> {
  const { environmentId: _environmentId, ...rest } = spec
  return rest as Record<string, unknown>
}

function envOnlySpec(target: string, envNames: readonly string[]): ToolSpec {
  const query = envNames.map((name, index) => `v${index}={{ env.${name} }}`).join('&')
  return {
    version: 1,
    environmentId: 'ignored',
    timeoutMs: 10_000,
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    steps: [
      {
        kind: 'http',
        id: 'step1',
        request: {
          method: 'GET',
          url: `${target}/items?${query}`,
          headers: [],
          body: null,
        },
        extract: {},
      },
    ],
    output: { kind: 'json', fromStep: 'step1', jsonPath: '$', maxBytes: 100_000 },
  }
}

function callableSpec(target: string): ToolSpec {
  return {
    version: 1,
    environmentId: 'ignored',
    timeoutMs: 10_000,
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', description: '订单状态' } },
      required: ['status'],
      additionalProperties: false,
    },
    steps: [
      {
        kind: 'http',
        id: 'step1',
        request: {
          method: 'GET',
          url: `${target}/items?status={{ inputs.status }}`,
          headers: [['Authorization', `Bearer {{ env.API_TOKEN }}`]],
          body: null,
        },
        extract: {},
      },
    ],
    output: { kind: 'json', fromStep: 'step1', jsonPath: '$', maxBytes: 100_000 },
  }
}

function callableSpecWithNote(target: string): ToolSpec {
  const spec = callableSpec(target)
  return {
    ...spec,
    inputSchema: {
      ...spec.inputSchema,
      properties: {
        ...spec.inputSchema.properties,
        note: { type: 'string', description: '备注' },
      },
    },
  }
}

function directSpec(
  url: string,
  scripts: { readonly pre?: string; readonly post?: string } | null,
): ToolSpec {
  const scriptsField =
    scripts === null
      ? {}
      : {
          scripts: {
            ...(scripts.pre === undefined ? {} : { pre: { code: scripts.pre } }),
            ...(scripts.post === undefined ? {} : { post: { code: scripts.post } }),
          },
        }
  return {
    version: 3,
    environmentId: 'ignored',
    timeoutMs: 10_000,
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    steps: [
      {
        kind: 'http',
        id: 'step1',
        request: { method: 'GET', url, headers: [], body: null },
        extract: {},
        ...scriptsField,
      },
    ],
    output: { kind: 'json', fromStep: 'step1', jsonPath: '$', maxBytes: 100_000 },
  }
}

function richSpec(environmentId: string, target: string, timeoutMs: number): ToolSpec {
  return {
    version: 3,
    environmentId,
    timeoutMs,
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', description: '订单状态' } },
      required: ['status'],
      additionalProperties: false,
    },
    steps: [
      {
        kind: 'http',
        id: 'step1',
        sourceExchangeId: 'exchange-1',
        request: {
          method: 'GET',
          url: {
            kind: 'structured',
            base: `${target}/items`,
            query: [{ name: 'status', value: '{{ inputs.status }}', codecs: [] }],
          },
          headers: [['Authorization', 'Bearer {{ env.API_TOKEN }}']],
          body: null,
        },
        extract: { itemId: { from: 'body', jsonPath: '$.items[0].id' } },
        scripts: {
          pre: { code: 'const ready = true' },
          post: { code: 'const done = ready' },
        },
      },
      {
        kind: 'poll',
        id: 'wait',
        sourceStepId: 'step1',
        until: { path: '$.status', equals: 'paid' },
        intervalMs: 100,
        timeoutMs: 10_000,
      },
      {
        kind: 'http',
        id: 'step2',
        sourceExchangeId: 'exchange-2',
        request: {
          method: 'POST',
          url: `${target}/export`,
          headers: [
            ['Authorization', 'Bearer {{ env.API_TOKEN }}'],
            ['Content-Type', 'application/json'],
          ],
          body: {
            kind: 'encoded',
            contentType: 'text/plain',
            codecs: ['base64'],
            payloadKind: 'text',
            value: '{{ steps.step1.itemId }}',
          },
        },
        extract: {},
      },
    ],
    output: { kind: 'artifact', fromStep: 'step2', filename: 'report.csv' },
  }
}

interface BundleToolInput {
  readonly name?: string
  readonly slug: string
  readonly apiSegment?: string
  readonly status?: 'draft' | 'enabled' | 'disabled'
  readonly publishedSpec?: unknown
  readonly draftSpec?: unknown
}

function bundleTool(input: BundleToolInput): Record<string, unknown> {
  return {
    name: input.name ?? input.slug,
    description: '',
    slug: input.slug,
    apiSegment: input.apiSegment ?? input.slug,
    sourceStatus: input.status ?? 'draft',
    publishedSpec: input.publishedSpec ?? null,
    draftSpec: input.draftSpec ?? null,
  }
}

function bundle(
  startUrl: string,
  variables: readonly { name: string; value: string }[],
  tools: readonly Record<string, unknown>[],
): Record<string, unknown> {
  return {
    format: 'webxport-capability-bundle',
    formatVersion: 1,
    environment: { name: '源环境', startUrl, apiSegment: 'sourceenv' },
    variables,
    tools,
  }
}

async function preview(
  app: TestApp,
  inputBundle: unknown,
  target: unknown,
): Promise<JsonResponse> {
  return jsonCall(app.base, app.cookie, '/api/tool-bundles/import/preview', 'POST', {
    bundle: inputBundle,
    target,
  })
}

async function confirm(
  app: TestApp,
  inputBundle: unknown,
  target: unknown,
  previewBody: { previewToken: string },
  choices: unknown,
  idempotencyKey: string,
): Promise<JsonResponse> {
  return jsonCall(app.base, app.cookie, '/api/tool-bundles/import/confirm', 'POST', {
    bundle: inputBundle,
    target,
    choices,
    previewToken: previewBody.previewToken,
    idempotencyKey,
  })
}

test('工具包导出：形状、敏感字段排除与附件响应', { timeout: 60_000 }, async () => {
  const fixture = await startFixture()
  const app = await startTestApp()
  try {
    const environment = await createEnvironment(app, '导出环境', fixture.base)
    await putVars(app, environment.id, [
      { name: 'API_TOKEN', value: FIXTURE_TOKEN },
      { name: 'EXTRA_SECRET', value: 'extra-secret-value' },
    ])
    const created = await jsonCall(app.base, app.cookie, '/api/tools', 'POST', {
      environmentId: environment.id,
      name: '导出工具',
      slug: 'export_tool',
    })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const toolId = (created.body as { tool: { tool: { id: string } } }).tool.tool.id
    const firstSpec = richSpec(environment.id, fixture.base, 10_000)
    const saved = await jsonCall(app.base, app.cookie, `/api/tools/${toolId}`, 'PUT', {
      draftSpec: firstSpec,
    })
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    const published = await jsonCall(
      app.base,
      app.cookie,
      `/api/tools/${toolId}/publish`,
      'POST',
      {},
    )
    assert.equal(published.status, 200, JSON.stringify(published.body))
    const draftSpec = richSpec(environment.id, fixture.base, 20_000)
    const draftSaved = await jsonCall(app.base, app.cookie, `/api/tools/${toolId}`, 'PUT', {
      draftSpec,
    })
    assert.equal(draftSaved.status, 200, JSON.stringify(draftSaved.body))

    const response = await fetch(`${app.base}/api/tool-bundles/export`, {
      method: 'POST',
      headers: { Cookie: app.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ environmentId: environment.id, toolIds: [toolId] }),
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/)
    assert.match(
      response.headers.get('content-disposition') ?? '',
      /^attachment; filename="webxport-.+\.webxport\.json"$/,
    )
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const text = await response.text()
    const exported = JSON.parse(text) as {
      format: string
      formatVersion: number
      containsSecrets?: unknown
      environment: { name: string; startUrl: string; apiSegment: string }
      variables: { name: string; value: string }[]
      tools: {
        slug: string
        sourceStatus: string
        publishedSpec: Record<string, unknown> | null
        draftSpec: Record<string, unknown> | null
      }[]
    }
    assert.equal(exported.format, 'webxport-capability-bundle')
    assert.equal(exported.formatVersion, 1)
    assert.equal(exported.containsSecrets, undefined)
    assert.deepEqual(exported.environment, {
      name: '导出环境',
      startUrl: fixture.base,
      apiSegment: environment.apiSegment,
    })
    assert.deepEqual(exported.variables, [
      { name: 'API_TOKEN', value: FIXTURE_TOKEN },
      { name: 'EXTRA_SECRET', value: 'extra-secret-value' },
    ])
    assert.equal(exported.tools.length, 1)
    const exportedTool = exported.tools[0]
    assert.ok(exportedTool !== undefined)
    assert.equal(exportedTool.slug, 'export_tool')
    assert.equal(exportedTool.sourceStatus, 'enabled')
    assert.equal(Object.hasOwn(exportedTool, 'status'), false)
    const publishedSpec = exportedTool.publishedSpec
    const exportedDraft = exportedTool.draftSpec
    assert.ok(publishedSpec !== null)
    assert.ok(exportedDraft !== null)
    assert.equal(publishedSpec.version, 3)
    assert.equal(publishedSpec.timeoutMs, 10_000)
    assert.equal(exportedDraft.timeoutMs, 20_000)
    for (const spec of [publishedSpec, exportedDraft]) {
      assert.equal(Object.hasOwn(spec, 'environmentId'), false)
      const steps = spec.steps as Record<string, unknown>[]
      assert.equal(steps.length, 3)
      assert.equal(steps.some((step) => Object.hasOwn(step, 'sourceExchangeId')), false)
      assert.equal(JSON.stringify(spec).includes('sourceExchangeId'), false)
      assert.deepEqual((steps[0] as { scripts?: unknown }).scripts, {
        pre: { code: 'const ready = true' },
        post: { code: 'const done = ready' },
      })
      assert.equal((steps[1] as { kind: string }).kind, 'poll')
      assert.equal((steps[2] as { request: { body: { kind: string } } }).request.body.kind, 'encoded')
      assert.equal((spec.output as { kind: string }).kind, 'artifact')
    }
    assert.equal(text.includes('environmentId'), false)
    for (const forbidden of [
      'containsSecrets',
      'password_hash',
      'token_hash',
      'key_hash',
      'currentVersionId',
      'session',
      'apiKey',
    ]) {
      assert.equal(text.includes(forbidden), false, `导出包不应包含 ${forbidden}`)
    }
  } finally {
    await stopTestApp(app)
    await closeFixture(fixture)
  }
})

test('导入已有环境：变量新增/沿用/覆盖/跳过与直接引用警告', { timeout: 60_000 }, async () => {
  const fixture = await startFixture()
  const app = await startTestApp()
  try {
    const target = await createEnvironment(app, '目标环境', fixture.base)
    await putVars(app, target.id, [
      { name: 'TOKEN', value: 'old-token' },
      { name: 'OVERRIDE_ME', value: 'old-value' },
    ])
    const draftSpec = portable(envOnlySpec(fixture.base, ['TOKEN', 'ADDED', 'SKIPPED']))
    const inputBundle = bundle(
      fixture.base,
      [
        { name: 'TOKEN', value: 'new-token' },
        { name: 'ADDED', value: 'added-value' },
        { name: 'OVERRIDE_ME', value: 'new-value' },
        { name: 'SKIPPED', value: 'skipped-value' },
      ],
      [
        bundleTool({
          name: '引用跳过变量',
          slug: 'ref_skip',
          apiSegment: 'ref_skip',
          draftSpec,
        }),
      ],
    )

    const previewResponse = await preview(app, inputBundle, {
      mode: 'existing',
      environmentId: target.id,
    })
    assert.equal(previewResponse.status, 200, JSON.stringify(previewResponse.body))
    const previewBody = previewResponse.body as {
      preview: {
        previewToken: string
        domains: string[]
        variables: { name: string; action: string; existsInTarget: boolean }[]
        tools: { sourceSlug: string; finalSlug: string; apiPath: string; action: string }[]
        warnings: string[]
      }
    }
    const varsByName = new Map(previewBody.preview.variables.map((item) => [item.name, item]))
    assert.equal(varsByName.get('TOKEN')?.action, 'keep')
    assert.equal(varsByName.get('TOKEN')?.existsInTarget, true)
    assert.equal(varsByName.get('ADDED')?.action, 'create')
    assert.equal(varsByName.get('OVERRIDE_ME')?.action, 'keep')
    assert.equal(varsByName.get('SKIPPED')?.action, 'create')
    assert.ok(previewBody.preview.domains.includes(new URL(fixture.base).host))
    const previewText = JSON.stringify(previewBody)
    for (const secret of ['old-token', 'new-token', 'added-value', 'new-value', 'skipped-value', 'old-value']) {
      assert.equal(previewText.includes(secret), false, `预览不应返回变量值 ${secret}`)
    }

    const skippedPreview = await jsonCall(
      app.base,
      app.cookie,
      '/api/tool-bundles/import/preview',
      'POST',
      {
        bundle: inputBundle,
        target: { mode: 'existing', environmentId: target.id },
        choices: {
          variables: [
            { name: 'TOKEN', action: 'keep' },
            { name: 'ADDED', action: 'create' },
            { name: 'OVERRIDE_ME', action: 'override' },
            { name: 'SKIPPED', action: 'skip' },
          ],
          tools: [{ slug: 'ref_skip', action: 'create' }],
        },
      },
    )
    assert.equal(skippedPreview.status, 200, JSON.stringify(skippedPreview.body))
    const skippedPreviewBody = skippedPreview.body as {
      preview: { warnings: string[]; variables: { name: string; action: string }[] }
    }
    assert.equal(
      skippedPreviewBody.preview.variables.find((item) => item.name === 'SKIPPED')?.action,
      'skip',
    )
    assert.ok(
      skippedPreviewBody.preview.warnings.some(
        (warning) =>
          warning.includes('SKIPPED') &&
          warning.includes('引用跳过变量') &&
          warning.includes('step1') &&
          warning.includes('直接引用'),
      ),
      JSON.stringify(skippedPreviewBody.preview.warnings),
    )

    const confirmResponse = await confirm(
      app,
      inputBundle,
      { mode: 'existing', environmentId: target.id },
      previewBody.preview,
      {
        variables: [
          { name: 'TOKEN', action: 'keep' },
          { name: 'ADDED', action: 'create' },
          { name: 'OVERRIDE_ME', action: 'override' },
          { name: 'SKIPPED', action: 'skip' },
        ],
        tools: [{ slug: 'ref_skip', action: 'create' }],
      },
      'existing-vars-key',
    )
    assert.equal(confirmResponse.status, 200, JSON.stringify(confirmResponse.body))
    const result = (confirmResponse.body as { result: { warnings: string[]; tools: { id: string }[] } })
      .result
    assert.ok(
      result.warnings.some(
        (warning) =>
          warning.includes('SKIPPED') &&
          warning.includes('引用跳过变量') &&
          warning.includes('step1') &&
          warning.includes('直接引用'),
      ),
      JSON.stringify(result.warnings),
    )

    const varsAfter = await jsonCall(
      app.base,
      app.cookie,
      `/api/environments/${target.id}/vars`,
      'GET',
      undefined,
    )
    const values = new Map(
      (varsAfter.body as { vars: { name: string; value: string }[] }).vars.map((item) => [
        item.name,
        item.value,
      ]),
    )
    assert.equal(values.get('TOKEN'), 'old-token')
    assert.equal(values.get('ADDED'), 'added-value')
    assert.equal(values.get('OVERRIDE_ME'), 'new-value')
    assert.equal(values.has('SKIPPED'), false)

    const toolId = result.tools[0]?.id
    assert.ok(typeof toolId === 'string')
    const detail = await jsonCall(app.base, app.cookie, `/api/tools/${toolId}`, 'GET', undefined)
    assert.equal(detail.status, 200)
    const detailBody = detail.body as {
      tool: { status: string; environmentId: string }
      draftSpec: ToolSpec | null
      publishedSpec: ToolSpec | null
    }
    assert.equal(detailBody.tool.status, 'draft')
    assert.equal(detailBody.tool.environmentId, target.id)
    assert.equal(detailBody.publishedSpec, null)
    assert.equal(detailBody.draftSpec?.environmentId, target.id)
  } finally {
    await stopTestApp(app)
    await closeFixture(fixture)
  }
})

test('导入状态还原：启用、停用、草稿与发布版/草稿独立', { timeout: 60_000 }, async () => {
  const fixture = await startFixture()
  const app = await startTestApp()
  try {
    const target = await createEnvironment(app, '状态目标', fixture.base)
    await putVars(app, target.id, [{ name: 'API_TOKEN', value: FIXTURE_TOKEN }])
    const published = portable(callableSpec(fixture.base))
    const publishedWithTimeout = portable({ ...callableSpec(fixture.base), timeoutMs: 15_000 })
    const draft = portable({ ...callableSpec(fixture.base), timeoutMs: 20_000 })
    const inputBundle = bundle(
      fixture.base,
      [{ name: 'API_TOKEN', value: FIXTURE_TOKEN }],
      [
        bundleTool({
          name: '启用工具',
          slug: 'enabled_tool',
          status: 'enabled',
          publishedSpec: published,
          draftSpec: draft,
        }),
        bundleTool({
          name: '停用有版本',
          slug: 'disabled_versioned',
          status: 'disabled',
          publishedSpec: publishedWithTimeout,
          draftSpec: draft,
        }),
        bundleTool({
          name: '停用无版本',
          slug: 'disabled_plain',
          status: 'disabled',
          publishedSpec: null,
          draftSpec: draft,
        }),
        bundleTool({
          name: '草稿工具',
          slug: 'draft_only',
          status: 'draft',
          publishedSpec: null,
          draftSpec: draft,
        }),
      ],
    )

    const previewResponse = await preview(app, inputBundle, {
      mode: 'existing',
      environmentId: target.id,
    })
    assert.equal(previewResponse.status, 200, JSON.stringify(previewResponse.body))
    const previewBody = previewResponse.body as {
      preview: {
        previewToken: string
        tools: { sourceSlug: string; finalSlug: string; enabled: boolean; hasPublishedSpec: boolean }[]
      }
    }
    const previewTools = new Map(previewBody.preview.tools.map((tool) => [tool.sourceSlug, tool]))
    assert.equal(previewTools.get('enabled_tool')?.enabled, true)
    assert.equal(previewTools.get('disabled_versioned')?.enabled, false)
    assert.equal(previewTools.get('disabled_versioned')?.hasPublishedSpec, true)
    assert.equal(previewTools.get('disabled_plain')?.hasPublishedSpec, false)
    assert.equal(previewTools.get('draft_only')?.hasPublishedSpec, false)

    const confirmResponse = await confirm(
      app,
      inputBundle,
      { mode: 'existing', environmentId: target.id },
      previewBody.preview,
      {
        variables: [{ name: 'API_TOKEN', action: 'keep' }],
        tools: previewBody.preview.tools.map((tool) => ({
          slug: tool.sourceSlug,
          action: 'create',
        })),
      },
      'status-restore-key',
    )
    assert.equal(confirmResponse.status, 200, JSON.stringify(confirmResponse.body))

    const db = app.handle.db
    for (const [slug, expectedStatus, expectedVersions] of [
      ['enabled_tool', 'enabled', 1],
      ['disabled_versioned', 'disabled', 1],
      ['disabled_plain', 'disabled', 0],
      ['draft_only', 'draft', 0],
    ] as const) {
      const row = db
        .prepare('SELECT id, status, current_version_id, draft_spec FROM tools WHERE slug = ?')
        .get(slug) as
        | { id: string; status: string; current_version_id: string | null; draft_spec: string | null }
        | undefined
      assert.ok(row !== undefined, `缺少工具 ${slug}`)
      assert.equal(row.status, expectedStatus)
      const versionCount = (
        db.prepare('SELECT COUNT(*) AS count FROM tool_versions WHERE tool_id = ?').get(row.id) as {
          count: number
        }
      ).count
      assert.equal(versionCount, expectedVersions)
      if (expectedVersions === 1) {
        assert.notEqual(row.current_version_id, null)
        const version = db
          .prepare('SELECT spec FROM tool_versions WHERE id = ?')
          .get(row.current_version_id as string) as { spec: string }
        const versionSpec = JSON.parse(version.spec) as ToolSpec
        assert.equal(versionSpec.environmentId, target.id)
      } else {
        assert.equal(row.current_version_id, null)
      }
      assert.ok(row.draft_spec !== null)
      assert.equal((JSON.parse(row.draft_spec) as ToolSpec).timeoutMs, 20_000)
    }

    const enabledDetail = await jsonCall(
      app.base,
      app.cookie,
      `/api/tools/${encodeURIComponent((app.handle.db.prepare("SELECT id FROM tools WHERE slug = 'enabled_tool'").get() as { id: string }).id)}`,
      'GET',
      undefined,
    )
    assert.equal(enabledDetail.status, 200)
    const enabledBody = enabledDetail.body as {
      publishedSpec: ToolSpec | null
      draftSpec: ToolSpec | null
    }
    assert.equal(enabledBody.publishedSpec?.timeoutMs, 10_000)
    assert.equal(enabledBody.draftSpec?.timeoutMs, 20_000)

    const invalidBundle = bundle(
      fixture.base,
      [{ name: 'API_TOKEN', value: FIXTURE_TOKEN }],
      [
        bundleTool({
          name: '无效启用',
          slug: 'invalid_enabled',
          status: 'enabled',
          publishedSpec: null,
          draftSpec: null,
        }),
      ],
    )
    const invalidPreview = await preview(app, invalidBundle, {
      mode: 'existing',
      environmentId: target.id,
    })
    assert.equal(invalidPreview.status, 400)
    assert.match(JSON.stringify(invalidPreview.body), /tools\[0\]\.sourceStatus/)

    const invalidDraft = bundle(
      fixture.base,
      [{ name: 'API_TOKEN', value: FIXTURE_TOKEN }],
      [
        bundleTool({
          name: '无效草稿',
          slug: 'invalid_draft',
          status: 'draft',
          publishedSpec: portable(callableSpec(fixture.base)),
          draftSpec: null,
        }),
      ],
    )
    const invalidDraftPreview = await preview(app, invalidDraft, {
      mode: 'existing',
      environmentId: target.id,
    })
    assert.equal(invalidDraftPreview.status, 400)
    assert.match(JSON.stringify(invalidDraftPreview.body), /tools\[0\]\.publishedSpec/)
  } finally {
    await stopTestApp(app)
    await closeFixture(fixture)
  }
})

test('导入冲突：slug-only、apiSegment-only、两者同时冲突', { timeout: 60_000 }, async () => {
  const fixture = await startFixture()
  const app = await startTestApp()
  try {
    const target = await createEnvironment(app, '冲突目标', fixture.base)
    for (const [name, slug, apiSegment] of [
      ['已有 Slug', 'slug_only', 'slug_only_seg'],
      ['已有段', 'segment_free', 'seg_only'],
      ['两者已有', 'both_slug', 'both_seg'],
      ['跳过冲突', 'skip_conflict', 'skip_conflict_seg'],
    ] as const) {
      const created = await jsonCall(app.base, app.cookie, '/api/tools', 'POST', {
        environmentId: target.id,
        name,
        slug,
        apiSegment,
      })
      assert.equal(created.status, 200, JSON.stringify(created.body))
    }

    const inputBundle = bundle(
      fixture.base,
      [],
      [
        bundleTool({ name: '仅 Slug 冲突', slug: 'slug_only', apiSegment: 'fresh_one' }),
        bundleTool({ name: '仅段冲突', slug: 'fresh_two', apiSegment: 'seg_only' }),
        bundleTool({ name: '两者冲突', slug: 'both_slug', apiSegment: 'both_seg' }),
        bundleTool({ name: '跳过冲突', slug: 'skip_conflict', apiSegment: 'skip_conflict_seg' }),
      ],
    )
    const previewResponse = await preview(app, inputBundle, {
      mode: 'existing',
      environmentId: target.id,
    })
    assert.equal(previewResponse.status, 200, JSON.stringify(previewResponse.body))
    const previewBody = previewResponse.body as {
      preview: {
        previewToken: string
        tools: {
          sourceSlug: string
          action: string
          finalSlug: string
          finalApiSegment: string
          apiPath: string
          conflicts: { slug: boolean; apiSegment: boolean }
        }[]
      }
    }
    const tools = new Map(previewBody.preview.tools.map((tool) => [tool.sourceSlug, tool]))
    const slugOnly = tools.get('slug_only')
    const segmentOnly = tools.get('fresh_two')
    const both = tools.get('both_slug')
    assert.deepEqual(slugOnly?.conflicts, { slug: true, apiSegment: false })
    assert.deepEqual(segmentOnly?.conflicts, { slug: false, apiSegment: true })
    assert.deepEqual(both?.conflicts, { slug: true, apiSegment: true })
    assert.equal(slugOnly?.action, 'copy')
    assert.equal(slugOnly?.finalSlug, 'slug_only_2')
    assert.equal(slugOnly?.finalApiSegment, 'fresh_one')
    assert.equal(segmentOnly?.finalSlug, 'fresh_two')
    assert.equal(segmentOnly?.finalApiSegment, 'seg_only_2')
    assert.equal(both?.finalSlug, 'both_slug_2')
    assert.equal(both?.finalApiSegment, 'both_seg_2')
    assert.equal(both?.apiPath, `/api/${target.apiSegment}/both_seg_2`)

    const confirmResponse = await confirm(
      app,
      inputBundle,
      { mode: 'existing', environmentId: target.id },
      previewBody.preview,
      {
        variables: [],
        tools: previewBody.preview.tools.map((tool) => ({
          slug: tool.sourceSlug,
          action: tool.sourceSlug === 'skip_conflict' ? 'skip' : 'copy',
        })),
      },
      'conflict-key',
    )
    assert.equal(confirmResponse.status, 200, JSON.stringify(confirmResponse.body))
    const result = (confirmResponse.body as {
      result: {
        tools: {
          sourceSlug: string
          status: string
          id: string | null
          mcpSlug: string | null
          apiSegment: string | null
          apiPath: string | null
        }[]
      }
    }).result
    const skipped = result.tools.find((item) => item.sourceSlug === 'skip_conflict')
    assert.equal(skipped?.status, 'skipped')
    assert.equal(skipped?.id, null)
    assert.equal(
      (
        app.handle.db
          .prepare("SELECT COUNT(*) AS count FROM tools WHERE slug = 'skip_conflict_2'")
          .get() as { count: number }
      ).count,
      0,
    )
    for (const item of result.tools) {
      if (item.status === 'skipped') continue
      const previewTool = tools.get(item.sourceSlug)
      assert.ok(previewTool !== undefined)
      assert.ok(item.mcpSlug !== null)
      assert.equal(item.mcpSlug, previewTool.finalSlug)
      assert.equal(item.apiSegment, previewTool.finalApiSegment)
      assert.equal(item.apiPath, previewTool.apiPath)
      const row = app.handle.db
        .prepare('SELECT slug, api_segment FROM tools WHERE slug = ?')
        .get(item.mcpSlug) as { slug: string; api_segment: string } | undefined
      assert.ok(row !== undefined)
      assert.equal(row.api_segment, item.apiSegment)
    }
  } finally {
    await stopTestApp(app)
    await closeFixture(fixture)
  }
})

test('包内重复：变量名、工具 slug、工具 apiSegment 定位到数组路径', { timeout: 30_000 }, async () => {
  const app = await startTestApp()
  try {
    const target = await createEnvironment(app, '重复目标', 'http://example.test')
    const tool = bundleTool({ slug: 'dup_tool', apiSegment: 'dup_seg' })
    const inputBundle = bundle(
      'http://example.test',
      [
        { name: 'DUP', value: 'a' },
        { name: 'DUP', value: 'b' },
      ],
      [tool, { ...tool }],
    )
    const response = await preview(app, inputBundle, {
      mode: 'existing',
      environmentId: target.id,
    })
    assert.equal(response.status, 400)
    const message = JSON.stringify(response.body)
    assert.match(message, /variables\[1\]\.name/)
    assert.match(message, /tools\[1\]\.slug/)
    assert.match(message, /tools\[1\]\.apiSegment/)
  } finally {
    await stopTestApp(app)
  }
})

test('新建环境导入：名称调整、路径段生成、导入后 MCP 与业务 API 可调用', { timeout: 60_000 }, async () => {
  const fixture = await startFixture()
  const app = await startTestApp()
  let client: Client | null = null
  try {
    // 占住包内首选环境段，验证冲突时生成并预览最终段。
    const decoy = await createEnvironment(app, 'sourceenv', fixture.base)
    assert.equal(decoy.apiSegment, 'sourceenv')

    const inputBundle = bundle(
      fixture.base,
      [{ name: 'API_TOKEN', value: FIXTURE_TOKEN }],
      [
        bundleTool({
          name: '导入查询',
          slug: 'imported_api',
          apiSegment: 'imported_api',
          status: 'enabled',
          publishedSpec: portable(callableSpec(fixture.base)),
          draftSpec: portable(callableSpecWithNote(fixture.base)),
        }),
      ],
    )
    const callsBeforeImport = fixture.callCount()
    const previewResponse = await preview(app, inputBundle, {
      mode: 'new',
      name: '导入的新环境',
    })
    assert.equal(previewResponse.status, 200, JSON.stringify(previewResponse.body))
    const previewBody = previewResponse.body as {
      preview: {
        previewToken: string
        target: {
          name: string
          startUrl: string
          apiSegment: string
          apiSegmentSource: string
          environmentExists: boolean
        }
        tools: { sourceSlug: string; finalSlug: string; apiPath: string }[]
      }
    }
    assert.equal(previewBody.preview.target.name, '导入的新环境')
    assert.equal(previewBody.preview.target.startUrl, fixture.base)
    assert.equal(previewBody.preview.target.apiSegment, 'sourceenv2')
    assert.equal(previewBody.preview.target.apiSegmentSource, 'generated')
    assert.equal(previewBody.preview.target.environmentExists, false)
    const envCountBefore = (
      app.handle.db.prepare('SELECT COUNT(*) AS count FROM environments').get() as { count: number }
    ).count

    const confirmResponse = await confirm(
      app,
      inputBundle,
      { mode: 'new', name: '导入的新环境' },
      previewBody.preview,
      {
        variables: [{ name: 'API_TOKEN', action: 'create' }],
        tools: [{ slug: 'imported_api', action: 'create' }],
      },
      'new-env-key',
    )
    assert.equal(confirmResponse.status, 200, JSON.stringify(confirmResponse.body))
    assert.equal(fixture.callCount(), callsBeforeImport, '预览和确认不应发送业务请求或执行脚本')
    const result = (confirmResponse.body as {
      result: {
        environment: { id: string; name: string; apiSegment: string; created: boolean }
        tools: {
          id: string
          status: string
          mcpSlug: string
          apiPath: string
          apiUrl: string
          enabled: boolean
        }[]
      }
    }).result
    assert.equal(result.environment.created, true)
    assert.equal(result.environment.name, '导入的新环境')
    assert.equal(result.environment.apiSegment, 'sourceenv2')
    assert.equal(
      (app.handle.db.prepare('SELECT COUNT(*) AS count FROM environments').get() as { count: number })
        .count,
      envCountBefore + 1,
    )
    const imported = result.tools[0]
    assert.ok(imported !== undefined)
    assert.equal(imported.status, 'enabled')
    assert.equal(imported.enabled, true)
    assert.equal(imported.mcpSlug, 'imported_api')
    assert.equal(imported.apiPath, '/api/sourceenv2/imported_api')
    assert.equal(imported.apiUrl, `${app.config.publicUrl}/api/sourceenv2/imported_api`)

    const detail = await jsonCall(
      app.base,
      app.cookie,
      `/api/tools/${imported.id}`,
      'GET',
      undefined,
    )
    assert.equal(detail.status, 200)
    const detailBody = detail.body as {
      publishedSpec: ToolSpec
      draftSpec: ToolSpec
      environment: { name: string; startUrl: string; apiSegment: string }
    }
    assert.equal(detailBody.environment.name, '导入的新环境')
    assert.equal(detailBody.environment.startUrl, fixture.base)
    assert.equal(detailBody.environment.apiSegment, 'sourceenv2')
    assert.equal(Object.hasOwn(detailBody.publishedSpec.inputSchema.properties, 'note'), false)
    assert.equal(Object.hasOwn(detailBody.draftSpec.inputSchema.properties, 'note'), true)

    const keyResponse = await jsonCall(app.base, app.cookie, '/api/keys', 'POST', {
      name: 'bundle-call',
      scopes: ['mcp'],
    })
    assert.equal(keyResponse.status, 200, JSON.stringify(keyResponse.body))
    const apiKey = (keyResponse.body as { key: { token: string } }).key.token

    const transport = new StreamableHTTPClientTransport(new URL(`${app.base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
    })
    client = new Client({ name: 'bundle-test', version: '1.0.0' }, { capabilities: {} })
    await client.connect(transport)
    const listed = await client.listTools()
    assert.ok(listed.tools.some((tool) => tool.name === 'imported_api'))
    const callResult = await client.callTool({
      name: 'imported_api',
      arguments: { status: 'paid' },
    })
    assert.notEqual(callResult.isError, true, JSON.stringify(callResult.content))
    assert.deepEqual(callResult.structuredContent, {
      result: { status: 'paid', items: [{ id: 'o1' }, { id: 'o2' }] },
    })

    const business = await fetch(`${app.base}${imported.apiPath}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'paid' }),
    })
    assert.equal(business.status, 200, await business.clone().text())
    assert.deepEqual(await business.json(), {
      status: 'paid',
      items: [{ id: 'o1' }, { id: 'o2' }],
    })
    assert.equal(
      (app.handle.db.prepare('SELECT COUNT(*) AS count FROM api_keys').get() as { count: number })
        .count,
      1,
      '导入不应自动创建 API Key',
    )
  } finally {
    if (client !== null) await client.close().catch(() => undefined)
    await stopTestApp(app)
    await closeFixture(fixture)
  }
})

test('包格式严格：未知字段逐层拒绝，变量与工具数量在边界内允许、超出拒绝', { timeout: 60_000 }, async () => {
  const app = await startTestApp()
  try {
    const target = await createEnvironment(app, '严格目标', 'http://example.test')
    const baseTool = bundleTool({ slug: 'strict_tool', apiSegment: 'strict_seg' })
    const base = bundle('http://example.test', [{ name: 'STRICT_VAR', value: 'x' }], [baseTool])
    const firstTool = (base.tools as Record<string, unknown>[])[0]
    assert.ok(firstTool !== undefined)
    const cases = [
      {
        label: '顶层',
        value: { ...base, unexpectedTopLevel: true },
        path: '(bundle)',
      },
      {
        label: '环境',
        value: {
          ...base,
          environment: {
            ...(base.environment as Record<string, unknown>),
            unexpectedEnvironment: true,
          },
        },
        path: 'environment',
      },
      {
        label: '变量元素',
        value: {
          ...base,
          variables: [{ name: 'STRICT_VAR', value: 'x', unexpectedVariable: true }],
        },
        path: 'variables[0]',
      },
      {
        label: '工具元素',
        value: {
          ...base,
          tools: [{ ...firstTool, unexpectedTool: true }],
        },
        path: 'tools[0]',
      },
    ]
    for (const item of cases) {
      const response = await preview(app, item.value, {
        mode: 'existing',
        environmentId: target.id,
      })
      assert.equal(response.status, 400, `${item.label}: ${JSON.stringify(response.body)}`)
      const message = JSON.stringify(response.body)
      assert.match(message, /Unrecognized key/)
      assert.match(message, new RegExp(item.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    }

    const variablesAtLimit = Array.from({ length: MAX_BUNDLE_VARIABLES }, (_, index) => ({
      name: `LIMIT_VAR_${index}`,
      value: 'x',
    }))
    const toolsAtLimit = Array.from({ length: MAX_BUNDLE_TOOLS }, (_, index) =>
      bundleTool({ slug: `limit_tool_${index}`, apiSegment: `limit_seg_${index}` }),
    )
    const atLimit = await preview(
      app,
      bundle('http://example.test', variablesAtLimit, toolsAtLimit),
      { mode: 'existing', environmentId: target.id },
    )
    assert.equal(atLimit.status, 200, JSON.stringify(atLimit.body).slice(0, 500))
    const atLimitBody = atLimit.body as {
      preview: { variables: unknown[]; tools: unknown[] }
    }
    assert.equal(atLimitBody.preview.variables.length, MAX_BUNDLE_VARIABLES)
    assert.equal(atLimitBody.preview.tools.length, MAX_BUNDLE_TOOLS)

    const tooManyVariables = await preview(
      app,
      bundle(
        'http://example.test',
        [...variablesAtLimit, { name: 'LIMIT_VAR_OVER', value: 'x' }],
        [baseTool],
      ),
      { mode: 'existing', environmentId: target.id },
    )
    assert.equal(tooManyVariables.status, 400)
    assert.match(JSON.stringify(tooManyVariables.body), /variables/)
    assert.match(JSON.stringify(tooManyVariables.body), new RegExp(String(MAX_BUNDLE_VARIABLES)))

    const tooManyTools = await preview(
      app,
      bundle('http://example.test', [], [
        ...toolsAtLimit,
        bundleTool({ slug: 'limit_tool_over', apiSegment: 'limit_seg_over' }),
      ]),
      { mode: 'existing', environmentId: target.id },
    )
    assert.equal(tooManyTools.status, 400)
    assert.match(JSON.stringify(tooManyTools.body), /tools/)
    assert.match(JSON.stringify(tooManyTools.body), new RegExp(String(MAX_BUNDLE_TOOLS)))
  } finally {
    await stopTestApp(app)
  }
})

test('新建环境同名：预览提示冲突，展示名称不影响包内首选路径段', { timeout: 30_000 }, async () => {
  const app = await startTestApp()
  try {
    await createEnvironment(app, '源环境', 'http://example.test')
    const inputBundle = bundle(
      'http://example.test',
      [],
      [bundleTool({ slug: 'same_name_tool', apiSegment: 'same_name_seg' })],
    )

    const sameName = await preview(app, inputBundle, { mode: 'new', name: '源环境' })
    assert.equal(sameName.status, 200, JSON.stringify(sameName.body))
    const sameNameBody = sameName.body as {
      preview: {
        target: {
          nameConflict: boolean
          apiSegment: string
          apiSegmentSource: string
        }
        warnings: string[]
      }
    }
    assert.equal(sameNameBody.preview.target.nameConflict, true)
    assert.equal(sameNameBody.preview.target.apiSegment, 'sourceenv')
    assert.equal(sameNameBody.preview.target.apiSegmentSource, 'bundle')
    assert.match(sameNameBody.preview.warnings.join('\n'), /同名/)

    const renamed = await preview(app, inputBundle, { mode: 'new', name: '重命名后的目标' })
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body))
    const renamedBody = renamed.body as {
      preview: { target: { nameConflict: boolean; apiSegment: string; apiSegmentSource: string } }
    }
    assert.equal(renamedBody.preview.target.nameConflict, false)
    assert.equal(renamedBody.preview.target.apiSegment, 'sourceenv')
    assert.equal(renamedBody.preview.target.apiSegmentSource, 'bundle')
  } finally {
    await stopTestApp(app)
  }
})

test('10 MiB 边界：导入恰好允许、超出拒绝，导出同样受限', { timeout: 120_000 }, async () => {
  const app = await startTestApp()
  try {
    const target = await createEnvironment(app, '大小目标', 'http://example.test')

    const makeBundle = (bytes: number): Record<string, unknown> => {
      const base = bundle(
        'http://example.test',
        [{ name: 'BIG', value: '' }],
        [bundleTool({ slug: 'size_tool' })],
      )
      const baseBytes = Buffer.byteLength(JSON.stringify(base), 'utf8')
      const padding = bytes - baseBytes
      assert.ok(padding >= 0)
      const variables = (base.variables as { name: string; value: string }[])[0]
      assert.ok(variables !== undefined)
      variables.value = 'x'.repeat(padding)
      assert.equal(Buffer.byteLength(JSON.stringify(base), 'utf8'), bytes)
      return base
    }

    const exact = makeBundle(MAX_BUNDLE_BYTES)
    const atLimit = await preview(app, exact, { mode: 'existing', environmentId: target.id })
    assert.equal(atLimit.status, 200, JSON.stringify(atLimit.body).slice(0, 300))

    const over = makeBundle(MAX_BUNDLE_BYTES + 1)
    const rejected = await preview(app, over, { mode: 'existing', environmentId: target.id })
    assert.equal(rejected.status, 413)
    assert.match(JSON.stringify(rejected.body), /BUNDLE_TOO_LARGE|10 MiB/)

    const hugeValue = 'y'.repeat(MAX_BUNDLE_BYTES)
    app.handle.db
      .prepare(
        `INSERT INTO env_vars (id, environment_id, name, value_ciphertext, hint, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'huge-var',
        target.id,
        'HUGE',
        encryptString(hugeValue, app.config.masterKey),
        '',
        Date.now(),
      )
    const tool = await jsonCall(app.base, app.cookie, '/api/tools', 'POST', {
      environmentId: target.id,
      name: '导出大包',
      slug: 'huge_export',
    })
    assert.equal(tool.status, 200, JSON.stringify(tool.body))
    const toolId = (tool.body as { tool: { tool: { id: string } } }).tool.tool.id
    const exportResponse = await fetch(`${app.base}/api/tool-bundles/export`, {
      method: 'POST',
      headers: { Cookie: app.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ environmentId: target.id, toolIds: [toolId] }),
    })
    assert.equal(exportResponse.status, 413)
    assert.match(await exportResponse.text(), /BUNDLE_TOO_LARGE|10 MiB/)
  } finally {
    await stopTestApp(app)
  }
})

test('跨用户拒绝与仅登录会话可调用管理接口', { timeout: 60_000 }, async () => {
  const app = await startTestApp()
  try {
    const own = await createEnvironment(app, '自己的环境', 'http://example.test')
    const now = Date.now()
    app.handle.db
      .prepare(
        'INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)',
      )
      .run('other-user', 'other@test.local', 'unused', now)
    app.handle.db
      .prepare(
        `INSERT INTO environments (id, user_id, name, start_url, api_segment, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('other-env', 'other-user', '他人环境', 'http://example.test', 'otherenv', now, now)
    app.handle.db
      .prepare(
        `INSERT INTO tools (id, user_id, environment_id, slug, api_segment, name, description,
           status, draft_spec, current_version_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'other-tool',
        'other-user',
        'other-env',
        'other_tool',
        'other_tool',
        '他人工具',
        '',
        'draft',
        null,
        null,
        now,
        now,
      )

    const ownTool = await jsonCall(app.base, app.cookie, '/api/tools', 'POST', {
      environmentId: own.id,
      name: '自己的工具',
      slug: 'own_tool',
    })
    assert.equal(ownTool.status, 200)
    const ownToolId = (ownTool.body as { tool: { tool: { id: string } } }).tool.tool.id

    const exportOtherEnv = await jsonCall(app.base, app.cookie, '/api/tool-bundles/export', 'POST', {
      environmentId: 'other-env',
      toolIds: [ownToolId],
    })
    assert.equal(exportOtherEnv.status, 404)
    const exportOtherTool = await jsonCall(
      app.base,
      app.cookie,
      '/api/tool-bundles/export',
      'POST',
      { environmentId: own.id, toolIds: ['other-tool'] },
    )
    assert.equal(exportOtherTool.status, 404)

    const inputBundle = bundle('http://example.test', [], [bundleTool({ slug: 'import_to_other' })])
    const previewOther = await preview(app, inputBundle, {
      mode: 'existing',
      environmentId: 'other-env',
    })
    assert.equal(previewOther.status, 404)

    const keyResponse = await jsonCall(app.base, app.cookie, '/api/keys', 'POST', {
      name: 'session-only',
      scopes: ['mcp'],
    })
    const apiKey = (keyResponse.body as { key: { token: string } }).key.token
    const apiAttempt = await fetch(`${app.base}/api/tool-bundles/export`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ environmentId: own.id, toolIds: [ownToolId] }),
    })
    assert.equal(apiAttempt.status, 403)
    const previewAttempt = await fetch(`${app.base}/api/tool-bundles/import/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bundle: inputBundle,
        target: { mode: 'existing', environmentId: own.id },
      }),
    })
    assert.equal(previewAttempt.status, 403)
  } finally {
    await stopTestApp(app)
  }
})

test('确认幂等：重试不重复导入，状态变化后要求重新预览', { timeout: 60_000 }, async () => {
  const app = await startTestApp()
  try {
    const target = await createEnvironment(app, '幂等目标', 'http://example.test')
    const inputBundle = bundle('http://example.test', [], [
      bundleTool({ name: '幂等工具', slug: 'idempotent_tool' }),
    ])
    const targetSelection = { mode: 'existing', environmentId: target.id }
    const previewResponse = await preview(app, inputBundle, targetSelection)
    assert.equal(previewResponse.status, 200, JSON.stringify(previewResponse.body))
    const previewBody = previewResponse.body as { preview: { previewToken: string } }
    const choices = {
      variables: [],
      tools: [{ slug: 'idempotent_tool', action: 'create' }],
    }
    const first = await confirm(
      app,
      inputBundle,
      targetSelection,
      previewBody.preview,
      choices,
      'same-key',
    )
    assert.equal(first.status, 200, JSON.stringify(first.body))
    const firstResult = (first.body as { result: { tools: { id: string }[] }; replayed: boolean })
    assert.equal(firstResult.replayed, false)
    const firstToolId = firstResult.result.tools[0]?.id
    assert.ok(typeof firstToolId === 'string')

    const replay = await confirm(
      app,
      inputBundle,
      targetSelection,
      previewBody.preview,
      choices,
      'same-key',
    )
    assert.equal(replay.status, 200, JSON.stringify(replay.body))
    const replayBody = replay.body as { result: { tools: { id: string }[] }; replayed: boolean }
    assert.equal(replayBody.replayed, true)
    assert.equal(replayBody.result.tools[0]?.id, firstToolId)
    assert.equal(
      (
        app.handle.db
          .prepare("SELECT COUNT(*) AS count FROM tools WHERE slug = 'idempotent_tool'")
          .get() as { count: number }
      ).count,
      1,
    )

    const changedChoices = await confirm(
      app,
      inputBundle,
      targetSelection,
      previewBody.preview,
      { variables: [], tools: [{ slug: 'idempotent_tool', action: 'skip' }] },
      'same-key',
    )
    assert.equal(changedChoices.status, 409, JSON.stringify(changedChoices.body))

    const newKeyWithStalePreview = await confirm(
      app,
      inputBundle,
      targetSelection,
      previewBody.preview,
      choices,
      'new-key-stale',
    )
    assert.equal(newKeyWithStalePreview.status, 409, JSON.stringify(newKeyWithStalePreview.body))

    const freshPreview = await preview(app, inputBundle, targetSelection)
    assert.equal(freshPreview.status, 200, JSON.stringify(freshPreview.body))
    const freshBody = freshPreview.body as {
      preview: { previewToken: string; tools: { sourceSlug: string; finalSlug: string }[] }
    }
    const freshTool = freshBody.preview.tools.find((tool) => tool.sourceSlug === 'idempotent_tool')
    assert.equal(freshTool?.finalSlug, 'idempotent_tool_2')
    const second = await confirm(
      app,
      inputBundle,
      targetSelection,
      freshBody.preview,
      { variables: [], tools: [{ slug: 'idempotent_tool', action: 'copy' }] },
      'new-key',
    )
    assert.equal(second.status, 200, JSON.stringify(second.body))
  } finally {
    await stopTestApp(app)
  }
})

test('预览失效：无关变量与无关工具不阻断，相关候选路径占用仍要求重新预览', { timeout: 60_000 }, async () => {
  const app = await startTestApp()
  try {
    const target = await createEnvironment(app, '失效目标', 'http://example.test')
    await putVars(app, target.id, [{ name: 'KEEP_ME', value: 'target-value' }])
    const inputBundle = bundle(
      'http://example.test',
      [
        { name: 'KEEP_ME', value: 'bundle-value' },
        { name: 'NEW_ME', value: 'new-value' },
      ],
      [bundleTool({ name: '稳定工具', slug: 'stable_tool', apiSegment: 'stable_seg' })],
    )
    const selection = { mode: 'existing', environmentId: target.id }

    const firstPreview = await preview(app, inputBundle, selection)
    assert.equal(firstPreview.status, 200, JSON.stringify(firstPreview.body))
    const firstToken = (firstPreview.body as { preview: { previewToken: string } }).preview
      .previewToken

    await putVars(app, target.id, [{ name: 'UNRELATED_VAR', value: 'unrelated-value' }])
    const unrelatedTool = await jsonCall(app.base, app.cookie, '/api/tools', 'POST', {
      environmentId: target.id,
      name: '无关工具',
      slug: 'unrelated_tool',
      apiSegment: 'unrelated_seg',
    })
    assert.equal(unrelatedTool.status, 200, JSON.stringify(unrelatedTool.body))

    const confirmed = await confirm(
      app,
      inputBundle,
      selection,
      { previewToken: firstToken },
      {
        variables: [
          { name: 'KEEP_ME', action: 'keep' },
          { name: 'NEW_ME', action: 'create' },
        ],
        tools: [{ slug: 'stable_tool', action: 'create' }],
      },
      'unrelated-state-key',
    )
    assert.equal(
      confirmed.status,
      200,
      `无关变量或工具变化不应导致预览失效：${JSON.stringify(confirmed.body)}`,
    )

    const secondPreview = await preview(app, inputBundle, selection)
    assert.equal(secondPreview.status, 200, JSON.stringify(secondPreview.body))
    const secondToken = (secondPreview.body as { preview: { previewToken: string } }).preview
      .previewToken
    const blocker = await jsonCall(app.base, app.cookie, '/api/tools', 'POST', {
      environmentId: target.id,
      name: '候选占用工具',
      slug: 'stable_tool_2',
      apiSegment: 'stable_tool_2_seg',
    })
    assert.equal(blocker.status, 200, JSON.stringify(blocker.body))

    const stale = await confirm(
      app,
      inputBundle,
      selection,
      { previewToken: secondToken },
      {
        variables: [
          { name: 'KEEP_ME', action: 'keep' },
          { name: 'NEW_ME', action: 'create' },
        ],
        tools: [{ slug: 'stable_tool', action: 'copy' }],
      },
      'relevant-state-key',
    )
    assert.equal(stale.status, 409, JSON.stringify(stale.body))
    assert.equal((stale.body as { error: { code: string } }).error.code, 'PREVIEW_STALE')
  } finally {
    await stopTestApp(app)
  }
})

test('脚本域名预览：静态 host 标注来源，动态地址不暴露 URL 或脚本文本', { timeout: 60_000 }, async () => {
  const fixture = await startFixture()
  const app = await startTestApp()
  try {
    const target = await createEnvironment(app, '脚本目标', 'http://example.test')
    const published = portable(
      directSpec('https://requests.example.test/data?q=visible', {
        pre: "await ctx.fetch('https://api.partner.example.test/orders?token=hidden-token')",
        post: "ctx.request.url = 'https://upload.partner.example.test/files?signature=hidden-signature'",
      }),
    )
    const draft = portable(
      directSpec('https://requests.example.test/draft?q=visible', {
        pre: `const base = '${fixture.base}'; await ctx.fetch(base + '/items')`,
      }),
    )
    const inputBundle = bundle('http://example.test', [], [
      bundleTool({
        name: '脚本工具',
        slug: 'script_tool',
        status: 'enabled',
        publishedSpec: published,
        draftSpec: draft,
      }),
    ])
    const callsBefore = fixture.callCount()
    const response = await preview(app, inputBundle, {
      mode: 'existing',
      environmentId: target.id,
    })
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(fixture.callCount(), callsBefore, '预览不应执行脚本或发送业务请求')

    const previewBody = response.body as {
      preview: {
        domains: string[]
        scriptDomains: {
          host: string
          toolName: string
          version: string
          stepId: string
          phase: string
        }[]
        warnings: string[]
      }
    }
    assert.ok(previewBody.preview.domains.includes('requests.example.test'))
    assert.ok(previewBody.preview.domains.includes('api.partner.example.test'))
    assert.ok(previewBody.preview.domains.includes('upload.partner.example.test'))

    const publishedPre = previewBody.preview.scriptDomains.find(
      (item) => item.host === 'api.partner.example.test',
    )
    assert.deepEqual(publishedPre, {
      host: 'api.partner.example.test',
      toolName: '脚本工具',
      version: 'published',
      stepId: 'step1',
      phase: 'pre',
    })
    const publishedPost = previewBody.preview.scriptDomains.find(
      (item) => item.host === 'upload.partner.example.test',
    )
    assert.equal(publishedPost?.phase, 'post')
    assert.equal(publishedPost?.version, 'published')

    assert.ok(
      previewBody.preview.warnings.some(
        (warning) =>
          warning.includes('脚本工具') &&
          warning.includes('草稿') &&
          warning.includes('step1') &&
          warning.includes('请求前') &&
          warning.includes('无法静态确定'),
      ),
      JSON.stringify(previewBody.preview.warnings),
    )
    const text = JSON.stringify(previewBody)
    for (const forbidden of [
      'hidden-token',
      'hidden-signature',
      '/orders',
      '/files',
      'ctx.fetch',
      'ctx.request.url',
      'const base',
      fixture.base,
    ]) {
      assert.equal(text.includes(forbidden), false, `预览不应暴露 ${forbidden}`)
    }
  } finally {
    await stopTestApp(app)
    await closeFixture(fixture)
  }
})

test('跳过工具不进入域名、脚本与缺失变量警告，覆盖变量提示保留', { timeout: 60_000 }, async () => {
  const app = await startTestApp()
  try {
    const target = await createEnvironment(app, '跳过目标', 'http://example.test')
    await putVars(app, target.id, [{ name: 'OVERRIDE_ME', value: 'old-value' }])
    const activeName = '正常导入工具'
    const skippedName = '暂不导入工具'
    const inputBundle = bundle(
      'http://example.test',
      [
        { name: 'OVERRIDE_ME', value: 'new-value' },
        { name: 'SKIPPED_VAR', value: 'skipped-value' },
      ],
      [
        bundleTool({
          name: activeName,
          slug: 'active_tool',
          draftSpec: portable(directSpec('https://active.example.test/items', null)),
        }),
        bundleTool({
          name: skippedName,
          slug: 'skipped_tool',
          draftSpec: portable(
            directSpec('https://skipped.example.test/items?need={{ env.SKIPPED_VAR }}', {
              pre: "await ctx.fetch('https://skip-script.example.test/hidden')",
            }),
          ),
        }),
      ],
    )

    const response = await jsonCall(
      app.base,
      app.cookie,
      '/api/tool-bundles/import/preview',
      'POST',
      {
        bundle: inputBundle,
        target: { mode: 'existing', environmentId: target.id },
        choices: {
          variables: [
            { name: 'OVERRIDE_ME', action: 'override' },
            { name: 'SKIPPED_VAR', action: 'skip' },
          ],
          tools: [
            { slug: 'active_tool', action: 'create' },
            { slug: 'skipped_tool', action: 'skip' },
          ],
        },
      },
    )
    assert.equal(response.status, 200, JSON.stringify(response.body))
    const previewBody = response.body as {
      preview: { domains: string[]; scriptDomains: unknown[]; warnings: string[] }
    }
    assert.ok(previewBody.preview.domains.includes('active.example.test'))
    assert.equal(previewBody.preview.domains.includes('skipped.example.test'), false)
    assert.equal(previewBody.preview.domains.includes('skip-script.example.test'), false)
    assert.deepEqual(previewBody.preview.scriptDomains, [])

    const warnings = previewBody.preview.warnings.join('\n')
    assert.match(warnings, /OVERRIDE_ME.*覆盖/)
    assert.equal(warnings.includes(skippedName), false)
    assert.equal(warnings.includes('SKIPPED_VAR'), false)
    assert.equal(warnings.includes('skip-script.example.test'), false)
  } finally {
    await stopTestApp(app)
  }
})

test('每日清理：删除超过 30 天的导入幂等记录', { timeout: 30_000 }, async () => {
  const app = await startTestApp()
  let reopened: AppHandle | null = null
  let initialClosed = false
  try {
    const user = app.handle.db.prepare('SELECT id FROM users LIMIT 1').get() as { id: string }
    const insert = app.handle.db.prepare(
      `INSERT INTO import_records
       (id, user_id, idempotency_key, request_fingerprint, result_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    insert.run(
      'cleanup-old',
      user.id,
      'cleanup-old',
      'fingerprint-old',
      JSON.stringify({ ok: true }),
      Date.now() - 31 * 24 * 60 * 60 * 1000,
    )
    insert.run(
      'cleanup-recent',
      user.id,
      'cleanup-recent',
      'fingerprint-recent',
      JSON.stringify({ ok: true }),
      Date.now(),
    )

    await app.handle.close()
    initialClosed = true
    reopened = await buildApp(app.config)
    const count = (id: string): number =>
      (reopened?.db.prepare('SELECT COUNT(*) AS count FROM import_records WHERE id = ?').get(id) as {
        count: number
      }).count
    assert.equal(count('cleanup-old'), 0)
    assert.equal(count('cleanup-recent'), 1)
  } finally {
    if (!initialClosed) await app.handle.close()
    if (reopened !== null) await reopened.close()
    rmSync(app.dataDir, { recursive: true, force: true })
  }
})

test('确认失败回滚：最后一个工具写入失败时环境、变量、工具全部回滚', { timeout: 60_000 }, async () => {
  const app = await startTestApp()
  try {
    const inputBundle = bundle(
      'http://example.test',
      [
        { name: 'ROLLBACK_VAR', value: 'rollback-value' },
      ],
      [
        bundleTool({ name: '回滚一', slug: 'rollback_first' }),
        bundleTool({ name: '回滚二', slug: 'rollback_second' }),
      ],
    )
    const targetSelection = { mode: 'new', name: '回滚新环境' }
    const previewResponse = await preview(app, inputBundle, targetSelection)
    assert.equal(previewResponse.status, 200, JSON.stringify(previewResponse.body))
    const previewBody = previewResponse.body as { preview: { previewToken: string } }

    app.handle.db.exec(`
      CREATE TRIGGER fail_rollback_second
      BEFORE INSERT ON tools
      WHEN NEW.slug = 'rollback_second'
      BEGIN
        SELECT RAISE(ABORT, 'forced rollback failure');
      END;
    `)
    try {
      const failed = await confirm(
        app,
        inputBundle,
        targetSelection,
        previewBody.preview,
        {
          variables: [{ name: 'ROLLBACK_VAR', action: 'create' }],
          tools: [
            { slug: 'rollback_first', action: 'create' },
            { slug: 'rollback_second', action: 'create' },
          ],
        },
        'rollback-key',
      )
      assert.equal(failed.status, 500, JSON.stringify(failed.body))
    } finally {
      app.handle.db.exec('DROP TRIGGER fail_rollback_second')
    }

    const db = app.handle.db
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM environments WHERE name = '回滚新环境'").get() as {
        count: number
      }).count,
      0,
    )
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM tools WHERE slug LIKE 'rollback_%'").get() as {
        count: number
      }).count,
      0,
    )
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM env_vars WHERE name = 'ROLLBACK_VAR'").get() as {
        count: number
      }).count,
      0,
    )
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM import_records WHERE idempotency_key = 'rollback-key'").get() as {
        count: number
      }).count,
      0,
    )
  } finally {
    await stopTestApp(app)
  }
})
