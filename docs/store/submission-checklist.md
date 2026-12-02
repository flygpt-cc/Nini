# 提交检查清单（Submission Checklist）

> 用法：每项必须由**人**勾选并留下证据（截图/命令输出/URL）。没证据的勾选视为未完成。
> 顺序：公共 → iOS → Android → macOS → 一致性 → 签字。

---

## 0. 公共（三端都依赖）

- [ ] 发行主体已确定：法定名称、地址、注册地写入 `privacy-policy.*` 与 `terms.*`（替换 `TODO(主体)`）。
- [ ] 隐私政策英文页可公网访问：`https://nini.example.com/privacy`，HTTP 200，无登录墙。
- [ ] 隐私政策中文页可公网访问：`https://nini.example.com/zh/privacy`。
- [ ] 服务条款英文页：`https://nini.example.com/terms`。
- [ ] 服务条款中文页：`https://nini.example.com/zh/terms`。
- [ ] 支持页：`https://nini.example.com/support`，含联系邮箱与响应时限。
- [ ] 安全页：`https://nini.example.com/security`，写清 TLS 与 E2E 的**准确**范围。
- [ ] 三个邮箱可用：`support@`、`privacy@`、`security@nini.example.com`。
- [ ] 仓库已添加 MIT `LICENSE` 文件（当前缺失；条款 §3 依赖它）。
- [ ] 所有占位 URL 已替换，`grep -r "nini.example.com" docs/store` 只剩示例说明。
- [ ] 文案**没有**价格、没有「SOC 2 / ISO / GDPR 合规」、没有「军用级加密」。
- [ ] 文案**没有**团队协作、云同步、托管编码等未上线功能。
- [ ] 关键词无竞品商标（VS Code、Cursor、GitHub、OpenAI、Claude、SSH 等）。
- [ ] 截图无真实 token、内网 IP、用户名、私有仓库路径、第三方模型名。
- [ ] 审核演示环境就绪（见 §1.4），并有 3–5 分钟录屏。

---

## 1. iOS / iPadOS

### 1.1 工程与签名

- [ ] `apps/mobile/app.json` 设置 `ios.bundleIdentifier`（自有域名反写）。
- [ ] `ios.buildNumber` 单调递增。
- [ ] App 图标 1024×1024、无 alpha、无圆角。
- [ ] `NSLocalNetworkUsageDescription` 已加入 `ios.infoPlist`，文案说明「连接你局域网内的 Nini daemon」。
- [ ] `ITSAppUsesNonExemptEncryption` 已按法务结论设置（默认建议 `false`）。
- [ ] 分发证书与 Provisioning Profile 有效（EAS 或 Xcode）。
- [ ] `npx expo export` 成功；Release archive 可上传。

### 1.2 元数据

- [ ] 名称 26 字符、副标题 27 字符、促销文本 168 字符、关键词 99 字符（提交界面复核）。
- [ ] 描述 ≤4000，且每个功能点都能在代码中找到（见 §5）。
- [ ] 主分类 Developer Tools，次分类 Productivity。
- [ ] 年龄分级问卷按 `app-store-ios.md` §2 作答，结果 4+。
- [ ] 隐私标签：Tracking = None；Linked = None；Not Linked = None（默认/自托管）。
- [ ] 支持 URL / 营销 URL / 隐私政策 URL 均可访问。

### 1.3 截图

- [ ] 6.9" 英文截图 3–10 张（真实 RN App）。
- [ ] 6.5" 英文截图 3–10 张。
- [ ] 13" iPad 英文截图 3–10 张（**真实 iPad App**，不是 Web mockup）。
- [ ] 每张有文案，且不夸大未实现功能。
- [ ] 无第三方商标/模型名。
- [ ] 审批按钮与真实 UI 一致（**Allow / Deny**，不是 mockup 里的 `Always`）。
- [ ] 未直接使用 `docs/brand/store/out/*.png`（中文且含不存在的 `Always` 按钮）。

### 1.4 审核可用性（最关键）

- [ ] 公网 demo service 可达：`https://demo.nini.example.com`。
- [ ] demo token 已生成，工作区为只读演示内容。
- [ ] 中继 demo：`wss://relay.nini.example.com` + 专用配对码（有效期覆盖审核期）。
- [ ] App Review Information 填入分步操作（见 `review-notes.md`）。
- [ ] 录屏链接可访问，覆盖「直连 + 中继 + 审批 + 文件预览」。
- [ ] 明确告知：**App 无账号体系**，demo 不是登录。
- [ ] 若无法提供 demo service：在 App 内加 demo 模式（需改代码，另开任务），否则不要提交。

### 1.5 出口合规

- [ ] 法务书面确认 `ITSAppUsesNonExemptEncryption` 取值。
- [ ] App Store Connect 的加密文档选择与结论一致。
- [ ] 法国加密声明（如出现）与结论一致。
- [ ] 证据（邮件/截图）归档到发布记录。

