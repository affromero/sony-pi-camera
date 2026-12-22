import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';

const ARRIVAL_WAIT_MS = 20_000;

function resolveUpstream(upstream, port) {
  if (!upstream) return `http://127.0.0.1:${port}`;
  const parsed = new URL(upstream);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Invalid camera upstream URL');
  }
  return parsed.origin;
}

export function createCamera({ port, cameraToken, upstream: upstreamUrl, archive }) {
  const upstream = resolveUpstream(upstreamUrl, port);
  let frame;
  let pendingFrame;
  let refreshedAt = -Infinity;
  let nextCapture = 0;
  let downloads = 0;
  let mergeUpstreamUntil = 0;
  let arriving = null;

  function request(path, signal, body) {
    return fetch(upstream + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'X-Camera-Token': cameraToken,
        ...(body === undefined ? {} : { Origin: upstream, 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal,
    });
  }

  async function preview(previous) {
    if (frame && frame !== previous && performance.now() - refreshedAt < 500) return frame;
    pendingFrame ??= refresh();
    return pendingFrame;
  }

  async function refresh() {
    const wait = nextCapture - performance.now();
    if (wait > 0) await delay(wait);
    nextCapture = performance.now() + 100;
    try {
      const result = await request('/api/preview', AbortSignal.timeout(20000));
      if (!result.ok || result.headers.get('content-type') !== 'image/jpeg' ||
          result.headers.get('x-preview-backend') !== 'rust') {
        await result.body?.cancel();
        frame = null;
      } else {
        frame = Buffer.from(await result.arrayBuffer());
      }
      return frame;
    } catch {
      frame = null;
      return null;
    } finally {
      refreshedAt = performance.now();
      if (!frame) nextCapture = refreshedAt + 250;
      pendingFrame = undefined;
    }
  }

  async function mergedPhotos() {
    // A photo that was just taken is on its way. The list shows it too.
    if (arriving) await Promise.race([arriving, delay(ARRIVAL_WAIT_MS, undefined, { ref: false })]);
    const local = await archive.list();
    if (Date.now() > mergeUpstreamUntil) return local;
    try {
      const result = await request('/api/photos?details=1', AbortSignal.timeout(3000));
      if (!result.ok) {
        await result.body?.cancel();
        return local;
      }
      const remote = await result.json();
      if (!Array.isArray(remote)) return local;
      const byName = new Map(local.map((entry) => [entry.name, entry]));
      for (const entry of remote) {
        if (entry && typeof entry.name === 'string' && !byName.has(entry.name)) {
          byName.set(entry.name, entry);
        }
      }
      return [...byName.values()].sort((a, b) => (b.saved ?? 0) - (a.saved ?? 0));
    } catch {
      return local;
    }
  }

  function fetchNewPhoto() {
    if (!archive?.hasPhotos) return;
    const arrival = archive.receive().then((copied) => {
      // Without a copy, the list also asks the camera host.
      if (!copied) mergeUpstreamUntil = Date.now() + 180_000;
      if (arriving === arrival) arriving = null;
    });
    arriving = arrival;
  }

  async function removePhoto(name) {
    await archive.remove(name);
    // A copy that was already running may have brought the photo back.
    void archive.receive();
  }

  async function json(path, body) {
    if (archive?.hasPhotos && body === undefined && path === '/api/photos?details=1') {
      return { status: 200, data: await mergedPhotos() };
    }
    const result = await request(path, AbortSignal.timeout(120000), body);
    if (result.ok) {
      const data = await result.json();
      if (path === '/api/capture') fetchNewPhoto();
      if (archive?.hasPhotos && path === '/api/delete' && typeof body?.name === 'string') {
        const safe = photoName(encodeURIComponent(body.name));
        if (safe) await removePhoto(safe);
      }
      return { status: result.status, data };
    }
    await result.body?.cancel();
    return { status: result.status, data: { error: result.status === 409 ? 'Camera busy.' : 'Camera request failed.' } };
  }

  async function download(name, response, inline = false, clean = false) {
    if (archive?.hasPhotos) {
      const localStatus = inline
        ? await archive.display(name, response, { clean })
        : await archive.download(name, response, { clean });
      if (localStatus !== null) return localStatus;
    }
    if (clean) return 404;
    if (downloads >= 2) return 429;
    downloads++;
    const disconnect = new AbortController();
    const cancel = () => disconnect.abort();
    response.once('close', cancel);
    try {
      const path = '/api/photos/' + encodeURIComponent(name) + (inline ? '?display=1' : '');
      const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(300000)]);
      const result = await request(path, signal);
      if (!result.ok || !result.body) {
        await result.body?.cancel();
        return 404;
      }
      const type = result.headers.get('content-type');
      if (inline && !['image/jpeg', 'image/png', 'image/webp'].includes(type)) {
        await result.body.cancel();
        return 415;
      }
      const filename = name.split('/').at(-1);
      const encoded = encodeURIComponent(filename).replace(/['()*]/g, (char) =>
        '%' + char.charCodeAt(0).toString(16).toUpperCase());
      response.setHeader('Content-Type', inline ? type : 'application/octet-stream');
      if (inline) response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      response.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`);
      const length = result.headers.get('content-length');
      if (length !== null) response.setHeader('Content-Length', length);
      await pipeline(Readable.fromWeb(result.body), response);
      return 200;
    } finally {
      response.off('close', cancel);
      downloads--;
    }
  }

  async function thumbnail(name) {
    if (archive?.hasPhotos) {
      const local = await archive.thumbnail(name);
      if (local) return local;
    }
    const result = await request('/api/thumbnail/' + encodeURIComponent(name), AbortSignal.timeout(30000));
    if (!result.ok || result.headers.get('content-type') !== 'image/jpeg') {
      await result.body?.cancel();
      return null;
    }
    return Buffer.from(await result.arrayBuffer());
  }

  async function cameraControl(path, response, body) {
    if (archive?.hasPhotos && body === undefined) {
      if (path === '/api/photos?details=1' || path === '/api/photos') {
        const entries = await mergedPhotos();
        const payload = Buffer.from(JSON.stringify(
          path === '/api/photos' ? entries.map((entry) => entry.name) : entries,
        ));
        response.setHeader('Content-Type', 'application/json');
        response.setHeader('Content-Length', String(payload.length));
        response.writeHead(200);
        response.end(payload);
        return 200;
      }
      if (path.startsWith('/api/thumbnail/')) {
        const name = photoName(path.slice('/api/thumbnail/'.length));
        if (name) {
          const jpeg = await archive.thumbnail(name);
          if (jpeg) {
            response.setHeader('Content-Type', 'image/jpeg');
            response.setHeader('Content-Length', String(jpeg.length));
            response.writeHead(200);
            response.end(jpeg);
            return 200;
          }
        }
      }
    }
    const disconnect = new AbortController();
    const cancel = () => disconnect.abort();
    response.once('close', cancel);
    try {
      const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(120000)]);
      const result = await request(path, signal, body);
      const type = result.headers.get('content-type');
      if (!result.body || !['application/json', 'image/jpeg'].includes(type)) {
        await result.body?.cancel();
        return 502;
      }
      if (result.status === 200 && path === '/api/capture') {
        fetchNewPhoto();
      }
      if (archive?.hasPhotos && result.status === 200 && path === '/api/delete' && typeof body?.name === 'string') {
        const safe = photoName(encodeURIComponent(body.name));
        if (safe) await removePhoto(safe);
      }
      for (const name of ['content-type', 'content-length', 'x-preview-backend',
        'x-magnification', 'x-magnifier-x', 'x-magnifier-y']) {
        const value = result.headers.get(name);
        if (value !== null) response.setHeader(name, value);
      }
      response.writeHead(result.status);
      await pipeline(Readable.fromWeb(result.body), response);
      return 200;
    } finally {
      response.off('close', cancel);
    }
  }

  async function timelapseManifest() {
    if (!archive?.hasTimelapse) return { updatedAt: null, streams: [] };
    return archive.timelapseManifest();
  }

  async function streamTimelapse(id, request, response, options) {
    if (!archive?.hasTimelapse) return 404;
    return archive.streamTimelapse(id, request, response, options);
  }

  async function timelapsePoster(id, response) {
    if (!archive?.hasTimelapse) return 404;
    return archive.timelapsePoster(id, response);
  }

  async function depth(name, clean = false) {
    if (archive?.hasPhotos) return archive.depth(name, { clean });
    return null;
  }

  return {
    preview,
    download,
    json,
    thumbnail,
    depth,
    cameraControl,
    timelapseManifest,
    streamTimelapse,
    timelapsePoster,
  };
}

export function photoName(encoded) {
  try {
    const name = decodeURIComponent(encoded);
    if (/[\u0000-\u001f\u007f\\]/u.test(name)) return null;
    return name.split('/').every((part) => part && !part.startsWith('.')) ? name : null;
  } catch {
    return null;
  }
}
