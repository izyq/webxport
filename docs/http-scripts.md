# HTTP 步骤脚本完整指南

工具的每个 HTTP 步骤都可以加两段 JavaScript：

- **预请求脚本**：请求发出前运行，可以改 URL、请求头、请求体，适合做签名、时间戳、nonce、临时取 token。
- **请求后脚本**：响应回来后运行，可以检查响应、断言业务是否成功、把需要的值交给后续步骤。

脚本是异步 JavaScript 函数体，直接写 `await` 和 `return`，不需要自己包 `async function`。它运行在服务端的独立 worker 中，不会阻塞控制台或 MCP 服务。

> 本文只描述当前已经实现的行为。脚本属于 Tool Spec v3；旧工具（v1/v2）不加脚本时不受影响。

## 目录

1. 五分钟上手
2. 执行顺序
3. `ctx` API
4. 常见示例
5. 脚本运行环境
6. 限制和边界
7. AI 生成
8. 常见问题与排错
9. 快速参考

## 1. 五分钟上手

1. 打开「工具」→ 选中一个工具 → 左侧选一个 HTTP 步骤。
2. 在「请求」页下方找到「预请求脚本」和「请求后脚本」两个面板。
3. 直接写脚本，或点面板右上角的「AI 生成」，用自然语言描述要求，预览后点「应用」。
4. 点「保存草稿」保存工具定义。
5. 切到「测试」页点「运行」，在结果里展开「脚本日志（N 行）」看调试输出。
6. 确认无误后点「发布」。

一个最小的预请求脚本：

```js
const timestamp = String(ctx.now())
ctx.setHeader('X-Timestamp', timestamp)
```

一个最小的请求后脚本：

```js
const data = ctx.response.data
ctx.assert(data && data.code === 0, '业务返回失败：' + (data?.message ?? ctx.response.status))
return { taskId: data.data.task_id }
```

下一步可以用 `{{ steps.step1.taskId }}` 引用这个输出。

## 2. 执行顺序

### 普通 HTTP 步骤

1. 解析请求里的模板：`{{ inputs.x }}`、`{{ env.X }}`、`{{ steps.id.key }}`。
2. 运行预请求脚本。它拿到的是**已经解析后的请求**，可以直接修改。
3. 重新校验 method、URL、请求头和请求体；然后发送。
4. 收到响应后先运行请求后脚本。普通步骤的请求后脚本在状态码验收**之前**运行，所以能看到 4xx/5xx 的响应体。
5. 然后按 `acceptStatus` 验收状态码；不通过则步骤失败。
6. 运行原有 `extract` 抽取。
7. 把预请求脚本、请求后脚本返回的对象和抽取结果合并成步骤输出，供后续步骤使用。

### 重试

- GET / HEAD 遇到 5xx 或网络错误时最多尝试 3 次。
- **每次尝试都会从原始解析后的请求重新运行预请求脚本**，不会复用上一次被脚本改过的请求。这样时间戳、nonce、签名不会重复叠加。
- 请求后脚本只在最终一次响应上运行。

### 轮询源步骤

假设步骤 A 后面跟了一个轮询步骤：

- 步骤 A 先正常发出第一次请求。
- 每次轮询都会重新执行步骤 A 的预请求脚本，再发请求。
- 轮询条件 `until` 满足前，**不会**运行步骤 A 的请求后脚本；避免 pending 响应触发 post 断言。
- `until` 满足后，对最终响应运行一次请求后脚本，再抽取、合并输出。
- 如果预请求脚本把轮询请求的 method 改成非 GET/HEAD，会明确报错，避免重复产生副作用。

### 两个重要顺序

**当前请求的 `{{ env.X }}` 在预脚本之前就解析完了。** 所以预脚本刚用 `ctx.env.set()` 写进去的值，不能靠当前请求的模板取到；当前请求请直接：

```js
ctx.setHeader('Authorization', 'Bearer ' + token)
```

`ctx.env.set()` 写回的值是给**本次运行后面的步骤**和**下一次调用**用的。

