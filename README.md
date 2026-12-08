# webxport

把一次真实操作录制下来，交给 AI 或手工整理成参数化工具，通过 MCP 或稳定的 HTTP 端点暴露给 AI 和外部系统调用。

- **控制台 + 独立通用浏览器**：控制台（React）管理环境、工具、运行记录；Electron 浏览器像正常浏览器一样使用（标签页、地址栏、下载、独立 Profile），顶部带录制按钮。
- **录制在本地缓冲**：点录制开始捕获窗口内所有标签页的 HTTP 请求；停止后只有保存到某个环境才会产生服务端记录。
- **AI 分析 + 卡片确认**：AI 识别候选参数、跨步骤动态值、凭证头绑定和输出方式；不确定的信息以卡片让用户选择，生成草稿后再确认发布。
- **服务端重放**：Runner 不依赖录制器在线，出站请求不做域名或网段限制。
- **维护登录态**：工具可引用 `{{ env.NAME }}`。控制台、带 `env:write` 权限的 API Key，以及 HTTP 步骤脚本都可以更新环境变量。
- **编码解析**：URL / Base64 / Base64URL / JSON / form / hex 的多层嵌套自动识别，像 CyberChef 一样展示解码结果，重放时按配方包装回去。

## 架构

```
控制台主窗口（React）                         服务端 (Fastify + SQLite)
┌──────────────────────────┐            ┌───────────────────────────┐
│ 环境 / 工具 / 运行记录      │            │ 控制面：环境/工具/版本/运行 │
│ AI 设置 / 分析卡片          │   HTTP     │ AI 摘要与卡片              │
└────────────┬─────────────┘            │ Runner 重放引擎             │
             │ 打开浏览器                 │ MCP Streamable HTTP         │
             ▼                          └──────────────┬────────────┘
独立通用浏览器窗口（Electron）                         │
┌──────────────────────────┐                          ▼
│ 标签页 / 地址栏 / 下载      │                    MCP 客户端
│ 录制按钮 → 本地缓冲         │                    (Claude 等)
│ 停止 → 保存到环境           │
└──────────────────────────┘
```

## 核心流程

1. 在控制台左下角完成桌面端配对。
2. 「录制」页点「打开浏览器」，在浏览器里登录目标系统。
3. 点顶部「录制」，完成查询、导出或其他操作；停止后选择名称和环境保存；没有合适的环境可以直接新建。
4. 控制台自动打开该录制的 AI 分析：
   - 分析前可以点击请求查看详情，并勾选要进入工作流的请求（默认 XHR / Fetch）；也可以在录制详情里勾选后点「AI 解析」；
   - AI 输出工作流计划；
   - 卡片确认：哪些值变成参数、Authorization 绑定哪个环境变量、输出 JSON 还是文件；
   - 凭证头（Authorization、Cookie 等）的真实值会随摘要发给模型；分析会复用同一环境中匹配的变量，缺少对应变量时才用录制值创建；
   - 跨步骤动态值（响应里的 ID、任务号）由确定性规则自动绑定并标注；
   - 应用选择生成草稿，可在完整编辑器里检查、试运行、发布。
5. 发布后，MCP 客户端和外部系统可以分别通过 `/mcp` 和正式业务 API 调用。重放和脚本的出站请求不做域名或网段限制。

不接 AI 也可以工作：在录制详情里勾选请求，手工生成工具（凭证头会自动创建环境变量并绑定），再用编辑器完成参数化和编码解析。

## AI 设置

「AI 设置」页配置 OpenAI 兼容服务：

- **DeepSeek**：预设服务地址和模型，只需填 API Key。
- **本地模型**：Ollama / vLLM / LM Studio 的 OpenAI 兼容端点，通常不需要 Key。
- **OpenAI 兼容**：任意自建网关。

Key 在服务端加密保存且不回显。AI 只生成计划和草稿，不执行请求；最终发布前有确认卡片。分析摘要包含录制的请求/响应值和结构（按模型上下文截断），凭证头的值会原样包含，用于自动创建环境变量。摘要和分析会话在服务端加密保存；请只配置可信的、自建或内网的 OpenAI 兼容服务。

