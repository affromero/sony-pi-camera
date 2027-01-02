import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const TIMELAPSE_SCRIPT = fileURLToPath(new URL('../../timelapse.py', import.meta.url));
const BADGE_RE = /^\d{8}-\d{6}-[0-9a-f]{8}-(scheduled|sunrise|sunset|sun|fixed)(?:-framed(?:-\d+){0,3})?\.[A-Za-z0-9]+$/;
const RASTER_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const TIMELAPSE_IDS = new Set(['sunrise', 'sunset', 'sun', 'all']);
const EXPORT_FPS = new Map([
  ['0.5', 0.5],
  ['1', 1],
  ['3', 3],
  ['5', 5],
  ['10', 10],
]);
const THUMB_MAX_DIM = 360;
const DISPLAY_MAX_DIM = 2048;
const MAX_RENDER_CONCURRENCY = 4;
const MAX_THUMB_MEMORY_ENTRIES = 256;
const RECEIVE_TIMEOUT_MS = 45_000;

export function cacheKey(name) {
  return createHash('sha256').update(name, 'utf8').digest('hex') + '.jpg';
}

export function parseByteRange(header, size) {
  if (!header) return { kind: 'full' };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return { kind: 'full' };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { kind: 'invalid' };
  if (size === 0) return { kind: 'invalid' };
  let start;
  let end;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'invalid' };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { kind: 'invalid' };
    if (start >= size || start > end) return { kind: 'invalid' };
    end = Math.min(end, size - 1);
  }
  return { kind: 'partial', start, end };
}

function cleanDownloadName(name) {
  const filename = name.split('/').at(-1);
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? `${filename.slice(0, dot)}-no-traffic.jpg` : `${filename}-no-traffic.jpg`;
}

function contentDisposition(inline, name) {
  const filename = name.split('/').at(-1);
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (char) =>
    '%' + char.charCodeAt(0).toString(16).toUpperCase());
  return `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`;
}

async function resolveSafeFile(rootDir, relativeName) {
  if (!rootDir || !relativeName) return null;
  const parts = relativeName.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))) return null;
  let realRoot;
  try {
    realRoot = await realpath(rootDir);
  } catch {
    return null;
  }
  const candidate = resolve(realRoot, relativeName);
  if (candidate !== realRoot && !candidate.startsWith(realRoot + '/')) return null;
  let realTarget;
  try {
    realTarget = await realpath(candidate);
  } catch {
    return null;
  }
  if (realTarget !== candidate) return null;
  return realTarget;
}

