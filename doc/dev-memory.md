# rod-space 开发状态快照（记忆胶囊）

> 唯一动态真相源：每完成一个里程碑验收后完整覆盖更新。项目代码仓：`rod-space`；私有数据仓：`rod-space-data`。

## 【当前版本号与所处阶段】
- **当前版本**：`v0.2.0-space-engine`
- **所处阶段**：里程碑 **M1（`/rod-core/`）与 M2（阶段一业务引擎）均已竣工验收并锁死**；即将进入 **M3（移动端优先 PWA 界面与全链路集成）**。

## 【已竣工并锁死的文件清单】
以下文件已验收通过并**锁死**，后续开发严禁擅自修改（如需改动必须先说明原因与影响面并获人工解锁审批）：
- `doc\blueprint.md`（静态架构契约）
- `rod-core\rod-telemetry.js`
- `rod-core\rod-crypto.js`
- `rod-core\rod-storage-idb.js`
- `rod-core\drivers\driver-contract.md`
- `rod-core\drivers\driver-github.js`
- `rod-core\rod-sync-engine.js`
- `app\onboarding-pairing.js`
- `app\space-manager.js`

## 【核心模块导出接口摘要】
1. **`rod-core/rod-telemetry.js`** -> `RodTelemetry`: `init`, `destroy`, `breadcrumb`, `record`, `recordError`, `sanitize`, `flush`, `exportReport`, `clear`
2. **`rod-core/rod-crypto.js`** -> `RodCrypto`（静态）: `generateSalt`, `generateIv`, `deriveMasterKey`, `generateContainerKey`, `wrapKey`, `unwrapKey`, `encryptBytes`, `decryptBytes`, `encryptText`, `decryptText`, `encryptJson`, `decryptJson`, `toBase64`, `fromBase64`
3. **`rod-core/rod-storage-idb.js`** -> `RodStorageIDB`: `open`, `close`, `getDoc`, `putDoc`, `deleteDoc`, `listDocsByPrefix`, `clearDocsByPrefix`, `putBlob`, `getBlob`, `deleteBlob`, `listBlobsByNamespace`, `clearBlobsByNamespace`, `clearNamespace`, `clearAll`
4. **`rod-core/drivers/driver-github.js`** -> `GitHubStorageDriver`, `StorageDriverError`: `readText`, `writeText`, `listDirectory`, `uploadBinary`, `downloadBinary`, `deleteResource`, `verifyConnection`
5. **`rod-core/rod-sync-engine.js`** -> `mergeBlockDocuments`, `RodSyncEngine`: `start`, `stop`, `getTrustedNow`, `getClockOffset`, `registerResource`, `unregisterResource`, `setActiveResource`, `setHeartbeatMode`, `loadLocal`, `mutateLocal`, `notifyInputActivity`, `notifyInputBlur`, `pull`, `push`, `syncAll`, `on`, `off`（事件：`doc:updated`, `sync:state`, `clock:calibrated`, `heartbeat:mode`）
6. **`app/onboarding-pairing.js`** -> `OnboardingPairingManager`
   - 构造：`new OnboardingPairingManager({ storage, telemetry?, configStorageKey? })`
   - 静态：`parseRepoInput(raw)`, `isBarcodeDetectorSupported()`, `detectQrInSource(imageSource)`
   - 实例：`getDeviceId()`, `getConfig()`, `hasConfig()`, `setupFirstDevice({ repoInput, token, branch?, passphrase, rememberKey? })`, `unlockWithPassphrase(passphrase, { rememberKey? })`, `tryRestoreSession()`, `lockSession()`, `clearAllCredentials()`, `exportPairingString(pin?)`, `inspectPairingString(raw)`, `importPairingString(raw, pin?)`
7. **`app/space-manager.js`** -> `SpaceManager`, `FILE_SIZE_SOFT_LIMIT` (10MB), `FILE_SIZE_HARD_LIMIT` (15MB), `TTL_PRESETS`
   - 构造：`new SpaceManager({ syncEngine, storage, driver, masterKey, telemetry? })`
   - 静态：`validateFileSize(fileOrBytes)` -> `{ ok, level: 'ok'|'warn'|'block', size, message? }`
   - 实例：`init()`, `destroy()`, `getTrustedNow()`, `createSpace({ name, ttlPreset })`, `listActiveSpaces()`, `openSpace(spaceId)`, `closeSpace()`, `refreshNow()`, `addTextItem(spaceId, text, { burnAfterRead? })`, `uploadFileItem(spaceId, file, { burnAfterRead?, onStage?, onProgress?, signal? })`, `getPendingUploads(spaceId?)`, `resumePendingUpload(spaceId, itemId, options?)`, `cancelPendingUpload(spaceId, itemId)`, `downloadFileItem(spaceId, item, { onProgress?, autoBurn?, signal? })`, `burnOrDeleteItem(spaceId, itemId, { status?, blobPath? })`, `destroySpace(spaceId, { reason?, onProgress? })`, `runCollaborativeGC(indexDoc)`, `on(event, fn)`, `off(event, fn)`
   - 标准事件：`spaces:changed`, `items:changed`, `pending:changed`, `sync:state`, `clock:calibrated`

## 【已避坑与关键技术决策红线（Anti-Regression）】
- `RodCrypto.toBase64` 强制按 `32KB (0x8000)` 分块转换，严禁展开运算符，防 15MB 文件栈溢出。
- `GitHubStorageDriver.downloadBinary` 使用 `Accept: application/vnd.github.raw+json` + `XHR arraybuffer` 绕过 1MB 限制；`writeText` 将并发新建 `422` 归一化为 `409 CONFLICT`。
- `OnboardingPairingManager` 将跨端统一盐值与加密校验哨兵存于远端 `/_index/vault-meta.json`（零明文口令）；非导出 `CryptoKey` 缓存于 IDB 实现 PWA 秒开（带降级兜底）。
- `SpaceManager` 通过 `documents` 区的 `pending_upload:` 前缀索引管理跨空间待续传队列（无需修改已锁死的 `RodStorageIDB`），并严格执行「先传 `.enc` 再写 `manifest.json`」原子顺序。
- `SpaceManager` 对 `manifest.json` 注入 `fieldMerger` 确保 `downloadCount` 在 409 冲突时按 `Math.max` 无损合并，且 `FILE` 块天然按 `mimeType` 扩展，未来接入图片/Web Audio 语音零基座改动。

## 【RoD 纯净度自检】
- `/rod-core/` 依然严格保持 **0 外部依赖、0 业务词汇、0 反向引用 `/app/`**；M2 全部为 `/app/` -> `/rod-core/` 单向依赖。

## 【下一微目标与待建/待解锁文件】
- **下一里程碑**：**M3（移动端优先 PWA 界面与全链路集成，内建 MIME 插件式媒体渲染位，便于未来拆离扩展）**
- **待建文件**：
  1. `manifest.json`（PWA 清单）
  2. `sw.js`（极简 Service Worker：仅缓存同源静态壳，严禁拦截任何 API 请求）
  3. `index.html`（原生 ESM PWA 入口壳）
  4. `app\app-styles.css`（纯原生现代响应式样式，移动端优先）
  5. `app\app-ui.js`（配置/解锁/配对、空间列表、剪贴板快传、拖放上传与四阶段 XHR 进度、Web Share API 导出、锁屏续传提示、两阶段销毁反馈、遥测诊断面板）
- **待解锁文件**：无。