## 编码解析

工具定义支持 v2 编码链：

- body 叶子、URL query 参数、整段 body 都可以带配方；
- 配方顺序是解码顺序，例如 `base64 → json`；
- 编辑器点击「编码」打开抽屉：自动识别、手动增删编码层、查看解码后的 JSON/文本、在解码层参数化；
- 重放时先解析模板，再反向编码；URL 外层的百分号编码由 URL 构造自动处理。

第一版支持 `url`、`base64`、`base64url`、`json`、`form`、`hex`。Tool Spec v1 仍然兼容，编辑器会把旧结构升级到 v2；添加 HTTP 步骤脚本时升级到 v3。

## HTTP 步骤脚本

在工具编辑器选中 HTTP 步骤后，可填写「预请求脚本」和「请求后脚本」。脚本使用异步 JavaScript 函数体，可直接写 `await` 和 `return`。首次添加脚本会将 Tool Spec 升级到 v3。也可以点「AI 生成」描述需求，预览代码和说明，再点「应用」写入草稿。试运行、保存和发布使用工具编辑器里的原有操作。

完整的 API 表、执行顺序、更多示例、限制和排错见 [docs/http-scripts.md](docs/http-scripts.md)。

- 预请求脚本在模板解析后运行，可修改 `ctx.request` 的 `method`、`url`、`headers` 和 `body`。可用 `ctx.setHeader`、`ctx.getHeader`、`ctx.deleteHeader` 和 `ctx.setQueryParam`。每次重试和轮询都从原始解析结果重新执行预请求脚本。
- 请求后脚本可读取 `ctx.response` 的 `status`、`headers`、`body`、`data` 和 `json()` / `text()`。普通步骤在状态验收前运行请求后脚本。轮询源步骤在满足 `until` 时运行一次。二进制请求体在脚本中显示为 `null`，未替换时按原字节发送。二进制响应的 `body` 和 `data` 为 `null`。
- 通过 `ctx.env.NAME` 可读取环境变量。`ctx.env.set(name, value)` 将值转成字符串并更新脚本中的变量，脚本成功结束后加密写回，供后续步骤和下次运行使用。`ctx.inputs` 和 `ctx.steps` 为只读。
- `await ctx.fetch(url, { method, headers, body })` 使用与主请求相同的协议、逐跳重定向和响应大小规则。`body` 传字符串，返回值包含 `status`、`ok`、`headers`、`body` 和 `text()` / `json()`。HTTP 4xx/5xx 正常返回，网络或响应超限错误可用 `try/catch` 捕获。现有 HTTP 层会过滤脚本设置的 `Host`、`Content-Length`、`Accept-Encoding` 等头。
- `ctx.crypto` 支持 `md5`、`sha1`、`sha256`、`hmacSha256(key, data, encoding)`（默认 `hex`）、`base64Encode`、`base64Decode`、`urlEncode`、`urlDecode` 和 `randomHex(bytes)`。`ctx.now()` 返回毫秒时间戳，可以用 `ctx.assert` 断言、用 `ctx.log` 或 `console.log` 记录日志。
- 脚本返回的 JSON 对象会加入步骤输出，覆盖同名 `extract`，同名时以请求后脚本的输出为准。后续步骤可直接使用 `{{ steps.stepId.键名 }}`。无需预先声明脚本输出或环境变量。
- 每个脚本最多执行 10 秒，也受工具剩余时间约束。代码上限 64 KB，返回对象上限 1 MB，日志上限 200 行及 1 MB。试运行展示脱敏日志，失败信息包含最后几行。

例如，以下预请求脚本从同源接口获取并缓存令牌，再设置当前请求头。当前步骤的 `{{ env.ERP_TOKEN }}` 模板在脚本运行前就已解析，首次写入时请直接调用 `ctx.setHeader`，后续步骤即可使用模板。

