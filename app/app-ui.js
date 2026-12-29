/**
 * rod-space - Mobile-First PWA UI & Full-Chain Runtime Integration
 * Phase 1 Application Layer (0 external dependencies, native ES Modules).
 */

import { RodTelemetry } from '../rod-core/rod-telemetry.js';
import { RodStorageIDB } from '../rod-core/rod-storage-idb.js';
import { GitHubStorageDriver } from '../rod-core/drivers/driver-github.js';
import { RodSyncEngine } from '../rod-core/rod-sync-engine.js';
import { OnboardingPairingManager } from './onboarding-pairing.js';
import { SpaceManager } from './space-manager.js';

// =========================================================================
// Pluggable MIME Media Renderer Registry (Extensible for Image / Web Audio)
// =========================================================================
const MEDIA_RENDERERS = [
  {
    match: (mime) => typeof mime === 'string' && mime.startsWith('image/'),
    render: (objectUrl, fileName) =>
      `<img src="${objectUrl}" alt="${escapeHtml(fileName)}" loading="lazy" />`
  },
  {
    match: (mime) => typeof mime === 'string' && mime.startsWith('audio/'),
    render: (objectUrl) =>
      `<audio controls preload="metadata" src="${objectUrl}"></audio>`
  }
];

function findMediaRenderer(mimeType) {
  return MEDIA_RENDERERS.find((r) => r.match(mimeType)) || null;
}

// =========================================================================
// App Runtime Singletons & UI State
// =========================================================================
const telemetry = new RodTelemetry({
  storageKey: 'rod_space_telemetry_v2',
  urlFilter: (url) => url.includes('api.github.com')
});
telemetry.init();

const storage = new RodStorageIDB('rod_space_db_v2', 1);
const onboarding = new OnboardingPairingManager({ storage, telemetry });

const state = {
  view: 'boot', // 'onboarding' | 'unlock' | 'spaces' | 'space-detail'
  onboardingTab: 'setup', // 'setup' | 'pair'
  syncState: 'idle',
  spaces: [],
  activeSpaceId: null,
  items: [],
  pendingUploads: [],
  uploadTasks: new Map(), // tempId -> { fileName, stage, percent }
  previews: new Map(), // itemId -> { url, mimeType, fileName }
  burnAfterRead: false,
  /** @type {SpaceManager | null} */
  spaceManager: null,
  /** @type {RodSyncEngine | null} */
  syncEngine: null,
  countdownTimer: null
};

const appRoot = document.getElementById('app');
const modalRoot = document.getElementById('modal-root');
const toastRoot = document.getElementById('toast-root');

// =========================================================================
// Utilities
// =========================================================================
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatRemaining(expiresAt, trustedNow) {
  if (!expiresAt) return '仅手动销毁';
  const diff = expiresAt - trustedNow;
  if (diff <= 0) return '即将到期销毁';
  const mins = Math.floor(diff / 60000);
  const hrs = Math.floor(mins / 60);
  if (hrs > 0) return `剩余 ${hrs}h ${mins % 60}m`;
  if (mins > 0) return `剩余 ${mins} 分钟`;
  return `剩余 ${Math.max(1, Math.ceil(diff / 1000))} 秒`;
}

function showToast(message, type = 'info', durationMs = 3000) {
  const el = document.createElement('div');
  el.className = `toast ${type === 'ok' ? 'toast-ok' : type === 'warn' ? 'toast-warn' : type === 'err' ? 'toast-err' : ''}`;
  el.textContent = String(message);
  toastRoot.appendChild(el);
  setTimeout(() => el.remove(), durationMs);
}

function revokeAllPreviews() {
  for (const p of state.previews.values()) {
    try {
      URL.revokeObjectURL(p.url);
    } catch (_) {
      // Ignore
    }
  }
  state.previews.clear();
}

function closeModal() {
  modalRoot.innerHTML = '';
}

