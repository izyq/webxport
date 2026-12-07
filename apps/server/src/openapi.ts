import { toMcpInputSchema, type InputSchemaSpec, type ToolSpec } from '@webxport/core'
import type {
  ContentObject,
  OpenAPIObject,
  OperationObject,
  ResponseObject,
  SchemaObject,
} from 'openapi3-ts/oas30'

export interface SwaggerTool {
  readonly name: string
  readonly description: string
  readonly slug: string
  readonly apiSegment: string
  readonly spec: ToolSpec
}

export interface OpenApiDocumentInput {
  readonly environmentName: string
  readonly environmentSegment: string
  readonly publicUrl: string
  readonly tools: readonly SwaggerTool[]
}

const ERROR_SCHEMA: SchemaObject = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message'],
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        issues: { type: 'array', items: { type: 'string' } },
      },
    },
  },
}

/** 复用内部 MCP 输入结构，仅把只读 enum 复制成 OpenAPI 类型要求的可变数组。 */
function requestBodySchema(schema: InputSchemaSpec): SchemaObject {
  const mcp = toMcpInputSchema(schema)
  const properties: Record<string, SchemaObject> = {}
  for (const [name, property] of Object.entries(mcp.properties)) {
    properties[name] = {
      type: property.type,
      description: property.description,
      ...(property.enum === undefined ? {} : { enum: [...property.enum] }),
    }
  }
  return {
    type: 'object',
    properties,
    required: [...mcp.required],
    additionalProperties: false,
  }
}

function errorContent(): ContentObject {
  return {
    'application/json': {
      schema: { $ref: '#/components/schemas/Error' },
    },
  }
}

function errorResponse(description: string): ResponseObject {
  return { description, content: errorContent() }
}

function successResponse(tool: SwaggerTool): ResponseObject {
  if (tool.spec.output.kind === 'artifact') {
    return {
      description: '工具输出文件；具体 Content-Type 由工具定义决定',
      headers: {
        'Content-Disposition': {
          description: '下载文件名',
          schema: { type: 'string' },
        },
      },
      content: {
        'application/octet-stream': {
          schema: { type: 'string', format: 'binary' },
        },
      },
    }
  }
  return {
    description: '工具执行结果（JSON）',
    content: {
      'application/json': {
        schema: { description: '工具输出，结构由工具定义决定' },
      },
    },
  }
}

function operationFor(tool: SwaggerTool): OperationObject {
  const schema = requestBodySchema(tool.spec.inputSchema)
  return {
    operationId: tool.slug,
    summary: tool.name,
    description: tool.description,
    security: [{ bearerAuth: [] }],
    requestBody: {
      description: '工具输入参数',
      required: tool.spec.inputSchema.required.length > 0,
      content: {
        'application/json': { schema },
      },
    },
    responses: {
      '200': successResponse(tool),
      '400': errorResponse('调用参数不符合工具输入定义'),
      '401': errorResponse('缺少或无效的 API Key，或 API Key 缺少 mcp 权限'),
      '404': errorResponse('工具不存在、已停用或尚未发布'),
      '500': errorResponse('工具执行失败'),
      '502': errorResponse('工具依赖的上游服务失败'),
      '504': errorResponse('工具执行超时'),
    },
  }
}

/**
 * 为指定环境生成 OpenAPI 3.0.3 文档。
 * 只消费工具名称、描述、标识、路径段和已发布版本的 inputSchema，不包含步骤、请求头或环境变量。
 */
export function buildOpenApiDocument(input: OpenApiDocumentInput): OpenAPIObject {
  const paths: OpenAPIObject['paths'] = {}
  for (const tool of input.tools) {
    paths[`/api/${input.environmentSegment}/${tool.apiSegment}`] = {
      post: operationFor(tool),
    }
  }
  return {
    openapi: '3.0.3',
    info: {
      title: `${input.environmentName} 正式 API`,
      description: `Webxport 为环境 ${input.environmentName} 生成的已发布工具 API`,
      version: '1.0.0',
    },
    servers: [{ url: input.publicUrl }],
    components: {
      schemas: { Error: ERROR_SCHEMA },
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: '带 mcp 权限的 API Key，格式为 Bearer wx_...',
        },
      },
    },
    paths,
  }
}
