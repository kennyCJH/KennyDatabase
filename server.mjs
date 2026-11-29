#!/usr/bin/env node
/**
 * KennyDatabase - 國小校長個人知識庫與治校策略系統 後端雲端同步伺服器
 * 架構特色：
 * 1. 零外部 npm 依賴（Node.js 20+ 原生 http + fetch + crypto）
 * 2. 串接 Supabase Private Storage（public: false）：
 *    - 啟動預載 db/school-db.json，每次異動序列化佇列同步上雲
 *    - 檔案附件寫入本機 data/uploads/<unit>/<storedName> 後同步上傳 Supabase Private Storage，失敗立即回滾
 *    - 容器重啟本機快取清空時，下載路由自動從 Supabase Private Storage 拉回原檔並回補快取
 *    - 刪除檔案或刪除知識庫項目時同步呼叫 deleteObject() 清除雲端檔案
 * 3. 嚴格 RBAC 權限驗證：
 *    - 主工作台讀寫與私人檔案下載須通過校長密碼驗證（Cookie Session 或 Bearer Token / X-Principal-Pin）
 *    - 單頁分享 (?share=<slug>) 依 private / passcode / public 權限由後端驗證後代取對應附件
 */

import http from 'node:http';
import crypto from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  rmSync
} from 'node:fs';
import { join, extname, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCloudStorage } from './server/cloud-storage.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const APP_VERSION = '3.0.0';
const DB_CLOUD_OBJECT_PATH = 'db/school-db.json';

const DEFAULT_DOMAINS = [
  {
    id: 'vision',
    name: '辦學願景與品牌特色',
    shortName: '辦學願景',
    office: '校長室',
    icon: 'compass',
    color: '#2563eb',
    description: '學校願景定位、校本特色課程、少子化品牌亮點與中長程校務發展計畫'
  },
  {
    id: 'curriculum',
    name: '課程教學與數位創新',
    shortName: '教務課程',
    office: '教務處',
    icon: 'book-open',
    color: '#0891b2',
    description: '108課綱深耕、閱讀素養推動、AI與數位學習精進、雙語教育、學習扶助'
  },
  {
    id: 'student',
    name: '品格實踐與活力校園',
    shortName: '學務品格',
    office: '學務處',
    icon: 'shield-check',
    color: '#059669',
    description: '正向管教、友善校園與霸凌防制、自治小市長、社團體育與健康促進'
  },
  {
    id: 'campus',
    name: '空間美學與永續環境',
    shortName: '總務空間',
    office: '總務處',
    icon: 'building-2',
    color: '#d97706',
    description: '校園美感角落改造、老舊校舍活化、SDGs永續綠校園、工程修繕與防災安全'
  },
  {
    id: 'guidance',
    name: '適性輔導與親師共好',
    shortName: '輔導親師',
    office: '輔導室',
    icon: 'heart-handshake',
    color: '#7c3aed',
    description: '特教融合支持、高關懷學生三級輔導、家長會與志工團經營、社區與大學資源連結'
  },
  {
    id: 'leadership',
    name: '行政賦能與教師社群',
    shortName: '行政領導',
    office: '校長室 / 人事',
    icon: 'zap',
    color: '#e11d48',
    description: '行政減量與數位自動化、跨處室協作、教師專業學習社群(PLC)、危機處理SOP'
  }
];

function sanitizeSegment(input, fallback = 'general') {
  const cleaned = String(input || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.startsWith('.')) {
    return fallback;
  }
  return cleaned.slice(0, 120);
}

