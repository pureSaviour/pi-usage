# Changelog

## 0.4.0

### 新增

- 查询协议 v1：其他扩展通过 Pi 事件总线发出 `pi-usage:v1:query`，取得与 `/usage all` 相同、已脱敏的余额与配额结果，可按 provider 筛选，可附带本会话按模型的用量。pi-router 用它为路由策略提供额度数据。见 `docs/INTEGRATION.md`。
- `queryUsage` 的 `providers` 选项：把 `all` 查询限定到指定 provider。
- 查询在 pi-usage 会话就绪前到达时最多等待 5 秒，而不是立即失败，使扩展的加载顺序不影响结果。
- `modelscope` 适配器：魔搭 API-Inference 的可用魔粒与预扣魔粒，并按轻量、主流、旗舰三档估算可调用次数。
- 跟随路由模型：选中 pi-router 等路由虚拟模型时，状态栏（以 `⇄` 开头）、`/usage query` 和 `/usage list` 显示实际路由到的模型的账户。路由来自 `pi-router:v1:routed` 通知，没有通知时取分支最近一次成功回复；换到其他供应商时状态栏立即刷新。路由扩展只有虚拟模型的 provider 不再被列为账户。

### 变更

- `siliconflow` 适配器识别官方停用的 `/v1/user/info`（HTTP 410 / `20092`），显示“不支持”并提示到控制台查看，不再报接口错误；无效 key 单独提示。
- `siliconflow` 显示名改为“硅基流动 SiliconFlow”。

## 0.3.0

### 新增

- 火山方舟适配器，使用火山引擎 AccessKey 签名查询管控面接口：
  - `volcengine-ark`：按量付费账户余额，以及每个模型生效中的资源包剩余量、总量与到期时间；
  - `volcengine-coding`：Coding Plan 5 小时、每周、每月窗口，实验性；
  - `volcengine-agent`：个人版 Agent Plan 各窗口 AFP 用量，实验性。
- 扩展集成接口 v1：其他扩展响应 `pi-usage:v1:discover` 事件，声明 provider 应使用的内置适配器。见 `docs/INTEGRATION.md`。
- `QueryAuth.env`：携带 Pi 凭据解析结果中的 provider 级配置，供需要额外凭据的适配器读取。
- `Metric.expiresAt`：额度到期时间，与重置时间分开显示。
- `/usage list` 显示由扩展声明的账户及其适配器。
- 框架文档 `docs/ARCHITECTURE.md`，离线测试 `npm test`。

### 变更

- `requestJson` 可选读取 4xx JSON 错误体中的错误码，只保留短标识符，正文仍不展示。
- `UsageError` 增加可选 `code` 字段。

## 0.2.0-beta.1

- 统一状态栏、详情与指定账户的查询路径。
- Codex 配额查询使用匹配的 OAuth 凭据。

## 0.1.0

- 首个版本。
