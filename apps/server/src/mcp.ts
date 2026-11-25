import type { FastifyInstance } from 'fastify'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js'
import { parseToolSpec, toMcpInputSchema, type JsonValue } from '@webxport/core'
import { apiKeyScopes } from './auth.js'
import { many, one, type ToolRow, type ToolVersionRow } from './db.js'
import type { RouteDeps } from './route-deps.js'
import { runTool } from './runner.js'

function jsonResult(value: JsonValue): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    structuredContent: { result: value },
  }
}

function errorResult(code: string, message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { error: { code, message } },
  }
}

/** 注册 Streamable HTTP MCP 端点，所有工具按 API Key 所属用户动态生成。 */
export function registerMcpRoute(app: FastifyInstance, deps: RouteDeps): void {
  app.post('/mcp', { bodyLimit: 4 * 1024 * 1024 }, async (request, reply) => {
    const auth = request.auth
    if (
      auth === null ||
      auth.kind !== 'api_key' ||
      !apiKeyScopes(auth.apiKey).includes('mcp')
    ) {
      return reply.status(401).send({
        error: { code: 'UNAUTHORIZED', message: 'MCP 端点需要带 mcp 权限的 API Key' },
      })
    }
    const userId = auth.user.id
    const apiKeyId = auth.apiKey.id

    const server = new Server(
      { name: 'webxport', version: '0.1.0' },
      { capabilities: { tools: {} } },
    )

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = many<ToolRow>(
        deps.db,
        "SELECT * FROM tools WHERE user_id = @userId AND status = 'enabled' AND current_version_id IS NOT NULL ORDER BY slug",
        { userId },
      )
      const listed: {
        name: string
        description: string
        inputSchema: ReturnType<typeof toMcpInputSchema>
      }[] = []
      for (const tool of tools) {
        const version = one<ToolVersionRow>(
          deps.db,
          'SELECT * FROM tool_versions WHERE id = @id',
          { id: tool.current_version_id ?? '' },
        )
        if (version === undefined) continue
        try {
          const spec = parseToolSpec(JSON.parse(version.spec) as unknown)
          listed.push({
            name: tool.slug,
            description: tool.description.trim() === '' ? tool.name : tool.description,
            inputSchema: toMcpInputSchema(spec.inputSchema),
          })
        } catch (error) {
          app.log.warn({ toolId: tool.id, error }, '工具定义损坏，已从 MCP 工具列表跳过')
        }
      }
      return { tools: listed }
    })

    server.setRequestHandler(CallToolRequestSchema, async (call) => {
      const tool = one<ToolRow>(
        deps.db,
        "SELECT * FROM tools WHERE user_id = @userId AND slug = @slug AND status = 'enabled'",
        { userId, slug: call.params.name },
      )
      if (tool === undefined) {
        return errorResult('TOOL_NOT_FOUND', `工具 ${call.params.name} 不存在或未启用`)
      }
      const version = one<ToolVersionRow>(
        deps.db,
        'SELECT * FROM tool_versions WHERE id = @id',
        { id: tool.current_version_id ?? '' },
      )
      if (version === undefined) {
        return errorResult('TOOL_VERSION_MISSING', `工具 ${tool.slug} 没有已发布的版本`)
      }
      let spec
      try {
        spec = parseToolSpec(JSON.parse(version.spec) as unknown)
      } catch (error) {
        return errorResult(
          'TOOL_SPEC_INVALID',
          error instanceof Error ? error.message : '工具定义损坏',
        )
      }
      try {
        const result = await runTool(deps, {
          tool,
          spec,
          toolVersionId: version.id,
          inputs: (call.params.arguments ?? {}) as JsonValue,
          trigger: 'mcp',
          apiKeyId,
        })
        if (!result.ok) {
          return errorResult(result.errorCode ?? 'TOOL_RUN_FAILED', result.errorMessage ?? '工具执行失败')
        }
        if (result.artifact !== null) {
          const artifact = result.artifact
          return {
            content: [
              {
                type: 'text',
                text: `已生成文件 ${artifact.filename}（${artifact.size} 字节），链接 7 天内有效：${artifact.url}`,
              },
              {
                type: 'resource_link',
                uri: artifact.url,
                name: artifact.filename,
                mimeType: artifact.contentType,
                size: artifact.size,
              },
            ],
            structuredContent: {
              artifact: {
                url: artifact.url,
                filename: artifact.filename,
                contentType: artifact.contentType,
                size: artifact.size,
              },
            },
          } satisfies CallToolResult
        }
        return jsonResult(result.output ?? null)
      } catch (error) {
        return errorResult(
          'TOOL_RUN_ERROR',
          error instanceof Error ? error.message : '工具执行失败',
        )
      }
    })

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    reply.hijack()
    reply.raw.on('close', () => {
      void transport.close()
      void server.close()
    })
    try {
      await server.connect(transport)
      await transport.handleRequest(request.raw, reply.raw, request.body)
    } catch (error) {
      app.log.error({ error }, 'MCP 请求处理失败')
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'Content-Type': 'application/json' })
        reply.raw.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'MCP 请求处理失败' },
            id: null,
          }),
        )
      } else {
        reply.raw.end()
      }
    }
  })

  app.get('/mcp', async (request, reply) => {
    return reply.status(405).send({
      error: { code: 'METHOD_NOT_ALLOWED', message: '该 MCP 端点不支持 GET SSE，请使用 POST' },
    })
  })
}
