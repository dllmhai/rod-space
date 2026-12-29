# RoD-CommKit v2.0 & Ephemeral Space PWA 静态架构契约库

> 本文档为项目最高级别静态真相源（Single Source of Truth），仅在架构级评审通过后允许修订。

## 1. 核心技术红线
- **范式**：RoD（Runtime-oriented Development / 面向浏览器运行时开发）
- **零依赖**：0 NPM 依赖、0 构建工具（原生 ES Modules 直跑）、0 后端服务器、0 外部信令服务
- **物理隔离与单向依赖**：
  - 允许 `/app/` 调用 `/rod-core/`
  - **严禁** `/rod-core/` 反向引用 `/app/` 或包含任何具体业务语义（如空间/Space/阅后即焚/配对等）

## 2. 全局目录拓扑
```text
\
├── index.html                        # PWA 入口（原生 ES Module）
├── manifest.json                     # PWA 清单
├── sw.js                             # 极简 SW（仅缓存同源静态壳，严禁拦截任何 API 请求）
├── doc\
│   ├── blueprint.md                  # 静态架构契约库
│   └── dev-memory.md                 # 动态开发状态快照（记忆胶囊）
├── rod-core\                         # 【独立可复用通信套件 v2.0 —— 零业务污染】
│   ├── rod-telemetry.js              # 零侵入黑匣子观测
│   ├── rod-crypto.js                 # 原生 Web Crypto 端到端加密
│   ├── rod-storage-idb.js            # L1 双分区 IndexedDB 持久化
│   ├── rod-sync-engine.js            # 五层同步核心（L1-L5、墓碑 LWW、可信时钟、双档心跳）
│   ├── rod-storage-opfs.js           # [M4 预留] 原生 OPFS 流式大文件读写
│   ├── rod-p2p-engine.js             # [M4 预留] 零后端 WebRTC 直连引擎
│   └── drivers\
│       ├── driver-contract.md        # 存储驱动标准契约
│       └── driver-github.js          # GitHub REST API 驱动（阶段一）
└── app\                              # 【宿主业务层：跨端加密临时空间】
    ├── space-manager.js              # 空间状态机、15MB 拦截、先实后清、阅后即焚、孤儿清扫
    ├── onboarding-pairing.js         # 初始化配置、主口令校验、本地加密配对串/二维码
    ├── app-ui.js                     # 移动端优先视图、剪贴板快传、Web Share API
    └── app-styles.css                # 纯原生现代响应式样式