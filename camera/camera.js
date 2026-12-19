const $ = id => document.getElementById(id);
for (const [id, hint] of Object.entries({
  'mag-select': 'Drag over the live preview to choose an area to magnify',
  'mag-exit': 'Exit magnification and show the full camera frame',
  'mag-level': 'Current camera magnification',
  'schedule-retry': 'Try to load the saved schedule again',
  'photo-kind': 'Filter photos by sunrise, sunset, fixed schedule, or manual capture',
  'photo-from': 'Show photos saved on or after this date',
  'photo-through': 'Show photos saved on or before this date',
  'photo-sort': 'Choose whether newer or older photos come first',
  'modal-zoom': 'Switch between fitting the photo and viewing it at full size',
  'modal-download': 'Download the original photo file',
  'modal-delete': 'Delete this saved copy from the Pi',
  'modal-close': 'Return to the photo gallery',
})) $(id).title = hint;
const sidedoor = document.body.hasAttribute('data-sidedoor');
const tabNames = sidedoor ? ['live', 'schedule', 'photos', 'access'] : ['live', 'schedule', 'photos'];
const rawHash = location.hash.slice(1).toLowerCase();
const hashIsTab = ['live', 'schedule', 'photos', 'access'].includes(rawHash);
let token = sidedoor ? '' : (!hashIsTab && location.hash.slice(1)) || sessionStorage.getItem('camera-token');
const connected = () => sidedoor || Boolean(token);
if (!sidedoor && location.hash && !hashIsTab) {
  sessionStorage.setItem('camera-token', token);
  history.replaceState(null, '', location.pathname + location.search);
}
let activeTab = tabNames.includes(rawHash) ? rawHash : 'live';
const frameInterval = sidedoor ? 100 : 50;
let operation = '';
let externalBusy = false;
let pendingPreview = null;
let previewTimer;
let previewRequest;
let previewAsleep = false;
let previewDelay = frameInterval;
let imageUrl;
let modalSdUrl;
let modalHdUrl;
let modalDepthUrl;
let modalName;
let modalViewMode = 'sd';
let modalLastPhotoMode = 'sd';
let modalPreferClean = false;
let modalTrafficAnim = null;
let modalTrafficEndFrame = 0;
let modalTrafficPending = false;
let modalTrafficOnState = false;
let modalSdBlob = null;
let modalHdBlob = null;
let modalTransitionRequest = null;
const depthJetCache = new Map();
const depthSourceCache = new Map();
const overview = document.createElement('canvas');
overview.id = 'mag-map';
overview.width = 160;
overview.height = 107;
overview.hidden = true;
overview.setAttribute('aria-label', 'Magnified area within the full frame');
$('preview').parentElement.append(overview);
const fullFrame = overview.cloneNode();
let selecting = false;
let dragging = null;
let magnified = false;
let displayedViewport = null;
function updateShutter() {
  $('capture').disabled = !displayedViewport || selecting;
}
function updateActivity() {
  const message = operation || (externalBusy ? 'Camera in use. Waiting…' : '');
  $('camera-controls').disabled = Boolean(message);
  $('camera-activity').hidden = !message;
  $('camera-activity').textContent = message;
}
async function withCamera(label, action) {
  if (operation || externalBusy) return;
  operation = label;
  updateActivity();
  clearTimeout(previewTimer);
  try {
    await pendingPreview;
    if (!externalBusy) await action();
  } finally {
    operation = '';
    updateActivity();
    schedulePreview(externalBusy ? Math.max(500, previewDelay) : 0);
  }
}
const surface = $('focus-target');
function selectionMode(enabled) {
  selecting = enabled;
  updateShutter();
  dragging = null;
  surface.classList.toggle('select-area', enabled);
  surface.setAttribute('aria-label', enabled ? 'Choose magnifier area. Enter selects the center.' : 'Focus on live preview. Enter focuses at the center.');
  surface.title = enabled ? 'Drag to select an area or tap a point' : 'Click or tap to focus';
  $('mag-select').textContent = enabled ? 'Cancel selection' : 'Select area to magnify';
  $('mag-help').textContent = enabled ? 'Drag a box around your subject, or tap its center.' : '';
  $('mag-selection').hidden = true;
  if (enabled) {
    $('focus-marker').hidden = true;
    surface.scrollIntoView({block:'nearest'});
    surface.focus({preventScroll:true});
  }
}
$('mag-select').onclick = () => selectionMode(!selecting);
async function moveMagnifier(request) {
  const label = request.action === 'exit' ? 'Returning to full frame…' : 'Magnifying selection…';
  await withCamera(label, async () => {
    try {
      await post('/api/magnifier', request);
      selectionMode(false);
    } catch (error) {
      selectionMode(false);
      $('mag-help').textContent = error.message;
    } finally {
      await refreshAfterFramingChange();
    }
  });
}
$('mag-exit').onclick = () => moveMagnifier({action:'exit'});
function previewGeometry() {
  const img = $('preview');
  const box = img.getBoundingClientRect();
  const scale = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
  const width = img.naturalWidth * scale, height = img.naturalHeight * scale;
  return {box, width, height, left:(box.width-width)/2, top:(box.height-height)/2};
}
function selectionPoint(event) {
  const g = previewGeometry();
  const clamp = value => Math.max(0, Math.min(1, value));
  return {x:clamp((event.clientX-g.box.left-g.left)/g.width), y:clamp((event.clientY-g.box.top-g.top)/g.height)};
}
surface.onpointerdown = event => {
  if (!selecting || operation || externalBusy || dragging || event.button !== 0) return;
  const {box,width,height,left,top} = previewGeometry();
  if (event.clientX < box.left + left || event.clientX > box.left + left + width ||
      event.clientY < box.top + top || event.clientY > box.top + top + height) return;
  dragging = {...selectionPoint(event), id:event.pointerId};
  surface.setPointerCapture(event.pointerId);
};
surface.onpointermove = event => {
  if (dragging?.id !== event.pointerId) return;
  const end = selectionPoint(event), g = previewGeometry(), rect = $('mag-selection');
  rect.style.left = g.left + Math.min(dragging.x,end.x)*g.width + 'px';
  rect.style.top = g.top + Math.min(dragging.y,end.y)*g.height + 'px';
  rect.style.width = Math.abs(dragging.x-end.x)*g.width + 'px';
  rect.style.height = Math.abs(dragging.y-end.y)*g.height + 'px';
  rect.hidden = false;
};
surface.onpointerup = event => {
  if (dragging?.id !== event.pointerId) return;
  const start = dragging, end = selectionPoint(event);
  dragging = null;
  const {width,height} = previewGeometry();
  const spanX = Math.abs(start.x-end.x), spanY = Math.abs(start.y-end.y);
  const tap = spanX*width < 5 && spanY*height < 5;
  moveMagnifier({action:'region', x:(start.x+end.x)/2, y:(start.y+end.y)/2,
    width:tap ? 0 : spanX, height:tap ? 0 : spanY});
};
surface.onpointercancel = () => { dragging = null; $('mag-selection').hidden = true; };
surface.onkeydown = event => {
  if (event.key === 'Escape' && selecting && !operation) selectionMode(false);
};
function showMagnifier(response, frame) {
  const ratio = Number(response.headers.get('X-Magnification')) || 1;
  const active = ratio > 1;
  if (magnified && !active) $('preview-status').textContent = 'Tap to focus';
  if (active) $('preview-status').textContent = 'Capture this crop';
  const x = Number(response.headers.get('X-Magnifier-X'));
  const y = Number(response.headers.get('X-Magnifier-Y'));
  displayedViewport = {ratio,x,y};
  const label = active ? 'Take cropped photo' : 'Take photo';
  $('capture').setAttribute('aria-label', label);
  $('capture').title = label;
  updateShutter();
  overview.hidden = !active;
  if (active && selecting) selectionMode(false);
  magnified = active;
  $('mag-select').hidden = active;
  $('mag-select').disabled = false;
  $('mag-exit').hidden = !active;
  $('mag-level').textContent = ratio + '×';
  $('focus-target').hidden = active;
  if (!active) {
    fullFrame.getContext('2d').drawImage(frame, 0, 0, 160, 107);
    return;
  }
  $('focus-marker').hidden = true;
  const ctx = overview.getContext('2d');
  ctx.drawImage(fullFrame, 0, 0);
  ctx.strokeStyle = '#ff9500';
  ctx.lineWidth = 2;
  ctx.strokeRect((x - 0.5 / ratio) * 160, (y - 0.5 / ratio) * 107, 160 / ratio, 107 / ratio);
}
async function api(path, options = {}) {
  const headers = sidedoor ? options.headers : {'X-Camera-Token': token || '', ...options.headers};
  const response = await fetch(path, {...options, headers});
  if (!response.ok) {
    if (sidedoor && (response.status === 401 || response.status === 403)) location.replace('/');
    if (response.status === 409) {
      externalBusy = true;
      updateActivity();
    }
    const data = await response.json();
    const error = new Error(data.error || 'Camera unavailable');
    error.status = response.status;
    throw error;
  }
  return response;
}
async function post(path, value, signal) { return api(path, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(value), signal}); }
function schedulePreview(delay = previewDelay) {
  clearTimeout(previewTimer);
  if (!connected() || document.hidden || activeTab !== 'live' || previewAsleep || operation || pendingPreview) return;
  previewTimer = setTimeout(async () => {
    if (document.hidden || activeTab !== 'live' || previewAsleep || operation) return;
    pendingPreview = readPreview(false);
    try {
      await pendingPreview;
    } finally {
      pendingPreview = null;
      schedulePreview();
    }
  }, delay);
}
async function refreshAfterFramingChange() {
  displayedViewport = null;
  updateShutter();
  surface.disabled = true;
  $('mag-select').disabled = $('mag-exit').disabled = true;
  if (!document.hidden && activeTab === 'live' && !previewAsleep) await readPreview(true);
}
async function readPreview(afterOperation) {
  let url;
  const request = new AbortController();
  previewRequest = request;
  const stale = () => request.signal.aborted || document.hidden || activeTab !== 'live' || previewAsleep || (operation && !afterOperation);
  try {
    const response = await api('/api/preview', {signal:request.signal});
    const blob = await response.blob();
    if (stale()) return;
    const frame = new Image();
    url = URL.createObjectURL(blob);
    frame.src = url;
    await frame.decode();
    if (stale()) return;
    $('preview').src = url;
    $('preview').hidden = false;
    surface.disabled = false;
    $('mag-exit').disabled = false;
    showMagnifier(response, frame);
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = url;
    url = null;
    $('preview-message').hidden = true;
    $('status').textContent = 'Connected';
    $('status').title = '';
    if (externalBusy) {
      externalBusy = false;
      updateActivity();
    }
    previewDelay = frameInterval;
  } catch (error) {
    if (stale() || error.status === 409) return;
    previewDelay = Math.min(4000, Math.max(500, previewDelay * 2));
    displayedViewport = null;
    updateShutter();
    if (selecting) selectionMode(false);
    $('mag-select').disabled = true;
    overview.hidden = true;
    surface.hidden = true;
    $('focus-marker').hidden = true;
    $('status').textContent = error.message.includes('Could not claim') ? 'Camera busy. Retrying.' : 'Camera unavailable. Retrying.';
    $('status').title = error.message;
    $('preview').hidden = true;
    $('preview-message').hidden = false;
    $('preview-message').textContent = 'Preview unavailable';
  } finally {
    if (previewRequest === request) previewRequest = undefined;
    if (url) URL.revokeObjectURL(url);
  }
}
const sleepPreview = $('admin-preview-sleep');
sleepPreview.onclick = () => {
  previewAsleep = !previewAsleep;
  sleepPreview.textContent = previewAsleep ? 'Resume preview' : 'Sleep preview';
  sleepPreview.title = previewAsleep ? 'Resume the live camera preview' : 'Pause live preview until you resume it';
  $('preview-message').hidden = false;
  $('preview-message').textContent = previewAsleep ? 'Preview asleep' : 'Connecting to camera…';
  $('preview-status').textContent = previewAsleep ? 'Paused' : 'Live preview';
  if (!previewAsleep) {
    schedulePreview(0);
    return;
  }
  clearTimeout(previewTimer);
  previewRequest?.abort();
  displayedViewport = null;
  selectionMode(false);
  surface.hidden = true;
  overview.hidden = true;
  $('focus-marker').hidden = true;
  $('mag-select').disabled = $('mag-exit').disabled = true;
  $('preview').removeAttribute('src');
  if (imageUrl) URL.revokeObjectURL(imageUrl);
  imageUrl = null;
};
const labels = {
  iso: 'ISO',
  shutterspeed: 'Shutter speed',
  'f-number': 'Aperture',
  exposurecompensation: 'Exposure compensation',
  exposuremetermode: 'Metering mode',
  whitebalance: 'White balance',
  colortemperature: 'Color temperature',
  liveviewsettingeffect: 'Live view display',
  focusmode: 'Focus mode',
  focusarea: 'Focus area',
  capturemode: 'Drive mode',
  imagequality: 'Image quality',
  imagesize: 'Image size',
  aspectratio: 'Aspect ratio',
  sensorcrop: 'APS-C crop (1.5×)',
};
const settingHints = {
  exposurecompensation: 'Set on the camera’s physical exposure compensation dial.',
  colortemperature: 'Available when White balance is set to Choose Color Temperature.',
  liveviewsettingeffect: 'On simulates exposure in preview; Off keeps the preview bright.',
  focusmode: 'On the camera, set Pre-AF to Off to keep the lens still during preview.',
  sensorcrop: 'Set on camera under APS-C/Super 35mm. The 35mm prime has a fixed focal length.',
};
function formatSettingOption(name, value) {
  if (name !== 'colortemperature') return value || 'Unavailable';
  if (value === '0') return 'Inactive';
  return value ? `${value} K` : 'Unavailable';
}
$('focus-target').onclick = async event => {
  if (operation || externalBusy || magnified) return;
  if (selecting) {
    if (!event.detail) moveMagnifier({action:'region',x:0.5,y:0.5,width:0,height:0});
    return;
  }
  const target = $('focus-target');
  const img = $('preview');
  if (!img.naturalWidth || target.disabled) return;
  const {box,width,height,left,top} = previewGeometry();
  const x = event.detail ? (event.clientX - box.left - left) / width : 0.5;
  const y = event.detail ? (event.clientY - box.top - top) / height : 0.5;
  if (x < 0 || x > 1 || y < 0 || y > 1) return;
  await withCamera('Focusing…', async () => {
    const marker = $('focus-marker');
    marker.hidden = true;
    try {
      const result = await (await post('/api/focus', {x,y})).json();
      marker.style.left = (left + result.x * width) / box.width * 100 + '%';
      marker.style.top = (top + result.y * height) / box.height * 100 + '%';
      marker.dataset.locked = String(result.locked);
      marker.hidden = false;
      $('preview-status').textContent = result.locked ? 'Focus locked' : 'Focus lock unconfirmed';
    } catch (error) {
      $('preview-status').textContent = error.message;
    }
  });
};
async function downloadPhoto(name) {
  const blob = await (await api(`/api/photos/${encodeURIComponent(name)}`)).blob();
  const url = URL.createObjectURL(blob); const link = document.createElement('a');
  link.href = url; link.download = name.split('/').at(-1); link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function fileSize(bytes) {
  if (bytes < 1000) return bytes + ' B';
  if (bytes < 1000000) return (bytes / 1000).toFixed(1) + ' kB';
  return (bytes / 1000000).toFixed(1) + ' MB';
}
let originalRequest;
let hdRequest;
let visiblePhotos = [];
let modalIndex = -1;
let modalPhotoMeta = null;
const photoCache = new Map();
const photoCacheLifetime = 3 * 60 * 1000;
function rasterMime(name, headerType) {
  if (headerType && headerType.startsWith('image/')) return headerType;
  const lower = name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}
function storePhotoCache(cacheKey, blob, full) {
  const existing = photoCache.get(cacheKey);
  const entry = {
    sdBlob: full ? (existing?.sdBlob ?? null) : blob,
    hdBlob: full ? blob : (existing?.hdBlob ?? null),
    expires: Date.now() + photoCacheLifetime,
  };
  photoCache.delete(cacheKey);
  photoCache.set(cacheKey, entry);
  if (photoCache.size > 4) photoCache.delete(photoCache.keys().next().value);
  setTimeout(() => {
    if (photoCache.get(cacheKey)?.expires <= Date.now()) photoCache.delete(cacheKey);
  }, photoCacheLifetime);
}
async function readResponseBlob(response, signal, onProgress, fallbackMime) {
  const total = Number(response.headers.get('Content-Length'));
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (signal.aborted || !$('photo-dialog').open) return null;
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      if (onProgress) onProgress(received, total);
    }
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks, {type: fallbackMime || response.headers.get('Content-Type')});
}
function buildJetLut() {
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    lut[i * 3] = Math.round(Math.max(0, Math.min(1, 1.5 - Math.abs(4 * t - 3))) * 255);
    lut[i * 3 + 1] = Math.round(Math.max(0, Math.min(1, 1.5 - Math.abs(4 * t - 2))) * 255);
    lut[i * 3 + 2] = Math.round(Math.max(0, Math.min(1, 1.5 - Math.abs(4 * t - 1))) * 255);
  }
  return lut;
}
const JET_LUT = buildJetLut();
async function renderJetDepthBlob(depthImg) {
  const width = depthImg.naturalWidth || depthImg.width || 1;
  const height = depthImg.naturalHeight || depthImg.height || 1;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(depthImg, 0, 0, width, height);
  const frame = ctx.getImageData(0, 0, width, height);
  const data = frame.data;
  for (let i = 0; i < data.length; i += 4) {
    const offset = data[i] * 3;
    data[i] = JET_LUT[offset];
    data[i + 1] = JET_LUT[offset + 1];
    data[i + 2] = JET_LUT[offset + 2];
    data[i + 3] = 255;
  }
  ctx.putImageData(frame, 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.95));
  return { blob, width, height };
}
function storeDepthJetCache(cacheKey, entry) {
  depthJetCache.delete(cacheKey);
  depthJetCache.set(cacheKey, entry);
  if (depthJetCache.size > 6) depthJetCache.delete(depthJetCache.keys().next().value);
}
function storeDepthSourceCache(cacheKey, depthImg) {
  depthSourceCache.delete(cacheKey);
  depthSourceCache.set(cacheKey, depthImg);
  if (depthSourceCache.size > 6) depthSourceCache.delete(depthSourceCache.keys().next().value);
}
async function decodeObjectUrl(url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}
function abortModalTransition() {
  cancelHdSplash();
  hdRequest?.abort();
  hdRequest = null;
  modalTransitionRequest?.abort();
  modalTransitionRequest = null;
}
function fileStem(name) {
  const base = String(name || 'photo').split('/').pop();
  return base.replace(/\.[^.]+$/, '') || base;
}
function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function setModalSdState(state, label = 'SD', title = '') {
  const button = $('modal-sd');
  if (!button) return;
  if (state === 'hidden') {
    button.hidden = true;
    button.dataset.state = '';
    button.disabled = true;
    return;
  }
  button.hidden = false;
  button.dataset.state = state;
  button.disabled = state === 'loading';
  button.setAttribute('aria-pressed', String(state === 'active'));
  button.title = title;
  const text = button.querySelector('.modal-hd-label');
  if (text) text.textContent = label;
}
function setModalHdState(state, label = 'HD', title = '') {
  const button = $('modal-hd');
  if (!button) return;
  if (state === 'hidden') {
    button.hidden = true;
    button.dataset.state = '';
    button.disabled = true;
    return;
  }
  button.hidden = false;
  button.dataset.state = state;
  button.disabled = state === 'loading';
  button.setAttribute('aria-pressed', String(state === 'ready' && modalViewMode === 'hd'));
  button.title = title;
  const text = button.querySelector('.modal-hd-label');
  if (text) text.textContent = label;
}
function setModalDepthState(state, label = 'Depth', title = '') {
  const button = $('modal-depth');
  if (!button) return;
  if (state === 'hidden') {
    button.hidden = true;
    button.dataset.state = '';
    button.disabled = true;
    return;
  }
  button.hidden = false;
  button.dataset.state = state;
  button.disabled = state === 'loading' || state === 'unavailable';
  button.setAttribute('aria-pressed', String(state === 'active'));
  button.title = title;
  const text = button.querySelector('.modal-hd-label');
  if (text) text.textContent = label;
}
function ensureModalTrafficLottie() {
  if (!sidedoor || modalTrafficAnim || modalTrafficPending) return;
  const container = $('modal-traffic-switch');
  if (!container || typeof window.lottie?.loadAnimation !== 'function') return;
  modalTrafficPending = true;
  void fetch('/lottie/toggle-switch-emerald.json', { credentials: 'same-origin' })
    .then(res => (res.ok ? res.json() : null))
    .then(data => {
      if (!data) return;
      modalTrafficAnim = window.lottie.loadAnimation({
        container,
        renderer: 'svg',
        loop: false,
        autoplay: false,
        animationData: data,
      });
      modalTrafficEndFrame = Math.max(0, Math.round(modalTrafficAnim.totalFrames) - 1);
      container.classList.add('has-lottie');
      modalTrafficAnim.goToAndStop(modalTrafficOnState ? modalTrafficEndFrame : 0, true);
    })
    .catch(() => {})
    .finally(() => { modalTrafficPending = false; });
}
function setModalTrafficState(visible, clean, animate = false) {
  const wrap = $('modal-traffic');
  if (!wrap) return;
  wrap.hidden = !visible;
  const nextOn = Boolean(clean);
  wrap.setAttribute('data-selected', nextOn ? '1' : '0');
  $('modal-traffic-on')?.setAttribute('aria-pressed', String(!nextOn));
  $('modal-traffic-off')?.setAttribute('aria-pressed', String(nextOn));
  const changed = nextOn !== modalTrafficOnState;
  modalTrafficOnState = nextOn;
  if (visible) ensureModalTrafficLottie();
  if (!modalTrafficAnim) return;
  const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!animate || !changed || reduced) {
    modalTrafficAnim.goToAndStop(nextOn ? modalTrafficEndFrame : 0, true);
  } else {
    modalTrafficAnim.playSegments(nextOn ? [0, modalTrafficEndFrame] : [modalTrafficEndFrame, 0], true);
  }
}
function modalHeaderText(title, dims, modeLabel, clean) {
  const suffix = clean ? ' · No traffic' : '';
  return `${title} · ${dims} · ${modeLabel}${suffix}`;
}
function updateModalDownloadTooltip() {
  const btn = $('modal-download');
  const zoomBtn = $('modal-zoom');
  if (!btn) return;
  const actual = $('modal-photo')?.parentElement?.classList.contains('actual-size');
  if (zoomBtn) {
    zoomBtn.title = actual
      ? 'Fit the currently displayed view to the window'
      : 'Zoom the currently displayed view to 100% pixel size';
  }
  if (!modalPhotoMeta) {
    btn.title = 'Download the currently displayed image';
    return;
  }
  const cleanDesc = modalPhotoMeta.clean ? ' (No traffic)' : '';
  if (modalViewMode === 'depth' && modalPhotoMeta.depthDims) {
    btn.title = `Download the Jet colormap depth map currently shown${cleanDesc} (${modalPhotoMeta.depthDims}, JPEG)`;
  } else if (modalViewMode === 'hd') {
    btn.title = `Download the full-resolution photo currently shown${cleanDesc} (${modalPhotoMeta.fullDims || modalPhotoMeta.sdDims}, ${fileSize(modalPhotoMeta.bytes)})`;
  } else {
    btn.title = `Download the SD preview image currently shown${cleanDesc} (${modalPhotoMeta.sdDims}). Click HD first to download the full-resolution original.`;
  }
}
function syncModalViewButtons() {
  if (!modalPhotoMeta) return;
  if (modalPhotoMeta.hasSdOption) {
    setModalSdState(
      modalViewMode === 'sd' ? 'active' : 'available',
      'SD',
      modalViewMode === 'sd'
        ? `Showing fast SD preview (${modalPhotoMeta.sdDims})`
        : `Switch back to fast SD preview${modalPhotoMeta.sdDims ? ` (${modalPhotoMeta.sdDims})` : ''} with inverse depth reveal`,
    );
  } else {
    setModalSdState('hidden');
  }
  if (modalPhotoMeta.hasHdOption) {
    if (modalPhotoMeta.isFullOriginal) {
      setModalHdState(
        'ready',
        'HD',
        modalViewMode === 'hd'
          ? `Showing full-resolution original (${modalPhotoMeta.fullDims})`
          : `Switch to full-resolution original (${modalPhotoMeta.fullDims}) with 3s depth reveal`,
      );
    } else {
      setModalHdState('available', 'HD', `Load full-resolution original (${fileSize(modalPhotoMeta.bytes)}) with 3s depth reveal`);
    }
  } else {
    setModalHdState('hidden');
  }
  if (modalPhotoMeta.depthUnavailable) {
    setModalDepthState('unavailable', 'Depth', 'Depth map is not available for this photo yet');
  } else if (modalViewMode === 'depth') {
    setModalDepthState('active', 'Depth', 'Transform back to photo view with inverse depth reveal');
  } else if (modalPhotoMeta.hasHdOption) {
    setModalDepthState('available', 'Depth', 'Transform photo into Apple Depth Pro 2 Jet colormap');
  } else {
    setModalDepthState('hidden');
  }
  updateModalDownloadTooltip();
}
async function runModalDepthTransition({
  toUrl,
  toImage = null,
  depthSource,
  direction,
  blurFrom,
  tint,
  signal,
  onStart,
}) {
  const img = $('modal-photo');
  const viewport = img.parentElement;
  const stage = viewport?.parentElement;
  const wasZoomed = viewport?.classList.contains('actual-size');
  if (wasZoomed || !stage || !img.complete || img.naturalWidth <= 0) return;
  const targetImg = toImage || await decodeObjectUrl(toUrl);
  if (signal.aborted || !$('photo-dialog').open) return;
  onStart?.();
  await playDepthHdSplash({
    img,
    stage,
    lowSource: img,
    highSource: targetImg,
    depthSource,
    signal,
    durationMs: 3000,
    direction,
    blurFrom,
    tint,
  });
}
async function showSdView({ animate = true } = {}) {
  if (!modalPhotoMeta || !modalPhotoMeta.hasSdOption) return;
  if (modalViewMode === 'sd' && !modalTransitionRequest && !hdRequest) return;
  const fromMode = modalViewMode;
  abortModalTransition();
  const { name, encoded, cacheKey, clean } = modalPhotoMeta;
  const request = new AbortController();
  modalTransitionRequest = request;
  try {
    const depthPromise = animate ? fetchDepthImage(encoded, request.signal, cacheKey, clean) : Promise.resolve(null);
    let sdImg = null;
    if (!modalSdUrl) {
      setModalSdState('loading', 'SD…', 'Loading fast SD preview…');
      const response = await api(`/api/photos/${encoded}?display=1${clean ? '&clean=1' : ''}`, { signal: request.signal });
      const blob = await response.blob();
      if (request.signal.aborted || !$('photo-dialog').open || modalName !== name) return;
      modalSdBlob = blob;
      modalSdUrl = URL.createObjectURL(blob);
      storePhotoCache(cacheKey, blob, false);
      sdImg = await decodeObjectUrl(modalSdUrl);
      if (request.signal.aborted || !$('photo-dialog').open || modalName !== name) return;
      modalPhotoMeta.sdDims = `${sdImg.naturalWidth} × ${sdImg.naturalHeight}`;
    }
    if (animate && fromMode !== 'sd') {
      const depthImg = await depthPromise;
      if (request.signal.aborted || !$('photo-dialog').open || modalName !== name) return;
      await runModalDepthTransition({
        toUrl: modalSdUrl,
        toImage: sdImg,
        depthSource: depthImg,
        direction: -1,
        blurFrom: 0,
        tint: fromMode === 'depth' ? [0.68, 0.86, 1.0] : [0.56, 0.84, 1.0],
        signal: request.signal,
        onStart: () => setModalSdState('loading', 'Switching SD…', 'Transforming back to SD preview…'),
      });
      if (request.signal.aborted || !$('photo-dialog').open || modalName !== name) return;
    }
    const legend = $('modal-depth-legend');
    if (legend) legend.hidden = true;
    $('modal-photo').src = modalSdUrl;
    modalViewMode = 'sd';
    modalLastPhotoMode = 'sd';
    $('modal-name').textContent = modalHeaderText(modalPhotoMeta.title, modalPhotoMeta.sdDims, 'SD', clean);
    syncModalViewButtons();
  } catch {
    if (!request.signal.aborted && $('photo-dialog').open && modalName === name) syncModalViewButtons();
  } finally {
    if (modalTransitionRequest === request) modalTransitionRequest = null;
  }
}
async function showHdView({ animate = true } = {}) {
  if (!modalPhotoMeta || !modalHdUrl) return;
  if (modalViewMode === 'hd' && !modalTransitionRequest && !hdRequest) return;
  const fromMode = modalViewMode;
  abortModalTransition();
  const { name, encoded, cacheKey, clean } = modalPhotoMeta;
  const request = new AbortController();
  modalTransitionRequest = request;
  try {
    if (animate && fromMode !== 'hd') {
      const depthImg = await fetchDepthImage(encoded, request.signal, cacheKey, clean);
      if (request.signal.aborted || !$('photo-dialog').open || modalName !== name) return;
      const isFromDepth = fromMode === 'depth';
      await runModalDepthTransition({
        toUrl: modalHdUrl,
        depthSource: depthImg,
        direction: isFromDepth ? -1 : 1,
        blurFrom: isFromDepth ? 0 : 1,
        tint: isFromDepth ? [0.68, 0.86, 1.0] : [0.56, 0.84, 1.0],
        signal: request.signal,
        onStart: () => setModalHdState('loading', 'Enhancing HD…', isFromDepth ? 'Transforming depth map back to HD…' : 'Applying depth-ordered HD reveal…'),
      });
      if (request.signal.aborted || !$('photo-dialog').open || modalName !== name) return;
    }
    const legend = $('modal-depth-legend');
    if (legend) legend.hidden = true;
    $('modal-photo').src = modalHdUrl;
    modalViewMode = 'hd';
    modalLastPhotoMode = 'hd';
    $('modal-name').textContent = modalHeaderText(modalPhotoMeta.title, modalPhotoMeta.fullDims, 'Original', clean);
    syncModalViewButtons();
  } catch {
    if (!request.signal.aborted && $('photo-dialog').open && modalName === name) syncModalViewButtons();
  } finally {
    if (modalTransitionRequest === request) modalTransitionRequest = null;
  }
}
function showPhotoViewMode() {
  if (!modalPhotoMeta) return;
  if (modalLastPhotoMode === 'hd' && modalHdUrl) {
    void showHdView();
    return;
  }
  if (modalSdUrl || modalPhotoMeta.hasSdOption) {
    void showSdView();
    return;
  }
  if (modalHdUrl) void showHdView();
}
async function toggleDepthView() {
  if (!modalPhotoMeta) return;
  if (modalViewMode === 'depth') {
    showPhotoViewMode();
    return;
  }
  abortModalTransition();
  const { name, encoded, title, cacheKey, clean } = modalPhotoMeta;
  const request = new AbortController();
  modalTransitionRequest = request;
  setModalDepthState('loading', 'Depth…', 'Loading Apple Depth Pro 2 depth map…');
  try {
    let depthImg = depthSourceCache.get(cacheKey) || null;
    let jet = depthJetCache.get(cacheKey);
    if (!jet || !depthImg) {
      depthImg = depthImg || await fetchDepthImage(encoded, request.signal, cacheKey, clean);
      if (request.signal.aborted || !$('photo-dialog').open || modalName !== name) return;
      if (!depthImg) {
        modalPhotoMeta.depthUnavailable = true;
        syncModalViewButtons();
        return;
      }
      if (!jet) {
        jet = await renderJetDepthBlob(depthImg);
        if (request.signal.aborted || !$('photo-dialog').open || modalName !== name) return;
        storeDepthJetCache(cacheKey, jet);
      }
    }
    const nextDepthUrl = URL.createObjectURL(jet.blob);
    let depthJetImg;
    try {
      depthJetImg = await decodeObjectUrl(nextDepthUrl);
    } catch {
      URL.revokeObjectURL(nextDepthUrl);
      throw new Error('decode failed');
    }
    if (request.signal.aborted || !$('photo-dialog').open || modalName !== name) {
      URL.revokeObjectURL(nextDepthUrl);
      return;
    }
    await runModalDepthTransition({
      toUrl: nextDepthUrl,
      toImage: depthJetImg,
      depthSource: depthImg,
      direction: 1,
      blurFrom: 0,
      tint: [0.44, 0.94, 0.88],
      signal: request.signal,
      onStart: () => setModalDepthState('loading', 'Mapping depth…', 'Transforming photo into Jet depth map…'),
    });
    if (request.signal.aborted || !$('photo-dialog').open || modalName !== name) {
      URL.revokeObjectURL(nextDepthUrl);
      return;
    }
    if (modalDepthUrl) URL.revokeObjectURL(modalDepthUrl);
    modalDepthUrl = nextDepthUrl;
    modalPhotoMeta.depthBlob = jet.blob;
    modalPhotoMeta.depthDims = `${jet.width} × ${jet.height}`;
    modalViewMode = 'depth';
    const img = $('modal-photo');
    img.src = modalDepthUrl;
    const legend = $('modal-depth-legend');
    if (legend) legend.hidden = false;
    $('modal-name').textContent = modalHeaderText(title, modalPhotoMeta.depthDims, 'Depth (Jet)', clean);
    syncModalViewButtons();
  } catch {
    if (!request.signal.aborted && $('photo-dialog').open && modalName === name) {
      setModalDepthState('available', 'Depth', 'Retry loading depth map visualization');
    }
  } finally {
    if (modalTransitionRequest === request) modalTransitionRequest = null;
  }
}
function updateModalNav() {
  const total = visiblePhotos.length;
  const idx = modalName ? visiblePhotos.findIndex(item => item.name === modalName) : -1;
  modalIndex = idx;
  const prev = $('modal-prev');
  const next = $('modal-next');
  const counter = $('modal-counter');
  const showNav = total > 1 && idx !== -1;
  if (prev) {
    prev.hidden = !showNav;
    prev.disabled = !showNav || idx <= 0;
  }
  if (next) {
    next.hidden = !showNav;
    next.disabled = !showNav || idx >= total - 1;
  }
  if (counter) {
    counter.hidden = !showNav;
    counter.textContent = showNav ? `${idx + 1} / ${total}` : '';
  }
}
function stepModalPhoto(delta) {
  if (!$('photo-dialog').open || modalIndex === -1) return;
  const targetIndex = modalIndex + delta;
  if (targetIndex < 0 || targetIndex >= visiblePhotos.length) return;
  const target = visiblePhotos[targetIndex];
  void openPhoto(target.name, target.bytes, target.saved, Boolean(target.hasClean));
}
function photoProgress(received, total) {
  const bar = $('load-progress');
  if (total > 0) {
    bar.value = Math.min(100, received / total * 100);
    $('load-percent').textContent = Math.floor(bar.value) + '%';
    $('load-bytes').textContent = fileSize(received) + ' of ' + fileSize(total);
  } else {
    bar.removeAttribute('value');
    $('load-percent').textContent = 'Loading photo';
    $('load-bytes').textContent = fileSize(received);
  }
}
let hdSplashCancel = null;
function cancelHdSplash() {
  hdSplashCancel?.();
  hdSplashCancel = null;
}
function containedImageRect(img, stage) {
  const stageRect = stage.getBoundingClientRect();
  const imgRect = img.getBoundingClientRect();
  const natW = img.naturalWidth || imgRect.width || 1;
  const natH = img.naturalHeight || imgRect.height || 1;
  const scale = Math.min(imgRect.width / natW, imgRect.height / natH);
  const width = natW * scale;
  const height = natH * scale;
  return {
    left: imgRect.left - stageRect.left + (imgRect.width - width) / 2,
    top: imgRect.top - stageRect.top + (imgRect.height - height) / 2,
    width,
    height,
  };
}
function fallbackDepthCanvas() {
  const c = document.createElement('canvas');
  c.width = 4;
  c.height = 256;
  const ctx = c.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, '#000000');
  grad.addColorStop(1, '#ffffff');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 4, 256);
  return c;
}
function fitSourceForTexture(source, maxDim) {
  const w = source.naturalWidth || source.width || 1;
  const h = source.naturalHeight || source.height || 1;
  const longest = Math.max(w, h);
  if (longest <= maxDim) return source;
  const scale = maxDim / longest;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return c;
}
function playDepthHdSplash({
  img,
  stage,
  lowSource,
  highSource,
  depthSource,
  signal,
  durationMs = 3000,
  direction = 1,
  blurFrom = 1,
  tint = [0.56, 0.84, 1.0],
}) {
  cancelHdSplash();
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const box = containedImageRect(img, stage);
  if (reduced || box.width < 16 || box.height < 16 || signal.aborted) return Promise.resolve();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = document.createElement('canvas');
  canvas.className = 'hd-splash-canvas';
  canvas.dataset.direction = direction > 0 ? 'forward' : 'inverse';
  canvas.style.left = `${box.left}px`;
  canvas.style.top = `${box.top}px`;
  canvas.style.width = `${box.width}px`;
  canvas.style.height = `${box.height}px`;
  canvas.width = Math.max(2, Math.round(box.width * dpr));
  canvas.height = Math.max(2, Math.round(box.height * dpr));
  stage.append(canvas);

  const gl = canvas.getContext('webgl', { alpha: true, antialias: false, premultipliedAlpha: false });
  if (!gl) {
    // 2D fallback: smooth directional reveal wave.
    const ctx = canvas.getContext('2d');
    return new Promise((resolve) => {
      let raf = 0;
      const start = performance.now();
      const cleanup = () => {
        if (raf) cancelAnimationFrame(raf);
        canvas.remove();
        if (hdSplashCancel === cleanup) hdSplashCancel = null;
        resolve();
      };
      hdSplashCancel = cleanup;
      signal.addEventListener('abort', cleanup, { once: true });
      const draw = (now) => {
        if (signal.aborted) { cleanup(); return; }
        const raw = Math.min(1, (now - start) / durationMs);
        const eased = raw < 0.5 ? 2 * raw * raw : 1 - ((-2 * raw + 2) ** 2) / 2;
        const cutY = direction > 0 ? Math.round(canvas.height * eased) : Math.round(canvas.height * (1 - eased));
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(lowSource, 0, 0, canvas.width, canvas.height);
        ctx.save();
        ctx.beginPath();
        if (direction > 0) ctx.rect(0, 0, canvas.width, cutY);
        else ctx.rect(0, cutY, canvas.width, canvas.height - cutY);
        ctx.clip();
        ctx.drawImage(highSource, 0, 0, canvas.width, canvas.height);
        ctx.restore();
        const grad = ctx.createLinearGradient(0, Math.max(0, cutY - 28), 0, Math.min(canvas.height, cutY + 28));
        grad.addColorStop(0, 'rgba(158, 218, 255, 0)');
        grad.addColorStop(0.5, `rgba(210, 240, 255, ${(0.72 * Math.sin(raw * Math.PI)).toFixed(3)})`);
        grad.addColorStop(1, 'rgba(158, 218, 255, 0)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, cutY - 28, canvas.width, 56);
        if (raw < 1) raf = requestAnimationFrame(draw);
        else cleanup();
      };
      raf = requestAnimationFrame(draw);
    });
  }

  const vsSrc = `
    attribute vec2 aPos;
    varying vec2 vUv;
    void main() {
      vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
      gl_Position = vec4(aPos, 0.0, 1.0);
    }
  `;
  const fsSrc = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uLow;
    uniform sampler2D uHigh;
    uniform sampler2D uDepth;
    uniform float uProgress;
    uniform float uEnvelope;
    uniform float uTime;
    uniform float uDirection;
    uniform float uBlurFrom;
    uniform vec3 uTint;
    uniform vec2 uTexel;
    void main() {
      vec2 dStep = uTexel * 6.0;
      float rawDepth = (
        texture2D(uDepth, vUv).r * 0.28 +
        texture2D(uDepth, clamp(vUv + vec2(dStep.x, 0.0), 0.0, 1.0)).r * 0.12 +
        texture2D(uDepth, clamp(vUv - vec2(dStep.x, 0.0), 0.0, 1.0)).r * 0.12 +
        texture2D(uDepth, clamp(vUv + vec2(0.0, dStep.y), 0.0, 1.0)).r * 0.12 +
        texture2D(uDepth, clamp(vUv - vec2(0.0, dStep.y), 0.0, 1.0)).r * 0.12 +
        texture2D(uDepth, clamp(vUv + dStep, 0.0, 1.0)).r * 0.06 +
        texture2D(uDepth, clamp(vUv - dStep, 0.0, 1.0)).r * 0.06 +
        texture2D(uDepth, clamp(vUv + vec2(dStep.x, -dStep.y), 0.0, 1.0)).r * 0.06 +
        texture2D(uDepth, clamp(vUv + vec2(-dStep.x, dStep.y), 0.0, 1.0)).r * 0.06
      );
      float d = uDirection > 0.0 ? rawDepth : (1.0 - rawDepth);
      float ripple = 0.012 * sin(vUv.x * 14.0 - uTime * 3.8 * uDirection) * uEnvelope;
      float wave = uProgress + ripple;
      float dist = d - wave;
      float reveal = smoothstep(0.075, -0.045, dist);
      float crest = exp(-pow(dist / 0.052, 2.0)) * uEnvelope;
      float core = exp(-pow(dist / 0.022, 2.0)) * uEnvelope;
      vec2 grad = vec2(
        texture2D(uDepth, clamp(vUv + vec2(dStep.x, 0.0), 0.0, 1.0)).r -
        texture2D(uDepth, clamp(vUv - vec2(dStep.x, 0.0), 0.0, 1.0)).r,
        texture2D(uDepth, clamp(vUv + vec2(0.0, dStep.y), 0.0, 1.0)).r -
        texture2D(uDepth, clamp(vUv - vec2(0.0, dStep.y), 0.0, 1.0)).r
      );
      vec2 refractUv = clamp(vUv + grad * crest * 0.04 * uDirection, 0.0, 1.0);
      vec2 blurOff = uTexel * (2.6 * uEnvelope * uBlurFrom);
      vec3 lowCol = uBlurFrom > 0.5 ? (
        texture2D(uLow, refractUv).rgb * 0.4 +
        texture2D(uLow, clamp(refractUv + vec2(blurOff.x, 0.0), 0.0, 1.0)).rgb * 0.15 +
        texture2D(uLow, clamp(refractUv - vec2(blurOff.x, 0.0), 0.0, 1.0)).rgb * 0.15 +
        texture2D(uLow, clamp(refractUv + vec2(0.0, blurOff.y), 0.0, 1.0)).rgb * 0.15 +
        texture2D(uLow, clamp(refractUv - vec2(0.0, blurOff.y), 0.0, 1.0)).rgb * 0.15
      ) : texture2D(uLow, refractUv).rgb;
      vec3 highCol = texture2D(uHigh, refractUv).rgb;
      vec3 color = mix(lowCol, highCol, reveal);
      color += uTint * (crest * 0.30) + vec3(0.95, 0.99, 1.0) * (core * 0.34);
      gl_FragColor = vec4(color, 1.0);
    }
  `;
  const compile = (type, src) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  };
  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) {
    canvas.remove();
    return Promise.resolve();
  }
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    canvas.remove();
    return Promise.resolve();
  }
  const maxTex = Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 2048);
  const makeTexture = (unit, source) => {
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, fitSourceForTexture(source, maxTex));
    return tex;
  };
  const textures = [
    makeTexture(0, lowSource),
    makeTexture(1, highSource),
    makeTexture(2, depthSource || fallbackDepthCanvas()),
  ];
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.useProgram(program);
  const locPos = gl.getAttribLocation(program, 'aPos');
  gl.enableVertexAttribArray(locPos);
  gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);
  gl.uniform1i(gl.getUniformLocation(program, 'uLow'), 0);
  gl.uniform1i(gl.getUniformLocation(program, 'uHigh'), 1);
  gl.uniform1i(gl.getUniformLocation(program, 'uDepth'), 2);
  gl.uniform1f(gl.getUniformLocation(program, 'uDirection'), direction > 0 ? 1.0 : -1.0);
  gl.uniform1f(gl.getUniformLocation(program, 'uBlurFrom'), blurFrom ? 1.0 : 0.0);
  gl.uniform3f(gl.getUniformLocation(program, 'uTint'), tint[0], tint[1], tint[2]);
  gl.uniform2f(gl.getUniformLocation(program, 'uTexel'), 1 / canvas.width, 1 / canvas.height);
  const locProgress = gl.getUniformLocation(program, 'uProgress');
  const locEnvelope = gl.getUniformLocation(program, 'uEnvelope');
  const locTime = gl.getUniformLocation(program, 'uTime');
  gl.viewport(0, 0, canvas.width, canvas.height);

  return new Promise((resolve) => {
    let raf = 0;
    const start = performance.now();
    const cleanup = () => {
      if (raf) cancelAnimationFrame(raf);
      for (const tex of textures) gl.deleteTexture(tex);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      canvas.remove();
      if (hdSplashCancel === cleanup) hdSplashCancel = null;
      resolve();
    };
    hdSplashCancel = cleanup;
    signal.addEventListener('abort', cleanup, { once: true });
    const render = (now) => {
      if (signal.aborted) { cleanup(); return; }
      const raw = Math.min(1, (now - start) / durationMs);
      const eased = raw < 0.5 ? 2 * raw * raw : 1 - ((-2 * raw + 2) ** 2) / 2;
      const progress = -0.14 + eased * 1.3;
      const envIn = Math.min(1, raw / 0.08);
      const envOut = Math.min(1, (1 - raw) / 0.12);
      gl.uniform1f(locProgress, progress);
      gl.uniform1f(locEnvelope, envIn * envOut);
      gl.uniform1f(locTime, (now - start) / 1000);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      if (raw < 1) raf = requestAnimationFrame(render);
      else cleanup();
    };
    raf = requestAnimationFrame(render);
  });
}
async function fetchDepthImage(encoded, signal, cacheKey, clean = false) {
  if (cacheKey && depthSourceCache.has(cacheKey)) return depthSourceCache.get(cacheKey);
  let url;
  try {
    const response = await api(`/api/depth/${encoded}${clean ? '?clean=1' : ''}`, { signal });
    const blob = await response.blob();
    if (signal.aborted) return null;
    url = URL.createObjectURL(blob);
    const depthImg = new Image();
    depthImg.src = url;
    await depthImg.decode();
    URL.revokeObjectURL(url);
    if (cacheKey) storeDepthSourceCache(cacheKey, depthImg);
    return depthImg;
  } catch {
    if (url) URL.revokeObjectURL(url);
    return null;
  }
}
async function loadOriginalPhoto() {
  if (!modalPhotoMeta) return;
  if (modalHdUrl) {
    await showHdView();
    return;
  }
  const fromMode = modalViewMode;
  abortModalTransition();
  const {name, bytes, encoded, title, cacheKey, sdDims, clean} = modalPhotoMeta;
  const request = new AbortController();
  hdRequest = request;
  setModalHdState('loading', 'HD 0%', 'Loading full-resolution original…');
  try {
    const depthPromise = fetchDepthImage(encoded, request.signal, cacheKey, clean);
    const fullResponse = await api(`/api/photos/${encoded}${clean ? '?clean=1' : ''}`, {signal:request.signal});
    const mime = rasterMime(name, fullResponse.headers.get('Content-Type'));
    const fullBlob = await readResponseBlob(
      fullResponse,
      request.signal,
      (received, total) => {
        const expected = total > 0 ? total : bytes;
        const pct = expected > 0 ? Math.min(99, Math.floor(received / expected * 100)) : 0;
        setModalHdState('loading', expected > 0 ? `HD ${pct}%` : 'Loading HD…', 'Loading full-resolution original…');
      },
      mime,
    );
    if (!fullBlob || request.signal.aborted || !$('photo-dialog').open || modalName !== name) return;
    const upgradedUrl = URL.createObjectURL(fullBlob);
    const upgraded = new Image();
    upgraded.src = upgradedUrl;
    try {
      await upgraded.decode();
    } catch {
      URL.revokeObjectURL(upgradedUrl);
      throw new Error('decode failed');
    }
    const depthImg = await depthPromise;
    if (request.signal.aborted || !$('photo-dialog').open || modalName !== name) {
      URL.revokeObjectURL(upgradedUrl);
      return;
    }
    const img = $('modal-photo');
    const viewport = img.parentElement;
    const stage = viewport.parentElement;
    const wasZoomed = viewport.classList.contains('actual-size');
    const oldWidth = img.naturalWidth || 1;
    const oldHeight = img.naturalHeight || 1;
    const centerX = wasZoomed ? (viewport.scrollLeft + viewport.clientWidth / 2) / oldWidth : 0.5;
    const centerY = wasZoomed ? (viewport.scrollTop + viewport.clientHeight / 2) / oldHeight : 0.5;
    const isFromDepth = fromMode === 'depth';
    if (!wasZoomed && stage && img.complete && img.naturalWidth > 0) {
      setModalHdState('loading', 'Enhancing HD…', isFromDepth ? 'Transforming depth map back to HD…' : 'Applying depth-ordered HD reveal…');
      await playDepthHdSplash({
        img,
        stage,
        lowSource: img,
        highSource: upgraded,
        depthSource: depthImg,
        signal: request.signal,
        durationMs: 3000,
        direction: isFromDepth ? -1 : 1,
        blurFrom: isFromDepth ? 0 : 1,
        tint: isFromDepth ? [0.68, 0.86, 1.0] : [0.56, 0.84, 1.0],
      });
      if (request.signal.aborted || !$('photo-dialog').open || modalName !== name) {
        URL.revokeObjectURL(upgradedUrl);
        return;
      }
    }
    if (modalHdUrl) URL.revokeObjectURL(modalHdUrl);
    modalHdUrl = upgradedUrl;
    modalHdBlob = fullBlob;
    modalViewMode = 'hd';
    modalLastPhotoMode = 'hd';
    modalPhotoMeta.isFullOriginal = true;
    modalPhotoMeta.fullDims = `${upgraded.naturalWidth} × ${upgraded.naturalHeight}`;
    const legend = $('modal-depth-legend');
    if (legend) legend.hidden = true;
    img.src = upgradedUrl;
    if (wasZoomed) {
      viewport.scrollLeft = centerX * upgraded.naturalWidth - viewport.clientWidth / 2;
      viewport.scrollTop = centerY * upgraded.naturalHeight - viewport.clientHeight / 2;
    }
    storePhotoCache(cacheKey, fullBlob, true);
    $('modal-name').textContent = modalHeaderText(title, modalPhotoMeta.fullDims, 'Original', clean);
    syncModalViewButtons();
  } catch {
    if (!request.signal.aborted && $('photo-dialog').open && modalName === name) {
      setModalHdState('available', 'HD', `Retry loading full-resolution original (${fileSize(bytes)})`);
      $('modal-name').textContent = modalHeaderText(title, sdDims, 'SD', clean);
    }
  } finally {
    if (hdRequest === request) hdRequest = null;
  }
}
async function openPhoto(name, bytes, saved, hasClean = false, initialMode = null, animateTraffic = false) {
  cancelHdSplash();
  $('modal-photo').parentElement.classList.remove('actual-size');
  $('modal-photo').classList.remove('hd-revealed');
  $('modal-zoom').disabled = true;
  $('modal-zoom').textContent = '100%';
  originalRequest?.abort();
  abortModalTransition();
  modalPhotoMeta = null;
  modalSdBlob = null;
  modalHdBlob = null;
  modalViewMode = 'sd';
  modalLastPhotoMode = 'sd';
  setModalSdState('hidden');
  setModalHdState('hidden');
  setModalDepthState('hidden');
  const legend = $('modal-depth-legend');
  if (legend) legend.hidden = true;
  const request = new AbortController();
  originalRequest = request;
  modalName = name;
  updateModalNav();
  const title = name.split('/').pop() + ' · ' + fileSize(bytes);
  $('modal-name').textContent = title;
  $('modal-status').hidden = true;
  $('photo-loading').hidden = false;
  photoProgress(0, bytes);
  if (modalSdUrl) URL.revokeObjectURL(modalSdUrl);
  modalSdUrl = null;
  if (modalHdUrl) URL.revokeObjectURL(modalHdUrl);
  modalHdUrl = null;
  if (modalDepthUrl) URL.revokeObjectURL(modalDepthUrl);
  modalDepthUrl = null;
  $('modal-photo').removeAttribute('src');
  if (!$('photo-dialog').open) $('photo-dialog').showModal();
  const img = $('modal-photo');
  const encoded = encodeURIComponent(name);
  const display = /\.(jpe?g|png|webp)$/i.test(name);
  const clean = Boolean(display && sidedoor && hasClean && modalPreferClean);
  setModalTrafficState(Boolean(display && sidedoor && hasClean), clean, animateTraffic);
  const cacheKey = JSON.stringify([name, bytes, saved, clean ? 'clean' : 'raw']);
  try {
    const cached = photoCache.get(cacheKey);
    const validCache = cached?.expires > Date.now() ? cached : undefined;
    let blob = validCache?.hdBlob || validCache?.sdBlob;
    let isFullOriginal = Boolean(validCache?.hdBlob);
    const cacheHit = Boolean(blob);
    if (!blob) {
      const response = await api(
        display ? `/api/photos/${encoded}?display=1${clean ? '&clean=1' : ''}` : `/api/thumbnail/${encoded}`,
        {signal:request.signal},
      );
      blob = await readResponseBlob(response, request.signal, photoProgress);
      if (!blob) return;
      isFullOriginal = !display || !sidedoor;
    }
    $('photo-loading').hidden = cacheHit;
    const objectUrl = URL.createObjectURL(blob);
    if (isFullOriginal) {
      modalHdUrl = objectUrl;
      modalHdBlob = blob;
      if (validCache?.sdBlob) {
        modalSdBlob = validCache.sdBlob;
        modalSdUrl = URL.createObjectURL(validCache.sdBlob);
      }
    } else {
      modalSdUrl = objectUrl;
      modalSdBlob = blob;
    }
    await new Promise((resolve, reject) => {
      const signal = request.signal;
      img.addEventListener('load', resolve, {once:true, signal});
      img.addEventListener('error', reject, {once:true, signal});
      signal.addEventListener('abort', resolve, {once:true});
      img.src = objectUrl;
    });
    if (request.signal.aborted || !$('photo-dialog').open) return;
    if (!cacheHit) storePhotoCache(cacheKey, blob, isFullOriginal);
    $('photo-loading').hidden = true;
    const dims = `${img.naturalWidth} × ${img.naturalHeight}`;
    const hasSdOption = display && sidedoor;
    const hasHdOption = display && sidedoor;
    modalViewMode = isFullOriginal ? 'hd' : 'sd';
    modalLastPhotoMode = modalViewMode;
    $('modal-name').textContent = !display
      ? `${title} · Embedded preview`
      : modalHeaderText(title, dims, isFullOriginal ? 'Original' : 'SD', clean);
    $('modal-zoom').disabled = false;
    modalPhotoMeta = {
      name,
      bytes,
      saved,
      encoded,
      title,
      hasClean: Boolean(hasClean),
      clean,
      cacheKey,
      sdDims: isFullOriginal ? '' : dims,
      fullDims: isFullOriginal ? dims : '',
      isFullOriginal,
      hasSdOption,
      hasHdOption,
      depthBlob: null,
      depthDims: '',
      depthUnavailable: !hasHdOption,
    };
    syncModalViewButtons();
    if (initialMode === 'hd' && !isFullOriginal && hasHdOption) {
      void loadOriginalPhoto();
    } else if (initialMode === 'depth' && hasHdOption) {
      void toggleDepthView();
    }
  } catch {
    if (request.signal.aborted) return;
    $('modal-status').textContent = 'Preview unavailable. You can still download the original.';
    $('modal-status').hidden = false;
  } finally {
    if (originalRequest === request) $('photo-loading').hidden = true;
  }
}
$('photo-dialog').addEventListener('click', event => { if (event.target === $('photo-dialog')) $('photo-dialog').close(); });
$('photo-dialog').addEventListener('close', () => {
  if ($('photo-dialog').open) return;
  cancelHdSplash();
  originalRequest?.abort();
  originalRequest = null;
  abortModalTransition();
  modalPhotoMeta = null;
  modalSdBlob = null;
  modalHdBlob = null;
  modalViewMode = 'sd';
  modalLastPhotoMode = 'sd';
  modalName = null;
  modalIndex = -1;
  setModalSdState('hidden');
  setModalHdState('hidden');
  setModalDepthState('hidden');
  setModalTrafficState(false, false, false);
  const legend = $('modal-depth-legend');
  if (legend) legend.hidden = true;
  $('modal-photo').removeAttribute('src');
  if (modalSdUrl) URL.revokeObjectURL(modalSdUrl);
  modalSdUrl = null;
  if (modalHdUrl) URL.revokeObjectURL(modalHdUrl);
  modalHdUrl = null;
  if (modalDepthUrl) URL.revokeObjectURL(modalDepthUrl);
  modalDepthUrl = null;
});
function switchModalClean(nextClean) {
  if (!modalPhotoMeta || !modalPhotoMeta.hasClean) return;
  const targetClean = Boolean(nextClean);
  if (targetClean === modalPhotoMeta.clean) return;
  modalPreferClean = targetClean;
  const { name, bytes, saved, hasClean } = modalPhotoMeta;
  const keepMode = modalViewMode;
  void openPhoto(name, bytes, saved, hasClean, keepMode, true);
}
$('modal-close').onclick = () => $('photo-dialog').close();
$('modal-traffic-on').onclick = () => switchModalClean(false);
$('modal-traffic-off').onclick = () => switchModalClean(true);
$('modal-traffic-switch').onclick = () => switchModalClean(!modalPhotoMeta?.clean);
$('modal-sd').onclick = () => void showSdView();
$('modal-hd').onclick = () => void loadOriginalPhoto();
$('modal-depth').onclick = () => void toggleDepthView();
$('modal-prev').onclick = (event) => { event.stopPropagation(); stepModalPhoto(-1); };
$('modal-next').onclick = (event) => { event.stopPropagation(); stepModalPhoto(1); };
window.addEventListener('keydown', (event) => {
  if (!$('photo-dialog').open || event.altKey || event.ctrlKey || event.metaKey) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target?.tagName)) return;
  if (event.key === 'ArrowLeft') { event.preventDefault(); stepModalPhoto(-1); }
  else if (event.key === 'ArrowRight') { event.preventDefault(); stepModalPhoto(1); }
  else if (event.key === 'Home' && visiblePhotos.length > 1) { event.preventDefault(); stepModalPhoto(-modalIndex); }
  else if (event.key === 'End' && visiblePhotos.length > 1) { event.preventDefault(); stepModalPhoto(visiblePhotos.length - 1 - modalIndex); }
});
function togglePhotoZoom(event) {
  if ($('modal-zoom').disabled) return;
  cancelHdSplash();
  const img = $('modal-photo');
  const viewport = img.parentElement;
  const bounds = img.getBoundingClientRect();
  const onImage = event.currentTarget === img;
  const x = onImage ? (event.clientX - bounds.left) / bounds.width : 0.5;
  const y = onImage ? (event.clientY - bounds.top) / bounds.height : 0.5;
  const actual = viewport.classList.toggle('actual-size');
  $('modal-zoom').textContent = actual ? 'Fit' : '100%';
  updateModalDownloadTooltip();
  viewport.scrollLeft = actual ? x * img.naturalWidth - viewport.clientWidth / 2 : 0;
  viewport.scrollTop = actual ? y * img.naturalHeight - viewport.clientHeight / 2 : 0;
}
$('modal-zoom').onclick = togglePhotoZoom;
$('modal-photo').onclick = togglePhotoZoom;
$('modal-download').onclick = () => {
  const cleanSuffix = modalPhotoMeta?.clean ? '-no-traffic' : '';
  if (modalViewMode === 'depth' && modalPhotoMeta?.depthBlob) {
    triggerBlobDownload(modalPhotoMeta.depthBlob, `${fileStem(modalName)}${cleanSuffix}-depth-jet.jpg`);
    return;
  }
  if (modalViewMode === 'sd' && modalSdBlob) {
    triggerBlobDownload(modalSdBlob, `${fileStem(modalName)}${cleanSuffix}-sd.jpg`);
    return;
  }
  if (modalViewMode === 'hd' && modalHdBlob) {
    const filename = modalPhotoMeta?.clean
      ? `${fileStem(modalName)}-no-traffic.jpg`
      : String(modalName || 'photo.jpg').split('/').pop();
    triggerBlobDownload(modalHdBlob, filename);
    return;
  }
  downloadPhoto(modalName).catch(error => { $('modal-status').hidden = false; $('modal-status').textContent = error.message; });
};
$('modal-delete').onclick = async () => { if (modalName && confirm(`Delete ${modalName} from the Pi?`)) { try { await post('/api/delete', {name:modalName}); $('photo-dialog').close(); await photos(); } catch (error) { $('modal-status').hidden = false; $('modal-status').textContent = error.message; } } };
function controlledByMode(name, mode) {
  const value = mode.toLowerCase();
  const automatic = value.includes('auto') || value.includes('intelligent');
  if (automatic && ['iso','shutterspeed','f-number','exposurecompensation','exposuremetermode'].includes(name)) return true;
  if (['a','aperture priority'].includes(value) && name === 'shutterspeed') return true;
  if (['s','shutter priority'].includes(value) && name === 'f-number') return true;
  return ['p','program'].includes(value) && ['shutterspeed','f-number'].includes(name);
}
function showBattery(raw) {
  const match = /^(\d{1,3})\s*%?$/.exec(String(raw).trim());
  const level = match ? Number(match[1]) : NaN;
  const known = Number.isFinite(level) && level <= 100;
  $('battery-level').textContent = known ? level + '%' : 'Unavailable';
  $('battery-fill').setAttribute('width', known ? 23 * level / 100 : 0);
  $('battery').dataset.level = !known ? 'unknown' : level <= 10 ? 'critical' : level <= 20 ? 'low' : 'normal';
  $('battery-state').textContent = known ? 'Not charging' : '';
  $('battery').title = known ? 'The α7 III charges its battery when switched off.' : 'Camera battery status unavailable';
}
async function settings() {
  try {
    const data = await (await api('/api/settings')).json();
    showBattery(data.battery);
    const explanations = {M:'Manual. You control aperture and shutter speed.', A:'Aperture priority. You control aperture; the camera chooses shutter speed.', S:'Shutter priority. You control shutter speed; the camera chooses aperture.', P:'Program auto. The camera chooses aperture and shutter speed.'};
    $('mode').textContent = explanations[data.mode] || `Shooting mode: ${data.mode}. Controls managed by this mode are disabled.`;
    for (const [name, label] of Object.entries(labels)) {
      const value = data[name];
      let select = $(name);
      if (!select) {
        const wrapper = document.createElement('label'); wrapper.className = 'control'; wrapper.textContent = label;
        select = document.createElement('select'); select.id = name;
        const feedback = document.createElement('span');
        feedback.className = 'setting-error';
        feedback.id = name + '-error';
        feedback.setAttribute('role', 'alert');
        select.setAttribute('aria-describedby', feedback.id);
        select.addEventListener('change', async () => {
          const requested = select.value;
          select.value = select.dataset.confirmed;
          await withCamera('Updating ' + label + '…', async () => {
            feedback.textContent = '';
            try {
              const {current} = await (await post('/api/setting', {name, value:requested})).json();
              select.value = current;
              select.dataset.confirmed = current;
              await settings();
            } catch (error) {
              feedback.textContent = label + ' change failed. ' + error.message;
              if (name === 'focusmode' && requested !== 'Manual' && error.message.includes('reports Manual')) {
                feedback.textContent += '. Check that the AF/MF switch on the lens is set to AF.';
              }
            }
          });
        });
        wrapper.append(select, feedback); $('settings').append(wrapper);
        if (settingHints[name]) {
          const hint = document.createElement('small');
          hint.textContent = settingHints[name];
          wrapper.append(hint);
        }
      }
      const available = value.choices.includes(value.current);
      const choices = JSON.stringify([value.choices, available ? null : value.current]);
      if (select.dataset.choices !== choices) {
        select.replaceChildren();
        if (!available) { const option = new Option(formatSettingOption(name, value.current), ''); option.disabled = true; select.add(option); }
        for (const choice of value.choices) select.add(new Option(formatSettingOption(name, choice), choice));
        select.dataset.choices = choices;
      }
      select.value = available ? value.current : '';
      select.dataset.confirmed = select.value;
      select.disabled = value.readonly || !value.choices.length || controlledByMode(name, data.mode);
      select.title = select.disabled ? 'Unavailable in the current camera mode or configuration' : '';
    }
  } catch (error) {
    if (error.status !== 409) showBattery(null);
    $('status').textContent = error.message;
  }
}
let library = [];
let libraryRequest = 0;
const thumbCache = new Map();
const thumbPending = new Map();
let thumbObserver = null;
const stamp = new Intl.DateTimeFormat(undefined, {dateStyle:'medium', timeStyle:'medium'});
function updateCarouselNav() {
  const grid = $('photos');
  const nav = $('photos-nav');
  const prev = $('photos-prev');
  const next = $('photos-next');
  const shell = $('photos-shell');
  const edgePrev = $('photos-edge-prev');
  const edgeNext = $('photos-edge-next');
  if (!grid) return;
  const maxScroll = Math.max(0, grid.scrollWidth - grid.clientWidth);
  const hasOverflow = maxScroll > 2;
  const canLeft = hasOverflow && grid.scrollLeft > 2;
  const canRight = hasOverflow && grid.scrollLeft < maxScroll - 2;
  if (shell) {
    shell.dataset.scrollLeft = String(canLeft);
    shell.dataset.scrollRight = String(canRight);
  }
  if (edgePrev) edgePrev.hidden = !canLeft;
  if (edgeNext) edgeNext.hidden = !canRight;
  if (!nav || !prev || !next) return;
  nav.hidden = !hasOverflow;
  if (!hasOverflow) return;
  prev.disabled = !canLeft;
  next.disabled = !canRight;
}
function scrollCarousel(direction) {
  const grid = $('photos');
  if (!grid) return;
  grid.classList.remove('is-edge-scrolling');
  grid.scrollBy({left: direction * Math.max(220, Math.floor(grid.clientWidth * 0.8))});
}
function attachDockCarousel(track, itemSelector, shell = null) {
  if (!track) return;
  const maxScale = 1.28;
  const maxLift = 8;
  const radius = 260;
  const reducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const state = new WeakMap();
  let pointerX = null;
  let pointerActive = false;
  let rafId = 0;
  let lastFrameTime = 0;
  const surfaceEl = shell || track;
  function stopEdgeScroll() {
    track.classList.remove('is-edge-scrolling');
    if (shell) delete shell.dataset.edgeHover;
  }
  function stepFrame(now) {
    rafId = 0;
    const dt = lastFrameTime ? Math.min(0.05, Math.max(0, (now - lastFrameTime) / 1000)) : 1 / 60;
    lastFrameTime = now;
    if (pointerActive && !surfaceEl.matches(':hover')) {
      pointerX = null;
      pointerActive = false;
      stopEdgeScroll();
    }
    const list = [...track.querySelectorAll(itemSelector)];
    if (!list.length) {
      stopEdgeScroll();
      return;
    }
    const trackRect = track.getBoundingClientRect();
    let edgeScrolling = false;
    if (pointerActive && pointerX !== null && !reducedMotion()) {
      const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
      const edgeZone = Math.min(120, Math.max(64, trackRect.width * 0.14));
      const distLeft = pointerX - trackRect.left;
      const distRight = trackRect.right - pointerX;
      let edgeDir = 0;
      let strength = 0;
      if (distLeft >= 0 && distLeft < edgeZone && track.scrollLeft > 0) {
        edgeDir = -1;
        strength = (edgeZone - distLeft) / edgeZone;
      } else if (distRight >= 0 && distRight < edgeZone && track.scrollLeft < maxScroll - 1) {
        edgeDir = 1;
        strength = (edgeZone - distRight) / edgeZone;
      }
      if (edgeDir !== 0 && maxScroll > 2) {
        track.classList.add('is-edge-scrolling');
        if (shell) shell.dataset.edgeHover = edgeDir < 0 ? 'left' : 'right';
        const speed = 170 + 510 * strength * strength;
        const nextLeft = Math.max(0, Math.min(maxScroll, track.scrollLeft + edgeDir * speed * dt));
        if (Math.abs(nextLeft - track.scrollLeft) > 0.1) {
          track.scrollLeft = nextLeft;
          edgeScrolling = true;
          updateCarouselNav();
        }
      } else {
        stopEdgeScroll();
      }
    } else {
      stopEdgeScroll();
    }
    const metrics = list.map((node) => {
      const current = state.get(node) || {scale: 1, dx: 0};
      const width = node.offsetWidth || 170;
      const center = trackRect.left + node.offsetLeft - track.scrollLeft + width / 2;
      let targetScale = 1;
      if (pointerX !== null && !reducedMotion()) {
        const dist = Math.abs(pointerX - center);
        if (dist < radius) {
          const weight = 0.5 * (1 + Math.cos((Math.PI * dist) / radius));
          targetScale = 1 + (maxScale - 1) * weight;
        }
      }
      return {node, current, width, center, targetScale};
    });
    const extras = metrics.map((m) => (m.targetScale - 1) * m.width);
    const totalExtra = extras.reduce((sum, val) => sum + val, 0);
    let anchor = totalExtra / 2;
    if (pointerX !== null && totalExtra > 0) {
      let prefix = 0;
      let matched = false;
      for (let i = 0; i < metrics.length; i++) {
        const half = metrics[i].width / 2;
        if (pointerX <= metrics[i].center + half) {
          const frac = Math.min(1, Math.max(0, (pointerX - (metrics[i].center - half)) / metrics[i].width));
          anchor = prefix + extras[i] * frac;
          matched = true;
          break;
        }
        prefix += extras[i];
      }
      if (!matched) anchor = totalExtra;
      const maxAnchor = track.scrollLeft + 16;
      if (anchor > maxAnchor) anchor = maxAnchor;
    }
    let running = 0;
    let activeIndex = -1;
    let peakScale = 1.04;
    let needsMore = edgeScrolling;
    for (let i = 0; i < metrics.length; i++) {
      const m = metrics[i];
      const targetDx = totalExtra > 0 ? running + extras[i] / 2 - anchor : 0;
      running += extras[i];
      const nextScale = m.current.scale + (m.targetScale - m.current.scale) * 0.28;
      const nextDx = m.current.dx + (targetDx - m.current.dx) * 0.28;
      const settledScale = Math.abs(nextScale - m.targetScale) < 0.002 ? m.targetScale : nextScale;
      const settledDx = Math.abs(nextDx - targetDx) < 0.15 ? targetDx : nextDx;
      if (settledScale !== m.targetScale || settledDx !== targetDx) needsMore = true;
      state.set(m.node, {scale: settledScale, dx: settledDx});
      if (settledScale > peakScale) { peakScale = settledScale; activeIndex = i; }
      const progress = (settledScale - 1) / (maxScale - 1);
      if (settledScale <= 1.001 && Math.abs(settledDx) < 0.2) {
        m.node.style.transform = '';
        m.node.style.zIndex = '';
      } else {
        m.node.style.transform = `translate3d(${settledDx.toFixed(2)}px, ${(-progress * maxLift).toFixed(2)}px, 0) scale(${settledScale.toFixed(4)})`;
        m.node.style.zIndex = String(Math.round(1 + progress * 20));
      }
    }
    for (let i = 0; i < metrics.length; i++) {
      if (i === activeIndex) metrics[i].node.dataset.dockActive = 'true';
      else delete metrics[i].node.dataset.dockActive;
    }
    if (needsMore) rafId = requestAnimationFrame(stepFrame);
    else lastFrameTime = 0;
  }
  function schedule() { if (!rafId) rafId = requestAnimationFrame(stepFrame); }
  function resetPointer() {
    pointerX = null;
    pointerActive = false;
    stopEdgeScroll();
    schedule();
  }
  surfaceEl.addEventListener('pointermove', (event) => {
    if (event.pointerType !== 'mouse' || reducedMotion()) return;
    pointerX = event.clientX;
    pointerActive = true;
    schedule();
  });
  surfaceEl.addEventListener('pointerleave', resetPointer);
  surfaceEl.addEventListener('pointercancel', resetPointer);
  window.addEventListener('blur', resetPointer);
  track.addEventListener('focusin', (event) => {
    if (reducedMotion() || !event.target.matches?.(':focus-visible')) return;
    const item = event.target.closest && event.target.closest(itemSelector);
    if (!item || !track.contains(item)) return;
    const rect = item.getBoundingClientRect();
    pointerX = rect.left + rect.width / 2;
    pointerActive = false;
    schedule();
  });
  track.addEventListener('focusout', (event) => {
    if (!track.contains(event.relatedTarget)) resetPointer();
  });
  track.addEventListener('scroll', () => { if (pointerX !== null) schedule(); }, {passive: true});
}
if ($('photos-prev') && $('photos-next')) {
  $('photos-prev').onclick = () => scrollCarousel(-1);
  $('photos-next').onclick = () => scrollCarousel(1);
  if ($('photos-edge-prev')) $('photos-edge-prev').onclick = () => scrollCarousel(-1);
  if ($('photos-edge-next')) $('photos-edge-next').onclick = () => scrollCarousel(1);
  $('photos').addEventListener('scroll', updateCarouselNav, {passive: true});
  window.addEventListener('resize', updateCarouselNav, {passive: true});
  attachDockCarousel($('photos'), '.photo', $('photos-shell'));
}
async function fetchLibraryThumb(name, key) {
  const cached = thumbCache.get(key);
  if (cached) return cached;
  let pending = thumbPending.get(key);
  if (!pending) {
    pending = api(`/api/thumbnail/${encodeURIComponent(name)}`).then(r => r.blob()).then(blob => {
      const url = URL.createObjectURL(blob);
      thumbCache.set(key, url);
      return url;
    }).catch(() => null).finally(() => { thumbPending.delete(key); });
    thumbPending.set(key, pending);
  }
  return pending;
}
function hydrateLibraryThumb(img) {
  if (!img || img.dataset.loaded === '1') return;
  const name = img.dataset.name;
  const key = img.dataset.thumbKey;
  if (!name || !key) return;
  img.dataset.loaded = '1';
  void fetchLibraryThumb(name, key).then(url => {
    if (!url || !img.isConnected) return;
    img.addEventListener('load', () => img.classList.add('loaded'), {once: true});
    img.src = url;
    if (img.complete && img.naturalWidth > 0) img.classList.add('loaded');
  });
}
const sunClockFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
function describeSunCapture(date) {
  const hour = date.getHours() + date.getMinutes() / 60;
  // Visible diagonal segment of the 108px corner ribbon spans ~28% to 72%.
  const posPercent = Math.max(28, Math.min(72, ((hour - 5.5) / 13) * 44 + 28));
  const clock = sunClockFormat.format(date);
  if (hour < 5.5 || hour >= 20.0) {
    return { posPercent, clock, phase: 'Night', bg: 'linear-gradient(90deg, #0d152a, #1d2c52)', glow: 'rgba(186, 214, 255, 0.72)' };
  }
  if (hour < 7.0) {
    return { posPercent, clock, phase: 'Dawn', bg: 'linear-gradient(90deg, #273469, #a44a65 55%, #e58a57)', glow: 'rgba(255, 198, 130, 0.92)' };
  }
  if (hour < 8.75) {
    return { posPercent, clock, phase: 'Morning golden hour', bg: 'linear-gradient(90deg, #c96839, #e5a351 60%, #7fb2d8)', glow: 'rgba(255, 226, 138, 0.95)' };
  }
  if (hour < 11.0) {
    return { posPercent, clock, phase: 'Morning daylight', bg: 'linear-gradient(90deg, #3272b0, #68aee0)', glow: 'rgba(255, 240, 175, 0.92)' };
  }
  if (hour < 14.5) {
    return { posPercent, clock, phase: 'Midday sun', bg: 'linear-gradient(90deg, #1d6ec8, #4ba3eb 55%, #66b8f2)', glow: 'rgba(255, 248, 200, 0.96)' };
  }
  if (hour < 16.5) {
    return { posPercent, clock, phase: 'Afternoon golden hour', bg: 'linear-gradient(90deg, #5b82b5, #d27d39 58%, #eba94a)', glow: 'rgba(255, 214, 118, 0.95)' };
  }
  if (hour < 18.5) {
    return { posPercent, clock, phase: 'Dusk', bg: 'linear-gradient(90deg, #4b3869, #a6465c 52%, #dc7644)', glow: 'rgba(255, 168, 110, 0.92)' };
  }
  return { posPercent, clock, phase: 'Twilight', bg: 'linear-gradient(90deg, #172145, #3a3d73)', glow: 'rgba(196, 198, 255, 0.78)' };
}
function renderPhotos(resetScroll = false) {
  const kind = $('photo-kind') ? $('photo-kind').value : 'all';
  const from = $('photo-from').value;
  const through = $('photo-through').value;
  const visible = library.filter(({saved, scheduled}) => {
    if (kind === 'manual' && scheduled) return false;
    if (kind === 'fixed' && scheduled !== 'fixed' && scheduled !== 'scheduled') return false;
    if (kind !== 'all' && kind !== 'manual' && kind !== 'fixed' && scheduled !== kind) return false;
    const date = new Date(saved * 1000);
    const day = [date.getFullYear(), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0')].join('-');
    return (!from || day >= from) && (!through || day <= through);
  });
  if ($('photo-sort').value === 'old') visible.reverse();
  visiblePhotos = visible;
  if ($('photo-dialog').open) updateModalNav();
  const grid = $('photos');
  const signature = JSON.stringify(visible);
  $('photos-message').textContent = visible.length ? '' : library.length ? 'No photos match these filters.' : 'No photos yet.';
  if ($('photos-count')) {
    if (!library.length) $('photos-count').textContent = '';
    else if (visible.length !== library.length) $('photos-count').textContent = `${visible.length} of ${library.length} photos`;
    else $('photos-count').textContent = `${library.length} ${library.length === 1 ? 'photo' : 'photos'}`;
  }
  if (grid.dataset.signature === signature) {
    requestAnimationFrame(updateCarouselNav);
    return;
  }
  grid.dataset.signature = signature;
  const prevScroll = resetScroll ? 0 : grid.scrollLeft;
  const liveKeys = new Set(library.map(({name, saved, bytes}) => `${name}:${saved}:${bytes}`));
  for (const [key, url] of thumbCache.entries()) {
    if (!liveKeys.has(key)) { URL.revokeObjectURL(url); thumbCache.delete(key); }
  }
  if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }
  if (typeof IntersectionObserver === 'function') {
    thumbObserver = new IntersectionObserver((items) => {
      for (const item of items) {
        if (!item.isIntersecting) continue;
        thumbObserver.unobserve(item.target);
        hydrateLibraryThumb(item.target);
      }
    }, {root: grid, rootMargin: '0px 320px'});
  }
  grid.replaceChildren();
  for (const {name, saved, bytes, scheduled, hasClean} of visible) {
      const item = document.createElement('div'); item.className = 'photo';
      const thumbKey = `${name}:${saved}:${bytes}`;
      const thumb = document.createElement('img'); thumb.alt = ''; thumb.decoding = 'async';
      thumb.dataset.name = name; thumb.dataset.thumbKey = thumbKey;
      thumb.addEventListener('error', () => thumb.remove(), {once: true});
      const view = document.createElement('button'); view.className = 'photo-view'; view.title = 'Open this photo at full resolution'; view.setAttribute('aria-label', `Open ${name} at full resolution`); view.append(thumb);
      view.onclick = () => openPhoto(name, bytes, saved, Boolean(hasClean));
      const filename = document.createElement('div'); filename.className = 'photo-name'; filename.textContent = name.split('/').pop(); filename.title = filename.textContent;
      const date = new Date(saved * 1000);
      const time = document.createElement('time'); time.dateTime = date.toISOString(); time.textContent = 'Saved ' + stamp.format(date); time.title = time.textContent;
      const download = document.createElement('button'); download.textContent = 'Download'; download.title = `Download full-resolution original photo (${fileSize(bytes)})`; download.onclick = () => downloadPhoto(name).catch(error => { $('status').textContent = error.message; });
      const remove = document.createElement('button'); remove.className = 'delete'; remove.textContent = 'Delete'; remove.title = `Permanently delete ${name.split('/').pop()} from the Pi`; remove.onclick = async () => { if (confirm(`Delete ${name} from the Pi?`)) { try { await post('/api/delete',{name}); await photos(); } catch (error) { $('status').textContent = error.message; } } };
      const size = document.createElement('small'); size.textContent = fileSize(bytes);
      const cardActions = document.createElement('div'); cardActions.className = 'photo-card-actions'; cardActions.append(download, remove);
      if (scheduled) {
        const badge = document.createElement('span');
        badge.className = 'capture-ribbon';
        badge.dataset.kind = scheduled;
        if (scheduled === 'sun') {
          const sunInfo = describeSunCapture(date);
          badge.style.setProperty('--sun-pos', `${sunInfo.posPercent.toFixed(1)}%`);
          badge.style.setProperty('--sun-bg', sunInfo.bg);
          badge.style.setProperty('--sun-glow', sunInfo.glow);
          badge.title = `Sun angle capture at ${sunInfo.clock} · ${sunInfo.phase}`;
          const orb = document.createElement('span');
          orb.className = 'sun-orb';
          orb.setAttribute('aria-hidden', 'true');
          badge.append(orb, 'Sun angle');
          view.title = `Open photo (${sunInfo.phase} · ${sunInfo.clock})`;
          view.setAttribute('aria-label', `Open ${name}. Sun angle capture at ${sunInfo.clock}, ${sunInfo.phase}.`);
        } else {
          badge.textContent = {sunrise:'Sunrise', sunset:'Sunset', fixed:'Fixed time'}[scheduled] || 'Scheduled';
          view.setAttribute('aria-label', `Open ${name} in photo viewer. ${badge.textContent} capture.`);
        }
        view.append(badge);
      }
      item.append(view, filename, time, size, cardActions); grid.append(item);
      if (thumbCache.has(thumbKey) || !thumbObserver) hydrateLibraryThumb(thumb);
      else thumbObserver.observe(thumb);
    }
  grid.scrollLeft = Math.min(prevScroll, Math.max(0, grid.scrollWidth - grid.clientWidth));
  requestAnimationFrame(updateCarouselNav);
}
async function photos() {
  const request = ++libraryRequest;
  try {
    const entries = await (await api('/api/photos?details=1')).json();
    if (request !== libraryRequest) return;
    library = entries;
    renderPhotos();
  } catch (error) { if (request === libraryRequest) $('photos-message').textContent = error.message; }
}
updateShutter();
$('capture').onclick = async () => {
  if ($('capture').matches(':disabled')) return;
  const viewport = displayedViewport;
  await withCamera('Capturing…', async () => {
    try {
      await post('/api/capture', {viewport});
      $('capture-status').textContent = viewport.ratio > 1 ? 'Cropped photo saved' : 'Photo saved';
      await photos();
    } catch (error) {
      $('capture-status').textContent = error.message;
    } finally {
      await refreshAfterFramingChange();
    }
  });
};
for (const id of ['photo-kind','photo-from','photo-through','photo-sort']) if ($(id)) $(id).onchange = () => renderPhotos(true);
function syncPhotos() { if (connected() && !document.hidden && activeTab === 'photos') photos(); }
setInterval(syncPhotos, 5000);
document.addEventListener('visibilitychange', syncPhotos);
function start() {
  applyTabState(activeTab, { updateHash: false });
  if (activeTab === 'live') syncVisibleSettings();
  else if (connected() && !selecting && !externalBusy) void settings();
}
function formatSignedDegrees(value) {
  return (value > 0 ? '+' : value < 0 ? '−' : '') + Math.abs(value) + '°';
}
function formatSunPosition(position) {
  if (!position) return '';
  const compass = window.SunAnglePicker?.compassLabel(position.azimuth) ?? '';
  return formatSignedDegrees(position.elevation) + ' el, ' + position.azimuth + '°' +
    (compass ? ' ' + compass : '');
}
function solarLabel(rule) {
  if (rule.event === 'sun') {
    const dir = rule.direction === 'rising' ? 'rising' : 'setting';
    return 'Sun ' + formatSignedDegrees(rule.elevation) + ' ' + dir;
  }
  const event = rule.event === 'sunrise' ? 'Sunrise' : 'Sunset';
  if (!rule.offset) return event;
  return event + (rule.offset < 0 ? ' − ' : ' + ') + Math.abs(rule.offset) + ' min';
}
function scheduledDate(timestamp, timezone, position) {
  if (!timestamp) return 'No event in the next week';
  const when = new Intl.DateTimeFormat(undefined, {
    timeZone: timezone, weekday: 'short', hour: 'numeric', minute: '2-digit',
  }).format(timestamp * 1000);
  const pos = formatSunPosition(position);
  return pos ? when + ' · ' + pos : when;
}
function scheduleRules(schedule) {
  return [...schedule.times, ...(schedule.solar ?? [])];
}
function convertedSunRule(rule, index) {
  const raw = savedSchedule.solarPosition?.[index]?.elevation;
  const clamped = Number.isFinite(raw)
    ? Math.round(Math.min(89, Math.max(-18, raw)) * 10) / 10
    : 0;
  return {
    event: 'sun',
    elevation: clamped === 0 ? 0 : clamped,
    direction: rule.event === 'sunrise' ? 'rising' : 'setting',
  };
}
function scheduleRow(rule) {
  const fixed = typeof rule === 'string';
  const label = fixed ? rule : solarLabel(rule);
  const index = fixed ? -1 : savedSchedule.solar.indexOf(rule);
  const row = document.createElement('li');
  const detail = document.createElement('div');
  const name = document.createElement('strong');
  name.textContent = label;
  detail.append(name);
  if (!fixed && savedSchedule.enabled) {
    const next = document.createElement('small');
    next.textContent = scheduledDate(
      savedSchedule.solarNext?.[index],
      savedSchedule.timezone,
      savedSchedule.solarPosition?.[index],
    );
    detail.append(next);
  }
  const actions = document.createElement('div');
  actions.className = 'schedule-row-actions';
  if (!fixed && (rule.event === 'sunrise' || rule.event === 'sunset')) {
    const convert = document.createElement('button');
    convert.type = 'button';
    convert.className = 'secondary';
    convert.textContent = 'Use sun angle';
    convert.title = 'Replace this rule with a fixed sun elevation angle';
    convert.setAttribute('aria-label', 'Convert ' + label + ' to sun angle');
    convert.onclick = () => {
      const converted = convertedSunRule(rule, index);
      editingTime = rule;
      $('schedule-time-label').textContent = 'Convert to sun angle';
      $('schedule-kind').value = 'sun';
      $('schedule-time').value = '';
      $('schedule-elevation').value = converted.elevation;
      $('schedule-elevation-slider').value = converted.elevation;
      $('schedule-sun-direction').value = converted.direction;
      syncScheduleTrigger();
      scheduleDirty = true;
      syncScheduleCancel();
      $('schedule-status').textContent = 'Replacing ' + label + ' with ' +
        solarLabel(converted) + '. Select Save schedule to apply or Cancel to discard.';
      const scrollTarget = window.innerWidth <= 960 && !$('outlook-daylight').hidden
        ? $('sun-viewer')
        : $('schedule-time-label');
      scrollTarget?.scrollIntoView({behavior: 'smooth', block: 'nearest'});
      $('schedule-elevation').focus({preventScroll: true});
    };
    actions.append(convert);
  }
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'secondary';
  edit.textContent = 'Edit';
  edit.setAttribute('aria-label', 'Edit ' + label);
  edit.onclick = () => {
    editingTime = rule;
    $('schedule-time-label').textContent = 'Edit capture';
    $('schedule-kind').value = fixed ? 'fixed' : rule.event;
    $('schedule-time').value = fixed ? rule : '';
    $('schedule-offset').value = !fixed && rule.event !== 'sun' ? Math.abs(rule.offset) : 0;
    $('schedule-offset-direction').value = !fixed && rule.event !== 'sun' && rule.offset < 0 ? '-1' : '1';
    if (!fixed) {
      const sunRule = rule.event === 'sun' ? rule : convertedSunRule(rule, index);
      $('schedule-elevation').value = sunRule.elevation;
      $('schedule-elevation-slider').value = sunRule.elevation;
      $('schedule-sun-direction').value = sunRule.direction;
    }
    syncScheduleTrigger();
    const scrollTarget = window.innerWidth <= 960 && !$('outlook-daylight').hidden
      ? $('sun-viewer')
      : $('schedule-time-label');
    scrollTarget?.scrollIntoView({behavior: 'smooth', block: 'nearest'});
    $('schedule-kind').focus({preventScroll: true});
  };
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'secondary schedule-remove';
  remove.textContent = '×';
  remove.title = 'Delete ' + label;
  remove.setAttribute('aria-label', 'Delete ' + label);
  remove.onclick = () => {
    const remaining = scheduleRules(savedSchedule).filter(value => value !== rule);
    const consequence = remaining.length ? '' : ' This turns off daily captures.';
    const discard = scheduleDirty ? ' Unsaved changes will be discarded.' : '';
    if (!confirm('Delete the ' + label + ' capture?' + consequence + discard)) return;
    const { timezone, location, facing } = savedSchedule;
    void saveSchedule(schedulePayload(remaining, remaining.length > 0, timezone, location, facing),
      'Deleting capture…');
  };
  actions.append(edit, remove);
  row.append(detail, actions);
  return row;
}
let sunPicker;
function ensureSunPicker() {
  if (sunPicker || !window.SunAnglePicker) return sunPicker;
  sunPicker = window.SunAnglePicker.createSunPicker({
    canvas: $('sun-dome'),
    viewOrbit: $('sun-view-orbit'),
    facingBtn: $('sun-view-facing'),
    viewTop: $('sun-view-top'),
    playDay: $('sun-play-day'),
    playYear: $('sun-play-year'),
    dateLabel: $('sun-date-label'),
    timeOutput: $('sun-time-readout'),
    elevationOutput: $('sun-elevation-readout'),
    azimuthOutput: $('sun-azimuth-readout'),
    relationOutput: $('sun-relation-readout'),
    reachOutput: $('sun-reach-readout'),
  }, {
    onChange(elevation, direction, userDrag) {
      $('schedule-elevation').value = elevation;
      $('schedule-elevation-slider').value = elevation;
      $('schedule-sun-direction').value = direction;
      if (userDrag) {
        if ($('schedule-kind').value !== 'sun') {
          $('schedule-kind').value = 'sun';
          syncScheduleTrigger();
        }
        scheduleEdited();
      }
    },
  });
  return sunPicker;
}
function formatCoordinates(latitude, longitude) {
  const latHem = latitude >= 0 ? 'N' : 'S';
  const lonHem = longitude >= 0 ? 'E' : 'W';
  return Math.abs(latitude).toFixed(4) + '° ' + latHem + ', ' +
    Math.abs(longitude).toFixed(4) + '° ' + lonHem;
}
function syncLocationSummary() {
  const lat = $('schedule-latitude').valueAsNumber;
  const lon = $('schedule-longitude').valueAsNumber;
  const hasLocation = Number.isFinite(lat) && Number.isFinite(lon) &&
    Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
  const facingRaw = $('schedule-facing').valueAsNumber;
  const facing = Number.isFinite(facingRaw) && facingRaw >= 0 && facingRaw <= 360
    ? (Math.round(facingRaw * 10) / 10 % 360) : (savedSchedule?.facing ?? 90);
  const compass = window.SunAnglePicker?.compassLabel(facing) ?? '';
  const facingLabel = (compass ? compass + ' ' : '') + facing + '°';
  const summary = $('schedule-location-summary');
  if (summary) {
    summary.textContent = hasLocation
      ? 'Camera location · ' + formatCoordinates(lat, lon) + ' · ' + facingLabel
      : 'Camera location · GPS not set';
  }
  const bar = $('sun-location-bar');
  const text = $('sun-location-text');
  const button = $('sun-edit-location');
  if (bar && text && button) {
    bar.dataset.missing = hasLocation ? 'false' : 'true';
    text.textContent = hasLocation
      ? 'GPS ' + formatCoordinates(lat, lon) + ' · Facing ' + facingLabel
      : 'GPS not set (preview uses 40.0° N, 0.0° E). Set camera coordinates to track local sun.';
    button.textContent = hasLocation ? 'Edit GPS' : 'Set GPS';
  }
  return {hasLocation, lat, lon, facing};
}
let outlookSunDate;
function activeDomeTarget(latitude, longitude, dateStr) {
  const kind = $('schedule-kind').value;
  if (kind === 'sun') {
    const el = $('schedule-elevation').valueAsNumber;
    return {
      elevation: Number.isFinite(el) ? el : 5,
      direction: $('schedule-sun-direction').value === 'setting' ? 'setting' : 'rising',
    };
  }
  if ((kind === 'sunrise' || kind === 'sunset') && window.SunAnglePicker && dateStr) {
    const offset = $('schedule-offset').valueAsNumber;
    const mins = Number.isFinite(offset) ? offset * Number($('schedule-offset-direction').value) : 0;
    const arc = window.SunAnglePicker.computeDayArc(dateStr, latitude, longitude, 64);
    const anchor = kind === 'sunrise' ? arc.sunrise : arc.sunset;
    if (anchor) {
      const targetMs = anchor.ms + mins * 60000;
      const pos = window.SunAnglePicker.solarPosition(targetMs, latitude, longitude);
      const clamped = Math.round(Math.min(89, Math.max(-18, pos.elevation)) * 10) / 10;
      return {
        elevation: clamped === 0 ? 0 : clamped,
        direction: targetMs <= arc.noon.ms ? 'rising' : 'setting',
      };
    }
  }
  const solar = savedSchedule?.solar ?? [];
  if (solar.length) {
    const first = solar[0];
    if (first.event === 'sun') return {elevation: first.elevation, direction: first.direction};
    return convertedSunRule(first, 0);
  }
  return {elevation: 5, direction: 'rising'};
}
function savedDomeMarkers() {
  const solar = savedSchedule?.solar ?? [];
  const markers = [];
  for (let i = 0; i < solar.length; i += 1) {
    const rule = solar[i];
    if (rule.event === 'sun') {
      markers.push({elevation: rule.elevation, direction: rule.direction});
    } else if (savedSchedule?.solarPosition?.[i]) {
      markers.push(convertedSunRule(rule, i));
    }
  }
  return markers;
}
function syncSunPicker() {
  const {hasLocation, lat, lon, facing} = syncLocationSummary();
  const viewer = $('sun-viewer');
  if (activeTab !== 'schedule' || $('schedule-outlook').hidden || $('outlook-daylight').hidden || viewer?.hidden) return;
  const picker = ensureSunPicker();
  if (!picker) return;
  const latitude = hasLocation ? lat : (savedSchedule?.location?.latitude ?? 40.0);
  const longitude = hasLocation ? lon : (savedSchedule?.location?.longitude ?? 0.0);
  const dateStr = outlookSunDate || savedSchedule?.tomorrowSun?.date;
  const target = activeDomeTarget(latitude, longitude, dateStr);
  picker.update({
    latitude,
    longitude,
    timezone: $('schedule-zone').value.trim() || savedSchedule?.timezone || 'UTC',
    facing,
    dateStr,
    elevation: target.elevation,
    direction: target.direction,
    savedSunRules: savedDomeMarkers(),
  });
}
function syncScheduleCancel() {
  const cancel = $('schedule-cancel');
  if (!cancel) return;
  cancel.hidden = editingTime === undefined && !$('schedule-kind').value && !scheduleDirty;
}
function syncScheduleTrigger() {
  const kind = $('schedule-kind').value;
  const solarKind = kind === 'sunrise' || kind === 'sunset' || kind === 'sun';
  $('schedule-time').hidden = kind !== 'fixed';
  $('schedule-solar').hidden = kind !== 'sunrise' && kind !== 'sunset';
  $('schedule-sun').hidden = kind !== 'sun';
  const viewer = $('sun-viewer');
  if (viewer) {
    viewer.hidden = $('outlook-daylight').hidden;
    if (viewer.hidden) sunPicker?.stopAnimation();
  }
  if (solarKind && !$('schedule-latitude').value)
    document.querySelector('.schedule-location').open = true;
  syncScheduleCancel();
  if (!$('outlook-daylight').hidden) requestAnimationFrame(syncSunPicker);
}
function schedulePayload(rules, enabled, timezone, location, facing) {
  const payload = {
    enabled, timezone, location,
    times: rules.filter(rule => typeof rule === 'string'),
    solar: rules.filter(rule => typeof rule !== 'string'),
  };
  if (facing !== undefined) payload.facing = facing;
  return payload;
}
function cameraFacing() {
  if ($('schedule-facing').value === '') return undefined;
  const bearing = $('schedule-facing').valueAsNumber;
  if (!Number.isFinite(bearing) || bearing < 0 || bearing > 360)
    throw new Error('Enter a camera facing bearing from 0 to 360 degrees.');
  const normalized = Math.round(bearing * 10) / 10 % 360;
  return normalized === 0 ? 0 : normalized;
}
function solarLocation() {
  const latitude = $('schedule-latitude').valueAsNumber;
  const longitude = $('schedule-longitude').valueAsNumber;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 || Math.abs(longitude) > 180)
    throw new Error('Enter the camera latitude and longitude.');
  return {latitude, longitude};
}
const addressInput = $('schedule-address');
const addressResults = $('schedule-address-results');
const addressStatus = $('schedule-address-status');
let addressRequest;
let addressDelay;
let locationMap;
let locationMarker;

function placeLocationMarker(latitude, longitude) {
  if (locationMarker) locationMarker.setLngLat([longitude, latitude]).addTo(locationMap);
}
function fillCameraLocation(latitude, longitude, centerMap = true) {
  $('schedule-latitude').value = latitude;
  $('schedule-longitude').value = longitude;
  placeLocationMarker(latitude, longitude);
  if (centerMap && locationMap) locationMap.jumpTo({center:[longitude, latitude], zoom:14});
  $('schedule-location-status').textContent = 'Location selected. Save the schedule to apply it.';
  scheduleEdited();
  previewLocation();
  syncSunPicker();
}
addressInput.oninput = () => {
  clearTimeout(addressDelay);
  addressRequest?.abort();
  addressResults.replaceChildren();
  addressResults.hidden = true;
  const query = addressInput.value.trim();
  addressStatus.textContent = query && query.length < 5 ? 'Enter at least five characters.' : '';
  if (query.length < 5) return;
  addressDelay = setTimeout(async () => {
    const request = new AbortController();
    addressRequest = request;
    addressStatus.textContent = 'Looking up addresses…';
    try {
      const response = await post('/api/schedule/address', {query}, request.signal);
      const {matches} = await response.json();
      if (request.signal.aborted) return;
      for (const match of matches) {
        const row = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary';
        button.textContent = match.label;
        button.onclick = () => {
          addressInput.value = match.label;
          addressResults.hidden = true;
          addressStatus.textContent = '';
          fillCameraLocation(match.latitude, match.longitude);
          addressInput.focus();
        };
        row.append(button);
        addressResults.append(row);
      }
      addressResults.hidden = matches.length === 0;
      addressStatus.textContent = matches.length ? '' : 'No matching addresses. Try adding a city or postal code.';
    } catch (error) {
      if (!request.signal.aborted) addressStatus.textContent = error.message;
    }
  }, 450);
};
addressInput.onkeydown = event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    if (!addressResults.hidden) addressResults.querySelector('button')?.focus();
  }
  if (event.key === 'Escape') {
    clearTimeout(addressDelay);
    addressRequest?.abort();
    addressResults.hidden = true;
    addressStatus.textContent = '';
  }
};
const globePicker = $('schedule-globe-picker');
const globeStatus = $('schedule-globe-status');
const globeCenter = $('schedule-globe-center');
let globeLoading = false;

function loadGlobeAsset(element, extension, integrity) {
  const asset = document.createElement(element);
  const url = 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.16.0/dist/maplibre-gl.' + extension;
  asset.crossOrigin = 'anonymous';
  asset.integrity = 'sha384-' + integrity;
  if (element === 'script') asset.src = url;
  else {
    asset.rel = 'stylesheet';
    asset.href = url;
  }
  return new Promise((resolve, reject) => {
    asset.onload = resolve;
    asset.onerror = () => { asset.remove(); reject(new Error('Map assets are unavailable.')); };
    document.head.append(asset);
  });
}
function chooseGlobeLocation({lat, lng}) {
  const longitude = ((lng + 180) % 360 + 360) % 360 - 180;
  fillCameraLocation(Number(lat.toFixed(6)), Number(longitude.toFixed(6)), false);
  globeStatus.textContent = 'Pin placed. Save the schedule to apply it.';
}
globePicker.ontoggle = async () => {
  if (!globePicker.open) return;
  if (locationMap) {
    locationMap.resize();
    return;
  }
  if (globeLoading) return;
  globeLoading = true;
  globeStatus.textContent = 'Loading the globe…';
  try {
    await Promise.all([
      loadGlobeAsset('link', 'css', 'mnM9NG1099tBMNxdDQNDKIxYcn/fmqQXFJvbT5l1MsrWvzfxBEffceBsw75/cW2R'),
      loadGlobeAsset('script', 'js', '5uuCMpJARJvc0qchRj0Pde4DdOKngxlNuLm0fOVAnr3Pa7WpHN9/fnrwZVXomOGe'),
    ]);
    const latitude = $('schedule-latitude').valueAsNumber;
    const longitude = $('schedule-longitude').valueAsNumber;
    const hasLocation = Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
      Number.isFinite(longitude) && Math.abs(longitude) <= 180;
    const maplibre = window.maplibregl;
    locationMap = new maplibre.Map({
      container: 'schedule-globe',
      center: hasLocation ? [longitude, latitude] : [0, 15],
      zoom: hasLocation ? 12 : 0,
      maxZoom: 19,
      scrollZoom: false,
      dragRotate: false,
      hash: false,
      attributionControl: {compact:false},
      style: {
        version: 8,
        projection: {type: 'globe'},
        sources: {streets: {
          type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
          tileSize: 256, maxzoom: 19,
          attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        }},
        layers: [{id: 'streets', type: 'raster', source: 'streets'}],
      },
    });
    locationMap.addControl(new maplibre.NavigationControl({showCompass:false}), 'top-left');
    // A custom element keeps marker assets inside the page's image policy.
    const pin = document.createElement('span');
    pin.className = 'schedule-globe-pin';
    locationMarker = new maplibre.Marker({element:pin});
    if (hasLocation) placeLocationMarker(latitude, longitude);
    locationMap.on('click', event => chooseGlobeLocation(event.lngLat));
    locationMap.on('error', () => { globeStatus.textContent = 'Some map tiles could not load.'; });
    globeCenter.disabled = false;
    globeStatus.textContent = '';
  } catch {
    globeStatus.textContent = 'The globe could not load. Search for an address or enter coordinates.';
  } finally {
    globeLoading = false;
  }
};
globeCenter.onclick = () => chooseGlobeLocation(locationMap.getCenter());

$('schedule-use-location').onclick = () => {
  const button = $('schedule-use-location');
  const status = $('schedule-location-status');
  if (!window.isSecureContext || !navigator.geolocation) {
    status.textContent = 'Device location requires HTTPS. Search for an address or use the globe below.';
    return;
  }
  const latitude = $('schedule-latitude');
  const longitude = $('schedule-longitude');
  const initial = [latitude.value, longitude.value];
  button.disabled = true;
  status.textContent = 'Finding your location…';
  navigator.geolocation.getCurrentPosition(({coords}) => {
    button.disabled = false;
    if (latitude.value !== initial[0] || longitude.value !== initial[1]) {
      status.textContent = 'Your entered coordinates were kept.';
      return;
    }
    fillCameraLocation(coords.latitude, coords.longitude);
  }, error => {
    button.disabled = false;
    status.textContent = error.code === 1
      ? 'Location permission was denied. Search for an address or use the globe below.'
      : 'Your location could not be found. Search for an address or use the globe below.';
  }, {enableHighAccuracy: true, maximumAge: 0, timeout: 15000});
};
function draftRule() {
  const event = $('schedule-kind').value;
  if (event === 'fixed') {
    const time = $('schedule-time').value;
    if (!time) throw new Error('Choose a capture time.');
    return time;
  }
  if (!event) return null;
  if (event === 'sun') {
    const raw = $('schedule-elevation').valueAsNumber;
    if (!Number.isFinite(raw) || raw < -18 || raw > 89)
      throw new Error('Enter a sun elevation from -18 to 89 degrees.');
    const elevation = Math.round(raw * 10) / 10;
    const direction = $('schedule-sun-direction').value;
    if (direction !== 'rising' && direction !== 'setting')
      throw new Error('Choose rising or setting.');
    return {event: 'sun', elevation: elevation === 0 ? 0 : elevation, direction};
  }
  const offset = $('schedule-offset').valueAsNumber;
  if (!Number.isInteger(offset) || offset < 0 || offset > 720)
    throw new Error('Enter an offset from 0 to 720 minutes.');
  return {event, offset: offset * Number($('schedule-offset-direction').value)};
}
$('schedule-kind').onchange = () => {
  syncScheduleTrigger();
  if (window.innerWidth <= 960 && !$('outlook-daylight').hidden && $('schedule-kind').value === 'sun') {
    $('sun-viewer')?.scrollIntoView({behavior: 'smooth', block: 'nearest'});
  }
};
$('schedule-elevation-slider').oninput = () => {
  sunPicker?.stopAnimation();
  $('schedule-elevation').value = $('schedule-elevation-slider').value;
  syncSunPicker();
};
$('schedule-elevation').oninput = () => {
  sunPicker?.stopAnimation();
  const value = $('schedule-elevation').valueAsNumber;
  if (Number.isFinite(value)) $('schedule-elevation-slider').value = Math.min(89, Math.max(-18, value));
  syncSunPicker();
};
$('schedule-sun-direction').onchange = () => {
  sunPicker?.stopAnimation();
  scheduleEdited();
  syncSunPicker();
};
$('schedule-offset').oninput = () => {
  sunPicker?.stopAnimation();
  syncSunPicker();
};
$('schedule-offset-direction').onchange = () => {
  sunPicker?.stopAnimation();
  scheduleEdited();
  syncSunPicker();
};
for (const button of document.querySelectorAll('[data-sun-el]')) {
  button.onclick = () => {
    sunPicker?.stopAnimation();
    $('schedule-elevation').value = button.dataset.sunEl;
    $('schedule-elevation-slider').value = button.dataset.sunEl;
    $('schedule-sun-direction').value = button.dataset.sunDir;
    scheduleEdited();
    syncSunPicker();
  };
}
for (const button of document.querySelectorAll('[data-facing]')) {
  button.onclick = () => {
    $('schedule-facing').value = button.dataset.facing;
    scheduleEdited();
    syncSunPicker();
  };
}
$('sun-edit-location').onclick = () => {
  const details = document.querySelector('.schedule-location');
  details.open = true;
  details.scrollIntoView({behavior: 'smooth', block: 'nearest'});
  ($('schedule-latitude').value ? $('schedule-latitude') : $('schedule-address')).focus();
};
$('schedule-cancel').onclick = () => {
  sunPicker?.stopAnimation();
  if (savedSchedule) {
    showSchedule(savedSchedule);
    $('schedule-status').textContent = 'Edit cancelled.';
    return;
  }
  editingTime = undefined;
  scheduleDirty = false;
  $('schedule-time-label').textContent = 'Add a capture';
  $('schedule-kind').value = '';
  $('schedule-time').value = '';
  syncScheduleTrigger();
  $('schedule-status').textContent = 'Edit cancelled.';
};
function scheduleEdited() {
  scheduleDirty = true;
  $('schedule-status').textContent = 'Unsaved changes';
  syncScheduleCancel();
}
let outlookKey;
let locationPreviewDelay;
let locationPreviewRequest;
let previewingLocation = false;

function cancelLocationPreview() {
  clearTimeout(locationPreviewDelay);
  locationPreviewRequest?.abort();
  locationPreviewRequest = undefined;
}
function previewLocation() {
  if (!savedSchedule) return;
  cancelLocationPreview();
  const timezone = $('schedule-zone').value.trim();
  const latitude = $('schedule-latitude').valueAsNumber;
  const longitude = $('schedule-longitude').valueAsNumber;
  if ((!savedSchedule.location && !$('schedule-latitude').value && !$('schedule-longitude').value) ||
      (timezone === savedSchedule.timezone && latitude === savedSchedule.location?.latitude &&
        longitude === savedSchedule.location?.longitude)) {
    previewingLocation = false;
    showOutlook(savedSchedule);
    return;
  }
  previewingLocation = true;
  outlookKey = undefined;
  $('schedule-outlook').hidden = false;
  $('schedule-outlook-title').textContent = 'Tomorrow · Location preview';
  $('outlook-date').textContent = '';
  $('outlook-daylight').hidden = true;
  $('outlook-shot').hidden = true;
  $('outlook-source').hidden = true;
  const status = $('outlook-weather');
  let location;
  try {
    location = solarLocation();
  } catch (error) {
    status.textContent = error.message;
    return;
  }
  status.textContent = 'Calculating sunrise, sunset and weather…';
  locationPreviewDelay = setTimeout(async () => {
    const request = new AbortController();
    locationPreviewRequest = request;
    try {
      const draft = schedulePayload([], false, timezone, location);
      const response = await post('/api/schedule/outlook', draft, request.signal);
      const outlook = await response.json();
      if (!request.signal.aborted) showOutlook(outlook, true);
    } catch (error) {
      if (!request.signal.aborted) status.textContent = error.message;
    }
  }, 300);
}
function forecastDescription(code) {
  if (code === 0) return 'Clear';
  if (code <= 3) return ['Clear', 'Mostly clear', 'Partly cloudy', 'Overcast'][code];
  if (code <= 48) return 'Fog';
  if (code <= 57) return 'Drizzle';
  if (code <= 67 || (code >= 80 && code <= 82)) return 'Rain';
  if (code <= 86) return 'Snow';
  return 'Thunderstorms';
}
function showOutlook(schedule, preview = false) {
  const card = $('schedule-outlook');
  const sun = schedule.tomorrowSun;
  card.hidden = false;
  $('schedule-outlook-title').textContent = preview ? 'Tomorrow · Location preview' : 'Tomorrow';
  $('outlook-shot').hidden = preview;
  const options = {timeZone: schedule.timezone, hour: 'numeric', minute: '2-digit'};
  const formatTime = new Intl.DateTimeFormat(undefined, options);
  const formatShot = new Intl.DateTimeFormat(undefined, {
    ...options, weekday: 'short', month: 'short', day: 'numeric',
  });
  const next = schedule.nextCaptureAt;
  $('outlook-next').textContent = next ? formatShot.format(next * 1000) : 'No capture scheduled';
  $('outlook-daylight').hidden = !sun;
  if (!sun) {
    outlookKey = undefined;
    $('outlook-source').hidden = true;
    $('outlook-date').textContent = '';
    $('outlook-weather').textContent = 'Set the camera location for sunrise, sunset and weather.';
    return;
  }
  $('outlook-date').textContent = new Intl.DateTimeFormat(undefined, {
    timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric',
  }).format(new Date(sun.date + 'T12:00:00Z'));
  $('outlook-sunrise').textContent = sun.sunrise ? formatTime.format(sun.sunrise * 1000) : 'No sunrise';
  $('outlook-sunset').textContent = sun.sunset ? formatTime.format(sun.sunset * 1000) : 'No sunset';
  outlookSunDate = sun.date;
  if ($('sun-viewer')) $('sun-viewer').hidden = false;
  requestAnimationFrame(syncSunPicker);
  if (preview) {
    showForecast(schedule.forecast, sun.date);
    return;
  }
  const key = JSON.stringify([schedule.location, schedule.timezone, sun.date, Math.floor(Date.now() / 1800000)]);
  if (key === outlookKey) return;
  outlookKey = key;
  $('outlook-source').hidden = true;
  $('outlook-weather').textContent = 'Loading forecast…';
  void loadForecast(key, sun.date);
}
async function loadForecast(key, date) {
  let forecast;
  try {
    forecast = (await (await api('/api/schedule/forecast')).json()).forecast;
  } catch {
    // Keep the offline solar preview visible if weather cannot load.
  }
  if (key !== outlookKey) return;
  if (forecast?.date !== date) outlookKey = undefined;
  showForecast(forecast, date);
}
function showForecast(forecast, date) {
  if (forecast?.date !== date) {
    $('outlook-weather').textContent = 'Weather forecast unavailable.';
    $('outlook-source').hidden = true;
    return;
  }
  const temp = new Intl.NumberFormat(undefined, {
    style: 'unit', unit: 'celsius', unitDisplay: 'narrow', maximumFractionDigits: 0,
  });
  $('outlook-weather').textContent = [
    forecastDescription(forecast.weather_code),
    temp.format(forecast.temperature_2m_min) + ' to ' + temp.format(forecast.temperature_2m_max),
    'Peak precipitation chance ' + Math.round(forecast.precipitation_probability_max) + '%',
  ].join(' · ');
  $('outlook-source').hidden = false;
}

let nextCaptureAt = null;
let countdownTimer;
let savedSchedule;
let editingTime;
let scheduleDirty = false;
async function tickSchedule() {
  clearTimeout(countdownTimer);
  const countdown = $('schedule-next');
  if (activeTab !== 'schedule' || document.hidden || nextCaptureAt === null) {
    countdown.hidden = true;
    return;
  }
  const seconds = Math.max(0, Math.ceil(nextCaptureAt - Date.now() / 1000));
  const pad = value => String(value).padStart(2, '0');
  countdown.textContent = 'Next capture in ' + pad(Math.floor(seconds / 3600)) +
    'h:' + pad(Math.floor(seconds / 60) % 60) + 'm:' + pad(seconds % 60) + 's';
  countdown.hidden = false;
  if (seconds === 0) {
    try {
      const response = await api('/api/schedule');
      const schedule = await response.json();
      nextCaptureAt = schedule.nextCaptureAt ?? null;
      if (!previewingLocation) showOutlook(schedule);
      if (!scheduleDirty && editingTime === undefined && savedSchedule) {
        savedSchedule = schedule;
        $('schedule-times').replaceChildren(...scheduleRules(schedule).map(scheduleRow));
      }
    } catch (error) {
      countdown.textContent = error.message;
    }
  }
  countdownTimer = setTimeout(tickSchedule, seconds > 0 ? 1000 : 5000);
}
function showSchedule(schedule) {
  cancelLocationPreview();
  previewingLocation = false;
  savedSchedule = schedule;
  scheduleDirty = false;
  editingTime = undefined;
  $('schedule-time').value = '';
  $('schedule-kind').value = '';
  $('schedule-offset').value = 0;
  $('schedule-offset-direction').value = '1';
  $('schedule-elevation').value = 5;
  $('schedule-elevation-slider').value = 5;
  $('schedule-sun-direction').value = 'rising';
  $('schedule-latitude').value = schedule.location?.latitude ?? '';
  $('schedule-longitude').value = schedule.location?.longitude ?? '';
  $('schedule-facing').value = schedule.facing ?? '';
  if (schedule.location) placeLocationMarker(schedule.location.latitude, schedule.location.longitude);
  else locationMarker?.remove();
  $('schedule-time-label').textContent = 'Add a capture';
  syncLocationSummary();
  syncScheduleTrigger();
  const rules = scheduleRules(schedule);
  $('schedule-times').replaceChildren(...rules.map(scheduleRow));
  $('schedule-empty').hidden = rules.length > 0;
  $('schedule-zone').value = (schedule.inheritsTimezone && localZone) || schedule.timezone;
  $('schedule-status').textContent = schedule.enabled
    ? 'Daily captures are on (' + schedule.timezone + ').'
    : rules.length ? 'Select Save schedule to activate these capture times.' : 'No daily captures scheduled.';
  nextCaptureAt = schedule.nextCaptureAt ?? null;
  showOutlook(schedule);
  void tickSchedule();
}
let scheduleLoaded = false;
let scheduleLoading = false;
async function loadSchedule() {
  if (scheduleLoaded || scheduleLoading || !connected()) return;
  scheduleLoading = true;
  $('schedule-retry').hidden = true;
  $('schedule-status').textContent = 'Reading schedule…';
  try {
    const response = await api('/api/schedule');
    showSchedule(await response.json());
    scheduleLoaded = true;
    $('schedule-fields').disabled = false;
  } catch (error) {
    $('schedule-status').textContent = error.message;
    $('schedule-retry').hidden = false;
  } finally {
    scheduleLoading = false;
  }
}
const tabButtons = [...document.querySelectorAll('.console-tab[data-tab]')];
const tabPanels = [...document.querySelectorAll('.tab-panel[data-panel]')];
function applyTabState(name, { updateHash = true, push = false, focusTab = false } = {}) {
  const target = tabNames.includes(name) ? name : 'live';
  const previous = activeTab;
  activeTab = target;
  document.body.dataset.activeTab = target;
  for (const button of tabButtons) {
    const selected = button.dataset.tab === target;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    if (selected && focusTab) button.focus();
  }
  for (const panel of tabPanels) {
    panel.hidden = panel.dataset.panel !== target;
  }
  if (updateHash) {
    const nextHash = '#' + target;
    if (location.hash !== nextHash) {
      if (push) history.pushState(null, '', nextHash);
      else history.replaceState(null, '', nextHash);
    }
  }
  if (previous === 'live' && target !== 'live') {
    clearTimeout(previewTimer);
    previewRequest?.abort();
  }
  if (previous === 'schedule' && target !== 'schedule') {
    sunPicker?.stopAnimation();
    clearTimeout(countdownTimer);
  }
  if (target === 'live') {
    if (connected() && !document.hidden) {
      if (!previewAsleep) schedulePreview(0);
      if (previous !== 'live') syncVisibleSettings();
    }
  } else if (target === 'schedule') {
    if (connected()) {
      void loadSchedule();
      if (savedSchedule && !previewingLocation) showOutlook(savedSchedule);
      requestAnimationFrame(() => {
        syncSunPicker();
        locationMap?.resize();
      });
    }
    void tickSchedule();
  } else if (target === 'photos') {
    if (connected()) {
      void photos();
      requestAnimationFrame(updateCarouselNav);
    }
  }
  window.dispatchEvent(new CustomEvent('camera:tab', { detail: { tab: target, previous } }));
}
for (const button of tabButtons) {
  button.onclick = () => applyTabState(button.dataset.tab, { updateHash: true, push: true });
  button.onkeydown = (event) => {
    const index = tabNames.indexOf(button.dataset.tab);
    if (index === -1) return;
    let next = -1;
    if (event.key === 'ArrowRight') next = (index + 1) % tabNames.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabNames.length) % tabNames.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabNames.length - 1;
    if (next === -1) return;
    event.preventDefault();
    applyTabState(tabNames[next], { updateHash: true, push: true, focusTab: true });
  };
}
function syncTabFromHash() {
  const hashTab = location.hash.slice(1).toLowerCase();
  if (tabNames.includes(hashTab) && hashTab !== activeTab) {
    applyTabState(hashTab, { updateHash: false });
  } else if (!location.hash && activeTab !== 'live') {
    applyTabState('live', { updateHash: false });
  }
}
window.addEventListener('hashchange', syncTabFromHash);
window.addEventListener('popstate', syncTabFromHash);
document.addEventListener('visibilitychange', tickSchedule);
$('schedule-retry').onclick = loadSchedule;
$('schedule-form').oninput = event => {
  if (event.target !== addressInput) scheduleEdited();
  if (['schedule-latitude', 'schedule-longitude', 'schedule-zone'].includes(event.target.id)) {
    previewLocation();
    syncSunPicker();
  }
  if (event.target.id === 'schedule-facing') syncSunPicker();
};
$('schedule-test').onclick = async () => {
  const button = $('schedule-test');
  button.disabled = true;
  $('schedule-status').textContent = 'Starting test capture…';
  try {
    await post('/api/schedule/test', {});
    $('schedule-status').textContent = 'Test capture queued. Check Photos on the Pi for the result.';
  } catch (error) {
    $('schedule-status').textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
for (const zone of new Set(['UTC', ...(Intl.supportedValuesOf?.('timeZone') || [])])) {
  $('schedule-zones').append(new Option(zone));
}
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
if (localZone) {
  const localZoneButton = $('schedule-local-zone');
  localZoneButton.hidden = false;
  localZoneButton.title = 'Use ' + localZone + ' for daily capture times';
  localZoneButton.onclick = () => { $('schedule-zone').value = localZone; scheduleEdited(); previewLocation(); };
}
async function saveSchedule(schedule, message) {
  $('schedule-fields').disabled = true;
  $('schedule-status').textContent = message;
  try {
    const response = await post('/api/schedule', schedule);
    showSchedule(await response.json());
  } catch (error) {
    $('schedule-status').textContent = error.message;
  } finally {
    $('schedule-fields').disabled = false;
  }
}
$('schedule-form').onsubmit = event => {
  event.preventDefault();
  if (!scheduleLoaded || $('schedule-fields').disabled) return;
  try {
    const draft = draftRule();
    if (editingTime !== undefined && !draft) throw new Error('Choose a capture trigger.');
    const rules = scheduleRules(savedSchedule).filter(rule => rule !== editingTime);
    if (draft !== null) rules.push(draft);
    const needsLocation = rules.some(rule => typeof rule !== 'string') ||
      $('schedule-latitude').value !== '' || $('schedule-longitude').value !== '';
    const location = needsLocation ? solarLocation() : undefined;
    const facing = cameraFacing();
    void saveSchedule(schedulePayload(rules, rules.length > 0, $('schedule-zone').value.trim(), location, facing), 'Saving schedule…');
  } catch (error) {
    $('schedule-status').textContent = error.message;
  }
};
if (sidedoor) {
  $('controls-lock').onclick = async () => {
    try {
      const response = await fetch('/access/logout', {method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
      if (!response.ok && response.status !== 401) throw new Error();
      location.replace('/');
    } catch {
      $('status').textContent = 'Could not lock the camera. Try again.';
    }
  };
}
if (connected()) start();
else {
  applyTabState(activeTab, { updateHash: false });
  $('login').hidden = false;
  $('login-form').onsubmit = async event => {
    event.preventDefault(); token = $('access-key').value;
    try { await api('/api/photos'); sessionStorage.setItem('camera-token', token); $('access-key').value = ''; $('login').hidden = true; start(); }
    catch { token = ''; $('login-error').textContent = 'Access key was not accepted.'; }
  };
}
function syncVisibleSettings() {
  if (document.hidden || activeTab !== 'live') {
    clearTimeout(previewTimer);
    return;
  }
  if (connected() && !selecting && !externalBusy) withCamera('Reading camera settings…', settings);
  else schedulePreview();
}
document.addEventListener('visibilitychange', syncVisibleSettings);
setInterval(syncVisibleSettings, 10000);
