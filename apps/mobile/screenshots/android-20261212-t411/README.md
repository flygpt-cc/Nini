# T411 — App 内 provider 配置（新增 / 编辑 / 测试连接 / 设默认 / 删除）

- 日期：2026-12-12
- 设备：AVD `Pixel_7_API_36_c`（emulator-5554，Android 16 / API 36，720×1600）
- 包：`cc.flygpt.nini` **Release**，`apps/mobile/android/app/build/outputs/apk/release/app-release.apk`
  - 94,854,421 B · sha256 `a56fdd61c6be45a622d77c52e11869d9c0b2479de9e422018b4f976d15a88bc0`（本任务重编译）
  - bundle 证据：`logs/bundle-strings.log` —— `assets/index.android.bundle` 内可 grep 到
    `mobile.providers.manage` / `provider-row-` / `provider-field-api-key` / `provider-test-btn` /
    `provider-delete-confirm-` / `nini-probe-` 各 1 处，说明截图的界面确实是本次代码
- 界面语言：设备系统语言 = English（所以截图里是英文文案；`mobile.providers.*` 中英都已写，
  中文由 `i18n.ts` 同一张表提供，单测 `provider-setup.test.mjs` 覆盖 en 分支）

## 临时服务（正式 `:4096` daemon 未触碰）

```bash
# 1) 一个只会回 OpenAI 风格模型清单的本地端点（测试连接「成功」用）
python3 logs/mock-models.py               # 127.0.0.1:47777，GET /v1/models -> {"data":[{id:mock-a},{id:mock-b}]}

# 2) 临时 daemon：**NINI_HOME 必须显式给**（见下面「事故与恢复」）
NINI_HOME=/tmp/t411/home NINI_LANG=zh \
  uv run python -m nini_service --host 127.0.0.1 --port 4296 \
  --home /tmp/t411/home --workspace /tmp/t411/ws --no-watch

# 3) 设备侧只反代 4096（App 直连模式默认地址就是 http://127.0.0.1:4096）
adb reverse tcp:4096 tcp:4296
```

两条 fixture provider（`/tmp/t411/home/providers.json`，0600）：

| id | base_url | key | 用途 |
| - | - | - | - |
| `mock-gateway` | `http://127.0.0.1:47777/v1` | `sk-mock` | `Configured` + 测试连接**成功**；截图 01 的默认项 |
| `local-broken` | `http://127.0.0.1:47778/v1`（无人监听） | 无 | `Not configured` + 测试连接**失败**（连接被拒） |

## 场景与判据

同屏断言都来自截图当时的 `uiautomator dump`（`text` / `resource-id`），不是事后推断。

| # | 动作 | 截图 | 同屏可见 / 断言 |
| - | - | - | - |
| 00 | 聊天页点模型 chip → 模型选择器 | `00-model-sheet-manage-entry.png` | 底部两行：`Refresh the catalogue` + **`Manage providers`**（`testID=model-sheet-manage-providers`）；第二行 `Credentials are only reported as has_key, never returned` —— 入口就在模型选择器里，因为「没有我的模型」是在这里被发现的 |
| 01 | 点 `Manage providers` | `01-provider-list.png` | `Mock Gateway  mock-gateway  [Default] [Configured]` + `http://127.0.0.1:47777/v1` + `2 models · mock-a · mock-b`；`Local Broken  local-broken  [Not configured]` + `1 models · llama3`；每行 `Set as default / Edit / Delete`（默认行按钮变灰的 `Default`） |
| 02 | `+ Add a provider` | `02-preset-choose.png` | `Choose a provider`，`GET /api/providers/presets` 的服务端预设逐个列出（OpenAI / DeepSeek / 智谱 GLM / 硅基流动 / OpenRouter / Ollama…），每个带 `Key required` / `No key needed` 与 `N suggested models`，末尾 `Custom endpoint` |
| 03 | 选 OpenAI → 输入 key | `03-form-api-key-masked.png` | `Add OpenAI`；Name/Base URL 由预设预填；API Key 显示为**圆点**（`secureTextEntry`，`testID=provider-field-api-key`），旁边 `Show`；`This endpoint needs an API key. It is never echoed after saving.`；模型 chip `gpt-5 / gpt-5-mini` |
| 04 | 保存 | `04-created-row.png` | 顶部通知 **`Added OpenAI`**，列表出现新行 `OpenAI  openai  [Configured]` —— `POST /api/providers` 201（见 `logs/daemon-provider-requests.log`） |
| 05 | 编辑 Mock Gateway → `Test connection` | `05-test-connection-ok.png` | 编辑态：API Key 输入框**空** + 占位 `Configured. Leave blank to keep it.`（`has_key` 不回填明文）；结果条 **`Connected · 12 ms · 2 models`**（绿框，`testID=provider-test-result`）；服务端 `POST /api/providers/mock-gateway/test 200` |
| 06 | 编辑 Local Broken → `Test connection` | `06-test-connection-fail.png` | 结果条 **`Connection failed: Could not reach the endpoint. Check the address and network.`**（红框）；服务端返回的是 `"All connection attempts failed"`，**原始 `ConnectError` 没有出现在界面上**（`providerErrorReason` 归类为网络文案） |
| 07 | Local Broken → `Delete`（第一次点） | `07-delete-confirm.png` | 行内二次确认 `Delete Local Broken?` + `Removes the endpoint from providers.json. If it is the default, the model falls back to the environment or the demo model.` + `Cancel / Delete it`（`testID=provider-delete-yes-local-broken`）；此时**尚未发出 DELETE**（日志里没有该请求） |
| 08 | 删除**默认** provider（Mock Gateway） | `08-deleted-default-fallback.png` | 通知 **`Removed the default provider; the model fell back to the demo model`**；`Default` 徽标消失；随后 `GET /api/info` 一次（store 的 `refreshModelInfo`），服务端 `default = None` |
| 09 | 未保存的表单直接 `Test connection` | `09-test-unsaved-probe.png` | 自定义表单（Name=`Probe`，Base URL=`http://127.0.0.1:47777/v1`）未保存即测试，结果 **`Connected · 19 ms · 2 models`**；服务端走的是 `POST /api/providers`（临时行）→ `POST /api/providers/nini-probe-mxjsgvf4-nklmll/test` → `DELETE …/nini-probe-…` |
| 10 | 返回列表 | `10-probe-left-no-row.png` | 列表仍只有 `Local Broken` / `OpenAI` 两行 —— 临时探针行**已被删除**（服务端 `GET /api/providers` 同时刻也只有这两个 id） |
| 11 | OpenAI → `Set as default` | `11-set-default.png` | 通知 **`OpenAI is now the default`**，`Default` 徽标移到 OpenAI 行；服务端 `default = openai/gpt-5` |