```js
let token = ctx.env.ERP_TOKEN
if (!token) {
  const tokenUrl = ctx.request.url.replace(/\/[^/]*$/, '/token')
  const response = await ctx.fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: ctx.env.ERP_CLIENT_ID }),
  })
  ctx.assert(response.ok, `获取令牌失败（HTTP ${response.status}）`)
  token = response.json().token
  ctx.assert(typeof token === 'string' && token.length > 0, '响应缺少令牌')
  ctx.env.set('ERP_TOKEN', token)
}
ctx.setHeader('Authorization', 'Bearer ' + token)
```

## 快速开始

要求 Node.js 20.19+ 和 pnpm 10。

```bash
pnpm install
```

```bash
pnpm build:web
```

```bash
WEBXPORT_ADMIN_EMAIL=admin@example.com WEBXPORT_ADMIN_PASSWORD=change-me-please pnpm start
```

打开 `http://127.0.0.1:8787` 登录。不设置管理员密码时，首次启动会生成一个并打印在日志里。

### 桌面录制器

```bash
pnpm dev:recorder
```

首次启动填写服务端地址，然后在控制台完成配对。浏览器使用独立的 `webxport-browser` Profile，不会使用你日常浏览器的 Cookie；每次保存录制时选择归属环境，也可以当场新建一个环境。

点击地址栏旁的星标可收藏或取消收藏当前网页。点击「收藏夹」可展开右侧栏，在当前标签页打开收藏或从列表移除。收藏保存在本机。

打开录制浏览器的「插件」菜单，选择「管理插件」进入独立标签页，或选择「安装插件…」并选中直接包含 `manifest.json` 的解压扩展目录。录制器会将插件复制到本机应用数据目录的 `extensions` 子目录，并在下次打开浏览器时恢复。可通过「打开插件目录」定位安装副本。插件有弹出页或选项页时，可用「打开」在单独的标签页查看。移除会卸载插件并删除安装副本。

