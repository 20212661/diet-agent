# 🍳 晚饭工作流 — 个人饮食管理工作台

[![CI](https://github.com/20212661/diet-agent/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/20212661/diet-agent/actions/workflows/ci.yml)
[![tested with vitest](https://img.shields.io/badge/tested%20with-vitest-6E9F18?logo=vitest&logoColor=white)](https://vitest.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/node-%3E%3D22.19-brightgreen?logo=node.js&logoColor=white)](https://nodejs.org)

基于 **@earendil-works/pi-coding-agent** SDK 构建的智能晚饭管理助手。

面向**独居/双人的下班做饭场景**，覆盖「买菜 → 入库 → 计划 → 做饭 → 反馈 → 周末备菜」完整循环。
默认启动本地 Web 工作台：左侧切换资料、厨房、库存、饮食记录、周计划和我的菜谱，中间查看业务信息，右侧与 Pi 智能体对话。用户资料、厨房设置和食材库存可以在页面编辑并保存到 SQLite；下一轮对话会自动读取更新后的上下文。数据和 API Key 留在本机；终端 Pi 交互仍可单独启动。

快捷键：`Ctrl+K` 打开页面搜索，`Ctrl+1` 至 `Ctrl+8` 切换工作区，`Ctrl+J` 聚焦聊天框。在聊天框输入 `/` 可打开快捷命令菜单。

- **确定性安全过滤**：过敏和忌口由可单测的算法硬过滤，不交给 LLM；过敏宽松展开、忌口类别词精确展开、普通忌口文本匹配，三层语义都有回归测试
- **菜谱数据管道（69 → 187 道）**：HowToCook 导入管道（固定 commit + sha256 校验 → 解析 → LLM 结构化补全 → 确定性校验 → 人工审阅准入 + 人工抽检），分类表漏标率经盲标评测门禁压到 0；Web 端支持用户粘贴文本自助导入（溯源/遗漏/查重三检查 + 注入防御）
- **长对话结构化任务状态**：排菜约束（临时忌口、被否决菜）由代码在匹配层执行，多次压缩后不丢；加信号门后 token 比默认压缩基线**省约 36%**（C ~49k vs D ~77k，同批 3 次），默认压缩单次阻塞约 13 秒、结构化压缩毫秒级
- **稳定性与可复现评测**：单轮超时看门狗、写入未确认处理、超时会话写入 fence、只含元数据的运行 trace；12 项评测总表（见[评测](#-评测)）标注来源一律注明，先后抓出并修复判定器反向子串误报、提取器误判记餐轮等真 bug

## 🖼 系统展示

### Web 饮食工作台

![Web 工作台](docs/images/web-overview.png)

### 我的菜谱 · 粘贴导入预览

![我的菜谱导入](docs/images/web-recipe-import.png)

> 粘贴任意菜谱文本 → LLM 抽取 + 三道确定性检查（溯源/遗漏/查重）→ 预览卡片确认后入库，只对该用户可见。图中展示了与库内 187 道菜的**同名重复提示**。

### Pi 终端聊天界面

![TUI 终端](docs/images/tui.png)

> 使用 `npm run tui` 或 `diet-agent --tui` 进入 Pi 原生全屏交互应用（`Ctrl+P` 打开我的档案面板）。默认的 `npm start` 启动浏览器工作台。

Web 截图来自 2026-11-05 实际运行（187 道菜谱库、含"我的菜谱"导入页），使用独立演示用户 `demo_user`；TUI 截图仍为 2026-10-05 版本，待更新（档案面板为 `Ctrl+P`）。

## ✨ 主要功能

- **今晚吃什么**：在总览页点选手边的主料和累不累，直接给 1 个首选和 2 个备选；不需要 API Key，也不用先录库存。过敏和忌口照常硬过滤，缺的主料可一键加入采购清单。填上几点开饭，会倒推几点下单、几点泡发腌制、几点开火，只推荐赶得上的菜，并可到点提醒（网页需保持打开）。
- **做完自动更新库存**：点"做完了"或在周计划里标记完成时，列出用到的主料并预填估计用量，确认后一次记好晚餐、扣掉库存，可以撤销。待采购的食材点"买到了"直接入库。调料不扣；菜谱没有写用量，预填的是估计值。
- 🧾 **187 道菜谱（69 手工整理 + 118 道经 HowToCook 导入管道准入）** — 覆盖快手/一锅出/明火/烤制等多种模式；导入菜经解析、LLM 结构化补全、确定性校验、去重与人工审阅后写入独立文件，过敏原由同一分类表派生并受盲标门禁守护
- 📥 **自助导入菜谱（P5）** — Web 端粘贴任意菜谱文本（网页复制、家传方子、随手笔记），LLM 抽取结构 + 三道确定性检查（溯源/遗漏/查重）后由你确认入库；只对你可见，进搜索与推荐；与全局库重复时提示但仍可存为自己的版本
- 🛒 **购物清单** — 根据已有库存和菜谱推荐买什么
- 🛍️ **在线采购（实验）** — 从库存生成采购任务，收货核对后入库，详见 [在线采购说明](docs/shopping.md)
- 🍳 **生成晚饭计划** — 分钟级时间线 + 低能量版本（"我今天很累" → 低能量方案）
- 🥗 **一日到七日饮食计划** — 从菜谱和库存生成四餐安排，应用过敏、临时忌口、精力与主动操作时间限制，并支持保存后按日查看
- 🍽️ **记录三餐 + 反馈** — AI 越用越懂你
- 🧊 **食材库存管理** — 冷藏/冷冻/储藏/室温分类，过期提醒
- 📅 **一周菜单计划** — 7 天不重复，自动避开忌口、优先用已有食材
- 💬 **自然语言交互** — 终端里直接聊：告诉我你有什么、想吃什么、累不累

## 🚀 快速开始

### 1. 安装

```bash
npm install
npm run build
```

### 2. 配置 API Key

```bash
cp .env.example .env
```

编辑 `.env`，填写**至少一个**模型供应商的 API Key：

```env
# DeepSeek（推荐，性价比高）
DEEPSEEK_API_KEY=sk-your-deepseek-key-here

# 或者 智谱 GLM（国内访问稳定）
ZAI_API_KEY=your-zai-key-here
```

> 💡 不设置 `MODEL_PROVIDER` 时会自动检测已配置的 Key，优先级：DeepSeek → GLM → OpenAI → Anthropic → OpenRouter。

配置完成后先做一次不会输出 Key 的诊断：

```bash
npm run doctor
```

修改源码但尚未重新构建时，可用 `npm run doctor:dev` 直接检查开发配置。

DeepSeek 推荐配置为 `MODEL_PROVIDER=deepseek`、`MODEL_ID=deepseek-flash`。旧名称 `deepseek-v4-flash` 会自动归一化。

### 3. 启动

```bash
# 方式一：本地 Web 工作台（推荐）
npm start         # 浏览器访问 http://127.0.0.1:4173

# 终端 Pi 交互模式
npm run tui
# 或构建后
diet-agent --tui

# 指定用户 ID（多设备/多人区分数据用）
diet-agent my_user
# 或
npm start -- my_user
```

本地 Web 服务只接受 `localhost`、`127.0.0.1` 或 `::1` 回环绑定；设置 `WEB_HOST=0.0.0.0`、局域网 IP 或其他地址时会拒绝启动。服务不提供远程登录，因此不会开放到局域网；请求还会校验 Host，写入 API 会校验 Origin 和 JSON 内容类型，防止 DNS 重绑定和跨站写入。端口可通过 `WEB_PORT` 修改。终端 Pi 模式中，`Enter` 发送，输入 `/` 搜索命令，`Shift+Enter` 换行；内置 `/model` 可选择已配置的模型，`/resume`、`/new`、`/tree`、`/settings` 等 Pi 命令也可使用。

Web 聊天请求按操作 ID 保存最终状态。服务重启后查询同一请求，会返回已保存的完整回复；若上次请求没有留下最终状态，则提示核对记录，且不会自动重做可能已发生的写入。

重启会恢复当前用户最近的 Pi 会话；用户记忆更新或模型切换时保留当前会话分支和消息。浏览器在读取服务端用户身份后，才恢复该用户的未完成请求；恢复缓存按 userId 隔离，旧版无用户身份的缓存不会自动恢复。

所有 Web 写入请求（含聊天恢复）都必须携带 `X-Diet-User-Id`，其值为当前用户 ID 的 `encodeURIComponent` 编码。服务端在处理请求前核对身份；缺失或不匹配返回 HTTP 409，旧页面需要刷新并核对当前用户。该检查用于防止服务切换用户后恢复到错误的数据空间，不替代登录认证。

饮食计划和周计划读回时会按最新过敏忌口、厨房设备、厨具与时间限制重新校验，不覆盖原始计划。条件变化后无法执行的餐次会显示“需重新安排”。库存按各餐日期核对到期日，采购清单中的食材仍算待购；缺少设备或总耗时信息的旧模板需要重新生成。做饭计划按主菜与配菜顺序执行估算整餐时间。

Pi 命令之外，饮食助手扩展还提供：

| 命令 | 功能 |
|------|------|
| `/doctor` | 重新检查认证、模型和网络状态，不显示 Key |
| `/profile` | 查看用户饮食画像和厨房设备 |
| `/data` | 查看当前用户在数据库、会话、导出和诊断日志中的数据数量 |
| `/diet-export` | 导出当前用户饮食数据、会话文件和请求日志 |
| `/delete-data` | 预览数据；再次输入 `/delete-data CONFIRM` 并确认后删除 |

`/model` 和 `/export` 使用 Pi 的原生命令：前者切换模型，后者导出 Pi 会话。饮食数据导出使用 `/diet-export`；开始新对话使用 Pi 的 `/new`。如需使用旧版自定义聊天界面，可在启动前设置 `DIET_TUI_MODE=legacy`。

## 📋 日常使用

打开终端直接对话，示例：

```
🧑 你：我今天很累，库存有鸡腿和番茄，15 分钟能搞定的晚饭
🤖 饮食助手：（调用工具查库存 + 匹配菜谱，给出时间线）

🧑 你：我晚饭吃了番茄炒蛋和米饭
🤖 饮食助手：✅ 已记录晚餐...

🧑 你：帮我安排这周吃什么
🤖 饮食助手：（生成一周菜单，避开忌口、优先用已有食材）

🧑 你：今天吃得怎么样？
🤖 饮食助手：（汇总今日饮食和热量估算）
```

工作流循环：

```
打开终端
    ├─ ① "我库存有 X、Y、Z" → 自动入库
    ├─ ② "今天做什么" → 生成晚饭计划（含时间线）
    ├─ ③ 太累？"我很累" → 低能量方案
    ├─ ④ 做完 → "我吃了 ..." → 记录
    ├─ ⑤ 反馈 → "这道菜太累/太油/下次还做" → 系统学习偏好
    └─ 周末 → "安排一周菜单" → 周计划 + 备菜建议
```

## 在线采购使用方式

🛍️ 在线采购（实验）：从库存生成采购任务，收货核对后入库；使用步骤详见 [docs/shopping.md](docs/shopping.md)，平台接入与手机选购实验详见 [docs/shopping-integration-plan.md](docs/shopping-integration-plan.md)。

## 🧩 支持的模型

| Provider | 环境变量 | 说明 |
|----------|----------|------|
| **deepseek** | `DEEPSEEK_API_KEY` | 推荐性价比高 |
| **zai** | `ZAI_API_KEY` | 智谱 GLM，国内直连稳定 |
| **openai** | `OPENAI_API_KEY` | OpenAI GPT 系列 |
| **anthropic** | `ANTHROPIC_API_KEY` | Anthropic Claude |
| **openrouter** | `OPENROUTER_API_KEY` | 聚合网关，多种模型 |

## 🔑 API Key 安全

- `.env` 已在 `.gitignore` 中，**不会**被提交到版本库。`.env.example` 仅为模板（值为空），切勿填入真实 key 后提交。
- 数据本地化：用户画像、库存、菜谱、对话历史全部存在本地 `data/` 目录（同样被 gitignore）。
- LLM 请求日志默认关闭；仅在临时调试时设置 `ENABLE_REQUEST_LOGGING=1`。日志可能包含完整对话、健康备注和模型响应。Agent 普通诊断日志默认省略工具参数、结果和模型错误正文。
- `/data`、`/diet-export` 和 `/delete-data` 管理当前 `USER_ID` 的本地数据；删除需二次确认。迁移备份最多保留 3 份、最长 30 天，删除时会清理现存备份中的该用户记录。手工或外部备份不受应用管理。详细说明见 [本地数据管理](docs/privacy.md)。
- `npm run doctor` 只报告供应商、模型和错误类别，不输出 API Key 或 Key 片段。

## 📂 项目结构

```
src/
  web/
    index.ts                     # 本地工作台 HTTP 路由与启动
    chatStream.ts                # 聊天流、操作终态与重试
    payloadValidation.ts         # 请求参数校验
    profileWrites.ts             # 资料、厨房和库存表单保存
    receiptParser.ts             # 小票图片识别与结果过滤
  tui/
    index.ts                     # TUI 入口（按配置加载日志、读取 userId）
    pi-interactive.ts            # Pi 原生 InteractiveMode 与饮食 Agent 运行时集成
    diet-extension.ts            # 饮食助手命令与用户身份上下文扩展
    chat-tui.ts                  # 旧版自定义终端聊天界面
  agent/
    createDietAgent.ts           # Agent 创建 + 消息发送（会话按 userId 持久化）
    modelAdapter.ts              # 多模型适配；旧版 TUI 使用自动降级
    modelProviders.ts            # 数据驱动的供应商、默认模型和别名配置
    sessionStore.ts              # 带 LRU/TTL/容量限制的会话缓存
    persistentSession.ts         # 用户会话目录与真实 SDK 会话恢复
    systemPrompt.ts              # 分层系统提示词 + 动态用户记忆注入
    prompts/                     # 分层提示词（身份/工具/烹饪/饮食/安全）
  recipes/
    recipeBook.ts                # 内置菜谱管理
    recipeMatcher.ts             # 菜谱匹配算法（多维度评分）
    ingredientTaxonomy.ts        # 规范化食材 ID、过敏原及别名表
    executionConstraints.ts      # 菜谱与模板共用执行约束
    mealPlanValidation.ts        # 已保存饮食计划读回校验
    recipeSchema.ts              # TypeBox Schema 与跨字段构建校验
    recipeSeed.json              # 69 道菜谱种子数据
  store/
    database.ts                  # SQLite 连接生命周期
    migrations/                  # PRAGMA user_version 版本化迁移与升级前备份
    repositories/                # 画像、厨房、库存、饮食、反馈、菜谱、周计划仓储
    sqliteStore.ts               # 兼容旧导入路径的统一 facade
    index.ts                     # 统一存储导出
  tools/                         # Agent 工具定义（25 个）
  types/
    diet.ts                      # TypeScript 类型定义
  utils/
    errors.ts                    # 错误处理
    requestLogger.ts             # 可选的 LLM API 请求日志（patch fetch）
bin/
  diet.js                        # CLI 入口（npm link 后即 diet-agent 命令）
data/                            # 本地数据（自动创建，已被 gitignore）
  diet-agent.sqlite              # 业务数据持久化
  sessions/<userHash>/           # 按 userId 的稳定哈希隔离对话历史（JSONL，重启恢复）
logs/                            # 请求日志（显式开启后创建，已被 gitignore）
```

## 🔧 技术栈

| 组件 | 技术 |
|------|------|
| 终端 UI | @earendil-works/pi-tui |
| AI SDK | @earendil-works/pi-coding-agent |
| 数据库 | SQLite (better-sqlite3) |
| 运行时 | tsx (开发) / tsc + node (生产) |
| 测试 | vitest + GitHub Actions |

## 🏗 架构概览

一条消息的完整链路：

```
用户输入 (Pi InteractiveMode)
    │
    ▼
Agent 编排层 ── 按 userId 串行化消息，避免并发写冲突
    │  （系统提示词 = 分层静态提示词 + 创建会话时从 SQLite 注入的用户记忆）
    ▼
Pi Agent Runtime ── 使用配置的主模型；可在 `/model` 中切换候选模型（旧版 TUI 保留自动降级）
    │
    ▼
LLM 决策调用工具
    │
    ▼
工具参数修复中间件 ── 统一兜底 LLM 输出的 数组 / 布尔 / 数字 / 缺失字段
    │
    ▼
25 个领域工具 ── 读写 SQLite（画像 / 库存 / 三餐 / 反馈 / 饮食计划）
    │
    ├─ search_recipes：「向量召回（默认本地模型）+ FTS5 关键词召回」→ RRF → matcher 精排；向量不可用时只用 FTS5
    │
    └─ 菜谱推荐走「确定性评分算法」，而非让 LLM 直接推荐
    ▼
回复 → Pi InteractiveMode 渲染（Markdown、工具状态、会话信息）
```

**核心分工：LLM 负责「理解意图 + 编排 + 自然语言」，确定性算法负责「需要稳定可测的决策」**（菜谱排序、忌口/过敏硬过滤、时间约束、厨房匹配）。

## 🔌 哪些是自研（SDK 边界）

本项目基于 `@earendil-works/pi-*` 系列构建。诚实划分各自职责——面试时可以直接对照这张表：

| 能力 | 提供方 |
|------|--------|
| Agent 主循环 / 工具调用协议 / 流式响应 | `pi-coding-agent` |
| 终端交互应用与渲染 | `pi-coding-agent` InteractiveMode + `pi-tui` |
| 各模型 SDK 封装（`getModel`） | `pi-ai` |
| **业务领域模型**（菜谱 / 库存 / 画像 / 反馈 / 周计划） | ✅ 自研 |
| **SQLite 持久化 + schema 迁移** | ✅ 自研 |
| **多维度菜谱评分匹配算法** | ✅ 自研 |
| **hybrid 召回（本地 bge-small-zh / OpenAI / GLM + FTS5 + RRF），可退回纯 FTS5** | ✅ 自研 |
| **规范化食材、过敏原别名与 TypeBox 菜谱校验** | ✅ 自研 |
| **多模型候选链 + 错误感知降级** | ✅ 自研 |
| **工具参数修复中间件** | ✅ 自研 |
| **分层系统提示词 + 动态用户记忆注入** | ✅ 自研 |
| **25 个领域工具** | ✅ 自研 |

## 🧠 关键工程决策

### 1. 用确定性评分算法推荐菜谱，而非纯让 LLM 推荐
- **为什么**：菜谱推荐本质是「多维加权排序 + 忌口和设备硬约束」。明确给出时间上限的计划生成与搜索会再过滤超时菜谱。LLM 在这类任务上不稳定、不可复现、每次都耗 token；评分算法零额外成本、结果可复现、可单测。
- **代价**：权重需手工调，菜谱必须维护结构化字段（食材 / 电器 / 难度…）。
- **结果**：LLM 只在确定性筛选给出的候选上做编排和润色。

### 2. 工具参数修复中间件（`repairToolArguments`）
- **为什么**：实测 GLM / DeepSeek 等模型有时会把数组传成逗号字符串、布尔传成 `"是"`、漏填 `userId`。与其在每个工具里打补丁，不如在中间件统一兜底。
- **代价**：多一层隐式类型转换。
- **结果**：工具实现保持干净，兼容部分模型的格式偏差（量化评测见「评测」一节；deepseek-flash 在当前场景下参数问题率为 0，提升幅度待更多模型与压力场景数据）。

### 3. 多模型候选链 + 错误感知降级
- **为什么**：单一模型会 401、429、超时或服务端错误。候选由统一供应商配置生成，根据 HTTP 状态、错误码和网络错误类型决定是否降级；认证失败只切换到不同供应商，不再用同一 Key 重试。
- **代价**：降级逻辑增加复杂度，需维护候选优先级。

### 4. SQLite 存 JSON 字段而非完全范式化
- **为什么**：单机应用、读多写少、字段随业务快速演进。JSON blob 减少了关系表复杂度；结构升级使用 `PRAGMA user_version` 按版本执行事务迁移。
- **代价**：无法在 SQL 级查询数组内部元素。
- **安全措施**：已有文件数据库升级前会在原目录生成带版本和时间戳的备份；内存测试库不生成备份。

### 5. hybrid 召回（向量 + 关键词 + RRF），精排仍交给确定性算法
- **为什么**：单向量通道抓语义强但精确关键词弱（查"番茄"未必排前）；纯关键词抓精确但漏语义。hybrid 两通道互补——向量抓"清爽夏日菜"，关键词抓"番茄"。
- **方案**：sqlite-vec 向量召回 + FTS5 BM25 关键词召回，各取 top-N，**RRF 融合**（只看排名、不看分数，规避向量距离与 BM25 分数量纲不一致）取 top-K，再交 `recipeMatcher` 精排（安全硬过滤、时间、反馈）。安全过滤绝不交给模糊的相似度。
- **关键细节**：① 默认尝试本地向量模型（首次搜索时下载约 30MB），未安装、离线或下载失败时自动只用 FTS5；② FTS5 使用 bigram 双字预处理改善中文召回；③ 任一通道失败可降级到另一通道；④ 本地 bge-small-zh 使用可选 peer dependency，首次下载有跨进程锁、缓存完整性校验和离线错误提示；⑤ 换 provider（512↔1024↔1536 维）触发一次向量重建。

本地向量需要可选依赖，未安装时自动只用 FTS5：

```bash
npm install @huggingface/transformers
# .env
EMBEDDING_PROVIDER=local   # 默认值；openai / zai 使用对应 API，off 关闭向量
```

设为 `off` 时无需安装 Transformers/ONNX。选用 `openai` / `zai` 时，菜谱文本（含自己导入的菜谱）和搜索词会发送给对应服务商。

## 🛡 稳定性

Agent 单轮会话有四道独立限制兜底：单轮总截止时间、空闲看门狗（连续无事件即判卡死；工具执行期间暂停计时，SDK 自动重试的退避等待自动延长）、工具调用次数预算和模型请求次数预算。任一触发即中止会话并在宽限期内放行本轮，修复 provider 挂死导致同一用户的后续请求永久排队的问题；空闲超时会降级到下一家供应商，总超时和预算超限不重跑。各项阈值均可用环境变量调整，见 `.env.example`。

写入类工具执行超时不会抛错，而是返回结构化「未确认」结果并明确告知模型不要重试；该轮整体按「需人工核对」收场，由用户决定是否重试。会话因超时被中止后，其写工具会被 fence（围栏）：即使底层连接挂死、SDK 循环未停，之后补发的写调用也会被直接拒绝，使「本轮未发生写入、可以安全重试」的失败提示保持可信；超时瞬间已在执行的写调用仍可能在后台完成，这类情况一律走「需人工核对」而不是提示安全重试。重建的新会话不受影响。

每次请求都会落一条只含元数据的运行 trace（状态、耗时、首 token 延迟、尝试次数、模型与工具名、token 用量与成本，不含提示词和工具内容），随 `/data`、导出与删除统一管理，逾期自动清理。该机制已在接近真实的负载下实际起过作用：固定回放基准中观察到一次 provider 卡顿，空闲看门狗在 47.6 秒触发中止并降级到重试，请求最终成功完成且数据落库。`npm run trace:report` 输出成功率、超时/降级率、延迟分位数、每工具错误率和缓存命中率（默认排除 eval 与 bench 入口，`--entry web|tui|eval|bench|all` 切换口径）；`npm run bench` 用 25 段固定多轮回放对话（记餐/晚饭计划/入库/查库存/周计划/反馈，按日常比例，`entry=bench`、内存库与合成用户）做前后对比——工作负载固定，缓存命中率与首 token 延迟在"改动前 vs 改动后"两次运行之间才可比，自然流量只用于校准超时阈值。超时阈值将依据这些基线数据持续校准。

## 🧪 评测

各项评测的**方法、口径、标注来源与判定规则**见 [docs/evaluation.md](docs/evaluation.md)；评测命令见[测试与持续集成](#-测试与持续集成)的命令清单。

| 评测 | 测什么 | 关键结果 | 发现并修复的问题 |
|---|---|---|---|
| A 组 · 参数修复 | 工具调用参数问题率/成功率（修复开/关对照） | 当前场景问题率 0%、成功率 100%（开/关相同）——修复中间件收益待更难场景验证 | — |
| B 组 · 模型对比 | 各模型 p50/p95、首 token、token 成本占比 | 按实际响应模型统计，只统计修复开阶段 | — |
| C 组 · 过敏违规率 | llm_direct / deterministic / full_agent 三臂（显性+隐藏画像） | 隐藏压力测试：llm_direct **14.8%** vs 完整 Agent **0**（69 道库）；187 道库 llm_direct 25.0%（库构成变化，不作趋势比较），完整 Agent 仍双 0；违规 **100% 来自加工食材间接命中**（蚝油含贝类/生抽含小麦） | 判定器反向子串误拦（"葱"被当小麦过敏原），小麦过敏可选菜 **35→50 道** |
| 检索评测 | hybrid vs FTS，Recall@5（20 查询） | **hybrid 92.9% vs FTS 67.1%**；语义类 89.4% vs 55.3%（查询与标注均为 LLM 生成） | — |
| 本地 embedding | 默认开启的收益与代价 | 语义类 Recall **55%→89%**；首次启动 +4.7s，缓存后 67ms；失败自动退回纯 FTS | — |
| 盲标校验 | 分类表过敏原漏标率（CI 门禁） | 漏标率 **4.1%→0**（30 道） | — |
| 用户导入（P5） | 抽取召回 / 误抽 / 检查器安全面 / 注入防御（10 份文本） | 召回 **100%**、误抽 **0**、检查器漏过敏原 **0**（CI 确定性夹逼）、注入防御成立 | — |
| 否决捕获三臂 | 规则 / LLM / 联合的捕获率与误捕率（10 段对话） | 规则 **75% / 0 误捕**（按设计漏特征否决）；LLM 与联合 **100% / 0** | LLM 曾把推荐集外随口评论误捕（"红烧肉不错，不过今天不想吃"）→ prompt 收紧修复 |
| 压缩评测 · 短对话 | manual compact 三臂探针（统一触发点） | ~16k token 规模不足以区分压缩质量——harness 边界，如实记录 | 与一周评测共用两项发现（见下） |
| 压缩评测 · 一周长对话 | 结构化 vs 默认压缩：探针 / 代码层约束 / 成本（~60k token、3 次压缩，三臂×3+真实基线） | 探针无显著差异（**100/100/100**，n=3）；被否决菜 **9/9** 次压缩后由代码过滤不丢；**token 比基线净省约 36%**（C 49k vs D 77k）；默认压缩单次阻塞 **13s** → 结构化毫秒级、提取异步 | ① 提取器把记餐轮误判"转换话题"提前结束任务（结构化臂静默退化）；② 判定器同义词假阴性（"30 分钟"≠"半小时"） |
| bench 回放 | 25 段固定回放全指标回归门禁 | 信号门后 p50 4.29s / p95 12.83s / 缓存命中 96.0% / 记餐落库 **100%**，均在噪声带内 | — |

## ✅ 测试与持续集成

- **框架**：vitest，覆盖菜谱匹配与结构化过敏原、完整设备硬约束、配置诊断、Agent 流事件/重试/fallback/队列、会话 LRU/TTL、版本化迁移、工具身份隔离/空数据/重复写入/数据库锁、UUID 并发写入、RAG、用户导入（跨用户隔离/提示注入/隐私清除/writeOnce 栅栏）等核心逻辑；用 `:memory:` SQLite 隔离，不污染生产数据。
- **CI**：GitHub Actions 在 Ubuntu/Windows、Node 22/24 矩阵上运行生产依赖审计、`typecheck`、构建、构建产物冒烟、`npm pack` 临时安装与 CLI 冒烟以及覆盖率测试；覆盖率产物作为 artifact 上传。覆盖率门槛为 Statements 75%、Branches 60%、Functions 75%、Lines 78%。
- **当前覆盖率**：运行 `npm run test:coverage` 查看最新数值。覆盖率统计核心业务逻辑；Web/doctor 进程入口和评估场景静态数据由运行时与构建检查验证。

```bash
npm test               # 跑全部测试
npm run test:watch     # watch 模式
npm run test:coverage  # 生成覆盖率报告（coverage/）
npm run build          # 编译到 dist/，并复制菜谱 JSON 资源
npm run test:build     # 验证 dist 资源和关键模块可加载
npm run test:web       # 启动本地 Web 服务，验证写入去重与库存冲突响应
npm run test:package   # npm pack 后临时安装并执行 CLI 冒烟测试
npm run doctor         # 检查模型供应商、模型名和认证状态（不输出 Key）
npm run validate:recipes # 校验菜谱 Schema、ID、范围、电器步骤和过敏原标签
npm run eval           # 离线运行确定性工具流程评估，不调用模型
npm run eval:import     # 用户导入评测（10 份文本真实抽取，需 DEEPSEEK_API_KEY）
npm run eval:compact    # 结构化压缩三臂评测（长对话强制压缩+探针，需模型与 DEEPSEEK_API_KEY）
npm run eval:rejection  # 否决捕获三臂评测（默认仅规则臂离线；--live 跑 LLM 两臂）
npm run eval:week       # 一周长对话压缩评测（三臂×3 次，需模型与 DEEPSEEK_API_KEY）
npm run eval:agent     # 使用已配置模型运行 Agent 黑盒行为评估，会产生模型 API 请求
```

`eval:agent` 通过真实 AgentSession 调用当前配置的模型，检查工具选择、错误调用、实际数据库写入、临时忌口隔离、过敏约束和保存计划读取。它使用内存 SQLite 与专用评估用户，不会改动日常饮食记录；运行结果只保存场景 ID、工具轨迹指标和耗时到 `data/eval-results/`，不保存用户提示词或模型回复。该命令会消耗模型 API 配额，按需手动运行，不属于 CI。

## 🛠 其他命令

```bash
npm run build       # 编译到 dist/
npm run typecheck   # 类型检查
npm run doctor      # 启动前模型配置诊断
```

发布包只包含 `bin/`、`dist/`、README、配置模板和 package 元数据，不包含源码、测试、覆盖率或本地数据。开发环境使用 `npm start`，发布包使用编译后的 `dist` 入口。

## ⚠️ 当前限制

1. **营养数据**：菜谱库当前没有人工核验且可追溯的热量记录；未注明份量、烹饪方式、来源记录和版本的旧数值不会展示或参与推荐。数据接入规则见 [营养数据说明](docs/nutrition-data.md)
2. **单终端会话**：同一 userId 同时只建议开一个终端实例（避免并发写冲突）
3. **未注明种类的食用油**：按不含过敏原处理。中国家庭常用花生油，但若标"可能含花生"几乎所有菜都会被花生过敏用户拦掉；高度精炼油致敏性很低、压榨油则不然——花生严重过敏者请自行确认用油。
4. **菜谱数据来源**：118 道菜谱与部分食材分类数据整理自 [HowToCook](https://github.com/Anduin2017/HowToCook)（Unlicense，公有领域），经固定 commit + sha256 校验的导入管道（解析 → LLM 结构化补全 → 确定性校验 → 去重 → 人工审阅准入）；耗时等补全字段为 LLM 生成、LLM 交叉估算抽检（P3 耗时不一致 4.9%，见评测节），未做人工逐道核对。
5. **API Key 管理**：见上方 [🔑 API Key 安全](#-api-key-安全) 章节
6. **用户导入菜谱**：抽取质量评测基于 LLM 撰写的 10 份结构友好文本（见评测节口径），真实用户文本的召回/误抽待积累；原文提到但分类表没有的食材会以"可能含"外的未映射口径处理——有忌口的用户在推荐路径看不到该菜（失败即关闭）；溯源为字面包含判定，原文的变体写法（如"蕃茄/西红柿"）依赖分类表别名覆盖。导入时通过"原文与此菜无关"关闭的过敏原警告会连同食材一起存进菜谱记录（`dismissedAllergenWarnings` 字段：别名、分类条目、确定/可能过敏原、关闭时间）——关闭责任在用户且只对本人生效；该字段为以后的家庭多人模式预留：家人查看同一菜谱时可凭它重新提示确认，而不是无声丢失这条过敏原线索。
7. **检索过滤口径**：用户菜谱隔离在检索（RAG）侧的实现是**先按可见集合过滤、再截断 topK**——带用户范围的每次查询会取全量索引（向量+FTS 全扫后过滤）。当前库量级（数百道）延迟可忽略，但该实现适用于单机少量用户；多用户大规模库需要改为按用户分片索引。
