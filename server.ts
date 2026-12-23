import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { PORTAL_SDK_REGISTRY } from './src/lib/sdkRegistry.ts';
import { generateOfflineShimJs } from './src/lib/offlineShim.ts';
import { generatePortalBridgeJs, injectIntoHtmlHead } from './src/lib/sdkInjector.ts';
import { rewriteCssAssets, rewriteHtmlAssets } from './src/lib/assetRewriter.ts';
import type { NetworkMode, PortalId, RecordedResponse } from './src/lib/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

// Virtual HTTP Preview Server limits. Uploaded files are spooled to a per-session
// temporary directory, so the ceiling is disk space instead of RSS: sprite-heavy or
// WASM games with tens of thousands of files work fine.
const MAX_PREVIEW_SESSIONS = Number(process.env.PORTFORGE_MAX_PREVIEW_SESSIONS || 10);
const SESSION_TTL_MS = Number(process.env.PORTFORGE_PREVIEW_TTL_MINUTES || 60) * 60 * 1000;
const MAX_SESSION_FILES = Number(process.env.PORTFORGE_MAX_PREVIEW_FILES || 50000);
const MAX_SESSION_BYTES =
  Number(process.env.PORTFORGE_MAX_PREVIEW_MB || 2048) * 1024 * 1024;
const MAX_FILES_PER_BATCH = 5000;
const PREVIEW_SPOOL_ROOT = path.join(os.tmpdir(), 'portforge-preview');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.pck': 'application/octet-stream',
  '.unityweb': 'application/octet-stream',
  '.mem': 'application/octet-stream',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.data': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function getMimeAndEncoding(filePath: string): { contentType: string; contentEncoding: string | null; baseExt: string } {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.br')) {
    const inner = filePath.slice(0, -3);
    const baseExt = path.extname(inner).toLowerCase();
    return {
      contentType: MIME_TYPES[baseExt] || 'application/octet-stream',
      contentEncoding: 'br',
      baseExt,
    };
  }
  if (lower.endsWith('.gz')) {
    const inner = filePath.slice(0, -3);
    const baseExt = path.extname(inner).toLowerCase();
    return {
      contentType: MIME_TYPES[baseExt] || 'application/octet-stream',
      contentEncoding: 'gzip',
      baseExt,
    };
  }
  const baseExt = path.extname(filePath).toLowerCase();
  return {
    contentType: MIME_TYPES[baseExt] || 'application/octet-stream',
    contentEncoding: null,
    baseExt,
  };
}

interface PreviewSession {
  id: string;
  title: string;
  entryHtmlPath: string;
  portalId: PortalId;
  networkMode: NetworkMode;
  autoMuteOnAd: boolean;
  /** Virtual path -> size in bytes. Contents live in `dir` (spooled to disk). */
  files: Map<string, number>;
  dir: string;
  virtualScores: Array<{ player: string; score: number; date: string }>;
  virtualKv: Map<string, unknown>;
  /** Real responses served to the game, replayable in exported offline builds. */
  recordings: Map<string, RecordedResponse>;
  createdAt: number;
  lastAccess: number;
}

const previewSessions = new Map<string, PreviewSession>();

function sanitizeVirtualPath(rawPath: string): string | null {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) return null;
  const cleaned = rawPath.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
  if (!cleaned || cleaned.endsWith('/')) return null;
  const parts = cleaned.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return null;
  }
  return parts.join('/');
}

function prunePreviewSessions() {
  const now = Date.now();
  for (const [id, session] of previewSessions.entries()) {
    if (now - session.lastAccess > SESSION_TTL_MS) {
      previewSessions.delete(id);
      removeSessionDir(id);
    }
  }
  while (previewSessions.size >= MAX_PREVIEW_SESSIONS) {
    let oldestKey: string | null = null;
    let oldestTs = Infinity;
    for (const [id, s] of previewSessions.entries()) {
      if (s.lastAccess < oldestTs) {
        oldestTs = s.lastAccess;
        oldestKey = id;
      }
    }
    if (oldestKey) {
      previewSessions.delete(oldestKey);
      removeSessionDir(oldestKey);
    } else break;
  }
}

setInterval(prunePreviewSessions, 5 * 60 * 1000).unref();

const app = express();
app.disable('x-powered-by');
// Allow larger JSON payloads strictly for the virtual preview session uploader
app.use('/api/preview/session', express.json({ limit: '48mb' }));
app.use(express.json({ limit: '2mb' }));