---

## 2. Android

### 2.1 账号与签名

- [ ] Play Console 账号已注册（个人/组织）。
- [x] 包名已定稿：`cc.flygpt.nini`（`nini.flygpt.cc` 反写，自有域名；2026-12-02 定稿，`apps/mobile/app.json` 同步）。
- [ ] 上传密钥生成并备份；启用 Play App Signing。
- [ ] AAB 可上传，版本号单调递增。
- [ ] `targetSdk` 满足 Play Console 当期提示（当前应至少 36）。

### 2.2 权限与网络

- [ ] 仅声明 `INTERNET`（可选 `ACCESS_NETWORK_STATE`）。
- [ ] 未声明相机/麦克风/定位/存储/通知权限。
- [ ] 明文流量方案定稿：全局 `usesCleartextTraffic=false`，仅对私有网段放行（或强制 https）。
- [ ] 在 Android 9+ 真机验证直连与中继均可连接。

### 2.3 商店条目

- [ ] 名称、简短说明（58 字符）、完整说明（≤4000）。
- [ ] 512×512 图标。
- [ ] 1024×500 特色图。
- [ ] 2–8 张手机截图（英文）。
- [ ] 7"/10" 平板截图（若声明平板支持）。
- [ ] 隐私政策 URL 可访问。
- [ ] 广告声明 = 无；内购 = 无。
- [ ] 内容分级问卷按 `google-play.md` §3 作答。
- [ ] AI 生成内容声明 + 举报邮箱。

### 2.4 Data safety

- [ ] 顶层三问按 `google-play.md` §2.1 作答。
- [ ] DS1–DS20 逐项与隐私政策 §4 一致。
- [ ] 「收集 = 否」的每一行都能在代码中找到依据（无 SDK、无后端）。
- [ ] 若使用官方 relay：DS19 改「是」，并补保留期。
- [ ] 删除方式写明（卸载 + 删除 `~/.nini`）。

### 2.5 测试轨道

- [ ] 内部测试轨道可安装。
- [ ] 个人新号：封闭测试 12 人 × 连续 14 天（记录起止日期与测试者数）。
- [ ] 生产访问已申请/获批。
- [ ] 分阶段发布比例已设置（建议 10% → 50% → 100%）。

---

## 3. macOS（直发 DMG）

- [ ] Developer ID Application 证书就绪。
- [ ] universal 构建（`lipo -info` 含 x86_64 + arm64）。
- [ ] `Info.plist` 含 `NSLocalNetworkUsageDescription`、版权、`LSMinimumSystemVersion`。
- [ ] 逐层 `codesign --options runtime --timestamp`。
- [ ] `codesign --verify --strict` 通过。
- [ ] `notarytool submit --wait` 成功。
- [ ] `stapler staple` + `stapler validate` 成功。
- [ ] 干净机器 `spctl -a -vvv -t install` = accepted。
- [ ] 首次启动「本地网络」权限提示正常。
- [ ] 托盘、通知、快捷键、深链、多窗口回归通过。
- [ ] 下载页含版本、架构、SHA-256、卸载说明。
- [ ] release notes 写明：无自动更新、通知点击限制、深链限制。
- [ ] **未提交 Mac App Store**（沙盒会阻止本地守护进程）。

---

## 4. 审核被拒的 5 个高发原因与本产品对策

### R1. 审核员无法使用（需要外部服务/账号）

- **条款**：Apple 2.1（App Completeness）、Google「Broken Functionality」。
- **本产品触发点**：没有账号，但必须有一台跑 daemon 的机器 + token/配对码。审核员不会自建。
- **对策**：
  1. 提供公网 demo service + 只读 token（`https://demo.nini.example.com`）；
  2. 提供专用中继 + 配对码（覆盖审核期）；
  3. App Review Information 写分步操作；
  4. 附 3–5 分钟录屏；
  5. 明确说明「这不是登录，是连接你自己的服务器」。
- **证据**：demo URL 200、录屏链接、审核备注截图。
- **红线**：demo 不可用就别提交。

### R2. 最低功能 / Web 套壳

- **条款**：Apple 4.2（Minimum Functionality）。
- **本产品触发点**：客户端是「瘦终端」，容易被误判为网页壳。
- **对策**：
  1. 说明是原生 RN 客户端，不内嵌 WebView；
  2. 展示原生能力：连接管理、本地存储、权限弹窗、文件浏览；
  3. macOS 另有托盘/通知/深链/多窗口；
  4. 截图用真实原生界面，不用 Web 控制台 mockup。
- **证据**：`apps/mobile` 为 RN 工程；截图与录屏。

### R3. 隐私政策与 Data safety 不一致

