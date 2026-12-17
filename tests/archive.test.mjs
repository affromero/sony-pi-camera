import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { BlockList } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cacheKey, createArchive, parseByteRange } from '../camera/sidedoor/web/archive.mjs';
import { createCamera } from '../camera/sidedoor/web/camera.mjs';
import { createRelay } from '../camera/sidedoor/web/relay.mjs';
import { createViewer, initializeAdmin } from '../camera/sidedoor/web/server.mjs';

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

function call(port, path, { method = 'GET', host = 'livecamera.local', cookie, extraHeaders, body, site } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers = { Host: host, ...extraHeaders };
    if (cookie) headers.Cookie = cookie;
    if (method === 'POST') {
      Object.assign(headers, {
        Origin: site ?? `http://${host}`,
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
      });
    }
    const outgoing = request({ host: '127.0.0.1', port, path, method, headers }, async (result) => {
      const chunks = [];
      for await (const chunk of result) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const data = result.headers['content-type']?.startsWith('application/json') && bytes.length
        ? JSON.parse(bytes)
        : bytes;
      const sid = result.headers['set-cookie']?.[0]?.split(';')[0];
      resolve({ status: result.statusCode, data, headers: result.headers, cookie: sid });
    });
    outgoing.on('error', reject);
    outgoing.end(payload);
  });
}

test('parseByteRange handles full, partial, suffix, clamped, and invalid ranges', () => {
  assert.deepEqual(parseByteRange(undefined, 100), { kind: 'full' });
  assert.deepEqual(parseByteRange('bytes=0-1', 100), { kind: 'partial', start: 0, end: 1 });
  assert.deepEqual(parseByteRange('bytes=90-500', 100), { kind: 'partial', start: 90, end: 99 });
  assert.deepEqual(parseByteRange('bytes=95-', 100), { kind: 'partial', start: 95, end: 99 });
  assert.deepEqual(parseByteRange('bytes=-10', 100), { kind: 'partial', start: 90, end: 99 });
  assert.deepEqual(parseByteRange('bytes=100-105', 100), { kind: 'invalid' });
  assert.deepEqual(parseByteRange('bytes=50-10', 100), { kind: 'invalid' });
  assert.deepEqual(parseByteRange('bytes=-', 100), { kind: 'invalid' });
  assert.deepEqual(parseByteRange('bytes=-0', 100), { kind: 'invalid' });
  assert.deepEqual(parseByteRange('bytes=0-1, 2-3', 100), { kind: 'full' });
});

