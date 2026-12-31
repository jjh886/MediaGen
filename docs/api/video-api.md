# OpenAI 兼容视频接口

本文说明当前 MediaGen 已实现的接口。豆包（`doubao-api`）与 Grok 共用 `/v1/videos`，通过 `model` 选择插件；没有单独的豆包专用路由。控制台「接口文档 → 视频」提供可复制的调用示例。

## 准备

1. 在控制台登录对应平台账号，将账号池授权给调用方的 API Key。
2. 使用 `GET /v1/models` 查询 `task_kind=video` 的模型。模型在目录中不代表账号一定有使用权限或剩余额度。
3. 设置服务地址和密钥环境变量：

```sh
export BASE_URL="http://127.0.0.1:18080"
export MEDIAGEN_API_KEY="你的 MediaGen API Key"
```

## 豆包模型

| model                        | 名称                           | 输入                   |
| ---------------------------- | ------------------------------ | ---------------------- |
| `seedance-2-6`               | Seedance 2.6（豆包工作）       | 文本、图片、音频、视频 |
| `seedance-2-6-flash`         | Seedance 2.6 Flash（豆包工作） | 文本、图片、音频、视频 |
| `doubao-api-seedance-2-5`    | Seedance 2.5                   | 文本、图片、音频、视频 |
| `doubao-api-seedance-2`      | Seedance 2.0                   | 文本、图片、音频、视频 |
| `doubao-api-seedance-2-fast` | Seedance 2.0 Fast              | 文本、图片、音频、视频 |
| `doubao-api-seedance-2-mini` | Seedance 2.0 Mini              | 文本、图片、音频、视频 |

所有豆包视频型号均按任务新建独立的豆包工作会话，通过内置生成工具提交，按原会话恢复。工作会话即使没有生成视频也可能消耗订阅额度。具体型号需具备相应权限，团队点数和通用视频次数不能证明该权限。无需安装 CLI，不使用画布或方舟。

工作模式可用 `{"model":"seedance-2-6-flash","prompt":"一只蓝色陶瓷杯，旁边树叶轻轻摇动","seconds":4,"size":"1280x720","resolution":"720p"}` 提交。插件在交付前检查回执中的型号和视频规格。旧型号继续使用原来的模型 ID。插件仅在单条任务参数一致且平台给出明确的生成二选一时自动确认。预估工具不可用时也可能消耗订阅点数。遇到素材缺失、额外付款或规格变更需要人工处理。

## 创建视频

`POST /v1/videos` 支持 JSON 和 multipart/form-data，返回 HTTP 200 及异步任务对象。无需传 `async`、`sync` 或 `stream`；不提供视频 SSE 流。

| 字段               | 类型           | 必填 | 说明                                                                                |
| ------------------ | -------------- | ---- | ----------------------------------------------------------------------------------- |
| `model`            | string         | 是   | 上表中的模型 ID，或模型目录中的其他视频模型                                         |
| `prompt`           | string         | 是   | 最多 32000 字符                                                                     |
| `seconds`          | integer/string | 否   | 豆包默认 10 秒。2.0 Fast 支持 4–15 秒，其他型号在 4–30 秒内由平台校验               |
| `size`             | string         | 否   | 豆包默认 `1280x720`，格式为正整数 `宽x高`，用于推导比例，不保证精确输出像素         |
| `quality`          | string         | 否   | 默认 `standard`；当前豆包插件不使用此字段选择清晰度                                 |
| `resolution`       | string         | 否   | 豆包工作视频只接受 `720p`（默认）。指定其他清晰度会在发起工作会话前被拒绝。         |
| `input_reference`  | object/文件    | 否   | 参考图：JSON `{file_id}`、`{image_url}`，或 multipart 图片文件                      |
| `input_references` | array<object>  | 否   | 多图扩展，每项结构同 `input_reference`；multipart 使用重复字段 `input_references[]` |
| `audio_reference`  | object         | 否   | 仅 JSON，单条 WAV 或 MP3，可传 `{file_id}` 或 `{filename, file_data}`。             |
| `video_reference`  | object         | 否   | 仅 JSON，参考视频扩展；使用 `{file_id}` 或 `{filename, file_data}`                  |
| `audio_references` | array<object>  | 否   | 多音频，每项同 `audio_reference`，与单条字段互斥。                                  |
| `video_references` | array<object>  | 否   | 多视频，每项同 `video_reference`，与单条字段互斥。                                  |
| `user`             | string         | 否   | 终端用户标识                                                                        |

豆包比例可通过尺寸表达，例如 `1280x720` → `16:9`、`720x1280` → `9:16`、`1024x1024` → `1:1`、`960x1280` → `3:4`、`1280x960` → `4:3`、`1680x720` → `21:9`。当前具体模型还需支持所选比例；不支持时失败，不近似替换。

### 文生视频

```sh
curl "$BASE_URL/v1/videos" \
  -H "Authorization: Bearer $MEDIAGEN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "doubao-api-seedance-2-fast",
    "prompt": "云层缓慢流过山谷，镜头平稳向前推进",
    "seconds": "4",
    "resolution": "720p",
    "size": "1280x720"
  }'
```

响应包含以下字段，`id` 用于后续查询：

```json
{
  "id": "video_example",
  "object": "video",
  "model": "doubao-api-seedance-2-fast",
  "status": "queued",
  "progress": 0,
  "seconds": "4",
  "size": "1280x720",
  "quality": "standard"
}
```

### 参考图生成视频

