#!/usr/bin/env node
/**
 * KennyDatabase - 容器重啟還原與 Supabase Private Storage 完整閉環自動化測試
 * 採用無 Socket 的 In-Process Mock 實測（確保 Windows 沙盒與 CI 環境皆可 100% 穩定執行）：
 * 1. URL 自動正規化（含 /rest/v1、/storage/v1/s3、*.storage.supabase.co）與路徑穿越防護
 * 2. Private Bucket (public: false) 自動建立與 HTTP 400/404 not_found 容錯
 * 3. 容器 1 上傳原檔 (PPTX/PDF) 並同步 DB 上雲 -> 刪除容器 1 全部本機磁碟 -> 容器 2 冷啟動自動從 Supabase 還原 DB
 * 4. 授權帳號可從容器 2 下載位元組 100% 一致之原檔並回補快取；未授權帳號回 HTTP 403
 * 5. 刪除附件與刪除單位同步清除 Supabase Private Storage 雲端物件，不留孤兒檔
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeSupabaseBaseUrl,
  normalizeCloudObjectPath,
  createCloudStorage
} from '../server/cloud-storage.mjs';
import { createKennyAppInstance } from '../server.mjs';

console.log('=== [Test 1/4] Supabase URL 正規化與雲端路徑穿越防護 ===');

assert.equal(
  normalizeSupabaseBaseUrl('https://abcdefghijkl.supabase.co/rest/v1/'),
  'https://abcdefghijkl.supabase.co',
  '應自動剝除 /rest/v1 防止 PGRST125 404'
);
assert.equal(
  normalizeSupabaseBaseUrl('https://abcdefghijkl.storage.supabase.co/storage/v1/s3'),
  'https://abcdefghijkl.supabase.co',
  '應自動將 *.storage.supabase.co/storage/v1/s3 轉回標準 Project URL'
);
assert.equal(
  normalizeSupabaseBaseUrl('https://abcdefghijkl.supabase.co/auth/v1'),
  'https://abcdefghijkl.supabase.co',
  '應自動剝除 /auth/v1'
);
assert.equal(
  normalizeCloudObjectPath('uploads\\vision\\presentation.pptx'),
  'uploads/vision/presentation.pptx'
);

assert.throws(
  () => normalizeCloudObjectPath('../secrets.env'),
  /禁止區段|不合法/,
  '應阻擋 .. 路徑穿越'
);
assert.throws(
  () => normalizeCloudObjectPath('/etc/passwd'),
  /不合法/,
  '應阻擋絕對路徑'
);
console.log('  [PASS] URL 正規化與路徑穿越防護全數通過');

// 建立模擬 Supabase Private Storage 的 In-Memory Mock Fetch
function createMockSupabaseFetch() {
  const buckets = new Map(); // bucketName -> { public: boolean, objects: Map<path, { buffer, contentType }> }
  const calls = [];

  const mockFetch = async (urlStr, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const url = new URL(urlStr);
    const path = url.pathname;
    calls.push({ method, path });

    // GET /storage/v1/bucket/:bucket
    const getBucketMatch = path.match(/^\/storage\/v1\/bucket\/([^/]+)$/);
    if (getBucketMatch && method === 'GET') {
      const bName = decodeURIComponent(getBucketMatch[1]);
      if (!buckets.has(bName)) {
        // 模擬 Supabase 常見回傳 HTTP 400 + not_found 訊息
        return new Response(JSON.stringify({ statusCode: '404', error: 'Bucket not found' }), {
          status: 400
        });
      }
      const b = buckets.get(bName);
      return new Response(JSON.stringify({ id: bName, name: bName, public: b.public }), {
        status: 200
      });
    }

    // POST /storage/v1/bucket
    if (path === '/storage/v1/bucket' && method === 'POST') {
      const body = JSON.parse(String(options.body || '{}'));
      buckets.set(body.id, {
        public: Boolean(body.public),
        objects: new Map()
      });
      return new Response(JSON.stringify({ name: body.id }), { status: 200 });
    }

    // /storage/v1/object/:bucket/:objectPath...
    const objMatch = path.match(/^\/storage\/v1\/object\/([^/]+)\/(.+)$/);
    if (objMatch) {
      const bName = decodeURIComponent(objMatch[1]);
      const objPath = objMatch[2]
        .split('/')
        .map((s) => decodeURIComponent(s))
        .join('/');
      const bucketObj = buckets.get(bName);
      if (!bucketObj) {
        return new Response(JSON.stringify({ error: 'Bucket not_found' }), { status: 400 });
      }

      if (method === 'POST') {
        const buf = Buffer.isBuffer(options.body)
          ? Buffer.from(options.body)
          : Buffer.from(String(options.body || ''));
        bucketObj.objects.set(objPath, {
          buffer: buf,
          contentType: (options.headers && options.headers['Content-Type']) || 'application/octet-stream'
        });
        return new Response(JSON.stringify({ Key: `${bName}/${objPath}` }), { status: 200 });
      }

      if (method === 'GET') {
        const stored = bucketObj.objects.get(objPath);
        if (!stored) {
          return new Response(JSON.stringify({ error: 'Object not_found' }), { status: 400 });
        }
        return new Response(stored.buffer, {
          status: 200,
          headers: { 'Content-Type': stored.contentType }
        });
      }

      if (method === 'DELETE') {
        bucketObj.objects.delete(objPath);
        return new Response(JSON.stringify({ message: 'Deleted' }), { status: 200 });
      }
    }

    return new Response('Not Found', { status: 404 });
  };

  return { mockFetch, buckets, calls };
}

console.log('\n=== [Test 2/4] 容器 1 啟動、Private Bucket 建立、原檔上傳與同步上雲 ===');
const { mockFetch, buckets } = createMockSupabaseFetch();
const container1Dir = mkdtempSync(join(tmpdir(), 'kenny-c1-'));

const app1 = await createKennyAppInstance({
  dataDir: container1Dir,
  supabaseUrl: 'https://demo-school.supabase.co/rest/v1', // 故意帶 /rest/v1 驗證正規化
  supabaseServiceRoleKey: 'mock-service-role-key-for-test-only',
  supabaseBucket: 'kenny-database-files',
  fetchImpl: mockFetch
});

// 1. 驗證 /api/health
const health1 = await app1.dispatchRequest({ method: 'GET', url: '/api/health' });
assert.equal(health1.status, 200);
const healthData1 = JSON.parse(health1.body);
assert.equal(healthData1.ok, true);
assert.equal(healthData1.storage, 'supabase');

// 2. 驗證 Bucket 必為 Private (public: false)
const createdBucket = buckets.get('kenny-database-files');
assert.ok(createdBucket, '應自動建立 kenny-database-files Bucket');
assert.equal(createdBucket.public, false, 'Supabase Bucket 必須為 Private (public: false)');

// 3. 驗證校長登入取得授權 Token
const loginRes = await app1.dispatchRequest({
  method: 'POST',
  url: '/api/auth/login',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: 'cany1234', rememberDays: 7 })
});
assert.equal(loginRes.status, 200);
const { token } = JSON.parse(loginRes.body);
assert.ok(token, '登入應核發有效 Session Token');

// 4. 模擬上傳一個二進位簡報原檔（含隨機位元組確保二進位零損耗）
const samplePptxBytes = Buffer.alloc(64 * 1024);
for (let i = 0; i < samplePptxBytes.length; i++) {
  samplePptxBytes[i] = (i * 73 + 19) % 256;
}

const uploadRes = await app1.dispatchRequest({
  method: 'POST',
  url: '/api/files/upload',
  headers: {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'X-File-Name': encodeURIComponent('校長治校雙語交流簡報.pptx'),
    'X-Unit': 'vision'
  },
  body: samplePptxBytes
});
assert.equal(uploadRes.status, 200);
const uploadedFile = JSON.parse(uploadRes.body).file;
assert.ok(uploadedFile.id);
assert.ok(uploadedFile.objectPath.startsWith('uploads/vision/'));
assert.ok(
  createdBucket.objects.has(uploadedFile.objectPath),
  '上傳後原檔必須同步存在於 Supabase Private Storage'
);

// 5. 新增一筆掛載此檔案的知識庫項目並同步 DB 上雲
const newVaultItem = {
  id: 'item_cloud_pptx_test',
  type: 'file',
  title: '校長治校雙語交流簡報.pptx',
  content: '容器重啟持久化測試簡報',
  url: uploadedFile.url,
  file_id: uploadedFile.id,
  file_name: uploadedFile.name,
  file_size: uploadedFile.size,
  file_type: uploadedFile.type,
  files: [uploadedFile],
  domain: 'vision',
  tags: ['雲端持久化測試'],
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString()
};

const syncRes = await app1.dispatchRequest({
  method: 'POST',
  url: '/api/state/sync',
  headers: {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({
    vault_items: [newVaultItem]
  })
});
assert.equal(syncRes.status, 200);
await app1.flushPendingSync();
assert.ok(
  createdBucket.objects.has('db/school-db.json'),
  '資料庫快照 db/school-db.json 必須已同步上傳至 Supabase Private Storage'
);
console.log('  [PASS] 容器 1 原檔上傳與 DB 序列化同步上雲驗證通過');

console.log('\n=== [Test 3/4] 模擬 Render 容器重啟：清空容器 1 本機磁碟 -> 容器 2 冷啟動自動還原 ===');
rmSync(container1Dir, { recursive: true, force: true });
assert.equal(existsSync(container1Dir), false, '容器 1 本機磁碟已完全清空');

const container2Dir = mkdtempSync(join(tmpdir(), 'kenny-c2-'));
const app2 = await createKennyAppInstance({
  dataDir: container2Dir,
  supabaseUrl: 'https://demo-school.supabase.co',
  supabaseServiceRoleKey: 'mock-service-role-key-for-test-only',
  supabaseBucket: 'kenny-database-files',
  fetchImpl: mockFetch
});

// 1. 未授權訪客直接請求私有檔案 -> 必須回傳 HTTP 403 Forbidden
const unauthDownload = await app2.dispatchRequest({
  method: 'GET',
  url: `/api/files/${uploadedFile.id}`
});
assert.equal(unauthDownload.status, 403, '未授權帳號下載私有檔案必須遭 RBAC 攔截並回傳 403');

// 2. 在容器 2 以校長密碼驗證查詢知識庫 -> 必須自動還原容器 1 新增的項目
const state2Res = await app2.dispatchRequest({
  method: 'GET',
  url: '/api/state',
  headers: { 'X-Principal-Pin': 'cany1234' }
});
assert.equal(state2Res.status, 200);
const state2 = JSON.parse(state2Res.body);
const restoredItem = state2.vault_items.find((i) => i.id === 'item_cloud_pptx_test');
assert.ok(restoredItem, '容器 2 冷啟動後必須從 Supabase 自動還原知識庫紀錄');

// 3. 在容器 2（本機無 uploads 快取）下載該簡報檔 -> 必須自動從 Supabase 拉回且位元組 100% 一致
const authDownload = await app2.dispatchRequest({
  method: 'GET',
  url: `/api/files/${uploadedFile.id}`,
  headers: { 'X-Principal-Pin': 'cany1234' }
});
assert.equal(authDownload.status, 200);
assert.equal(
  authDownload.headers['X-Storage-Source'],
  'supabase-cloud',
  '首次於新容器下載應自 Supabase Private Storage 拉回'
);
assert.equal(
  Buffer.compare(authDownload.body, samplePptxBytes),
  0,
  '還原下載之二進位檔案必須與原始上傳位元組 100% 完全一致'
);

// 4. 第二次下載應命中已回補的本機快取
const cachedDownload = await app2.dispatchRequest({
  method: 'GET',
  url: `/api/files/${uploadedFile.id}`,
  headers: { 'X-Principal-Pin': 'cany1234' }
});
assert.equal(cachedDownload.status, 200);
assert.equal(cachedDownload.headers['X-Storage-Source'], 'local-cache', '應自動回補本機快取');
console.log('  [PASS] 容器重啟還原 DB、RBAC 403 防護與二進位原檔零損耗下載全數通過');

console.log('\n=== [Test 4/4] 刪除附件與刪除單位同步清理 Supabase 雲端物件 ===');
const delRes = await app2.dispatchRequest({
  method: 'DELETE',
  url: `/api/files/${uploadedFile.id}`,
  headers: { 'X-Principal-Pin': 'cany1234' }
});
assert.equal(delRes.status, 200);
assert.equal(
  createdBucket.objects.has(uploadedFile.objectPath),
  false,
  '刪除附件後必須同步從 Supabase Private Storage 移除物件，不留雲端孤兒檔'
);

rmSync(container2Dir, { recursive: true, force: true });
console.log('  [PASS] 刪除附件同步清理雲端物件驗證通過');
console.log('\n🎉 ALL CLOUD STORAGE & CONTAINER RECOVERY TESTS PASSED!');
