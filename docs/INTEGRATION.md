# pi-usage 扩展集成接口

pi-usage 通过 Pi 的共享事件总线提供两个接口，双方不互相 import，也不要求加载顺序；任一方未安装时，另一方照常工作：

- **声明协议** `pi-usage:v1:discover`：注册 provider 的扩展告诉 pi-usage，“我的某个 provider 应该用哪个内置适配器查询余额”；
- **查询协议** `pi-usage:v1:query`：需要额度数据的扩展（例如 pi-router）向 pi-usage 请求查询结果，见 [查询协议](#查询协议)。

当前版本：**v1**。

## 何时需要

- provider ID 与内置适配器 ID 相同时，不需要声明，pi-usage 会直接匹配。
- provider ID 不同，例如用户在扩展里自定义了 `my-ark`，但计费接口与 `volcengine-ark` 相同，就需要声明。
- 余额接口无法用内置适配器表达时，不能通过本接口接入；请用 [自定义 HTTP 查询](../README.md#自定义-http-查询) 或提交新的内置适配器。

## 协议

pi-usage 在每次查询前，通过 `pi.events` 发出一次请求：

```ts
pi.events.emit("pi-usage:v1:discover", request);

interface DiscoverRequest {
  readonly version: 1;
  /** 当前 pi-usage 支持的适配器 ID，可用于功能检测 */
  readonly adapters: readonly string[];
  /** 必须在处理函数内同步调用；返回后再调用会被忽略 */
  register(hint: UsageHint): void;
}

interface UsageHint {
  provider: string;  // 你注册的 Pi provider ID
  adapter: string;   // pi-usage 内置适配器 ID
  name?: string;     // 账户显示名，最长 60 字符
  source?: string;   // 扩展名，在 /usage list 中显示
}
```

扩展端示例：

```ts
export default function (pi: ExtensionAPI) {
  pi.registerProvider(myArkProvider);
  pi.events.on("pi-usage:v1:discover", (data) => {
    const request = data as { version?: number; adapters?: readonly string[]; register?: (hint: unknown) => void };
    if (request?.version !== 1 || typeof request.register !== "function") return;
    if (!request.adapters?.includes("volcengine-ark")) return;
    request.register({ provider: "my-ark", adapter: "volcengine-ark", name: "我的方舟", source: "my-extension" });
  });
}
```

要点：

- **只拉不推**：pi-usage 不缓存声明，每次查询都重新收集，扩展 `/reload` 或卸载后立即生效。
- **同步回答**：Pi 的事件总线同步调用监听函数，`register` 必须在 `await` 之前调用。
- **只读请求对象**：请求对象已冻结；监听函数抛出的异常不影响查询。

## pi-usage 的校验规则

| 规则 | 原因 |
| --- | --- |
| `adapter` 必须是当前版本的内置适配器 | 声明不能引入新的网络地址 |
| 内置 provider ID 只能声明为它自己的适配器 | 防止把 OpenAI 等内置提供商的凭据发给其他服务 |
| 同一 provider 只接受第一个声明 | 多个扩展冲突时结果确定 |
| 用户配置优先于声明 | 声明只补全未配置的 `adapter` 和显示名 |
| 含控制字符的 provider ID 被丢弃，名称被截断 | 防止终端注入 |

## 凭据约定

声明本身不携带凭据。pi-usage 通过 Pi 的公共认证接口 `ctx.modelRegistry.getProviderAuth(provider)` 读取：

- `auth.apiKey` 或 `Authorization` 头：作为 `QueryAuth.token`；
- `env`：作为 `QueryAuth.env`，供需要额外凭据的适配器使用。

需要额外凭据的适配器读取以下名称：

| 适配器 | `env` 名称 | 说明 |
| --- | --- | --- |
| `volcengine-ark`、`volcengine-coding`、`volcengine-agent` | `VOLCENGINE_ACCESS_KEY`、`VOLCENGINE_SECRET_KEY` | 火山引擎 AccessKey；建议使用只授予 `ArkReadOnlyAccess` 和 `BillingCenterReadOnlyAccess` 的子用户 |

provider 扩展应把这些值保存在 Pi 凭据的 `env` 中，即 `/login` 返回 `{ type: "api_key", key, env }`，并在 `resolve()` 的结果中原样返回。这样凭据只存放在 Pi 的 `auth.json` 中，pi-usage 不读取其他扩展的文件。

## 查询协议

其他扩展可以向 pi-usage 请求余额与配额，用于自己的决策或展示。查询与 `/usage all` 走同一路径：同样的账户选择、适配器、超时和脱敏错误信息。

```ts
let answer: Promise<QueryResponse> | undefined;
pi.events.emit("pi-usage:v1:query", {
  version: 1,
  providers: ["volcengine-coding", "openai-codex"], // 可选；省略或为空时查询 /usage all 的全部账户
  includeSession: true,                               // 可选；附带本会话按模型的用量
  signal,                                             // 可选；取消查询
  respond(result) { answer = result; },               // pi-usage 在 emit 期间同步调用，最多一次
});
if (!answer) { /* 未安装 pi-usage 0.4.0+ */ }
const { results } = await answer;

interface QueryResponse {
  readonly version: 1;
  readonly results: readonly Result[]; // 与 /usage 相同的 Result：provider、status、snapshot.metrics、message、checkedAt、sessionUsage?
}
```

要点：

- **同步回应、异步结果**：`respond` 在 `emit` 返回前被调用，参数是一个 Promise；没有被调用即表示 pi-usage 未安装或版本过旧。
- **与加载顺序无关**：启动时其他扩展的 `session_start` 可能先于 pi-usage 的运行，此时查询最多等待 5 秒，待 pi-usage 的会话就绪后执行；会话已关闭、等待超时或请求被取消时，Promise 被拒绝。
- **只读、已脱敏**：结果是冻结的副本，只含公开字段；错误信息与 `/usage` 一致，不含 URL、响应正文或凭据。
- **不缓存、不推送**：每次请求都会真实查询，调用方应自行节流。pi-router 默认最短 5 分钟一次。
- `providers` 中含控制字符或超过 100 字符的 ID 会被忽略。

## 兼容性

- 新增适配器或可选字段不提升版本号；扩展应通过 `adapters` 做功能检测。
- 不兼容的变化会改用新频道 `pi-usage:v2:discover` / `pi-usage:v2:query`，v1 至少保留一个次版本周期。
- 已知实现：pi-more-modelist（npm 包 `pi-more-modelist`）为它注册的火山方舟、硅基流动、魔搭 provider 发出声明；pi-router 通过查询协议获取额度数据。