export function createArchive({
  photosDir,
  cacheDir,
  timelapseDir,
  pythonBin = process.env.TIMELAPSE_PYTHON || '',
  ffmpegBin = process.env.TIMELAPSE_FFMPEG || 'ffmpeg',
  syncCommand = '',
} = {}) {
  if (syncCommand && !isAbsolute(syncCommand)) {
    throw new Error('PHOTO_SYNC_COMMAND must be an absolute path');
  }
  const inFlight = new Map();
  const thumbMemory = new Map();
  let receiving = null;
  let nextReceive = null;
  let activeRenders = 0;
  const renderQueue = [];

  async function withRenderSlot(fn) {
    if (activeRenders >= MAX_RENDER_CONCURRENCY) {
      await new Promise((resolveSlot) => renderQueue.push(resolveSlot));
    }
    activeRenders++;
    try {
      return await fn();
    } finally {
      activeRenders--;
      const next = renderQueue.shift();
      if (next) next();
    }
  }

  async function renderDerivative(sourcePath, targetPath, maxDim) {
    await mkdir(resolve(targetPath, '..'), { recursive: true });
    if (pythonBin) {
      await execFileAsync(
        pythonBin,
        [TIMELAPSE_SCRIPT, '--render-cache', sourcePath, targetPath, String(maxDim)],
        { timeout: 60_000 },
      );
      return;
    }
    if (process.platform === 'darwin') {
      const tmpPath = join(
        resolve(targetPath, '..'),
        `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.jpg`,
      );
      try {
        await execFileAsync(
          '/usr/bin/sips',
          ['-s', 'format', 'jpeg', '-s', 'formatOptions', maxDim <= THUMB_MAX_DIM ? '74' : '86', '-Z', String(maxDim), sourcePath, '--out', tmpPath],
          { timeout: 60_000 },
        );
        await rename(tmpPath, targetPath);
      } finally {
        await unlink(tmpPath).catch(() => {});
      }
      return;
    }
    await execFileAsync(
      'python3',
      [TIMELAPSE_SCRIPT, '--render-cache', sourcePath, targetPath, String(maxDim)],
      { timeout: 60_000 },
    );
  }

  async function ensureCached(kind, name, sourcePath, sourceStat, maxDim) {
    if (!cacheDir) return null;
    const targetPath = join(cacheDir, kind, cacheKey(name));
    try {
      const cachedStat = await lstat(targetPath);
      if (cachedStat.isFile() && cachedStat.size > 0 && cachedStat.mtimeMs >= sourceStat.mtimeMs) {
        return targetPath;
      }
    } catch {
      // Cache miss; generate below.
    }
    const flightKey = `${kind}:${name}`;
    let pending = inFlight.get(flightKey);
    if (!pending) {
      pending = withRenderSlot(async () => {
        await renderDerivative(sourcePath, targetPath, maxDim);
        return targetPath;
      }).finally(() => {
        inFlight.delete(flightKey);
      });
      inFlight.set(flightKey, pending);
    }
    return pending;
  }

  async function openRegular(filePath) {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    let handle;
    try {
      handle = await open(filePath, flags);
      const info = await handle.stat();
      if (!info.isFile()) {
        await handle.close();
        return null;
      }
      return { handle, info };
    } catch {
      await handle?.close().catch(() => {});
      return null;
    }
  }

  async function list() {
    if (!photosDir) return null;
    let realRoot;
    try {
      realRoot = await realpath(photosDir);
    } catch {
      return [];
    }
    let cleanKeys = new Set();
    if (cacheDir) {
      try {
        const cleanEntries = await readdir(join(cacheDir, 'clean'));
        cleanKeys = new Set(cleanEntries.filter((item) => item.endsWith('.jpg') && !item.startsWith('.')));
      } catch {
        cleanKeys = new Set();
      }
    }
    const entries = [];
    async function walk(directory, prefix) {
      let dirents;
      try {
        dirents = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const dirent of dirents) {
        if (dirent.name.startsWith('.') || dirent.isSymbolicLink()) continue;
        const full = join(directory, dirent.name);
        if (dirent.isDirectory()) {
          await walk(full, prefix + dirent.name + '/');
          continue;
        }
        if (!dirent.isFile()) continue;
        let info;
        try {
          info = await lstat(full);
        } catch {
          continue;
        }
        if (!info.isFile()) continue;
        const badge = BADGE_RE.exec(dirent.name);
        const relName = prefix + dirent.name;
        entries.push({
          name: relName,
          saved: info.mtimeMs / 1000,
          bytes: info.size,
          scheduled: badge ? badge[1] : false,
          hasClean: cleanKeys.has(cacheKey(relName)),
        });
      }
    }
    await walk(realRoot, '');
    return entries.sort((a, b) => b.saved - a.saved);
  }

  async function runSyncCommand() {
    try {
      await execFileAsync(syncCommand, [], { timeout: RECEIVE_TIMEOUT_MS });
      return true;
    } catch (error) {
      console.error(`Photo sync failed: ${error.message}`);
      return false;
    }
  }

  // Copies the photos the camera host has now. False if that did not work.
  // A copy in progress may have missed the latest change. Everyone who asks
  // while it runs shares one more copy.
  function receive() {
    if (!syncCommand) return Promise.resolve(false);
    if (receiving) {
      nextReceive ??= receiving.then(() => {
        nextReceive = null;
        return receive();
      });
      return nextReceive;
    }
    receiving = runSyncCommand().finally(() => { receiving = null; });
    return receiving;
  }

  async function thumbnail(name) {
    const sourcePath = await resolveSafeFile(photosDir, name);
    if (!sourcePath) return null;
    if (!RASTER_EXTS.has(extname(sourcePath).toLowerCase())) return null;
    let sourceStat;
    try {
      sourceStat = await lstat(sourcePath);
    } catch {
      return null;
    }
    if (!sourceStat.isFile()) return null;
    try {
      const cached = await ensureCached('thumbs', name, sourcePath, sourceStat, THUMB_MAX_DIM);
      if (!cached) return null;
      const cachedStat = await lstat(cached);
      const memKey = `${cacheKey(name)}:${cachedStat.mtimeMs}:${cachedStat.size}`;
      const hit = thumbMemory.get(memKey);
      if (hit) {
        thumbMemory.delete(memKey);
        thumbMemory.set(memKey, hit);
        return hit;
      }
      const bytes = await readFile(cached);
      thumbMemory.set(memKey, bytes);
      if (thumbMemory.size > MAX_THUMB_MEMORY_ENTRIES) {
        thumbMemory.delete(thumbMemory.keys().next().value);
      }
      return bytes;
    } catch {
      return null;
    }
  }

  async function streamFile(filePath, response, headers, range) {
    const opened = await openRegular(filePath);
    if (!opened) return 404;
    const { handle, info } = opened;
    let stream;
    try {
      const start = range ? range.start : 0;
      const end = range ? range.end : Math.max(0, info.size - 1);
      const length = info.size === 0 ? 0 : end - start + 1;
      for (const [key, value] of Object.entries(headers)) response.setHeader(key, value);
      response.setHeader('Content-Length', String(length));
      response.writeHead(range ? 206 : 200);
      if (length === 0) {
        response.end();
        await handle.close();
        return range ? 206 : 200;
      }
      stream = handle.createReadStream({ start, end, autoClose: true });
      const abort = () => stream.destroy();
      response.once('close', abort);
      try {
        await pipeline(stream, response);
      } catch (error) {
        if (error?.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error;
      } finally {
        response.off('close', abort);
      }
      return range ? 206 : 200;
    } catch {
      stream?.destroy();
      await handle.close().catch(() => {});
      return response.headersSent ? 200 : 503;
    }
  }

  async function resolveCleanPlate(name) {
    if (!cacheDir) return null;
    const rawPath = await resolveSafeFile(photosDir, name);
    if (!rawPath) return null;
    const cleanPath = join(cacheDir, 'clean', cacheKey(name));
    let cleanStat;
    try {
      cleanStat = await lstat(cleanPath);
    } catch {
      return null;
    }
    if (!cleanStat.isFile() || cleanStat.size === 0) return null;
    return { path: cleanPath, stat: cleanStat };
  }

  async function display(name, response, { clean = false } = {}) {
    if (clean) {
      const cleanPlate = await resolveCleanPlate(name);
      if (!cleanPlate) return 404;
      let targetPath = cleanPlate.path;
      try {
        const cached = await ensureCached('clean-display', name, cleanPlate.path, cleanPlate.stat, DISPLAY_MAX_DIM);
        if (cached) targetPath = cached;
      } catch {
        targetPath = cleanPlate.path;
      }
      return streamFile(targetPath, response, {
        'Content-Type': 'image/jpeg',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Disposition': contentDisposition(true, cleanDownloadName(name)),
      });
    }
    const sourcePath = await resolveSafeFile(photosDir, name);
    if (!sourcePath) return null;
    const ext = extname(sourcePath).toLowerCase();
    if (!RASTER_EXTS.has(ext)) return 415;
    let sourceStat;
    try {
      sourceStat = await lstat(sourcePath);
    } catch {
      return null;
    }
    if (!sourceStat.isFile()) return null;
    let targetPath = sourcePath;
    if (cacheDir) {
      try {
        const cached = await ensureCached('display', name, sourcePath, sourceStat, DISPLAY_MAX_DIM);
        if (cached) targetPath = cached;
      } catch {
        // Fall back to upstream if local derivative generation fails.
        return null;
      }
    }
    const contentType = targetPath === sourcePath && ext === '.png'
      ? 'image/png'
      : targetPath === sourcePath && ext === '.webp'
        ? 'image/webp'
        : 'image/jpeg';
    return streamFile(targetPath, response, {
      'Content-Type': contentType,
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Disposition': contentDisposition(true, name),
    });
  }

  async function download(name, response, { clean = false } = {}) {
    if (clean) {
      const cleanPlate = await resolveCleanPlate(name);
      if (!cleanPlate) return 404;
      return streamFile(cleanPlate.path, response, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': contentDisposition(false, cleanDownloadName(name)),
      });
    }
    const sourcePath = await resolveSafeFile(photosDir, name);
    if (!sourcePath) return null;
    return streamFile(sourcePath, response, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': contentDisposition(false, name),
    });
  }

  async function depth(name, { clean = false } = {}) {
    if (!cacheDir) return null;
    const sourcePath = await resolveSafeFile(photosDir, name);
    if (!sourcePath) return null;
    const depthPath = join(cacheDir, clean ? 'clean-depth' : 'depth', cacheKey(name));
    const opened = await openRegular(depthPath);
    if (!opened) return null;
    try {
      return await opened.handle.readFile();
    } catch {
      return null;
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }

  async function remove(name) {
    const sourcePath = await resolveSafeFile(photosDir, name);
    if (sourcePath) await unlink(sourcePath).catch(() => {});
    if (cacheDir) {
      const key = cacheKey(name);
      for (const memKey of thumbMemory.keys()) {
        if (memKey.startsWith(key + ':')) thumbMemory.delete(memKey);
      }
      await unlink(join(cacheDir, 'thumbs', key)).catch(() => {});
      await unlink(join(cacheDir, 'display', key)).catch(() => {});
      await unlink(join(cacheDir, 'depth', key)).catch(() => {});
      await unlink(join(cacheDir, 'clean', key)).catch(() => {});
      await unlink(join(cacheDir, 'clean-display', key)).catch(() => {});
      await unlink(join(cacheDir, 'clean-depth', key)).catch(() => {});
    }
  }

  async function webPlaybackSize(relativeName) {
    const webPath = await resolveSafeFile(timelapseDir, relativeName);
    if (!webPath) return null;
    try {
      const info = await lstat(webPath);
      return info.isFile() && info.size > 0 ? info.size : null;
    } catch {
      return null;
    }
  }

  async function loadVariantStreams(manifestFile, mp4Suffix, { isFlow = false } = {}) {
    const byId = new Map();
    if (!timelapseDir) return byId;
    let data;
    try {
      data = JSON.parse(await readFile(join(timelapseDir, manifestFile), 'utf8'));
    } catch {
      return byId;
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.streams)) {
      return byId;
    }
    for (const item of data.streams) {
      if (!item || !TIMELAPSE_IDS.has(item.id)) continue;
      const variantPath = await resolveSafeFile(timelapseDir, `${item.id}${mp4Suffix}.mp4`);
      if (!variantPath) continue;
      const webBytes = isFlow ? null : await webPlaybackSize(`${item.id}${mp4Suffix}-web.mp4`);
      const base = {
        frames: Number.isInteger(item.frames) ? item.frames : 0,
        fps: Number.isFinite(item.fps) && item.fps > 0 ? item.fps : (isFlow ? 24 : 4),
        width: Number.isInteger(item.width) && item.width > 0 ? item.width : null,
        height: Number.isInteger(item.height) && item.height > 0 ? item.height : null,
        duration: Number.isFinite(item.duration) ? item.duration : 0,
        bytes: webBytes ?? (Number.isInteger(item.bytes) ? item.bytes : 0),
        from: Number.isInteger(item.from) ? item.from : null,
        to: Number.isInteger(item.to) ? item.to : null,
        timestamps: Array.isArray(item.timestamps)
          ? item.timestamps.filter((value) => Number.isInteger(value))
          : [],
        fingerprint: typeof item.fingerprint === 'string' ? item.fingerprint : '',
        model: typeof item.model === 'string' ? item.model : '',
      };
      if (isFlow) {
        base.photos = Number.isInteger(item.photos) && item.photos > 0 ? item.photos : 0;
        base.transitionFrames = Number.isInteger(item.transitionFrames) && item.transitionFrames > 0
          ? item.transitionFrames
          : 16;
      }
      byId.set(item.id, base);
    }
    return byId;
  }

  async function timelapseManifest() {
    if (!timelapseDir) return { updatedAt: null, streams: [] };
    let data;
    try {
      data = JSON.parse(await readFile(join(timelapseDir, 'manifest.json'), 'utf8'));
    } catch {
      return { updatedAt: null, streams: [] };
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.streams)) {
      return { updatedAt: null, streams: [] };
    }
    const [cleanById, flowById, flowCleanById] = await Promise.all([
      loadVariantStreams('clean-manifest.json', '-clean'),
      loadVariantStreams('flow-manifest.json', '-flow', { isFlow: true }),
      loadVariantStreams('flow-clean-manifest.json', '-flow-clean', { isFlow: true }),
    ]);
    const streams = [];
    for (const item of data.streams) {
      if (!item || !TIMELAPSE_IDS.has(item.id)) continue;
      const videoPath = await resolveSafeFile(timelapseDir, `${item.id}.mp4`);
      if (!videoPath) continue;
      const webBytes = await webPlaybackSize(`${item.id}-web.mp4`);
      const posterPath = await resolveSafeFile(timelapseDir, `${item.id}.jpg`);
      const clean = cleanById.get(item.id) ?? null;
      const flow = flowById.get(item.id) ?? null;
      const flowClean = flowCleanById.get(item.id) ?? null;
      streams.push({
        id: item.id,
        label: typeof item.label === 'string' ? item.label : item.id,
        frames: Number.isInteger(item.frames) ? item.frames : 0,
        fps: Number.isFinite(item.fps) && item.fps > 0 ? item.fps : 4,
        width: Number.isInteger(item.width) && item.width > 0 ? item.width : null,
        height: Number.isInteger(item.height) && item.height > 0 ? item.height : null,
        duration: Number.isFinite(item.duration) ? item.duration : 0,
        bytes: webBytes ?? (Number.isInteger(item.bytes) ? item.bytes : 0),
        from: Number.isInteger(item.from) ? item.from : null,
        to: Number.isInteger(item.to) ? item.to : null,
        timestamps: Array.isArray(item.timestamps)
          ? item.timestamps.filter((value) => Number.isInteger(value))
          : [],
        fingerprint: typeof item.fingerprint === 'string' ? item.fingerprint : '',
        poster: Boolean(posterPath),
        ...(clean ? { clean } : {}),
        ...(flow ? { flow } : {}),
        ...(flowClean ? { flowClean } : {}),
      });
    }
    return {
      updatedAt: Number.isInteger(data.updatedAt) ? data.updatedAt : null,
      streams,
    };
  }

  async function retimeTimelapse(sourcePath, fpsNum) {
    const tmpPath = join(
      tmpdir(),
      `sony-timelapse-${process.pid}-${randomUUID()}.mp4`,
    );
    const expr = `setts=pts=round(N/(${fpsNum}*TB)):dts=round(N/(${fpsNum}*TB)):duration=round(1/(${fpsNum}*TB))`;
    try {
      await withRenderSlot(() => execFileAsync(
        ffmpegBin,
        [
          '-y',
          '-v', 'error',
          '-i', sourcePath,
          '-c:v', 'copy',
          '-video_track_timescale', '60000',
          '-bsf:v', expr,
          '-movflags', '+faststart',
          tmpPath,
        ],
        { timeout: 60_000 },
      ));
      return tmpPath;
    } catch (error) {
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
  }

  async function streamTimelapse(id, request, response, { attachment = false, fps = null, variant = 'raw' } = {}) {
    if (!TIMELAPSE_IDS.has(id) || !timelapseDir) return 404;
    const suffixMap = {
      raw: '',
      clean: '-clean',
      flow: '-flow',
      'flow-clean': '-flow-clean',
    };
    if (!Object.hasOwn(suffixMap, variant)) return 400;
    const isFlow = variant === 'flow' || variant === 'flow-clean';
    const variantSuffix = suffixMap[variant];
    const webPath = !attachment && !isFlow
      ? await resolveSafeFile(timelapseDir, `${id}${variantSuffix}-web.mp4`)
      : null;
    const videoPath = webPath ?? await resolveSafeFile(timelapseDir, `${id}${variantSuffix}.mp4`);
    if (!videoPath) return 404;
    const fpsKey = fps === null || fps === undefined || fps === '' ? null : String(fps);
    if (isFlow && fpsKey !== null) return 400;
    let sourcePath = videoPath;
    let tempExport = null;
    if (!isFlow && attachment && fpsKey !== null) {
      const targetFps = EXPORT_FPS.get(fpsKey);
      if (!targetFps) return 400;
      const manifest = await timelapseManifest();
      const entry = manifest.streams.find((item) => item.id === id);
      const nativeFps = variant === 'clean'
        ? (entry?.clean?.fps > 0 ? entry.clean.fps : 4)
        : (entry?.fps > 0 ? entry.fps : 4);
      if (Math.abs(targetFps - nativeFps) > 1e-6) {
        try {
          tempExport = await retimeTimelapse(videoPath, targetFps);
          sourcePath = tempExport;
        } catch {
          return 503;
        }
      }
    }
    try {
      const opened = await openRegular(sourcePath);
      if (!opened) return 404;
      const { handle, info } = opened;
      const size = info.size;
      const parsed = parseByteRange(request.headers.range, size);
      if (parsed.kind === 'invalid') {
        await handle.close();
        response.writeHead(416, {
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes */${size}`,
        });
        response.end();
        return 416;
      }
      const isPartial = parsed.kind === 'partial';
      const start = isPartial ? parsed.start : 0;
      const end = isPartial ? parsed.end : Math.max(0, size - 1);
      const length = size === 0 ? 0 : end - start + 1;
      response.setHeader('Content-Type', 'video/mp4');
      response.setHeader('Accept-Ranges', 'bytes');
      response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      response.setHeader('Content-Length', String(length));
      if (attachment) {
        const fpsSuffix = !isFlow && fpsKey ? `-${fpsKey}fps` : '';
        response.setHeader(
          'Content-Disposition',
          `attachment; filename="timelapse-${id}${variantSuffix}${fpsSuffix}.mp4"`,
        );
      }
      if (isPartial) {
        response.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      }
      const status = isPartial ? 206 : 200;
      response.writeHead(status);
      if (request.method === 'HEAD' || length === 0) {
        response.end();
        await handle.close();
        return status;
      }
      const stream = handle.createReadStream({ start, end, autoClose: true });
      const abort = () => stream.destroy();
      response.once('close', abort);
      try {
        await pipeline(stream, response);
      } catch (error) {
        if (error?.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
          stream.destroy();
          await handle.close().catch(() => {});
        }
      } finally {
        response.off('close', abort);
      }
      return status;
    } finally {
      if (tempExport) await unlink(tempExport).catch(() => {});
    }
  }

  async function timelapsePoster(id, response) {
    if (!TIMELAPSE_IDS.has(id) || !timelapseDir) return 404;
    const posterPath = await resolveSafeFile(timelapseDir, `${id}.jpg`);
    if (!posterPath) return 404;
    return streamFile(posterPath, response, {
      'Content-Type': 'image/jpeg',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
  }

  return {
    hasPhotos: Boolean(photosDir),
    hasTimelapse: Boolean(timelapseDir),
    list,
    receive,
    thumbnail,
    depth,
    display,
    download,
    remove,
    timelapseManifest,
    streamTimelapse,
    timelapsePoster,
  };
}
