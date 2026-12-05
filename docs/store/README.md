# Nini 上架与合规总览（Store & Compliance）

> 状态：草稿 v0.1 · 2026-12-02
> 范围：iOS App Store、Google Play、macOS 直发（DMG）。
> 发行主体：**待定**（当前按个人开发者撰写，正文中所有 `TODO(主体)` 均需替换）。
> 本目录只放上架材料，不改代码、README、brand 与 marketing。
>
> **发行范围（2026-12-02 决定）**：**全球发行，包含中国大陆**。英文文案为主，中文为正式发布语言之一。
> 中国大陆需要额外合规，见 §10：
> - iOS：App Store 中国区需 **APP 备案号**（工信部），需境内主体 + 已备案域名
> - Android：Google Play 在中国大陆不可用，需另上华为/小米/OPPO/vivo/应用宝，需**软件著作权**与备案
> - 隐私：需 PIPL 版隐私政策；若 relay 部署在境外，需评估数据出境
> - 域名：境内访问需 ICP 备案；relay 若放境内需备案，放境外则需评估合规

---

## 1. 三端总览

| 端 | 渠道 | 形态 | 账号 | 审核 | 当前阻塞项 |
| --- | --- | --- | --- | --- | --- |
| iOS / iPadOS | App Store | Expo RN 原生客户端 | Apple Developer Program（**已有**） | 人工审核 + TestFlight | 中文/英文审核用演示路径（N26 改为 App 内 demo 模式）；截图待重做 |
| Android | Google Play | Expo RN 原生客户端 | Play Console（**待注册**） | 人工审核 + 封闭测试 | Play 账号未注册；个人新号需 12 人 × 14 天封闭测试；包名已定稿 `cc.flygpt.nini` |
| macOS | 官网直发 DMG | Tauri 2 原生壳 | Developer ID 证书 | Apple 公证（notarytool） | 未签名/未公证；当前只出 `aarch64`，需 universal |

Web 控制台与 CLI 不走上架渠道，只在官网/文档分发，因此不在本清单内。

### 一句话定位（三端统一）

> Nini 是你自己机器上编码 agent 的远程控制端：状态全部留在本机，任一端审批工具调用，中继只转发端到端加密后的密文。

---

## 2. 时间线（T-14 → T+7）

> **重要**：若 Google Play 用**个人**新账号，生产访问需要「封闭测试 ≥12 名测试者、连续 14 天」，T-14 启动不足以在 T0 上生产。二选一：
> - 用**组织账号**（需 D-U-N-S，提前 2–4 周），或
> - 把 Play 的封闭测试起点提前到 **T-30**，T0 只发 iOS + macOS，Android 在 T+14 转生产。

| 日期 | iOS | Android | macOS | 公共 / 法务 |
| --- | --- | --- | --- | --- |
| T-14 | 注册 Bundle ID；建 App Store Connect 记录；确认 EAS/Xcode 凭据 | 注册 Play Console；确认包名归属；建应用 | 申请 Developer ID Application 证书；准备 notarytool API Key | 确定发行主体；隐私政策/条款/支持页上线（真 URL） |
| T-13 | 补 `NSLocalNetworkUsageDescription`；出 6.9"/6.5"/13" 截图（英文） | 出 512 图标、1024×500 特色图、手机/平板截图 | 出 universal DMG，`codesign` + 公证 + `stapler` | 采购/配置 `nini.example.com` 域名与邮箱 |
| T-12 | 上传首个 TestFlight 构建（内部） | 上传首个 AAB 到内部测试轨道 | 在干净机器验证 Gatekeeper | 安全页（加密说明）上线 |
| T-11 | 内部测试：直连 + 中继 + 审批 + 断线重放 | 内部测试同 iOS | 冷启动 / 托盘 / 通知 / 深链回归 | 录审核演示视频（3–5 min） |
| T-10 | 修 TestFlight 反馈 | 修内部测试反馈 | 修 DMG 反馈 | 填 Data safety 草表、年龄分级草表 |
| T-9 | 对外 TestFlight（可选，需 Beta 审核） | 开封闭测试（12 人，若个人号则从今天起算 14 天） | 出带版本号的 release notes | 法务复核加密出口分类 |
| T-8 | 冻结文案与截图 | 冻结文案、图标、特色图 | 冻结 DMG 与校验和 | 复核隐私政策 ↔ Data safety 一致性 |
| T-7 | 提交 App Review（留 7 天缓冲） | 提交封闭测试轨道 | 官网上架下载页 + SHA-256 | 准备审核被拒应答模板 |
| T-5 | 处理审核问题 / 补录屏 | 收集测试者反馈 | 监控下载与崩溃反馈 | — |
| T-3 | 二审（如被拒） | 修 bug，准备生产发布 | — | 最终一致性检查（见 checklist） |
| T-1 | 选择手动发布，冻结 | 申请生产访问（如测试期满） | 冻结构建 | 客服邮箱值守 |
| T0 | 手动发布 iOS | 分阶段发布 10% | 官网公告 | 发布公告 |
| T+1 | 监控评分/崩溃 | 观察 10% 指标 | 监控 Gatekeeper 投诉 | 收集首日问题 |
| T+3 | 修 1.0.1（如需） | 扩到 50% | 修 1.0.1（如需） | 更新 FAQ |
| T+7 | 复盘 | 扩到 100% | 复盘 | 更新本目录状态 |