**预请求脚本不能给自己的请求提供模板值。** 预脚本运行前模板已经解析完；要改请求就直接改 `ctx.request` 或调用 `ctx.setHeader`、`ctx.setQueryParam`。

## 3. `ctx` API

### 3.1 `ctx.request`：当前请求，可修改

| 字段/方法 | 说明 |
| --- | --- |
| `ctx.request.method` | 请求方法，字符串，可修改 |
| `ctx.request.url` | 完整 URL，字符串，可修改；必须保持 http(s) 且不能有换行 |
| `ctx.request.headers` | 请求头，默认是 `[name, value][]` 数组；也可以整体赋值为普通对象 |
| `ctx.request.body` | 请求体文本；没有请求体或二进制请求体时为 `null` |
| `ctx.setHeader(name, value)` | 设置请求头，忽略大小写；同名旧值会被替换 |
| `ctx.getHeader(name)` | 读取请求头，忽略大小写 |
| `ctx.deleteHeader(name)` | 删除请求头 |
| `ctx.setQueryParam(name, value)` | 设置 URL 查询参数，已有同名参数会被替换 |

说明：

- JSON 请求体是序列化后的字符串，可以用 `JSON.parse` / `JSON.stringify` 修改。
- form 请求体是 URL 编码后的字符串；encoded 请求体是编码后的 transport 字符串。
- 二进制请求体的 `body` 是 `null`。脚本不修改它时，原始字节照常发送；脚本如果把它设成字符串，则按 UTF-8 文本发送。
- 修改请求体后，`Content-Length` 会由 HTTP 层重新计算；`Content-Type` 不会自动改变，需要时自己 `ctx.setHeader`。
- `Host`、`Content-Length`、`Accept-Encoding` 等逐跳请求头会被现有 HTTP 层过滤，脚本设置它们不会生效。
- 修改后的 URL 仍然受环境的 `allowedOrigins`、私网开关、重定向逐跳校验约束。

### 3.2 `ctx.response`：响应，只读

只在请求后脚本里有值；预请求脚本里是 `null`。

| 字段/方法 | 说明 |
| --- | --- |
| `ctx.response.status` | HTTP 状态码 |
| `ctx.response.headers` | 响应头对象，键名小写；重复头会被 HTTP 层用 `, ` 合并 |
| `ctx.response.body` | 响应体文本；二进制响应为 `null` |
| `ctx.response.data` | JSON 解析结果；不是 JSON 或二进制时为 `null` |
| `ctx.response.text()` | 返回 `body`；二进制为 `null` |
| `ctx.response.json()` | 解析 `body`；二进制返回 `null`，文本不是合法 JSON 时抛错 |

普通步骤的请求后脚本能看到 4xx/5xx 的响应体，方便断言业务错误结构。最终是否接受该状态码仍由步骤的 `acceptStatus` 决定。

### 3.3 `ctx.env`：环境变量，可读可写

- `ctx.env.NAME`：读取环境变量，**全部可读，不需要预先声明**。
- `ctx.env.set(name, value)`：新建或更新一个环境变量。
  - 值会被转成字符串。
  - 当前脚本立刻能读到新值。
  - 脚本**成功结束**后才会写回；脚本抛错则不写。
  - 写回由服务端用现有加密存储落库，控制台只显示掩码。
  - 本次运行后面的步骤、下一次调用、同环境的其他工具都能读到。
  - 如果脚本已经成功，但后面的主请求失败，已经写回的变量不会回滚。
  - 名称规则：字母或下划线开头，只含字母、数字、下划线，最长 100 个字符。
- `ctx.env` 是副本，不会因为脚本直接赋值而写回；只有 `ctx.env.set()` 会触发持久化。

示例：如果只想第一次取 token，后续复用：

```js
if (!ctx.env.ACCESS_TOKEN) {
  // 取 token 并 ctx.env.set('ACCESS_TOKEN', token)
}
ctx.setHeader('Authorization', 'Bearer ' + ctx.env.ACCESS_TOKEN)
```

### 3.4 `ctx.inputs` 和 `ctx.steps`：只读

