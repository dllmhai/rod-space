# rod-space 开发状态快照（记忆胶囊）

> 唯一动态真相源：每完成一个里程碑验收后完整覆盖更新。项目代码仓：`rod-space`；私有数据仓：`rod-space-data`。

## 【当前版本号与所处阶段】
- **当前版本**：`v0.3.0-pwa-mvp`
- **所处阶段**：**阶段一（M1 通信基座 + M2 业务引擎 + M3 PWA 全链路集成）已全部竣工验收并锁死**；可按需进入 **M4（阶段二零后端 WebRTC 局域网 P2P 大文件直传）**、或挂载轻量化插件（本地二维码生成 / Web Audio 语音模块）、或进入 **M5（对象存储驱动与 `/rod-core/` 独立拆仓）**。

## 【已竣工并锁死的文件清单】
以下全部 14 个文件已验收通过并**锁死**，后续开发严禁擅自修改（如需改动必须先说明原因与影响面并获人工解锁审批）：
- `doc\blueprint.md`（静态架构契约）
- `rod-core\rod-telemetry.js`
- `rod-core\rod-crypto.js`
- `rod-core\rod-storage-idb.js`
- `rod-core\drivers\driver-contract.md`
- `rod-core\drivers\driver-github.js`
- `rod-core\rod-sync-engine.js`
- `app\onboarding-pairing.js`
- `app\space-manager.js`
- `manifest.json`
- `sw.js`
- `index.html`
- `app\app-styles.css`
- `app\app-ui.js`

## 【核心模块导出接口摘要】
1. **`rod-core/rod-telemetry.js`** -> `RodTelemetry`: `init`, `destroy`, `breadcrumb`, `record`, `recordError`, `sanitize`, `flush`, `exportReport`, `clear`
2. **`rod-core/rod-crypto.js`** -> `RodCrypto`（静态）: `generateSalt`, `generateIv`, `deriveMasterKey`, `generateContainerKey`, `wrapKey`, `unwrapKey`, `encryptBytes`, `decryptBytes`, `encryptText`, `decryptText`, `encryptJson`, `decryptJson`, `toBase64`, `fromBase64`
3. **`rod-core/rod-storage-idb.js`** -> `RodStorageIDB`: `open`, `close`, `getDoc`, `putDoc`, `deleteDoc`, `listDocsByPrefix`, `clearDocsByPrefix`, `putBlob`, `getBlob`, `deleteBlob`, `listBlobsByNamespace`, `clearBlobsByNamespace`, `clearNamespace`, `clearAll`
4. **`rod-core/drivers/driver-github.js`** -> `GitHubStorageDriver`, `StorageDriverError`: `readText`, `writeText`, `listDirectory`, `uploadBinary`, `downloadBinary`, `deleteResource`, `verifyConnection`（内置 `_enqueueWrite` 单仓串行写队列）
5. **`rod-core/rod-sync-engine.js`** -> `mergeBlockDocuments`, `RodSyncEngine`: `start`, `stop`, `getTrustedNow`, `getClockOffset`, `registerResource`, `unregisterResource`, `setActiveResource`, `setHeartbeatMode`, `loadLocal`, `mutateLocal`, `notifyInputActivity`, `notifyInputBlur`, `pull`, `push`, `syncAll`, `on`, `off`（事件：`doc:updated`, `sync:state`, `clock:calibrated`, `heartbeat:mode`）
6. **`app/onboarding-pairing.js`** -> `OnboardingPairingManager`: `parseRepoInput`, `isBarcodeDetectorSupported`, `detectQrInSource`, `getDeviceId`, `getConfig`, `hasConfig`, `setupFirstDevice`, `unlockWithPassphrase`, `tryRestoreSession`, `lockSession`, `clearAllCredentials`, `exportPairingString`, `inspectPairingString`, `importPairingString`
7. **`app/space-manager.js`** -> `SpaceManager`, `FILE_SIZE_SOFT_LIMIT` (10MB), `FILE_SIZE_HARD_LIMIT` (15MB), `TTL_PRESETS`: `validateFileSize`, `init`, `destroy`, `getTrustedNow`, `createSpace`, `listActiveSpaces`, `openSpace`, `closeSpace`, `refreshNow`, `addTextItem`, `uploadFileItem`, `getPendingUploads`, `resumePendingUpload`, `cancelPendingUpload`, `downloadFileItem`, `burnOrDeleteItem`, `destroySpace`, `runCollaborativeGC`, `on`, `off`（事件：`spaces:changed`, `items:changed`, `pending:changed`, `sync:state`, `clock:calibrated`）
8. **M3 PWA 外壳与交互视图**（`manifest.json`, `sw.js`, `index.html`, `app/app-styles.css`, `app/app-ui.js`）：
   - `sw.js` 严格仅缓存同源静态壳，对所有跨域 API 请求（如 `api.github.com`）与非 `GET` 请求直接放行。
   - `app/app-ui.js` 内建基于 MIME 类型的插件式媒体渲染注册表 `MEDIA_RENDERERS`（原生支持 `image/*` 预览与 `audio/*` 播放器，未来扩展 Web Audio 语音零基座改动）。

