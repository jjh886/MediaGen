# MediaGen 本地 API 接口文档

本文档面向接入 MediaGen 桌面端本地服务的应用。接口整体按 OpenAI Image API 风格设计，接入方可以把 MediaGen 当作一个本机的 OpenAI 兼容图片服务使用。

当前服务端文本接口的鉴权、插件范围和断流恢复示例见[按原请求编号查询回执](docs/api/openai-api.md#按原请求编号查询回执)。该接口要求提交和查询使用同一有效 API Key。

## 基础地址

MediaGen 默认只监听本机地址：

```text
http://127.0.0.1:18080
```

为了绕开浏览器和很多 HTTP/1.1 客户端“同一个 origin 最多约 6 条并发连接”的限制，MediaGen 默认会同时监听 10 个连续端口：

```text
http://127.0.0.1:18080
http://127.0.0.1:18081
http://127.0.0.1:18082
http://127.0.0.1:18083
http://127.0.0.1:18084
http://127.0.0.1:18085
http://127.0.0.1:18086
http://127.0.0.1:18087
http://127.0.0.1:18088
http://127.0.0.1:18089
```

这 10 个端口提供完全相同的 API。高并发调用时，建议接入方按轮询方式分配请求，例如第 1 个请求走 `18080`，第 2 个走 `18081`，一直到 `18089` 后再回到 `18080`。这样每个 `host:port` 都是不同 origin，可以显著降低 HTTP/1.1 长连接、SSE 连接被 6 并发限制卡住的概率。

## 端口配置

默认配置如下：

| 配置项                | 默认值      | 说明                                                             |
| --------------------- | ----------- | ---------------------------------------------------------------- |
| `api_address`         | `127.0.0.1` | API 监听地址                                                     |
| `api_port`            | `18080`     | 起始端口                                                         |
| `api_port_count`      | `10`        | 从起始端口开始监听多少个端口，范围 `1..32`                       |
| `api_end_port`        | 空          | 如果设置，则按 `api_port..api_end_port` 生成端口列表，最多 32 个 |
| `api_ports`           | 空          | 如果设置成端口列表，会优先使用该列表                             |
| `api_allowed_origins` | `*`         | CORS 允许来源；即使收紧配置，本机 localhost 来源仍会放行         |

端口优先级是：`api_ports` > `api_end_port` > `api_port_count`。

## 鉴权说明

调用当前 MediaGen 服务的模型和回执接口时，请在控制台创建 API Key，并通过请求头传入。后续示例里的 `local` 代表调用方配置的密钥。

```http
Authorization: Bearer <你的 MediaGen API Key>
```

真正的平台账号、Cookie、额度和排队逻辑由 MediaGen 桌面端内部管理。

## GET /v1/models

返回模型目录。使用 `id` 调用模型，按 `task_kind` 区分生成类型，用 `display_name` 展示名称。目录包含插件静态声明的型号，实际生成还需要可用账号及相应权限。每项的 `capabilities` 按模型声明列出参考价格、Token 预算、思考深度、支持的附件类型、大小和数量限制。完整能力可通过 `GET /v1/models/{model}` 查询。

```text
chatgpt-gpt-6.2
chatgpt-gpt-6
codex-gpt-6.3-astra
codex-gpt-6.2-sol
codex-gpt-6.1-terra
codex-gpt-6-luna
codex-gpt-image-2.6-flare
codex-gpt-image-2.6-sunburst
codex-gpt-live-1
codex-gpt-realtime-2.1
```

示例：

```bash
curl http://127.0.0.1:18080/v1/models
```

响应结构：

```json
{
  "object": "list",
  "data": [
    {
      "id": "codex-gpt-image-2.6-flare",
      "object": "model",
      "created": 0,
      "owned_by": "codex",
      "task_kind": "image",
      "display_name": "GPT Image 2.6 Flare",
      "capabilities": {
        "input_modalities": ["text", "image"],
        "reasoning": { "efforts": [] },
        "limits": { "max_reference_images": 16 }
      }
    }
  ]
}
```

## POST /v1/images/generations

根据文本提示词生成图片。普通响应返回 JSON；`stream=true` 时返回 SSE。

### JSON 请求示例

```bash
curl http://127.0.0.1:18080/v1/images/generations \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer local' \
  -d '{
    "model": "codex-gpt-image-2.6-flare",
    "prompt": "A clean product photo of a glass water bottle on a white desk",
    "size": "1024x1024",
    "quality": "high",
    "output_format": "png",
    "response_format": "b64_json",
    "n": 1
  }'
```

### 常用参数

| 参数                 | 类型    | 说明                                                        |
| -------------------- | ------- | ----------------------------------------------------------- |
| `model`              | string  | 必填。使用 `/v1/models` 返回的正式模型 ID                   |
| `prompt`             | string  | 必填。图片提示词                                            |
| `n`                  | number  | 图片数量，当前限制为 `1..4`                                 |
| `size`               | string  | `auto`、`1024x1024`、`1536x1024`、`1024x1536`               |
| `quality`            | string  | `auto`、`low`、`medium`、`high`                             |
| `response_format`    | string  | 只支持 `b64_json`，也可以省略                               |
| `output_format`      | string  | `png`、`jpeg`、`webp`，默认 `png`                           |
| `output_compression` | number  | `0..100`，主要用于 `jpeg` / `webp`                          |
| `background`         | string  | `auto`、`transparent`、`opaque`                             |
| `stream`             | boolean | `true` 时使用 SSE                                           |
| `partial_images`     | number  | `0..3`，会桥接给插件；Codex 返回中间图时会转发 partial 事件 |
| `moderation`         | string  | `auto`、`low`，会桥接给支持该参数的平台插件                 |
| `user`               | string  | OpenAI 兼容参数，本地服务仅接收不强依赖                     |

### JSON 响应示例

```json
{
  "created": 1779695788,
  "data": [
    {
      "b64_json": "..."
    }
  ],
  "output_format": "png",
  "quality": "high",
  "size": "1024x1024"
}
```

返回图片会按请求的 `size` 和 `output_format` 做归一化处理。也就是说，如果响应里写的是 `1024x1024`、`jpeg`，`b64_json` 解出来的图片也会是对应尺寸和格式。

## POST /v1/images/generations SSE

开启 `stream=true`：

```bash
curl -N http://127.0.0.1:18080/v1/images/generations \
  -H 'Content-Type: application/json' \
  -H 'Accept: text/event-stream' \
  -d '{
    "model": "codex-gpt-image-2.6-flare",
    "prompt": "A minimal blue cube on a white background",
    "size": "1024x1024",
    "quality": "low",
    "stream": true,
    "partial_images": 0
  }'
```

MediaGen 的最终完成事件保持 OpenAI 图片流风格，同时额外增加了几个本地增强事件，方便前端展示排队状态并保持连接不断开。

### 本地增强事件

```text
event: image_generation.started
data: {"type":"image_generation.started","request_id":"...","model":"codex-gpt-image-2.6-flare"}

event: image_generation.queued
data: {"type":"image_generation.queued","request_id":"...","queued":0,"ahead":0,"queue_position":1,"active":0,"max_concurrent":64}

event: image_generation.account_queued
data: {"type":"image_generation.account_queued","request_id":"...","platform":"chatgpt","reason":"busy","ahead":1,"queue_position":2}

event: heartbeat
data: {"type":"heartbeat"}
```

说明：

- `started` 表示 SSE 连接已经建立，请求已经进入本地流程。
- `queued` 表示进入全局图片任务队列。
- `account_queued` 表示平台账号暂时忙、冷却或并发占满，正在等可用账号。
- `heartbeat` 默认约 10 秒一次，用来避免前端、代理或客户端认为连接空闲而断开。

### 最终完成事件

```text
event: image_generation.completed
data: {"type":"image_generation.completed","b64_json":"...","created_at":1779695864,"size":"1024x1024","quality":"low","output_format":"png"}
```

接入方如果只想兼容 OpenAI 风格，可以忽略非 `image_generation.completed` / `error` 的事件。

## POST /v1/images/edits

根据参考图和提示词进行图片编辑。接口支持两种传图方式：

1. JSON：使用 `images[].image_url`，可传远程 URL 或 data URL。
2. multipart/form-data：兼容 OpenAI SDK 常见的文件上传字段。

### JSON 请求示例

```bash
curl http://127.0.0.1:18080/v1/images/edits \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "codex-gpt-image-2.6-flare",
    "prompt": "Keep the product, change the background to a clean kitchen counter",
    "images": [
      {
        "image_url": "data:image/png;base64,..."
      }
    ],
    "size": "1024x1024",
    "output_format": "png"
  }'
```

### multipart 请求示例

```bash
curl http://127.0.0.1:18080/v1/images/edits \
  -F model=codex-gpt-image-2.6-flare \
  -F prompt='Change the background to a clean kitchen counter' \
  -F image='@/absolute/path/input.png' \
  -F size=1024x1024 \
  -F output_format=png
```

编辑接口也支持 `stream=true`，最终事件类型是：

```text
event: image_edit.completed
data: {"type":"image_edit.completed","b64_json":"...","created_at":1779695864,"size":"1024x1024","quality":"auto","output_format":"png"}
```

当前本地桌面端不提供 OpenAI Files API，所以 `file_id` 不可用。`mask` 当前由 Codex 编辑流程支持；其它平台不支持时会返回 OpenAI 风格错误。

### 编辑接口参数

编辑接口复用生成接口里的 `model`、`prompt`、`n`、`size`、`quality`、`response_format`、`output_format`、`output_compression`、`background`、`stream`、`partial_images`、`moderation` 和 `user`。另外还有：

| 参数             | 类型        | 说明                                                        |
| ---------------- | ----------- | ----------------------------------------------------------- |
| `images`         | array       | JSON 传图时使用，至少传一个 `images[].image_url`            |
| `image`          | file        | multipart 传图时使用；也兼容 `image[]`、`image[0]` 等字段名 |
| `input_fidelity` | string      | `high`、`low`，会桥接给支持参考图保真度的平台插件           |
| `mask`           | file/object | Codex 编辑支持；其它平台不支持时返回 OpenAI 风格错误        |

MediaGen 的平台插件只做桥接：API 层负责校验和归一化参数，插件从上下文里读取 `size`、`quality`、`output_format`、`background`、`partial_images`、`moderation`、`input_fidelity`、`mask` 等字段并尽量转发给真实平台。真实平台不支持的能力会以 OpenAI 风格错误返回。

## POST /v1/images/variations

当前不支持，会返回错误。接入方不要依赖该接口。

## 错误响应

普通 JSON 请求失败时，返回 OpenAI 风格错误：

```json
{
  "error": {
    "message": "模型 not-a-real-model 不存在",
    "type": "invalid_request_error",
    "param": null,
    "code": "model_not_found"
  }
}
```

SSE 请求失败时，会发送：

```text
event: error
data: {"error":{"message":"模型 not-a-real-model 不存在","type":"invalid_request_error","param":null,"code":"model_not_found"},"request_id":"..."}
```

## 并发接入建议

图片生成通常是长耗时请求，尤其 SSE 会长时间占用连接。为了避免 HTTP/1.1 单 origin 6 并发限制，建议：

1. 启动时先请求任意端口的 `/v1/models`，确认服务可用。
2. 维护端口池 `18080..18089`。
3. 生成或编辑请求按轮询分发到不同端口。
4. SSE 客户端只把 `image_generation.completed`、`image_edit.completed` 和 `error` 当作最终状态，其它事件用于 UI 提示和保活。

简单端口选择示例：

```js
const ports = [18080, 18081, 18082, 18083, 18084, 18085, 18086, 18087, 18088, 18089]
let next = 0

function pickBaseUrl() {
  const port = ports[next % ports.length]
  next += 1
  return `http://127.0.0.1:${port}`
}
```