- `ctx.inputs`：本次 MCP/测试调用传入的参数。可选参数没有传时，对应键可能不存在，读取前请判断。
- `ctx.steps`：已经执行完的步骤输出。
  - `ctx.steps.step1.status`：步骤 1 的 HTTP 状态码。
  - `ctx.steps.step1.xxx`：步骤 1 的抽取或脚本输出。
  - 轮询源步骤在轮询结束后，`ctx.steps` 里是最终响应产生的值。

### 3.5 `ctx.fetch`：脚本里唯一的网络出口

```js
const response = await ctx.fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ clientId: ctx.env.CLIENT_ID }),
})
```

参数：

- `url`：必须是 http(s) 绝对地址。
- `method`：默认 `GET`。
- `headers`：普通对象或 `[name, value][]` 数组。
- `body`：字符串；没有请求体就省略。

返回值：

| 字段/方法 | 说明 |
| --- | --- |
| `status` | HTTP 状态码 |
| `ok` | 状态码是否 2xx |
| `headers` | 响应头对象，键名小写 |
| `body` | 响应体文本；二进制为 `null` |
| `text()` | 返回 `body` |
| `json()` | 解析 `body`，不是合法 JSON 时抛错 |

行为：

- **4xx/5xx 不抛异常**，正常返回对象；请检查 `response.ok` 或 `status`。
- 网络错误、白名单拒绝、私网拦截、响应过大等会抛异常，可以用 `try/catch` 捕获。
- 使用与主请求相同的环境策略：`allowedOrigins`、`allowPrivateNetwork`、重定向逐跳校验、响应大小限制。
- `ctx.fetch` 不自动重试，也不自动保存 Cookie；每次调用都是独立请求。需要 Cookie 时自己从 `response.headers['set-cookie']` 读取，并在后续请求头里带上。
- `ctx.fetch` 不会自动带上主请求的 `Authorization` 等头，需要自己设置。
- `ctx.fetch` 的耗时计入脚本 10 秒上限和工具总超时。
- **token 接口的域名也必须在环境的允许域名里**；如果是内网地址，还要在环境里打开「允许访问内网地址」。

### 3.6 `ctx.crypto`

| 方法 | 说明 |
| --- | --- |
| `ctx.crypto.md5(data)` | MD5，返回十六进制字符串 |
| `ctx.crypto.sha1(data)` | SHA-1，返回十六进制字符串 |
| `ctx.crypto.sha256(data)` | SHA-256，返回十六进制字符串 |
| `ctx.crypto.hmacSha256(key, data, encoding?)` | HMAC-SHA256；`encoding` 默认 `hex`，也支持 `base64` 等 Node 支持的编码 |
| `ctx.crypto.base64Encode(data)` | 字符串转 Base64 |
| `ctx.crypto.base64Decode(data)` | Base64 转字符串 |
| `ctx.crypto.urlEncode(data)` | `encodeURIComponent` |
| `ctx.crypto.urlDecode(data)` | `decodeURIComponent` |
| `ctx.crypto.randomHex(bytes)` | 生成指定字节数的随机十六进制字符串 |

签名提示：签名字符串要由脚本自己按业务规范拼接。HTTP 层可能会调整请求头顺序/大小写，不要依赖最终传输时的头顺序来做签名校验。

### 3.7 时间、日志和断言

- `ctx.now()`：当前毫秒时间戳，使用服务端运行时钟；测试里可注入。
- `ctx.log(...)` / `console.log(...)`：写脚本日志。日志会按环境变量值做脱敏。
- `ctx.assert(condition, message)`：条件不成立时抛出错误，步骤失败。
- `console` 只提供 `log`；请用 `ctx.log` 代替 `console.error` / `console.warn`。

### 3.8 返回值就是步骤输出

```js
return { taskId: data.task_id, count: data.items.length }
```

