// API lưu trữ dữ liệu gia phả trên Vercel Blob (kho PRIVATE).
//
// GET  /api/data                                   -> { version, updatedAt, data }   (ai cũng xem được)
// POST /api/data { action: 'login', pin }          -> { role }                         (kiểm tra mã)
// POST /api/data { action: 'save', pin, baseVersion, data } -> { version, updatedAt }  (lưu dữ liệu)
//
// Biến môi trường cần khai báo trên Vercel:
//   ADMIN_PINS   = các mã Quản trị viên, cách nhau bằng dấu phẩy
//   EDITOR_PINS  = các mã Biên tập viên (Quyền ghi), cách nhau bằng dấu phẩy
//   (BLOB_STORE_ID / BLOB_READ_WRITE_TOKEN do Vercel tự thêm khi kết nối kho Blob)

import crypto from 'node:crypto';
import { get, head, put, list, del, BlobPreconditionFailedError, BlobNotFoundError } from '@vercel/blob';

const DATA_PATH = 'giapha/data.json';
const BACKUP_PREFIX = 'giapha/backups/';
const KEEP_BACKUPS = 100;
const MAX_BODY_BYTES = 4 * 1024 * 1024; // Vercel Functions giới hạn request ~4.5MB

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

function parsePins(value) {
  return String(value || '').split(',').map(s => s.trim()).filter(Boolean);
}