// Security headers suitable for sandboxed AI Studio iframe
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (!req.path.startsWith('/api/preview/')) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'portforge', activePreviewSessions: previewSessions.size });
});

app.get('/api/sdks', (_req, res) => {
  res.json({
    ok: true,
    count: PORTAL_SDK_REGISTRY.length,
    sdks: PORTAL_SDK_REGISTRY.map((s) => ({
      id: s.id,
      name: s.name,
      vendor: s.vendor,
      docsUrl: s.docsUrl,
      scriptUrl: s.scriptUrl,
      requiresGameId: s.requiresGameId,
      requiresAppId: s.requiresAppId,
      monetization: s.monetization,
    })),
  });
});

const validateConfigSchema = z.object({
  target: z.enum(['steam', 'android', 'portal']),
  steamAppId: z.string().regex(/^\d{1,12}$/).optional(),
  androidPackageId: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/).optional(),
  portalId: z
    .enum(['poki', 'crazygames', 'gamepix', 'gamedistribution', 'y8', 'yandex', 'itch'])
    .optional(),
  portalGameId: z.string().max(120).optional(),
});

app.post('/api/validate-target', (req, res) => {
  const parsed = validateConfigSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      ok: false,
      error: 'Parámetros inválidos',
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
    return;
  }

  const data = parsed.data;
  const warnings: string[] = [];

  if (data.target === 'steam' && data.steamAppId === '480') {
    warnings.push('App ID 480 (Spacewar) solo sirve para pruebas locales en Steamworks.');
  }
  if (data.target === 'portal' && data.portalId) {
    const spec = PORTAL_SDK_REGISTRY.find((s) => s.id === data.portalId);
    if (spec?.requiresGameId && !data.portalGameId?.trim()) {
      warnings.push(`${spec.name} requiere un ${spec.gameIdLabel} antes de publicar en producción.`);
    }
  }

  res.json({ ok: true, target: data.target, warnings });
});

// ---- Virtual HTTP Preview Server ----
const previewSessionInitSchema = z.object({
  title: z.string().min(1).max(120),
  entryHtmlPath: z.string().min(1).max(200),
  portalId: z
    .enum(['poki', 'crazygames', 'gamepix', 'gamedistribution', 'y8', 'yandex', 'itch'])
    .default('poki'),
  networkMode: z.enum(['offline', 'hybrid', 'online']).default('offline'),
  autoMuteOnAd: z.boolean().default(true),
});

const previewSessionFilesSchema = z.object({
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(260),
        base64: z.string(),
      })
    )
    .min(1)
    .max(MAX_FILES_PER_BATCH),
});

const previewSessionSchema = previewSessionInitSchema.merge(previewSessionFilesSchema);

function getSessionTotalBytes(session: PreviewSession): number {
  let total = 0;
  for (const size of session.files.values()) total += size;
  return total;
}

function createSessionDir(sessionId: string): string {
  const dir = path.join(PREVIEW_SPOOL_ROOT, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sessionFilePath(session: PreviewSession, virtualPath: string): string {
  return path.join(session.dir, ...virtualPath.split('/'));
}

function removeSessionDir(sessionId: string): void {
  fs.rm(path.join(PREVIEW_SPOOL_ROOT, sessionId), { recursive: true, force: true }, () => {});
}

// Step 1 (chunked uploader): create empty preview session
app.post('/api/preview/session/init', (req, res) => {
  const parsed = previewSessionInitSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ ok: false, error: 'Datos de sesión de vista previa inválidos.' });
    return;
  }

  const safeEntry = sanitizeVirtualPath(parsed.data.entryHtmlPath);
  if (!safeEntry) {
    res.status(400).json({ ok: false, error: 'Ruta de entrada index.html inválida.' });
    return;
  }

  prunePreviewSessions();
  const id = crypto.randomUUID();
  const session: PreviewSession = {
    id,
    title: parsed.data.title,
    entryHtmlPath: safeEntry,
    portalId: parsed.data.portalId,
    networkMode: parsed.data.networkMode,
    autoMuteOnAd: parsed.data.autoMuteOnAd,
    files: new Map(),
    dir: createSessionDir(id),
    virtualScores: [],
    virtualKv: new Map(),
    recordings: new Map(),
    createdAt: Date.now(),
    lastAccess: Date.now(),
  };
  previewSessions.set(id, session);

  res.json({
    ok: true,
    sessionId: id,
    url: `/api/preview/${id}/${safeEntry}`,
  });
});