参考图为 PNG、JPEG 或 WebP，数量和大小由具体模型决定。

```sh
curl "$BASE_URL/v1/videos" \
  -H "Authorization: Bearer $MEDIAGEN_API_KEY" \
  -F 'model=doubao-api-seedance-2-fast' \
  -F 'prompt=让参考图中的人物自然转身，保持外貌一致' \
  -F 'seconds=10' \
  -F 'size=720x1280' \
  -F 'input_reference=@reference.png'
```

JSON 可使用 `"input_reference":{"file_id":"上传返回的 ID"}`，或 `"input_reference":{"image_url":"data:image/png;base64,..."}`；也支持远程图片 URL。

### 参考视频生成视频

使用 `doubao-api-seedance-2-fast`，最多 1 个 MP4/MOV。先上传文件：

```sh
curl "$BASE_URL/v1/files" \
  -H "Authorization: Bearer $MEDIAGEN_API_KEY" \
  -F 'purpose=assistants' \
  -F 'file=@reference.mp4'
```

将上传返回的 `id` 填入 `video_reference.file_id`：

```sh
curl "$BASE_URL/v1/videos" \
  -H "Authorization: Bearer $MEDIAGEN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "doubao-api-seedance-2-fast",
    "prompt": "参考图1是杯子，参考音频1是敲击声，参考视频1是光影。杯子随敲击声轻晃。",
    "input_reference": {"file_id":"file_image"},
    "audio_reference": {"file_id":"file_audio"},
    "seconds": "10",
    "size": "1280x720",
    "video_reference": {"file_id": "file_example"}
  }'
```

也可传 `video_reference: {"filename":"reference.mp4","file_data":"data:video/mp4;base64,..."}`。较大文件可以先上传再引用。参考片时长上限由豆包工作校验。

参考音视频只接受 JSON，不接受远程 URL 或服务器文件路径。图片、音频和视频分别按各自数组顺序从 1 开始编号。例如 `"audio_references":[{"file_id":"file-a"},{"file_id":"file-b"}]` 中的第二个文件对应 `@参考音频2`，`video_references` 同理。数量以所选模型的 `attachment_limits` 为准，未声明单类上限时仍需满足总附件上限和上游校验。请在提示词中说明素材用途，插件会补齐工具名、型号和生成规格。聊天中分析视频应使用 `/v1/responses` 的 `input_file` 或 `/v1/chat/completions` 的 `file`，与此处的视频生成不同。

## 查询、下载和管理

| 方法   | 路径                            | 说明                                                                                        |
| ------ | ------------------------------- | ------------------------------------------------------------------------------------------- |
| GET    | `/v1/videos`                    | 当前 Key 的视频列表；`after` 游标、`limit=1..100`（默认 20）、`order=asc/desc`（默认 desc） |
| GET    | `/v1/videos/{video_id}`         | 查询状态与失败信息                                                                          |
| GET    | `/v1/videos/{video_id}/content` | 下载视频；有封面时支持 `?variant=thumbnail`                                                 |
| POST   | `/v1/videos/{video_id}/cancel`  | 取消未结束任务（MediaGen 扩展）；已结束返回 409                                             |
| DELETE | `/v1/videos/{video_id}`         | 删除已结束任务；执行中需先取消                                                              |

状态为 `queued`、`in_progress`、`completed` 或 `failed`。取消也映射为 `failed`，错误码为 `video_cancelled`。创建成功仅表示任务被接受，平台权限或生成失败可能在后续任务的 `error` 中返回。

控制台显示“需要接管”时，视频接口保持 `in_progress`。完成验证后，同一账号下等待验证的视频会按原任务 ID 自动继续。请继续查询原 ID，避免重复提交。

```sh
export VIDEO_ID="创建返回的 video_id"
curl "$BASE_URL/v1/videos/$VIDEO_ID" \
  -H "Authorization: Bearer $MEDIAGEN_API_KEY"
# 确认 status=completed 后下载
curl "$BASE_URL/v1/videos/$VIDEO_ID/content" \
  -H "Authorization: Bearer $MEDIAGEN_API_KEY" \
  --output result.mp4
```

未完成时下载返回 409。下载接口流式转发视频字节，任务 JSON 不包含视频 Base64。文件与任务均按 API Key 隔离，所有步骤须使用同一 Key。遇到账号验证，需在控制台完成验证；微信通知需预先绑定和配置。

豆包工作可能先回复受理，再通过另一条消息发送视频。插件匹配同一次请求的型号回执和成品卡片，校验规格后读取下载链接。卡片已生成但地址未同步时，最多再等 5 分钟，每 5 秒重新查询原件地址。插件只交付平台标记为无水印的原件，未获授权时报告权限错误。等待不会重新提交生成。到时仍未就绪则报告 `download_pending`；登录失效或需要人工验证时立即返回相应错误。

上表中的豆包视频模型通过会话生成。团队账号的月度点数和视频剩余次数分别显示，视频次数未区分具体型号，不能用来判断型号权限。

账号额度耗尽时报告 `quota_exhausted`，有有效重置时间时错误原因包含 `retry after N seconds`。当日免费次数用完报告 `insufficient_quota`，订阅权限不足报告 `account_permission_denied`。客户端应检查任务的 `status` 和 `error`。

插件视频结果兼容 `download: {url, authorization: "url"}` 下载描述符与已有 URL 字段。对调用方仍通过 `/v1/videos/{video_id}/content` 下载，账号及 API Key 权限要求保持一致；未支持的下载鉴权方式不会被当作可用结果。