function sameSecret(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function roleForPin(pin) {
  if (typeof pin !== 'string' || !pin.trim()) return null;
  const p = pin.trim();
  if (parsePins(process.env.ADMIN_PINS).some(x => sameSecret(x, p))) return 'admin';
  if (parsePins(process.env.EDITOR_PINS).some(x => sameSecret(x, p))) return 'editor';
  return null;
}

function isValidData(d) {
  return !!d && typeof d === 'object'
    && d.familyMeta && typeof d.familyMeta === 'object'
    && Array.isArray(d.members)
    && d.members.every(m => m && typeof m.id === 'string' && m.id);
}

function cleanData(d) {
  const intro = d.familyIntro && typeof d.familyIntro === 'object' ? d.familyIntro : {};
  return {
    familyMeta: d.familyMeta,
    familyIntro: {
      preface: intro.preface || '',
      origin: intro.origin || '',
      photos: Array.isArray(intro.photos) ? intro.photos : []
    },
    members: d.members
  };
}

// Biên tập viên chỉ được Thêm & Sửa: không được làm mất thành viên hay ảnh tư liệu đã có.
function findRemovedItems(oldData, newData) {
  const newMemberIds = new Set(newData.members.map(m => m.id));
  const lostMembers = (oldData.members || []).filter(m => !newMemberIds.has(m.id));
  const newPhotoIds = new Set((newData.familyIntro.photos || []).map(p => p && p.id));
  const lostPhotos = ((oldData.familyIntro && oldData.familyIntro.photos) || []).filter(p => p && p.id && !newPhotoIds.has(p.id));
  return { lostMembers, lostPhotos };
}

// withEtag: lấy ETag qua head() — chỉ ETag của head()/put() mới dùng được cho ifMatch
// (ETag trong kết quả get() là header HTTP thô, khác định dạng nên ifMatch luôn báo lệch).
// head() chạy TRƯỚC get(): nếu có người ghi chen giữa hai lệnh, ETag cũ sẽ khiến put() từ chối (an toàn).
async function readCurrent({ withEtag = false } = {}) {
  let etag = null;
  let result;
  try {
    if (withEtag) etag = (await head(DATA_PATH)).etag;
    result = await get(DATA_PATH, { access: 'private', useCache: false });
  } catch (err) {
    if (err instanceof BlobNotFoundError) return null;
    throw err;
  }
  if (!result || result.statusCode !== 200 || !result.stream) return null;
  const text = await new Response(result.stream).text();
  return { doc: JSON.parse(text), etag };
}

async function pruneBackups() {
  const all = [];
  let cursor;
  do {
    const page = await list({ prefix: BACKUP_PREFIX, cursor, limit: 1000 });
    all.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  if (all.length <= KEEP_BACKUPS) return;
  all.sort((a, b) => a.pathname.localeCompare(b.pathname));
  await del(all.slice(0, all.length - KEEP_BACKUPS).map(b => b.url));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Mô tả lỗi kho lưu trữ (không chứa bí mật) để dễ chẩn đoán khi cấu hình Vercel sai.
function storageErrorDetail(err) {
  const name = (err && err.name) || 'Error';
  const msg = String((err && err.message) || '');
  let hint = '';
  if (/token|oidc|BLOB_STORE_ID|credential/i.test(msg)) hint = 'Chưa kết nối kho Blob với project (Storage → Connect), hoặc chưa Redeploy sau khi kết nối.';
  else if (name === 'BlobStoreNotFoundError') hint = 'Không tìm thấy kho Blob — kiểm tra kho còn tồn tại và đã kết nối với project.';
  else if (name === 'BlobAccessError' || /access|private|public/i.test(msg)) hint = 'Kho Blob phải được tạo ở chế độ Private.';
  return { detail: `${name}: ${msg.slice(0, 200)}`, hint };
}

export async function GET() {
  try {
    const cur = await readCurrent();
    if (!cur) return json({ version: 0, updatedAt: null, data: null });
    return json({ version: cur.doc.version, updatedAt: cur.doc.updatedAt, data: cur.doc.data });
  } catch (err) {
    console.error('Lỗi đọc dữ liệu:', err);
    return json({ error: 'Không đọc được dữ liệu trên máy chủ.', ...storageErrorDetail(err) }, 500);
  }
}

export async function POST(request) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BODY_BYTES) {
    return json({ error: 'Dữ liệu quá lớn (vượt 4MB), hãy bớt hoặc thu nhỏ ảnh tư liệu.' }, 413);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Yêu cầu không hợp lệ.' }, 400);
  }

  const role = roleForPin(body && body.pin);
  if (!role) {
    await sleep(800); // làm chậm việc dò mã
    return json({ error: 'Mã truy cập không chính xác.' }, 401);
  }

  if (body.action === 'login') return json({ role });
  if (body.action !== 'save') return json({ error: 'Thao tác không hợp lệ.' }, 400);

  if (!isValidData(body.data)) {
    return json({ error: 'Dữ liệu gia phả không đúng định dạng.' }, 400);
  }
  const data = cleanData(body.data);

  try {
    const cur = await readCurrent({ withEtag: true });
    const curVersion = cur ? Number(cur.doc.version) || 0 : 0;

    if (body.baseVersion !== curVersion) {
      return json({ error: 'conflict', version: curVersion, updatedAt: cur ? cur.doc.updatedAt : null, data: cur ? cur.doc.data : null }, 409);
    }

    if (role === 'editor' && cur) {
      const { lostMembers, lostPhotos } = findRemovedItems(cur.doc.data, data);
      if (lostMembers.length || lostPhotos.length) {
        const names = lostMembers.map(m => m.fullName || m.id).slice(0, 5).join(', ');
        return json({
          error: `Biên tập viên không được xóa dữ liệu${names ? ` (thành viên: ${names})` : ''}${lostPhotos.length ? ` (${lostPhotos.length} ảnh tư liệu)` : ''}. Hãy nhờ Quản trị viên.`
        }, 403);
      }
    }

    const next = {
      version: curVersion + 1,
      updatedAt: new Date().toISOString(),
      updatedBy: role,
      data
    };
    const text = JSON.stringify(next);

    try {
      await put(DATA_PATH, text, {
        access: 'private',
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: 'application/json',
        cacheControlMaxAge: 60,
        ...(cur ? { ifMatch: cur.etag } : {})
      });
    } catch (err) {
      if (err instanceof BlobPreconditionFailedError) {
        // Có người khác vừa lưu chen vào giữa lúc đọc và ghi.
        const latest = await readCurrent();
        return json({
          error: 'conflict',
          version: latest ? latest.doc.version : 0,
          updatedAt: latest ? latest.doc.updatedAt : null,
          data: latest ? latest.doc.data : null
        }, 409);
      }
      throw err;
    }

    // Lưu thêm 1 bản sao lịch sử cho mỗi phiên bản (giữ tối đa KEEP_BACKUPS bản gần nhất).
    const stamp = next.updatedAt.replace(/[:.]/g, '-');
    const versionTag = String(next.version).padStart(6, '0');
    try {
      await put(`${BACKUP_PREFIX}${stamp}-v${versionTag}.json`, text, {
        access: 'private',
        addRandomSuffix: false,
        contentType: 'application/json'
      });
      if (next.version % 10 === 0) await pruneBackups();
    } catch (err) {
      console.error('Lỗi lưu bản sao lịch sử (dữ liệu chính vẫn đã lưu):', err);
    }

    return json({ version: next.version, updatedAt: next.updatedAt });
  } catch (err) {
    console.error('Lỗi lưu dữ liệu:', err);
    return json({ error: 'Máy chủ không lưu được dữ liệu, vui lòng thử lại.', ...storageErrorDetail(err) }, 500);
  }
}