// Step 2 (chunked uploader): append small batches of files (keeps each request well under Cloud Run 32 MB limit)
app.post('/api/preview/session/:sessionId/files', async (req, res) => {
  const session = previewSessions.get(req.params.sessionId);
  if (!session) {
    res.status(404).json({ ok: false, error: 'Sesión de vista previa expirada. Vuelve a intentarlo.' });
    return;
  }

  const parsed = previewSessionFilesSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ ok: false, error: 'Lote de archivos inválido.' });
    return;
  }

  let totalBytes = getSessionTotalBytes(session);
  for (const item of parsed.data.files) {
    const safePath = sanitizeVirtualPath(item.path);
    if (!safePath) continue;
    const isNew = !session.files.has(safePath);
    if (isNew && session.files.size >= MAX_SESSION_FILES) {
      res.status(413).json({
        ok: false,
        error: `El juego supera el máximo de ${MAX_SESSION_FILES} archivos para la vista previa. Sube PORTFORGE_MAX_PREVIEW_FILES para ampliarlo.`,
      });
      return;
    }
    const buf = Buffer.from(item.base64, 'base64');
    const previous = session.files.get(safePath) ?? 0;
    totalBytes += buf.byteLength - previous;
    if (totalBytes > MAX_SESSION_BYTES) {
      res.status(413).json({
        ok: false,
        error: `El juego supera el límite de ${Math.round(MAX_SESSION_BYTES / (1024 * 1024))} MB para la vista previa. Sube PORTFORGE_MAX_PREVIEW_MB o exporta el paquete para Steam/Android.`,
      });
      return;
    }
    const target = sessionFilePath(session, safePath);
    try {
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, buf);
    } catch {
      res.status(500).json({ ok: false, error: `No se pudo escribir ${safePath} en el disco temporal.` });
      return;
    }
    session.files.set(safePath, buf.byteLength);
  }

  session.lastAccess = Date.now();
  res.json({
    ok: true,
    sessionId: session.id,
    fileCount: session.files.size,
    totalBytes,
  });
});

// Single-shot upload endpoint (kept for small games & compatibility)
app.post('/api/preview/session', (req, res) => {
  const parsed = previewSessionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ ok: false, error: 'Datos de vista previa inválidos.' });
    return;
  }

  const safeEntry = sanitizeVirtualPath(parsed.data.entryHtmlPath);
  if (!safeEntry) {
    res.status(400).json({ ok: false, error: 'Ruta de entrada index.html inválida.' });
    return;
  }

  const id = crypto.randomUUID();
  const dir = createSessionDir(id);
  const files = new Map<string, number>();
  let totalBytes = 0;

  for (const item of parsed.data.files) {
    const safePath = sanitizeVirtualPath(item.path);
    if (!safePath) continue;
    const buf = Buffer.from(item.base64, 'base64');
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_SESSION_BYTES) {
      fs.rm(dir, { recursive: true, force: true }, () => {});
      res.status(413).json({
        ok: false,
        error: `El juego supera el límite de ${Math.round(MAX_SESSION_BYTES / (1024 * 1024))} MB para la vista previa.`,
      });
      return;
    }
    const target = path.join(dir, ...safePath.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buf);
    files.set(safePath, buf.byteLength);
  }

  if (!files.has(safeEntry)) {
    res.status(400).json({ ok: false, error: `No se encontró ${safeEntry} en la sesión.` });
    return;
  }

  prunePreviewSessions();
  const session: PreviewSession = {
    id,
    title: parsed.data.title,
    entryHtmlPath: safeEntry,
    portalId: parsed.data.portalId,
    networkMode: parsed.data.networkMode,
    autoMuteOnAd: parsed.data.autoMuteOnAd,
    files,
    dir,
    virtualScores: [],
    virtualKv: new Map(),
    recordings: new Map(),
    createdAt: Date.now(),
    lastAccess: Date.now(),
  };
  previewSessions.set(id, session);

  res.json({
    ok: true,
    sessionId: id,
    url: `/api/preview/${id}/${safeEntry}`,
    fileCount: files.size,
    totalBytes,
  });
});

app.delete('/api/preview/:sessionId', (req, res) => {
  const { sessionId } = req.params;
  if (/^[a-f0-9-]{36}$/i.test(sessionId)) {
    previewSessions.delete(sessionId);
    removeSessionDir(sessionId);
  }
  res.json({ ok: true });
});

