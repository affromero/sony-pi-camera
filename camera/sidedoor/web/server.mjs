import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, lstat, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { BlockList, createConnection, isIP, isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AccessError, AccessService, accessStateSchema, hashPassword, initialAccessState, initializeAccess, isAccessError,
  verifyPassword,
} from 'thesidedoor-core/access';
import { accessErrorStatus, cookieValue, createAccessHandler } from 'thesidedoor-core/access/http';
import { FileStateStore, withFileLock } from 'thesidedoor-core/storage';
import { createAiConfig } from '../ai-config.mjs';
import { createArchive } from './archive.mjs';
import { createCamera, photoName } from './camera.mjs';
import { sendPreviewStream } from './stream.mjs';

const cookieName = '__Host-sony-viewer';
const ownerName = 'Camera admin';
const familyName = 'Camera family';
const sharedPasswordScope = 'camera-shared-password';
const activeStreams = new WeakMap();
const liveViewers = new WeakMap();
const sessionTtlMs = 30 * 24 * 60 * 60 * 1000;
const validIdleSeconds = (value) => Number.isInteger(value) && value >= 5 && value <= 300;
const assets = new Map(await Promise.all([
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/viewer.css', 'viewer.css', 'text/css; charset=utf-8'],
  ['/viewer.js', 'viewer.js', 'text/javascript; charset=utf-8'],
  ['/timelapse.css', 'timelapse.css', 'text/css; charset=utf-8'],
  ['/timelapse.js', 'timelapse.js', 'text/javascript; charset=utf-8'],
  ['/lottie-controls.js', 'lottie-controls.js', 'text/javascript; charset=utf-8'],
  ['/vendor/lottie_light.min.js', 'vendor/lottie_light.min.js', 'text/javascript; charset=utf-8'],
  ['/lottie/toggle-switch.json', 'lottie/toggle-switch.json', 'application/json; charset=utf-8'],
  ['/lottie/toggle-switch-emerald.json', 'lottie/toggle-switch-emerald.json', 'application/json; charset=utf-8'],
  ['/lottie/toggle-switch-indigo.json', 'lottie/toggle-switch-indigo.json', 'application/json; charset=utf-8'],
  ['/lottie/play-pause.json', 'lottie/play-pause.json', 'application/json; charset=utf-8'],
  ['/lottie/loop-icon.json', 'lottie/loop-icon.json', 'application/json; charset=utf-8'],
  ['/lottie/loading-spinner.json', 'lottie/loading-spinner.json', 'application/json; charset=utf-8'],
  ['/photo-filter.js', 'photo-filter.js', 'text/javascript; charset=utf-8'],
  ['/request.js', 'request.js', 'text/javascript; charset=utf-8'],
].map(async ([path, file, type]) =>
  [path, [await readFile(new URL(file, import.meta.url)), type]])));

const ownerAccess = new Set(['issue-invitation', 'revoke-invitation', 'invitations',
  'sessions', 'revoke-session', 'viewer-sessions', 'disconnect-viewers', 'reauthenticate', 'change-password']);
const passkeyLogin = new Set(['authentication-options', 'authenticate-passkey']);
const passkeyEnrollment = new Set(['register-options', 'register-passkey']);
const guestAccessPosts = new Set(['redeem-invitation', 'login', 'logout', ...passkeyLogin, ...passkeyEnrollment]);
const accessPosts = new Set(['login', 'logout', 'redeem-invitation', 'issue-invitation',
  'revoke-invitation', 'revoke-session', 'disconnect-viewers', 'reauthenticate', 'change-password']);
const cameraRoutes = new Map([
  ['GET /photos', '/api/photos?details=1'],
  ['GET /settings', '/api/settings'],
  ['GET /schedule', '/api/schedule'],
  ['POST /schedule', '/api/schedule'],
  ['POST /setting', '/api/setting'],
  ['POST /capture', '/api/capture'],
  ['POST /delete', '/api/delete'],
]);
const controlAssets = new Map([
  ['/controls', ['camera.html', 'text/html; charset=utf-8']],
  ['/camera.js', ['camera.js', 'text/javascript; charset=utf-8']],
  ['/camera.css', ['camera.css', 'text/css; charset=utf-8']],
  ['/sun-picker.js', ['sun-picker.js', 'text/javascript; charset=utf-8']],
]);
const adminAssets = new Map([
  ['/admin.js', ['admin.js', 'text/javascript; charset=utf-8']],
  ['/admin.css', ['admin.css', 'text/css; charset=utf-8']],
]);
const controlRoutes = new Set([
  'GET /api/preview', 'GET /api/settings', 'GET /api/schedule',
  'GET /api/schedule/forecast',
  'GET /api/photos', 'GET /api/photos?details=1',
  'POST /api/capture', 'POST /api/setting', 'POST /api/focus',
  'POST /api/magnifier', 'POST /api/schedule', 'POST /api/schedule/test', 'POST /api/delete',
  'POST /api/schedule/preview', 'POST /api/schedule/address', 'POST /api/schedule/outlook',
]);