---

## 3. 每端前置条件

### 3.1 iOS / iPadOS

- [ ] Apple Developer Program 有效（**已有**）。
- [ ] `apps/mobile/app.json` 增加 `ios.bundleIdentifier`（建议 `com.<owned-domain>.nini`，**不要**用未持有的 `app.nini`）。
- [ ] App Store Connect 新建 App，主语言 English (U.S.)，副语言简体中文。
- [ ] 分发证书 + App Store Provisioning Profile（EAS 可代管）。
- [ ] App 图标 1024×1024、无 alpha、无圆角（Expo `icon` 字段）。
- [ ] 截图：6.9"（1320×2868 或 1290×2796）、6.5"（1284×2778）、13" iPad（2064×2752 或 2048×2732）。当前 `docs/brand/store/out/` 只有中文版，**需英文版**。
- [ ] `NSLocalNetworkUsageDescription`（直连局域网必需）。
- [ ] 审核演示服务 + 录屏（当前 App **没有** mock 模式，必须提供真实可达的 demo service）。
- [ ] 隐私政策 / 支持 URL 可公网访问。
- [ ] 出口合规（加密）答案已由法务确认（见 `app-store-ios.md` §7）。

### 3.2 Android

- [ ] Play Console 账号（**待注册**；个人 $25 一次性，组织需 D-U-N-S）。
- [x] 包名：已定稿 `cc.flygpt.nini`（自有域名 `flygpt.cc` 反写；2026-12-02，`apps/mobile/app.json` 同步）。
- [ ] 上传密钥 + 启用 Play App Signing。
- [ ] `targetSdk` 满足 Play 当期要求（以 Play Console 提示为准；新应用至少 API 35）。
- [ ] 明文流量策略：直连模式是 `http://` 局域网地址，Android 9+ 默认禁止明文，**必须**加 network security config 仅放行私有网段，或强制 https。
- [ ] 商店素材：512×512 图标、1024×500 特色图、2–8 张手机截图、7"/10" 平板截图（如声明平板支持）。
- [ ] Data safety、内容分级、广告声明、新闻应用声明。
- [ ] 隐私政策 URL。
- [ ] 若个人新号：12 名测试者 × 14 天封闭测试。

### 3.3 macOS（直发 DMG）

- [ ] Developer ID Application 证书（与 App Store 证书不同）。
- [ ] notarytool 凭据（App Store Connect API Key 推荐）。
- [ ] universal 构建（arm64 + x86_64）；当前只出 aarch64。
- [ ] `codesign --options runtime` + 公证 + `stapler`。
- [ ] 干净机器 Gatekeeper 验证（`spctl -a -vvv -t install`）。
- [ ] 官网下载页 + SHA-256 + 安装说明。
- [ ] **不上 Mac App Store**：沙盒会阻止拉起本地守护进程（见 `macos.md`）。

