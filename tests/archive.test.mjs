import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { BlockList } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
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

async function until(condition) {
  const deadline = Date.now() + 10_000;
  while (!await condition()) {
    assert.ok(Date.now() < deadline, 'This did not happen in time.');
    await delay(20);
  }
}

// A camera host with its own photo folder, and a viewer that copies from it.
async function photoCompanion(t) {
  const root = await mkdtemp(join(tmpdir(), 'sony-camera-companion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const onCamera = join(root, 'camera');
  const photosDir = join(root, 'photos');
  await mkdir(onCamera);
  await mkdir(photosDir);
  const syncCommand = join(root, 'receive.sh');
  await writeFile(syncCommand, `#!/bin/sh
cd '${root}' || exit 1
mkdir running || touch overlap
while [ -e slow ]; do sleep 0.05; done
[ ! -e offline ] || { rmdir running; echo 'The camera host is away.' >&2; exit 1; }
rm -f photos/*
for photo in camera/*; do [ ! -e "$photo" ] || cp "$photo" photos/; done
while [ -e lingering ]; do sleep 0.05; done
rmdir running
`, { mode: 0o700 });
  const asked = [];
  const host = createServer(async (req, res) => {
    asked.push(req.url);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    let answer = { ok: true };
    if (req.url === '/api/capture') {
      const name = `2026121${asked.length}-134848-aaaa1111-sun.jpg`;
      await writeFile(join(onCamera, name), 'photo');
      answer = { ok: true, files: [name] };
    } else if (req.url === '/api/delete') {
      await rm(join(onCamera, body.name));
    } else {
      answer = (await readdir(onCamera)).map((name) => ({ name, saved: 1 }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer));
  });
  t.after(() => host.close());
  const camera = createCamera({
    upstream: `http://127.0.0.1:${await listen(host)}`,
    cameraToken: 'token',
    archive: createArchive({ photosDir, syncCommand }),
  });
  const page = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    await camera.cameraControl(req.url, res, JSON.parse(Buffer.concat(chunks)));
  });
  t.after(() => page.close());
  const pagePort = await listen(page);
  return {
    root,
    photosDir,
    asked,
    // The gallery and the control page send their requests on separate ways.
    routes: {
      gallery: async (path, body) => (await camera.json(path, body)).data,
      controls: async (path, body) => (await call(pagePort, path, { method: 'POST', body })).data,
    },
    names: async () => (await camera.json('/api/photos?details=1')).data.map(({ name }) => name),
  };
}

test('the list right after a shot shows the new photo without asking the camera host', async (t) => {
  const { asked, names, routes } = await photoCompanion(t);
  for (const send of Object.values(routes)) {
    const { files: [name] } = await send('/api/capture', {});
    assert.ok((await names()).includes(name));
  }
  assert.deepEqual(asked, ['/api/capture', '/api/capture']);
});

test('quick shots all arrive, one copy at a time', async (t) => {
  const { root, photosDir, names, routes } = await photoCompanion(t);
  const shoot = async () => (await routes.gallery('/api/capture', {})).files[0];
  await writeFile(join(root, 'lingering'), '');
  const shots = [await shoot()];
  await until(async () => (await readdir(photosDir)).length === 1);
  // The copy in progress has missed these.
  for (let shot = 0; shot < 3; shot++) shots.push(await shoot());
  await rm(join(root, 'lingering'));
  assert.deepEqual((await names()).sort(), shots.sort());
  assert.equal((await readdir(root)).includes('overlap'), false);
});

test('a new photo is listed from the camera host while copying fails', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const { root, photosDir, names, routes } = await photoCompanion(t);
  await writeFile(join(root, 'offline'), '');
  const { files } = await routes.gallery('/api/capture', {});
  assert.deepEqual(await names(), files);
  assert.deepEqual(await readdir(photosDir), []);
  assert.match(log.mock.calls[0].arguments[0], /The camera host is away/);
});

test('a deleted photo stays away even if a running copy brings it back', async (t) => {
  const { root, photosDir, names, routes } = await photoCompanion(t);
  for (const send of Object.values(routes)) {
    const { files: [name] } = await send('/api/capture', {});
    assert.ok((await names()).includes(name));
    await writeFile(join(root, 'slow'), '');
    await send('/api/delete', { name });
    assert.deepEqual(await names(), []);
    await writeFile(join(photosDir, name), 'late copy');
    await rm(join(root, 'slow'));
    await until(async () => (await names()).length === 0);
  }
});

test('the copy command has to be an absolute path', () => {
  assert.throws(() => createArchive({ photosDir: '/photos', syncCommand: 'receive.sh' }), /absolute/);
});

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
  const sunPhotoName = '20261214-135012-1234abcd-sun-framed-20-320-214.jpg';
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

