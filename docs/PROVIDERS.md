# 模型与 Provider 配置

> 目标：Nini 不绑定模型厂商；支持从 opencode / cc-switch 导入已有的 provider 配置，
> 并且首屏不配置也能跑（echo 演示模型），但绝不让用户误以为那是真模型。

## 1. opencode 的免费模型是怎么来的（事实）

- 免费模型属于 `opencode` / `opencode-go` provider 下「input price = 0」的条目，
  是 **OpenCode 官方托管的网关**提供的配额，不是内置权重、也不是本地推理。
- 未登录 OpenCode Console 或没有 `OPENCODE_API_KEY` 时，`opencode` provider 直接不存在；
  显式选择会报 `Model unavailable`。
- 模型目录来自 [models.dev](https://models.dev)，选择器只展示「已启用且 provider 可用」的模型。
- 可以用 `OPENCODE_DISABLE_FREE_MODELS=1` 隐藏免费模型（企业策略也能整组织禁用）。

**结论**：免费额度是它的云服务商业模式，Nini 不能「照抄一份免费模型」，只能：
1. 把模型选择做成同样的目录式体验；
2. 提供常见免费/低价端点的 **preset**（用户自带 key）；
3. 保持 echo 演示模型可用，但 UI 必须明确标注「演示，无真实模型」。

## 2. cc-switch 的数据在哪（已核实）

cc-switch 把 provider 写两处：

| 位置 | 内容 |
|---|---|
| `~/.config/opencode/opencode.json` 的 `provider` | 每个 provider 的 `npm` / `options.baseURL` / `options.apiKey` / `models` |
| `~/.cc-switch/cc-switch.db` 表 `providers` | `id` / `name` / `app_type='opencode'` / `settings_config`（JSON，同上形状）/ `is_current` |

本机现有 4 个 opencode provider（DeepSeek 海外/国内、GLM 海外/国内），都带 baseURL、apiKey 与模型清单。

## 3. Nini 的 provider 模型

`~/.nini/providers.json`（0600）：

```jsonc
{
  "default": "deepseek-mainland/deepseek-flash",
  "providers": {
    "deepseek-mainland": {
      "name": "DeepSeek (mainland)",
      "base_url": "https://nag.lumosolo.com/v1",
      "api_key": "sk-...",            // 或下面的 api_key_env 二选一
      "api_key_env": "NINI_DEEPSEEK_MAINLAND_KEY",
      "supports": { "mid_system_message": true },   // 可选，见 §3.1
      "models": [
        { "id": "deepseek-flash", "name": "DeepSeek V4.1 Flash",
          "context": 1000000, "output": 384000, "reasoning": true }
      ]
    }
  }
}
```

解析优先级：**环境变量 > providers.json > 内置 echo**。

- 选择器引用格式 `provider/model`（与 opencode 一致），可带 `#variant`（V1 只做透传）。
- 密钥处理：导入时默认写 `api_key_env` 引用（值留在用户环境变量里）；只有用户显式
  `--store-key` 才把明文写进 0600 文件，并在报告里警告。
- 永不写入日志；导入报告对 key 只显示前缀 4 位。

### 3.1 `supports.mid_system_message`（ADR-0010）

回合内的引擎指令（自动继续 / 收尾）要送到模型，有两种落地方式，取决于网关：

| 取值 | 行为 | 前缀缓存 |
| --- | --- | --- |
| `true` | 指令作为**尾部的 system 消息**追加在最后一条消息之后（`wire_only`，不落库） | 只在尾部 miss |
| `false` / 缺省 / `null` | 指令拼进 system prompt 的第 3 段（历史行为） | 每次指令变化整段历史失效 |

- **默认是"未验证 = 不支持"**：网关差异很大，猜错要么 400 整个回合，要么指令被
  当成 user 内容而失效。首次接入一个网关时手工实测一次（下面给了命令），通过后再置
  `true`。
- 可以写在 provider 上（该网关所有模型），也可以写在单个 model 上覆盖；
  model 上写 `null` 表示"跟随 provider"。
- 实测数据（DeepSeek 网关，4.8k prompt 的工具轮）：尾部 system 命中 **97.7%**，
  system 改写命中 **0%**；原始 usage 与复现脚本见
  `docs/evidence/adr0010/`。

实测一个网关（不需要改代码）：

```bash
# 1) 多条 system 是否被接受，且最后一条真的当 system 用
curl -s https://<gateway>/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"<model>","messages":[
        {"role":"system","content":"You are a test assistant."},
        {"role":"user","content":"What is 2+2?"},
        {"role":"system","content":"Engine notice: reply with only the digit."}]}'
# 期望 200，且 content 只有 "4"

# 2) 两次同前缀请求（第二次只追加尾部 system），看 usage 的 cache 字段
uv run python docs/evidence/adr0010/probe.py   # 把网关/模型换成你要验的
```

## 4. CLI

```bash
nini provider ls                    # 表格：名称/来源/baseURL/模型数/是否有 key
nini provider import opencode       # 读 ~/.config/opencode/opencode.json
nini provider import ccswitch       # 读 ~/.cc-switch/cc-switch.db（app_type='opencode'）
nini provider add <name> --base-url ... --api-key-env ... --model ...
nini provider rm <name>
nini model ls [provider]
nini model use deepseek-mainland/deepseek-flash   # 写 providers.json 的 default 并重启 service
```

导入幂等：以 provider id 为键 upsert；重复导入 0 新增，只更新 baseURL/模型清单。

## 5. 桌面 / Web / 手机

- Web 的 `ModelPicker` 与移动端的 `ModelSheet` 已接 `/api/providers`、`/api/models` 与
  `PUT /api/providers/default`：按 provider 分组，显示 context / output 上限，搜索后选择。
- 切换会写 `providers.json` 并热切换 runtime，**对新会话生效**；当前已打开的会话沿用创建时的
  model。echo 演示模型显示为 `演示模型（无真实推理）`，不允许被误选为生产默认。
- 桌面端内嵌 Web，复用同一入口；桌面「导入 opencode」窗口覆盖会话 / MCP 连接器 / 默认模型建议。

## 6. 内置 preset（用户自带 key）

| preset | base_url | 说明 |
|---|---|---|
| OpenAI | `https://api.openai.com/v1` | 标准 |
| DeepSeek | `https://api.deepseek.com/v1` | 便宜、工具调用可用 |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | 国内 |
| 硅基流动 | `https://api.siliconflow.cn/v1` | 有免费模型档 |
| OpenRouter | `https://openrouter.ai/api/v1` | `:free` 后缀模型有免费额度 |
| Jojo | `https://jojo.flygpt.cc/model/v1` | 自家网关，`auto` + `jojo:<能力域>` |
| Ollama | `http://127.0.0.1:11434/v1` | 本地，无 key |

preset 只是填好 baseURL 与模型名建议，**不会替用户申请额度**，也不承诺「免费」。

## 7. 与现有实现的关系

- service 先读 `providers.json`，环境变量 `NINI_BASE_URL` / `NINI_API_KEY` / `NINI_MODEL` 仍然
  最优先（`provider_from_env`）；两者都没有时用内置 echo 演示模型。
- `apps/nini-service/nini_service/providers_api.py` 暴露目录与 `PUT /api/providers/default`；
  `nini import opencode` 的 `include_config` 复用本模块的 provider 导入逻辑。

## 8. 会话里存的 `provider/model` 怎么发出去

会话（包括从 opencode 导入的历史会话）把模型存成 `provider/model`，而 OpenAI 兼容网关
只认裸模型 id；整串发出去就是 `503 model_not_found`。发请求前统一走
`nini_core.providers.normalize_model_ref`：

| 会话里的 `model` | 当前 provider | `providers.json` | 实际发给网关 |
| --- | --- | --- | --- |
| `deepseek-mainland/deepseek-flash` | `deepseek-mainland` | 有 | `deepseek-flash`（前缀就是当前 provider） |
| `deepseek-oversea/deepseek-flash` | `deepseek-mainland` | 有 `deepseek-oversea` | `deepseek-flash`（前缀是**另一个**已知 provider） |
| `anthropic/claude-sonnet-4` | `deepseek-mainland` | 没有 `anthropic` | 原样保留（这是模型 id，不是 provider 引用） |
| `deepseek/deepseek-chat:free` | `openrouter` | openrouter 的 `models` 里有这一条 | 原样保留（聚合商自己的命名空间） |
| `deepseek-flash` | 任意 | 任意 | 原样保留（没有斜杠） |

`providers.json` 读不出来时退化为「只剥当前 provider 前缀」，不会阻断回合；失败回合的
`error` 事件与 `message.completed` 都带 `provider_id` / `model`，客户端据此显示是哪个
provider/model 出的错。
