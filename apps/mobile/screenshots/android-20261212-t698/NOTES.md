# T698 / S-3 真机证据（Android Release，API 36）

- 设备：`emulator-5554`（`Pixel_7_API_36_c` 档，720×1600，API 36）
- 服务：`nini-service 0.5.0`，`http://10.0.2.2:4096`（emulator → host loopback），token 来自
  `/Users/jerry/.nini/workspaces/default/token`
- 最终 APK：`apps/mobile/android/app/build/outputs/apk/release/app-release.apk`
  - sha256 `60445c13a817b3bdc93594624689168b9929273938c9cddd9c5f536e8cd65ef7`
- 改动前 APK（红证据用，T698 之前最后一次构建）：
  - sha256 `4895fe4f6c17b706d0e4758bc955a3a6745e7a678d32ed0784889af0ee245807`

## 1. 红：旧 APK 离线打开「本地已有正文」的会话

步骤（同一 emulator、同一 app data）：

1. 在线打开 `准备工作`（写入本地正文），返回列表；
2. `adb shell am force-stop cc.flygpt.nini` → 重新启动，等 `Online`（本地库在 `server.hello` 后打开）；
3. `adb shell svc wifi disable; adb shell svc data disable` → 顶栏 `Reconnecting`；
4. 打开 `准备工作`。

结果（`01-red-old-apk-offline-local-body-ignored.png`，59,135 B）：

- 首帧只有 `Waiting for the connection…`，正文一条都不显示；
- 原因：`ChatScreen` 的 `phase !== 'online'` 直接 return，`Store#openSession` 根本没被调用 →
  本地正文一次都没读（ADR P1-4 / §7.3 #8）。

## 2. 绿 A：新 APK 本地命中不出骨架

步骤：

1. 在线打开 `准备工作`（`02-scenario-a-online-open.png`，176,650 B）；
2. 返回列表 → 断网（wifi + data）→ 再打开同一会话。

结果（`03-scenario-a-offline-reopen-content.png`，171,835 B）：

- 首帧直接是完整正文，**没有** `chat-skeleton`；
- logcat（tag `ReactNativeJS`）两次打开都是：
  `'[nini] firstFrame', '{"sessionId":"ses_001a264557d3a81204c7c","kinds":[null]}'`

## 3. 绿 A'：杀进程重开 + 断网后打开（库已打开过的场景）

步骤：

1. 在线启动（等 `Online`，本地库打开）；
2. `force-stop` → 重启 → 等 `Online`；
3. 断网 → 打开 `test-wow`（本次进程内第一次打开，正文来自本地库的事件投影）。

结果（`04-scenario-a-offline-after-relaunch-content.png`，162,930 B）：

- 首帧即正文；
- logcat：`{"sessionId":"ses_001a25a128959ea286ae7","kinds":[null]}`

## 4. 绿 B：首次打开（本地无正文）→ 骨架 → 内容

步骤：

1. `adb shell pm clear cc.flygpt.nini`（本地库清空）→ 重新填 URL/token 连接；
2. `adb emu network delay 1200`（把快照 RTT 拉长到 1.2s，便于定格骨架）；
3. 打开 `NiNi x Opencode产品分析`（本地没有正文）。

结果：

- `05-scenario-b-first-open-skeleton.png`（58,627 B）：4 块 A/U 交替骨架
  （助手 8px 标签条 + 3 条 / 用户填充气泡 2 条 / 助手 4 条 / 用户 1 条），
  无头像、无 shimmer、容器顶部起始；
- `06-scenario-b-first-open-content.png`（242,052 B）：1.2s 后被真实内容替换；
- logcat：
  `{"sessionId":"ses_001a24e3d217f948ae016","kinds":["skeleton"]}`
  → `{"sessionId":"ses_001a24e3d217f948ae016","kinds":["skeleton",null]}`

## 5. 未在真机上定格 `stalled`

`adb emu network delay 6000` 没能把快照拖到 4s 以上（REST 复用了已建立的连接，
实测骨架只停了 ~0.5s：`kinds:["skeleton"]` → `["skeleton",null]`），所以没有
「4s 后出现 stalled + 重试」的真机截图。这条路径由：

- 纯函数全序（`emptyTranscriptKind({stalled:true}) === 'stalled'`）；
- store 的 `FIRST_FRAME_STALL_MS = 4000` 计时 + `stalled` 文案分支的源码守卫；
- `startFirstFrame` / `settleFirstFrame` 的建立 / 清理逻辑

覆盖，未做真机定格。

## 6. 观察（不在本卡范围）

- 断网时顶栏会保留一条 `SOCKET [object Object]` / `NETWORK_ERROR` banner：来自传输层与
  会话列表刷新，**不是** `openSession` 的快照错误（本地命中不再报 `snapshot` 失败）。
  ADR §7.3 #4 的「离线只说明原因」若要去掉这条 banner，属于 T656 的文案面，未在本卡改。
- 冷启动（进程被杀 + 无网）仍打不开本地库（`StoreProvider.tsx` 只有 `hello.server_id`
  到达才 `bootMobileLocal`），这是 T695 已记录的缺陷，S-3 的验收刻意用「在线启动过一次 →
  断网」规避，未在本卡修。
- 恢复：`adb emu network delay 0`，`svc wifi/data enable`，键盘已收起。