test('timelapse manifest and routes serve clean, flow, and flow-clean MP4s with auth and range support', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sony-camera-variant-routes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const timelapseDir = join(root, 'timelapse');
  await mkdir(stateDir, { recursive: true });
  await mkdir(timelapseDir, { recursive: true });
  await initializeAdmin(stateDir, 'valid-admin-password');

  await writeFile(join(timelapseDir, 'sun.mp4'), 'raw-sun-mp4');
  await writeFile(join(timelapseDir, 'sun-clean.mp4'), 'clean-sun-mp4');
  await writeFile(join(timelapseDir, 'sun-flow.mp4'), '0123456789flow!');
  await writeFile(join(timelapseDir, 'sun-flow-clean.mp4'), '0123456789fcln!');
  await writeFile(join(timelapseDir, 'sunset.mp4'), 'raw-sunset-mp4');
  await writeFile(join(timelapseDir, 'manifest.json'), JSON.stringify({
    updatedAt: 1797688285,
    streams: [
      { id: 'sun', label: 'Sun angle', frames: 2, fps: 4, duration: 0.5, bytes: 11, fingerprint: 'aaaa1111aaaa' },
      { id: 'sunset', label: 'Sunset', frames: 2, fps: 4, duration: 0.5, bytes: 14, fingerprint: 'bbbb2222bbbb' },
    ],
  }));
  await writeFile(join(timelapseDir, 'clean-manifest.json'), JSON.stringify({
    updatedAt: 1797688295,
    streams: [{
      id: 'sun',
      label: 'Sun angle',
      frames: 2,
      fps: 4,
      width: 6000,
      height: 4000,
      duration: 0.5,
      bytes: 13,
      fingerprint: 'eeee5555eeee',
      model: 'sam3.1',
    }],
  }));
  await writeFile(join(timelapseDir, 'flow-manifest.json'), JSON.stringify({
    updatedAt: 1797688300,
    streams: [
      {
        id: 'sun',
        label: 'Sun angle',
        photos: 2,
        frames: 17,
        transitionFrames: 16,
        fps: 24,
        width: 1536,
        height: 1024,
        duration: 0.708,
        bytes: 15,
        from: 1797428936,
        to: 1797457426,
        timestamps: [1797428936, 1797457426],
        fingerprint: 'cccc3333cccc',
        model: 'ltx-2.3',
      },
      // Listed in manifest without a matching file on disk -> omitted safely.
      {
        id: 'sunset',
        label: 'Sunset',
        photos: 2,
        frames: 17,
        transitionFrames: 16,
        fps: 24,
        width: 1536,
        height: 1024,
        duration: 0.708,
        bytes: 15,
        fingerprint: 'dddd4444dddd',
      },
    ],
  }));
  await writeFile(join(timelapseDir, 'flow-clean-manifest.json'), JSON.stringify({
    updatedAt: 1797688310,
    streams: [{
      id: 'sun',
      label: 'Sun angle',
      photos: 2,
      frames: 17,
      transitionFrames: 16,
      fps: 24,
      width: 1536,
      height: 1024,
      duration: 0.708,
      bytes: 15,
      from: 1797428936,
      to: 1797457426,
      timestamps: [1797428936, 1797457426],
      fingerprint: 'ffff6666ffff',
      model: 'ltx-2.3+sam3.1',
    }],
  }));

  const archive = createArchive({ timelapseDir });
  const camera = createCamera({ port: 9, cameraToken: 'token', archive });
  const origin = 'https://camera.example.test';
  const shared = await createViewer({ origin, directory: stateDir, camera, mode: 'shared' });
  const socket = join(root, 'guest.sock');
  await new Promise((resolve) => shared.listen(socket, resolve));
  const relay = createRelay(socket);
  t.after(() => { relay.close(); shared.close(); });
  const port = await listen(relay);

  assert.equal((await call(port, '/timelapse/sun/clean', { host: 'camera.example.test' })).status, 401);
  assert.equal((await call(port, '/timelapse/sun/flow', { host: 'camera.example.test' })).status, 401);
  assert.equal((await call(port, '/timelapse/sun/flow-clean', { host: 'camera.example.test' })).status, 401);

  const login = await call(port, '/access/login', {
    method: 'POST',
    host: 'camera.example.test',
    site: origin,
    body: { password: 'valid-admin-password' },
  });
  assert.equal(login.status, 200);

  const manifest = await call(port, '/timelapse', { host: 'camera.example.test', cookie: login.cookie });
  assert.equal(manifest.status, 200);
  const byId = Object.fromEntries(manifest.data.streams.map((item) => [item.id, item]));
  assert.equal(byId.sun.clean.model, 'sam3.1');
  assert.equal(byId.sun.flow.frames, 17);
  assert.equal(byId.sun.flow.model, 'ltx-2.3');
  assert.equal(byId.sun.flowClean.model, 'ltx-2.3+sam3.1');
  assert.equal(byId.sunset.flow, undefined);

  const cleanDownload = await call(port, '/timelapse/sun/clean/download', {
    host: 'camera.example.test',
    cookie: login.cookie,
  });
  assert.equal(cleanDownload.status, 200);
  assert.match(cleanDownload.headers['content-disposition'], /attachment; filename="timelapse-sun-clean\.mp4"/);
  assert.equal(cleanDownload.data.toString(), 'clean-sun-mp4');

  const flowRange = await call(port, '/timelapse/sun/flow?v=cccc3333cccc', {
    host: 'camera.example.test',
    cookie: login.cookie,
    extraHeaders: { Range: 'bytes=10-14' },
  });
  assert.equal(flowRange.status, 206);
  assert.equal(flowRange.headers['content-range'], 'bytes 10-14/15');
  assert.equal(flowRange.data.toString(), 'flow!');

  const flowCleanDownload = await call(port, '/timelapse/sun/flow-clean/download', {
    host: 'camera.example.test',
    cookie: login.cookie,
  });
  assert.equal(flowCleanDownload.status, 200);
  assert.match(flowCleanDownload.headers['content-disposition'], /attachment; filename="timelapse-sun-flow-clean\.mp4"/);
  assert.equal(flowCleanDownload.data.toString(), '0123456789fcln!');

  const missingFlow = await call(port, '/timelapse/sunset/flow', {
    host: 'camera.example.test',
    cookie: login.cookie,
  });
  assert.equal(missingFlow.status, 404);

  const invalidQuery = await call(port, '/timelapse/sun/flow/download?fps=3', {
    host: 'camera.example.test',
    cookie: login.cookie,
  });
  assert.equal(invalidQuery.status, 404);
});