function send(response, status, value, type) {
  const body = type ? value : JSON.stringify(value);
  response.writeHead(status, { 'Content-Type': type ?? 'application/json' });
  response.end(body);
}

async function readJson(request, maxLength = 8192) {
  const length = Number(request.headers['content-length']);
  if (!Number.isInteger(length) || length < 1 || length > maxLength ||
      request.headers['content-type'] !== 'application/json') throw new AccessError('invalid');
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  try {
    const value = JSON.parse(Buffer.concat(chunks));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new AccessError('invalid');
  }
}

function accessStore(directory) {
  return new FileStateStore({
    path: join(directory, 'access.json'),
    initial: initialAccessState,
    parse: (value) => accessStateSchema.parse(value),
  });
}

function viewerKind(session, principal) {
  if (session.principalId === null && session.admission === 'invitation') return 'invitation';
  if (principal?.role === 'member' && principal.name === familyName && session.principalId === principal.id)
    return 'family';
  return null;
}

export async function initializeAdmin(directory, password) {
  return initializeAccess(accessStore(directory), 'sony-camera-admin', {
    mode: 'household',
    principals: [{
      id: randomUUID(), name: ownerName, role: 'owner', epoch: 0, createdAt: Date.now(),
      passwordHash: await hashPassword(password),
    }],
    householdPasswordHash: null,
  });
}

export async function initializeFamily(directory, password) {
  const store = accessStore(directory);
  const snapshot = await store.read();
  const owner = snapshot.principals.find(({ role, name }) => role === 'owner' && name === ownerName);
  if (snapshot.mode !== 'household' || !owner?.passwordHash) throw new Error('Configure the camera admin first');
  if (await verifyPassword(password, owner.passwordHash)) throw new Error('Choose a separate family password');
  const passwordHash = await hashPassword(password);
  return store.transact((state) => {
    if (state.mode !== 'household' || !state.principals.some((item) =>
      item.id === owner.id && item.role === 'owner' && item.passwordHash === owner.passwordHash))
      throw new Error('Camera admin account changed. Retry family setup.');
    if (state.principals.some(({ name }) => name === familyName)) return false;
    state.principals.push({
      id: randomUUID(), name: familyName, role: 'member', epoch: 0, createdAt: Date.now(), passwordHash,
    });
    return true;
  });
}

async function checkTunnelDirectory(socket) {
  const directory = dirname(socket);
  const parent = await lstat(directory);
  if (!isAbsolute(socket) || !parent.isDirectory() || await realpath(directory) !== directory ||
      parent.uid !== process.getuid() || (parent.mode & 0o777) !== 0o700)
    throw new Error('Use a private directory for the Cloudflare socket');
}

async function checkTunnelSocket(socket) {
  await checkTunnelDirectory(socket);
  const existing = await lstat(socket).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!existing) return false;
  if (!existing.isSocket() || existing.uid !== process.getuid())
    throw new Error('Unexpected file at the Cloudflare socket path');
  // Only a refused connection identifies a socket left by a stopped viewer.
  await new Promise((resolve, reject) => {
    const probe = createConnection(socket);
    const busy = () => {
      probe.destroy();
      reject(new Error('Cloudflare socket is already in use'));
    };
    probe.once('connect', busy).setTimeout(1000, busy);
    probe.once('error', error => {
      if (error.code === 'ECONNREFUSED') resolve();
      else reject(error);
    });
  });
  return true;
}

// Both processes can pass the first check while they load their settings.
// Recheck under the same lock through bind so only a stale socket is removed.
export async function listenOnTunnel(server, socket) {
  await checkTunnelDirectory(socket);
  await withFileLock(`${socket}.start`, async () => {
    if (await checkTunnelSocket(socket)) await rm(socket);
    await once(server.listen(socket), 'listening');
    try {
      await chmod(socket, 0o600);
    } catch (error) {
      server.close();
      throw error;
    }
  });
}

