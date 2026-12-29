import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { BlockList } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createViewer, initializeAdmin, initializeFamily } from '../camera/sidedoor/web/server.mjs';
import { createCamera } from '../camera/sidedoor/web/camera.mjs';
import { post as submit, signInError } from '../camera/sidedoor/web/request.js';
import { createRelay } from '../camera/sidedoor/web/relay.mjs';

const origin = 'https://camera.example.test';
const password = 'valid-admin-password';

test('LAN peers can read the gallery without gaining access to controls', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'sony-camera-lan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await initializeAdmin(directory, password);
  const camera = {
    async json() { return { status: 200, data: [{ name: 'bird.jpg' }] }; },
    async download(name, response, inline) {
      if (name !== 'bird.jpg' || !inline) return 404;
      response.writeHead(200, { 'Content-Type': 'image/jpeg' }).end('mock jpeg');
      return 200;
    },
  };
  const network = new BlockList();
  network.addSubnet('127.0.0.1', 32, 'ipv4');
  const origin = 'http://camera.example.test';
  const server = await createViewer({ origin, directory, camera, mode: 'lan', lanNetwork: network, lanAddress: '127.0.0.1' });
  t.after(() => server.close());
  const port = await listen(server);
  const session = await call(port, '/session');
  assert.equal(session.data.role, 'viewer');
  assert.equal((await call(port, '/session', { host: '127.0.0.1' })).data.role, 'viewer');
  assert.equal(session.headers['set-cookie'], undefined);
  assert.deepEqual((await call(port, '/photos')).data, [{ name: 'bird.jpg' }]);
  const photo = await call(port, '/photo/bird.jpg');
  assert.equal(photo.status, 200);
  assert.equal(photo.data.toString(), 'mock jpeg');
  assert.equal(photo.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal((await call(port, '/controls')).status, 404);
  assert.equal((await call(port, '/access/login', { method: 'POST', body: { password }, site: origin })).status, 404);
  assert.equal((await call(port, '/session', { host: 'wrong.example.test' })).status, 403);
  const excluded = await createViewer({ origin, directory, camera, mode: 'lan', lanNetwork: new BlockList() });
  t.after(() => excluded.close());
  assert.equal((await call(await listen(excluded), '/photos')).status, 403);
  assert.equal((await call(port, '/stream', {
    extraHeaders: { 'Sec-Fetch-Site': 'cross-site' },
  })).status, 403);
  assert.equal((await call(port, '/photos', {
    extraHeaders: { 'X-Forwarded-For': '127.0.0.1' },
  })).status, 403);
});

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

function call(port, path, { method = 'GET', body, cookie, site = origin, host = 'camera.example.test', protocol, extraHeaders } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers = { Host: host, ...extraHeaders };
    if (protocol) headers['X-Forwarded-Proto'] = protocol;
    if (cookie) headers.Cookie = cookie;
    if (method === 'POST') Object.assign(headers, {
      Origin: site, 'Content-Type': 'application/json', 'Content-Length': payload.length,
    });
    const endpoint = typeof port === 'string' ? { socketPath: port } : { host: '127.0.0.1', port };
    const outgoing = request({ ...endpoint, path, method, headers }, async (result) => {
      const chunks = [];
      for await (const chunk of result) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const data = result.headers['content-type']?.startsWith('application/json') ? JSON.parse(bytes) : bytes;
      const sid = result.headers['set-cookie']?.[0]?.split(';')[0];
      resolve({ status: result.statusCode, data, headers: result.headers, cookie: sid });
    });
    outgoing.on('error', reject);
    outgoing.end(payload);
  });
}

test('password errors show the retry time rounded up without revealing a role', async t => {
  for (const [value, text] of [
    ['900', 'Too many attempts. Try again in 15 minutes.'],
    ['61', 'Too many attempts. Try again in 2 minutes.'],
    ['60', 'Too many attempts. Try again in 1 minute.'],
    ['unknown', 'Too many attempts. Try again shortly.'],
  ]) {
    const fetch = t.mock.method(globalThis, 'fetch', async () =>
      Response.json({ error: 'unavailable' }, { status: 429, headers: { 'Retry-After': value } }));
    try {
      await assert.rejects(submit('/access/login'), error => signInError(error) === text);
    } finally {
      fetch.mock.restore();
    }
  }
  assert.equal(signInError({ status: 401 }), 'Check your camera password.');
  assert.equal(signInError({ status: 503 }), 'Could not open the viewer.');
});

