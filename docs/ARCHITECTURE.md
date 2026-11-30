# pi-usage 框架说明

本文说明插件内部的模块划分、一次查询的数据流，以及新增内置适配器时需要遵守的约定。对外接口见 [INTEGRATION.md](INTEGRATION.md)。

## 模块

| 文件 | 职责 |
| --- | --- |
| `src/index.ts` | 扩展入口：注册 `/usage` 命令、监听会话与模型事件、每次查询前收集提供方声明 |
| `src/status.ts` | 底部状态栏；事件驱动，最短 60 秒刷新，不使用定时器 |
| `src/service.ts` | 账户发现、账户选择、并发查询与超时；所有入口共用的唯一查询路径 |
| `src/config.ts` | 读取并严格校验 `pi-usage.json`；未知字段直接报错 |
| `src/auth.ts` | 把账户解析成 `QueryAuth`：Pi 认证、`tokenEnv`、Codex CLI 文件凭据 |
| `src/integration.ts` | 提供方声明协议 v1：通过 Pi 事件总线向其他扩展收集 provider → 适配器映射 |
| `src/query.ts` | 查询协议 v1：响应其他扩展的 `pi-usage:v1:query`，走与 `/usage all` 相同的查询路径 |
| `src/route.ts` | 选中路由虚拟模型时，确定实际路由到的模型：监听 `pi-router:v1:routed`，否则取分支最近一次成功回复 |
| `src/providers.ts` | 内置适配器注册表 `BUILTINS` 和分发函数 `queryBuiltin` |
| `src/codex.ts`、`src/volcengine.ts` | 体量较大的适配器单独成文件 |
| `src/relays.ts` | 多厂商模型平台：硅基流动、魔搭；用推理 key 查询，需要读取错误码 |
| `src/custom.ts` | 用户声明的自定义 HTTP JSON 查询 |
| `src/http.ts` | 唯一的网络出口：HTTPS 限制、禁止重定向、1 MiB 上限、错误脱敏 |
| `src/render.ts`、`src/details.ts` | 文本渲染与可滚动详情面板 |
| `src/session.ts` | 汇总当前分支的会话用量；不是账单 |
| `src/types.ts` | 公共数据类型与数值、时间解析工具 |

## 一次查询

```text
/usage query 或状态栏刷新
  └─ index.ts: loadConfig() + discoverHints(pi.events)
       └─ service.queryUsage(config, ctx, signal, { target, hints })
            ├─ selectAccounts: 自动发现的账户 + 用户配置账户；声明只补全 adapter/name
            └─ queryAccount（最多 4 路并发，每个账户独立总超时）
                 ├─ resolveAuth → QueryAuth { token, oauth, env, … }
                 └─ queryBuiltin(adapter) | queryCustom(account)
                      └─ http.requestJson → Snapshot { metrics, plan, notes }
  └─ render → 状态栏一行 / 详情面板
```

账户选择规则：

1. 自动账户来自 Pi 已注册且已配置认证的提供商，账户 ID 等于 provider ID。
2. 用户配置中同一 provider 的账户会替代自动账户，包括已禁用的账户。
3. 适配器按优先级确定：账户的 `adapter` 字段 → 提供方声明 → provider ID 本身。
4. 内置 provider ID（`BUILTINS` 的键）不接受声明改写，凭据只会发给它自己的适配器。

## 数据模型

`Snapshot.metrics` 中每一项是一个 `Metric`：

| 字段 | 含义 |
| --- | --- |
| `kind` | `balance` 为货币余额，必须带币种；`quota` 为订阅配额、资源包或预算 |
| `label` | 展示名，例如 `5 小时`、`资源包 · 某模型` |
| `remaining` / `used` / `limit` | 数量；`quota()` 会在给出两项时推导第三项和百分比 |
| `usedPercent` | 0–100 的已用百分比 |
| `unit` | 币种或 `tokens`、`AFP`、`requests` 等单位 |
| `resetAt` | 下次重置时间，ISO 字符串 |
| `expiresAt` | 额度到期时间，例如资源包失效时间；不是重置 |
| `unlimited` | 只有服务端明确声明时才为 true |

缺失字段保持 `undefined`，不能写成 0；没有可识别指标时适配器必须抛错，不能返回空成功。

## 新增内置适配器

1. 在 `BUILTINS` 中登记 ID 与显示名；接口未公开或未实测时标记 `experimental: true`。
2. 在 `queryBuiltin` 中分发；逻辑较多时放到独立文件，导出 `query…(auth, signal): Promise<Snapshot>`。
3. 只访问固定的官方地址，不从模型 baseUrl 推导，所有请求都经过 `requestJson` 并传入 `signal`。
4. 失败时抛出 `UsageError(status, message)`：
   - `missing-auth`：缺少凭据或凭据被拒绝；
   - `unsupported`：此类账户没有可查询的数据；
   - `error`：其他失败。
   消息不得包含 URL、响应正文或凭据；需要区分服务端错误码时，给 `requestJson` 传入 `readCode`，只保留短标识符。
5. 显示文本会删除圆括号中的内容，关键信息不要放在括号里。
6. 在 `test/` 中用 `stubFetch` 覆盖解析、错误码和不发送无关凭据这三类行为。

## 火山方舟适配器

`src/volcengine.ts` 实现火山引擎签名 V4，签名结果已用 volc-sdk-golang 生成的向量验证（见 `test/volcengine.test.ts`）。所有请求都发往 `open.volcengineapi.com`，区域 `cn-beijing`，使用 AccessKey 签名，不使用方舟推理 API Key。

| 适配器 | 接口 | 签名服务 | 内容 |
| --- | --- | --- | --- |
| `volcengine-ark` | `QueryBalanceAcct`、`ListResourcePackages`，Version 2022-01-01 | `billing` | 账户余额；生效中的方舟资源包，每个资源包一行，因此按模型分别展示 |
| `volcengine-coding` | `GetCodingPlanUsage`，Version 2024-01-01 | `ark` | Coding Plan 5 小时、每周、每月窗口的已用百分比 |
| `volcengine-agent` | `GetAFPUsage`，Version 2024-01-01 | `ark` | 个人版 Agent Plan 各窗口的 AFP 已用量与总量 |

AccessKey 按以下顺序取成对的值，不混用不同来源的两半：

1. Pi 凭据解析结果 `AuthResult.env` 中的 `VOLCENGINE_ACCESS_KEY` / `VOLCENGINE_SECRET_KEY`，由 pi-more-modelist 在 `/login` 时保存；
2. 进程环境变量 `VOLCENGINE_ACCESS_KEY` / `VOLCENGINE_SECRET_KEY`；
3. 进程环境变量 `VOLC_ACCESSKEY` / `VOLC_SECRETKEY`。

## 测试

```bash
npm run check   # TypeScript 类型检查，含 test/
npm test        # node:test，替换 fetch 后离线运行
```

测试不访问网络，也不读取真实凭据。真实账户返回的数据仍需在控制台核对。