export async function createViewer({
  origin, directory, mode = 'admin', inviteOrigin = origin, camera, lanNetwork, lanAddress, dashboardOrigin,
  cloudflareSocket,
}) {
  const lan = mode === 'lan';
  const guest = mode === 'guest' || lan;
  const shared = mode === 'shared';
  if (cloudflareSocket) {
    if (!shared) throw new Error('Cloudflare requires a shared viewer origin');
    await checkTunnelSocket(cloudflareSocket);
  }
  const publicUrl = new URL(origin);
  if (publicUrl.protocol !== (lan ? 'http:' : 'https:') || publicUrl.origin !== origin ||
      !camera || (lan && !lanNetwork))
    throw new Error('Invalid viewer configuration');
  if (dashboardOrigin && (mode !== 'guest' || !/^https:\/\/[a-z0-9.-]+(?::\d+)?$/.test(dashboardOrigin) ||
      new URL(dashboardOrigin).origin !== dashboardOrigin))
    throw new Error('Invalid dashboard origin');
  if (!liveViewers.has(camera)) liveViewers.set(camera, new Set());
  const watching = liveViewers.get(camera);
  const allowedHosts = new Set([publicUrl.host]);
  if (lan && isIPv4(lanAddress)) {
    const ipUrl = new URL(origin);
    ipUrl.hostname = lanAddress;
    allowedHosts.add(ipUrl.host);
  }

  let store = null;
  let familyEnabled = false;
  let access = null;
  let sidedoor = null;
  let ai = null;
  if (!lan) {
    store = accessStore(directory);
    const state = await store.read();
    const owners = state.principals.filter(({ name, role }) => name === ownerName && role === 'owner');
    const members = state.principals.filter(({ name, role }) => name === familyName && role === 'member');
    if (owners.length > 1 || members.length > 1) throw new Error('Ambiguous camera roles');
    const [owner] = owners;
    const [member] = members;
    familyEnabled = Boolean(member?.passwordHash);
    if (state.mode !== 'household' || state.householdPasswordHash || !owner)
      throw new Error('Initialize the camera admin before starting the viewer');
    if (cloudflareSocket && (!owner.passwordHash || !familyEnabled))
      throw new Error('Configure both passwords before enabling the direct tunnel');
    access = new AccessService({
      store, sessionTtlMs, householdSessionTtlMs: sessionTtlMs,
      allowPrincipalAccessInHousehold: true, allowHouseholdInvitations: true,
    });
    sidedoor = createAccessHandler({
      access, origin, cookieName, name: 'Sony Live Camera',
      householdPasswordPair: shared && familyEnabled ? {
        ownerId: owner.id, memberId: member.id, previousAttemptScope: sharedPasswordScope,
      } : undefined,
    });
    ai = createAiConfig(directory);
  }
  const previewSettings = directory ? new FileStateStore({
    path: join(directory, 'preview.json'),
    initial: () => ({ idleSeconds: 15 }),
    parse(value) {
      if (!validIdleSeconds(value?.idleSeconds)) throw new Error('Invalid saved preview timeout');
      return { idleSeconds: value.idleSeconds };
    },
  }) : { read: async () => ({ idleSeconds: 15 }) };
  let checkingPassword = false;

  function clientAddress(incoming) {
    if (!cloudflareSocket || server.address() !== cloudflareSocket) return;
    const headers = incoming.headersDistinct;
    const values = headers['cf-connecting-ip'];
    if (headers['cf-worker'] || values?.length !== 1) return;
    const address = values[0];
    if (!address.includes('%') && isIP(address)) return address;
  }

  function browserRequest(request, body) {
    const headers = new Headers();
    for (const name of ['cookie', 'origin', 'sec-fetch-site']) {
      if (request.headers[name]) headers.set(name, request.headers[name]);
    }
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    return new Request(origin, { method: request.method, headers,
      body: body === undefined ? undefined : JSON.stringify(body) });
  }

  function requestToken(request) {
    const token = cookieValue(browserRequest({ headers: request.headers, method: 'GET' }), cookieName);
    if (!/^[\w-]{43}$/.test(token ?? '')) throw new AccessError('unauthorized');
    return token;
  }

  async function authenticate(request, ownerOnly, principalOnly = false) {
    if (lan) {
      if (ownerOnly || principalOnly) throw new AccessError('forbidden');
      return { role: 'viewer' };
    }
    const token = requestToken(request);
    const { principal, session } = await access.authenticate(token);
    const admin = session.principalId !== null && principal?.role === 'owner' && session.principalId === principal.id;
    if (admin && !guest) return { role: 'admin' };
    if (!(guest || shared) || ownerOnly || (principalOnly && !principal) || !viewerKind(session, principal))
      throw new AccessError('forbidden');
    return { role: 'viewer', kind: viewerKind(session, principal) };
  }

  function viewerSessions(state, token) {
    const { principal, session } = access.sessionFromState(state, token);
    if (principal?.role !== 'owner' || session.principalId !== principal.id)
      throw new AccessError('forbidden');
    const family = state.principals.find(({ name, role }) => name === familyName && role === 'member');
    const now = Date.now();
    return state.sessions.flatMap((item) => {
      const kind = viewerKind(item, family);
      return kind && item.expiresAt > now ? [{ id: item.id, expiresAt: item.expiresAt, kind }] : [];
    });
  }

  async function handleAccess(request, response, action) {
    const loginWithPasskey = passkeyLogin.has(action);
    const enrollPasskey = passkeyEnrollment.has(action);
    const passkeyAction = loginWithPasskey || enrollPasskey;
    if (guest && !familyEnabled && (passkeyAction || action === 'login'))
      return send(response, 404, { error: 'Not found.' });
    if (!passkeyAction && !shared && action !== 'login' && action !== 'logout' &&
        guest !== (action === 'redeem-invitation'))
      return send(response, 404, { error: 'Not found.' });
    if (!(request.method === 'GET' && ['invitations', 'sessions', 'viewer-sessions'].includes(action)) &&
        !(request.method === 'POST' && (accessPosts.has(action) || passkeyAction)))
      return send(response, 404, { error: 'Not found.' });
    if (ownerAccess.has(action)) await authenticate(request, true);
    if (enrollPasskey) await authenticate(request, false, true);
    if (guest && action === 'logout') await authenticate(request, false);
    let body;
    if (request.method === 'POST') {
      body = await readJson(request, passkeyAction ? 64_000 : 8192);
      if (action === 'login') {
        body = shared && familyEnabled ? { password: body.password } :
          { name: guest ? familyName : ownerName, password: body.password };
      }
      if (action === 'issue-invitation') body = { uses: 1 };
      if (action === 'redeem-invitation') body = { code: body.code };
    }
    if (action === 'viewer-sessions')
      return send(response, 200, { sessions: viewerSessions(await store.read(), requestToken(request)) });
    if (action === 'disconnect-viewers') {
      const token = requestToken(request);
      const disconnected = await store.transact((current) => {
        const ids = new Set(viewerSessions(current, token).map(({ id }) => id));
        current.sessions = current.sessions.filter(({ id }) => !ids.has(id));
        return ids.size;
      });
      return send(response, 200, { disconnected });
    }
    const check = ['login', 'reauthenticate', 'change-password'].includes(action);
    if (check && checkingPassword) return send(response, 429, { error: 'Try again shortly.' });
    if (check) checkingPassword = true;
    try {
      if (action === 'change-password' && typeof body.password === 'string') {
        const family = (await store.read()).principals.find(({ name }) => name === familyName);
        if (family?.passwordHash && await verifyPassword(body.password, family.passwordHash))
          return send(response, 400, { error: 'Choose a password different from the family password.' });
      }
      const address = action === 'login' ? clientAddress(request) : undefined;
      const result = await sidedoor(browserRequest(request, body), action, address);
      if (action === 'login' && result.status === 429) {
        const seconds = Number(result.headers.get('Retry-After'));
        if (Number.isInteger(seconds) && seconds > 0) response.setHeader('Retry-After', seconds);
      }
      if (action === 'authenticate-passkey' && result.ok) {
        const { principal } = await result.clone().json();
        const allowed = principal?.role === 'owner' && !guest ||
          principal?.role === 'member' && principal.name === familyName && (guest || shared);
        if (!allowed) throw new AccessError('forbidden');
      }
      const cookies = result.headers.getSetCookie();
      if (cookies.length) response.setHeader('Set-Cookie', cookies);
      if (action === 'issue-invitation' && result.ok)
        return send(response, result.status, { ...(await result.json()), origin: inviteOrigin });
      if (result.ok && (action === 'register-options' || action === 'authentication-options')) {
        const ceremony = await result.json();
        ceremony.options.hints = ['client-device'];
        return send(response, result.status, ceremony);
      }
      send(response, result.status, Buffer.from(await result.arrayBuffer()), 'application/json');
    } finally {
      if (check) checkingPassword = false;
    }
  }

  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, (request, response) => {
    handle(request, response).catch((error) => {
      if (response.headersSent || response.destroyed) return response.destroy();
      const status = isAccessError(error) ? accessErrorStatus(error) : 503;
      send(response, status, { error: status === 503 ? 'Camera viewer unavailable.' : error.code });
    });
  });

  async function handle(request, response) {
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (lan) response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (!lan) {
      response.setHeader('Strict-Transport-Security', 'max-age=31536000');
      response.setHeader('X-Robots-Tag', 'noindex, nofollow');
    }
    response.setHeader('Content-Security-Policy',
      "default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    if (!allowedHosts.has(request.headers.host)) return send(response, 403, { error: 'Forbidden.' });
    if (lan && (!request.socket.remoteAddress || request.socket.remoteFamily !== 'IPv4' ||
        !lanNetwork.check(request.socket.remoteAddress, 'ipv4') ||
        request.headers['sec-fetch-site'] === 'cross-site' ||
        ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'cf-connecting-ip']
          .some((header) => request.headers[header] !== undefined)))
      return send(response, 403, { error: 'Local Wi-Fi access only.' });
    const path = request.url;
    if (request.headers['x-forwarded-proto'] === 'http') {
      if (request.method !== 'GET' && request.method !== 'HEAD')
        return send(response, 403, { error: 'Use HTTPS to access the camera.' });
      if (!path.startsWith('/') || path.startsWith('//'))
        return send(response, 400, { error: 'Invalid request path.' });
      response.writeHead(301, { Location: origin + path }).end();
      return;
    }
    const route = request.method + ' ' + path;
    const accessAction = path.startsWith('/access/') ? path.slice(8) : null;
    const photoRoute = request.method === 'GET' && /^\/(thumbnail|depth|photo|download)\/([^/?]+)(\?clean=1)?$/.exec(path);
    const timelapseMedia = (request.method === 'GET' || request.method === 'HEAD') &&
      /^\/timelapse\/(sunrise|sunset|sun|all)(?:\/(clean|flow|flow-clean))?(?:\?v=[0-9a-f]{1,16})?$/.exec(path);
    const timelapsePoster = request.method === 'GET' &&
      /^\/timelapse\/(sunrise|sunset|sun|all)\/poster(?:\?v=[0-9a-f]{1,16})?$/.exec(path);
    const timelapseDownload = request.method === 'GET' &&
      /^\/timelapse\/(sunrise|sunset|sun|all)(?:\/(flow|flow-clean)\/download|(?:\/(clean))?\/download(?:\?fps=(0\.5|1|3|5|10))?)$/.exec(path);
    if (guest && !(request.method === 'GET' && (
      ['/', '/viewer.css', '/viewer.js', '/timelapse.css', '/timelapse.js', '/lottie-controls.js',
        '/vendor/lottie_light.min.js', '/lottie/toggle-switch.json', '/lottie/toggle-switch-emerald.json',
        '/lottie/toggle-switch-indigo.json', '/lottie/play-pause.json', '/lottie/loop-icon.json',
        '/lottie/loading-spinner.json', '/photo-filter.js', '/request.js',
        '/session', '/photos', '/stream', '/timelapse'].includes(path) ||
      (!lan && path === '/passkey-client.js') ||
      photoRoute ||
      timelapsePoster ||
      timelapseDownload
    )) && !timelapseMedia && !(!lan && request.method === 'POST' && guestAccessPosts.has(accessAction)))
      return send(response, 404, { error: 'Not found.' });
    if (request.method === 'POST' && (request.headers.origin !== origin ||
        request.headers['sec-fetch-site'] === 'cross-site')) return send(response, 403, { error: 'Forbidden.' });
    if (accessAction !== null) return handleAccess(request, response, accessAction);
    if (route === 'GET /passkey-client.js') {
      const script = await readFile(new URL('passkey-client.js', import.meta.url));
      return send(response, 200, script, 'text/javascript; charset=utf-8');
    }
    if (route === 'GET /admin-qr.js') {
      await authenticate(request, true);
      const script = await readFile(new URL('admin-qr.js', import.meta.url));
      return send(response, 200, script, 'text/javascript; charset=utf-8');
    }
    if (request.method === 'GET' && assets.has(path)) {
      const [body, type] = assets.get(path);
      if (path === '/') {
        const guestAttr = guest ? ' data-guest' : '';
        const lanAttr = lan ? ' data-lan' : '';
        const familyAttr = !lan && familyEnabled && (guest || shared) ? ' data-family' : '';
        const backLink = dashboardOrigin
          ? `<p><a href="${dashboardOrigin}/">Back to Pi dashboard</a></p>` : '';
        const page = body.toString().replace('<body>', `<body${guestAttr}${familyAttr}${lanAttr}>`)
          .replace('<!-- dashboard-return -->', backLink);
        return send(response, 200, page, type);
      }
      return send(response, 200, body, type);
    }
    if (request.method === 'GET' && adminAssets.has(path)) {
      await authenticate(request, true);
      const [file, type] = adminAssets.get(path);
      return send(response, 200, await readFile(new URL(file, import.meta.url)), type);
    }
    if (request.method === 'GET' && controlAssets.has(path)) {
      await authenticate(request, true);
      const [file, type] = controlAssets.get(path);
      let content = await readFile(new URL('../../' + file, import.meta.url), 'utf8');
      if (path === '/controls') {
        response.setHeader('Referrer-Policy', 'strict-origin');
        response.setHeader('Content-Security-Policy',
          "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; " +
          "img-src 'self' blob: data:; media-src 'self' blob:; worker-src blob:; connect-src 'self' https://tile.openstreetmap.org; " +
          "script-src 'self' https://cdn.jsdelivr.net; style-src 'self' https://cdn.jsdelivr.net");
        const menu = await readFile(new URL('admin-menu.html', import.meta.url), 'utf8');
        content = content.replace('<body>', '<body data-sidedoor>')
          .replace('</head>', '<link rel="stylesheet" href="/admin.css"><link rel="stylesheet" href="/timelapse.css"><script defer src="/vendor/lottie_light.min.js"></script><script type="module" src="/admin.js"></script></head>')
          .replace('<!-- camera-administration -->', menu);
      }
      return send(response, 200, content, type);
    }
    const controlPhoto = request.method === 'GET' &&
      /^\/api\/(photos|thumbnail|depth)\/([^/?]+)(?:\?((?:display=1|clean=1)(?:&(?:display=1|clean=1))?))?$/.exec(path);
    if (controlRoutes.has(route) || controlPhoto) {
      await authenticate(request, true);
      const name = controlPhoto && photoName(controlPhoto[2]);
      if (controlPhoto && !name) return send(response, 404, { error: 'Photo unavailable.' });
      const photoQuery = controlPhoto ? new URLSearchParams(controlPhoto[3] || '') : null;
      const wantClean = photoQuery?.get('clean') === '1';
      const wantDisplay = photoQuery?.get('display') === '1';
      if (controlPhoto?.[1] === 'depth') {
        const jpeg = camera.depth ? await camera.depth(name, wantClean) : null;
        if (jpeg) return send(response, 200, jpeg, 'image/jpeg');
        return send(response, 404, { error: 'Depth map unavailable.' });
      }
      const body = request.method === 'POST' ? await readJson(request, 4096) : undefined;
      const result = controlPhoto?.[1] === 'photos'
        ? await camera.download(name, response, wantDisplay, wantClean)
        : await camera.cameraControl(path, response, body);
      if (result !== 200) send(response, result, { error: 'Camera request failed.' });
      return;
    }
    if (route === 'GET /session') {
      const auth = await authenticate(request, false);
      return send(response, 200, { role: auth.role, ...(await previewSettings.read()) });
    }
    if (route === 'GET /live-viewers' || route === 'GET /world-map.json') {
      await authenticate(request, true);
      if (route === 'GET /live-viewers') return send(response, 200, { viewers: [...watching] });
      const map = await readFile(new URL('world-map.json', import.meta.url));
      return send(response, 200, map, 'application/json');
    }
    if (route === 'POST /preview-settings') {
      await authenticate(request, true);
      const { idleSeconds } = await readJson(request);
      if (!validIdleSeconds(idleSeconds))
        return send(response, 400, { error: 'Enter a timeout from 5 to 300 seconds.' });
      const settings = await previewSettings.transact((current) => {
        current.idleSeconds = idleSeconds;
        return current;
      });
      return send(response, 200, settings);
    }
    if (route === 'GET /stream') {
      const authorize = () => authenticate(request, false);
      const auth = await authorize();
      const count = activeStreams.get(camera) ?? 0;
      if (count >= 3) return send(response, 429, { error: 'Camera streams are busy.' });
      activeStreams.set(camera, count + 1);
      const viaRelay = !lan && request.socket.remoteAddress === undefined;
      const address = viaRelay ? request.headers['cf-connecting-ip'] : request.socket.remoteAddress;
      const country = viaRelay ? request.headers['cf-ipcountry'] : null;
      const viewer = {
        kind: lan ? 'wifi' : auth.kind,
        ip: (lan || viaRelay) && typeof address === 'string' && isIP(address) ? address : null,
        country: typeof country === 'string' && /^[A-Z]{2}$/.test(country) && country !== 'XX' ? country : null,
        since: Date.now(),
      };
      try {
        const onStart = auth.role === 'viewer' ? () => watching.add(viewer) : undefined;
        if (!await sendPreviewStream(response, camera, authorize, onStart))
          send(response, 503, { error: 'Rust preview stream unavailable.' });
      } finally {
        watching.delete(viewer);
        activeStreams.set(camera, activeStreams.get(camera) - 1);
      }
      return;
    }
    if (route === 'POST /ai/check') {
      await authenticate(request, true);
      const result = await ai.test(await readJson(request, 8192));
      return send(response, 200, result);
    }
    if (route === 'GET /ai' || route === 'POST /ai') {
      await authenticate(request, true);
      if (request.method === 'GET') return send(response, 200, await ai.read());
      const result = await ai.update(await readJson(request, 8192));
      return send(response, result ? 200 : 400, result ?? { error: 'Choose a provider, model and photo goal, then pass the model test before saving.' });
    }
    if (cameraRoutes.has(route)) {
      await authenticate(request, route !== 'GET /photos');
      const body = request.method === 'POST' ? await readJson(request) : undefined;
      if (route === 'POST /delete' && (typeof body.name !== 'string' || !photoName(encodeURIComponent(body.name))))
        return send(response, 400, { error: 'Invalid photo name.' });
      if (route === 'POST /setting' && (typeof body.name !== 'string' || typeof body.value !== 'string'))
        return send(response, 400, { error: 'Invalid setting.' });
      const result = await camera.json(cameraRoutes.get(route), body);
      return send(response, result.status, result.data);
    }
    if (route === 'GET /timelapse') {
      await authenticate(request, false);
      const manifest = camera.timelapseManifest ? await camera.timelapseManifest() : { updatedAt: null, streams: [] };
      return send(response, 200, manifest);
    }
    if (timelapseMedia) {
      await authenticate(request, false);
      const status = camera.streamTimelapse
        ? await camera.streamTimelapse(timelapseMedia[1], request, response, {
          variant: timelapseMedia[2] ?? 'raw',
        })
        : 404;
      if (status === 404 && !response.headersSent) send(response, 404, { error: 'Timelapse unavailable.' });
      return;
    }
    if (timelapsePoster) {
      await authenticate(request, false);
      const status = camera.timelapsePoster
        ? await camera.timelapsePoster(timelapsePoster[1], response)
        : 404;
      if (status !== 200 && !response.headersSent) send(response, status, { error: 'Timelapse unavailable.' });
      return;
    }
    if (timelapseDownload) {
      await authenticate(request, false);
      const flowVariant = timelapseDownload[2];
      const cleanVariant = timelapseDownload[3];
      const variant = flowVariant ?? cleanVariant ?? 'raw';
      const status = camera.streamTimelapse
        ? await camera.streamTimelapse(timelapseDownload[1], request, response, {
          attachment: true,
          variant,
          fps: flowVariant ? null : (timelapseDownload[4] ?? null),
        })
        : 404;
      if (status !== 200 && status !== 206 && !response.headersSent) {
        send(response, status, { error: 'Timelapse unavailable.' });
      }
      return;
    }
    if (photoRoute) {
      await authenticate(request, false);
      const name = photoName(photoRoute[2]);
      const wantClean = Boolean(photoRoute[3]);
      if (name) {
        if (photoRoute[1] === 'thumbnail') {
          if (wantClean) return send(response, 404, { error: 'Thumbnail unavailable.' });
          const jpeg = await camera.thumbnail(name);
          if (jpeg) return send(response, 200, jpeg, 'image/jpeg');
          return send(response, 404, { error: 'Thumbnail unavailable.' });
        }
        if (photoRoute[1] === 'depth') {
          const jpeg = camera.depth ? await camera.depth(name, wantClean) : null;
          if (jpeg) return send(response, 200, jpeg, 'image/jpeg');
          return send(response, 404, { error: 'Depth map unavailable.' });
        }
        const status = await camera.download(name, response, photoRoute[1] === 'photo', wantClean);
        if (status !== 200) send(response, status, { error: 'Photo unavailable.' });
        return;
      }
    }
    send(response, 404, { error: 'Not found.' });
  }
  return server;
}