async function sharedFixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'viewer-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socket = join(directory, 'viewer.sock');
  const family = 'different family password';
  await initializeAdmin(directory, password);
  await initializeFamily(directory, family);
  const options = { origin, directory, mode: 'shared', camera: {}, cloudflareSocket: socket };
  const make = async (extra) => {
    const server = await createViewer({ ...options, ...extra });
    t.after(() => server.listening ? new Promise(resolve => server.close(resolve)) : undefined);
    return server;
  };
  const open = async (target, extra) => {
    const server = await make(extra);
    await new Promise((resolve, reject) => server.once('error', reject).listen(target, resolve));
    const endpoint = typeof target === 'string' ? target : server.address().port;
    return (address, value = 'wrong', headers = {}) => call(endpoint, '/access/login', {
      method: 'POST', body: { password: value, name: 'Camera admin', clientAddress: '192.0.2.78' },
      extraHeaders: { 'X-Forwarded-For': '198.51.100.1', ...headers,
        ...(address === undefined ? {} : { 'CF-Connecting-IP': address }) },
    });
  };
  return { directory, socket, family, make, open };
}

test('one verified network cannot use the entire shared camera password allowance', async t => {
  const { open, socket, family } = await sharedFixture(t);
  const login = await open(socket);
  const first = '192.0.2.1';
  const second = '198.51.100.5';
  for (let i = 0; i < 5; i++) assert.equal((await login(first)).status, 401);
  const locked = await login('::ffff:192.0.2.1', password);
  assert.equal(locked.status, 429);
  const delay = Number(locked.headers['retry-after']);
  assert.ok(Number.isInteger(delay) && delay > 0 && delay <= 900);
  assert.equal(locked.cookie, undefined);
  const member = await login(second, family);
  assert.equal(member.status, 200);
  assert.equal((await call(socket, '/session', { cookie: member.cookie })).data.role, 'viewer');
  assert.equal((await call(socket, '/admin-qr.js', { cookie: member.cookie })).status, 403);
  const admin = await login(second, password);
  assert.equal(admin.status, 200);
  assert.equal((await call(socket, '/session', { cookie: admin.cookie })).data.role, 'admin');
  assert.equal((await login(first, family)).status, 429);
  for (let i = 0; i < 5; i++) assert.equal((await login(second)).status, 401);
  assert.equal((await login('203.0.113.11', password)).status, 429);
  const ceremony = await call(socket, '/access/authentication-options', { method: 'POST', body: {} });
  assert.equal(ceremony.status, 200);
  assert.equal(ceremony.data.options.rpId, 'camera.example.test');
  assert.equal((await call(socket, '/session', { cookie: admin.cookie })).data.role, 'admin');
});

test('only the direct socket accepts one unambiguous network address', async t => {
  const { directory, open, socket } = await sharedFixture(t);
  const tcp = await open({ host: '127.0.0.1', port: 0 });
  const relay = await open(join(directory, 'relay.sock'));
  const disabled = await open(join(directory, 'disabled.sock'), { cloudflareSocket: undefined });
  const login = await open(socket);
  const ip = '192.0.2.55';
  for (const send of [tcp, relay, disabled]) assert.equal((await send(ip)).status, 401);
  for (const value of [undefined, '192.0.2.55:123', 'fe80::1%lo0', [ip, ip]])
    assert.equal((await login(value)).status, 401);
  assert.equal((await login(ip, 'wrong', { 'CF-Worker': 'example.test' })).status, 401);
  const state = JSON.parse(await readFile(join(directory, 'access.json'), 'utf8'));
  assert.equal(state.failures[0].count, 8);
  assert.ok(state.failures[0].household.attempts.every(item => item.source === null));
  assert.equal((await login(ip, password)).status, 200);
});

test('a shared tunnel refuses ambiguous accounts and unsafe socket paths', async t => {
  const { directory, socket, make } = await sharedFixture(t);
  await assert.rejects(make({ mode: 'guest' }), /shared/);
  await chmod(directory, 0o750);
  await assert.rejects(make(), /private directory/);
  await chmod(directory, 0o700);
  await symlink(directory, join(directory, 'alias'));
  await assert.rejects(make({ cloudflareSocket: join(directory, 'alias', 's') }), /private directory/);
  await writeFile(socket, 'preserve');
  await assert.rejects(make(), /Unexpected file/);
  assert.equal(await readFile(socket, 'utf8'), 'preserve');
  await rm(socket);
  const path = join(directory, 'access.json');
  const state = JSON.parse(await readFile(path, 'utf8'));
  const ownerOnly = state.principals.filter(person => person.role === 'owner');
  await writeFile(path, JSON.stringify({ ...state, principals: ownerOnly }));
  await assert.rejects(make(), /Configure both passwords/);
  const admin = await make({ cloudflareSocket: undefined, mode: 'admin' });
  const port = await listen(admin);
  assert.equal((await call(port, '/access/login', { method: 'POST', body: { password } })).status, 200);
  await new Promise(resolve => admin.close(resolve));
  state.principals.push({ ...state.principals[0], id: 'different-id' });
  await writeFile(path, JSON.stringify(state));
  await assert.rejects(make(), /Ambiguous/);
});

