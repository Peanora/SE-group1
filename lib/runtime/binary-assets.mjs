import path from 'node:path';
import { deflateSync } from 'node:zlib';

export const ALLOWED_BINARY_ASSET_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.wav',
  '.ogg',
  '.mp3',
  '.glb',
  '.fbx',
  '.ttf',
  '.otf',
]);

export const DEFAULT_MAX_BINARY_ASSET_BYTES = 4 * 1024 * 1024;
export const DEFAULT_BINARY_CHANGE_BUDGET_BYTES = 24 * 1024 * 1024;

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function isAllowedBinaryAssetPath(rel) {
  const ext = path.extname(String(rel || '')).toLowerCase();
  return ALLOWED_BINARY_ASSET_EXTS.has(ext);
}

function isPng(buf) {
  return buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIG);
}

function isJpeg(buf) {
  return buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function isRiffKind(buf, fourcc) {
  return buf.length >= 12
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === fourcc;
}

function isMp3(buf) {
  if (buf.length < 3) return false;
  if (buf.toString('ascii', 0, 3) === 'ID3') return true;
  return buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
}

function isFont(buf) {
  if (buf.length < 4) return false;
  const tag = buf.toString('ascii', 0, 4);
  if (tag === 'OTTO' || tag === 'true') return true;
  return buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00;
}

function isFbx(buf) {
  if (buf.length < 20) return false;
  if (buf.subarray(0, 18).toString('ascii') === 'Kaydara FBX Binary') return true;
  return /^\s*;\s*FBX\s/u.test(buf.subarray(0, 64).toString('utf8'));
}

export function matchesBinaryAssetMagic(rel, buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  const ext = path.extname(String(rel || '')).toLowerCase();
  if (ext === '.png') return isPng(buf);
  if (ext === '.jpg' || ext === '.jpeg') return isJpeg(buf);
  if (ext === '.webp') return isRiffKind(buf, 'WEBP');
  if (ext === '.wav') return isRiffKind(buf, 'WAVE');
  if (ext === '.ogg') return buf.toString('ascii', 0, 4) === 'OggS';
  if (ext === '.mp3') return isMp3(buf);
  if (ext === '.glb') return buf.toString('ascii', 0, 4) === 'glTF';
  if (ext === '.fbx') return isFbx(buf);
  if (ext === '.ttf' || ext === '.otf') return isFont(buf);
  return false;
}

export function validateBinaryAssetBuffer(rel, buf, maxBytes = DEFAULT_MAX_BINARY_ASSET_BYTES) {
  if (!isAllowedBinaryAssetPath(rel)) {
    throw Object.assign(
      new Error(`仅支持导入受控媒体二进制资产（.png/.jpg/.webp/.wav/.ogg/.mp3/.glb/.ttf/.otf）：${rel}`),
      { code: 'non_utf8_change', path: rel },
    );
  }
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw Object.assign(
      new Error(`二进制资产为空，已拒绝导入：${rel}`),
      { code: 'invalid_binary_asset', path: rel },
    );
  }
  if (buf.length > maxBytes) {
    throw Object.assign(
      new Error(`单个二进制资产超过上限（${Math.round(maxBytes / (1024 * 1024))} MiB）：${rel}`),
      { code: 'binary_asset_too_large', path: rel },
    );
  }
  if (!matchesBinaryAssetMagic(rel, buf)) {
    throw Object.assign(
      new Error(`二进制资产文件头校验失败（扩展名与实际魔数不匹配）：${rel}`),
      { code: 'invalid_binary_asset_magic', path: rel },
    );
  }
  return true;
}