- 可以省略 `return`，等价于没有脚本输出。
- 返回值必须是 JSON 对象；数组、数字、字符串等会被拒绝。
- 输出上限 1 MB。
- 不需要预先声明 outputs；后续步骤直接写 `{{ steps.stepId.taskId }}`。
- 脚本输出会覆盖同名 `extract`；同名时以脚本输出为准。
- 预脚本和请求后脚本输出同名时，以请求后脚本为准。
- 不要用 `status` 作为返回键；它和步骤的 HTTP 状态字段冲突。建议使用简单的英文/数字/下划线键名。

## 4. 常见示例

### 4.1 HMAC-SHA256 签名

```js
const timestamp = String(ctx.now())
const pathAndQuery = ctx.request.url.replace(/^https?:\/\/[^/]+/, '')
const canonical = `${ctx.request.method}\n${pathAndQuery}\n${timestamp}`
const signature = ctx.crypto.hmacSha256(ctx.env.API_SECRET, canonical)

ctx.setHeader('X-Timestamp', timestamp)
ctx.setHeader('X-Sign', signature)
```

> 脚本沙箱没有 `URL` 对象，请像上面这样用字符串处理 URL。

### 4.2 对 query 排序后签名

```js
const rawQuery = ctx.request.url.split('?')[1]?.split('#')[0] ?? ''
const pairs = rawQuery === ''
  ? []
  : rawQuery.split('&').map((part) => {
      const index = part.indexOf('=')
      const key = index < 0 ? part : part.slice(0, index)
      const value = index < 0 ? '' : part.slice(index + 1)
      return [decodeURIComponent(key), decodeURIComponent(value)]
    })

pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
const canonical = pairs.map(([key, value]) => `${key}=${value}`).join('&')
const signature = ctx.crypto.hmacSha256(ctx.env.API_SECRET, canonical)
ctx.setHeader('X-Sign', signature)
```

### 4.3 取 token、写回环境变量、设置当前请求头

```js
if (!ctx.env.ACCESS_TOKEN) {
  // 同源接口示例；跨域时把 token 域名加入环境的允许域名
  const tokenUrl = ctx.request.url.replace(/\/[^/]*$/, '/token')
  const response = await ctx.fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId: ctx.env.ERP_CLIENT_ID,
      clientSecret: ctx.env.ERP_CLIENT_SECRET,
    }),
  })

  ctx.assert(response.ok, `获取令牌失败（HTTP ${response.status}）`)
  const data = response.json()
  ctx.assert(typeof data.token === 'string' && data.token !== '', '响应里没有 token')

  ctx.env.set('ACCESS_TOKEN', data.token)
}

ctx.setHeader('Authorization', 'Bearer ' + ctx.env.ACCESS_TOKEN)
```

要点：

- 取 token 的请求也走环境白名单；token 接口在另一个域名时，先把那个域名加入环境的允许域名。
- `ctx.env.set` 写回后，本次运行后面的步骤和下一次调用都能读到。
- 当前请求的 `{{ env.ACCESS_TOKEN }}` 在预脚本前已经解析，所以这里用 `ctx.setHeader`。
- 预脚本在每次重试/轮询都会跑；用 `if (!ctx.env.ACCESS_TOKEN)` 避免每次都取。

### 4.4 表单方式取 token

```js
const body = [
  'grant_type=client_credentials',
  'client_id=' + encodeURIComponent(ctx.env.CLIENT_ID),
  'client_secret=' + encodeURIComponent(ctx.env.CLIENT_SECRET),
].join('&')

const response = await ctx.fetch(ctx.env.TOKEN_URL, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body,
})

ctx.assert(response.ok, `获取令牌失败（HTTP ${response.status}）`)
ctx.env.set('ACCESS_TOKEN', response.json().access_token)
ctx.setHeader('Authorization', 'Bearer ' + ctx.env.ACCESS_TOKEN)
```

> 沙箱没有 `URLSearchParams`，表单体请像上面这样用 `encodeURIComponent` 拼字符串。

### 4.5 请求后断言并取出任务号

```js
const data = ctx.response.data
ctx.assert(data && data.code === 0, '业务失败：' + (data?.message ?? ctx.response.status))
return { taskId: data.data.task_id }
```

后续步骤：

```json
"url": "https://api.example.com/tasks/{{ steps.step1.taskId }}"
```

