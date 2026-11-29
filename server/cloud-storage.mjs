/**
 * 零外部依賴 Supabase Private Storage 客戶端（Node.js 20+）
 * 支援：
 * 1. URL 自動正規化（防範誤貼 /rest/v1 或 /storage/v1/s3 導致 HTTP 404 PGRST125）
 * 2. 雲端物件路徑安全檢查（阻擋路徑穿越 .. 與不合法字元）
 * 3. HTTP 400 / 404 not_found 雙重容錯判斷
 * 4. Private Bucket (public: false) 自動建立與序列化佇列同步
 */

const DEFAULT_BUCKET = 'kenny-database-files';
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50MB

export function normalizeSupabaseBaseUrl(rawUrl) {
  let cleaned = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  // 防止使用者貼入 Data API (/rest/v1) 或 S3 端點 (/storage/v1/s3) 導致 PGRST125 404
  cleaned = cleaned.replace(/\/+(?:rest|storage|auth)\/v1(?:\/s3)?$/i, '');
  cleaned = cleaned.replace(/^https:\/\/([a-z0-9-]+)\.storage\.supabase\.co$/i, 'https://$1.supabase.co');
  return cleaned.replace(/\/+$/, '');
}

export function normalizeCloudObjectPath(objectPath) {
  const raw = String(objectPath || '').replace(/\\/g, '/').trim();
  if (!raw || raw.startsWith('/') || raw.includes('\0') || raw.includes(':')) {
    throw new Error(`不合法的雲端物件路徑：${raw}`);
  }
  const segments = raw.split('/').filter(Boolean);
  if (segments.length === 0) throw new Error('雲端物件路徑不可為空。');
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new Error(`雲端物件路徑含禁止區段：${seg}`);
    }
  }
  return segments.join('/');
}

function encodeObjectPath(normalizedPath) {
  return normalizedPath.split('/').map((s) => encodeURIComponent(s)).join('/');
}

async function isSupabaseNotFoundResponse(res) {
  if (res.status === 404) return true;
  if (res.status === 400) {
    try {
      return /not[_\s]?found|404|NoSuchBucket|NoSuchKey/i.test(await res.text());
    } catch {
      return false;
    }
  }
  return false;
}

export function createCloudStorage(options = {}) {
  const baseUrl = normalizeSupabaseBaseUrl(
    options.url !== undefined ? options.url : process.env.SUPABASE_URL
  );
  const serviceRoleKey = String(
    options.serviceRoleKey !== undefined ? options.serviceRoleKey : process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  ).trim();
  const bucket =
    String(
      options.bucket !== undefined ? options.bucket : process.env.SUPABASE_BUCKET || DEFAULT_BUCKET
    ).trim() || DEFAULT_BUCKET;
  const fetchFn = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
  const enabled = Boolean(baseUrl && serviceRoleKey && typeof fetchFn === 'function');

  const authHeaders = (extra = {}) => ({
    Authorization: `Bearer ${serviceRoleKey}`,
    apikey: serviceRoleKey,
    ...extra
  });

  async function ensureBucket() {
    if (!enabled) return { ok: false, skipped: true };
    const getRes = await fetchFn(`${baseUrl}/storage/v1/bucket/${encodeURIComponent(bucket)}`, {
      method: 'GET',
      headers: authHeaders()
    });
    if (getRes.ok) return { ok: true, existed: true, bucket };
    if (!(await isSupabaseNotFoundResponse(getRes))) {
      throw new Error(`檢查 Supabase Bucket 失敗（HTTP ${getRes.status}）`);
    }
    const createRes = await fetchFn(`${baseUrl}/storage/v1/bucket`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        id: bucket,
        name: bucket,
        public: false,
        file_size_limit: DEFAULT_MAX_FILE_BYTES
      })
    });
    if (!createRes.ok && createRes.status !== 409) {
      throw new Error(`建立 Private Bucket 失敗（HTTP ${createRes.status}）`);
    }
    return { ok: true, created: true, bucket };
  }

  async function downloadBuffer(objectPath) {
    if (!enabled) return null;
    const normalized = normalizeCloudObjectPath(objectPath);
    const res = await fetchFn(
      `${baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(normalized)}`,
      { method: 'GET', headers: authHeaders() }
    );
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    if (await isSupabaseNotFoundResponse(res)) return null;
    throw new Error(`下載雲端物件失敗（${normalized}, HTTP ${res.status}）`);
  }

  async function uploadBuffer(objectPath, buffer, contentType = 'application/octet-stream') {
    if (!enabled) return { ok: false, skipped: true };
    const normalized = normalizeCloudObjectPath(objectPath);
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const res = await fetchFn(
      `${baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(normalized)}`,
      {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': contentType, 'x-upsert': 'true' }),
        body: buf
      }
    );
    if (!res.ok) throw new Error(`上傳雲端物件失敗（${normalized}, HTTP ${res.status}）`);
    return { ok: true, path: normalized, size: buf.length };
  }

  async function deleteObject(objectPath) {
    if (!enabled) return { ok: false, skipped: true };
    const normalized = normalizeCloudObjectPath(objectPath);
    const res = await fetchFn(
      `${baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(normalized)}`,
      { method: 'DELETE', headers: authHeaders() }
    );
    if (res.ok || (await isSupabaseNotFoundResponse(res))) return { ok: true, path: normalized };
    throw new Error(`刪除雲端物件失敗（${normalized}, HTTP ${res.status}）`);
  }

  let latestPayload = null;
  let syncPromise = null;
  let lastError = null;
  let activeDbObjectPath = 'db/school-db.json';

  async function runSyncLoop(dbObjectPath) {
    while (latestPayload !== null) {
      const payload = latestPayload;
      latestPayload = null;
      try {
        await uploadBuffer(
          dbObjectPath,
          Buffer.from(payload, 'utf8'),
          'application/json; charset=utf-8'
        );
        lastError = null;
      } catch (err) {
        lastError = err;
      }
    }
  }

  function syncDbQueued(serializedJson, dbObjectPath = 'db/school-db.json') {
    if (!enabled || typeof serializedJson !== 'string') {
      return Promise.resolve({ ok: false, skipped: true });
    }
    activeDbObjectPath = dbObjectPath;
    latestPayload = serializedJson;
    if (!syncPromise) {
      syncPromise = runSyncLoop(activeDbObjectPath).finally(() => {
        syncPromise = null;
      });
    }
    return syncPromise;
  }

  async function flushPendingSync() {
    while (syncPromise || latestPayload !== null) {
      if (syncPromise) await syncPromise;
      else if (latestPayload !== null) await syncDbQueued(latestPayload, activeDbObjectPath);
    }
    return { ok: lastError === null, error: lastError };
  }

  return {
    isEnabled: () => enabled,
    bucket,
    baseUrl,
    ensureBucket,
    downloadBuffer,
    uploadBuffer,
    deleteObject,
    syncDbQueued,
    flushPendingSync
  };
}