// Recorded responses of a session: replayed verbatim by exported offline builds
app.get('/api/preview/:sessionId/recordings', (req, res) => {
  const session = previewSessions.get(req.params.sessionId);
  if (!session) {
    res.status(404).json({ ok: false, error: 'Sesión de vista previa expirada.' });
    return;
  }
  const recordings: Record<string, RecordedResponse> = {};
  for (const [key, value] of session.recordings) recordings[key] = value;
  res.json({ ok: true, count: session.recordings.size, recordings });
});

app.delete('/api/preview/:sessionId/recordings', (req, res) => {
  const session = previewSessions.get(req.params.sessionId);
  if (session) session.recordings.clear();
  res.json({ ok: true });
});

// Turns "/api/preview/<id>/api/levels?x=1" into the key the exported shim will look up
function recordingKey(method: string, originalUrl: string, sessionId: string): string {
  const stripped = originalUrl.split(`/api/preview/${sessionId}/api`).join('/api');
  return `${method.toUpperCase()} ${stripped}`;
}

function captureJsonResponse(
  session: PreviewSession,
  req: express.Request,
  res: express.Response
): void {
  const originalJson = res.json.bind(res);
  res.json = ((payload: unknown) => {
    try {
      session.recordings.set(recordingKey(req.method, req.originalUrl, session.id), {
        status: res.statusCode || 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        encoding: 'utf8',
        capturedAt: Date.now(),
      });
    } catch {
      // Never let recording break the preview response
    }
    return originalJson(payload);
  }) as express.Response['json'];
}

// Stateful virtual backend API per preview session (/api/preview/:id/api/*)
app.all('/api/preview/:sessionId/api/*', (req, res) => {
  const session = previewSessions.get(req.params.sessionId);
  if (!session) {
    res.status(404).json({ ok: false, error: 'Sesión de vista previa expirada.' });
    return;
  }
  session.lastAccess = Date.now();
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  captureJsonResponse(session, req, res);

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  const subPath = '/' + String((req.params as Record<string, string>)[0] || '').toLowerCase();
  const method = req.method.toUpperCase();

  if (subPath.includes('score') || subPath.includes('leaderboard')) {
    if (method === 'POST' || method === 'PUT') {
      const score = typeof req.body?.score === 'number' ? req.body.score : 0;
      const player = req.body?.player ? String(req.body.player).slice(0, 32) : 'Jugador';
      session.virtualScores.push({ player, score, date: new Date().toISOString() });
      session.virtualScores.sort((a, b) => b.score - a.score);
      session.virtualScores = session.virtualScores.slice(0, 50);
    }
    res.json({
      ok: true,
      offline: session.networkMode === 'offline',
      virtualServer: true,
      bestScore: session.virtualScores[0]?.score ?? 0,
      scores: session.virtualScores,
    });
    return;
  }

  if (subPath.includes('room') || subPath.includes('match') || subPath.includes('lobby')) {
    const existingRooms = (session.virtualKv.get('rooms') as Array<Record<string, unknown>>) || [
      { id: 'VIRTUAL-1', players: 1, host: 'Servidor Virtual', status: 'ready' },
    ];
    if (method === 'POST' || method === 'PUT') {
      const room = {
        id: `VIRTUAL-${existingRooms.length + 1}`,
        players: 1,
        status: 'ready',
        ...(typeof req.body === 'object' && req.body ? req.body : {}),
      };
      existingRooms.push(room);
      session.virtualKv.set('rooms', existingRooms.slice(-10));
      res.json({ ok: true, virtualServer: true, room, rooms: existingRooms });
      return;
    }
    res.json({ ok: true, virtualServer: true, rooms: existingRooms });
    return;
  }

  if (subPath.includes('auth') || subPath.includes('user') || subPath.includes('profile') || subPath.includes('login') || subPath === '/me') {
    res.json({
      ok: true,
      virtualServer: true,
      offline: session.networkMode === 'offline',
      user: { id: 'local-player', name: 'Jugador Local', guest: true, coins: 60 },
    });
    return;
  }

  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    session.virtualKv.set(subPath, req.body ?? {});
    res.json({ ok: true, virtualServer: true, saved: true, endpoint: subPath });
    return;
  }

  res.json({
    ok: true,
    virtualServer: true,
    data: session.virtualKv.get(subPath) ?? null,
    endpoint: subPath,
  });
});

