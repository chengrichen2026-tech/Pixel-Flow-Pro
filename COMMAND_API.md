# Pixel Flow Structured Command API v1

Pixel Flow 扩展通过 `ws://127.0.0.1:43128/canvas` 连接本机 Bridge，Codex 通过 `pixel-flow` MCP 调用结构化命令，无需用鼠标操作画布。Bridge 只监听 `127.0.0.1`。

## Codex 工具

- `pixel_flow_status`：Bridge 和扩展连接状态。
- `pixel_flow_get_state`：读取画布列表、当前项目、节点、连线、选中项与 `revision`。
- `pixel_flow_get_products`：读取产品素材库的素材名称与当前标签。
- `pixel_flow_get_library`：按 `all / prompts / products / references` 读取规范化资产库记录，并报告缺失的图片资源。
- `pixel_flow_inspect_storage`：读取当前浏览器图片资产数量、占用、保留量和可安全清理量。
- `pixel_flow_cleanup_storage`：经唯一 `requestId` 与最新 `expectedRevision` 确认后，删除未被任何画布或资产库引用的图片。
- `pixel_flow_import_library`：接收 Agent 已整理和打标的数据；默认只预览，`apply=true` 时写入。支持 `merge / replace`。
- `pixel_flow_auto_tag_products`：按素材名称推导产品系列与“包装盒/铝箔”标签；默认预览，`apply=true` 时写入。
- `pixel_flow_create_canvas`：新建并打开画布。
- `pixel_flow_import_image`：从绝对本地路径、Base64 Data URL 或已有 `assetId` 创建画布图片节点；可用 `targetTaskId` 在创建时直接连接任务。
- `pixel_flow_upscale_image`：一步导入或选择图片，创建并默认启动分块放大；支持 sourceNodeId / filePath / imageDataUrl / assetId 四选一，2/4/8倍，默认API Sunburst。
- `pixel_flow_get_upscale_task`：只读查询权威TaskRun状态、进度、目标尺寸和结果节点；只有completed时返回finalResults。
- `pixel_flow_regenerate_upscale_tile`：指定taskId和tileId，重生单块并重新拼合。
- `pixel_flow_create_task`：新建生图任务，可设提示词、`api / browser / team / team_web / gemini` 模式、团队模型 `flare / sunburst`、比例、位置和输入节点。
- `pixel_flow_run_task`：执行指定任务。
- `pixel_flow_download_image`：将图片或生成结果写到指定的绝对路径。
- `pixel_flow_execute`：执行一条或多条底层命令。
- `pixel_flow_get_task`：超时后按 `requestId` 查询结果，避免重复写入。

## 底层命令

- `canvas.create` / `canvas.open` / `canvas.delete`
- `image.upscale`（sourceNodeId / imageDataUrl / assetId 三选一，scale、generationMode、run；run默认true，false仅创建任务）
- `image.create`（接收 `imageDataUrl` 或已有 `assetId`，创建画布图片节点，并可选连接 `targetTaskId`）
- `task.create` / `task.run` / `task.recoverTeamResult` / `task.duplicate` / `task.delete`
- `node.move` / `node.delete`
- `asset.deleteIfUnused`（仅删除指定且未被任何画布、图片容器、提示词封面或素材库引用的底层图片资产）
- `storage.inspect`（读取存储统计，不修改数据）
- `storage.cleanup`（删除全部未引用且已超过 10 分钟保护期的图片资产）
- `run.list`（读取当前画布或指定任务的权威 TaskRun 记录，可按 `taskId` 收窄）
- `run.delete`（只删除明确指定且属于当前 TaskRun schema 的运行记录，用于临时验收清理）
- `history.undo`
- `library.autoTagProducts`（`preview=true` 只返回拟变更，`preview=false` 写入并通知素材库刷新）
- `library.import`（接收规范化的提示词、产品图或图库数据；API 本身不调用 AI，也不负责识图）

## Agent 与导入 API 的责任边界

Agent 负责读取本地文件或表格、识别图片内容、生成名称和标签，并把结果整理成规范化条目。Pixel Flow 只负责数据校验、预览、冲突处理、图片资产写入、素材库刷新和写后回读。

提示词条目：

```json
{
  "name": "粉色丝绸产品海报",
  "content": "生成柔粉丝绸背景的产品海报……",
  "tags": ["生活方式", "粉色"],
  "imageDataUrl": "data:image/png;base64,..."
}
```