---

## 4. 谁负责什么（RACI）

> 单人项目时全部由「发布负责人」承担；下表用于多人协作或外包时对齐。

| 工作项 | R（执行） | A（拍板） | C（咨询） | I（知会） |
| --- | --- | --- | --- | --- |
| 文案 / 截图 | Design | Owner | Marketing | Support |
| iOS 构建与签名 | iOS Dev | Owner | — | Release |
| Android 构建与签名 | Android Dev | Owner | — | Release |
| macOS 签名/公证 | macOS Dev | Owner | — | Release |
| 隐私政策 / 条款 | Legal | Owner | Security | Support |
| Data safety / 年龄分级 | Release | Legal | — | Owner |
| 审核应答 | Support | Owner | Dev | — |
| 发布与回滚 | Release | Owner | — | 全员 |
| 加密出口分类 | Legal | Owner | Security | Release |

角色占位：Owner = `TODO(主体)`；Support = `support@nini.example.com`；Security = `security@nini.example.com`。

---

## 5. 硬事实（写作口径，不得改写）

| # | 事实 | 证据 |
| --- | --- | --- |
| F1 | 数据本地优先：token、会话、消息、文件内容、事件日志都在用户机器 `~/.nini` | `apps/nini-service/nini_service/config.py`（`home` / `db_path` / `token_path`） |
| F2 | 官方当前**没有**遥测/分析/崩溃上报 SDK | 依赖清单无 sentry/posthog/firebase 等；`apps/mobile/package.json`、`apps/web/package.json` |
| F3 | 中继只转发不透明帧，E2E 后只见密文 | `apps/nini-relay/nini_relay/app.py`；`apps/nini-service/nini_service/e2e.py`；`packages/nini-sdk-ts/src/e2e.ts` |
| F4 | 加密算法：X25519 + HKDF-SHA256 + AES-256-GCM，AAD=channel_id | `nini_service/e2e.py:93-113`、`nini-sdk-ts/src/e2e.ts:115-156` |
| F5 | 写文件/改文件/执行命令需显式批准；read/grep/glob/task 自动放行（task 只委派，子代理的写/执行仍需批准） | `packages/nini-core/nini_core/permission.py`（`DEFAULT_AUTO_ALLOW`、`needs_approval`） |
| F6 | **没有账号/登录**，只有本地 token 与配对码 | 全局搜索无 login/signup/oauth；`config.py: TokenStore`；`relay/pairing` |
| F7 | 无内购、无订阅；云服务未上线 | 代码无 IAP/StoreKit/Play Billing；无账号后端 |
| F8 | 模型调用走用户配置的 OpenAI 兼容端点；未配置时用内置 echo（不出网） | `packages/nini-core/nini_core/provider/__init__.py: provider_from_env` |
| F9 | 工作区沙箱：路径 resolve 后限制在 workspace，越界 403 | `apps/nini-service/nini_service/files.py` |
| F10 | 配对码默认 300s、最长 3600s；重连 client token 默认 7 天 | `apps/nini-relay/nini_relay/settings.py:42-45` |

**不得写入文案的表述**：SOC 2 / ISO 27001 / GDPR「合规」认证、「军用级加密」、「零数据上传」、「端到端加密」用于**直连模式**（直连是 loopback/LAN + TLS/明文 HTTP，视部署而定；E2E 只描述中继模式）。

---

## 6. 待替换清单（所有占位 URL / 邮箱 / 主体）

> 全部以 `https://nini.example.com/...` 占位。上线前逐条替换，并在本表勾选。

