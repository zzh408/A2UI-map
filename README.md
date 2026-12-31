# 市中心漫步 · Windows A2UI 地图 1.2.0

只演示一个问题，「帮我看看市中心有哪些适合步行参观的景点」。初始显示 **10 处**。点 **只看博物馆** 后，标记、列表和数量一起变成 **3 处**，保留编号 1、4、8。点 **显示全部景点** 可恢复。示意地图和步行道全部合成，不表示真实地点、距离或可通行路线。

## 打开方式

| 用途       | 操作                                                         | 需要什么                                                     |
| ---------- | ------------------------------------------------------------ | ------------------------------------------------------------ |
| 无密钥回放 | 双击 [a2ui-map-offline.html](a2ui-map-offline.html)。可只复制这一个文件到别处 | 近期 Edge 或 Chrome。可断网                                  |
| 正式版     | 解压完整目录，双击 [start.cmd](start.cmd)，保留命令行窗口。浏览器没有自动打开时访问 [本机页面](http://127.0.0.1:4319/) | [Node.js](https://nodejs.org/) 22.15 或更高版本并加入 PATH。本机验证用 24.16.0。预构建页面已附，无需 npm 安装、Python 或地图服务 |

初次启动会从 [模板](.env.example) 复制出空密钥的 `.env`，已有文件会保留。服务只绑定 127.0.0.1。再次双击会复用本目录正在运行的新版服务。若另一目录或旧版本占用 4319，先关闭相应服务。PowerShell 中可执行 `.\start.cmd --no-open` 静默启动、`.\start.cmd --check` 检查配置、`.\start.cmd --stop` 停止本目录的服务。

**MiniCPM 全双工 + DeepSeek 文字及手动录音** 可一起使用。把 `.env` 中的 `REALTIME_PROVIDER` 设为 `minicpm`，填好 `MODELBEST_API_KEY`。再把 `MODEL_PROVIDER` 和 `STT_PROVIDER` **都设为 `deepseek`**，填好 `DEEPSEEK_API_KEY`。两项 DeepSeek 接口共用这个字段，其他供应商的密钥可留空。不要把密钥填到 `.env.example` 中。

右上角切换 **400 × 540** 和 **480 × 640**。它们是应用画布的 CSS 像素，不包含浏览器外框。地图上的数字与列表编号一致，紫色为博物馆。点标记可在列表中找到对应行，点列表行会高亮标记。底部 **A2UI 消息** 在列表区域展开，点击每个标题可查看实际 JSON。两处内容各自滚动。

## 加速模式与纯云端

本机低延迟配置为 `SPEECH_ACCELERATION=windows`、`MODEL_PROVIDER=deepseek`、`DEEPSEEK_THINKING=disabled` 和 `NETWORK_WARMUP=page`，另填 `DEEPSEEK_API_KEY`。需要 Windows PowerShell 5.1、System.Speech 和已安装的简体中文桌面语音识别及播报包。录音停在本机，真实模型收到转写文字并决定筛选。模型失败或返回未知意图时保留当前地图。录音和模型结果均不缓存。

左上角 **加速 ⇄ 云端** 显示当前选择。结束通话后点击切换，不影响地图。选择「云端」时手动录音交给 `STT_PROVIDER`，全双工交给 `REALTIME_PROVIDER`，例如 MiniCPM。要让纯云端成为固定模式，设置 `SPEECH_ACCELERATION=cloud` 并刷新，页面不显示切换按钮。解压版的空模板默认使用此设置。加速模式没有自动云端回退。

## 实时录音与全双工

编辑项目根目录 `.env` 后保存。更换全双工设置时先结束对话，刷新页面，再重新连接。已经开始的会话保持原来的配置。首次使用先看[实时语音配置](实时语音配置.md)。在项目目录执行 `node server.mjs --check` 可离线检查必填项，不会显示密钥。

| 路线                         | 编辑 `.env` 中的选项                                   | 还要填写                                                     |
| ---------------------------- | ------------------------------------------------------ | ------------------------------------------------------------ |
| MiniCPM-o 5.5                | `REALTIME_PROVIDER=minicpm`，模板默认                  | `MODELBEST_API_KEY`，确认 `MINICPM_SITE`                     |
| Qwen3.8-Omni-Flash-Realtime  | `REALTIME_PROVIDER=qwen`                               | `DASHSCOPE_API_KEY` 和 `QWEN_WORKSPACE_ID`，确认 `QWEN_REGION` |
| DeepSeek 连续录音            | `REALTIME_PROVIDER=deepseek`                           | `DEEPSEEK_API_KEY`，默认本机中文播报，可明确设置 `SEGMENT_TTS=deepseek` |
| OpenAI Realtime 或自定义服务 | `REALTIME_PROVIDER=openai`、`compatible` 或 `pipeline` | 按[配置说明](实时语音配置.md)分别填写实时接口或转写和文本接口 |

使用原生音频模型时，点右上 **全双工**，允许麦克风，看到「正在听」后说「显示市中心全部景点」。在回复还没播完时说「只看博物馆」，检查播报中断、10 处变成 3 处。麦克风持续采集。**打断** 仅停止当前回复，**结束对话** 释放麦克风并恢复原输入栏。右上尺寸切换和紫色筛选按钮在通话中也能使用。建议佩戴耳机。默认单次最多 300 秒。

DeepSeek 的 [ASR 接口](https://api-docs.deepseek.com/zh-cn/guides/asr/)接收完整录音，因此它和 `pipeline` 的入口显示为 **分段语音**。会持续收音，按本机检测到的停顿分段处理，可在播报时插话。若希望原生双工用 MiniCPM 或 Qwen、普通文字用 DeepSeek，分别设置 `REALTIME_PROVIDER` 和 `MODEL_PROVIDER=deepseek`，并填各自的凭据。只有对应入口会使用这些设置。

## 真实文本和手动中文语音

在项目根目录用文本编辑器打开 `.env`。资源管理器中请显示文件扩展名，避免保存成 `.env.txt`。下表是手动录音和文本的独立配置。默认 OpenAI 的两项密钥需分别填写。选 `deepseek` 的项目共用 `DEEPSEEK_API_KEY`，无需再填该组的普通密钥。

| 字段             | 模板默认值       | 用途                                                         |
| ---------------- | ---------------- | ------------------------------------------------------------ |
| `MODEL_PROVIDER` | `openai`         | 文本意图服务，也可设 `deepseek`、`gemini` 或 `compatible`    |
| `MODEL_NAME`     | `gpt-6-luna`     | 选择本账户有权调用、支持严格 JSON Schema 的 Chat Completions 模型 |
| `MODEL_API_KEY`  | 空               | 文本模型密钥                                                 |
| `MODEL_BASE_URL` | 空               | 仅在 `compatible` 时填写含版本前缀的基础地址，服务会追加 `/chat/completions` |
| `MODEL_FORMAT`   | `json_schema`    | 兼容模型还可选 `json_object`。两种均由后端检查意图           |
| `STT_PROVIDER`   | `openai`         | 文件转写服务，也可选 `deepseek` 或 `compatible`              |
| `STT_MODEL`      | `gpt-transcribe` | 文件转写模型                                                 |
| `STT_API_KEY`    | 空               | 转写密钥                                                     |
| `STT_BASE_URL`   | 空               | 仅在 `compatible` 时填写，服务会追加 `/audio/transcriptions` |

**文字和手动录音在保存 `.env` 后的新请求中生效。** 旧版升级时请先退出旧进程，双击新版 **start.cmd** 后刷新网页。录音栏显示本次转写服务。如果在录音或转写期间修改配置，当前链路会停止，请重新录音或提交已回填的文字。只有本机 Node 后端读取本项目的 `.env`。不使用系统环境中的 API 密钥，不借用其他项目配置，不自动改换服务商。浏览器不接收密钥。不要分享 `.env` 或将其加入 Git。真实请求可能产生供应商费用。

1. **先测文本。** 把输入框改为「显示市中心全部景点」，点绿色上箭头提交。等顶部显示「真实文本 · 已调用模型」，展开消息检查最新 `updateDataModel` 的 `intent=all`、10 个点和 10 行。再在输入框输入「只看博物馆」并提交，核对 `museum` 和 3 处。此步骤要点提交，紫色筛选按钮只执行本地 action。
2. **再测语音。** 点「开始录音」，允许本机浏览器使用麦克风。说出上面两句话中的一句，手动点「说完了」。转写文本会回填输入框，随后自动请求模型。核对「真实语音 · 已调用模型」、地图、列表、数量和消息面板中的分段时间。换另一句重试。页面不自动判断结束。
3. **空密钥也可试录音。** 无转写配置时，点「说完了」只在浏览器内生成可回听的录音，点「回听」播放。只配转写时，识别成功的文字仍会回填，模型未配置会提示原因。只配模型时可提交文本。应用不将音频写入磁盘，下一次录音会替换本页回听内容。单次上传上限 24 MiB。DeepSeek 录音在浏览器内转为 16 kHz 单声道 PCM16 WAV，上限 8 MiB。
4. **判断失败。** 未配置、无法识别、拒绝、限流、无效响应或连接失败会提示原因，之前成功显示的地图保留。密钥与模型权限由相应服务商管理。录音不可用时检查浏览器站点权限和 Windows 麦克风隐私设置。首次进入界面和每次刷新始终先展示本地回放。

默认使用 [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)、[GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) 与 [OpenAI 文件转写](https://developers.openai.com/api/docs/guides/speech-to-text/)。转写发送中文提示 `languages[]=zh`，兼容其他转写模型时使用 `language=zh`。选择 Gemini 时请同时填写对应的模型名和密钥，使用 [Gemini 的 OpenAI 兼容地址](https://ai.google.dev/gemini-api/docs/openai)。自定义服务需要支持相应的接口和响应结构，仅接受 HTTPS 或本机回环 HTTP。这里列出的配置均未用真实密钥实测。

## 可复核的消息与数据

- [data/downtown.geojson](data/downtown.geojson) 是唯一的地图数据源。景点采用 GeoJSON Point，依次为经度、纬度。街区和公园使用 Polygon，街巷、河流、桥梁、步行道与文字锚线使用 LineString。底图纹理、树木图案和标记图形为本地 SVG。无外部瓦片、实时定位、地理编码和路线计算。
- [src/protocol.mjs](src/protocol.mjs) 初始化 `createSurface → updateComponents → updateDataModel`，固定一个 `downtown-walk`。地图绑定 `@path: /places`，官方 List 使用同路径的子项模板，PlaceRow 的 `@path: .` 读取当前行。PlaceCount 读取同一次更新计算出的数量。筛选按钮为官方 Button 和 Text，发出带 `context.intent` 的 `filterPlaces`。每次筛选只替换同一 surface 根数据。尺寸切换只改 CSS。
- [tools/catalog.mjs](tools/catalog.mjs) 从 SDK 基础目录选用 Column、Row、List、Button、Text 和 formatString，并生成 [实际注册的目录](data/catalog.json)。[src/catalog.jsx](src/catalog.jsx) 通过 `Catalog.fromJson` 和 `createComponentImplementation` 注册 PointMap、PlaceRow、PlaceCount。目录 ID 是本地标识符，不需要访问它指向的网址。
- [src/app.jsx](src/app.jsx) 使用官方 MessageProcessor 和 A2uiSurface。面板在处理器入口复制实际消息，在 SDK 回调中捕获实际 action，最近一条在最上方。[checks/wire.json](checks/wire.json) 来自浏览器面板。两个 HTML 都内嵌同一个 renderer，离线版通过标记和内容安全策略关闭联网，隐藏语音和模型提交。
- [src/voice.jsx](src/voice.jsx) 负责手动录音、回听、转写再分类和并发控制。新请求或手动筛选会取消旧请求，并用序号拒收迟到结果。[providers.mjs](providers.mjs) 把用户文本交给模型，仅允许 `all / museum / unknown`。后端拒绝其他字段、无效输出和 `unknown`，不执行模型代码。[server.mjs](server.mjs) 只从本地 GeoJSON 计算允许的结果并返回 A2UI 更新。语音内容仅在已配置转写后发送给该转写服务，识别文本和手动输入仅在模型已配置后发送给所选模型。控制台不记录输入、录音和供应商响应正文。
- [src/realtime.jsx](src/realtime.jsx) 与 [麦克风采样](src/capture.worklet.js) 负责连续采集、音量、播报队列和中断。[本机 WebSocket](realtime/bridge.mjs) 只允许同源连接。[配置](realtime/config.mjs)、[原生语音](realtime/native.mjs)和[分段处理](realtime/segments.mjs)在 Node 后端运行。原生模式持续发送音频给所选模型。分段模式只上传当前分段，只有显式开启云合成时才发送计数播报文字。新一轮、手动打断和本地筛选会使旧响应失效。实时入口沿用同一个消息处理器、surface 和 GeoJSON。
- [验收记录](验收记录.md) 区分回放、真实文本、手动语音和本地筛选。计时从对应起点到两次连续帧检查通过，包含标记坐标、列表、数量和真实按钮命中检测。端到端时长独立测量，分段不能简单相加。全双工另列连接、估算话尾到地图可用、A2UI 渲染。独立语音测试从源波形末尾计时，详见[实测数字](checks/latency.json)。

## 重建与测试

在本项目根目录打开 PowerShell。只运行预构建页面无需这些步骤。

```powershell
npm ci
npm run build
npx playwright install chromium
npm test
```

锁文件为 [package-lock.json](package-lock.json)。直接依赖锁定 `@a2ui/react` 与 `@a2ui/web_core` 0.15.0、React 与 React DOM 19.2.8、ws 8.23.4，构建用 esbuild 0.27.3，浏览器测试用 Playwright 1.62.1。保留样例对 web_core 的 0.15.0 override。构建同时生成供服务器直接加载的 [vendor/ws.cjs](vendor/ws.cjs)。修改 GeoJSON 或前端后重新构建两份页面并重启服务，避免客户端与后端数据版本不一致。

- `npm test` 只使用空配置及隔离测试响应，不读真实密钥、不调用付费服务。包括实际浏览器的 file 离线、localhost、模拟麦克风、迟到响应和两档画布核对。测试桩仅位于 tests 目录。
- `npm run test:duplex` 单独跑语音协议与浏览器测试。`node tests/duplex.mjs --record` 生成[协议测试记录](checks/duplex.json)和标注为模拟的两张截图。测试采用本地 WebSocket 模拟服务和受控音频，未调用云端。可用 `--channel=msedge` 或 `--channel=chrome` 复测。
- `node tests/browser.mjs --record` 会重写浏览器记录、消息样本和截图。复核已有记录请运行 `node tests/browser.mjs --verify-record`，可加 `--channel=msedge` 或 `--channel=chrome`。
- 可选的独立 schema 核对使用 Python 3.11+、jsonschema 4.26.0 和 referencing 0.37.0，运行 `python tests/schema.py`，读取锁定 SDK 自带的 v1.0 schema 以及实际注册的 catalog。不会联网取 schema。
- **真实接口测试可能计费。** `npm run test:live` 在临时本机后端提交上面两句话，核对意图、坐标、列表、数量、surface 和耗时。`npm run test:voice:live` 用 Windows 本机简体中文语音生成两段固定测试音频，在 Chromium 中逐次点击「开始录音」和「说完了」，调用实际转写及分类接口。它要求 Windows PowerShell、System.Speech 和已安装的 zh-CN 桌面语音，使用合成输入，物理麦克风要另行试说。
- `npm run test:duplex:live` 使用相同的合成输入跑真实双工，检查地图、播报、收音、插话和释放。默认跟随本机配置。使用 `npm run test:voice:live -- --cloud` 或 `npm run test:duplex:live -- --cloud` 显式选择云端。另加 `--warm` 会在点击全双工前等待约 2.2 秒，等待时间单列。仅在愿意产生 API 用量时执行这些命令。
- 真实测试退出码 0 表示本次核对通过且所有计时小于 2000 ms，1 表示功能或测试失败，2 表示未配置，3 表示至少一项时延超标。超标也保留完整数字。普通 `npm test` 不访问真实模型。
- `python tools/package.py` 使用白名单重建压缩包。`python tools/package.py --check` 使用空闲的 4319 端口启动解压版。已有程序使用 4319 时，`python tools/package.py --check-isolated` 在临时目录用 `start.cmd --check` 初始化空配置，再使用解压版的 `createApp` 和临时端口测试。两种方式都用开发目录的 Playwright 验证。压缩包排除 `.env`、样例仓库、依赖目录及本机工作流状态。已有完整 npm 缓存时，`python tools/package.py --check-rebuild` 可在独立目录按锁文件离线重建并逐字节核对。

## 先行验证的官方样例

依据 [Travel A2UI 固定提交](https://github.com/a2ui-project/labs/tree/5bcbc3ac8b034f2d58dc56d5f6b97132dc44acea/samples/travel-a2ui)、[官方快速入门](https://a2ui.org/quickstart/step-by-step/) 与 [v1.0 规范](https://a2ui.org/specification/v1.0-a2ui/)。上游提交为 `5bcbc3ac8b034f2d58dc56d5f6b97132dc44acea`。在编写地图之前，已从原始样例构建 React 客户端并用无密钥 Python 服务验证录制回放。样例本身不随地图发布。

下列命令仅用于在没有 `.official-labs` 的干净副本内复核上游。需要 Git、Python 3.11+、uv、Node 和 npm。使用官方脚本的 Windows 等价步骤，锁定文件中仅跳过 Windows 不支持的 uvloop，通过 `--app-dir` 指向上游源码。

```powershell
git clone --filter=blob:none --sparse https://github.com/a2ui-project/labs.git .official-labs
git -C .official-labs sparse-checkout set samples/travel-a2ui
git -C .official-labs checkout --detach 5bcbc3ac8b034f2d58dc56d5f6b97132dc44acea
Set-Location .official-labs/samples/travel-a2ui
npm ci --prefer-offline --no-fund --no-audit
npm run build
npx playwright install chromium
Get-Content apps/server/requirements.lock | Where-Object { $_ -notmatch '^uvloop==' } | Set-Content -Encoding ascii requirements.windows.txt
uv venv .venv --python 3.11
uv pip install --python .venv/Scripts/python.exe -r requirements.windows.txt
$env:GEMINI_API_KEY=''
$env:GOOGLE_API_KEY=''
$env:GOOGLE_MAPS_API_KEY=''
$env:SAMPLE_TRIP='1'
.\.venv\Scripts\python.exe -m uvicorn travel_a2ui.doors.http:app --host 127.0.0.1 --port 18743 --app-dir apps/server/src
```

在另一个 PowerShell 窗口回到地图项目根目录执行 `node tools/travel.mjs`。首次实测结果见 [checks/travel.json](checks/travel.json) 和 [回放截图](output/playwright/travel.png)。上游的 markdown-it 0.2.2 声明旧的 web_core 范围，原样例的 npm ls 会提示该版本冲突，实际构建与回放通过。地图项目锁定的传递依赖 `@a2ui/markdown-it` 为 0.2.7，项目自身的 npm ls 通过。

# A2UI-map