test('two simultaneous tunnel starts leave one private viewer socket', async t => {
  const { socket, make } = await sharedFixture(t);
  const { listenOnTunnel } = await import('../camera/sidedoor/web/server.mjs');
  const servers = await Promise.all([make(), make()]);
  const results = await Promise.allSettled(servers.map(server => listenOnTunnel(server, socket)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /already in use/);
  assert.equal((await stat(socket)).mode & 0o777, 0o600);
  assert.equal((await call(socket, '/session')).status, 401);
});

test('serves admins and read-only invitees on the same hostname', { timeout: 8000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'sony-camera-shared-'));
  await initializeAdmin(directory, password);
  const familyPassword = 'separate-family-password';
  await assert.rejects(initializeFamily(directory, password), /separate family password/);
  assert.equal(await initializeFamily(directory, familyPassword), true);
  let schedule = { enabled: false, times: ['08:00'], timezone: 'UTC' };
  const camera = {
    async json(path, body) {
      if (path === '/api/schedule') {
        if (body) schedule = body;
        return { status: 200, data: schedule };
      }
      if (path === '/api/capture') return { status: 200, data: { ok: true, files: ['capture.jpg'] } };
      assert.equal(path, '/api/photos?details=1');
      return { status: 200, data: [{ name: 'street.jpg' }] };
    },
  };
  const server = await createViewer({ origin, directory, camera, mode: 'shared' });
  const port = await listen(server);
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const get = (path, cookie) => call(port, path, { cookie });
  const post = (path, body, cookie) => call(port, path, { method: 'POST', body, cookie });
  async function signInForMonth(path, password) {
    const monthMs = 30 * 24 * 60 * 60 * 1000;
    const before = Date.now();
    const result = await post(path, { password });
    const after = Date.now();
    assert.equal(result.status, 200);
    const { expiresAt } = result.data;
    assert.ok(expiresAt >= before + monthMs && expiresAt <= after + monthMs);
    const age = Number(result.headers['set-cookie'][0].match(/Max-Age=(\d+);/)?.[1]);
    assert.ok(age >= Math.floor((expiresAt - after) / 1000) && age <= monthMs / 1000);
    return result;
  }
  assert.equal((await get('/photos')).status, 401);
  assert.equal((await get('/ai')).status, 401);
  assert.equal((await get('/admin-qr.js')).status, 401);
  assert.equal((await post('/access/register-options', {})).status, 401);
  const passkeyOptions = await post('/access/authentication-options', {});
  assert.equal(passkeyOptions.status, 200);
  assert.equal(passkeyOptions.data.options.rpId, 'camera.example.test');
  assert.deepEqual(passkeyOptions.data.options.hints, ['client-device']);
  assert.match(passkeyOptions.headers['set-cookie'][0], /^__Host-sony-viewer_ceremony=.*HttpOnly.*Secure/);
  const owner = await signInForMonth('/access/login', password);
  const ownerPasskey = await post('/access/register-options', {}, owner.cookie);
  assert.equal(ownerPasskey.data.options.user.name, 'Camera admin');
  assert.equal(ownerPasskey.data.options.authenticatorSelection.userVerification, 'required');
  assert.deepEqual(ownerPasskey.data.options.hints, ['client-device']);
  assert.equal((await get('/session', owner.cookie)).data.role, 'admin');
  assert.equal((await get('/ai', owner.cookie)).status, 200);
  assert.equal((await post('/access/login', { password: 'incorrect-camera-password' })).status, 401);
  const family = await signInForMonth('/access/login', familyPassword);
  const familyPasskey = await post('/access/register-options', {}, family.cookie);
  assert.equal(familyPasskey.data.options.user.name, 'Camera family');
  assert.notEqual(familyPasskey.data.options.user.id, ownerPasskey.data.options.user.id);
  assert.equal((await call(port, '/access/register-options', {
    method: 'POST', body: {}, cookie: family.cookie, site: 'https://wrong.example.test',
  })).status, 403);
  assert.equal((await get('/session', family.cookie)).data.role, 'viewer');
  const familyOrigin = 'https://family-camera.example.test';
  const dashboardOrigin = 'https://dashboard.example.test';
  const familyViewer = await createViewer({
    origin: familyOrigin, directory, camera, mode: 'guest', dashboardOrigin,
  });
  t.after(() => familyViewer.close());
  const familyPort = await listen(familyViewer);
  const familyCall = (path, options = {}) => call(familyPort, path, {
    host: new URL(familyOrigin).host, site: familyOrigin, ...options,
  });
  assert.match((await familyCall('/')).data.toString(), /href="https:\/\/dashboard\.example\.test\/">Back to Pi dashboard/);
  assert.doesNotMatch((await get('/')).data.toString(), /Back to Pi dashboard/);
  assert.equal((await familyCall('/session', { cookie: owner.cookie })).status, 403);
  const familyOnly = await familyCall('/access/login', { method: 'POST', body: { password: familyPassword } });
  assert.equal(familyOnly.status, 200);
  assert.equal((await familyCall('/session', { cookie: familyOnly.cookie })).data.role, 'viewer');
  assert.equal((await familyCall('/controls', { cookie: familyOnly.cookie })).status, 404);
  assert.equal((await get('/session', owner.cookie)).data.role, 'admin');
  assert.equal((await get('/photos', family.cookie)).status, 200);
  assert.equal((await get('/controls', family.cookie)).status, 403);
  assert.equal((await post('/capture', {}, family.cookie)).status, 403);
  assert.equal((await post('/api/schedule/test', {}, family.cookie)).status, 403);
  assert.equal((await post('/api/schedule/address', {query:'500 S Columbus Drive'}, family.cookie)).status, 403);
  assert.equal((await post('/api/schedule/outlook', {}, family.cookie)).status, 403);
  assert.equal((await post('/access/issue-invitation', {}, family.cookie)).status, 403);
  assert.deepEqual((await post('/capture', {}, owner.cookie)).data.files, ['capture.jpg']);
  assert.equal((await get('/schedule', owner.cookie)).data.enabled, false);
  const daily = { enabled: true, times: ['08:30'], timezone: 'America/Chicago' };
  assert.deepEqual((await post('/schedule', daily, owner.cookie)).data, daily);
  const invitation = await post('/access/issue-invitation', {}, owner.cookie);
  assert.equal(invitation.data.origin, origin);
  const body = { code: invitation.data.code };
  const viewer = await post('/access/redeem-invitation', body);
  assert.equal(viewer.status, 200);
  assert.equal((await post('/access/register-options', {}, viewer.cookie)).status, 403);
  assert.equal((await post('/access/redeem-invitation', body)).status, 401);
  assert.deepEqual((await get('/session', viewer.cookie)).data, { role: 'viewer', idleSeconds: 15 });
  assert.equal((await post('/preview-settings', { idleSeconds: 30 }, viewer.cookie)).status, 403);
  for (const idleSeconds of [4, 301, 15.5, '15']) {
    assert.equal((await post('/preview-settings', { idleSeconds }, owner.cookie)).status, 400);
  }
  assert.deepEqual((await post('/preview-settings', { idleSeconds: 30 }, owner.cookie)).data, { idleSeconds: 30 });
  assert.equal((await get('/session', viewer.cookie)).data.idleSeconds, 30);
  assert.deepEqual((await get('/photos', viewer.cookie)).data, [{ name: 'street.jpg' }]);
  assert.equal((await get('/settings', viewer.cookie)).status, 403);
  assert.equal((await get('/ai', viewer.cookie)).status, 403);
  assert.equal((await get('/controls', viewer.cookie)).status, 403);
  assert.equal((await get('/camera.js', viewer.cookie)).status, 403);
  assert.equal((await post('/api/focus', { x: 0.5, y: 0.5 }, viewer.cookie)).status, 403);
  assert.equal((await get('/schedule', viewer.cookie)).status, 403);
  assert.equal((await post('/schedule', { ...daily, enabled: false }, viewer.cookie)).status, 403);
  assert.equal((await get('/admin-qr.js', viewer.cookie)).status, 403);
  assert.equal((await post('/delete', { name: 'street.jpg' }, viewer.cookie)).status, 403);
  assert.equal((await post('/capture', {}, viewer.cookie)).status, 403);
  assert.equal((await post('/access/issue-invitation', {}, viewer.cookie)).status, 403);
  // The earlier failure still counts after the family member signed in.
  for (let attempt = 0; attempt < 9; attempt++) {
    assert.equal((await post('/access/login', { password: 'incorrect-camera-password' })).status, 401);
  }
  assert.equal((await post('/access/login', { password })).status, 429);
  assert.equal((await post('/access/login', { password: familyPassword })).status, 429);
});