function openModal(html, onMount) {
  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="modal-backdrop">
      <div class="modal-box" role="dialog" aria-modal="true">
        ${html}
      </div>
    </div>
  `;
  const backdrop = document.getElementById('modal-backdrop');
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });
  if (typeof onMount === 'function') onMount(backdrop);
}

function canWebShareFile(file) {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function' &&
    navigator.canShare({ files: [file] })
  );
}

function triggerBrowserDownload(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// =========================================================================
// Boot & Session Lifecycle
// =========================================================================
async function bootstrap() {
  try {
    await storage.open();
    const restored = await onboarding.tryRestoreSession();
    if (restored) {
      await startWorkspaceSession(restored.config, restored.masterKey);
      return;
    }
    state.view = onboarding.hasConfig() ? 'unlock' : 'onboarding';
    render();
  } catch (err) {
    telemetry.recordError(err, 'ui.bootstrap');
    state.view = 'onboarding';
    render();
    showToast(`初始化异常：${err.message}`, 'err', 4500);
  }
}

async function startWorkspaceSession(config, masterKey) {
  stopWorkspaceSession();

  const driver = new GitHubStorageDriver({
    owner: config.owner,
    repo: config.repo,
    token: config.token,
    branch: config.branch,
    telemetry
  });
  const syncEngine = new RodSyncEngine({ driver, storage, telemetry });
  const spaceManager = new SpaceManager({ syncEngine, storage, driver, masterKey, telemetry });

  state.syncEngine = syncEngine;
  state.spaceManager = spaceManager;
  state.view = 'spaces';
  state.activeSpaceId = null;
  state.items = [];

  spaceManager.on('spaces:changed', (spaces) => {
    state.spaces = spaces;
    if (state.activeSpaceId && !spaces.some((s) => s.id === state.activeSpaceId)) {
      revokeAllPreviews();
      state.activeSpaceId = null;
      state.items = [];
      state.view = 'spaces';
      showToast('当前空间已被销毁或已过期。', 'warn');
    }
    render();
  });

  spaceManager.on('items:changed', ({ spaceId, items, destroyed }) => {
    if (destroyed && state.activeSpaceId === spaceId) {
      revokeAllPreviews();
      state.activeSpaceId = null;
      state.items = [];
      state.view = 'spaces';
      render();
      return;
    }
    if (state.activeSpaceId === spaceId) {
      state.items = items;
      render();
    }
  });

  spaceManager.on('pending:changed', (pending) => {
    state.pendingUploads = pending;
    render();
  });

  spaceManager.on('sync:state', ({ state: s }) => {
    state.syncState = s;
    const pill = document.getElementById('sync-pill');
    if (pill) {
      pill.dataset.state = s;
      pill.textContent = formatSyncStateLabel(s);
    }
  });

  render();
  await spaceManager.init();

  // Refresh countdown display every 30s
  state.countdownTimer = setInterval(() => {
    if (state.view === 'spaces' || state.view === 'space-detail') {
      render();
    }
  }, 30000);
}

function stopWorkspaceSession() {
  if (state.countdownTimer !== null) {
    clearInterval(state.countdownTimer);
    state.countdownTimer = null;
  }
  revokeAllPreviews();
  if (state.spaceManager) {
    state.spaceManager.destroy();
    state.spaceManager = null;
  }
  state.syncEngine = null;
  state.spaces = [];
  state.items = [];
  state.activeSpaceId = null;
}

function formatSyncStateLabel(s) {
  switch (s) {
    case 'pulling': return '同步拉取中...';
    case 'pushing': return '加密推送中...';
    case 'offline': return '离线模式';
    case 'error': return '同步异常';
    default: return '已加密同步';
  }
}

// =========================================================================
// Main Render Router
// =========================================================================
function render() {
  if (state.view === 'onboarding') {
    renderOnboardingView();
  } else if (state.view === 'unlock') {
    renderUnlockView();
  } else if (state.view === 'spaces') {
    renderSpacesListView();
  } else if (state.view === 'space-detail') {
    renderSpaceDetailView();
  }
}

// =========================================================================
// View 1: Onboarding (First Device Setup / Pairing Import)
// =========================================================================
function renderOnboardingView() {
  const isSetup = state.onboardingTab === 'setup';
  const hasBarcode = OnboardingPairingManager.isBarcodeDetectorSupported();

  appRoot.innerHTML = `
    <header class="topbar">
      <div class="brand"><span class="brand-dot"></span> rod-space</div>
      <span class="badge badge-accent">零后端 E2EE PWA</span>
    </header>
    <main class="main-container auth-container">
      <div class="card">
        <div class="tabs">
          <button class="tab-btn ${isSetup ? 'active' : ''}" id="tab-setup">首台设备配置</button>
          <button class="tab-btn ${!isSetup ? 'active' : ''}" id="tab-pair">配对串导入</button>
        </div>
        ${isSetup ? `
          <form id="setup-form">
            <div class="form-group">
              <label>GitHub 私有数据仓库（用户名/仓库名）</label>
              <input class="input" id="inp-repo" placeholder="例如 alice/rod-space-data" required />
            </div>
            <div class="form-group">
              <label>Fine-grained PAT 令牌（仅需该仓 Contents 读写）</label>
              <input class="input" id="inp-token" type="password" placeholder="github_pat_..." required />
            </div>
            <div class="form-group">
              <label>分支名称</label>
              <input class="input" id="inp-branch" value="main" />
            </div>
            <div class="form-group">
              <label>个人主口令（永不上传，用于派生端到端主密钥）</label>
              <input class="input" id="inp-pass" type="password" minlength="4" placeholder="至少 4 位强口令" required />
            </div>
            <label class="checkbox-row" style="margin-bottom:14px;">
              <input type="checkbox" id="chk-remember" checked />
              在本机缓存不可导出密钥（下次打开免重输口令）
            </label>
            <button type="submit" class="btn btn-primary btn-block" id="btn-setup-submit">验证并初始化加密空间</button>
          </form>
        ` : `
          <form id="pair-import-form">
            <div class="form-group">
              <label>粘贴从首台设备导出的加密配对串</label>
              <textarea class="textarea" id="inp-pair-str" placeholder="RODPAIR2E:..." required></textarea>
            </div>
            <div class="form-group" id="pair-pin-group" style="display:none;">
              <label>一次性配对保护口令（4~6 位）</label>
              <input class="input" id="inp-pair-pin" type="password" placeholder="输入生成配对串时设置的临时口令" />
            </div>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <button type="submit" class="btn btn-primary" style="flex:1;" id="btn-pair-submit">导入配置</button>
              ${hasBarcode ? `<button type="button" class="btn btn-secondary" id="btn-scan-qr">原生扫码</button>` : ''}
            </div>
            <p class="muted" style="margin-top:10px;">配对串仅含仓库与加密令牌，不含个人主口令；导入后输入主口令即可解锁。</p>
          </form>
        `}
      </div>
    </main>
  `;

  document.getElementById('tab-setup').onclick = () => {
    state.onboardingTab = 'setup';
    render();
  };
  document.getElementById('tab-pair').onclick = () => {
    state.onboardingTab = 'pair';
    render();
  };

  if (isSetup) {
    document.getElementById('setup-form').onsubmit = async (e) => {
      e.preventDefault();
      const btn = document.getElementById('btn-setup-submit');
      btn.disabled = true;
      btn.textContent = '正在校验连接与派生密钥...';
      try {
        const res = await onboarding.setupFirstDevice({
          repoInput: document.getElementById('inp-repo').value,
          token: document.getElementById('inp-token').value,
          branch: document.getElementById('inp-branch').value,
          passphrase: document.getElementById('inp-pass').value,
          rememberKey: document.getElementById('chk-remember').checked
        });
        showToast(res.isNewVault ? '全新加密数据仓初始化成功！' : '已连接现有加密数据仓！', 'ok');
        await startWorkspaceSession(res.config, res.masterKey);
      } catch (err) {
        showToast(err.message, 'err', 4500);
        btn.disabled = false;
        btn.textContent = '验证并初始化加密空间';
      }
    };
  } else {
    const pairInput = document.getElementById('inp-pair-str');
    const pinGroup = document.getElementById('pair-pin-group');
    const updatePinVisibility = () => {
      const info = onboarding.inspectPairingString(pairInput.value);
      pinGroup.style.display = info.encrypted ? 'flex' : 'none';
    };
    pairInput.addEventListener('input', updatePinVisibility);

    document.getElementById('pair-import-form').onsubmit = async (e) => {
      e.preventDefault();
      const btn = document.getElementById('btn-pair-submit');
      btn.disabled = true;
      btn.textContent = '正在解密并校验...';
      try {
        await onboarding.importPairingString(
          pairInput.value,
          document.getElementById('inp-pair-pin').value
        );
        showToast('配对导入成功，请输入个人主口令解锁！', 'ok');
        state.view = 'unlock';
        render();
      } catch (err) {
        showToast(err.message, 'err', 4500);
        btn.disabled = false;
        btn.textContent = '导入配置';
      }
    };

    const scanBtn = document.getElementById('btn-scan-qr');
    if (scanBtn) {
      scanBtn.onclick = () => openQrScannerModal((code) => {
        pairInput.value = code;
        updatePinVisibility();
        showToast('扫码成功！', 'ok');
      });
    }
  }
}

// =========================================================================
// View 2: Unlock Screen
// =========================================================================
function renderUnlockView() {
  const cfg = onboarding.getConfig();
  appRoot.innerHTML = `
    <header class="topbar">
      <div class="brand"><span class="brand-dot"></span> rod-space</div>
      <span class="muted">${cfg ? escapeHtml(`${cfg.owner}/${cfg.repo}`) : ''}</span>
    </header>
    <main class="main-container auth-container">
      <div class="card">
        <h2 class="card-title">解锁加密空间</h2>
        <p class="muted" style="margin-top:-6px; margin-bottom:14px;">数据仓：${cfg ? escapeHtml(`${cfg.owner}/${cfg.repo}`) : '未配置'}</p>
        <form id="unlock-form">
          <div class="form-group">
            <label>个人主口令</label>
            <input class="input" id="inp-unlock-pass" type="password" placeholder="请输入个人主口令" required autofocus />
          </div>
          <label class="checkbox-row" style="margin-bottom:14px;">
            <input type="checkbox" id="chk-unlock-remember" checked />
            记住本机密钥（免重输秒开）
          </label>
          <button type="submit" class="btn btn-primary btn-block" id="btn-unlock-submit">解锁进入</button>
        </form>
        <div style="margin-top:14px; text-align:center;">
          <button class="btn btn-ghost btn-sm" id="btn-reset-device">切换仓库 / 清除本机配置</button>
        </div>
      </div>
    </main>
  `;

  document.getElementById('unlock-form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btn-unlock-submit');
    btn.disabled = true;
    btn.textContent = '正在派生主密钥...';
    try {
      const res = await onboarding.unlockWithPassphrase(
        document.getElementById('inp-unlock-pass').value,
        { rememberKey: document.getElementById('chk-unlock-remember').checked }
      );
      await startWorkspaceSession(res.config, res.masterKey);
    } catch (err) {
      showToast(err.message, 'err', 4000);
      btn.disabled = false;
      btn.textContent = '解锁进入';
    }
  };

  document.getElementById('btn-reset-device').onclick = async () => {
    if (!confirm('确认清除本机保存的仓库与令牌配置吗？云端数据不受影响。')) return;
    await onboarding.clearAllCredentials();
    state.view = 'onboarding';
    render();
  };
}

// =========================================================================
// Shared Topbar & Pending Upload Recovery Banner
// =========================================================================
function renderWorkspaceTopbar() {
  return `
    <header class="topbar">
      <div class="brand"><span class="brand-dot"></span> rod-space</div>
      <div class="topbar-actions">
        <span class="sync-pill" id="sync-pill" data-state="${state.syncState}">${formatSyncStateLabel(state.syncState)}</span>
        <button class="btn btn-secondary btn-sm" id="btn-refresh" title="立即同步">同步</button>
        <button class="btn btn-secondary btn-sm" id="btn-pairing" title="导出加密配对串">配对</button>
        <button class="btn btn-ghost btn-sm" id="btn-telemetry" title="遥测诊断面板">诊断</button>
        <button class="btn btn-ghost btn-sm" id="btn-lock" title="锁定会话">锁定</button>
      </div>
    </header>
  `;
}

function bindTopbarActions() {
  document.getElementById('btn-refresh').onclick = async () => {
    if (!state.spaceManager) return;
    await state.spaceManager.refreshNow();
    showToast('已触发全量同步', 'ok', 1800);
  };
  document.getElementById('btn-pairing').onclick = () => openPairingExportModal();
  document.getElementById('btn-telemetry').onclick = () => openTelemetryModal();
  document.getElementById('btn-lock').onclick = async () => {
    stopWorkspaceSession();
    await onboarding.lockSession();
    state.view = 'unlock';
    render();
  };
}

function renderPendingBannerHtml() {
  if (!state.pendingUploads.length) return '';
  return `
    <div class="pending-banner">
      <div style="font-weight:600; font-size:13px; color:#fde68a;">发现 ${state.pendingUploads.length} 个中断的待续传文件（已加密缓存在本机，无需重选）</div>
      ${state.pendingUploads.map((p) => `
        <div class="pending-row">
          <span>${escapeHtml(p.fileName)} (${formatBytes(p.size)})</span>
          <div style="display:flex; gap:6px;">
            <button class="btn btn-primary btn-sm" data-resume-space="${escapeHtml(p.spaceId)}" data-resume-item="${escapeHtml(p.itemId)}">一键续传</button>
            <button class="btn btn-ghost btn-sm" data-cancel-space="${escapeHtml(p.spaceId)}" data-cancel-item="${escapeHtml(p.itemId)}">取消</button>
          </div>
        </div>
      `).join('')}
    </div>
  `;
}

function bindPendingBannerActions() {
  appRoot.querySelectorAll('[data-resume-item]').forEach((btn) => {
    btn.onclick = async () => {
      const spaceId = btn.dataset.resumeSpace;
      const itemId = btn.dataset.resumeItem;
      btn.disabled = true;
      btn.textContent = '续传中...';
      try {
        await state.spaceManager.resumePendingUpload(spaceId, itemId, {
          onProgress: ({ percent }) => { btn.textContent = `续传 ${percent}%`; }
        });
        showToast('断点续传成功！', 'ok');
      } catch (err) {
        showToast(`续传失败：${err.message}`, 'err', 4000);
        btn.disabled = false;
        btn.textContent = '一键续传';
      }
    };
  });

  appRoot.querySelectorAll('[data-cancel-item]').forEach((btn) => {
    btn.onclick = async () => {
      await state.spaceManager.cancelPendingUpload(btn.dataset.cancelSpace, btn.dataset.cancelItem);
      showToast('已清除待续传任务', 'info');
    };
  });
}

// =========================================================================
// View 3: Active Spaces List
// =========================================================================
function renderSpacesListView() {
  const trustedNow = state.spaceManager ? state.spaceManager.getTrustedNow() : Date.now();

  appRoot.innerHTML = `
    ${renderWorkspaceTopbar()}
    <main class="main-container">
      ${renderPendingBannerHtml()}
      <div class="section-header">
        <div>
          <h2 style="margin:0; font-size:20px;">临时加密空间</h2>
          <span class="muted">全端 AES-GCM 端到端加密 · 销毁即擦除密钥与云端实体</span>
        </div>
        <button class="btn btn-primary" id="btn-new-space">+ 新建空间</button>
      </div>
      ${state.spaces.length === 0 ? `
        <div class="empty-state">
          <p style="margin:0 0 10px;">暂无活跃临时空间</p>
          <button class="btn btn-secondary btn-sm" id="btn-empty-new">创建第一个加密空间</button>
        </div>
      ` : `
        <div class="space-grid">
          ${state.spaces.map((sp) => `
            <div class="space-card" data-open-space="${escapeHtml(sp.id)}">
              <div class="space-card-top">
                <div class="space-name">${escapeHtml(sp.name)}</div>
                <span class="badge ${sp.expiresAt ? 'badge-warn' : 'badge-accent'}">${formatRemaining(sp.expiresAt, trustedNow)}</span>
              </div>
              <div class="space-meta">
                <span>${sp.fileCount} 个文件 · ${formatBytes(sp.totalBytes)}</span>
                <span>点击进入 →</span>
              </div>
            </div>
          `).join('')}
        </div>
      `}
    </main>
  `;

  bindTopbarActions();
  bindPendingBannerActions();

  document.getElementById('btn-new-space').onclick = () => openCreateSpaceModal();
  const emptyNew = document.getElementById('btn-empty-new');
  if (emptyNew) emptyNew.onclick = () => openCreateSpaceModal();

  appRoot.querySelectorAll('[data-open-space]').forEach((card) => {
    card.onclick = async () => {
      const spaceId = card.dataset.openSpace;
      try {
        state.activeSpaceId = spaceId;
        state.view = 'space-detail';
        state.items = [];
        revokeAllPreviews();
        render();
        await state.spaceManager.openSpace(spaceId);
      } catch (err) {
        state.activeSpaceId = null;
        state.view = 'spaces';
        render();
        showToast(err.message, 'err');
      }
    };
  });
}

// =========================================================================
// View 4: Active Space Detail (Clipboard, Dropzone, XHR Progress, Items)
// =========================================================================
function renderSpaceDetailView() {
  const space = state.spaces.find((s) => s.id === state.activeSpaceId);
  const trustedNow = state.spaceManager ? state.spaceManager.getTrustedNow() : Date.now();
  const tasksHtml = Array.from(state.uploadTasks.entries()).map(([tid, t]) => renderUploadTaskHtml(tid, t)).join('');

  appRoot.innerHTML = `
    ${renderWorkspaceTopbar()}
    <main class="main-container">
      ${renderPendingBannerHtml()}
      <div class="space-header-bar">
        <div class="space-header-left">
          <button class="btn btn-secondary btn-sm" id="btn-back-spaces">← 返回</button>
          <div style="min-width:0;">
            <div style="font-weight:700; font-size:17px; word-break:break-word;">${escapeHtml(space?.name || '加密空间')}</div>
            <span class="badge ${space?.expiresAt ? 'badge-warn' : 'badge-accent'}">${formatRemaining(space?.expiresAt, trustedNow)}</span>
          </div>
        </div>
        <button class="btn btn-danger-soft btn-sm" id="btn-destroy-space">销毁空间</button>
      </div>

      <section class="card">
        <textarea class="textarea" id="inp-quick-text" placeholder="输入或粘贴要跨端快传的文本、链接、验证码..."></textarea>
        <div class="composer-toolbar">
          <label class="checkbox-row">
            <input type="checkbox" id="chk-burn-after-read" ${state.burnAfterRead ? 'checked' : ''} />
            阅后即焚（对端读取/下载一次后全端销毁）
          </label>
          <div class="composer-actions">
            <button class="btn btn-secondary btn-sm" id="btn-paste-send">剪贴板一键发送</button>
            <button class="btn btn-primary btn-sm" id="btn-send-text">发送文本</button>
          </div>
        </div>
        <div class="dropzone" id="file-dropzone">
          <input type="file" id="inp-file-picker" multiple />
          <div><strong>点击选取或拖入文件</strong>（云端快传上限 15MB · 全程 AES-GCM 加密）</div>
        </div>
        <div id="upload-tasks-root">${tasksHtml}</div>
      </section>

      <section class="item-list" id="item-list">
        ${state.items.length === 0 ? `
          <div class="empty-state">空间内暂无内容，发送一段文本或拖入文件即可全端同步</div>
        ` : state.items.map((item) => renderItemCardHtml(item)).join('')}
      </section>
    </main>
  `;

  bindTopbarActions();
  bindPendingBannerActions();

  document.getElementById('btn-back-spaces').onclick = () => {
    revokeAllPreviews();
    state.spaceManager?.closeSpace();
    state.activeSpaceId = null;
    state.items = [];
    state.view = 'spaces';
    render();
  };

  document.getElementById('btn-destroy-space').onclick = () => {
    if (space) openDestroyConfirmModal(space);
  };

  document.getElementById('chk-burn-after-read').onchange = (e) => {
    state.burnAfterRead = e.target.checked;
  };

  const textInput = document.getElementById('inp-quick-text');
  document.getElementById('btn-send-text').onclick = async () => {
    const val = textInput.value;
    if (!val.trim()) return;
    try {
      await state.spaceManager.addTextItem(state.activeSpaceId, val, { burnAfterRead: state.burnAfterRead });
      textInput.value = '';
      showToast('加密文本已发送', 'ok', 1800);
    } catch (err) {
      showToast(err.message, 'err');
    }
  };

  document.getElementById('btn-paste-send').onclick = async () => {
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      showToast('当前浏览器不支持一键读取剪贴板，请手动粘贴。', 'warn');
      return;
    }
    try {
      const clip = await navigator.clipboard.readText();
      if (!clip.trim()) {
        showToast('剪贴板为空', 'warn');
        return;
      }
      await state.spaceManager.addTextItem(state.activeSpaceId, clip, { burnAfterRead: state.burnAfterRead });
      showToast('已从剪贴板加密发送！', 'ok', 1800);
    } catch (_) {
      showToast('无法读取剪贴板权限，请直接在输入框粘贴。', 'warn');
    }
  };

  // Drag & Drop + File Picker
  const dropzone = document.getElementById('file-dropzone');
  const filePicker = document.getElementById('inp-file-picker');
  dropzone.onclick = () => filePicker.click();
  dropzone.ondragover = (e) => { e.preventDefault(); dropzone.classList.add('dragover'); };
  dropzone.ondragleave = () => dropzone.classList.remove('dragover');
  dropzone.ondrop = (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer?.files?.length) handleSelectedFiles(Array.from(e.dataTransfer.files));
  };
  filePicker.onchange = () => {
    if (filePicker.files?.length) {
      handleSelectedFiles(Array.from(filePicker.files));
      filePicker.value = '';
    }
  };

  bindItemCardActions();
}

function renderUploadTaskHtml(tid, task) {
  const stages = [
    { key: 'encrypting', label: '1.本地加密' },
    { key: 'caching', label: '2.缓存落盘' },
    { key: 'uploading', label: `3.上传云端 ${task.percent}%` },
    { key: 'publishing', label: '4.全端可见' }
  ];
  const order = ['encrypting', 'caching', 'uploading', 'publishing', 'done'];
  const currIdx = order.indexOf(task.stage);

  return `
    <div class="upload-task-card" data-upload-task="${tid}">
      <div style="display:flex; justify-content:space-between; font-size:13px; font-weight:600;">
        <span style="word-break:break-all;">${escapeHtml(task.fileName)}</span>
        <span>${task.percent}%</span>
      </div>
      <div class="progress-track"><div class="progress-fill" style="width:${task.percent}%"></div></div>
      <div class="stage-pills">
        ${stages.map((st, idx) => `
          <span class="stage-pill ${idx < currIdx ? 'done' : idx === currIdx ? 'active' : ''}">${st.label}</span>
        `).join('')}
      </div>
    </div>
  `;
}

async function handleSelectedFiles(files) {
  for (const file of files) {
    const check = SpaceManager.validateFileSize(file);
    if (!check.ok) {
      showToast(check.message, 'err', 4500);
      continue;
    }
    if (check.level === 'warn') {
      showToast(check.message, 'warn', 3500);
    }

    const tempId = `up_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    state.uploadTasks.set(tempId, { fileName: file.name, stage: 'encrypting', percent: 0 });
    render();

    try {
      await state.spaceManager.uploadFileItem(state.activeSpaceId, file, {
        burnAfterRead: state.burnAfterRead,
        onStage: (stage) => {
          const t = state.uploadTasks.get(tempId);
          if (t) {
            t.stage = stage;
            if (stage === 'publishing' || stage === 'done') t.percent = 100;
            updateUploadTaskDom(tempId, t);
          }
        },
        onProgress: ({ percent }) => {
          const t = state.uploadTasks.get(tempId);
          if (t) {
            t.percent = percent;
            updateUploadTaskDom(tempId, t);
          }
        }
      });
      state.uploadTasks.delete(tempId);
      render();
      showToast(`已加密上传：${file.name}`, 'ok');
    } catch (err) {
      state.uploadTasks.delete(tempId);
      render();
      showToast(`上传中断（已缓存可续传）：${err.message}`, 'err', 4500);
    }
  }
}