test('photo routes expose hasClean and serve clean SD, HD, and depth variants without raw fallback', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sony-camera-clean-photo-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const photosDir = join(root, 'photos');
  const cacheDir = join(root, 'cache');
  await mkdir(stateDir, { recursive: true });
  await mkdir(photosDir, { recursive: true });
  await mkdir(join(cacheDir, 'clean'), { recursive: true });
  await mkdir(join(cacheDir, 'clean-display'), { recursive: true });
  await mkdir(join(cacheDir, 'clean-depth'), { recursive: true });
  await mkdir(join(cacheDir, 'depth'), { recursive: true });
  await initializeAdmin(stateDir, 'valid-admin-password');

  const photoA = '20261219-214440-b528930f-sun.jpg';
  const photoB = '20261219-220000-11223344-manual.jpg';
  await writeFile(join(photosDir, photoA), 'raw-photo-a');
  await writeFile(join(photosDir, photoB), 'raw-photo-b');
  await writeFile(join(cacheDir, 'clean', cacheKey(photoA)), 'clean-hd-photo-a');
  await writeFile(join(cacheDir, 'clean-display', cacheKey(photoA)), 'clean-sd-photo-a');
  await writeFile(join(cacheDir, 'depth', cacheKey(photoA)), 'raw-depth-a');
  await writeFile(join(cacheDir, 'clean-depth', cacheKey(photoA)), 'clean-depth-a');

  const archive = createArchive({ photosDir, cacheDir });
  const camera = createCamera({ port: 9, cameraToken: 'token', archive });
  const origin = 'https://camera.example.test';
  const shared = await createViewer({ origin, directory: stateDir, camera, mode: 'shared' });
  t.after(() => shared.close());
  const port = await listen(shared);

  const login = await call(port, '/access/login', {
    method: 'POST',
    host: 'camera.example.test',
    site: origin,
    body: { password: 'valid-admin-password' },
  });
  assert.equal(login.status, 200);

  const listRes = await call(port, '/photos', { host: 'camera.example.test', cookie: login.cookie });
  assert.equal(listRes.status, 200);
  const byName = new Map(listRes.data.map((item) => [item.name, item]));
  assert.equal(byName.get(photoA)?.hasClean, true);
  assert.equal(byName.get(photoB)?.hasClean, false);

  // Guest/viewer clean routes
  const sdClean = await call(port, `/photo/${encodeURIComponent(photoA)}?clean=1`, { host: 'camera.example.test', cookie: login.cookie });
  assert.equal(sdClean.status, 200);
  assert.equal(sdClean.data.toString(), 'clean-sd-photo-a');

  const hdClean = await call(port, `/download/${encodeURIComponent(photoA)}?clean=1`, { host: 'camera.example.test', cookie: login.cookie });
  assert.equal(hdClean.status, 200);
  assert.equal(hdClean.data.toString(), 'clean-hd-photo-a');
  assert.match(hdClean.headers['content-disposition'], /no-traffic\.jpg/);

  const depthClean = await call(port, `/depth/${encodeURIComponent(photoA)}?clean=1`, { host: 'camera.example.test', cookie: login.cookie });
  assert.equal(depthClean.status, 200);
  assert.equal(depthClean.data.toString(), 'clean-depth-a');

  // Admin /api/* clean routes
  const apiSdClean = await call(port, `/api/photos/${encodeURIComponent(photoA)}?display=1&clean=1`, { host: 'camera.example.test', cookie: login.cookie });
  assert.equal(apiSdClean.status, 200);
  assert.equal(apiSdClean.data.toString(), 'clean-sd-photo-a');

  const apiHdClean = await call(port, `/api/photos/${encodeURIComponent(photoA)}?clean=1`, { host: 'camera.example.test', cookie: login.cookie });
  assert.equal(apiHdClean.status, 200);
  assert.equal(apiHdClean.data.toString(), 'clean-hd-photo-a');

  const apiDepthClean = await call(port, `/api/depth/${encodeURIComponent(photoA)}?clean=1`, { host: 'camera.example.test', cookie: login.cookie });
  assert.equal(apiDepthClean.status, 200);
  assert.equal(apiDepthClean.data.toString(), 'clean-depth-a');

  // Missing clean photo/depth returns 404 (never silently falls back to raw traffic photo).
  const missingClean = await call(port, `/photo/${encodeURIComponent(photoB)}?clean=1`, { host: 'camera.example.test', cookie: login.cookie });
  assert.equal(missingClean.status, 404);
  const missingCleanDepth = await call(port, `/api/depth/${encodeURIComponent(photoB)}?clean=1`, { host: 'camera.example.test', cookie: login.cookie });
  assert.equal(missingCleanDepth.status, 404);
});