## 服务端请求证据

`logs/daemon-provider-requests.log`（过滤后的 daemon access log，同一会话按时间顺序）：

```
GET  /api/providers                 200   ← 打开列表
GET  /api/providers/presets         200   ← 进入选预设（打开时也拉了一次）
POST /api/providers                 201   ← 新建 OpenAI
POST /api/providers/mock-gateway/test   200   ← 已保存 id 测试（成功）
POST /api/providers/local-broken/test   200   ← 已保存 id 测试（失败）
DELETE /api/providers/mock-gateway  200   ← 删除默认项
GET  /api/info                      200   ← 删除后重读 model/model_source/provider_id
POST /api/providers                 201   ← 未保存表单的临时探针行
POST /api/providers/nini-probe-…/test   200
DELETE /api/providers/nini-probe-…  200   ← finally 清理
PUT  /api/providers/default         200   ← Set as default
GET  /api/providers                 200   ← 每次写后重读列表
```

`logs/providers-at-end.json` 是收尾时刻服务端目录（`default=openai/gpt-5`，两个 fixture 行 +
OpenAI，`local-broken` 的 `has_key=false`）。

## 事故与恢复：临时 daemon 一度写进了 `~/.nini/providers.json`

- **现象**：`--home /tmp/t411/home` 只改 daemon 自己的目录；`providers_api` 走的是
  `nini_core.providers.nini_home(os.environ)`，即 `NINI_HOME`（未设置时 = `~/.nini`）。
  第一次启动时我漏了 `NINI_HOME`，于是引导用的两个 fixture provider 与
  `default=mock-gateway/mock-a` 被写进了真实用户的 `~/.nini/providers.json`（0600）。
- **发现与处置**：`GET /api/providers` 里出现 4 条 `source=opencode` 的旧记录 → 立刻确认该文件
  不是正在跑的 `:4096` daemon 的库（那只 daemon 的 `NINI_HOME=~/.nini/workspaces/default`，
  与本次无关）→ 用 `nini_core.providers` 原样写回：**只删掉我加的 `mock-gateway` /
  `local-broken`**，4 条 opencode 记录逐字保留（比对结果：`four opencode rows byte-identical: True`）。
  `default` 复位为 `null`：该文件没有被覆盖前的备份，**原来的 `default` 值无法事后观察到**；选
  `null` 的依据是运行中的 daemon 报 `model/provider_id = null`、且 opencode 导入不会写 default。
  `/tmp/t411/providers.json.before-restore` 是覆盖后的快照，仅供比对，**不在仓库里**（含真实 key）。
- **之后**：临时 daemon 全部以 `NINI_HOME=/tmp/t411/home` 启动，`providers.json` 落在
  `/tmp/t411/home/providers.json`，真实文件此后没有再被写过（收尾时再核一次 mtime 仍是恢复时刻）。
- **给下一位的规则**：起临时 daemon 只给 `--home` **不够**，凡是会走 `/api/providers*` 的都
  必须显式 `NINI_HOME=<tmp>/home`。

## 降级（源码 + 单测证据，未单独截图）

老 daemon（没有 `/api/providers*` 路由）：`GET /api/providers` 失败 → 列表步显示
`This service does not expose a model catalogue (…)` + `Upgrade the service, or run nini provider
import opencode.`；预设步同样显示这条（而不是把 404 映射成「检查 Base URL 是否以 /v1 结尾」）。
写操作仍会以 `providerErrorReason` 的 404 文案失败——与 web 的降级一致，未额外造新规则。
这条分支由源码保证，不靠截图：`ProviderSettingsSheet.tsx` 的 `providersError` / `presetsError`
分支 + `provider-setup.test.mjs` 的 `providerErrorReason('http_404')` 断言。

## 收尾

```bash
adb reverse --remove tcp:4096
adb shell pm clear cc.flygpt.nini      # 清掉指向临时 daemon 的连接配置
# 临时 daemon（:4296）与 mock-models（:47777）已停；正式 :4096 全程未动
```

`~/.nini/providers.json` 的 mtime 在恢复之后没有再变（临时 daemon 后续只写 `/tmp/t411/home`）。