test('LAN viewer runs without access.json and serves cached photos and range-seekable timelapses', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sony-camera-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const photosDir = join(root, 'photos');
  const cacheDir = join(root, 'cache');
  const timelapseDir = join(root, 'timelapse');
  await mkdir(join(cacheDir, 'thumbs'), { recursive: true });
  await mkdir(join(cacheDir, 'display'), { recursive: true });
  await mkdir(join(cacheDir, 'depth'), { recursive: true });
  await mkdir(photosDir, { recursive: true });
  await mkdir(timelapseDir, { recursive: true });

  const photoName = '20261214-214947-57e160b9-sunset.jpg';
  const sunPhotoName = '20261214-135012-1234abcd-sun.jpg';
  const photoPath = join(photosDir, photoName);
  await writeFile(photoPath, 'full-resolution-original');
  await writeFile(join(photosDir, sunPhotoName), 'sun-angle-original');
  await writeFile(join(photosDir, 'unsafe.svg'), '<svg/>');
  await writeFile(join(photosDir, '.hidden.jpg'), 'secret');
  const outside = join(root, 'outside.jpg');
  await writeFile(outside, 'escape');
  await symlink(outside, join(photosDir, 'link.jpg'));

  const past = new Date('2026-12-14T21:49:47Z');
  await utimes(photoPath, past, past);
  const key = cacheKey(photoName);
  await writeFile(join(cacheDir, 'thumbs', key), 'cached-thumb');
  await writeFile(join(cacheDir, 'display', key), 'cached-display');
  await writeFile(join(cacheDir, 'depth', key), 'cached-depth');

  const mp4Bytes = Buffer.from('0123456789abcdef');
  await writeFile(join(timelapseDir, 'sunset.mp4'), mp4Bytes);
  await writeFile(join(timelapseDir, 'sunset.jpg'), 'poster-jpeg');
  await writeFile(join(timelapseDir, 'sun.mp4'), mp4Bytes);
  await writeFile(join(timelapseDir, 'sun.jpg'), 'sun-poster-jpeg');
  await writeFile(join(timelapseDir, 'manifest.json'), JSON.stringify({
    updatedAt: 1797285000,
    streams: [{
      id: 'sunset',
      label: 'Sunset',
      frames: 10,
      fps: 4,
      duration: 2.5,
      bytes: mp4Bytes.length,
      from: 1796507356,
      to: 1797284987,
      timestamps: [1796507356, 1797284987],
      fingerprint: 'abcdef123456',
    }, {
      id: 'sun',
      label: 'Sun angle',
      frames: 6,
      fps: 4,
      duration: 1.5,
      bytes: mp4Bytes.length,
      from: 1796507356,
      to: 1797284987,
      timestamps: [1796507356, 1797284987],
      fingerprint: 'fedcba654321',
    }],
  }));

  let upstreamHits = 0;
  const upstream = createServer((req, res) => {
    upstreamHits++;
    res.writeHead(404).end();
  });
  t.after(() => upstream.close());
  const upstreamPort = await listen(upstream);

  const archive = createArchive({ photosDir, cacheDir, timelapseDir });
  const camera = createCamera({
    upstream: `http://127.0.0.1:${upstreamPort}`,
    cameraToken: 'token',
    archive,
  });
  const network = new BlockList();
  network.addSubnet('127.0.0.1', 32, 'ipv4');
  // Intentionally omit directory (no access.json / STATE_DIRECTORY in LAN-only mode).
  const server = await createViewer({
    origin: 'http://livecamera.local',
    camera,
    mode: 'lan',
    lanNetwork: network,
    lanAddress: '127.0.0.1',
  });
  t.after(() => server.close());
  const port = await listen(server);

  const session = await call(port, '/session');
  assert.equal(session.status, 200);
  assert.deepEqual(session.data, { role: 'viewer', idleSeconds: 15 });

  const photos = await call(port, '/photos');
  assert.equal(photos.status, 200);
  assert.equal(photos.data.length, 3);
  const sunset = photos.data.find((item) => item.name === photoName);
  assert.equal(sunset.scheduled, 'sunset');
  const sunPhoto = photos.data.find((item) => item.name === sunPhotoName);
  assert.equal(sunPhoto.scheduled, 'sun');
  assert.equal(Math.floor(sunset.saved), Math.floor(past.getTime() / 1000));
  assert.equal(photos.data.some((item) => item.name.includes('link') || item.name.includes('hidden')), false);

  const thumb = await call(port, `/thumbnail/${encodeURIComponent(photoName)}`);
  assert.equal(thumb.status, 200);
  assert.equal(thumb.data.toString(), 'cached-thumb');
  assert.match(thumb.headers['cache-control'], /no-store/);

  const display = await call(port, `/photo/${encodeURIComponent(photoName)}`);
  assert.equal(display.status, 200);
  assert.equal(display.data.toString(), 'cached-display');
  assert.match(display.headers['content-disposition'], /^inline/);

  const original = await call(port, `/download/${encodeURIComponent(photoName)}`);
  assert.equal(original.status, 200);
  assert.equal(original.data.toString(), 'full-resolution-original');
  assert.match(original.headers['content-disposition'], /^attachment/);

  const depth = await call(port, `/depth/${encodeURIComponent(photoName)}`);
  assert.equal(depth.status, 200);
  assert.equal(depth.headers['content-type'], 'image/jpeg');
  assert.equal(depth.data.toString(), 'cached-depth');
  assert.equal((await call(port, `/depth/${encodeURIComponent(sunPhotoName)}`)).status, 404);
  assert.equal((await call(port, '/depth/%2e%2e%2Ffile')).status, 404);

  assert.equal((await call(port, '/photo/unsafe.svg')).status, 415);
  assert.equal((await call(port, '/photo/link.jpg')).status, 404);
  assert.equal(upstreamHits, 1); // Only link.jpg fell through to upstream; cached photo never touched Pi.

  const manifest = await call(port, '/timelapse');
  assert.equal(manifest.status, 200);
  assert.equal(manifest.data.streams.length, 2);
  assert.equal(manifest.data.streams[0].id, 'sunset');
  assert.equal(manifest.data.streams[0].poster, true);
  assert.equal(manifest.data.streams[1].id, 'sun');
  assert.equal((await call(port, '/timelapse/sun?v=fedcba654321')).status, 200);
  assert.equal((await call(port, '/timelapse/sun/poster?v=fedcba654321')).data.toString(), 'sun-poster-jpeg');

  const head = await call(port, '/timelapse/sunset?v=abcdef123456', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers['accept-ranges'], 'bytes');
  assert.equal(head.headers['content-length'], String(mp4Bytes.length));
  assert.equal(head.data.length, 0);

  const partial = await call(port, '/timelapse/sunset?v=abcdef123456', {
    extraHeaders: { Range: 'bytes=0-3' },
  });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers['content-range'], `bytes 0-3/${mp4Bytes.length}`);
  assert.equal(partial.data.toString(), '0123');

  const suffix = await call(port, '/timelapse/sunset', {
    extraHeaders: { Range: 'bytes=-4' },
  });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.data.toString(), 'cdef');

  const invalidRange = await call(port, '/timelapse/sunset', {
    extraHeaders: { Range: 'bytes=999-1000' },
  });
  assert.equal(invalidRange.status, 416);

  const poster = await call(port, '/timelapse/sunset/poster?v=abcdef123456');
  assert.equal(poster.status, 200);
  assert.equal(poster.headers['content-type'], 'image/jpeg');
  assert.equal(poster.data.toString(), 'poster-jpeg');

  const dl = await call(port, '/timelapse/sunset/download');
  assert.equal(dl.status, 200);
  assert.match(dl.headers['content-disposition'], /attachment; filename="timelapse-sunset\.mp4"/);
  assert.equal(dl.data.toString(), mp4Bytes.toString());

  assert.equal((await call(port, '/timelapse/sunrise')).status, 404);
  assert.equal((await call(port, '/timelapse/other')).status, 404);
  assert.equal((await call(port, '/timelapse/sunset/download?fps=99')).status, 404);
});

