// ============================================================================
// KennyDatabase - 跨裝置自動雲端同步與多引擎資料管理中心 (v3.0 Render + Supabase Private Storage)
// 支援：
// 1. Render 後端 API + Supabase Private Storage（私有 Bucket 持久化儲存原檔、RBAC 權限代取、SSE 即時同步）
// 2. 靜態網頁離線/跨機備援（IndexedDB + ntfy 分片雲端頻道 + GitHub cloud_db.json）
// 3. 跨裝置單頁分享（後端 /api/share/:slug 權限驗證 + 攜帶式封包雙重保障）
// ============================================================================

class KennyDataStore {
  constructor() {
    this.STORAGE_KEYS = {
      DOMAINS: 'kenny_db_domains_v1',
      VAULT: 'kenny_db_vault_v1',
      STRATEGIES: 'kenny_db_strategies_v1',
      CONFIG: 'kenny_db_config_v1',
      AUTH_UNLOCKED: 'kenny_db_principal_unlocked_v1',
      AUTH_TOKEN: 'kenny_db_principal_token_v1',
      LAST_UPDATED_AT: 'kenny_db_last_updated_at_v1',
      DELETED_IDS: 'kenny_db_deleted_ids_v1'
    };

    // 備援跨裝置雲端同步頻道（當處於純靜態 GitHub Pages 環境時自動啟用）
    this.AUTO_CLOUD_TOPIC = 'kenny_principal_db_v3_sync_cany1234';
    this.AUTO_CLOUD_ENDPOINT = `https://ntfy.sh/${this.AUTO_CLOUD_TOPIC}`;
    this.clientInstanceId = 'client_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);

    this.config = this.loadConfig();
    this.supabase = null;
    this.backendAvailable = false;
    this.backendStorageType = 'local'; // 'supabase' | 'local'
    this.isCloudConnected = true;
    this.cloudMode = 'auto_cloud'; // 'render_backend' | 'auto_cloud' | 'supabase'
    this.syncTimer = null;
    this.sseConnection = null;
    this.backendSseConnection = null;
    this.activeShareContext = null; // { slug, passcode }
    this.initSupabaseClient();
  }