## 【已避坑与关键技术决策红线（Anti-Regression）】
- `RodCrypto.toBase64` 强制按 `32KB (0x8000)` 分块转换，严禁展开运算符，防 15MB 文件栈溢出。
- `GitHubStorageDriver` 中严禁在 `XHR` 直接调用 `xhr.getResponseHeader('date')`（会因 GitHub CORS 未暴露 `Date` 触发 Chromium 红字 `Refused to get unsafe header "date"`）；统一改用 `xhr.getAllResponseHeaders()` 正则安全提取，并在写/删响应中回退读取 `json.commit.committer.date` 校准可信时钟。
- `GitHubStorageDriver` 全部写/删原语（`writeText`/`uploadBinary`/`deleteResource`）必须经过 `_enqueueWrite` 单仓串行写队列，根除同一分支并发推进 `refs/heads/main` 引发的假性 `409 Conflict`；跨设备并发写导致的 `409` 由 `RodSyncEngine` L3 自动拉取合并重试自愈。
- `GitHubStorageDriver.downloadBinary` 使用 `Accept: application/vnd.github.raw+json` + `XHR arraybuffer` 绕过 Contents API 1MB 限制；`writeText` 将并发新建 `422` 归一化为 `409 CONFLICT`。
- `SpaceManager.burnOrDeleteItem` 仅当存在有效 `options.blobPath`（确为 `FILE` 条目）时才删除本地/远端 `.enc` 实体，纯 `TEXT` 条目直接仅写 `manifest.json` 墓碑，避免无意义 404 请求。
- `index.html` 使用标准 `<meta name="mobile-web-app-capable" content="yes" />` 替代已废弃的 `apple-mobile-web-app-capable`。
- 新建私有数据仓 `rod-space-data` 必须至少有 1 个初始提交（如 `README.md`）以初始化 `main` 分支。

## 【RoD 纯净度自检】
- `/rod-core/` 严格保持 **0 外部 NPM 依赖、0 构建工具、0 业务词汇、0 反向引用 `/app/`**；已完整具备独立拆仓复用能力。

## 【下一微目标与待建/待解锁文件】
- **可选演进方向（由架构师与用户确认优先级后启动）**：
  1. **里程碑 M4（阶段二插件）**：新增 `rod-core\rod-storage-opfs.js` + `rod-core\rod-p2p-engine.js`，挂载零后端 Vanilla ICE WebRTC 局域网 GB 级直传（64KB 切片 + 背压流控 + OPFS 流式落盘）。
  2. **体验增强插件**：零依赖本地配对二维码生成（优化手机端扫码一键导入）或 Web Audio API 加密语音插件。
  3. **里程碑 M5**：新增对象存储驱动（`driver-s3-r2.js` / `driver-webdav.js`）并将 `/rod-core/` 独立拆仓发布。
- **待解锁文件**：无（视下一步选定目标按审批制按需申请）。