test('limits concurrent streams and lets only the admin disconnect active viewers', { timeout: 8000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'sony-camera-stream-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await initializeAdmin(directory, password);
  const familyPassword = 'separate-family-password';
  await initializeFamily(directory, familyPassword);
  const frame = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const camera = { async preview() { return frame; } };
  const viewer = await createViewer({ origin, directory, camera, mode: 'guest' });
  const admin = await createViewer({ origin, directory, camera });
  const network = new BlockList();
  network.addAddress('127.0.0.1');
  const lan = await createViewer({ origin: 'http://livecamera.local', directory, camera,
    mode: 'lan', lanNetwork: network });
  t.after(() => { viewer.close(); admin.close(); lan.close(); });
  const port = await listen(viewer);
  const adminPort = await listen(admin);
  const lanPort = await listen(lan);
  const post = (target, path, body, cookie, site) => call(target, path, { method: 'POST', body, cookie, site });
  const owner = await post(adminPort, '/access/login', { password });
  assert.equal((await call(port, '/stream')).status, 401);
  assert.equal((await post(port, '/access/login', { password })).status, 401);
  assert.equal((await post(adminPort, '/access/login', { password: familyPassword })).status, 401);
  const family = await post(port, '/access/login', { password: familyPassword });
  const invitation = await post(adminPort, '/access/issue-invitation', {}, owner.cookie);
  const invited = await post(port, '/access/redeem-invitation', { code: invitation.data.code });
  const spare = await post(adminPort, '/access/issue-invitation', {}, owner.cookie);
  const live = () => call(adminPort, '/live-viewers', { cookie: owner.cookie });
  assert.deepEqual((await live()).data, { viewers: [] });
  assert.equal((await call(adminPort, '/live-viewers', { cookie: family.cookie })).status, 403);
  assert.equal((await call(port, '/world-map.json', { cookie: family.cookie })).status, 404);
  assert.ok((await call(adminPort, '/world-map.json', { cookie: owner.cookie })).data.some(([code]) => code === 'US'));
  const streams = [];
  t.after(() => streams.forEach((stream) => stream.destroy()));
  for (const [streamPort, headers] of [
    [port, { Host: 'camera.example.test', Cookie: family.cookie }],
    [port, { Host: 'camera.example.test', Cookie: invited.cookie }],
    [lanPort, { Host: 'livecamera.local' }],
  ]) {
    const response = await new Promise((resolve, reject) => {
      const outgoing = request({ host: '127.0.0.1', port: streamPort, path: '/stream', headers }, resolve);
      outgoing.on('error', reject);
      outgoing.end();
    });
    streams.push(response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['content-type'], 'application/octet-stream');
  }
  assert.equal((await call(port, '/stream', { cookie: family.cookie })).status, 429);
  assert.equal((await call(port, '/settings', { cookie: family.cookie })).status, 404);
  const disconnect = '/access/disconnect-viewers';
  assert.equal((await post(port, disconnect, {}, family.cookie)).status, 404);
  assert.equal((await post(adminPort, disconnect, {}, family.cookie)).status, 403);
  assert.equal((await post(adminPort, disconnect, {}, owner.cookie, 'https://wrong.example')).status, 403);
  const sessionList = () => call(adminPort, '/access/viewer-sessions', { cookie: owner.cookie });
  const active = await sessionList();
  assert.deepEqual(active.data.sessions.map(({ kind }) => kind).sort(), ['family', 'invitation']);
  assert.deepEqual((await live()).data.viewers.map(({ kind, ip }) => [kind, ip]),
    [['family', null], ['invitation', null], ['wifi', '127.0.0.1']]);
  const closed = streams.slice(0, 2).map((stream) => new Promise((resolve) => {
    stream.once('close', resolve);
    stream.resume();
  }));
  assert.deepEqual((await post(adminPort, disconnect, {}, owner.cookie)).data, { disconnected: 2 });
  await Promise.all(closed);
  assert.deepEqual((await live()).data.viewers.map(({ kind }) => kind), ['wifi']);
  assert.deepEqual((await sessionList()).data, { sessions: [] });
  for (const cookie of [family.cookie, invited.cookie]) {
    assert.equal((await call(port, '/session', { cookie })).status, 401);
    assert.equal((await call(port, '/stream', { cookie })).status, 401);
  }
  assert.equal((await call(adminPort, '/session', { cookie: owner.cookie })).data.role, 'admin');
  assert.deepEqual((await post(adminPort, disconnect, {}, owner.cookie)).data, { disconnected: 0 });
  assert.equal((await post(port, '/access/redeem-invitation', { code: spare.data.code })).status, 200);
  assert.equal((await post(port, '/access/login', { password: familyPassword })).status, 200);
});