test('timelapse streams web playback copy inline while preserving full-res MP4 for download', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sony-camera-web-playback-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const timelapseDir = join(root, 'timelapse');
  await mkdir(timelapseDir, { recursive: true });

  await writeFile(join(timelapseDir, 'all.mp4'), 'full-res-6000x4000-master');
  await writeFile(join(timelapseDir, 'all-web.mp4'), 'web-2048-copy');
  await writeFile(join(timelapseDir, 'all-clean.mp4'), 'full-res-clean-master');
  await writeFile(join(timelapseDir, 'all-clean-web.mp4'), 'web-clean-copy');
  await writeFile(join(timelapseDir, 'manifest.json'), JSON.stringify({
    updatedAt: 1798898213,
    streams: [{
      id: 'all',
      label: 'All scheduled',
      frames: 10,
      fps: 4,
      width: 6000,
      height: 4000,
      duration: 2.5,
      bytes: 25,
      from: 1796507356,
      to: 1797284987,
      timestamps: [1796507356, 1797284987],
      fingerprint: 'abcdef123456',
    }],
  }));
  await writeFile(join(timelapseDir, 'clean-manifest.json'), JSON.stringify({
    updatedAt: 1798898213,
    streams: [{
      id: 'all',
      label: 'All scheduled',
      frames: 10,
      fps: 4,
      width: 6000,
      height: 4000,
      duration: 2.5,
      bytes: 21,
      from: 1796507356,
      to: 1797284987,
      timestamps: [1796507356, 1797284987],
      fingerprint: 'fedcba654321',
      model: 'sam3.1',
    }],
  }));

  const archive = createArchive({ timelapseDir });
  const camera = createCamera({ port: 9, cameraToken: 'token', archive });
  const lanNetwork = new BlockList();
  lanNetwork.addSubnet('127.0.0.1', 32, 'ipv4');
  const lan = await createViewer({
    origin: 'http://livecamera.local',
    mode: 'lan',
    lanNetwork,
    lanAddress: '127.0.0.1',
    camera,
  });
  t.after(() => lan.close());
  const port = await listen(lan);

  const manifestRes = await call(port, '/timelapse');
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.data.streams[0].bytes, 'web-2048-copy'.length);
  assert.equal(manifestRes.data.streams[0].width, 6000);
  assert.equal(manifestRes.data.streams[0].clean.bytes, 'web-clean-copy'.length);

  const inlineRaw = await call(port, '/timelapse/all');
  assert.equal(inlineRaw.status, 200);
  assert.equal(inlineRaw.data.toString(), 'web-2048-copy');

  const downloadRaw = await call(port, '/timelapse/all/download');
  assert.equal(downloadRaw.status, 200);
  assert.equal(downloadRaw.data.toString(), 'full-res-6000x4000-master');

  const inlineClean = await call(port, '/timelapse/all/clean');
  assert.equal(inlineClean.status, 200);
  assert.equal(inlineClean.data.toString(), 'web-clean-copy');

  const downloadClean = await call(port, '/timelapse/all/clean/download');
  assert.equal(downloadClean.status, 200);
  assert.equal(downloadClean.data.toString(), 'full-res-clean-master');
});