### 4.6 从 HTML 或文本里提取 token

```js
const html = ctx.response.body ?? ''
const match = html.match(/name="csrf_token"\s+value="([^"]+)"/)
ctx.assert(match, '响应里没有 csrf_token')
return { csrfToken: match[1] }
```

### 4.7 用请求后脚本缓存刷新后的 token

```js
const data = ctx.response.json()
ctx.assert(data && data.access_token, '刷新 token 的响应不完整')
ctx.env.set('ACCESS_TOKEN', data.access_token)
return { refreshed: true }
```

## 5. 脚本运行环境

脚本不是完整的 Node 或浏览器环境，而是精简的 JavaScript 沙箱：

- 可用：`JSON`、`Math`、`Date`、`Promise`、`RegExp`、`encodeURIComponent`、`decodeURIComponent`、`ctx`、`console.log` 等标准 JavaScript 能力。
- 不可用：`URL`、`URLSearchParams`、`TextEncoder`、`Buffer`、`atob` / `btoa`、`fetch`、`require`、`process`、`setTimeout`、`import`、Node 内置模块、npm 包。
- 需要网络：用 `await ctx.fetch(...)`。
- 需要 Base64：用 `ctx.crypto.base64Encode` / `base64Decode`。
- 需要 URL 解析：用字符串处理或 `ctx.setQueryParam`。
- 需要随机数：用 `ctx.crypto.randomHex`。
- 需要时间：用 `ctx.now()`。
- 不能用定时器；需要等待请直接 `await ctx.fetch` 或 `await Promise.resolve()`。

## 6. 限制和边界

| 项目 | 限制 |
| --- | --- |
| 单个脚本代码 | 64 KB |
| 单次脚本执行 | 10 秒，且不能超过工具剩余总时间 |
| 脚本返回对象 | 1 MB |
| 脚本日志 | 200 行、1 MB |
| 环境变量名 | 100 字符，字母/下划线开头，只含字母数字下划线 |
| 二进制请求体 | `ctx.request.body` 为 `null`，脚本不修改时按原字节发送 |
| 二进制响应 | `body` / `data` / `json()` / `text()` 为 `null` |
| 逐跳请求头 | `Host`、`Content-Length`、`Accept-Encoding` 等会被过滤 |
| 网络 | 只能通过 `ctx.fetch`，并受环境白名单、私网开关、重定向和响应大小限制 |

脚本抛错、超时、返回非 JSON 对象、输出过大或日志超限，都会让**当前步骤失败**，不会静默跳过，也不会自动重试脚本本身。

## 7. AI 生成

在预请求或请求后脚本面板点「AI 生成」：

1. 输入你的要求，例如“先从同源 /token 接口取 access_token，写回 ACCESS_TOKEN，再用它设置 Authorization；如果已有 ACCESS_TOKEN 就跳过”。
2. 服务端把当前步骤的请求结构、录制样例（敏感请求头的值会打码，body 会截断）、环境变量名称和脚本 API 发给当前配置的模型。
3. 模型返回 `{ code, explanation }`；服务端只做语法检查，**不会真实执行、不会发请求、不会写环境变量**。
4. 弹窗展示代码和说明；你点「应用」后才会写入编辑器。
5. 之后仍然是「保存草稿」→「试运行」→「发布」。

注意：

- AI 看不到环境变量的值，只看到变量名；代码里应写 `ctx.env.NAME`。
- 如果脚本要引用具体的 `ctx.inputs.foo` 或前序步骤输出名，最好在要求里直接写出来。
- 模型可能生成使用不可用 API 的代码（例如 `fetch`、`URL`、`Buffer`）；应用前先看一眼，试运行会报错。
- 未配置 AI 服务时会提示去「AI 设置」；本地模型不需要 API Key。
- 不会自动应用、自动保存或自动发布。

## 8. 常见问题与排错

### 8.1 脚本日志在哪里看

试运行结果里每个步骤下方有「脚本日志（N 行）」，点开即可。运行记录页不保存脚本日志；脚本失败时，错误信息末尾会带最近几行脱敏日志。