产品图或图库条目：

```json
{
  "name": "durex-pd-003｜超薄尊享三合一14只装｜包装盒",
  "tags": ["超薄系列", "包装盒"],
  "imageDataUrl": "data:image/png;base64,..."
}
```

`imageDataUrl` 必须是 Base64 Data URL。提示词示例图可省略；产品图和图库图片必须提供 `imageDataUrl`，或引用扩展中已存在的 `assetId`。`merge` 按同库同名更新或新增；`replace` 用本次条目替换指定库的记录，但不会主动删除可能仍被画布引用的底层图片资产。

直接把本地图片放入画布时，优先调用 `pixel_flow_import_image`。`filePath` 必须是绝对路径，且扩展名为 `png / jpg / jpeg / webp / gif`；`filePath`、`imageDataUrl`、`assetId` 必须且只能提供一个。命令返回新建图片节点的 `nodeId` 与 `assetId`，后续可直接传给 `pixel_flow_create_task.sourceNodeIds`。使用 `targetTaskId` 时，图片创建后会同时写入该任务的输入边。

所有写操作必须使用唯一 `requestId`，并传入最近 `pixel_flow_get_state` 返回的 `expectedRevision`。如果 revision 冲突，先重新读取状态，不要盲目重试写操作。一个请求只能包含一条写命令；批量仅支持 `run.list`、`storage.inspect`、`upscale.capabilities` 和 `upscale.inspect` 等只读命令，避免部分写入后整体失败。

`task.run` 只表示运行请求已被当前扩展接受；最终完成必须继续用 `pixel_flow_get_state` 和 `run.list` 回读 TaskRun 终态、结果节点、资产与输出边。`task.recoverTeamResult` 必须同时传入 `projectId`、`taskId` 和已知 `jobId`，只恢复已有团队结果，不新建生图请求。

## 运维

```bash
npm run bridge:install
npm run bridge:status
npm run bridge:uninstall
```

MCP 配置位于 `~/.codex/config.toml` 的 `[mcp_servers.pixel-flow]`。新建 Codex 任务后会加载该工具。

## 一步图片放大

```json
{
  "op": "image.upscale",
  "sourceNodeId": "image-实际节点ID",
  "scale": 2,
  "generationMode": "api",
  "apiImageModel": "gpt-image-2.5-sunburst"
}
```

当前已有pixel_flow_execute即可调用上述命令；专用MCP工具在重载MCP连接/新聊天后可发现。filePath只由专用MCP工具读取，本机浏览器不读取任意本地文件路径。所有写入仍需唯一requestId与最新expectedRevision。

返回taskId、sourceNodeId、accepted和当前status；accepted不是已完成。用pixel_flow_get_upscale_task轮询status；completed后用finalResults中的nodeId调用pixel_flow_download_image。失败时保留taskId用于诊断/重试，超时先按原requestId查询，不能盲目创建重复任务。单块重生期间旧大图只放在previousResults，不冒充新成品。

### Web-img 任务

getState 返回 canvasMoveVersion 为 1 时，画布支持多选移动一次保存和一次撤销。node.move 继续用于单节点移动。

使用 task.create。本地 generationMode 可选 browser、gemini、jimeng 或 midjourney。团队使用 generationMode 为 team_web，webProvider 可选 chatgpt、gemini、jimeng 或 midjourney。省略团队平台时默认 GPT。任务箱协议 v11 支持平台筛选，旧执行机仅领取 GPT。即梦生成按钮可用后等待 1.5 秒，若仍无法确认「0积分畅用」已开启且实际单价为 0/张，再等最多 12 秒。点击前再次核对，无法确认则停止，不切换积分开关。团队任务由执行机完成校验，各即梦执行机都需要更新并重载，可用 webimg.status 确认后台标识为 38。网页任务请检查终态、结果节点及图片资产。

webimg.status 返回扩展后台版本、当前画布是否为活动标签页（canvasActive）、接单配置状态和队列数。Midjourney 按任务连接的图片自动替换输入区旧附件。网页已完成但下载失败时，使用 task.recoverMidjourney 和 taskId 补取同一条记录的 4 张图。后续重试失败或取消且没有新记录时，仍可按原卡片对应的任务地址恢复。恢复不提交新生图。成功后回读 run.list 与 getImage。