| 占位 | 用途 | 出现文件 | 替换为 |
| --- | --- | --- | --- |
| `https://nini.example.com/` | 官网首页 / Marketing URL | ios、google-play、macos、terms | TODO |
| `https://nini.example.com/privacy` | 隐私政策（英文） | ios、google-play、privacy.en、terms | TODO |
| `https://nini.example.com/zh/privacy` | 隐私政策（中文） | privacy.zh | TODO |
| `https://nini.example.com/terms` | 服务条款（英文） | ios、google-play、terms.en | TODO |
| `https://nini.example.com/zh/terms` | 服务条款（中文） | terms.zh | TODO |
| `https://nini.example.com/support` | 支持页 / Support URL | ios、google-play、review-notes | TODO |
| `https://nini.example.com/security` | 安全与加密说明 | ios、macos、privacy | TODO |
| `https://nini.example.com/download/macos` | macOS DMG 下载页 | macos、README | TODO |
| `https://nini.example.com/demo` | 审核演示说明页 | review-notes | TODO |
| `https://demo.nini.example.com` | 审核用 demo service 地址 | review-notes | TODO |
| `wss://relay.nini.example.com` | 审核用 relay 地址 | review-notes | TODO |
| `support@nini.example.com` | 支持邮箱 | 全部 | TODO |
| `privacy@nini.example.com` | 隐私联系邮箱 | privacy、terms | TODO |
| `security@nini.example.com` | 安全报告邮箱 | privacy、security | TODO |
| `TODO(主体)` | 发行主体法定名称/地址 | privacy、terms、README | TODO |
| `TODO(适用法律)` | 管辖法律 | terms | TODO |
| `TEAMID1234` / 证书名 | 签名示例 | macos | TODO |

---

## 7. 声明边界（我们**不**声称的）

- 不声称 SOC 2、ISO 27001、HIPAA、PCI DSS 或任何认证。
- 不声称「GDPR 合规」「CCPA 合规」；只描述事实上采取的措施，并说明各地法定权利不受影响。
- 不声称「零收集」「数据永不离开设备」：中继会转发 E2E 密文；配置了模型端点时，对话内容会发给该端点。
- 不声称「军用级 / 银行级加密」。
- 不声称团队协作、云同步、托管编码服务等**尚未实现**的能力。
- 不写价格（尚未定价）。

---

## 8. 目录导航

| 文件 | 内容 |
| --- | --- |
| `app-store-ios.md` | iOS 元数据、分级、截图、审核备注、出口合规 |
| `google-play.md` | Play 文案、Data safety、内容分级、权限 |
| `macos.md` | DMG 直发 vs MAS、公证、沙盒影响 |
| `privacy-policy.zh.md` / `.en.md` | 可发布隐私政策（中/英） |
| `terms.zh.md` / `.en.md` | 服务条款（中/英） |
| `submission-checklist.md` | 逐项勾选 + 5 大被拒原因与对策 |
| `review-notes.md` | 给审核员的说明模板（中/英） |
| `cn/` | **中国大陆发行**：APP 备案、软著、五家安卓商店、PIPL 隐私政策、数据出境（域名 `flygpt.cc`）→ 见 [`cn/README.md`](cn/README.md) |

---

## 9. 已知风险（发布前必须处置）

| 风险 | 影响 | 处置 |
| --- | --- | --- |
| iOS 无演示模式，审核员无法连接 | 100% 被拒（2.1 / 5.1.1） | 起一个公网 demo service + 录屏；或后续加 App 内 demo（需改代码，另行排期） |
| Play 个人新号 12×14 天 | 无法 T0 上生产 | 改组织账号，或把 Android 推到 T+14 |
| 仓库无 LICENSE 文件 | 条款里的 MIT 授权无依据 | 发布前加 MIT `LICENSE`（法务确认） |
| `docs/adr/0002` 与 README 仍写「无 E2E」 | 对内口径冲突，易写错文案 | 以**代码**为准；建议另开任务更新 ADR/README（不在本目录范围） |
| 截图含第三方模型名（`claude-sonnet`） | 商标与准确性风险 | 重渲染时去掉具体模型名，改为「your model」 |
| 现有 mockup 的审批按钮是 `Approve / Always / Deny`，**真实 UI 只有 Allow / Deny** | 截图与产品不一致，审核 2.3 | 必须按真实 UI 重拍，不能直接使用 `docs/brand/store/out/*.png` |
| 明文 HTTP 直连 | Android 默认拦截；审核质疑 | 仅放行私有网段或要求 https |