export function decodeNativeChangePayload(entry) {
  if (entry?.encoding === 'base64' && typeof entry.contentBase64 === 'string') {
    return Buffer.from(entry.contentBase64, 'base64');
  }
  return Buffer.from(String(entry?.content ?? ''), 'utf8');
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

export function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function hash2d(x, y, seed) {
  let n = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function seedInt(seed) {
  let h = 2166136261;
  for (const ch of String(seed || 'asset')) {
    h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  }
  return h >>> 0;
}

function pixelAsphalt(x, y, w, h, s) {
  const grain = (hash2d(x, y, s) - 0.5) * 26;
  const centerDist = Math.abs(x - w / 2);
  const dashed = (y % 48) < 28;
  if (centerDist < 4 && dashed) return [245, 198, 56, 255];
  if (x < 10 || x >= w - 10) return [218, 224, 232, 255];
  const puddle = Math.sin(x * 0.05) * Math.cos(y * 0.04) > 0.72;
  const base = puddle ? [36, 44, 62] : [42, 45, 52];
  return [
    Math.max(0, Math.min(255, Math.round(base[0] + grain))),
    Math.max(0, Math.min(255, Math.round(base[1] + grain))),
    Math.max(0, Math.min(255, Math.round(base[2] + grain + (puddle ? 14 : 0)))),
    255,
  ];
}

function pixelFacade(x, y, _w, _h, s) {
  const cellX = x % 32;
  const cellY = y % 40;
  const col = Math.floor(x / 32);
  const row = Math.floor(y / 40);
  const isFrame = cellX < 4 || cellY < 6 || cellY > 36;
  if (isFrame) return [28, 34, 46, 255];
  const lit = hash2d(col, row, s) > 0.38;
  const warm = hash2d(col + 17, row + 31, s) > 0.45;
  if (!lit) return [24, 42, 64, 255];
  const fade = 1 - (cellY - 6) / 36;
  if (warm) return [Math.round(215 + 35 * fade), Math.round(165 + 45 * fade), Math.round(85 + 30 * fade), 255];
  return [Math.round(65 + 50 * fade), Math.round(185 + 55 * fade), Math.round(230 + 25 * fade), 255];
}

function pixelNeonBillboard(x, y, w, h, s) {
  const border = x < 8 || x >= w - 8 || y < 8 || y >= h - 8;
  if (border) return [255, 58, 174, 255];
  const innerBorder = x < 14 || x >= w - 14 || y < 14 || y >= h - 14;
  if (innerBorder) return [42, 232, 255, 255];
  const scan = (y % 6) < 2 ? 0.82 : 1;
  const u = x / w;
  const v = y / h;
  const stripe = Math.abs(Math.sin((u * 3.5 + v * 0.6) * Math.PI)) > 0.72;
  const accent = (s % 2 === 0) ? [255, 64, 158] : [48, 224, 255];
  const bg = [18, 14, 38];
  const c = stripe ? accent : bg;
  return [Math.round(c[0] * scan), Math.round(c[1] * scan), Math.round(c[2] * scan), 255];
}

function pixelSidewalk(x, y, _w, _h, s) {
  const seam = (x % 64) < 2 || (y % 64) < 2;
  const n = (hash2d(x, y, s) - 0.5) * 20;
  const base = seam ? 72 : 126;
  const v = Math.max(0, Math.min(255, Math.round(base + n)));
  return [v, v + 2, Math.min(255, v + 6), 255];
}

function pixelHudEmblem(x, y, w, h, s) {
  const dx = (x - w / 2) / (w * 0.45);
  const dy = (y - h / 2) / (h * 0.45);
  const r = Math.hypot(dx, dy);
  if (r > 1.0) return [0, 0, 0, 0];
  if (r > 0.86) return [56, 226, 255, 255];
  const angle = Math.atan2(dy, dx);
  const star = 0.48 + 0.24 * Math.cos(angle * 5 - Math.PI / 2);
  if (r < star) return (s % 2 === 0) ? [255, 206, 54, 255] : [255, 88, 122, 255];
  return [16, 24, 42, 225];
}

function pickPixelSampler(kind) {
  const k = String(kind || '').toLowerCase();
  if (/road|asphalt|street|ground/u.test(k)) return pixelAsphalt;
  if (/building|facade|window|wall|tower/u.test(k)) return pixelFacade;
  if (/neon|billboard|sign|poster|banner/u.test(k)) return pixelNeonBillboard;
  if (/sidewalk|concrete|pave|plaza|tile/u.test(k)) return pixelSidewalk;
  return pixelHudEmblem;
}

export function synthesizeProceduralPng(kind, width = 256, height = 256, seed = 'asset') {
  const w = Math.max(32, Math.min(512, Number(width) || 256));
  const h = Math.max(32, Math.min(512, Number(height) || 256));
  const s = seedInt(seed);
  const sample = pickPixelSampler(kind);
  const rgba = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const [r, g, b, a] = sample(x, y, w, h, s);
      const idx = (y * w + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = a;
    }
  }
  return encodeRgbaPng(w, h, rgba);
}