- **条款**：Apple 5.1.1、Google Data safety policy。
- **本产品触发点**：三处（iOS 标签、Play 表、隐私政策）容易各写一套。
- **对策**：
  1. 以 `privacy-policy.*` §4 的 DS1–DS20 为唯一真源；
  2. Play 表与 iOS 标签都从该表映射；
  3. 加官方 relay / 分析 SDK / 推送时，三处同时改；
  4. 提交前跑 §5 的对照检查。
- **证据**：对照表 + 三处截图。

### R4. 权限与用途说明缺失/过度

- **条款**：Apple 5.1.1（目的字符串）、Google 权限政策。
- **本产品触发点**：直连要访问局域网；Android 明文 HTTP；可能误加通知权限。
- **对策**：
  1. iOS 加 `NSLocalNetworkUsageDescription`；
  2. macOS 15+ 同样加；
  3. Android 只声明 `INTERNET`，明文仅放行私有网段；
  4. 不加未使用的权限（通知/相机/定位）。
- **证据**：`Info.plist`、合并后的 `AndroidManifest.xml`、真机权限弹窗截图。

### R5. 元数据不准确 / 夸大

- **条款**：Apple 2.3（Accurate Metadata）、Google Metadata policy。
- **本产品触发点**：容易写「零数据上传」「军用级加密」「团队协作」「云同步」；截图含竞品模型名。
- **对策**：
  1. 每个功能点对应代码路径（见 §5）；
  2. 加密只说标准算法与用途；
  3. 未上线功能一律不写；
  4. 关键词不堆竞品商标；
  5. 截图去掉 `claude-sonnet` 等第三方名。
- **证据**：§5 对照表 + 文案 diff。

### 附加：加密出口（Apple）

- 不是「被拒」高发项，但答错会卡审核。按 `app-store-ios.md` §6 处理并留法务证据。

---

## 5. 最终一致性检查

### 5.1 隐私政策 ↔ Data safety（逐条）

- [ ] DS1–DS6（个人/财务/健康）：全部「不收集」，隐私政策 §5 有对应否定句。
- [ ] DS7、DS14（消息/用户内容）：Play「不收集」，隐私政策 §4 写明只存本机 + 中继密文。
- [ ] DS10（文件）：同上，且 §8 有工作区沙箱说明。
- [ ] DS13、DS18（活动/诊断）：只存本机，§4 与 §5 一致。
- [ ] DS19（设备 ID）：默认「不收集」；若官方 relay 上线改「是」，§6/§7 保留期同步。
- [ ] DS20（位置）：不请求；§6 说明 IP 仅作网络元数据。
- [ ] 「可删除」列与隐私政策 §9 操作步骤一致。

### 5.2 描述 ↔ 代码（每个功能点）

- [ ] 会话列表/新建/恢复 → `apps/nini-service/nini_service/`（sessions API）、`apps/mobile/src/screens/SessionsScreen.tsx`
- [ ] 流式回复 → `packages/nini-core/nini_core/agent.py`、`apps/mobile/src/screens/ChatScreen.tsx`
- [ ] 工具调用展示 → `packages/nini-core/nini_core/tools/*`、`apps/mobile/src/components/ToolCard.tsx`
- [ ] 审批 write/edit/bash → `packages/nini-core/nini_core/permission.py`、`apps/mobile/src/components/PermissionBar.tsx`
- [ ] 中止运行 → `apps/nini-service` abort RPC、`apps/web/src` / mobile store
- [ ] 文件浏览/预览 → `apps/nini-service/nini_service/files.py`、`apps/mobile/src/screens/FilesScreen.tsx`
- [ ] 直连 → `packages/nini-sdk-ts/src/` direct transport
- [ ] 中继 + E2E → `apps/nini-relay/nini_relay/app.py`、`nini_service/e2e.py`、`nini-sdk-ts/src/e2e.ts`
- [ ] macOS 托盘/通知/快捷键/深链/多窗口 → `apps/desktop/src-tauri/src/{tray,notify,windows,main}.rs`
- [ ] 本地优先存储 → `apps/nini-service/nini_service/config.py`（`~/.nini`）
- [ ] BYO 模型 → `packages/nini-core/nini_core/provider/openai.py`
- [ ] 无账号 → 全局无 login/signup；`TokenStore` + pairing
- [ ] 无内购 → 无 StoreKit / Play Billing 依赖

### 5.3 截图 ↔ 真实界面

- [ ] 每张截图都能在真机/模拟器复现。
- [ ] 没有把 Web 控制台截图当 iPad/iPhone 截图。
- [ ] 没有展示未实现的功能（团队、云同步、移动端 diff）。

---

## 6. 签字

| 角色 | 姓名 | 日期 | 签字 |
| --- | --- | --- | --- |
| 发布负责人 |  |  |  |
| 法务/隐私 |  |  |  |
| 安全 |  |  |  |
| 产品/Owner |  |  |  |

> 任一签字缺失，不得提交。
