# 豆包连接器适配层

> 本文说明 `src/providers/doubao/connector-adapters.ts` 的设计与扩展方式。目标是把「一个连接器在本机怎么拿凭据、凭据放哪、用什么方式挂载」收敛成一张可测试的计划，而不是在 `connectConnector()` 里按 `authType` 猜。

## 1. 为什么需要适配层

豆包连接器市场不是单一协议。上游目录里同时存在：

- 标准 MCP OAuth（`auth_type=2`），其中一部分端点公开 PRM/DCR，可走本机 OAuth；
- 服务商自己的 OAuth（百度网盘，官方只支持 `redirect_uri=oob`）；
- 静态 token / API key（`auth_type=1/3`），字段名并不统一：`tencent_docs_token`、`kdocsToken`、`liepinUserToken`、`bozhong_api_key`、`SINA...`；
- 本机 stdio（`transport_type=3`），凭据必须落进程 env（网易邮箱、MongoDB、GitLab 等）；
- 豆包云端托管（`type=2`），本机没有端点，不能假装能连。

把这些差异写进主流程会形成第二个「provider 实现」。适配层把差异集中到一处：

```
目录条目 → describeConnector() → ConnectorAdapterShape
          → selectConnectorAdapter() → 适配器描述
          → connectorAuthPlan() → kind + fields + mappings
          → connectConnector() 按 plan 执行
```

`connectConnector()` 只消费计划，不再判断「腾讯要 Bearer、猎聘不要 Bearer」。

## 2. 适配器类型

| id               | 本机可用 | 交互 | 适用                                      |
| ---------------- | -------- | ---- | ----------------------------------------- |
| `baidu-netdisk`  | 是       | 是   | 百度网盘 MCP，官方 OOB 授权后 Bearer 挂载 |
| `standard-oauth` | 是       | 是   | 端点公开 PRM/DCR 的标准 MCP OAuth         |
| `static-token`   | 是       | 否   | 服务商访问令牌                            |
| `api-key`        | 是       | 否   | 服务商 API Key                            |
| `stdio-env`      | 是       | 否   | 本机 stdio 进程，凭据写 env               |
| `none`           | 是       | 否   | 端点公开，无需凭据                        |
| `provider-side`  | 否       | 是   | 只能豆包侧授权，本机拿不到 token/端点     |
| `cloud-only`     | 否       | 否   | 豆包云端/客户端托管，本机没有 MCP 端点    |

选择顺序固定在 `selectConnectorAdapter()`：

1. `mountable !== true` → `cloud-only`（`providerHosted`）或 `provider-side`；
2. `transport=stdio` 或详情给出 `command` → `stdio-env`；
3. 端点是 `mcp-pan.baidu.com` → `baidu-netdisk`；
4. `authType=oauth/server-side` → `standard-oauth`；
5. `token/api-key` 且详情明确 `auth_fields=[]` → `none`；否则 `static-token` / `api-key`；
6. 其余 → `none`。

## 3. 字段落点

`ConnectorAuthMapping` 只描述「值放哪」：

- stdio：`env=<字段名>`；
- HTTP：`header=<header 名>` + 可选 `prefix`（如 `Bearer `、`Token `）。

解析顺序：

1. **服务商覆盖表**（`HOST_OVERRIDES`）按 host + path 命中，只覆盖第一字段；多字段的后续字段保留同名字段 header；
2. 通用槽名 `token` / `access_token` / `accesstoken` → `Authorization: Bearer`；
3. 字段名是 `Authorization` → 原样发送，用户自带方案前缀；
4. 字段名形似 header 且含 `token`/`key` → 同名字段 header（`kdocsToken`、`bozhong_api_key`）；
5. 其余 → `Authorization: Bearer`。

已实测并登记的服务商：

| 服务商         | 端点                                    | 落点                          |
| -------------- | --------------------------------------- | ----------------------------- |
| 腾讯文档       | `docs.qq.com/openapi/mcp`               | `Authorization: Bearer`       |
| 猎聘           | `open-agent.liepin.com/mcp/user`        | `Authorization`（裸 token）   |
| 金山文档       | `mcp-center.wps.cn/skill_hub/mcp`       | `kdocsToken` 同名 header      |
| 博众           | `mcp-server.get88.cn/finance/sse`       | `bozhong_api_key` 同名 header |
| Linkfox        | `mcp-tool-gateway.linkfox.com/mcp/`     | `Authorization: Token`        |
| 火山专业数据集 | `datapro.hqd.cn-beijing.volces.com/mcp` | `X-Agent-Plan-Key`            |
| 新浪财经       | `mcp.finance.sina.com.cn/mcp-http`      | `X-Auth-Token`                |
| Gitee          | `api.gitee.com/mcp`                     | `Authorization: Bearer`       |

新增特殊服务商只在这张表加一行，不改 `connectConnector()`。

## 4. 凭据与挂载

- 每个字段独立一个 credential ref：单字段沿用 `BAZAAR_DOUBAO_<connectorId>_TOKEN`，多字段追加 `_<FIELD>` 后缀；
- 凭据只写宿主 `credentials`，patch 里只有 `${credential:REF}`；
- HTTP 连接把 mappings 渲染成 header 模板；stdio 把 mappings 渲染成 env；
- 挂载后用 `tools` 服务轮询工具数：0 工具视为空挂载，立即撤回，不谎报「已连接」；
- 百度 OOB：`buildBaiduAuthorizeUrl()` 固定 `redirect_uri=oob`，用户从结果页复制 `access_token`（或整条回调 URL），`parseBaiduAccessToken()` 提取后写凭据，再以 Bearer 挂载。

## 5. 扩展一个连接器

1. 如果只是 header 不同：在 `HOST_OVERRIDES` 加 `{host, pathPrefix, header, prefix}`；
2. 如果是新鉴权协议（如设备码、OOB、签名）：新增 `ConnectorAdapterId` 与 descriptor，在 `selectConnectorAdapter()` 加判定，在 `connectConnector()` 加一个 `kind` 分支，并把协议细节放独立模块（参考 `baidu-oauth.ts`、`standard-oauth.ts`）；
3. 如果是 stdio：确保 `describeConnector()` 能从 `mcp_config.stdio_config` 解析 `command/params/env`；
4. 补三类测试：选择器（哪条落到哪个适配器）、映射（字段落到哪个 header/env）、挂载（fake provisioner 验证 entry 形状与工具数验收）。

## 6. 已知边界

- `standard-oauth` 只对公开 PRM/DCR 的端点有效；其余 OAuth 服务商没有公开客户端注册信息，仍只能退回豆包侧授权或用户手动令牌；
- 未登记服务商的字段名到 header 仍是推断，真实服务可能要求 query 参数或签名；这类连接器需要在拿到真实 `auth_fields` 后补覆盖表；
- `provider-side` / `cloud-only` 是本机能力边界，不是错误；界面必须如实显示「豆包侧可用」或「云端托管」，不能显示「已连接」。