async function resolveSessionFile(
  session: PreviewSession,
  requestedPath: string
): Promise<{ path: string; buf: Buffer } | null> {
  // Also resolve relative to the directory of entryHtmlPath (e.g., public/index.html -> public/style.css)
  const entryDir = path.posix.dirname(session.entryHtmlPath);
  const candidates: string[] = [requestedPath];
  if (entryDir && entryDir !== '.') {
    candidates.push(path.posix.join(entryDir, requestedPath));
  }
  for (const commonRoot of ['public', 'client', 'dist', 'build', 'www', 'static', 'app']) {
    candidates.push(path.posix.join(commonRoot, requestedPath));
  }

  for (const candidate of candidates) {
    if (!session.files.has(candidate)) continue;
    try {
      const buf = await fs.promises.readFile(sessionFilePath(session, candidate));
      return { path: candidate, buf };
    } catch {
      session.files.delete(candidate);
      return null;
    }
  }
  return null;
}

function sessionNeedsCrossOriginIsolation(session: PreviewSession): boolean {
  for (const key of session.files.keys()) {
    const lower = key.toLowerCase();
    if (lower.endsWith('.wasm') || lower.endsWith('.pck') || lower.endsWith('.unityweb')) {
      return true;
    }
  }
  return false;
}

const VIRTUAL_SOCKET_IO_CLIENT_JS = `/* PortForge Virtual Socket.io Client Stub */
(function () {
  if (typeof window.io === 'function') return;
  function createVirtualSocket() {
    var handlers = {};
    var bus = null;
    try {
      if (typeof window.BroadcastChannel === 'function') {
        bus = new window.BroadcastChannel('portforge_virtual_socketio');
        bus.addEventListener('message', function (ev) {
          var d = ev && ev.data;
          if (!d || !d.event) return;
          (handlers[d.event] || []).forEach(function (fn) { try { fn(d.payload); } catch (_e) {} });
        });
      }
    } catch (_e) {}
    var sock = {
      id: 'local-' + Math.random().toString(36).slice(2, 8),
      connected: true,
      disconnected: false,
      on: function (ev, fn) {
        handlers[ev] = handlers[ev] || [];
        handlers[ev].push(fn);
        return sock;
      },
      once: function (ev, fn) {
        var wrap = function (p) { sock.off(ev, wrap); fn(p); };
        return sock.on(ev, wrap);
      },
      off: function (ev, fn) {
        if (!handlers[ev]) return sock;
        handlers[ev] = fn ? handlers[ev].filter(function (f) { return f !== fn; }) : [];
        return sock;
      },
      emit: function (ev, payload, ack) {
        if (bus) bus.postMessage({ event: ev, payload: payload });
        if (typeof ack === 'function') setTimeout(function () { ack({ ok: true, offline: true }); }, 10);
        return sock;
      },
      connect: function () { sock.connected = true; return sock; },
      disconnect: function () { sock.connected = false; sock.disconnected = true; return sock; },
      close: function () { return sock.disconnect(); }
    };
    setTimeout(function () {
      (handlers.connect || []).forEach(function (fn) { try { fn(); } catch (_e) {} });
    }, 15);
    return sock;
  }
  window.io = function () { return createVirtualSocket(); };
  window.io.connect = window.io;
})();
`;