插件使用 Electron 提供的 [Chrome 扩展 API 子集](https://www.electronjs.org/docs/latest/api/extensions)。安装来源为本地解压目录。

### 打包 Windows x64 免安装版

构建机需要 Python 3.10+、`curl` 和上面列出的 Node.js、pnpm。在项目根目录运行 `pnpm install --frozen-lockfile` 后执行：

```bash
python3 scripts/package-win-x64.py
```

在 Windows 构建机上也可以用 `py -3 scripts/package-win-x64.py`。默认输出 `dist/WebXport-<版本>-win-x64.zip`，可用 `--output` 指定其他路径。运行时下载缓存在 `dist/.win-x64-cache/`，每次使用前都会验证 SHA-256。

ZIP 包含桌面录制器、本地服务端和控制台。解压后直接双击 `WebXport.exe` 即可自动启动本地服务并打开控制台，首次启动会在登录页展示生成的管理员账号和密码（登录后可在「账号设置」修改密码）。如仅需单独启动服务端或连接已有服务，可运行 `Start-Local-Server.cmd` 或通过「切换服务器地址」/菜单「服务器设置…」配置。

### 打包 Linux amd64 离线版（UOS 20）

在 macOS 或 Linux 构建机安装 Node.js、pnpm、Python 3.10+ 和 `curl`，再执行：

```bash
pnpm install --frozen-lockfile --ignore-scripts
python3 scripts/package-linux-amd64.py
```

产物为 `dist/WebXport-<版本>-linux-amd64-uos20-offline.tar.gz` 和对应的 SHA-256 文件。SQLite 扩展缓存在 `dist/.linux-amd64-cache/sqlite/`。脚本按 `better-sqlite3` 版本、Node ABI 和 Linux 兼容性基线查找缓存，校验通过后直接复用。首次没有匹配缓存时，构建机使用 Docker 编译一次。可复制缓存目录到其他构建机，并用 `--cache-dir` 指定它。`--output` 可指定压缩包路径。

把压缩包传到 UOS 后完整解压，执行 `./start.sh` 即可自动启动本地服务并打开控制台；`./start-server.sh` 仅用于单独运行服务端。目标机使用包内运行时和 UOS 自带的桌面运行库，启动无需联网。

## 环境变量 API

外部系统可以用带 `env:write` 权限的 API Key 批量刷新令牌，不需要登录控制台：

```bash
curl -X PUT http://127.0.0.1:8787/api/environments/<环境 ID>/vars \
  -H "Authorization: Bearer wx_..." \
  -H "Content-Type: application/json" \
  -d '{"vars":[{"name":"ERP_TOKEN","value":"新令牌"}]}'
```

变量按名称 upsert，值在服务端使用 AES-256-GCM 加密保存。控制台登录后可以查看和编辑明文值，使用 `env:write` API Key 调用时返回掩码。

如果工具里的请求头写成 `Authorization: Bearer {{ env.NAME }}`，环境变量的值只放 token 本身，不要再带 `Bearer` 前缀，否则会变成双前缀。

## MCP 接入

在「API Key」页创建一个带 `mcp` 权限的 Key，然后：

```json
{
  "mcpServers": {
    "webxport": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": {
        "Authorization": "Bearer wx_..."
      }
    }
  }
}
```

Claude Code 也可以用命令注册：

```bash
claude mcp add --transport http webxport http://127.0.0.1:8787/mcp --header "Authorization: Bearer wx_..."
```

MCP 调用使用工具编辑器里的「标识」。标识区分大小写，长度为 1–128 个字符，可使用英文字母、数字、下划线 `_`、连字符 `-` 和点号 `.`。参数表和描述来自工具定义。

## 正式业务 API

每个已发布工具都有一个稳定的 HTTP 端点：

```
POST /api/{环境段}/{工具段}
```

- **环境段**由环境名称生成：中文转无声调拼音后连写，只保留小写字母和数字，例如「测试环境 ERP」→ `ceshihuanjingerp`。同一用户内冲突时追加序号；与既有服务端路由重名时也会让位（例如环境名 `tools` 得到 `tools2`）。环境改名后环境段不变。
- **工具段**默认取工具的「标识」；AI 分析草稿和工具编辑器会展示完整路径，首次发布前可以只修改工具段。发布后端点固定，工具改名、换标识、发布新版本都沿用原路径。
- 同一环境中工具段冲突时，保存会返回 `409` 并提示被占用的完整路径和工具名称。

鉴权只接受带 `mcp` 权限的 API Key，且只能访问当前用户已启用、已发布的工具；控制台登录 Cookie 不能调用。请求体是原生 JSON 参数对象：

```bash
curl -X POST http://127.0.0.1:8787/api/ceshihuanjingerp/orders_query \
  -H "Authorization: Bearer wx_..." \
  -H "Content-Type: application/json" \
  -d '{"status":"paid"}'
```

工具的输出是 JSON 时直接返回该 JSON，不额外包一层；JSON 输出和错误信息沿用 Runner 的脱敏规则（环境变量值、凭证头等会被替换）。输出是文件时返回原始字节，并带 `Content-Type`、`Content-Length` 和符合 RFC 5987 的 `Content-Disposition: attachment; filename*=UTF-8''...` 下载头。响应头 `X-Webxport-Run-Id` 对应「运行记录」里的这次调用，触发方式显示为 HTTP API。

正式 API 与 MCP 共用已发布版本、Runner、超时、出站限制和运行记录。常见错误：参数校验失败 `400`，Key 缺失或无 `mcp` 权限 `401`，端点不存在、未启用或未发布 `404`，工具段冲突 `409`，上游 HTTP 错误 `502`，运行超时 `504`。

### OpenAPI 文档

每个环境提供 OpenAPI 3.0.3 文档，API Key 通过 `key` 查询参数传入：

```
GET /api/{环境段}/swagger.json?key=wx_...
```

- `key` 必须是有效的、带 `mcp` 权限的 API Key；按 Key 所属用户和环境段定位环境，控制台登录 Cookie 不能替代。也兼容 `Authorization: Bearer wx_...`，同时存在时以 URL 的 `key` 为准。
- Key 缺失、无效或无 `mcp` 权限返回 `401`；环境不存在或不属于 Key 所属用户返回 `404`。
- 文档只包含已启用且有当前发布版本的工具，请求体使用发布版 `inputSchema`；工具调用仍使用 OpenAPI 的 `bearerAuth` 安全方案，文档获取用的 Key 不会写入文档。
- 服务端请求日志会将 `key` 查询参数脱敏为 `REDACTED`。

## 配置

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `WEBXPORT_PORT` | `8787` | 监听端口 |
| `WEBXPORT_HOST` | `127.0.0.1` | 监听地址 |
| `WEBXPORT_PUBLIC_URL` | `http://<host>:<port>` | 生成 artifact 下载链接用的外部地址 |
| `WEBXPORT_DATA_DIR` | `./data` | SQLite、加密 blob、主密钥的存放目录 |
| `WEBXPORT_MASTER_KEY` | 自动生成 `data/master.key` | 32 字节 base64，加密环境变量、录制内容和 AI Key；丢失后无法恢复 |
| `WEBXPORT_ADMIN_EMAIL` / `WEBXPORT_ADMIN_PASSWORD` | 首次启动生成 | 仅在用户表为空时创建管理员 |
| `WEBXPORT_RECORDING_RETENTION_DAYS` | `30` | 录制请求保留天数 |
| `WEBXPORT_RUN_RETENTION_DAYS` | `90` | 运行记录保留天数 |
| `WEBXPORT_WEB_DIST` | `apps/web/dist` | 前端构建产物目录 |

## 安全边界

- 环境变量、录制 body、artifact 和 AI Key 都使用 AES-256-GCM 加密落盘。环境变量明文仅向所属用户的控制台登录会话回显。
- 运行日志、错误片段和步骤轨迹会对环境变量值与凭证类请求头做脱敏。
- 录制生成工具时会剥离 `Authorization`、`Cookie` 等凭证头，必须在工具里用 `{{ env.* }}` 显式绑定；发布前若引用的变量不存在会拒绝发布。
- AI 摘要会截断大 body，并对凭证头值打码；录制中的业务数据会按配置发送给你选择的模型服务。
- 浏览器捕获会排除平台自身的服务端 origin；未保存的录制只存在浏览器内存中，不会上传。
- 桌面端 Electron 的网页请求默认忽略 HTTPS 证书错误，录制窗口和工作台都受此设置影响。
- Artifact 下载链接是带有效期的 HMAC 签名链接，默认 7 天。

## 开发

```bash
pnpm --filter @webxport/server dev      # 服务端，tsx watch
pnpm --filter @webxport/web dev         # 前端，Vite 5173，代理到 8787
pnpm --filter @webxport/recorder dev    # 构建并启动 Electron
pnpm typecheck
pnpm test                               # core 单元/集成测试 + 服务端端到端（含 AI 流水线桩）
pnpm test:capture                       # Electron 录制器 CDP 捕获冒烟（需要桌面环境）
pnpm --filter @webxport/recorder test:extensions  # Electron 插件安装、重启和卸载冒烟（需要桌面环境）
```

服务端测试会启动真实的本地 HTTP 目标服务；AI 测试使用本地 OpenAI 兼容桩服务，走完「录制 → AI 计划 → 卡片答案 → 自动绑定 → 发布 → MCP 调用」流程，并覆盖正式业务 API 的鉴权、路径固定、文件输出和旧库路径段迁移。

### 安装排查

如果 `electron` 二进制下载卡住，可以改用镜像后重跑安装脚本：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ pnpm rebuild electron
```

如果切换了 Node.js 版本后服务端报 `NODE_MODULE_VERSION` / `ERR_DLOPEN_FAILED`，重新编译原生模块：

```bash
pnpm rebuild better-sqlite3
```

## 当前版本不做

- 登录态获取与刷新（外部系统维护）。
- DOM 点击 / 表单模拟。
- JWT、gzip/deflate、protobuf、AES/HMAC 等加密签名解析。
- 文件上传与 multipart body 参数化。
- WebSocket / SSE 采集。
- 自动分页、定时任务、工具跨用户共享、stdio MCP 桥接。
- AI 静默发布（必须经过卡片确认）；AI 不会自行执行请求。
