# dsh-bill 项目规则

本仓库是 `Jannchie/dsh-bill` 的本地 fork：`origin` 为 `RoyShen12/dsh-bill`，`upstream` 为上游。上游保持只读，本地改动单独提交，按需向上游发 PR。

## 文档索引

- [README.md](README.md) / [README.zh.md](README.zh.md) — 功能、安装、配置与开发；中英成对，`scripts/i18n-pair.mjs` 校验。
- [MAGPIE-PRICING.md](MAGPIE-PRICING.md) — magpie 价目表接入的可行性研究与口径（本地文档，未提交）。
- [DEBUGGING.md](../dsh-plugins/docs/dsh-bill/DEBUGGING.md) — 装配方式、数据落点、计价链与常见故障。
- [VERIFICATION.md](../dsh-plugins/docs/dsh-bill/VERIFICATION.md) — 验证范围、已核对/未核对项与人眼复核步骤。

调试与验收文档集中在 `../dsh-plugins/docs/dsh-bill/`；README 不写调试或验收内容。

## 实现约定

- 纯 JavaScript，无构建步骤：`lib/*.js` 就是运行的文件。`lib/client.js` 手写，不生成，改它就是改产物；`scripts/` 只有中英 README 对齐检查。
- Host：`lib/index.js`（`Config`、用量捕获、在途 live 估算、环形缓冲与 rollup、webServer 路由）、`lib/pricing.js`（计价）、`lib/attribution.js`（成本归因）、`lib/projection.js`（`billTurns` 每轮费用投影）、`lib/hostkit.js`（借用宿主的原子写与跨进程锁）、`lib/magpie.js`（magpie 价目表源）。
- 目标 DSH 0.3 不再把逐 chunk 的 `assistant/chunk` 写进会话日志；`billTurns` 从 `assistant/message` / `assistant/attempt` 携带的 `usage` 或嵌入流读取用量，在途估算由 host 监听 `agent/assistant-stream` 帧计算，并以 `live` 字段搭 `/dsh-bill/api` 轮询返回，不进入任何合计。
- 成本归因按目标 `llm/stream` 的请求形态解析：System Prompt 在 `role: 'system'` 消息里而不在 `options.system`，工具结果是 `role: 'tool'` 消息（按 `toolCallId` 对回调用），用户消息靠 `source.kind` 区分真实输入与注入上下文，`file` 块归为附件，`apply_patch` 归为写工具。
- 账户余额在目标宿主走 `ctx.deepseekAuth.authorize`（只请求 API key 凭据，部署地址与请求头由它解析，401 调 `reject()`；账号登录的 Platform 钱包余额由账号服务自己的界面展示）；只有没有该服务的旧宿主才回退读取 `settings.get('llm-deepseek')` + `credentials.resolve` 直连官方 API。
- `Config` 用 Standard Schema（`~standard`），不用 schemastery：宿主投影不出 JSON Schema，插件管理页没有配置表单，配置项在插件自己的设置页里改。
- `POST /dsh-bill/api` 是浏览器半边唯一入口；`webServer.register` 对重复 `(kind, path)` 抛错，注册必须包在 `ctx.effect` 里，否则热重载会留下重影路由，表现为改动不生效。
- 计价顺序：本机 magpie 价目表 → models.dev / OpenRouter → 内置历史快照。目录刷新本身是被请求驱动的惰性检查，因此另有一个 5 分钟的生命周期 tick 去问「过期没有」（小时窗口不依赖面板被打开）；捕获到未计价的调用时限频（5 分钟）强制重取一次 magpie 列表。两种情况都会把 ring 里 `usd: null` 的行补价；不改已计价的 `usd`（价格是时间轴），新价只影响新调用；匹配不到的模型名标记为未计价，不估算。rollup 里 `priced: false` 的归档汇总行（非 `group/*`）在目录能给出价格时同样被补价：行级只有聚合 token 桶，按目录**基础价**重算、旧值存 `legacyUsd`，delta 精确进总额并按天调用数比例分摊到 `byDay`（近似分摊），不能回溯每次请求的上下文阶梯价（如 256K 以上 ×2）和峰谷时刻。
- 报表的 `byModel` 行按「裸模型名（路径最后一段、去掉 `:nitro` 类服务层后缀）+ 费率卡签名（输入/输出/缓存读单价与币种，6 位小数归一）」；裸名再做标点归一（连字符与点等价，`-1017` 类日期快照是不同检查点保持分行）在展示时合并（`mergeModelRows`）：同一模型经多个传输（直连 + 各 magpie 协议入口）的重复行合一，费率不同的变体（如 priority 阶梯）保持分行。对已对账的 `group/*` 调用，合并键用账本给出的 actualModel，未对账的按组名自聚；行身份（显示名、费率卡）取金额最大的贡献行。
- 运行态数据只写 `<DSH home>/dsh-bill/`（`records.jsonl`、`rollup.json`、`prefs.json`）。`rollup.json` 承载已被压缩掉的明细汇总，不能当缓存删除。
- 不修改 `~/.dsh` 的 profile 配置与安装（`cordis.patch.yml`、profile 定义），不跑 `pnpm/npm install`。

## 验证

`npm run check`（每个 lib 文件 `node --check`）与 `npm test`（21 个测试脚本 + 中英 README 对齐）。装配核对用 `cordis_inspect_query` 的 `Config.listConfigs` 与 `Slots.listSubTree`，细节见集中文档。