async function startLanViewer(options, origin, cidr, { fatal = false } = {}) {
  try {
    const [address, prefix, extra] = (cidr ?? '').split('/');
    if (!isIPv4(address) || !/^(?:[1-9]|[12]\d|3[0-2])$/.test(prefix ?? '') || extra !== undefined)
      throw new Error('Set LAN_VIEWER_CIDR to the Wi-Fi interface IPv4 address and prefix from ip -4 addr.');
    const lanNetwork = new BlockList();
    lanNetwork.addSubnet(address, Number(prefix), 'ipv4');
    const lan = await createViewer({ ...options, origin, mode: 'lan', lanNetwork, lanAddress: address });
    const listen = () => lan.listen(Number(new URL(origin).port || 80), address);
    lan.on('error', (error) => {
      console.error('LAN viewer:', error.code);
      if (error.code === 'EADDRNOTAVAIL') setTimeout(listen, 10000);
      else if (fatal) process.exit(1);
    });
    listen();
  } catch (error) {
    console.error('LAN viewer:', error.message);
    if (fatal) throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const directory = process.env.STATE_DIRECTORY || '';
  if (['setup', 'setup-family'].includes(process.argv[2])) {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 1024) throw new Error('Password is too long');
      chunks.push(chunk);
    }
    const password = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
    const family = process.argv[2] === 'setup-family';
    const initialize = family ? initializeFamily : initializeAdmin;
    const account = family ? 'Camera family viewer' : 'Camera admin';
    if (!await initialize(directory, password)) throw new Error(account + ' already exists');
    console.log(account + ' configured.');
  } else {
    const tokenPath = process.env.CAMERA_TOKEN_FILE || join(homedir(), '.config/sony-pi-camera/camera-token');
    const cameraToken = (await readFile(tokenPath, 'utf8')).trim();
    if (!cameraToken) throw new Error('Configure a camera key');
    const archive = (process.env.PHOTO_ARCHIVE_DIR || process.env.TIMELAPSE_DIR)
      ? createArchive({
        photosDir: process.env.PHOTO_ARCHIVE_DIR || '',
        cacheDir: process.env.PHOTO_CACHE_DIR || '',
        timelapseDir: process.env.TIMELAPSE_DIR || '',
        syncCommand: process.env.PHOTO_SYNC_COMMAND || '',
      })
      : null;
    const camera = createCamera({
      cameraToken,
      port: Number(process.env.PI_CAMERA_PORT ?? 8765),
      upstream: process.env.CAMERA_UPSTREAM || undefined,
      archive,
    });
    const options = { directory: directory || undefined, camera };
    const adminOrigin = process.env.ADMIN_ORIGIN;
    const viewerOrigin = process.env.VIEWER_ORIGIN;
    const familyOrigin = process.env.FAMILY_VIEWER_ORIGIN;
    const lanOrigin = process.env.LAN_VIEWER_ORIGIN;
    if (!adminOrigin && !viewerOrigin && !familyOrigin && !lanOrigin)
      throw new Error('Configure at least one viewer origin');
    const shared = Boolean(viewerOrigin && adminOrigin === viewerOrigin);
    if (familyOrigin && [adminOrigin, viewerOrigin].includes(familyOrigin))
      throw new Error('The family-only viewer needs a separate origin');
    const direct = process.env.CAMERA_CLOUDFLARE_TUNNEL === '1';
    if (direct && !shared) throw new Error('Cloudflare requires a shared viewer origin');
    if (adminOrigin && !shared) {
      const admin = await createViewer({ ...options, origin: adminOrigin, inviteOrigin: viewerOrigin ?? adminOrigin });
      admin.listen(join(process.env.RUNTIME_DIRECTORY, 'admin.sock'));
    }
    if (viewerOrigin) {
      const brokerPath = join(process.env.RUNTIME_DIRECTORY, 'guest.sock');
      const broker = await createViewer({
        ...options, origin: viewerOrigin, mode: shared ? 'shared' : 'guest',
        cloudflareSocket: direct ? brokerPath : undefined,
      });
      if (direct) await listenOnTunnel(broker, brokerPath);
      else broker.listen(brokerPath, async () => { await chmod(brokerPath, 0o660); });
    }
    if (familyOrigin) {
      const family = await createViewer({
        ...options, mode: 'guest', origin: familyOrigin, dashboardOrigin: process.env.FAMILY_DASHBOARD_ORIGIN,
      });
      const familyPath = join(process.env.RUNTIME_DIRECTORY, 'family.sock');
      family.listen(familyPath, async () => { await chmod(familyPath, 0o660); });
    }
    if (lanOrigin) {
      await startLanViewer(options, lanOrigin, process.env.LAN_VIEWER_CIDR, {
        fatal: !adminOrigin && !viewerOrigin && !familyOrigin,
      });
    }
  }
}