function updateUploadTaskDom(tempId, task) {
  const el = appRoot.querySelector(`[data-upload-task="${tempId}"]`);
  if (el) {
    el.outerHTML = renderUploadTaskHtml(tempId, task);
  }
}

function renderItemCardHtml(item) {
  const burnBadge = item.burnAfterRead ? `<span class="badge badge-danger">阅后即焚</span>` : '';
  const timeStr = new Date(item.createdAt || item.updated || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  if (item.type === 'TEXT') {
    return `
      <article class="item-card">
        <div class="item-header">
          <div style="display:flex; gap:6px; align-items:center;">
            <span class="badge badge-accent">文本</span>
            ${burnBadge}
            <span class="muted">${timeStr}</span>
          </div>
          <div class="item-actions">
            <button class="btn btn-secondary btn-sm" data-copy-text="${escapeHtml(item.id)}">复制</button>
            <button class="btn btn-ghost btn-sm" data-del-item="${escapeHtml(item.id)}">删除</button>
          </div>
        </div>
        <div class="item-text-body" data-copy-text="${escapeHtml(item.id)}" title="点击复制">${escapeHtml(item.text)}</div>
      </article>
    `;
  }

  const preview = state.previews.get(item.id);
  const renderer = findMediaRenderer(item.mimeType);

  return `
    <article class="item-card">
      <div class="item-header">
        <div style="display:flex; gap:6px; align-items:center;">
          <span class="badge badge-ok">文件</span>
          ${burnBadge}
          <span class="muted">${timeStr} · 下载 ${item.downloadCount || 0} 次</span>
        </div>
        <button class="btn btn-ghost btn-sm" data-del-item="${escapeHtml(item.id)}">删除</button>
      </div>
      <div class="item-file-row">
        <div class="item-file-info">
          <div class="item-file-name">${escapeHtml(item.fileName)}</div>
          <div class="muted">${formatBytes(item.size)} · ${escapeHtml(item.mimeType || 'binary')}</div>
        </div>
        <div class="item-actions">
          ${renderer && !preview && !item.burnAfterRead ? `<button class="btn btn-secondary btn-sm" data-preview-file="${escapeHtml(item.id)}">预览</button>` : ''}
          <button class="btn btn-primary btn-sm" data-export-file="${escapeHtml(item.id)}" data-mode="share">分享 / 下载</button>
          <button class="btn btn-secondary btn-sm" data-export-file="${escapeHtml(item.id)}" data-mode="download">另存</button>
        </div>
      </div>
      ${preview && renderer ? `<div class="item-media-preview">${renderer.render(preview.url, preview.fileName)}</div>` : ''}
    </article>
  `;
}

function bindItemCardActions() {
  appRoot.querySelectorAll('[data-copy-text]').forEach((el) => {
    el.onclick = async () => {
      const item = state.items.find((i) => i.id === el.dataset.copyText);
      if (!item) return;
      try {
        await navigator.clipboard.writeText(item.text || '');
        showToast(item.burnAfterRead ? '已复制，该阅后即焚文本正在销毁！' : '已复制到剪贴板', 'ok', 2000);
        if (item.burnAfterRead) {
          await state.spaceManager.burnOrDeleteItem(state.activeSpaceId, item.id, { status: 'BURNED' });
        }
      } catch (_) {
        showToast('复制失败，请长按手动选择文本。', 'warn');
      }
    };
  });

  appRoot.querySelectorAll('[data-preview-file]').forEach((btn) => {
    btn.onclick = async () => {
      const item = state.items.find((i) => i.id === btn.dataset.previewFile);
      if (!item) return;
      btn.disabled = true;
      btn.textContent = '解密中...';
      try {
        const res = await state.spaceManager.downloadFileItem(state.activeSpaceId, item, {
          autoBurn: false,
          onProgress: ({ percent }) => { btn.textContent = `${percent}%`; }
        });
        const url = URL.createObjectURL(res.blob);
        state.previews.set(item.id, { url, mimeType: res.mimeType, fileName: res.fileName });
        render();
      } catch (err) {
        showToast(`解密预览失败：${err.message}`, 'err');
        btn.disabled = false;
        btn.textContent = '预览';
      }
    };
  });

  appRoot.querySelectorAll('[data-export-file]').forEach((btn) => {
    btn.onclick = async () => {
      const item = state.items.find((i) => i.id === btn.dataset.exportFile);
      if (!item) return;
      const mode = btn.dataset.mode;
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '解密中...';
      try {
        const res = await state.spaceManager.downloadFileItem(state.activeSpaceId, item, {
          autoBurn: true,
          onProgress: ({ percent }) => { btn.textContent = `${percent}%`; }
        });

        let delivered = false;
        if (mode === 'share') {
          const shareFile = new File([res.blob], res.fileName, { type: res.mimeType });
          if (canWebShareFile(shareFile)) {
            try {
              await navigator.share({ files: [shareFile], title: res.fileName });
              delivered = true;
            } catch (shareErr) {
              if (shareErr && shareErr.name === 'AbortError') delivered = true;
            }
          }
        }
        if (!delivered) {
          triggerBrowserDownload(res.blob, res.fileName);
        }
        showToast(res.burned ? '文件已交付并触发阅后即焚销毁！' : '文件已解密导出', 'ok');
      } catch (err) {
        showToast(`导出失败：${err.message}`, 'err', 4000);
      } finally {
        btn.disabled = false;
        btn.textContent = origText;
      }
    };
  });

  appRoot.querySelectorAll('[data-del-item]').forEach((btn) => {
    btn.onclick = async () => {
      const item = state.items.find((i) => i.id === btn.dataset.delItem);
      if (!item) return;
      await state.spaceManager.burnOrDeleteItem(state.activeSpaceId, item.id, {
        status: 'DESTROYED',
        blobPath: item.blobPath || null
      });
      showToast('已删除条目', 'info', 1800);
    };
  });
}

// =========================================================================
// Modals: Create Space, Destroy Confirm, Pairing Export, Telemetry, QR Scan
// =========================================================================
function openCreateSpaceModal() {
  openModal(`
    <h3 class="modal-title">新建临时加密空间</h3>
    <form id="create-space-form">
      <div class="form-group">
        <label>空间名称（端到端加密存储）</label>
        <input class="input" id="inp-space-name" placeholder="例如：手机传图 / 临时资料" required autofocus />
      </div>
      <div class="form-group">
        <label>自动销毁时效（基于可信时钟）</label>
        <select class="select" id="sel-space-ttl">
          <option value="15m">15 分钟后自动销毁</option>
          <option value="1h" selected>1 小时后自动销毁</option>
          <option value="6h">6 小时后自动销毁</option>
          <option value="24h">24 小时后自动销毁</option>
          <option value="manual">仅手动销毁</option>
        </select>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn btn-secondary" id="btn-cancel-create">取消</button>
        <button type="submit" class="btn btn-primary" id="btn-confirm-create">创建空间</button>
      </div>
    </form>
  `, () => {
    document.getElementById('btn-cancel-create').onclick = closeModal;
    document.getElementById('create-space-form').onsubmit = async (e) => {
      e.preventDefault();
      const btn = document.getElementById('btn-confirm-create');
      btn.disabled = true;
      btn.textContent = '创建中...';
      try {
        const sp = await state.spaceManager.createSpace({
          name: document.getElementById('inp-space-name').value,
          ttlPreset: document.getElementById('sel-space-ttl').value
        });
        closeModal();
        state.activeSpaceId = sp.id;
        state.view = 'space-detail';
        state.items = [];
        render();
        await state.spaceManager.openSpace(sp.id);
        showToast('加密空间已创建', 'ok');
      } catch (err) {
        showToast(err.message, 'err');
        btn.disabled = false;
        btn.textContent = '创建空间';
      }
    };
  });
}

function openDestroyConfirmModal(space) {
  openModal(`
    <h3 class="modal-title" style="color:#fca5a5;">彻底销毁临时空间</h3>
    <p class="muted" style="margin:0;">确认销毁「<strong>${escapeHtml(space.name)}</strong>」？将立刻擦除空间密钥、清空本机缓存并清扫云端全部加密实体，此操作不可撤销。</p>
    <div id="destroy-status-box" class="destroy-progress-box" style="display:none;"></div>
    <div class="modal-actions" id="destroy-actions">
      <button class="btn btn-secondary" id="btn-cancel-destroy">取消</button>
      <button class="btn btn-danger" id="btn-confirm-destroy">确认彻底销毁</button>
    </div>
  `, () => {
    document.getElementById('btn-cancel-destroy').onclick = closeModal;
    document.getElementById('btn-confirm-destroy').onclick = async () => {
      const box = document.getElementById('destroy-status-box');
      const actions = document.getElementById('destroy-actions');
      box.style.display = 'block';
      box.textContent = '正在执行阶段 3A：擦除空间密钥与本机缓存...';
      actions.style.display = 'none';

      try {
        await state.spaceManager.destroySpace(space.id, {
          reason: 'DESTROYED',
          onProgress: ({ phase, removed, total }) => {
            if (phase === '3A_KEY_WIPED') {
              box.textContent = '密钥已擦除 → 正在列举并释放云端临时文件...';
            } else if (phase === '3B_PURGING') {
              box.textContent = `密钥已擦除 → 正在释放云端临时文件 ${removed}/${total}...`;
            } else if (phase === 'DONE') {
              box.textContent = `空间已彻底销毁（共清理云端实体 ${removed}/${total}）`;
            }
          }
        });
        setTimeout(() => {
          closeModal();
          showToast('空间已彻底销毁', 'ok');
        }, 700);
      } catch (err) {
        box.textContent = `销毁过程遇到错误：${err.message}`;
        actions.style.display = 'flex';
      }
    };
  });
}

function openPairingExportModal() {
  const randomPin = String(Math.floor(100000 + Math.random() * 900000));
  openModal(`
    <h3 class="modal-title">生成多端加密配对串</h3>
    <p class="muted" style="margin:0;">用于快速配置手机或另一台电脑（不含个人主口令）。建议使用下方一次性 6 位保护口令加密配对串。</p>
    <div class="form-group">
      <label>一次性保护口令（4~6 位，留空则不加密）</label>
      <input class="input" id="inp-export-pin" value="${randomPin}" />
    </div>
    <button class="btn btn-primary btn-sm" id="btn-gen-pair">生成配对串</button>
    <div id="pair-output-wrap" style="display:none; flex-direction:column; gap:8px;">
      <div class="code-block" id="pair-output-code"></div>
      <button class="btn btn-secondary btn-sm" id="btn-copy-pair">复制配对串</button>
    </div>
    <div class="modal-actions">
      <button class="btn btn-ghost" id="btn-close-pair">关闭</button>
    </div>
  `, () => {
    document.getElementById('btn-close-pair').onclick = closeModal;
    document.getElementById('btn-gen-pair').onclick = async () => {
      try {
        const pin = document.getElementById('inp-export-pin').value;
        const { pairingString } = await onboarding.exportPairingString(pin);
        const wrap = document.getElementById('pair-output-wrap');
        const codeEl = document.getElementById('pair-output-code');
        codeEl.textContent = pairingString;
        wrap.style.display = 'flex';
        document.getElementById('btn-copy-pair').onclick = async () => {
          await navigator.clipboard.writeText(pairingString);
          showToast('加密配对串已复制', 'ok');
        };
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  });
}

function openTelemetryModal() {
  const reportText = JSON.stringify(telemetry.exportReport(), null, 2);
  openModal(`
    <h3 class="modal-title">RoD 黑匣子遥测诊断（已脱敏）</h3>
    <p class="muted" style="margin:0;">仅记录网络耗时、慢查询（>=2500ms）与脱敏异常面包屑，严禁包含任何明文与 Token。</p>
    <pre class="code-block" id="telemetry-json">${escapeHtml(reportText)}</pre>
    <div class="modal-actions">
      <button class="btn btn-secondary btn-sm" id="btn-clear-telemetry">清空日志</button>
      <button class="btn btn-primary btn-sm" id="btn-copy-telemetry">复制诊断 JSON</button>
      <button class="btn btn-ghost btn-sm" id="btn-close-telemetry">关闭</button>
    </div>
  `, () => {
    document.getElementById('btn-close-telemetry').onclick = closeModal;
    document.getElementById('btn-copy-telemetry').onclick = async () => {
      await navigator.clipboard.writeText(reportText);
      showToast('诊断报告已复制', 'ok');
    };
    document.getElementById('btn-clear-telemetry').onclick = () => {
      telemetry.clear();
      document.getElementById('telemetry-json').textContent = JSON.stringify(telemetry.exportReport(), null, 2);
      showToast('已清空本地遥测记录', 'info');
    };
  });
}

function openQrScannerModal(onDecoded) {
  let stream = null;
  let rafId = null;

  const stopCamera = () => {
    if (rafId) cancelAnimationFrame(rafId);
    if (stream) stream.getTracks().forEach((t) => t.stop());
  };

  openModal(`
    <h3 class="modal-title">原生扫码导入配对串</h3>
    <video id="qr-video" playsinline autoplay muted style="width:100%; border-radius:10px; background:#000;"></video>
    <div class="modal-actions">
      <button class="btn btn-secondary" id="btn-stop-qr">取消</button>
    </div>
  `, async () => {
    document.getElementById('btn-stop-qr').onclick = () => { stopCamera(); closeModal(); };
    try {
      const video = document.getElementById('qr-video');
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      video.srcObject = stream;
      const tick = async () => {
        if (!document.getElementById('qr-video')) { stopCamera(); return; }
        if (video.readyState === video.HAVE_ENOUGH_DATA) {
          const code = await OnboardingPairingManager.detectQrInSource(video);
          if (code) {
            stopCamera();
            closeModal();
            onDecoded(code);
            return;
          }
        }
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    } catch (_) {
      stopCamera();
      closeModal();
      showToast('无法打开摄像头，请直接粘贴配对串。', 'warn');
    }
  });
}

// Re-check pending uploads when returning to foreground on mobile
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.spaceManager) {
    state.spaceManager.getPendingUploads().then((list) => {
      state.pendingUploads = list;
      render();
    }).catch(() => {});
  }
});

bootstrap();