function parseDataUrlToBuffer(dataUrl) {
  const str = String(dataUrl || '');
  if (!str.startsWith('data:')) {
    return { buffer: Buffer.from(str, 'base64'), mime: 'application/octet-stream' };
  }
  const commaIdx = str.indexOf(',');
  if (commaIdx < 0) {
    throw new Error('無效的 DataURL 格式');
  }
  const meta = str.slice(0, commaIdx);
  const rawData = str.slice(commaIdx + 1);
  const mimeMatch = meta.match(/^data:([^;]+)/i);
  const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
  if (meta.includes(';base64')) {
    return { buffer: Buffer.from(rawData, 'base64'), mime };
  }
  return { buffer: Buffer.from(decodeURIComponent(rawData), 'utf8'), mime };
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

export async function createKennyAppInstance(options = {}) {
  const rootDir = options.rootDir || __dirname;
  const dataDir = options.dataDir || join(rootDir, 'data');
  const uploadsDir = join(dataDir, 'uploads');
  const localDbPath = join(dataDir, 'school-db.json');
  const seedSnapshotPath = options.seedSnapshotPath || join(rootDir, 'cloud_db.json');
  const cookieSecure =
    options.cookieSecure !== undefined
      ? Boolean(options.cookieSecure)
      : process.env.COOKIE_SECURE === '1';

  const cloudStorage =
    options.cloudStorage ||
    createCloudStorage({
      url: options.supabaseUrl,
      serviceRoleKey: options.supabaseServiceRoleKey,
      bucket: options.supabaseBucket,
      fetchImpl: options.fetchImpl
    });

  mkdirSync(uploadsDir, { recursive: true });

  const activeSessions = new Map(); // token -> { createdAt, expiresAt }
  const sseClients = new Set();

  function buildInitialDb() {
    let seed = null;
    if (existsSync(seedSnapshotPath)) {
      try {
        seed = JSON.parse(readFileSync(seedSnapshotPath, 'utf8'));
      } catch {
        seed = null;
      }
    }
    return {
      version: APP_VERSION,
      updatedAt: (seed && seed.updatedAt) || new Date().toISOString(),
      deleted_ids: Array.isArray(seed && seed.deleted_ids) ? seed.deleted_ids : [],
      config: {
        principalName: (seed && seed.config && seed.config.principalName) || 'Kenny 校長',
        schoolName:
          (seed && seed.config && seed.config.schoolName) || '國民小學治校知識庫與策略中心',
        principalPin: (seed && seed.config && seed.config.principalPin) || 'cany1234'
      },
      domains:
        seed && Array.isArray(seed.domains) && seed.domains.length > 0
          ? seed.domains
          : DEFAULT_DOMAINS,
      vault_items: seed && Array.isArray(seed.vault_items) ? seed.vault_items : [],
      strategy_pages: seed && Array.isArray(seed.strategy_pages) ? seed.strategy_pages : [],
      files: (seed && seed.files && typeof seed.files === 'object') ? seed.files : {}
    };
  }

  let db = buildInitialDb();

  async function initStorage() {
    mkdirSync(uploadsDir, { recursive: true });
    if (cloudStorage.isEnabled()) {
      await cloudStorage.ensureBucket();
      const cloudBuf = await cloudStorage.downloadBuffer(DB_CLOUD_OBJECT_PATH);
      if (cloudBuf) {
        try {
          const parsed = JSON.parse(cloudBuf.toString('utf8'));
          db = {
            ...buildInitialDb(),
            ...parsed,
            config: {
              ...buildInitialDb().config,
              ...(parsed.config || {})
            },
            files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {}
          };
          mkdirSync(dirname(localDbPath), { recursive: true });
          writeFileSync(localDbPath, JSON.stringify(db, null, 2), 'utf8');
          return;
        } catch (err) {
          console.warn('解析雲端 DB 失敗，改用本機初始化:', err);
        }
      }
    }

    if (existsSync(localDbPath)) {
      try {
        const localParsed = JSON.parse(readFileSync(localDbPath, 'utf8'));
        db = {
          ...db,
          ...localParsed,
          config: { ...db.config, ...(localParsed.config || {}) },
          files: localParsed.files && typeof localParsed.files === 'object' ? localParsed.files : {}
        };
      } catch {
        // ignore corrupt local file and overwrite with initial
      }
    }

    const serialized = JSON.stringify(db, null, 2);
    mkdirSync(dirname(localDbPath), { recursive: true });
    writeFileSync(localDbPath, serialized, 'utf8');
    if (cloudStorage.isEnabled()) {
      await cloudStorage.syncDbQueued(serialized, DB_CLOUD_OBJECT_PATH);
    }
  }

  async function persistDb(touchTime = true) {
    if (touchTime) {
      db.updatedAt = new Date().toISOString();
    }
    const serialized = JSON.stringify(db, null, 2);
    mkdirSync(dirname(localDbPath), { recursive: true });
    writeFileSync(localDbPath, serialized, 'utf8');
    if (cloudStorage.isEnabled()) {
      await cloudStorage.syncDbQueued(serialized, DB_CLOUD_OBJECT_PATH);
    }
    broadcastSse({
      type: 'state_updated',
      updatedAt: db.updatedAt
    });
  }

  function broadcastSse(payload) {
    const dataStr = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(dataStr);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function issuePrincipalToken(rememberDays = 7) {
    const token = crypto.randomBytes(24).toString('hex');
    const ttlMs = (rememberDays > 0 ? rememberDays : 1) * 24 * 60 * 60 * 1000;
    activeSessions.set(token, {
      createdAt: Date.now(),
      expiresAt: Date.now() + ttlMs
    });
    return token;
  }

  function isValidToken(token) {
    if (!token) return false;
    const sess = activeSessions.get(token);
    if (!sess) return false;
    if (Date.now() > sess.expiresAt) {
      activeSessions.delete(token);
      return false;
    }
    return true;
  }

  function isPrincipalAuthenticated(reqHeaders = {}, urlSearchParams = null) {
    const expectedPin = String((db.config && db.config.principalPin) || 'cany1234').trim();

    // 1. Check X-Principal-Pin header
    const pinHeader = reqHeaders['x-principal-pin'];
    if (pinHeader && String(pinHeader).trim() === expectedPin) {
      return true;
    }

    // 2. Check Authorization: Bearer <token>
    const authHeader = String(reqHeaders['authorization'] || '');
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (isValidToken(token) || token === expectedPin) return true;
    }

    // 3. Check Cookie kenny_session
    const cookies = parseCookies(reqHeaders['cookie']);
    if (cookies.kenny_session && isValidToken(cookies.kenny_session)) {
      return true;
    }

    // 4. Check query param token (for direct <a href="/api/files/..."> download)
    if (urlSearchParams) {
      const qToken = urlSearchParams.get('token');
      if (qToken && (isValidToken(qToken) || qToken === expectedPin)) {
        return true;
      }
    }

    return false;
  }

  function canAccessFile(fileId, reqHeaders = {}, urlSearchParams = null) {
    if (isPrincipalAuthenticated(reqHeaders, urlSearchParams)) {
      return true;
    }

    // 檢查是否透過單頁分享 (?share=<slug>&passcode=<code>) 授權下載該策略分頁掛載之附件
    const shareSlug =
      (urlSearchParams && urlSearchParams.get('share')) || reqHeaders['x-share-slug'] || '';
    const sharePasscode =
      (urlSearchParams && urlSearchParams.get('passcode')) || reqHeaders['x-share-passcode'] || '';

    if (!shareSlug) return false;

    const strategy = (db.strategy_pages || []).find(
      (s) => s.slug === shareSlug || s.id === shareSlug
    );
    if (!strategy) return false;
    if (strategy.share_mode === 'private') return false;
    if (
      strategy.share_mode === 'passcode' &&
      strategy.passcode &&
      String(sharePasscode).trim() !== String(strategy.passcode).trim()
    ) {
      return false;
    }

    // 確認該 fileId 確實屬於此策略分頁掛載的 vault_item
    const linkedIds = new Set(strategy.linked_items || []);
    const linkedVaultItems = (db.vault_items || []).filter((item) => linkedIds.has(item.id));
    for (const item of linkedVaultItems) {
      if (item.file_id === fileId) return true;
      if (typeof item.url === 'string' && item.url.includes(`/api/files/${fileId}`)) return true;
      if (Array.isArray(item.files)) {
        if (
          item.files.some(
            (f) =>
              f.id === fileId ||
              (typeof f.url === 'string' && f.url.includes(`/api/files/${fileId}`))
          )
        ) {
          return true;
        }
      }
    }
    return false;
  }

  async function uploadAttachment({ name, type, unit, buffer }) {
    const fileId = 'file_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
    const safeUnit = sanitizeSegment(unit || 'vault', 'vault');
    const safeName = sanitizeSegment(name || 'attachment.bin', 'attachment.bin');
    const storedName = `${fileId}_${safeName}`;
    const objectPath = `uploads/${safeUnit}/${storedName}`;
    const localFilePath = join(uploadsDir, safeUnit, storedName);

    mkdirSync(dirname(localFilePath), { recursive: true });
    writeFileSync(localFilePath, buffer);

    try {
      if (cloudStorage.isEnabled()) {
        await cloudStorage.uploadBuffer(
          objectPath,
          buffer,
          type || 'application/octet-stream'
        );
      }
    } catch (cloudErr) {
      // 若雲端上傳失敗，立即回滾本機檔案，避免本機與雲端狀態不一致
      try {
        if (existsSync(localFilePath)) unlinkSync(localFilePath);
      } catch {}
      throw cloudErr;
    }

    const meta = {
      id: fileId,
      name: name || safeName,
      storedName,
      unit: safeUnit,
      objectPath,
      size: buffer.length,
      type: type || 'application/octet-stream',
      url: `/api/files/${fileId}`,
      createdAt: new Date().toISOString()
    };

    db.files = db.files || {};
    db.files[fileId] = meta;
    await persistDb(true);
    return meta;
  }

  async function downloadAttachment(fileId) {
    db.files = db.files || {};
    let meta = db.files[fileId];

    // 若 db.files 沒有直接索引，嘗試從 vault_items 內嵌紀錄尋找 objectPath
    if (!meta) {
      for (const item of db.vault_items || []) {
        const matched = (item.files || []).find((f) => f.id === fileId);
        if (matched && matched.objectPath) {
          meta = {
            id: fileId,
            name: matched.name || item.file_name || fileId,
            unit: matched.unit || item.domain || 'vault',
            storedName: matched.storedName || basename(matched.objectPath),
            objectPath: matched.objectPath,
            type: matched.type || item.file_type || 'application/octet-stream'
          };
          db.files[fileId] = meta;
          break;
        }
      }
    }

    if (!meta || !meta.objectPath) {
      return null;
    }

    const localFilePath = join(
      uploadsDir,
      sanitizeSegment(meta.unit || 'vault', 'vault'),
      meta.storedName || basename(meta.objectPath)
    );

    if (existsSync(localFilePath)) {
      return {
        meta,
        buffer: readFileSync(localFilePath),
        source: 'local-cache'
      };
    }

    // 容器重啟後本機無快取 -> 自動從 Supabase Private Storage 取回並回補本機快取
    if (cloudStorage.isEnabled()) {
      const cloudBuf = await cloudStorage.downloadBuffer(meta.objectPath);
      if (cloudBuf) {
        try {
          mkdirSync(dirname(localFilePath), { recursive: true });
          writeFileSync(localFilePath, cloudBuf);
        } catch {}
        return {
          meta,
          buffer: cloudBuf,
          source: 'supabase-cloud'
        };
      }
    }

    return null;
  }

  async function deleteAttachment(fileId) {
    db.files = db.files || {};
    const meta = db.files[fileId];
    if (!meta) return { ok: true, existed: false };

    const localFilePath = join(
      uploadsDir,
      sanitizeSegment(meta.unit || 'vault', 'vault'),
      meta.storedName || basename(meta.objectPath)
    );

    try {
      if (existsSync(localFilePath)) unlinkSync(localFilePath);
    } catch {}

    if (cloudStorage.isEnabled() && meta.objectPath) {
      await cloudStorage.deleteObject(meta.objectPath);
    }

    delete db.files[fileId];
    await persistDb(true);
    return { ok: true, existed: true, objectPath: meta.objectPath };
  }

  // --------------------------------------------------------------------------
  // In-Process Request Dispatcher（支援無 Socket 測試與真實 HTTP 伺服器共用）
  // --------------------------------------------------------------------------
  async function dispatchRequest({ method = 'GET', url = '/', headers = {}, body = null }) {
    const parsedUrl = new URL(url, 'http://localhost');
    const pathname = parsedUrl.pathname;
    const searchParams = parsedUrl.searchParams;
    const lowerHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      lowerHeaders[k.toLowerCase()] = v;
    }

    const parseJsonBody = () => {
      if (!body) return {};
      if (typeof body === 'object' && !Buffer.isBuffer(body)) return body;
      const str = Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
      return str ? JSON.parse(str) : {};
    };

    // 1. 健康檢查路由 GET /api/health
    if (method === 'GET' && pathname === '/api/health') {
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          ok: true,
          storage: cloudStorage.isEnabled() ? 'supabase' : 'local',
          version: APP_VERSION
        })
      };
    }

    // 2. 校長登入 POST /api/auth/login
    if (method === 'POST' && pathname === '/api/auth/login') {
      let payload = {};
      try {
        payload = parseJsonBody();
      } catch {
        return {
          status: 400,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ ok: false, error: '無效的 JSON 格式' })
        };
      }
      const expectedPin = String((db.config && db.config.principalPin) || 'cany1234').trim();
      const inputPwd = String(payload.password || '').trim();
      if (inputPwd !== expectedPin) {
        return {
          status: 401,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ ok: false, error: '校長驗證密碼不正確' })
        };
      }
      const rememberDays = Number(payload.rememberDays) || 7;
      const token = issuePrincipalToken(rememberDays);
      const maxAge = rememberDays * 24 * 60 * 60;
      const cookieParts = [
        `kenny_session=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=${maxAge}`
      ];
      if (cookieSecure) cookieParts.push('Secure');

      return {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': cookieParts.join('; ')
        },
        body: JSON.stringify({
          ok: true,
          token,
          config: {
            principalName: db.config.principalName,
            schoolName: db.config.schoolName
          }
        })
      };
    }

    // 3. 校長登出 POST /api/auth/logout
    if (method === 'POST' && pathname === '/api/auth/logout') {
      const cookies = parseCookies(lowerHeaders['cookie']);
      if (cookies.kenny_session) activeSessions.delete(cookies.kenny_session);
      const authHeader = String(lowerHeaders['authorization'] || '');
      if (authHeader.startsWith('Bearer ')) {
        activeSessions.delete(authHeader.slice(7).trim());
      }
      return {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': 'kenny_session=; Path=/; HttpOnly; Max-Age=0'
        },
        body: JSON.stringify({ ok: true })
      };
    }

    // 4. 單一策略分頁分享查詢 GET /api/share/:slug
    if (method === 'GET' && pathname.startsWith('/api/share/')) {
      const shareSlug = decodeURIComponent(pathname.replace('/api/share/', '').trim());
      const passcode =
        searchParams.get('passcode') || lowerHeaders['x-share-passcode'] || '';
      const strategy = (db.strategy_pages || []).find(
        (s) => s.slug === shareSlug || s.id === shareSlug
      );
      if (!strategy) {
        return {
          status: 404,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ ok: false, notFound: true, slug: shareSlug })
        };
      }

      const isPrincipal = isPrincipalAuthenticated(lowerHeaders, searchParams);
      if (strategy.share_mode === 'private' && !isPrincipal) {
        return {
          status: 403,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            ok: false,
            share_mode: 'private',
            title: strategy.title,
            schoolName: db.config.schoolName,
            principalName: db.config.principalName
          })
        };
      }

      if (
        strategy.share_mode === 'passcode' &&
        strategy.passcode &&
        !isPrincipal &&
        String(passcode).trim() !== String(strategy.passcode).trim()
      ) {
        return {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            ok: true,
            locked: true,
            share_mode: 'passcode',
            slug: strategy.slug || strategy.id,
            title: strategy.title,
            schoolName: db.config.schoolName,
            principalName: db.config.principalName
          })
        };
      }

      const allVault = db.vault_items || [];
      const linkedVault = (strategy.linked_items || [])
        .map((id) => allVault.find((v) => v.id === id))
        .filter(Boolean);

      return {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          ok: true,
          locked: false,
          strategy,
          linkedVault,
          schoolName: db.config.schoolName,
          principalName: db.config.principalName
        })
      };
    }

    // 5. 上傳檔案 POST /api/files/upload
    if (method === 'POST' && pathname === '/api/files/upload') {
      if (!isPrincipalAuthenticated(lowerHeaders, searchParams)) {
        return {
          status: 403,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ ok: false, error: '未通過校長權限驗證，禁止上傳檔案' })
        };
      }

      try {
        let name = 'attachment.bin';
        let type = 'application/octet-stream';
        let unit = 'vault';
        let buffer = null;

        const contentTypeHeader = String(lowerHeaders['content-type'] || '');
        if (contentTypeHeader.includes('application/json')) {
          const payload = parseJsonBody();
          name = payload.name || name;
          type = payload.type || type;
          unit = payload.unit || payload.domain || unit;
          if (payload.base64) {
            buffer = Buffer.from(payload.base64, 'base64');
          } else if (payload.dataUrl) {
            const parsed = parseDataUrlToBuffer(payload.dataUrl);
            buffer = parsed.buffer;
            if (!payload.type && parsed.mime) type = parsed.mime;
          } else if (payload.content !== undefined) {
            buffer = Buffer.from(String(payload.content), 'utf8');
          }
        } else {
          name = decodeURIComponent(String(lowerHeaders['x-file-name'] || name));
          type = contentTypeHeader || type;
          unit = String(lowerHeaders['x-unit'] || unit);
          buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''), 'utf8');
        }

        if (!buffer) {
          return {
            status: 400,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ ok: false, error: '缺少檔案內容' })
          };
        }

        const fileMeta = await uploadAttachment({ name, type, unit, buffer });
        return {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ ok: true, file: fileMeta })
        };
      } catch (err) {
        return {
          status: 502,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            ok: false,
            error: `檔案寫入雲端失敗並已回滾：${err.message}`
          })
        };
      }
    }

    // 6. 下載或刪除檔案 GET / DELETE /api/files/:fileId
    if (pathname.startsWith('/api/files/')) {
      const fileId = decodeURIComponent(pathname.replace('/api/files/', '').trim());
      if (method === 'GET') {
        if (!canAccessFile(fileId, lowerHeaders, searchParams)) {
          return {
            status: 403,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ ok: false, error: '無權限下載此私有雲端檔案 (HTTP 403)' })
          };
        }
        const downloaded = await downloadAttachment(fileId);
        if (!downloaded) {
          return {
            status: 404,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ ok: false, error: '找不到指定檔案' })
          };
        }
        const safeDownloadName = encodeURIComponent(downloaded.meta.name || fileId);
        return {
          status: 200,
          headers: {
            'Content-Type': downloaded.meta.type || 'application/octet-stream',
            'Content-Length': String(downloaded.buffer.length),
            'Content-Disposition': `attachment; filename*=UTF-8''${safeDownloadName}`,
            'X-Storage-Source': downloaded.source
          },
          body: downloaded.buffer,
          isBinary: true
        };
      }

      if (method === 'DELETE') {
        if (!isPrincipalAuthenticated(lowerHeaders, searchParams)) {
          return {
            status: 403,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ ok: false, error: '未通過校長權限驗證，禁止刪除檔案' })
          };
        }
        const delRes = await deleteAttachment(fileId);
        return {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify(delRes)
        };
      }
    }

    // 7. 取得完整知識庫狀態 GET /api/state
    if (method === 'GET' && pathname === '/api/state') {
      if (!isPrincipalAuthenticated(lowerHeaders, searchParams)) {
        return {
          status: 403,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ ok: false, error: '請先輸入校長驗證密碼登入' })
        };
      }
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          ok: true,
          version: APP_VERSION,
          storage: cloudStorage.isEnabled() ? 'supabase' : 'local',
          updatedAt: db.updatedAt,
          deleted_ids: db.deleted_ids || [],
          config: db.config,
          domains: db.domains,
          vault_items: db.vault_items,
          strategy_pages: db.strategy_pages
        })
      };
    }

    // 8. 雙向智慧同步完整狀態 POST /api/state/sync
    if (method === 'POST' && pathname === '/api/state/sync') {
      if (!isPrincipalAuthenticated(lowerHeaders, searchParams)) {
        return {
          status: 403,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ ok: false, error: '未通過校長驗證，禁止同步寫入' })
        };
      }

      const incoming = parseJsonBody();
      const deletedSet = new Set([
        ...(db.deleted_ids || []),
        ...(Array.isArray(incoming.deleted_ids) ? incoming.deleted_ids : [])
      ]);

      // 若有新刪除的 vault_items，連帶清理其對應的雲端檔案，不留孤兒檔
      for (const delId of deletedSet) {
        const oldItem = (db.vault_items || []).find((i) => i.id === delId);
        if (oldItem) {
          const fileIdsToClean = new Set();
          if (oldItem.file_id) fileIdsToClean.add(oldItem.file_id);
          if (Array.isArray(oldItem.files)) {
            oldItem.files.forEach((f) => {
              if (f && f.id && db.files && db.files[f.id]) fileIdsToClean.add(f.id);
            });
          }
          for (const fid of fileIdsToClean) {
            await deleteAttachment(fid);
          }
        }
      }

      db.deleted_ids = Array.from(deletedSet).slice(-500);

      if (Array.isArray(incoming.domains) && incoming.domains.length > 0) {
        db.domains = incoming.domains;
      }

      if (incoming.config && typeof incoming.config === 'object') {
        db.config = {
          ...db.config,
          principalName: incoming.config.principalName || db.config.principalName,
          schoolName: incoming.config.schoolName || db.config.schoolName,
          principalPin: incoming.config.principalPin || db.config.principalPin
        };
      }

      // 智慧合併 vault_items
      if (Array.isArray(incoming.vault_items)) {
        const mergedMap = new Map();
        (db.vault_items || []).forEach((item) => {
          if (item && item.id && !deletedSet.has(item.id)) {
            mergedMap.set(item.id, item);
          }
        });
        incoming.vault_items.forEach((item) => {
          if (!item || !item.id || deletedSet.has(item.id)) return;
          const existing = mergedMap.get(item.id);
          if (!existing) {
            mergedMap.set(item.id, item);
          } else {
            const tNew = new Date(item.updated_at || item.created_at || 0).getTime();
            const tOld = new Date(existing.updated_at || existing.created_at || 0).getTime();
            if (tNew >= tOld) {
              mergedMap.set(item.id, item);
            }
          }
        });
        db.vault_items = Array.from(mergedMap.values()).sort((a, b) => {
          const tA = new Date(a.created_at || a.updated_at || 0).getTime();
          const tB = new Date(b.created_at || b.updated_at || 0).getTime();
          return tB - tA;
        });
      }

      // 智慧合併 strategy_pages
      if (Array.isArray(incoming.strategy_pages)) {
        const stratMap = new Map();
        (db.strategy_pages || []).forEach((s) => {
          if (s && s.id && !deletedSet.has(s.id)) {
            stratMap.set(s.id, s);
          }
        });
        incoming.strategy_pages.forEach((s) => {
          if (!s || !s.id || deletedSet.has(s.id)) return;
          const existing = stratMap.get(s.id);
          if (!existing) {
            stratMap.set(s.id, s);
          } else {
            const tNew = new Date(s.updated_at || s.created_at || 0).getTime();
            const tOld = new Date(existing.updated_at || existing.created_at || 0).getTime();
            if (tNew >= tOld) {
              stratMap.set(s.id, s);
            }
          }
        });
        db.strategy_pages = Array.from(stratMap.values());
      }

      await persistDb(true);
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          ok: true,
          updatedAt: db.updatedAt,
          storage: cloudStorage.isEnabled() ? 'supabase' : 'local',
          deleted_ids: db.deleted_ids,
          domains: db.domains,
          vault_items: db.vault_items,
          strategy_pages: db.strategy_pages,
          config: db.config
        })
      };
    }

    // 9. 刪除整個單位/領域及其下所有檔案 DELETE /api/units/:unitId
    if (method === 'DELETE' && pathname.startsWith('/api/units/')) {
      if (!isPrincipalAuthenticated(lowerHeaders, searchParams)) {
        return {
          status: 403,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ ok: false, error: '未通過校長權限驗證' })
        };
      }
      const unitId = decodeURIComponent(pathname.replace('/api/units/', '').trim());
      const toDeleteFileIds = Object.values(db.files || {})
        .filter((f) => f.unit === unitId)
        .map((f) => f.id);

      for (const fid of toDeleteFileIds) {
        await deleteAttachment(fid);
      }

      const unitDir = join(uploadsDir, sanitizeSegment(unitId, 'vault'));
      try {
        if (existsSync(unitDir)) rmSync(unitDir, { recursive: true, force: true });
      } catch {}

      db.domains = (db.domains || []).filter((d) => d.id !== unitId);
      await persistDb(true);
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ ok: true, deletedFiles: toDeleteFileIds.length })
      };
    }

    // 10. 靜態前端資源服務 (index.html, styles.css, app.js, supabase-client.js, data.js)
    const STATIC_WHITE_LIST = {
      '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
      '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
      '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
      '/data.js': { file: 'data.js', type: 'application/javascript; charset=utf-8' },
      '/supabase-client.js': {
        file: 'supabase-client.js',
        type: 'application/javascript; charset=utf-8'
      },
      '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' }
    };

    if (method === 'GET' && STATIC_WHITE_LIST[pathname]) {
      const target = STATIC_WHITE_LIST[pathname];
      const fullPath = join(rootDir, target.file);
      if (existsSync(fullPath)) {
        return {
          status: 200,
          headers: {
            'Content-Type': target.type,
            'Cache-Control': 'no-cache'
          },
          body: readFileSync(fullPath)
        };
      }
    }

    return {
      status: 404,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ ok: false, error: `Not Found: ${pathname}` })
    };
  }

  function readRawRequestBody(req, maxBytes = 55 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          reject(new Error('Request Entity Too Large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', 'http://localhost');

      // Server-Sent Events 即時跨電腦通知串流 GET /api/events
      if (req.method === 'GET' && parsedUrl.pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        });
        res.write(`data: ${JSON.stringify({ type: 'connected', updatedAt: db.updatedAt })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      const bodyBuf =
        req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH'
          ? await readRawRequestBody(req)
          : null;

      const result = await dispatchRequest({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: bodyBuf
      });

      res.writeHead(result.status, result.headers);
      res.end(result.body);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  });

  await initStorage();

  return {
    cloudStorage,
    dispatchRequest,
    httpServer,
    getDb: () => db,
    flushPendingSync: () => cloudStorage.flushPendingSync()
  };
}

// 若直接以 `node server.mjs` 啟動伺服器
const isDirectRun =
  process.argv[1] &&
  fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase();

if (isDirectRun) {
  const PORT = Number(process.env.PORT) || 3000;
  const HOST = process.env.HOST || '0.0.0.0';

  const appInstance = await createKennyAppInstance();

  const gracefulShutdown = async (signal) => {
    console.log(`[KennyDatabase] 收到 ${signal}，正在完成雲端佇列同步...`);
    try {
      await appInstance.flushPendingSync();
    } catch (e) {
      console.error('[KennyDatabase] 關閉前同步異常:', e);
    }
    process.exit(0);
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  appInstance.httpServer.listen(PORT, HOST, () => {
    console.log(
      `[KennyDatabase] 伺服器已啟動：http://${HOST}:${PORT} (storage: ${
        appInstance.cloudStorage.isEnabled() ? 'supabase' : 'local'
      })`
    );
  });
}
