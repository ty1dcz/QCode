// Layer 3 Route Module: Hardened static asset serving (path traversal guard, CSP, ETag/304, gzip/br).
// Zero external dependencies.
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const MAX_COMPRESS_CACHE_ENTRIES = 64;
/** @type {Map<string, Buffer>} */
const compressedAssetCache = new Map();

function getCachedCompressed(key) {
  const hit = compressedAssetCache.get(key);
  if (!hit) return null;
  compressedAssetCache.delete(key);
  compressedAssetCache.set(key, hit);
  return hit;
}

function setCachedCompressed(key, buf) {
  if (compressedAssetCache.size >= MAX_COMPRESS_CACHE_ENTRIES) {
    const oldest = compressedAssetCache.keys().next().value;
    if (oldest !== undefined) compressedAssetCache.delete(oldest);
  }
  compressedAssetCache.set(key, buf);
}

export const HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'";

export const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
});

const COMPRESSIBLE_STATIC_EXTS = new Set([
  '.html', '.css', '.js', '.mjs', '.json', '.svg', '.txt', '.map'
]);

/**
 * Detect suspicious path traversal sequences before URL normalization collapses them.
 * @param {string} rawPath
 * @returns {boolean}
 */
export function hasTraversalPattern(rawPath) {
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) {
    return true;
  }
  const lower = rawPath.toLowerCase();
  if (lower.includes('%00') || lower.includes('%5c')) {
    return true;
  }

  let candidate = rawPath;
  for (let i = 0; i < 3; i += 1) {
    if (candidate.includes('\0') || candidate.includes('\\')) {
      return true;
    }
    const segments = candidate.split('/');
    if (segments.some((seg) => seg === '..')) {
      return true;
    }
    let next;
    try {
      next = decodeURIComponent(candidate);
    } catch {
      return true;
    }
    if (next === candidate) break;
    candidate = next;
  }
  return false;
}

/**
 * Verify targetPath is strictly inside baseDir.
 * @param {string} baseDir
 * @param {string} targetPath
 * @returns {boolean}
 */
export function isPathInside(baseDir, targetPath) {
  const normalizedBase = baseDir.endsWith(sep) ? baseDir : baseDir + sep;
  if (process.platform === 'win32') {
    return targetPath.toLowerCase().startsWith(normalizedBase.toLowerCase());
  }
  return targetPath.startsWith(normalizedBase);
}

/**
 * Check if an HTTP `If-None-Match` header contains the given ETag.
 * @param {string | string[] | undefined} headerValue
 * @param {string} etag
 * @returns {boolean}
 */
export function matchesIfNoneMatch(headerValue, etag) {
  if (!headerValue) return false;
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : String(headerValue);
  if (raw.trim() === '*') return true;
  const normalize = (tag) => tag.trim().replace(/^W\//i, '');
  const target = normalize(etag);
  return raw.split(',').some((candidate) => normalize(candidate) === target);
}

/**
 * Safely serve static assets from `resolvedPublicDir` only, with ETag revalidation
 * and optional Brotli / Gzip compression for text assets >= 1 KB.
 *
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @param {string} rawPath
 * @param {string} resolvedPublicDir
 * @param {(res: import('node:http').ServerResponse, status: number, data: any) => void} sendJson
 */
export async function serveStaticAsset(request, response, rawPath, resolvedPublicDir, sendJson) {
  if (hasTraversalPattern(rawPath)) {
    return sendJson(response, 403, { error: 'Forbidden' });
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return sendJson(response, 400, { error: 'Malformed URL path' });
  }

  const isHead = String(request?.method || 'GET').toUpperCase() === 'HEAD';

  if (decodedPath === '/favicon.ico') {
    const faviconPath = resolve(resolvedPublicDir, 'favicon.ico');
    if (isPathInside(resolvedPublicDir, faviconPath)) {
      try {
        const info = await stat(faviconPath);
        if (info.isFile()) {
          const data = isHead ? null : await readFile(faviconPath);
          response.writeHead(200, {
            'Content-Type': MIME_TYPES['.ico'],
            'Content-Length': String(info.size),
            'X-Content-Type-Options': 'nosniff',
          });
          return response.end(data || undefined);
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    response.writeHead(204);
    return response.end();
  }

  let relativePath;
  if (decodedPath === '/') {
    relativePath = 'index.html';
  } else if (decodedPath.startsWith('/public/')) {
    relativePath = decodedPath.slice('/public/'.length);
  } else if (decodedPath.startsWith('/')) {
    relativePath = decodedPath.slice(1);
  } else {
    return sendJson(response, 403, { error: 'Forbidden' });
  }

  if (!relativePath || relativePath.endsWith('/')) {
    return sendJson(response, 404, { error: 'Static file not found' });
  }

  const targetPath = resolve(resolvedPublicDir, relativePath);
  if (!isPathInside(resolvedPublicDir, targetPath)) {
    return sendJson(response, 403, { error: 'Forbidden' });
  }

  try {
    const [realPublicDir, realTargetPath] = await Promise.all([
      realpath(resolvedPublicDir),
      realpath(targetPath),
    ]);
    if (!isPathInside(realPublicDir, realTargetPath)) {
      return sendJson(response, 403, { error: 'Forbidden' });
    }
    const info = await stat(realTargetPath);
    if (!info.isFile()) {
      return sendJson(response, 404, { error: 'Static file not found' });
    }
    const ext = extname(realTargetPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
    /** @type {Record<string, string>} */
    const headers = {
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
      'ETag': etag,
      'Cache-Control': 'no-cache',
      'Vary': 'Accept-Encoding',
    };
    if (ext === '.html') {
      headers['Content-Security-Policy'] = HTML_CSP;
      headers['Referrer-Policy'] = 'no-referrer';
    }
    if (matchesIfNoneMatch(request?.headers?.['if-none-match'], etag)) {
      response.writeHead(304, headers);
      return response.end();
    }

    const canCompress = COMPRESSIBLE_STATIC_EXTS.has(ext) && info.size >= 1024;
    const acceptEncoding = canCompress
      ? String(request?.headers?.['accept-encoding'] || '').toLowerCase()
      : '';
    const encoding = canCompress
      ? (acceptEncoding.includes('br') ? 'br' : (acceptEncoding.includes('gzip') ? 'gzip' : ''))
      : '';

    let payload;
    if (encoding) {
      const cacheKey = `${realTargetPath}|${etag}|${encoding}`;
      payload = getCachedCompressed(cacheKey);
      if (!payload) {
        const content = await readFile(realTargetPath);
        payload = encoding === 'br'
          ? await brotliCompressAsync(content, {
              params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 }
            })
          : await gzipAsync(content, { level: 6 });
        setCachedCompressed(cacheKey, payload);
      }
      headers['Content-Encoding'] = encoding;
      headers['Content-Length'] = String(payload.length);
    } else if (isHead) {
      headers['Content-Length'] = String(info.size);
    } else {
      payload = await readFile(realTargetPath);
      headers['Content-Length'] = String(payload.length);
    }

    response.writeHead(200, headers);
    return response.end(isHead ? undefined : payload);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return sendJson(response, 404, { error: 'Static file not found' });
    }
    throw error;
  }
}