  loadConfig() {
    const defaultCfg = {
      principalName: 'Kenny 校長',
      schoolName: '國民小學治校知識庫與策略中心',
      principalPin: 'cany1234',
      supabaseUrl: '',
      supabaseAnonKey: '',
      githubRepoUrl: 'https://github.com/kennyCJH/KennyDatabase'
    };
    try {
      const raw = localStorage.getItem(this.STORAGE_KEYS.CONFIG);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (!parsed.principalPin) {
          parsed.principalPin = 'cany1234';
        }
        return { ...defaultCfg, ...parsed };
      }
    } catch (e) {
      console.warn('讀取設定失敗，使用預設設定', e);
    }
    return defaultCfg;
  }

  saveConfig(newConfig) {
    this.config = { ...this.config, ...newConfig };
    localStorage.setItem(this.STORAGE_KEYS.CONFIG, JSON.stringify(this.config));
    this.initSupabaseClient();
    this.touchUpdatedAt();
    this.scheduleAutoCloudPush();
    return this.config;
  }

  getLastUpdatedAt() {
    return localStorage.getItem(this.STORAGE_KEYS.LAST_UPDATED_AT) || '2026-11-01T00:00:00.000Z';
  }

  touchUpdatedAt(isoStr = null) {
    const val = isoStr || new Date().toISOString();
    localStorage.setItem(this.STORAGE_KEYS.LAST_UPDATED_AT, val);
    return val;
  }

  getDeletedIds() {
    try {
      const raw = localStorage.getItem(this.STORAGE_KEYS.DELETED_IDS);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return arr;
      }
    } catch (e) {}
    return [];
  }

  addDeletedId(id) {
    if (!id) return;
    const list = new Set(this.getDeletedIds());
    list.add(id);
    const arr = Array.from(list).slice(-500);
    try {
      localStorage.setItem(this.STORAGE_KEYS.DELETED_IDS, JSON.stringify(arr));
    } catch (e) {}
  }

  getAuthHeaders(extra = {}) {
    const token =
      sessionStorage.getItem(this.STORAGE_KEYS.AUTH_TOKEN) ||
      localStorage.getItem(this.STORAGE_KEYS.AUTH_TOKEN) ||
      '';
    const pin = this.config.principalPin || 'cany1234';
    const headers = {
      'X-Principal-Pin': pin,
      ...extra
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    return headers;
  }

  // 偵測是否運行於 Render / Node.js 後端伺服器環境
  async probeBackendHealth() {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data && data.ok) {
          this.backendAvailable = true;
          this.backendStorageType = data.storage || 'local';
          this.cloudMode = 'render_backend';
          this.isCloudConnected = true;
          return data;
        }
      }
    } catch (e) {
      // 非後端環境（例如純 GitHub Pages）
    }
    this.backendAvailable = false;
    return null;
  }

  // --------------------------------------------------------------------------
  // 校長工作台密碼驗證機制 (預設密碼：cany1234)
  // --------------------------------------------------------------------------
  isPrincipalUnlocked() {
    try {
      if (sessionStorage.getItem(this.STORAGE_KEYS.AUTH_UNLOCKED) === 'true') {
        return true;
      }
      const remembered = localStorage.getItem(this.STORAGE_KEYS.AUTH_UNLOCKED);
      if (remembered) {
        const data = JSON.parse(remembered);
        if (data.expiresAt && Date.now() < data.expiresAt) {
          return true;
        }
        localStorage.removeItem(this.STORAGE_KEYS.AUTH_UNLOCKED);
      }
    } catch (e) {
      console.warn(e);
    }
    return false;
  }

  verifyPrincipalPassword(inputPwd, rememberDays = 0) {
    const expected = this.config.principalPin || 'cany1234';
    if (String(inputPwd).trim() === String(expected).trim()) {
      sessionStorage.setItem(this.STORAGE_KEYS.AUTH_UNLOCKED, 'true');
      if (rememberDays > 0) {
        localStorage.setItem(
          this.STORAGE_KEYS.AUTH_UNLOCKED,
          JSON.stringify({
            unlocked: true,
            expiresAt: Date.now() + rememberDays * 24 * 60 * 60 * 1000
          })
        );
      }
      // 同步向後端伺服器取得 HttpOnly Session Cookie 與 Bearer Token
      this.loginBackendSession(inputPwd, rememberDays).catch(() => {});
      return true;
    }
    return false;
  }

  async loginBackendSession(password, rememberDays = 7) {
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ password, rememberDays })
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.token) {
          sessionStorage.setItem(this.STORAGE_KEYS.AUTH_TOKEN, data.token);
          if (rememberDays > 0) {
            localStorage.setItem(this.STORAGE_KEYS.AUTH_TOKEN, data.token);
          }
          this.backendAvailable = true;
          this.cloudMode = 'render_backend';
        }
      }
    } catch (e) {}
  }

  lockPrincipalSession() {
    sessionStorage.removeItem(this.STORAGE_KEYS.AUTH_UNLOCKED);
    localStorage.removeItem(this.STORAGE_KEYS.AUTH_UNLOCKED);
    sessionStorage.removeItem(this.STORAGE_KEYS.AUTH_TOKEN);
    localStorage.removeItem(this.STORAGE_KEYS.AUTH_TOKEN);
    fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
  }

  ensureAuthorized() {
    if (!this.isPrincipalUnlocked()) {
      throw new Error('未通過校長密碼驗證，無法執行新增、修改或刪除操作。');
    }
  }

  initSupabaseClient() {
    let cleanUrl = String(this.config.supabaseUrl || '').trim().replace(/\/+$/, '');
    cleanUrl = cleanUrl.replace(/\/+(?:rest|storage|auth)\/v1(?:\/s3)?$/i, '');
    cleanUrl = cleanUrl.replace(/^https:\/\/([a-z0-9-]+)\.storage\.supabase\.co$/i, 'https://$1.supabase.co');

    if (
      window.supabase &&
      cleanUrl &&
      this.config.supabaseAnonKey &&
      cleanUrl.startsWith('https://')
    ) {
      try {
        this.config.supabaseUrl = cleanUrl;
        this.supabase = window.supabase.createClient(
          cleanUrl,
          this.config.supabaseAnonKey.trim()
        );
        this.isCloudConnected = true;
        this.cloudMode = 'supabase';
        return;
      } catch (err) {
        console.error('Supabase 初始化失敗:', err);
      }
    }
    this.supabase = null;
    this.isCloudConnected = true;
    if (!this.backendAvailable) {
      this.cloudMode = 'auto_cloud';
    }
  }

  formatVaultItemForSupabaseRow(item) {
    return {
      id: item.id,
      type: item.type || 'snippet',
      title: item.title || '未命名',
      content: item.content || '',
      url: item.url || '',
      file_name: item.file_name || '',
      file_size: Number(item.file_size) || 0,
      file_type: item.file_type || '',
      file_data:
        item.file_data && item.file_data.length > 160000 && !item.file_data.startsWith('idb://')
          ? `idb://item_${item.id}`
          : item.file_data || '',
      files: Array.isArray(item.files) ? item.files : [],
      domain: item.domain || 'vision',
      tags: Array.isArray(item.tags) ? item.tags : [],
      is_starred: Boolean(item.is_starred),
      is_inbox: Boolean(item.is_inbox),
      created_at: item.created_at || new Date().toISOString(),
      updated_at: item.updated_at || new Date().toISOString()
    };
  }

  // --------------------------------------------------------------------------
  // 讀取與儲存：校務領域 (Domains)
  // --------------------------------------------------------------------------
  getDomains() {
    try {
      const raw = localStorage.getItem(this.STORAGE_KEYS.DOMAINS);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch (e) {
      console.warn(e);
    }
    const defaults = JSON.parse(JSON.stringify(window.KENNY_DEFAULT_DOMAINS));
    localStorage.setItem(this.STORAGE_KEYS.DOMAINS, JSON.stringify(defaults));
    return defaults;
  }

  async saveDomains(domains) {
    this.ensureAuthorized();
    localStorage.setItem(this.STORAGE_KEYS.DOMAINS, JSON.stringify(domains));
    this.touchUpdatedAt();
    this.scheduleAutoCloudPush();

    if (this.cloudMode === 'supabase' && this.supabase) {
      try {
        await this.supabase.from('app_settings').upsert({
          key: 'domains',
          value: domains,
          updated_at: new Date().toISOString()
        });
      } catch (err) {
        console.warn('Supabase 儲存領域設定失敗:', err);
      }
    }
  }

  // --------------------------------------------------------------------------
  // IndexedDB 大容量檔案儲存庫（本地快取加速）
  // --------------------------------------------------------------------------
  openFileIdb() {
    return new Promise((resolve) => {
      if (!window.indexedDB) {
        resolve(null);
        return;
      }
      const req = window.indexedDB.open('kenny_principal_files_db_v1', 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('files')) {
          db.createObjectStore('files');
        }
      };
      req.onsuccess = (e) => resolve(e.target.result);
      req.onerror = () => resolve(null);
    });
  }

  async saveFileBlobToIdb(key, dataUrl) {
    if (!key || !dataUrl || dataUrl.startsWith('idb://')) return;
    try {
      const db = await this.openFileIdb();
      if (!db) return;
      await new Promise((resolve) => {
        const tx = db.transaction('files', 'readwrite');
        tx.objectStore('files').put(dataUrl, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch (e) {
      console.warn('IndexedDB 寫入略過:', e);
    }
  }

  async getFileBlobFromIdb(key) {
    if (!key) return null;
    try {
      const db = await this.openFileIdb();
      if (!db) return null;
      return await new Promise((resolve) => {
        const tx = db.transaction('files', 'readonly');
        const req = tx.objectStore('files').get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (e) {
      return null;
    }
  }

  // --------------------------------------------------------------------------
  // 讀取與儲存：資料素材庫 (Vault Items)
  // --------------------------------------------------------------------------
  getVaultItems() {
    if (Array.isArray(this.memoryVaultItems)) {
      return this.memoryVaultItems;
    }
    try {
      const raw = localStorage.getItem(this.STORAGE_KEYS.VAULT);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.memoryVaultItems = parsed;
          return parsed;
        }
      }
    } catch (e) {
      console.warn(e);
    }
    const defaults = JSON.parse(JSON.stringify(window.KENNY_DEFAULT_VAULT_ITEMS));
    this.saveVaultItemsLocal(defaults);
    return defaults;
  }

  saveVaultItemsLocal(items) {
    const normalizedItems = (items || []).map((item) => {
      const copy = { ...item };
      if (copy.file_data && copy.file_data.length > 150000 && !copy.file_data.startsWith('idb://')) {
        const idbKey = `item_${copy.id}`;
        this.saveFileBlobToIdb(idbKey, copy.file_data);
        copy.file_data = `idb://${idbKey}`;
      }
      if (Array.isArray(copy.files)) {
        copy.files = copy.files.map((f) => {
          const fCopy = { ...f };
          if (fCopy.data && fCopy.data.length > 150000 && !fCopy.data.startsWith('idb://')) {
            const fKey = fCopy.id
              ? fCopy.id.startsWith('file_')
                ? fCopy.id
                : `file_${fCopy.id}`
              : `file_${Date.now()}`;
            this.saveFileBlobToIdb(fKey, fCopy.data);
            fCopy.data = `idb://${fKey}`;
          }
          return fCopy;
        });
      }
      return copy;
    });

    this.memoryVaultItems = normalizedItems;

    try {
      localStorage.setItem(this.STORAGE_KEYS.VAULT, JSON.stringify(normalizedItems));
    } catch (quotaErr) {
      try {
        const slimItems = normalizedItems.map((item) => ({
          ...item,
          file_data:
            item.file_data && item.file_data.length > 50000 && !item.file_data.startsWith('idb://')
              ? `idb://item_${item.id}`
              : item.file_data || '',
          files: Array.isArray(item.files)
            ? item.files.map((f) => ({
                ...f,
                data:
                  f.data && f.data.length > 50000 && !f.data.startsWith('idb://')
                    ? `idb://${f.id && f.id.startsWith('file_') ? f.id : 'file_' + f.id}`
                    : f.data || ''
              }))
            : []
        }));
        localStorage.setItem(this.STORAGE_KEYS.VAULT, JSON.stringify(slimItems));
      } catch (e2) {
        console.warn('localStorage 容量已滿，已由記憶體與 IndexedDB 儲存:', e2);
      }
    }
  }

  async upsertVaultItem(item) {
    this.ensureAuthorized();
    const items = this.getVaultItems();
    const now = new Date().toISOString();
    const updatedItem = {
      ...item,
      updated_at: now,
      created_at: item.created_at || now
    };

    const idx = items.findIndex((i) => i.id === updatedItem.id);
    if (idx >= 0) {
      items[idx] = updatedItem;
    } else {
      items.unshift(updatedItem);
    }
    this.saveVaultItemsLocal(items);
    this.touchUpdatedAt(now);
    this.scheduleAutoCloudPush();

    if (this.cloudMode === 'supabase' && this.supabase) {
      try {
        await this.supabase
          .from('vault_items')
          .upsert(this.formatVaultItemForSupabaseRow(updatedItem));
      } catch (err) {
        console.warn('Supabase 同步資料素材失敗:', err);
      }
    }
    return updatedItem;
  }

  async deleteFileFromServer(fileId) {
    if (!fileId) return;
    try {
      await fetch(`/api/files/${encodeURIComponent(fileId)}`, {
        method: 'DELETE',
        headers: this.getAuthHeaders()
      });
    } catch (e) {}
  }

  async deleteVaultItem(id) {
    this.ensureAuthorized();
    this.addDeletedId(id);

    const target = this.getVaultItems().find((i) => i.id === id);
    if (target && Array.isArray(target.files)) {
      for (const f of target.files) {
        if (f && f.id) {
          this.deleteFileFromServer(f.id);
        }
      }
    }

    const items = this.getVaultItems().filter((i) => i.id !== id);
    this.saveVaultItemsLocal(items);

    const strategies = this.getStrategies();
    let strategyChanged = false;
    strategies.forEach((s) => {
      if (Array.isArray(s.linked_items) && s.linked_items.includes(id)) {
        s.linked_items = s.linked_items.filter((itemId) => itemId !== id);
        strategyChanged = true;
      }
    });
    if (strategyChanged) {
      this.saveStrategiesLocal(strategies);
    }

    this.touchUpdatedAt();
    this.scheduleAutoCloudPush();

    if (this.cloudMode === 'supabase' && this.supabase) {
      try {
        await this.supabase.from('vault_items').delete().eq('id', id);
      } catch (err) {
        console.warn('Supabase 刪除素材失敗:', err);
      }
    }
  }

  // --------------------------------------------------------------------------
  // 檔案上傳與下載（優先透過 Render 後端寫入 Supabase Private Storage）
  // --------------------------------------------------------------------------
  async uploadLargeFileToCloudChunks(fileId, dataUrl, onProgress = null) {
    const cleanId = fileId.replace(/[^a-zA-Z0-9_]/g, '');
    const cloudFileTopic = `kenny_f_${cleanId}`;
    const endpoint = `https://ntfy.sh/${cloudFileTopic}`;

    const CHUNK_SIZE = 400000;
    const totalChunks = Math.ceil(dataUrl.length / CHUNK_SIZE);
    const chunkUrls = new Array(totalChunks).fill('');
    let completed = 0;

    const BATCH_SIZE = 3;
    for (let start = 0; start < totalChunks; start += BATCH_SIZE) {
      const batchIndices = [];
      for (let j = start; j < Math.min(start + BATCH_SIZE, totalChunks); j++) {
        batchIndices.push(j);
      }

      await Promise.all(
        batchIndices.map(async (idx) => {
          const slice = dataUrl.slice(idx * CHUNK_SIZE, (idx + 1) * CHUNK_SIZE);
          const payload = JSON.stringify({
            idx,
            total: totalChunks,
            chunk: slice
          });

          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const res = await fetch(endpoint, {
                method: 'POST',
                headers: {
                  'Content-Type': 'text/plain; charset=utf-8'
                },
                body: payload
              });
              if (res.ok) {
                const info = await res.json();
                if (info && info.attachment && info.attachment.url) {
                  chunkUrls[idx] = info.attachment.url;
                }
                break;
              }
            } catch (err) {
              if (attempt === 1) {
                console.warn(`分片 ${idx + 1}/${totalChunks} 雲端備份略過:`, err);
              }
            }
          }

          completed++;
          if (typeof onProgress === 'function') {
            onProgress(Math.round((completed / totalChunks) * 100), completed, totalChunks);
          }
        })
      );
    }

    return {
      cloudFileTopic,
      chunkUrls: chunkUrls.filter(Boolean),
      totalChunks
    };
  }

  async downloadLargeFileFromCloudChunks(fileObj) {
    if (!fileObj) return '';
    try {
      if (
        Array.isArray(fileObj.chunkUrls) &&
        fileObj.chunkUrls.length > 0 &&
        (!fileObj.totalChunks || fileObj.chunkUrls.length === fileObj.totalChunks)
      ) {
        const parts = new Array(fileObj.chunkUrls.length).fill('');
        await Promise.all(
          fileObj.chunkUrls.map(async (u, i) => {
            const res = await fetch(u, { cache: 'force-cache' });
            if (res.ok) {
              const obj = await res.json();
              parts[obj.idx !== undefined ? obj.idx : i] = obj.chunk || '';
            }
          })
        );
        const joined = parts.join('');
        if (joined.startsWith('data:')) return joined;
      }

      if (fileObj.cloudFileTopic) {
        const pollUrl = `https://ntfy.sh/${fileObj.cloudFileTopic}/json?poll=1&since=all&t=${Date.now()}`;
        const res = await fetch(pollUrl, { cache: 'no-store' });
        if (res.ok) {
          const text = await res.text();
          const lines = text
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean);
          const chunkMap = new Map();

          for (const line of lines) {
            try {
              const msg = JSON.parse(line);
              if (msg.event !== 'message') continue;
              let data = null;
              if (msg.attachment && msg.attachment.url) {
                const attRes = await fetch(msg.attachment.url);
                if (attRes.ok) data = await attRes.json();
              } else if (msg.message && msg.message.startsWith('{')) {
                data = JSON.parse(msg.message);
              }
              if (data && typeof data.idx === 'number' && data.chunk) {
                chunkMap.set(data.idx, data.chunk);
              }
            } catch (e) {}
          }

          if (chunkMap.size > 0) {
            const sortedIndices = Array.from(chunkMap.keys()).sort((a, b) => a - b);
            const joined = sortedIndices.map((idx) => chunkMap.get(idx)).join('');
            if (joined.startsWith('data:')) return joined;
          }
        }
      }
    } catch (err) {
      console.warn('從雲端重組大檔案失敗:', err);
    }
    return '';
  }

  async uploadFile(file, onProgress = null, unit = 'vault') {
    // 1. 優先透過 Render 後端 API 上傳至 Supabase Private Storage (私有 Bucket 持久化儲存)
    try {
      if (typeof onProgress === 'function') onProgress(15, 1, 2);
      const res = await fetch('/api/files/upload', {
        method: 'POST',
        headers: this.getAuthHeaders({
          'Content-Type': file.type || 'application/octet-stream',
          'X-File-Name': encodeURIComponent(file.name),
          'X-Unit': unit
        }),
        body: file
      });

      if (res.ok) {
        const result = await res.json();
        if (result && result.ok && result.file) {
          this.backendAvailable = true;
          this.cloudMode = 'render_backend';
          if (typeof onProgress === 'function') onProgress(100, 2, 2);
          return {
            id: result.file.id,
            url: result.file.url,
            objectPath: result.file.objectPath,
            unit: result.file.unit,
            storedName: result.file.storedName,
            file_data: '',
            cloudFileTopic: '',
            chunkUrls: [],
            totalChunks: 1,
            storageMode: 'render_supabase_private'
          };
        }
      }
    } catch (e) {
      // 若不在 Render 後端環境，自動降級至靜態雲端分片引擎
    }

    const fileId = 'file_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);

    // 2. 若前端有設定 Supabase Storage（支援中文檔名自動轉安全儲存鍵值，100% 永久保存於 Supabase 1GB 雲端硬碟）
    if (this.cloudMode === 'supabase' && this.supabase) {
      try {
        if (typeof onProgress === 'function') onProgress(25, 1, 2);
        const dotIdx = file.name.lastIndexOf('.');
        const ext =
          dotIdx > 0
            ? file.name
                .slice(dotIdx + 1)
                .replace(/[^a-zA-Z0-9]/g, '')
                .toLowerCase() || 'bin'
            : 'bin';
        const safeStorageKey = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
        const { data, error } = await this.supabase.storage
          .from('kenny-vault-files')
          .upload(safeStorageKey, file, {
            upsert: true,
            contentType: file.type || 'application/octet-stream'
          });

        if (!error && data) {
          const { data: urlData } = this.supabase.storage
            .from('kenny-vault-files')
            .getPublicUrl(safeStorageKey);

          if (typeof onProgress === 'function') onProgress(100, 2, 2);
          return {
            id: fileId,
            url: urlData.publicUrl,
            file_data: '',
            storageMode: 'supabase'
          };
        } else if (error) {
          console.warn('Supabase Storage 回應錯誤，自動啟用分片雲端備援:', error);
        }
      } catch (err) {
        console.warn('Supabase Storage 上傳失敗，自動轉為內建儲存:', err);
      }
    }

    // 3. 本地轉為 DataURL 寫入 IndexedDB + 分片雲端備援
    const dataUrl = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = (e) => resolve(e.target.result || '');
      reader.onerror = () => resolve('');
      reader.readAsDataURL(file);
    });

    if (!dataUrl) {
      throw new Error('讀取檔案失敗，請確認檔案是否有效');
    }

    await this.saveFileBlobToIdb(fileId, dataUrl);

    if (dataUrl.length > 160000) {
      const chunkMeta = await this.uploadLargeFileToCloudChunks(fileId, dataUrl, onProgress);
      return {
        id: fileId,
        url: '',
        file_data: `idb://${fileId}`,
        cloudFileTopic: chunkMeta.cloudFileTopic,
        chunkUrls: chunkMeta.chunkUrls,
        totalChunks: chunkMeta.totalChunks,
        storageMode: 'chunked_cloud_idb'
      };
    }

    if (typeof onProgress === 'function') {
      onProgress(100, 1, 1);
    }

    return {
      id: fileId,
      url: '',
      file_data: dataUrl,
      cloudFileTopic: '',
      chunkUrls: [],
      totalChunks: 1,
      storageMode: 'embedded_idb'
    };
  }

  dataUrlToBlobUrl(dataUrl) {
    try {
      if (!dataUrl || !dataUrl.startsWith('data:')) return dataUrl;
      const commaIdx = dataUrl.indexOf(',');
      if (commaIdx < 0) return dataUrl;
      const meta = dataUrl.slice(0, commaIdx);
      const base64 = dataUrl.slice(commaIdx + 1);
      const mimeMatch = meta.match(/data:([^;]+)/);
      const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';

      if (meta.includes(';base64')) {
        const binary = atob(base64);
        const len = binary.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        const blob = new Blob([bytes], { type: mime });
        return URL.createObjectURL(blob);
      } else {
        const blob = new Blob([decodeURIComponent(base64)], { type: mime });
        return URL.createObjectURL(blob);
      }
    } catch (e) {
      console.warn('轉換 Blob URL 備援:', e);
      return dataUrl;
    }
  }

  dataUrlToUint8Array(dataUrl) {
    if (!dataUrl || !dataUrl.startsWith('data:')) return null;
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx < 0) return null;
    const meta = dataUrl.slice(0, commaIdx);
    const payload = dataUrl.slice(commaIdx + 1);
    if (meta.includes(';base64')) {
      const binary = atob(payload);
      const len = binary.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    } else {
      const text = decodeURIComponent(payload);
      return new TextEncoder().encode(text);
    }
  }

  async resolveFileArrayBuffer(fileObjOrItem) {
    if (!fileObjOrItem) return null;
    const rawUrl = fileObjOrItem.url || '';
    const rawData = fileObjOrItem.data || fileObjOrItem.file_data || '';

    // 1. 直接內嵌的 DataURL
    if (rawData && rawData.startsWith('data:')) {
      const bytes = this.dataUrlToUint8Array(rawData);
      if (bytes) return bytes.buffer;
    }

    // 2. 從本機 IndexedDB 高速讀取（優先於網路請求）
    const candidateKeys = [];
    if (rawData && rawData.startsWith('idb://')) {
      candidateKeys.push(rawData.replace('idb://', ''));
    }
    if (fileObjOrItem.id) {
      candidateKeys.push(fileObjOrItem.id);
      if (!fileObjOrItem.id.startsWith('file_')) {
        candidateKeys.push(`file_${fileObjOrItem.id}`);
        candidateKeys.push(`item_${fileObjOrItem.id}`);
      }
    }

    for (const key of candidateKeys) {
      const fromIdb = await this.getFileBlobFromIdb(key);
      if (fromIdb && fromIdb.startsWith('data:')) {
        const bytes = this.dataUrlToUint8Array(fromIdb);
        if (bytes) return bytes.buffer;
      }
    }

    // 3. 若為後端私有儲存路由 (/api/files/:fileId)
    const apiFileUrl =
      rawUrl && rawUrl.startsWith('/api/files/')
        ? rawUrl
        : fileObjOrItem.objectPath && fileObjOrItem.id
        ? `/api/files/${fileObjOrItem.id}`
        : '';

    if (apiFileUrl) {
      try {
        const params = new URLSearchParams();
        if (this.activeShareContext && this.activeShareContext.slug) {
          params.set('share', this.activeShareContext.slug);
          if (this.activeShareContext.passcode) {
            params.set('passcode', this.activeShareContext.passcode);
          }
        }
        const queryStr = params.toString() ? `?${params.toString()}` : '';
        const res = await fetch(`${apiFileUrl}${queryStr}`, {
          method: 'GET',
          headers: this.getAuthHeaders()
        });
        if (res.ok) {
          return await res.arrayBuffer();
        }
      } catch (e) {
        console.warn('後端私有檔案讀取備援:', e);
      }
    }

    // 4. 外部直連網址（如 Supabase Storage https://...，忽略已失效的舊版 blob: 網址）
    if (
      rawUrl &&
      !rawUrl.startsWith('idb://') &&
      !rawUrl.startsWith('data:') &&
      !rawUrl.startsWith('/api/') &&
      !rawUrl.startsWith('blob:')
    ) {
      try {
        const res = await fetch(rawUrl);
        if (res.ok) {
          return await res.arrayBuffer();
        }
      } catch (e) {
        console.warn('讀取外部雲端檔案網址失敗:', e);
      }
    }

    // 5. 從分片雲端頻道重組下載
    if (
      (Array.isArray(fileObjOrItem.chunkUrls) && fileObjOrItem.chunkUrls.length > 0) ||
      fileObjOrItem.cloudFileTopic
    ) {
      const downloadedDataUrl = await this.downloadLargeFileFromCloudChunks(fileObjOrItem);
      if (downloadedDataUrl && downloadedDataUrl.startsWith('data:')) {
        const cacheKey = candidateKeys[0] || fileObjOrItem.id || `file_${Date.now()}`;
        await this.saveFileBlobToIdb(cacheKey, downloadedDataUrl);
        const bytes = this.dataUrlToUint8Array(downloadedDataUrl);
        if (bytes) return bytes.buffer;
      }
    }

    return null;
  }

  async resolveFileDownloadHref(fileObjOrItem) {
    if (!fileObjOrItem) return '';
    const rawUrl = fileObjOrItem.url || '';
    const rawData = fileObjOrItem.data || fileObjOrItem.file_data || '';

    // 1. 若為後端私有儲存路由 (/api/files/:fileId)，攜帶 RBAC 權限憑證或單頁分享通行碼由後端代取
    const apiFileUrl =
      rawUrl && rawUrl.startsWith('/api/files/')
        ? rawUrl
        : fileObjOrItem.objectPath && fileObjOrItem.id
        ? `/api/files/${fileObjOrItem.id}`
        : '';

    if (apiFileUrl) {
      try {
        const params = new URLSearchParams();
        if (this.activeShareContext && this.activeShareContext.slug) {
          params.set('share', this.activeShareContext.slug);
          if (this.activeShareContext.passcode) {
            params.set('passcode', this.activeShareContext.passcode);
          }
        }
        const queryStr = params.toString() ? `?${params.toString()}` : '';
        const res = await fetch(`${apiFileUrl}${queryStr}`, {
          method: 'GET',
          headers: this.getAuthHeaders()
        });
        if (res.ok) {
          const blob = await res.blob();
          return URL.createObjectURL(blob);
        }
      } catch (e) {
        console.warn('後端私有檔案下載備援:', e);
      }
    }

    // 2. 外部直連網址（排除舊版失效的 blob: 暫存網址）
    if (
      rawUrl &&
      !rawUrl.startsWith('idb://') &&
      !rawUrl.startsWith('data:') &&
      !rawUrl.startsWith('/api/') &&
      !rawUrl.startsWith('blob:')
    ) {
      return rawUrl;
    }

    // 3. 直接內嵌的 DataURL
    if (rawData && rawData.startsWith('data:')) {
      return this.dataUrlToBlobUrl(rawData);
    }

    // 4. 從本機 IndexedDB 讀取
    const candidateKeys = [];
    if (rawData && rawData.startsWith('idb://')) {
      candidateKeys.push(rawData.replace('idb://', ''));
    }
    if (fileObjOrItem.id) {
      candidateKeys.push(fileObjOrItem.id);
      if (!fileObjOrItem.id.startsWith('file_')) {
        candidateKeys.push(`file_${fileObjOrItem.id}`);
        candidateKeys.push(`item_${fileObjOrItem.id}`);
      }
    }

    for (const key of candidateKeys) {
      const fromIdb = await this.getFileBlobFromIdb(key);
      if (fromIdb && fromIdb.startsWith('data:')) {
        return this.dataUrlToBlobUrl(fromIdb);
      }
    }

    // 5. 從分片雲端頻道重組下載
    if (
      (Array.isArray(fileObjOrItem.chunkUrls) && fileObjOrItem.chunkUrls.length > 0) ||
      fileObjOrItem.cloudFileTopic
    ) {
      const downloadedDataUrl = await this.downloadLargeFileFromCloudChunks(fileObjOrItem);
      if (downloadedDataUrl && downloadedDataUrl.startsWith('data:')) {
        const cacheKey = candidateKeys[0] || fileObjOrItem.id || `file_${Date.now()}`;
        await this.saveFileBlobToIdb(cacheKey, downloadedDataUrl);
        return this.dataUrlToBlobUrl(downloadedDataUrl);
      }
    }

    return '';
  }

  // --------------------------------------------------------------------------
  // 讀取與儲存：治校政策與策略分頁 (Strategy Pages)
  // --------------------------------------------------------------------------
  getStrategies() {
    try {
      const raw = localStorage.getItem(this.STORAGE_KEYS.STRATEGIES);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (e) {
      console.warn(e);
    }
    const defaults = JSON.parse(JSON.stringify(window.KENNY_DEFAULT_STRATEGIES));
    localStorage.setItem(this.STORAGE_KEYS.STRATEGIES, JSON.stringify(defaults));
    return defaults;
  }

  saveStrategiesLocal(strategies) {
    localStorage.setItem(this.STORAGE_KEYS.STRATEGIES, JSON.stringify(strategies));
  }

  async upsertStrategy(strategy) {
    this.ensureAuthorized();
    const strategies = this.getStrategies();
    const now = new Date().toISOString();
    const updated = {
      ...strategy,
      updated_at: now,
      created_at: strategy.created_at || now
    };

    const idx = strategies.findIndex((s) => s.id === updated.id);
    if (idx >= 0) {
      strategies[idx] = updated;
    } else {
      strategies.unshift(updated);
    }
    this.saveStrategiesLocal(strategies);
    this.touchUpdatedAt(now);
    this.scheduleAutoCloudPush();

    if (this.cloudMode === 'supabase' && this.supabase) {
      try {
        await this.supabase.from('strategy_pages').upsert(updated);
      } catch (err) {
        console.warn('Supabase 同步策略分頁失敗:', err);
      }
    }
    return updated;
  }

  async deleteStrategy(id) {
    this.ensureAuthorized();
    this.addDeletedId(id);
    const strategies = this.getStrategies().filter((s) => s.id !== id);
    this.saveStrategiesLocal(strategies);
    this.touchUpdatedAt();
    this.scheduleAutoCloudPush();

    if (this.cloudMode === 'supabase' && this.supabase) {
      try {
        await this.supabase.from('strategy_pages').delete().eq('id', id);
      } catch (err) {
        console.warn('Supabase 刪除策略分頁失敗:', err);
      }
    }
  }

  // --------------------------------------------------------------------------
  // 跨電腦自動雲端同步引擎（優先同步至 Render + Supabase Private Storage 後端）
  // --------------------------------------------------------------------------
  scheduleAutoCloudPush() {
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.pushAllLocalToCloud().catch((err) => {
        console.warn('背景自動雲端同步略過:', err);
      });
    }, 300);
  }

  async pushAllLocalToCloud() {
    const now = this.touchUpdatedAt();

    const slimVaultItems = this.getVaultItems().map((item) => {
      const copy = { ...item };
      if (copy.file_data && copy.file_data.length > 160000 && !copy.file_data.startsWith('idb://')) {
        const key = `item_${copy.id}`;
        this.saveFileBlobToIdb(key, copy.file_data);
        copy.file_data = `idb://${key}`;
      }
      if (Array.isArray(copy.files)) {
        copy.files = copy.files.map((f) => {
          const fCopy = { ...f };
          if (fCopy.data && fCopy.data.length > 160000 && !fCopy.data.startsWith('idb://')) {
            const fKey = fCopy.id && fCopy.id.startsWith('file_') ? fCopy.id : `file_${fCopy.id || Date.now()}`;
            this.saveFileBlobToIdb(fKey, fCopy.data);
            fCopy.data = `idb://${fKey}`;
          }
          return fCopy;
        });
      }
      return copy;
    });

    const snapshot = {
      version: '3.0.0',
      updatedAt: now,
      clientId: this.clientInstanceId,
      deleted_ids: this.getDeletedIds(),
      config: {
        principalName: this.config.principalName,
        schoolName: this.config.schoolName,
        principalPin: this.config.principalPin,
        supabaseUrl: this.config.supabaseUrl || '',
        supabaseAnonKey: this.config.supabaseAnonKey || ''
      },
      domains: this.getDomains(),
      vault_items: slimVaultItems,
      strategy_pages: this.getStrategies()
    };

    const jsonStr = JSON.stringify(snapshot);
    let backendSynced = false;

    // 0. 若已綁定 Supabase 雲端資料庫，直接寫入 Supabase PostgreSQL
    if (this.cloudMode === 'supabase' && this.supabase) {
      const cleanRows = snapshot.vault_items.map((item) =>
        this.formatVaultItemForSupabaseRow(item)
      );
      const [vRes, sRes, dRes] = await Promise.all([
        cleanRows.length > 0
          ? this.supabase.from('vault_items').upsert(cleanRows)
          : Promise.resolve({ error: null }),
        snapshot.strategy_pages.length > 0
          ? this.supabase.from('strategy_pages').upsert(snapshot.strategy_pages)
          : Promise.resolve({ error: null }),
        this.supabase.from('app_settings').upsert({
          key: 'domains',
          value: snapshot.domains,
          updated_at: now
        })
      ]);
      if (vRes.error) throw new Error(vRes.error.message || 'vault_items 同步失敗');
      if (sRes.error) throw new Error(sRes.error.message || 'strategy_pages 同步失敗');
      if (dRes.error) throw new Error(dRes.error.message || 'app_settings 同步失敗');
      backendSynced = true;
    }

    // 1. 優先推送至 Render + Supabase Private Storage 後端 API (/api/state/sync)
    try {
      const backendRes = await fetch('/api/state/sync', {
        method: 'POST',
        headers: this.getAuthHeaders({ 'Content-Type': 'application/json; charset=utf-8' }),
        body: jsonStr
      });
      if (backendRes.ok) {
        const merged = await backendRes.json();
        this.backendAvailable = true;
        this.backendStorageType = merged.storage || this.backendStorageType;
        this.cloudMode = 'render_backend';
        backendSynced = true;
      }
    } catch (e) {
      // 非後端環境時繼續使用跨機雲端頻道
    }

    // 2. 同步備份至跨裝置雲端頻道 (供 GitHub Pages 與跨網段備援)
    try {
      const res = await fetch(this.AUTO_CLOUD_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: jsonStr
      });
      if (!res.ok && !backendSynced) {
        throw new Error(`雲端同步回應狀態碼: ${res.status}`);
      }
    } catch (err) {
      if (!backendSynced) throw err;
    }

    return {
      vaultCount: snapshot.vault_items.length,
      strategyCount: snapshot.strategy_pages.length,
      updatedAt: now
    };
  }

  async fetchLatestAutoCloudSnapshot() {
    let bestSnapshot = null;

    // 來源 0：優先向 Render + Supabase Private Storage 後端伺服器讀取最新狀態 (/api/state)
    try {
      const apiRes = await fetch(`/api/state?t=${Date.now()}`, {
        method: 'GET',
        headers: this.getAuthHeaders(),
        cache: 'no-store'
      });
      if (apiRes.ok) {
        const apiData = await apiRes.json();
        if (apiData && apiData.ok && Array.isArray(apiData.vault_items)) {
          this.backendAvailable = true;
          this.backendStorageType = apiData.storage || 'local';
          this.cloudMode = 'render_backend';
          bestSnapshot = apiData;
        }
      }
    } catch (e) {
      // 非後端環境
    }

    // 來源 A：讀取 GitHub 儲存庫內的 cloud_db.json 基準檔
    if (!bestSnapshot) {
      try {
        const ghRes = await fetch(`./cloud_db.json?t=${Date.now()}`, { cache: 'no-store' });
        if (ghRes.ok) {
          const ghData = await ghRes.json();
          if (ghData && Array.isArray(ghData.vault_items) && Array.isArray(ghData.strategy_pages)) {
            bestSnapshot = ghData;
          }
        }
      } catch (e) {}
    }

    // 來源 B：讀取內建即時雲端同步頻道最新快照
    try {
      const pollRes = await fetch(`${this.AUTO_CLOUD_ENDPOINT}/json?poll=1&since=all&t=${Date.now()}`, {
        cache: 'no-store'
      });
      if (pollRes.ok) {
        const text = await pollRes.text();
        const lines = text
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);

        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const msg = JSON.parse(lines[i]);
            if (msg.event !== 'message') continue;

            let candidate = null;
            if (msg.attachment && msg.attachment.url) {
              const attRes = await fetch(msg.attachment.url, { cache: 'no-store' });
              if (attRes.ok) {
                candidate = await attRes.json();
              }
            } else if (msg.message && msg.message.startsWith('{')) {
              candidate = JSON.parse(msg.message);
            }

            if (
              candidate &&
              Array.isArray(candidate.vault_items) &&
              Array.isArray(candidate.strategy_pages)
            ) {
              if (
                !bestSnapshot ||
                !bestSnapshot.updatedAt ||
                new Date(candidate.updatedAt) > new Date(bestSnapshot.updatedAt)
              ) {
                bestSnapshot = candidate;
              }
              break;
            }
          } catch (innerErr) {
            continue;
          }
        }
      }
    } catch (e) {}

    return bestSnapshot;
  }

  applySnapshotToLocal(snapshot) {
    if (!snapshot) return false;

    const deletedSet = new Set([
      ...this.getDeletedIds(),
      ...(Array.isArray(snapshot.deleted_ids) ? snapshot.deleted_ids : [])
    ]);
    try {
      localStorage.setItem(
        this.STORAGE_KEYS.DELETED_IDS,
        JSON.stringify(Array.from(deletedSet).slice(-500))
      );
    } catch (e) {}

    let localHasUnsyncedChanges = false;

    if (Array.isArray(snapshot.vault_items)) {
      const localItems = this.getVaultItems();
      const mergedMap = new Map();

      snapshot.vault_items.forEach((remoteItem) => {
        if (remoteItem && remoteItem.id && !deletedSet.has(remoteItem.id)) {
          mergedMap.set(remoteItem.id, remoteItem);
        }
      });

      localItems.forEach((localItem) => {
        if (!localItem || !localItem.id || deletedSet.has(localItem.id)) return;
        const remoteItem = mergedMap.get(localItem.id);
        if (!remoteItem) {
          mergedMap.set(localItem.id, localItem);
          localHasUnsyncedChanges = true;
        } else {
          const localTime = new Date(localItem.updated_at || localItem.created_at || 0).getTime();
          const remoteTime = new Date(remoteItem.updated_at || remoteItem.created_at || 0).getTime();
          if (localTime > remoteTime) {
            mergedMap.set(localItem.id, localItem);
            localHasUnsyncedChanges = true;
          }
        }
      });

      const mergedList = Array.from(mergedMap.values()).sort((a, b) => {
        const tA = new Date(a.created_at || a.updated_at || 0).getTime();
        const tB = new Date(b.created_at || b.updated_at || 0).getTime();
        return tB - tA;
      });
      this.saveVaultItemsLocal(mergedList);
    }

    if (Array.isArray(snapshot.strategy_pages)) {
      const localStrats = this.getStrategies();
      const stratMap = new Map();

      snapshot.strategy_pages.forEach((remoteStrat) => {
        if (remoteStrat && remoteStrat.id && !deletedSet.has(remoteStrat.id)) {
          stratMap.set(remoteStrat.id, remoteStrat);
        }
      });

      localStrats.forEach((localStrat) => {
        if (!localStrat || !localStrat.id || deletedSet.has(localStrat.id)) return;
        const remoteStrat = stratMap.get(localStrat.id);
        if (!remoteStrat) {
          stratMap.set(localStrat.id, localStrat);
          localHasUnsyncedChanges = true;
        } else {
          const localTime = new Date(localStrat.updated_at || localStrat.created_at || 0).getTime();
          const remoteTime = new Date(remoteStrat.updated_at || remoteStrat.created_at || 0).getTime();
          if (localTime > remoteTime) {
            stratMap.set(localStrat.id, localStrat);
            localHasUnsyncedChanges = true;
          }
        }
      });

      this.saveStrategiesLocal(Array.from(stratMap.values()));
    }

    if (Array.isArray(snapshot.domains) && snapshot.domains.length > 0) {
      localStorage.setItem(this.STORAGE_KEYS.DOMAINS, JSON.stringify(snapshot.domains));
    }
    if (snapshot.config) {
      const prevUrl = this.config.supabaseUrl;
      const prevKey = this.config.supabaseAnonKey;
      this.config = {
        ...this.config,
        ...snapshot.config,
        supabaseUrl: snapshot.config.supabaseUrl || this.config.supabaseUrl || '',
        supabaseAnonKey: snapshot.config.supabaseAnonKey || this.config.supabaseAnonKey || ''
      };
      localStorage.setItem(this.STORAGE_KEYS.CONFIG, JSON.stringify(this.config));
      if (this.config.supabaseUrl !== prevUrl || this.config.supabaseAnonKey !== prevKey) {
        this.initSupabaseClient();
      }
    }
    if (snapshot.updatedAt && !localHasUnsyncedChanges) {
      this.touchUpdatedAt(snapshot.updatedAt);
    }

    if (localHasUnsyncedChanges) {
      this.scheduleAutoCloudPush();
    }

    return true;
  }

  async syncFromCloud(force = false) {
    await this.probeBackendHealth();

    const snapshot = await this.fetchLatestAutoCloudSnapshot();
    if (snapshot) {
      this.applySnapshotToLocal(snapshot, force);
    }

    // 若已連接 Supabase（或剛從跨機快照自動取得 Supabase 設定），再從 Supabase 拉取最新資料合併
    if (this.cloudMode === 'supabase' && this.supabase) {
      try {
        const [vaultRes, stratRes, domainRes] = await Promise.all([
          this.supabase.from('vault_items').select('*').order('created_at', { ascending: false }),
          this.supabase.from('strategy_pages').select('*').order('updated_at', { ascending: false }),
          this.supabase.from('app_settings').select('*').eq('key', 'domains').maybeSingle()
        ]);
        if (!vaultRes.error && !stratRes.error) {
          this.applySnapshotToLocal({
            vault_items: vaultRes.data || [],
            strategy_pages: stratRes.data || [],
            domains:
              domainRes.data && Array.isArray(domainRes.data.value)
                ? domainRes.data.value
                : undefined
          });
        }
      } catch (e) {
        console.warn('Supabase 讀取略過:', e);
      }
    }

    if (snapshot || (this.cloudMode === 'supabase' && this.supabase)) {
      return {
        vaultCount: this.getVaultItems().length,
        strategyCount: this.getStrategies().length,
        updatedAt: this.getLastUpdatedAt()
      };
    }

    return await this.pushAllLocalToCloud();
  }

  startRealtimeListener(onRemoteUpdateCallback) {
    // 1. 若處於 Render 後端環境，監聽後端原生 SSE (/api/events)
    if (this.backendSseConnection) {
      try {
        this.backendSseConnection.close();
      } catch (e) {}
    }
    try {
      this.backendSseConnection = new EventSource('/api/events');
      this.backendSseConnection.onmessage = async (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data && data.type === 'state_updated') {
            const apiRes = await fetch(`/api/state?t=${Date.now()}`, {
              headers: this.getAuthHeaders(),
              cache: 'no-store'
            });
            if (apiRes.ok) {
              const snapshot = await apiRes.json();
              if (snapshot && snapshot.ok) {
                this.applySnapshotToLocal(snapshot);
                if (typeof onRemoteUpdateCallback === 'function') {
                  onRemoteUpdateCallback(snapshot);
                }
              }
            }
          }
        } catch (e) {}
      };
    } catch (e) {}

    // 2. 同時維持跨網段雲端頻道 SSE 監聽
    if (this.sseConnection) {
      try {
        this.sseConnection.close();
      } catch (e) {}
    }
    try {
      this.sseConnection = new EventSource(`${this.AUTO_CLOUD_ENDPOINT}/sse`);
      this.sseConnection.onmessage = async (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.event !== 'message') return;
          let snapshot = null;
          if (msg.attachment && msg.attachment.url) {
            const res = await fetch(msg.attachment.url, { cache: 'no-store' });
            if (res.ok) snapshot = await res.json();
          } else if (msg.message && msg.message.startsWith('{')) {
            snapshot = JSON.parse(msg.message);
          }

          if (
            snapshot &&
            snapshot.clientId !== this.clientInstanceId &&
            Array.isArray(snapshot.vault_items)
          ) {
            const applied = this.applySnapshotToLocal(snapshot);
            if (applied && typeof onRemoteUpdateCallback === 'function') {
              onRemoteUpdateCallback(snapshot);
            }
          }
        } catch (e) {}
      };
    } catch (e) {}
  }

  // --------------------------------------------------------------------------
  // 產生與解析「單一策略分頁分享連結」
  // --------------------------------------------------------------------------
  buildShareUrl(strategy) {
    const baseUrl = window.location.origin + window.location.pathname;
    const params = new URLSearchParams();
    params.set('share', strategy.slug || strategy.id);

    const allVault = this.getVaultItems();
    const linkedVault = (strategy.linked_items || [])
      .map((id) => allVault.find((v) => v.id === id))
      .filter(Boolean)
      .map((v) => ({
        id: v.id,
        type: v.type,
        title: v.title,
        content: v.content,
        url: v.url,
        file_name: v.file_name,
        file_size: v.file_size,
        file_type: v.file_type,
        file_data: v.file_data && v.file_data.length < 3000 ? v.file_data : '',
        tags: v.tags
      }));

    const payload = {
      s: strategy,
      v: linkedVault,
      school: this.config.schoolName,
      principal: this.config.principalName
    };

    try {
      const encoded = btoa(encodeURIComponent(JSON.stringify(payload)));
      if (encoded.length < 6000) {
        params.set('pkg', encoded);
      }
    } catch (e) {}

    return `${baseUrl}?${params.toString()}`;
  }

  async fetchSharedStrategyFromUrl(visitorPasscode = '') {
    const params = new URLSearchParams(window.location.search);
    const shareSlug = params.get('share');
    if (!shareSlug) return null;

    this.activeShareContext = {
      slug: shareSlug,
      passcode: visitorPasscode || ''
    };

    // 1. 優先向 Render 後端查詢單頁分享 (/api/share/:slug)
    try {
      const q = visitorPasscode ? `?passcode=${encodeURIComponent(visitorPasscode)}` : '';
      const res = await fetch(`/api/share/${encodeURIComponent(shareSlug)}${q}`, {
        headers: this.getAuthHeaders(),
        cache: 'no-store'
      });
      if (res.status === 403) {
        const data = await res.json();
        return {
          strategy: {
            slug: shareSlug,
            title: data.title || '私人策略分頁',
            share_mode: 'private'
          },
          linkedVault: [],
          schoolName: data.schoolName || this.config.schoolName,
          principalName: data.principalName || this.config.principalName
        };
      }
      if (res.ok) {
        const data = await res.json();
        if (data && data.ok) {
          if (data.locked) {
            return {
              strategy: {
                id: shareSlug,
                slug: data.slug || shareSlug,
                title: data.title,
                share_mode: 'passcode',
                passcode: '__SERVER_PROTECTED__'
              },
              linkedVault: [],
              schoolName: data.schoolName || this.config.schoolName,
              principalName: data.principalName || this.config.principalName
            };
          }
          return {
            strategy: data.strategy,
            linkedVault: data.linkedVault || [],
            schoolName: data.schoolName || this.config.schoolName,
            principalName: data.principalName || this.config.principalName
          };
        }
      }
    } catch (e) {}

    // 2. 從跨裝置雲端同步最新狀態
    try {
      const latestSnapshot = await this.fetchLatestAutoCloudSnapshot();
      if (latestSnapshot && Array.isArray(latestSnapshot.strategy_pages)) {
        const cloudStrat = latestSnapshot.strategy_pages.find(
          (s) => s.slug === shareSlug || s.id === shareSlug
        );
        if (cloudStrat) {
          const allVault = latestSnapshot.vault_items || [];
          const linkedVault = (cloudStrat.linked_items || [])
            .map((id) => allVault.find((v) => v.id === id))
            .filter(Boolean);
          return {
            strategy: cloudStrat,
            linkedVault,
            schoolName:
              (latestSnapshot.config && latestSnapshot.config.schoolName) ||
              this.config.schoolName,
            principalName:
              (latestSnapshot.config && latestSnapshot.config.principalName) ||
              this.config.principalName
          };
        }
      }
    } catch (e) {}

    // 3. 檢查網址是否自帶攜帶式封包 (pkg)
    const pkg = params.get('pkg');
    if (pkg) {
      try {
        const decoded = JSON.parse(decodeURIComponent(atob(pkg)));
        if (decoded && decoded.s) {
          return {
            strategy: decoded.s,
            linkedVault: decoded.v || [],
            schoolName: decoded.school || this.config.schoolName,
            principalName: decoded.principal || this.config.principalName
          };
        }
      } catch (e) {}
    }

    // 4. 從目前瀏覽器資料庫尋找
    const strategies = this.getStrategies();
    const found = strategies.find((s) => s.slug === shareSlug || s.id === shareSlug);
    if (found) {
      const allVault = this.getVaultItems();
      const linkedVault = (found.linked_items || [])
        .map((id) => allVault.find((v) => v.id === id))
        .filter(Boolean);
      return {
        strategy: found,
        linkedVault,
        schoolName: this.config.schoolName,
        principalName: this.config.principalName
      };
    }

    return { notFound: true, slug: shareSlug };
  }

  // --------------------------------------------------------------------------
  // 完整資料庫 JSON 匯出與匯入備份
  // --------------------------------------------------------------------------
  exportFullBackupJson() {
    const backup = {
      version: '3.0.0',
      updatedAt: this.getLastUpdatedAt(),
      exportedAt: new Date().toISOString(),
      config: {
        principalName: this.config.principalName,
        schoolName: this.config.schoolName
      },
      domains: this.getDomains(),
      vault_items: this.getVaultItems(),
      strategy_pages: this.getStrategies()
    };
    return JSON.stringify(backup, null, 2);
  }

  importFullBackupJson(jsonString) {
    const parsed = JSON.parse(jsonString);
    if (Array.isArray(parsed.domains)) {
      localStorage.setItem(this.STORAGE_KEYS.DOMAINS, JSON.stringify(parsed.domains));
    }
    if (Array.isArray(parsed.vault_items)) {
      this.saveVaultItemsLocal(parsed.vault_items);
    }
    if (Array.isArray(parsed.strategy_pages)) {
      localStorage.setItem(this.STORAGE_KEYS.STRATEGIES, JSON.stringify(parsed.strategy_pages));
    }
    if (parsed.config) {
      this.saveConfig(parsed.config);
    }
    this.touchUpdatedAt();
    this.scheduleAutoCloudPush();
    return {
      vaultCount: (parsed.vault_items || []).length,
      strategyCount: (parsed.strategy_pages || []).length
    };
  }
}

window.kennyStore = new KennyDataStore();
