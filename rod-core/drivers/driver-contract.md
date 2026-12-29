# RoD-CommKit v2.0 - Storage Driver Interface Contract

任何接入 `/rod-core/` 的云端静态存储后端（GitHub REST API、Cloudflare R2 / S3、WebDAV 等）必须严格实现本契约，以确保 `RodSyncEngine` 与上层业务零耦合替换底层传输引擎。

## 1. 通用运行时红线
1. **强制击穿缓存**：所有读取类请求必须携带 `cache: 'no-store'` 与动态时间戳参数（如 `_t`），杜绝浏览器或边缘节点返回陈旧副本。
2. **可信时钟采样**：每次网络响应必须尽可能解析标准 HTTP `Date` 响应头为毫秒时间戳 `serverDate`（若跨域未暴露则返回 `null`），并附带本次请求的真实往返耗时 `rttMs`。
3. **标准异常模型**：所有非预期网络或 HTTP 错误必须抛出 `StorageDriverError`，包含属性：
   - `status: number`（HTTP 状态码，网络中断时为 `0`）
   - `code: string`（如 `'CONFLICT'`, `'UNAUTHORIZED'`, `'FORBIDDEN'`, `'RATE_LIMITED'`, `'NETWORK_ERROR'`, `'ABORTED'`）
   - `path: string`（涉及的远端逻辑路径）
4. **并发冲突语义**：当 `writeText` / `uploadBinary` 携带 `baseSha`（或新建已存在的路径）遭遇远端版本冲突时，必须规范抛出 `status === 409` 且 `code === 'CONFLICT'` 的 `StorageDriverError`。
5. **幂等删除语义**：`deleteResource` 遇到远端返回 HTTP `404` 时，**严禁抛出异常**，必须视为删除成功并返回 `{ deleted: true, alreadyGone: true, ... }`。

## 2. 必须实现的 7 项异步原语

| 方法签名 | 返回值结构 | 说明 |
| :--- | :--- | :--- |
| `readText(path, { etag?, signal? })` | `Promise<{ status: 200\|304\|404, content: string\|null, sha: string\|null, etag: string\|null, serverDate: number\|null, rttMs: number }>` | 支持 `If-None-Match` 条件请求，304 零流量快速返回 |
| `writeText(path, content, { baseSha?, message?, signal? })` | `Promise<{ sha: string, etag: string\|null, serverDate: number\|null, rttMs: number }>` | UTF-8 文本提交，版本冲突抛出 `409` |
| `listDirectory(dirPath, { etag?, signal? })` | `Promise<{ status: 200\|304\|404, entries: Array<{ name, path, sha, size, type: 'file'\|'dir' }>, etag: string\|null, serverDate: number\|null, rttMs: number }>` | 列举单层目录文件与子目录 |
| `uploadBinary(path, data, { baseSha?, message?, onProgress?, signal? })` | `Promise<{ sha: string, serverDate: number\|null, rttMs: number }>` | 原生 `XMLHttpRequest` 上传，暴露 `{ loaded, total, percent }` 真实进度 |
| `downloadBinary(path, { onProgress?, signal? })` | `Promise<{ buffer: ArrayBuffer, sha: string\|null, serverDate: number\|null, rttMs: number }>` | 原始二进制流下载并暴露实时进度 |
| `deleteResource(path, { sha?, message?, signal? })` | `Promise<{ deleted: true, alreadyGone: boolean, serverDate: number\|null, rttMs: number }>` | 404 幂等成功 |
| `verifyConnection()` | `Promise<{ ok: boolean, status: number, serverDate: number\|null, rttMs: number }>` | 鉴权与仓库可达性探测 |