### 8.2 为什么 `{{ env.XXX }}` 没拿到脚本新写的值

当前请求的模板在预脚本之前解析。当前请求请用 `ctx.setHeader`、`ctx.setQueryParam` 或直接改 `ctx.request`；写回的环境变量是给后续步骤和下一次调用用的。

### 8.3 为什么 `ctx.fetch` 被拒绝

常见原因：

- token 接口的域名不在环境的「允许访问的域名」里。
- 目标解析到内网/回环地址，但环境没有打开「允许访问内网地址」。
- URL 不是 http(s)。
- 响应超过环境/工具限制。

错误信息会指出具体原因；把域名加到环境里即可。

### 8.4 为什么 `ctx.response.data` 是 `null`

响应不是 JSON、内容类型不是 JSON，或者响应是二进制。可以用 `ctx.response.body` 当文本处理；二进制响应只能看状态码和响应头。

### 8.5 为什么脚本在轮询时重复执行

预请求脚本在每次实际发送前都会执行，包括 GET 重试和轮询的每次尝试。这是为了让时间戳、nonce、签名保持新鲜。需要避免重复取 token 时，先判断 `ctx.env.ACCESS_TOKEN` 是否已存在。

### 8.6 为什么发布后没看到脚本日志

脚本日志只用于试运行调试，不写入运行记录表；这是为了不增加数据库迁移。失败时错误信息会带最后几行日志。

### 8.7 保存或发布时没有提示语法错误

保存草稿会校验工具定义的结构和引用，但不会编译脚本；发布本身也不会编译脚本。脚本语法错误通常在试运行/实际运行时以 `脚本语法错误：...` 报出，所以发布前建议先试运行一次。AI 生成接口会先做语法检查。

### 8.8 脚本能不能改响应、改最终输出

不能。请求后脚本可以读响应、断言、产出值给后续步骤，但不会改写原始响应，也不直接改最终输出。最终输出仍由工具的 JSON/文件输出配置决定。

### 8.9 脚本能不能读文件、执行命令、用 npm 包

不能。脚本只有 `ctx`、标准 JavaScript 和 `console.log`；网络只能走 `ctx.fetch`。需要另一个接口就加到工具步骤里，或在脚本里用 `ctx.fetch`。

### 8.10 脚本能不能写环境变量

可以。`ctx.env.set(name, value)` 会在脚本成功后加密写回，下一次调用和同环境其他工具都能读到。脚本失败不写；脚本成功后主请求失败也不回滚。

### 8.11 旧工具会受影响吗

不会。v1/v2 工具不加脚本时按原样运行；编辑器添加脚本时升级到 v3，之后即使清空最后一个脚本也保持 v3。脚本随工具定义存现有 JSON，没有数据库表结构变更。

## 9. 快速参考

```js
// 请求
ctx.request.method
ctx.request.url
ctx.request.headers
ctx.request.body
ctx.setHeader('X-Test', '1')
ctx.getHeader('authorization')
ctx.deleteHeader('cookie')
ctx.setQueryParam('page', '2')

// 响应（仅请求后脚本）
ctx.response.status
ctx.response.headers
ctx.response.body
ctx.response.data
ctx.response.text()
ctx.response.json()

// 环境变量
ctx.env.NAME
ctx.env.set('NAME', 'value')

// 其他步骤
ctx.inputs.foo
ctx.steps.step1.status
ctx.steps.step1.taskId

// 网络
await ctx.fetch(url, { method, headers, body })

// 加密
ctx.crypto.md5(data)
ctx.crypto.sha1(data)
ctx.crypto.sha256(data)
ctx.crypto.hmacSha256(key, data, 'hex')
ctx.crypto.base64Encode(data)
ctx.crypto.base64Decode(data)
ctx.crypto.urlEncode(data)
ctx.crypto.urlDecode(data)
ctx.crypto.randomHex(16)

// 调试
ctx.now()
ctx.log('debug', value)
console.log('debug', value)
ctx.assert(condition, 'message')

// 输出
return { taskId: '...' }
```