test('keeps viewer invitations read-only and admin AI credentials private', { timeout: 8000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'sony-camera-test-'));
  let deleted = false;
  let previewCalls = 0;
  let iso = '100';
  const upstream = createServer(async (req, res) => {
    if (req.headers['x-camera-token'] !== 'camera-key') return res.writeHead(403).end();
    if (req.url === '/api/preview') {
      previewCalls++;
      return res.writeHead(200, {
        'Content-Type': 'image/jpeg', 'X-Preview-Backend': 'rust', 'X-Magnification': '5.9',
      }).end('jpeg');
    }
    if (req.url === '/api/photos/nonempty%2Fa%20%25.raw') return res.end('original');
    if (req.url === '/api/photos/street.jpg?display=1')
      return res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end('display jpeg');
    if (req.url === '/api/photos/unsafe.svg?display=1')
      return res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end('<svg/>');
    if (req.url === '/api/thumbnail/nonempty%2Fa%20%25.raw')
      return res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end('thumbnail');
    if (req.url === '/api/photos?details=1') return res.end(JSON.stringify(deleted ? [] : [{ name: 'nonempty/a %.raw' }]));
    if (req.url === '/api/settings') return res.end(JSON.stringify({ iso }));
    if (req.method !== 'POST' || req.headers.origin !== `http://127.0.0.1:${upstream.address().port}`)
      return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks));
    if (req.url === '/api/setting' && data.name === 'iso') iso = data.value;
    else if (req.url === '/api/focus' && data.x === 0.5 && data.y === 0.5)
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"locked":true}');
    else if (req.url === '/api/delete' && data.name === 'nonempty/a %.raw') deleted = true;
    else if (req.url === '/api/schedule/test')
      return res.writeHead(202, { 'Content-Type': 'application/json' }).end('{"queued":true}');
    else if (req.url === '/api/schedule/address' && data.query === '500 S Columbus Drive')
      return res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({matches:[{label:'Chicago', latitude:41.87, longitude:-87.62}]}));
    else if (req.url === '/api/schedule/outlook' && data.location?.latitude === 41.87)
      return res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({tomorrowSun:{date:'2026-11-29', sunrise:1795957200, sunset:1795989600}}));
    else return res.writeHead(404).end();
    res.end(JSON.stringify({ ok: true }));
  });
  t.after(() => upstream.close());
  t.after(() => rm(directory, { recursive: true, force: true }));
  await initializeAdmin(directory, password);
  const privatePort = await listen(upstream);
  const camera = createCamera({ port: privatePort, cameraToken: 'camera-key' });
  const server = await createViewer({ origin, directory, camera });
  const broker = await createViewer({ origin, directory, camera, mode: 'guest' });
  const socket = join(directory, 'guest.sock');
  await new Promise((resolve) => broker.listen(socket, resolve));
  const relay = createRelay(socket);
  const relayPort = await listen(relay);
  t.after(() => relay.close());
  t.after(() => broker.close());
  t.after(() => server.close());
  const port = await listen(server);
  const get = (path, cookie) => call(port, path, { cookie });
  const post = (path, body, cookie, site) => call(port, path, { method: 'POST', body, cookie, site });
  const guestGet = (path, cookie) => call(relayPort, path, { cookie });
  const guestPost = (path, body, cookie) => call(relayPort, path, { method: 'POST', body, cookie });

  const redirect = await call(relayPort, '/?view=gallery', { protocol: 'http' });
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.location, origin + '/?view=gallery');
  assert.equal((await call(relayPort, '/access/login', {
    method: 'POST', body: { password }, protocol: 'http',
  })).status, 403);
  assert.equal((await get('/photos')).status, 401);
  assert.equal((await get('/stream')).status, 401);
  assert.equal((await call(port, '/', { host: 'wrong.example.test' })).status, 403);
  assert.equal((await post('/access/login', { password }, undefined, 'https://other.example.test')).status, 403);
  const owner = await post('/access/login', { password });
  assert.equal(owner.status, 200);
  assert.match(owner.headers['set-cookie'][0], /HttpOnly.*Secure/);
  assert.equal((await get('/session', owner.cookie)).data.role, 'admin');
  assert.equal((await get('/controls')).status, 401);
  const controls = await get('/controls', owner.cookie);
  assert.equal(controls.status, 200);
  assert.match(controls.headers['content-security-policy'], /media-src 'self' blob:/);
  assert.match(controls.data.toString(), /<body data-sidedoor>/);
  assert.match(controls.data.toString(), /id="focus-target"/);
  assert.match(controls.data.toString(), /id="tab-access"[^>]*aria-controls="panel-access"/);
  assert.match(controls.data.toString(), /id="admin-console"/);
  assert.doesNotMatch(controls.data.toString(), /popovertarget="admin-menu"/);
  const viewerHome = await get('/');
  assert.equal(viewerHome.status, 200);
  assert.equal(viewerHome.headers['x-robots-tag'], 'noindex, nofollow');
  assert.equal((await guestGet('/')).headers['x-robots-tag'], 'noindex, nofollow');
  assert.match(viewerHome.headers['content-security-policy'], /media-src 'self' blob:/);
  assert.equal((await post('/api/schedule/test', {})).status, 401);
  const address = await post('/api/schedule/address', {query:'500 S Columbus Drive'}, owner.cookie);
  assert.equal(address.status, 200);
  assert.deepEqual(address.data, {matches:[{label:'Chicago', latitude:41.87, longitude:-87.62}]});
  const outlook = await post('/api/schedule/outlook', {location:{latitude:41.87, longitude:-87.62}}, owner.cookie);
  assert.equal(outlook.status, 200);
  assert.equal(outlook.data.tomorrowSun.date, '2026-11-29');
  const testCapture = await post('/api/schedule/test', {}, owner.cookie);
  assert.equal(testCapture.status, 202);
  assert.deepEqual(testCapture.data, { queued: true });
  assert.equal((await get('/admin.js')).status, 401);
  assert.equal((await get('/admin.js', owner.cookie)).status, 200);
  assert.equal((await get('/?manage=1', owner.cookie)).status, 404);
  const controlPreview = await get('/api/preview', owner.cookie);
  assert.equal(controlPreview.headers['x-magnification'], '5.9');
  assert.equal(controlPreview.data.toString(), 'jpeg');
  previewCalls = 0;
  assert.equal((await post('/api/focus', { x: 0.5, y: 0.5 }, owner.cookie)).data.locked, true);
  assert.equal((await post('/api/focus', { x: 0.5, y: 0.5 }, owner.cookie, 'https://other.example.test')).status, 403);
  assert.equal((await get('/api/advice-input', owner.cookie)).status, 404);
  const invitation = await post('/access/issue-invitation', { uses: null }, owner.cookie);
  assert.equal(invitation.status, 200);
  const redeemed = await guestPost('/access/redeem-invitation', { code: invitation.data.code });
  assert.equal(redeemed.status, 200);
  const guest = redeemed.cookie;
  assert.equal((await guestPost('/access/redeem-invitation', { code: invitation.data.code })).status, 401);
  assert.equal((await guestGet('/session', guest)).data.role, 'viewer');
  assert.equal((await guestGet('/thumbnail/nonempty%2Fa%20%25.raw')).status, 401);
  const thumbnail = await guestGet('/thumbnail/nonempty%2Fa%20%25.raw', guest);
  assert.equal(thumbnail.headers['content-type'], 'image/jpeg');
  assert.equal(thumbnail.data.toString(), 'thumbnail');
  assert.match(thumbnail.headers['cache-control'], /no-store/);
  assert.equal((await guestGet('/thumbnail/%2e%2e%2Ffile', guest)).status, 404);
  assert.equal((await guestGet('/photo/street.jpg')).status, 401);
  const original = await guestGet('/photo/street.jpg', guest);
  assert.equal(original.status, 200);
  assert.equal(original.headers['content-type'], 'image/jpeg');
  assert.match(original.headers['content-disposition'], /^inline/);
  assert.match(original.headers['cache-control'], /no-store/);
  assert.equal(original.data.toString(), 'display jpeg');
  assert.equal((await guestGet('/photo/unsafe.svg', guest)).status, 415);
  assert.equal((await guestGet('/photo/%2e%2e%2Ffile', guest)).status, 404);
  const guestStream = await new Promise((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port: relayPort, path: '/stream',
      headers: { Host: 'camera.example.test', Cookie: guest,
        'CF-Connecting-IP': '203.0.113.42', 'CF-IPCountry': 'US' } }, resolve);
    outgoing.on('error', reject);
    outgoing.end();
  });
  assert.equal(guestStream.statusCode, 200);
  const { viewers } = (await get('/live-viewers', owner.cookie)).data;
  assert.deepEqual(viewers.map(({ kind, ip, country }) => [kind, ip, country]),
    [['invitation', '203.0.113.42', 'US']]);
  guestStream.destroy();
  assert.equal((await guestGet('/session', owner.cookie)).status, 403);
  assert.equal((await guestPost('/access/logout', {}, owner.cookie)).status, 403);
  assert.equal((await guestPost('/access/login', { password })).status, 404);
  assert.equal((await guestGet('/settings', guest)).status, 404);
  assert.equal((await guestPost('/delete', { name: 'nonempty/a %.raw' }, guest)).status, 404);
  assert.equal((await guestPost('/ai', {}, guest)).status, 404);
  assert.deepEqual((await guestGet('/photos', guest)).data, [{ name: 'nonempty/a %.raw' }]);
  const downloads = await guestGet('/download/nonempty%2Fa%20%25.raw', guest);
  assert.equal(downloads.data.toString(), 'original');
  assert.match(downloads.headers['content-disposition'], /^attachment/);
  assert.match(downloads.headers['cache-control'], /no-store/);
  assert.equal((await guestGet('/download/%2e%2e%2Ffile', guest)).status, 404);
  assert.equal((await get('/settings', guest)).status, 403);
  assert.equal((await post('/setting', { name: 'iso', value: '400' }, guest)).status, 403);
  assert.equal((await post('/delete', { name: 'nonempty/a %.raw' }, guest)).status, 403);
  assert.equal((await get('/ai', guest)).status, 403);
  assert.equal((await post('/ai', {}, guest)).status, 403);
  assert.equal((await post('/access/issue-invitation', {}, guest)).status, 403);
  assert.equal((await get('/api/advice-input', owner.cookie)).status, 404);
  assert.equal((await post('/access/configure-household', { password }, owner.cookie)).status, 404);
  assert.equal((await guestGet('/preview', guest)).status, 404);
  const firstFrame = await camera.preview();
  previewCalls = 0;
  const previews = await Promise.all([camera.preview(firstFrame), camera.preview(firstFrame)]);
  assert.equal(previews[0].toString(), 'jpeg');
  assert.equal(previews[0], previews[1]);
  assert.equal(previewCalls, 1);

  const configured = await post('/ai', {
    enabled: true, provider: 'openai', model: 'vision-model', prompt: 'Lift shadows', apiKey: 'example-test-credential',
  }, owner.cookie);
  assert.equal(configured.status, 400);
  assert.equal((await get('/ai', owner.cookie)).data.hasKey, false);
  assert.ok(!JSON.stringify(configured.data).includes('example-test-credential'));
  assert.equal((await post('/setting', { name: 'iso', value: '400' }, owner.cookie)).status, 200);
  assert.equal((await get('/settings', owner.cookie)).data.iso, '400');
  assert.equal((await post('/delete', { name: 'nonempty/a %.raw' }, owner.cookie)).status, 200);
  assert.deepEqual((await guestGet('/photos', guest)).data, []);

  const sessions = await get('/access/sessions', owner.cookie);
  const activeViewer = sessions.data.sessions.find(({ admission }) => admission === 'invitation');
  assert.ok(activeViewer);
  assert.equal((await post('/access/revoke-session', { id: activeViewer.id }, owner.cookie)).status, 200);
  assert.equal((await guestGet('/photos', guest)).status, 401);

  let onDisconnect;
  const disconnected = new Promise((resolve) => { onDisconnect = resolve; });
  const received = await new Promise((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, path: '/stream',
      headers: { Host: 'camera.example.test', Cookie: owner.cookie } }, (reply) => {
      reply.on('error', () => {});
      reply.once('close', onDisconnect);
      let body = '';
      reply.on('data', (chunk) => {
        body += chunk;
        if (body.split('jpeg\r\n').length >= 3) resolve({ type: reply.headers['content-type'], body });
      });
    });
    outgoing.on('error', reject);
    t.after(() => outgoing.destroy());
    outgoing.end();
  });
  assert.equal(received.type, 'application/octet-stream');
  assert.match(received.body, /--sony-preview\r\nContent-Type: image\/jpeg/);
  assert.equal((await post('/access/logout', {}, owner.cookie)).status, 200);
  await disconnected;
});