test('timelapse download retimes MP4 to requested fps without keeping extra videos and surfaces ffmpeg errors', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sony-camera-fps-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const timelapseDir = join(root, 'timelapse');
  await mkdir(timelapseDir, { recursive: true });
  await writeFile(join(timelapseDir, 'sunset.mp4'), 'native-4fps-mp4');
  await writeFile(join(timelapseDir, 'manifest.json'), JSON.stringify({
    updatedAt: 1797285000,
    streams: [{
      id: 'sunset',
      label: 'Sunset',
      frames: 11,
      fps: 4,
      duration: 2.75,
      bytes: 15,
      fingerprint: 'abcdef123456',
    }],
  }));

  const argsLog = join(root, 'ffmpeg-args.json');
  const fakeFfmpeg = join(root, 'fake-ffmpeg.mjs');
  await writeFile(fakeFfmpeg, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args));
if (args.some((arg) => arg.includes('0.5*TB'))) {
  writeFileSync(args.at(-1), 'retimed-0.5fps-mp4');
} else {
  writeFileSync(args.at(-1), 'retimed-1fps-mp4');
}
`);
  await chmod(fakeFfmpeg, 0o755);

  const archive = createArchive({ timelapseDir, ffmpegBin: fakeFfmpeg });
  const camera = createCamera({ port: 9, cameraToken: 'token', archive });
  const network = new BlockList();
  network.addSubnet('127.0.0.1', 32, 'ipv4');
  const server = await createViewer({
    origin: 'http://livecamera.local',
    camera,
    mode: 'lan',
    lanNetwork: network,
    lanAddress: '127.0.0.1',
  });
  t.after(() => server.close());
  const port = await listen(server);

  const slow = await call(port, '/timelapse/sunset/download?fps=0.5');
  assert.equal(slow.status, 200);
  assert.equal(slow.data.toString(), 'retimed-0.5fps-mp4');
  assert.match(slow.headers['content-disposition'], /attachment; filename="timelapse-sunset-0\.5fps\.mp4"/);
  const recordedArgs = JSON.parse(await readFile(argsLog, 'utf8'));
  assert.equal(recordedArgs.includes('-c:v'), true);
  assert.equal(recordedArgs[recordedArgs.indexOf('-c:v') + 1], 'copy');
  assert.match(recordedArgs[recordedArgs.indexOf('-bsf:v') + 1], /0\.5\*TB/);
  // Temporary export file created by ffmpeg is deleted after streaming.
  assert.equal(
    (await readdir(tmpdir())).some((name) => name === recordedArgs.at(-1).split('/').at(-1)),
    false,
  );
  // Original timelapse directory keeps only the single stored MP4.
  assert.deepEqual((await readdir(timelapseDir)).filter((name) => name.endsWith('.mp4')), ['sunset.mp4']);

  const brokenFfmpeg = join(root, 'broken-ffmpeg.mjs');
  await writeFile(brokenFfmpeg, '#!/usr/bin/env node\nprocess.exit(1);\n');
  await chmod(brokenFfmpeg, 0o755);
  const brokenArchive = createArchive({ timelapseDir, ffmpegBin: brokenFfmpeg });
  const brokenCamera = createCamera({ port: 9, cameraToken: 'token', archive: brokenArchive });
  const brokenServer = await createViewer({
    origin: 'http://livecamera.local',
    camera: brokenCamera,
    mode: 'lan',
    lanNetwork: network,
    lanAddress: '127.0.0.1',
  });
  t.after(() => brokenServer.close());
  const brokenPort = await listen(brokenServer);
  const failed = await call(brokenPort, '/timelapse/sunset/download?fps=1');
  assert.equal(failed.status, 503);
});

test('relay forwards Range headers and timelapse routes require authentication on guest origin', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sony-camera-relay-timelapse-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const photosDir = join(root, 'photos');
  const cacheDir = join(root, 'cache');
  const timelapseDir = join(root, 'timelapse');
  await mkdir(stateDir, { recursive: true });
  await mkdir(photosDir, { recursive: true });
  await mkdir(join(cacheDir, 'depth'), { recursive: true });
  await mkdir(timelapseDir, { recursive: true });
  await initializeAdmin(stateDir, 'valid-admin-password');
  const depthPhoto = '20261216-214338-ebd13fdf-sun.jpg';
  await writeFile(join(photosDir, depthPhoto), 'original-photo');
  await writeFile(join(cacheDir, 'depth', cacheKey(depthPhoto)), 'auth-depth-jpeg');
  await writeFile(join(timelapseDir, 'sunrise.mp4'), 'abcdefghij');
  await writeFile(join(timelapseDir, 'manifest.json'), JSON.stringify({
    updatedAt: 1797285000,
    streams: [{ id: 'sunrise', label: 'Sunrise', frames: 2, fps: 4, duration: 0.5, bytes: 10 }],
  }));

  const archive = createArchive({ photosDir, cacheDir, timelapseDir });
  const camera = createCamera({ port: 9, cameraToken: 'token', archive });
  const origin = 'https://camera.example.test';
  const shared = await createViewer({ origin, directory: stateDir, camera, mode: 'shared' });
  const socket = join(root, 'guest.sock');
  await new Promise((resolve) => shared.listen(socket, resolve));
  const relay = createRelay(socket);
  t.after(() => { relay.close(); shared.close(); });
  const relayPort = await listen(relay);

  assert.equal((await call(relayPort, '/timelapse', { host: 'camera.example.test' })).status, 401);
  assert.equal((await call(relayPort, '/timelapse/sunrise', { host: 'camera.example.test' })).status, 401);
  assert.equal((await call(relayPort, `/depth/${encodeURIComponent(depthPhoto)}`, { host: 'camera.example.test' })).status, 401);
  assert.equal((await call(relayPort, `/api/depth/${encodeURIComponent(depthPhoto)}`, { host: 'camera.example.test' })).status, 401);
  const login = await call(relayPort, '/access/login', {
    method: 'POST',
    host: 'camera.example.test',
    site: origin,
    body: { password: 'valid-admin-password' },
  });
  assert.equal(login.status, 200);
  const depthViewer = await call(relayPort, `/depth/${encodeURIComponent(depthPhoto)}`, {
    host: 'camera.example.test',
    cookie: login.cookie,
  });
  assert.equal(depthViewer.status, 200);
  assert.equal(depthViewer.data.toString(), 'auth-depth-jpeg');
  const depthAdmin = await call(relayPort, `/api/depth/${encodeURIComponent(depthPhoto)}`, {
    host: 'camera.example.test',
    cookie: login.cookie,
  });
  assert.equal(depthAdmin.status, 200);
  assert.equal(depthAdmin.data.toString(), 'auth-depth-jpeg');
  const partial = await call(relayPort, '/timelapse/sunrise', {
    host: 'camera.example.test',
    cookie: login.cookie,
    extraHeaders: { Range: 'bytes=2-5' },
  });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers['content-range'], 'bytes 2-5/10');
  assert.equal(partial.data.toString(), 'cdef');
});