即梦首次生成已在平台完成、画布仍失败且没有结果时，可以使用 task.recoverJimeng 补取单图。传入 taskId、平台 workspace 数字字符串和 recordId。记录标识在重新打开页面后可能变化，可同时提供网页预览路径中已验证的 32 位 assetKey 进行精确匹配。仅对同一工作区、提示词匹配的图片执行下载。写后检查 run.list、结果节点和 getImage。

已完成的即梦单图可用 task.checkJimengOriginal 核对后台下载。传入 taskId 和该任务的 workspace 数字字符串。它在后台打开原工作区，匹配提示词，下载官方文件，用 SHA-256 比对画布资产，返回 sameBytes 和尺寸。该命令不触发生成，不修改任务或画布。webimg.status 的 webProgress 可查看后台检查次数、刷新次数、工作区、预览数和下载状态。webTaskActivations 为当前后台进程观察到的任务标签激活次数，进程重启会重置。

webimg.status 的 canvasActive 说明画布标签在本窗口内是否选中，canvasWindowSelected 说明画布窗口是否为最近获得焦点的 Chrome 窗口。webTaskActivations 为本次后台进程启动以来受管任务标签页被选中的次数，重启后清零。webProgress 返回运行中的网页任务阶段、发现记录与否、刷新次数和取图状态。

本地 Gemini 图片容器的同一批次一次只准备一项。上一项已提交、转为待人工确认或结束后再启动下一项，已提交的任务可并行生成。只重试失败项时沿用这一规则。用 `webimg.status` 核对 `geminiBatchUploadLimit` 为 1、`geminiAdapterVersion` 为 19，`webProgress` 的 `inputCount` 表示该项实际准备的参考图数量。可见上传进度持续时最多等待 90 秒，附件预览数量不符合预期时不会发送提示词。

Gemini 正在运行时，可对当前画布的任务发送单条命令 `{"op":"webimg.refresh","taskId":"task-…"}`。该命令只请求一次后台渲染检查，不切标签、不重载、也不发送提示词。`refreshed: true` 仅表示任务页确认了这一轮检查，不代表生成已完成。前台标签、非本任务标签或已经结束的任务不会被刷新。

本地即梦和 Midjourney 支持同平台并行。webProgress 中的 recordFound 表示已认领网页记录。Midjourney 的 mjStage、composerRestarts、originalChecks 分别表示准备或观察阶段、编辑器恢复次数和原图检查次数。完成后请同时核对 run.list、输出边及图片资产。

本地 Midjourney 在已绑定作品后打开「真实对话」会单独显示作品，不替换取图标签。原创建页已关闭且只取到部分图片时，复用同一个后台作品页限次补查。webimg.status 的 mjIndependentViewer 为 true 表示支持此行为。

本地 Midjourney 页面提示已完成或已取回部分原图后，后台会在同一作品上补查缺失的原图，四张收齐后一起写入。每轮结束后等 3 秒，最多快速补查 5 次，保留常规 30 秒恢复检查。补查不会重新提交生成。webimg.status 返回 mjFastRetryMs 和 mjFastRetryLimit。webProgress 的 loaded 表示已缓存的原图数，mjFastChecks 是 originalChecks 中的快速补查次数，未发生时可省略。

当 `webimg.status` 返回 `nonBlockingWebLaunch: true` 时，本机 Web 任务仍按 6 秒间隔启动标签页。间隔内其他任务的上传、提交和取消可以继续处理。图片容器返回的文字卡单独排在图片下方，图片连续编号。

## 本地存储

本地版本通过 pixel_flow_execute 调用单条命令。Bridge 已连接时使用本机 SQLite，storage.localStatus 查询本机 SQLite 状态和 revision，storage.audit 校验主库和全部图片并报告哈希与缺失数，storage.backups 只读列出本机备份时间及数量，恢复需在「存储空间」选定备份并确认。Bridge 未启动时，画布自动回到浏览器 IndexedDB 兼容模式，扩展可以打开和编辑，但 MCP、SQLite 备份及恢复不可用。重新启动 Bridge 后刷新扩展即可回到 SQLite。storage.backup 创建独立快照并在校验后返回目录名。备份存于程序同级的 backups/。每次提交使用唯一 requestId 和最新画布 expectedRevision。备份超时时先查原请求并核对快照，避免重复生成。迁移和授权扩展 ID 的方法见《本地数据与迁移.md》。