// Serve real game assets over HTTP with MIME types, Range support, conditional COOP/COEP, and injected bridge scripts
app.get('/api/preview/:sessionId/*', async (req, res) => {
  const session = previewSessions.get(req.params.sessionId);
  if (!session) {
    res.status(404).send('Sesión de vista previa no encontrada o expirada.');
    return;
  }
  session.lastAccess = Date.now();

  const wildcard = String((req.params as Record<string, string>)[0] || '');
  let decoded = '';
  try {
    decoded = decodeURIComponent(wildcard);
  } catch {
    res.status(400).send('Ruta inválida.');
    return;
  }

  const sanitized = sanitizeVirtualPath(decoded);
  if (decoded && decoded !== '/' && !sanitized) {
    res.status(403).send('Ruta prohibida.');
    return;
  }
  const safePath = sanitized || session.entryHtmlPath;

  const previewBase = `/api/preview/${session.id}/`;

  // Dynamic virtual scripts injected into the previewed game (works for root or nested entryHtmlPath)
  if (safePath === 'portforge-offline-shim.js' || safePath.endsWith('/portforge-offline-shim.js')) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    res.send(generateOfflineShimJs(`preview_${session.id.slice(0, 8)}`, session.networkMode, previewBase));
    return;
  }

  if (safePath === 'portforge-sdk-bridge.js' || safePath.endsWith('/portforge-sdk-bridge.js')) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    res.send(
      generatePortalBridgeJs(
        {
          portalId: session.portalId,
          gameId: '',
          appId: '',
          injectOfflineShim: session.networkMode !== 'online',
          includeTestStub: true,
          autoMuteOnAd: session.autoMuteOnAd,
          networkMode: session.networkMode,
        },
        session.title
      )
    );
    return;
  }

  // Provide virtual Socket.io client stub if the game loads /socket.io/socket.io.js from a Node server
  if (safePath === 'socket.io/socket.io.js' || safePath.endsWith('/socket.io/socket.io.js')) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    res.send(VIRTUAL_SOCKET_IO_CLIENT_JS);
    return;
  }

  const resolvedFile = await resolveSessionFile(session, safePath);
  if (!resolvedFile) {
    res.status(404).send(`Archivo no encontrado: ${safePath}`);
    return;
  }
  const actualPath = resolvedFile.path;
  const fileBuf = resolvedFile.buf;

  const ext = path.extname(actualPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'no-store');
  if (sessionNeedsCrossOriginIsolation(session)) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
  }

  // Rewrite root-relative asset paths in CSS files so url(/assets/...) and @import "/..." stay inside the session
  if (ext === '.css') {
    res.setHeader('Content-Type', contentType);
    res.send(rewriteCssAssets(fileBuf.toString('utf-8'), previewBase));
    return;
  }

  // Rewrite root-relative ES module imports inside JS/MJS files served by the virtual server
  if (ext === '.js' || ext === '.mjs') {
    const rawJs = fileBuf.toString('utf-8');
    if (rawJs.length < 1_500_000 && /(?:from|import)\s*\(?['"]\/(?!\/|api\/preview\/)/.test(rawJs)) {
      const rewrittenJs = rawJs
        .replace(
          /(\bfrom\s*)(['"])\/(?!\/|api\/preview\/)([^'"]+)\2/g,
          (_match, prefix, quote, rel) => `${prefix}${quote}${previewBase}${rel}${quote}`
        )
        .replace(
          /(\bimport\s*\(\s*)(['"])\/(?!\/|api\/preview\/)([^'"]+)\2/g,
          (_match, prefix, quote, rel) => `${prefix}${quote}${previewBase}${rel}${quote}`
        );
      res.setHeader('Content-Type', contentType);
      res.send(rewrittenJs);
      return;
    }
  }

  // Inject runtime shim & portal SDK bridge and rewrite root-relative HTML paths (/style.css, /app.js, <base href="/">, etc.)
  if (actualPath === session.entryHtmlPath && (ext === '.html' || ext === '.htm')) {
    const rawHtml = fileBuf.toString('utf-8');
    // Same rules for preview and exported builds: srcset, inline styles, <style> blocks,
    // <base href> and url() are all rewritten, not just plain src/href attributes.
    const rewrittenHtml = rewriteHtmlAssets(rawHtml, previewBase);
    const tags = [
      `  <script src="${previewBase}portforge-offline-shim.js"></script>`,
      `  <script src="${previewBase}portforge-sdk-bridge.js"></script>`,
    ].join('\n');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(injectIntoHtmlHead(rewrittenHtml, tags));
    return;
  }

  // Range support for streaming audio/video
  const range = req.headers.range;
  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (match) {
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? parseInt(match[2], 10) : fileBuf.byteLength - 1;
      if (start >= 0 && end < fileBuf.byteLength && start <= end) {
        res.status(206);
        res.setHeader('Content-Type', contentType);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Range', `bytes ${start}-${end}/${fileBuf.byteLength}`);
        res.setHeader('Content-Length', String(end - start + 1));
        res.end(fileBuf.subarray(start, end + 1));
        return;
      }
    }
  }

  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Length', String(fileBuf.byteLength));
  res.end(fileBuf);
});

// Guarantee /api/* errors always respond with JSON (never Express HTML error pages)
app.use('/api', (err: { status?: number; type?: string; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = err?.type === 'entity.too.large' ? 413 : Number(err?.status) || 500;
  const message =
    err?.type === 'entity.too.large'
      ? 'El lote de archivos supera el límite permitido por solicitud.'
      : err?.message || 'Error interno en el servidor virtual.';
  res.status(status).json({ ok: false, error: message });
});

async function start() {
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.resolve(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PortForge server listening on http://localhost:${PORT}`);
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
