import { mountLottieToggle } from './lottie-controls.js';
import { post } from './request.js';
import { filterAndSortPhotos } from './photo-filter.js';
import { mountTimelapse } from './timelapse.js';

const byId = (id) => document.getElementById(id);
const unlock = byId('unlock');
const invite = byId('invite');
const lock = byId('lock');
const camera = byId('camera');
const status = byId('status');
const photos = byId('photos');
const photosCount = byId('photos-count');
const photosNav = byId('photos-nav');
const photosPrev = byId('photos-prev');
const photosNext = byId('photos-next');
const photosShell = byId('photos-shell');
const photosEdgePrev = byId('photos-edge-prev');
const photosEdgeNext = byId('photos-edge-next');
const photosToolbar = byId('photos-toolbar');
const photosKinds = byId('photos-kinds');
const photosFrom = byId('photos-from');
const photosThrough = byId('photos-through');
const photosSort = byId('photos-sort');
const photosReset = byId('photos-reset');
const photoStamp = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});
const preview = byId('preview');
const previewStatus = byId('preview-status');
const previewSleep = byId('preview-sleep');
const photoDialog = byId('photo-dialog');
const photoFull = byId('photo-full');
const photoStatus = byId('photo-status');
const photoPrev = byId('photo-prev');
const photoNext = byId('photo-next');
const photoCounter = byId('photo-counter');
const photoResolution = byId('photo-resolution');
const photoTraffic = byId('photo-traffic');
const photoTrafficOn = byId('photo-traffic-on');
const photoTrafficSwitch = byId('photo-traffic-switch');
const photoTrafficOff = byId('photo-traffic-off');
const photoTrafficLottie = mountLottieToggle(photoTrafficSwitch, {
  src: '/lottie/toggle-switch-emerald.json',
  initialOn: false,
});
const photoSd = byId('photo-sd');
const photoHd = byId('photo-hd');
const photoDepth = byId('photo-depth');
const photoDepthLegend = byId('photo-depth-legend');
const photoDownload = byId('photo-download');
const photoLoading = byId('photo-loading');
const photoProgress = byId('photo-progress');
const timelapse = mountTimelapse(byId('timelapse'), { onUnauthorized: () => locked() });
const familyLogin = document.body.hasAttribute('data-family');
const guestPage = document.body.hasAttribute('data-guest');
const lanPage = document.body.hasAttribute('data-lan');
const passwordSubmit = byId('password-submit');
const passkeyButton = byId('login-passkey');
const passkeyOffer = byId('passkey-offer');
const canUsePasskeys = Boolean(window.PublicKeyCredential && navigator.credentials);
passkeyButton.hidden = !canUsePasskeys || (guestPage && !familyLogin);
let generation = 0;
let previewGeneration = 0;
let galleryRequest = 0;
let gallerySnapshot = '';
let allPhotos = [];
let activePhotoKind = 'all';
let photoRequest;
let photoSdUrl;
let photoHdUrl;
let photoDepthUrl;
let activeViewMode = 'sd';
let activeLastPhotoMode = 'sd';
let preferCleanPhoto = false;
let photoTransitionRequest;
const depthJetCache = new Map();
const depthSourceCache = new Map();
const photoCache = new Map();
const photoCacheLifetime = 3 * 60 * 1000;
const thumbCache = new Map();
const thumbPending = new Map();
let thumbAbort = new AbortController();
let thumbObserver;
let timer;
let idleTimer;
let idleSeconds = 15;
let lastActivity = 0;
let sleeping = false;
let manualSleep = false;
let imageUrl;
let streamRequest;
let inviteCode = lanPage ? null : new URLSearchParams(location.hash.slice(1)).get('invite');
if (inviteCode) history.replaceState(null, '', location.pathname);

function stopPreview() {
  previewGeneration++;
  clearTimeout(timer);
  streamRequest?.abort();
}

function clearFrame() {
  if (imageUrl) URL.revokeObjectURL(imageUrl);
  imageUrl = undefined;
  preview.removeAttribute('src');
  preview.hidden = true;
}

function stopIdleTimer() {
  clearTimeout(idleTimer);
  idleTimer = undefined;
}

function setManualSleep(enabled) {
  manualSleep = enabled;
  previewSleep.textContent = enabled ? 'Resume preview' : 'Sleep preview';
  previewSleep.title = enabled ? 'Start streaming in this tab again' :
    'Stop streaming in this tab until you resume';
}

function clearThumbnails() {
  thumbObserver?.disconnect();
  thumbObserver = undefined;
  thumbAbort.abort();
  thumbAbort = new AbortController();
  thumbPending.clear();
  for (const url of thumbCache.values()) URL.revokeObjectURL(url);
  thumbCache.clear();
}

function updateCarouselNav() {
  const maxScroll = Math.max(0, photos.scrollWidth - photos.clientWidth);
  const hasOverflow = maxScroll > 2;
  const canLeft = hasOverflow && photos.scrollLeft > 2;
  const canRight = hasOverflow && photos.scrollLeft < maxScroll - 2;
  if (photosShell) {
    photosShell.dataset.scrollLeft = String(canLeft);
    photosShell.dataset.scrollRight = String(canRight);
  }
  if (photosEdgePrev) photosEdgePrev.hidden = !canLeft;
  if (photosEdgeNext) photosEdgeNext.hidden = !canRight;
  if (!photosNav || !photosPrev || !photosNext) return;
  photosNav.hidden = !hasOverflow;
  if (!hasOverflow) return;
  photosPrev.disabled = !canLeft;
  photosNext.disabled = !canRight;
}

function scrollCarousel(direction) {
  photos.classList.remove('is-edge-scrolling');
  const step = Math.max(220, Math.floor(photos.clientWidth * 0.8));
  photos.scrollBy({ left: direction * step });
}

function attachDockCarousel(track, itemSelector, shell = null) {
  const maxScale = 1.32;
  const maxLift = 8;
  const radius = 250;
  const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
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

  function items() {
    return [...track.querySelectorAll(itemSelector)].filter((node) => !node.classList.contains('gallery-empty'));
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
    const list = items();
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
      const current = state.get(node) ?? { scale: 1, dx: 0 };
      const width = node.offsetWidth || 160;
      const center = trackRect.left + node.offsetLeft - track.scrollLeft + width / 2;
      let targetScale = 1;
      if (pointerX !== null && !reducedMotion()) {
        const dist = Math.abs(pointerX - center);
        if (dist < radius) {
          const weight = 0.5 * (1 + Math.cos((Math.PI * dist) / radius));
          targetScale = 1 + (maxScale - 1) * weight;
        }
      }
      return { node, current, width, center, targetScale };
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
      state.set(m.node, { scale: settledScale, dx: settledDx });
      if (settledScale > peakScale) {
        peakScale = settledScale;
        activeIndex = i;
      }
      const progress = (settledScale - 1) / (maxScale - 1);
      if (settledScale <= 1.001 && Math.abs(settledDx) < 0.2) {
        m.node.style.transform = '';
        m.node.style.zIndex = '';
      } else {
        const lift = progress * maxLift;
        m.node.style.transform = `translate3d(${settledDx.toFixed(2)}px, ${(-lift).toFixed(2)}px, 0) scale(${settledScale.toFixed(4)})`;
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

  function schedule() {
    if (!rafId) rafId = requestAnimationFrame(stepFrame);
  }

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
    const item = event.target.closest?.(itemSelector);
    if (!item || !track.contains(item)) return;
    const rect = item.getBoundingClientRect();
    pointerX = rect.left + rect.width / 2;
    pointerActive = false;
    schedule();
  });
  track.addEventListener('focusout', (event) => {
    if (!track.contains(event.relatedTarget)) resetPointer();
  });
  track.addEventListener('scroll', () => {
    if (pointerX !== null) schedule();
  }, { passive: true });

  return {
    reset: resetPointer,
  };
}

const photoDock = attachDockCarousel(photos, 'li', photosShell);

if (photosPrev && photosNext) {
  photosPrev.addEventListener('click', () => scrollCarousel(-1));
  photosNext.addEventListener('click', () => scrollCarousel(1));
  photosEdgePrev?.addEventListener('click', () => scrollCarousel(-1));
  photosEdgeNext?.addEventListener('click', () => scrollCarousel(1));
  photos.addEventListener('scroll', updateCarouselNav, { passive: true });
  window.addEventListener('resize', updateCarouselNav, { passive: true });
}

function resetGalleryFilters() {
  activePhotoKind = 'all';
  if (photosFrom) photosFrom.value = '';
  if (photosThrough) photosThrough.value = '';
  if (photosSort) photosSort.value = 'new';
  if (photosKinds) {
    for (const button of photosKinds.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.kind === 'all'));
    }
  }
}

if (photosKinds) {
  for (const button of photosKinds.querySelectorAll('button')) {
    button.addEventListener('click', () => {
      const nextKind = button.dataset.kind || 'all';
      if (activePhotoKind === nextKind) return;
      activePhotoKind = nextKind;
      for (const item of photosKinds.querySelectorAll('button')) {
        item.setAttribute('aria-pressed', String(item.dataset.kind === activePhotoKind));
      }
      renderPhotos({ resetScroll: true });
    });
  }
}
for (const control of [photosFrom, photosThrough, photosSort]) {
  control?.addEventListener('change', () => renderPhotos({ resetScroll: true }));
}
photosReset?.addEventListener('click', () => {
  resetGalleryFilters();
  renderPhotos({ resetScroll: true });
});

function locked() {
  generation++;
  galleryRequest++;
  gallerySnapshot = '';
  allPhotos = [];
  resetGalleryFilters();
  stopPreview();
  stopIdleTimer();
  sleeping = false;
  setManualSleep(false);
  clearFrame();
  previewStatus.hidden = false;
  previewStatus.textContent = 'Waiting for the camera…';
  clearThumbnails();
  photoDock.reset();
  photos.replaceChildren();
  if (photosCount) photosCount.textContent = '';
  if (photosNav) photosNav.hidden = true;
  if (photosToolbar) photosToolbar.hidden = true;
  if (photosReset) photosReset.hidden = true;
  timelapse.reset();
  clearPhoto();
  photoCache.clear();
  photoDialog.close();
  camera.hidden = lock.hidden = true;
  passkeyOffer.hidden = true;
  invite.hidden = !inviteCode;
  unlock.hidden = lanPage || Boolean(inviteCode) || (guestPage && !familyLogin);
  if (unlock.hidden && !inviteCode && guestPage && !lanPage)
    status.textContent = 'Open the invitation link from the camera owner.';
}

const fileSize = (bytes) => bytes < 1_000_000 ? `${Math.ceil(bytes / 1000)} KB` :
  `${(bytes / 1_000_000).toFixed(1)} MB`;

function showPhotoProgress(received, total, complete = false) {
  if (Number.isFinite(total) && total > 0) {
    const percent = complete ? 100 : Math.min(99, Math.floor(received / total * 100));
    photoProgress.value = percent;
    byId('photo-percent').textContent = `${percent}%`;
    byId('photo-bytes').textContent = `${fileSize(received)} of ${fileSize(total)}`;
  } else {
    photoProgress.removeAttribute('value');
    byId('photo-percent').textContent = 'Loading photo…';
    byId('photo-bytes').textContent = `${fileSize(received)} loaded`;
  }
}

let visiblePhotos = [];
let activePhotoName = null;
let activePhotoIndex = -1;
let photoHdRequest;
let activePhotoMeta = null;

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

async function renderViewerJetDepthBlob(depthImg) {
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

async function decodeViewerUrl(url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

function abortViewerTransition() {
  cancelViewerHdSplash();
  photoHdRequest?.abort();
  photoHdRequest = undefined;
  photoTransitionRequest?.abort();
  photoTransitionRequest = undefined;
}

function photoStem(name) {
  const base = String(name || 'photo').split('/').at(-1);
  return base.replace(/\.[^.]+$/, '') || base;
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

function setPhotoSdState(state, label = 'SD', title = '') {
  if (!photoSd) return;
  if (state === 'hidden') {
    photoSd.hidden = true;
    photoSd.dataset.state = '';
    photoSd.disabled = true;
    return;
  }
  photoSd.hidden = false;
  photoSd.dataset.state = state;
  photoSd.disabled = state === 'loading';
  photoSd.setAttribute('aria-pressed', String(state === 'active'));
  photoSd.title = title;
  const text = photoSd.querySelector('.photo-hd-label');
  if (text) text.textContent = label;
}

function setPhotoHdState(state, label = 'HD', title = '') {
  if (!photoHd) return;
  if (state === 'hidden') {
    photoHd.hidden = true;
    photoHd.dataset.state = '';
    photoHd.disabled = true;
    return;
  }
  photoHd.hidden = false;
  photoHd.dataset.state = state;
  photoHd.disabled = state === 'loading';
  photoHd.setAttribute('aria-pressed', String(state === 'ready' && activeViewMode === 'hd'));
  photoHd.title = title;
  const text = photoHd.querySelector('.photo-hd-label');
  if (text) text.textContent = label;
}

function setPhotoDepthState(state, label = 'Depth', title = '') {
  if (!photoDepth) return;
  if (state === 'hidden') {
    photoDepth.hidden = true;
    photoDepth.dataset.state = '';
    photoDepth.disabled = true;
    return;
  }
  photoDepth.hidden = false;
  photoDepth.dataset.state = state;
  photoDepth.disabled = state === 'loading' || state === 'unavailable';
  photoDepth.setAttribute('aria-pressed', String(state === 'active'));
  photoDepth.title = title;
  const text = photoDepth.querySelector('.photo-hd-label');
  if (text) text.textContent = label;
}

function setPhotoTrafficState({ visible = false, clean = false, animate = false } = {}) {
  if (!photoTraffic) return;
  photoTraffic.hidden = !visible;
  photoTraffic.setAttribute('data-selected', clean ? '1' : '0');
  photoTrafficOn?.setAttribute('aria-pressed', String(!clean));
  photoTrafficOff?.setAttribute('aria-pressed', String(clean));
  photoTrafficLottie.setOn(clean, animate);
}

function viewerResolutionText(dims, modeLabel, clean) {
  const suffix = clean ? ' · No traffic' : '';
  return `${dims} · ${modeLabel}${suffix}`;
}

function updateViewerDownloadLink() {
  if (!photoDownload || !activePhotoMeta) return;
  const cleanSuffix = activePhotoMeta.clean ? '-no-traffic' : '';
  const cleanDesc = activePhotoMeta.clean ? ' (No traffic)' : '';
  if (activeViewMode === 'depth' && photoDepthUrl) {
    photoDownload.href = photoDepthUrl;
    photoDownload.download = `${photoStem(activePhotoMeta.name)}${cleanSuffix}-depth-jet.jpg`;
    photoDownload.title = `Download the Jet colormap depth map currently shown${cleanDesc} (${activePhotoMeta.depthDims}, JPEG)`;
  } else if (activeViewMode === 'hd' && photoHdUrl) {
    photoDownload.href = photoHdUrl;
    photoDownload.download = activePhotoMeta.clean
      ? `${photoStem(activePhotoMeta.name)}-no-traffic.jpg`
      : activePhotoMeta.name.split('/').at(-1);
    photoDownload.title = `Download the full-resolution photo currently shown${cleanDesc} (${activePhotoMeta.fullDims || activePhotoMeta.sdDims}, ${fileSize(activePhotoMeta.bytes)})`;
  } else if (photoSdUrl) {
    photoDownload.href = photoSdUrl;
    photoDownload.download = `${photoStem(activePhotoMeta.name)}${cleanSuffix}-sd.jpg`;
    photoDownload.title = `Download the SD preview image currently shown${cleanDesc} (${activePhotoMeta.sdDims}). Click HD first to download the full-resolution original.`;
  }
}

function syncViewerViewButtons() {
  if (!activePhotoMeta) return;
  setPhotoSdState(
    activeViewMode === 'sd' ? 'active' : 'available',
    'SD',
    activeViewMode === 'sd'
      ? `Showing fast SD preview (${activePhotoMeta.sdDims})`
      : `Switch back to fast SD preview${activePhotoMeta.sdDims ? ` (${activePhotoMeta.sdDims})` : ''} with inverse depth reveal`,
  );
  if (activePhotoMeta.isFullOriginal) {
    setPhotoHdState(
      'ready',
      'HD',
      activeViewMode === 'hd'
        ? `Showing full-resolution original (${activePhotoMeta.fullDims})`
        : `Switch to full-resolution original (${activePhotoMeta.fullDims}) with 3s depth reveal`,
    );
  } else {
    setPhotoHdState('available', 'HD', `Load full-resolution original (${fileSize(activePhotoMeta.bytes)}) with 3s depth reveal`);
  }
  if (activePhotoMeta.depthUnavailable) {
    setPhotoDepthState('unavailable', 'Depth', 'Depth map is not available for this photo yet');
  } else if (activeViewMode === 'depth') {
    setPhotoDepthState('active', 'Depth', 'Transform back to photo view with inverse depth reveal');
  } else {
    setPhotoDepthState('available', 'Depth', 'Transform photo into Apple Depth Pro 2 Jet colormap');
  }
  updateViewerDownloadLink();
}

async function runViewerDepthTransition({
  toUrl,
  toImage = null,
  depthSource,
  direction,
  blurFrom,
  tint,
  signal,
  onStart,
}) {
  const stage = photoFull.parentElement?.parentElement;
  if (!stage || !photoFull.complete || photoFull.naturalWidth <= 0) return;
  const targetImg = toImage || await decodeViewerUrl(toUrl);
  if (signal.aborted || !photoDialog.open) return;
  onStart?.();
  await playViewerDepthSplash({
    img: photoFull,
    stage,
    lowSource: photoFull,
    highSource: targetImg,
    depthSource,
    signal,
    durationMs: 3000,
    direction,
    blurFrom,
    tint,
  });
}

async function showViewerSdMode({ animate = true } = {}) {
  if (!activePhotoMeta) return;
  if (activeViewMode === 'sd' && !photoTransitionRequest && !photoHdRequest) return;
  const fromMode = activeViewMode;
  abortViewerTransition();
  const { name, encoded, cacheKey, clean } = activePhotoMeta;
  const cleanQuery = clean ? '?clean=1' : '';
  const request = new AbortController();
  photoTransitionRequest = request;
  try {
    const depthPromise = animate ? fetchViewerDepthImage(encoded, request.signal, cacheKey, clean) : Promise.resolve(null);
    let sdImg = null;
    if (!photoSdUrl) {
      setPhotoSdState('loading', 'SD…', 'Loading fast SD preview…');
      const response = await fetch('/photo/' + encoded + cleanQuery, { signal: request.signal });
      if (!response.ok || request.signal.aborted || !photoDialog.open || activePhotoName !== name) return;
      const blob = await response.blob();
      if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) return;
      photoSdUrl = URL.createObjectURL(blob);
      storePhotoCache(cacheKey, blob, false);
      sdImg = await decodeViewerUrl(photoSdUrl);
      if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) return;
      activePhotoMeta.sdDims = `${sdImg.naturalWidth} × ${sdImg.naturalHeight}`;
    }
    if (animate && fromMode !== 'sd') {
      const depthImg = await depthPromise;
      if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) return;
      await runViewerDepthTransition({
        toUrl: photoSdUrl,
        toImage: sdImg,
        depthSource: depthImg,
        direction: -1,
        blurFrom: 0,
        tint: fromMode === 'depth' ? [0.68, 0.86, 1.0] : [0.56, 0.84, 1.0],
        signal: request.signal,
        onStart: () => setPhotoSdState('loading', 'Switching SD…', 'Transforming back to SD preview…'),
      });
      if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) return;
    }
    if (photoDepthLegend) photoDepthLegend.hidden = true;
    photoFull.src = photoSdUrl;
    activeViewMode = 'sd';
    activeLastPhotoMode = 'sd';
    if (photoResolution) {
      photoResolution.hidden = false;
      photoResolution.textContent = viewerResolutionText(activePhotoMeta.sdDims, 'SD', clean);
    }
    syncViewerViewButtons();
  } catch {
    if (!request.signal.aborted && photoDialog.open && activePhotoName === name) syncViewerViewButtons();
  } finally {
    if (photoTransitionRequest === request) photoTransitionRequest = undefined;
  }
}

async function showViewerHdMode({ animate = true } = {}) {
  if (!activePhotoMeta || !photoHdUrl) return;
  if (activeViewMode === 'hd' && !photoTransitionRequest && !photoHdRequest) return;
  const fromMode = activeViewMode;
  abortViewerTransition();
  const { name, encoded, cacheKey, clean } = activePhotoMeta;
  const request = new AbortController();
  photoTransitionRequest = request;
  try {
    if (animate && fromMode !== 'hd') {
      const depthImg = await fetchViewerDepthImage(encoded, request.signal, cacheKey, clean);
      if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) return;
      const isFromDepth = fromMode === 'depth';
      await runViewerDepthTransition({
        toUrl: photoHdUrl,
        depthSource: depthImg,
        direction: isFromDepth ? -1 : 1,
        blurFrom: isFromDepth ? 0 : 1,
        tint: isFromDepth ? [0.68, 0.86, 1.0] : [0.56, 0.84, 1.0],
        signal: request.signal,
        onStart: () => setPhotoHdState('loading', 'Enhancing HD…', isFromDepth ? 'Transforming depth map back to HD…' : 'Applying depth-ordered HD reveal…'),
      });
      if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) return;
    }
    if (photoDepthLegend) photoDepthLegend.hidden = true;
    photoFull.src = photoHdUrl;
    activeViewMode = 'hd';
    activeLastPhotoMode = 'hd';
    if (photoResolution) {
      photoResolution.hidden = false;
      photoResolution.textContent = viewerResolutionText(activePhotoMeta.fullDims, 'Original', clean);
    }
    syncViewerViewButtons();
  } catch {
    if (!request.signal.aborted && photoDialog.open && activePhotoName === name) syncViewerViewButtons();
  } finally {
    if (photoTransitionRequest === request) photoTransitionRequest = undefined;
  }
}

function showViewerPhotoMode() {
  if (!activePhotoMeta) return;
  if (activeLastPhotoMode === 'hd' && photoHdUrl) {
    void showViewerHdMode();
    return;
  }
  void showViewerSdMode();
}

async function toggleViewerDepthView() {
  if (!activePhotoMeta) return;
  if (activeViewMode === 'depth') {
    showViewerPhotoMode();
    return;
  }
  abortViewerTransition();
  const { name, encoded, cacheKey, clean } = activePhotoMeta;
  const request = new AbortController();
  photoTransitionRequest = request;
  setPhotoDepthState('loading', 'Depth…', 'Loading Apple Depth Pro 2 depth map…');
  try {
    let depthImg = depthSourceCache.get(cacheKey) || null;
    let jet = depthJetCache.get(cacheKey);
    if (!jet || !depthImg) {
      depthImg = depthImg || await fetchViewerDepthImage(encoded, request.signal, cacheKey, clean);
      if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) return;
      if (!depthImg) {
        activePhotoMeta.depthUnavailable = true;
        syncViewerViewButtons();
        return;
      }
      if (!jet) {
        jet = await renderViewerJetDepthBlob(depthImg);
        if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) return;
        storeDepthJetCache(cacheKey, jet);
      }
    }
    const nextDepthUrl = URL.createObjectURL(jet.blob);
    let depthJetImg;
    try {
      depthJetImg = await decodeViewerUrl(nextDepthUrl);
    } catch {
      URL.revokeObjectURL(nextDepthUrl);
      throw new Error('decode failed');
    }
    if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) {
      URL.revokeObjectURL(nextDepthUrl);
      return;
    }
    await runViewerDepthTransition({
      toUrl: nextDepthUrl,
      toImage: depthJetImg,
      depthSource: depthImg,
      direction: 1,
      blurFrom: 0,
      tint: [0.44, 0.94, 0.88],
      signal: request.signal,
      onStart: () => setPhotoDepthState('loading', 'Mapping depth…', 'Transforming photo into Jet depth map…'),
    });
    if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) {
      URL.revokeObjectURL(nextDepthUrl);
      return;
    }
    if (photoDepthUrl) URL.revokeObjectURL(photoDepthUrl);
    photoDepthUrl = nextDepthUrl;
    activePhotoMeta.depthDims = `${jet.width} × ${jet.height}`;
    activeViewMode = 'depth';
    photoFull.src = photoDepthUrl;
    if (photoDepthLegend) photoDepthLegend.hidden = false;
    if (photoResolution) {
      photoResolution.hidden = false;
      photoResolution.textContent = viewerResolutionText(activePhotoMeta.depthDims, 'Depth (Jet)', clean);
    }
    syncViewerViewButtons();
  } catch {
    if (!request.signal.aborted && photoDialog.open && activePhotoName === name) {
      setPhotoDepthState('available', 'Depth', 'Retry loading depth map visualization');
    }
  } finally {
    if (photoTransitionRequest === request) photoTransitionRequest = undefined;
  }
}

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

function updatePhotoDialogNav() {
  const total = visiblePhotos.length;
  const idx = activePhotoName ? visiblePhotos.findIndex((item) => item.name === activePhotoName) : -1;
  activePhotoIndex = idx;
  const show = total > 1 && idx !== -1;
  if (photoPrev) {
    photoPrev.hidden = !show;
    photoPrev.disabled = !show || idx <= 0;
  }
  if (photoNext) {
    photoNext.hidden = !show;
    photoNext.disabled = !show || idx >= total - 1;
  }
  if (photoCounter) {
    photoCounter.hidden = !show;
    photoCounter.textContent = show ? `${idx + 1} / ${total}` : '';
  }
}

function stepPhotoDialog(delta) {
  if (!photoDialog.open || activePhotoIndex === -1) return;
  const targetIndex = activePhotoIndex + delta;
  if (targetIndex < 0 || targetIndex >= visiblePhotos.length) return;
  const target = visiblePhotos[targetIndex];
  void openPhoto(target.name, encodeURIComponent(target.name), target.bytes, target.saved, {
    hasClean: Boolean(target.hasClean),
  });
}

let viewerHdSplashCancel = null;
function cancelViewerHdSplash() {
  viewerHdSplashCancel?.();
  viewerHdSplashCancel = null;
}

function containedViewerRect(img, stage) {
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

function fallbackViewerDepthCanvas() {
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

function fitViewerTexture(source, maxDim) {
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

function playViewerDepthSplash({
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
  cancelViewerHdSplash();
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const box = containedViewerRect(img, stage);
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
    const ctx = canvas.getContext('2d');
    return new Promise((resolve) => {
      let raf = 0;
      const start = performance.now();
      const cleanup = () => {
        if (raf) cancelAnimationFrame(raf);
        canvas.remove();
        if (viewerHdSplashCancel === cleanup) viewerHdSplashCancel = null;
        resolve();
      };
      viewerHdSplashCancel = cleanup;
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
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, fitViewerTexture(source, maxTex));
    return tex;
  };
  const textures = [
    makeTexture(0, lowSource),
    makeTexture(1, highSource),
    makeTexture(2, depthSource || fallbackViewerDepthCanvas()),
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
      if (viewerHdSplashCancel === cleanup) viewerHdSplashCancel = null;
      resolve();
    };
    viewerHdSplashCancel = cleanup;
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

async function fetchViewerDepthImage(encoded, signal, cacheKey, clean = false) {
  if (cacheKey && depthSourceCache.has(cacheKey)) return depthSourceCache.get(cacheKey);
  let url;
  try {
    const response = await fetch('/depth/' + encoded + (clean ? '?clean=1' : ''), { signal });
    if (!response.ok || signal.aborted) return null;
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

function clearPhoto() {
  abortViewerTransition();
  photoRequest?.abort();
  photoRequest = undefined;
  activePhotoMeta = null;
  activeViewMode = 'sd';
  activeLastPhotoMode = 'sd';
  setPhotoSdState('hidden');
  setPhotoHdState('hidden');
  setPhotoDepthState('hidden');
  setPhotoTrafficState({ visible: false, clean: false, animate: false });
  if (photoDepthLegend) photoDepthLegend.hidden = true;
  photoFull.classList.remove('hd-revealed');
  photoFull.removeAttribute('src');
  photoFull.hidden = true;
  if (photoSdUrl) URL.revokeObjectURL(photoSdUrl);
  photoSdUrl = undefined;
  if (photoHdUrl) URL.revokeObjectURL(photoHdUrl);
  photoHdUrl = undefined;
  if (photoDepthUrl) URL.revokeObjectURL(photoDepthUrl);
  photoDepthUrl = undefined;
}

async function loadOriginalViewerPhoto() {
  if (!activePhotoMeta) return;
  if (photoHdUrl) {
    await showViewerHdMode();
    return;
  }
  const fromMode = activeViewMode;
  abortViewerTransition();
  const { name, encoded, bytes, cacheKey, sdDims, clean } = activePhotoMeta;
  const cleanQuery = clean ? '?clean=1' : '';
  const request = new AbortController();
  photoHdRequest = request;
  setPhotoHdState('loading', 'HD 0%', 'Loading full-resolution original…');
  try {
    const depthPromise = fetchViewerDepthImage(encoded, request.signal, cacheKey, clean);
    const fullResponse = await fetch('/download/' + encoded + cleanQuery, { signal: request.signal });
    if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) return;
    if (fullResponse.status === 401) return locked();
    if (!fullResponse.ok || !fullResponse.body) throw new Error('Original unavailable');
    const encoding = fullResponse.headers.get('Content-Encoding');
    const length = !encoding || encoding === 'identity' ? Number(fullResponse.headers.get('Content-Length')) : 0;
    const total = length || bytes;
    let received = 0;
    const chunks = [];
    const reader = fullResponse.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) return;
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        const pct = total > 0 ? Math.min(99, Math.floor(received / total * 100)) : 0;
        setPhotoHdState('loading', total > 0 ? `HD ${pct}%` : 'Loading HD…', 'Loading full-resolution original…');
      }
    } finally {
      reader.releaseLock();
    }
    const fullBlob = new Blob(chunks, { type: rasterMime(name, fullResponse.headers.get('Content-Type')) });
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
    if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) {
      URL.revokeObjectURL(upgradedUrl);
      return;
    }
    const stage = photoFull.parentElement?.parentElement;
    const isFromDepth = fromMode === 'depth';
    if (stage && photoFull.complete && photoFull.naturalWidth > 0) {
      setPhotoHdState('loading', 'Enhancing HD…', isFromDepth ? 'Transforming depth map back to HD…' : 'Applying depth-ordered HD reveal…');
      await playViewerDepthSplash({
        img: photoFull,
        stage,
        lowSource: photoFull,
        highSource: upgraded,
        depthSource: depthImg,
        signal: request.signal,
        durationMs: 3000,
        direction: isFromDepth ? -1 : 1,
        blurFrom: isFromDepth ? 0 : 1,
        tint: isFromDepth ? [0.68, 0.86, 1.0] : [0.56, 0.84, 1.0],
      });
      if (request.signal.aborted || !photoDialog.open || activePhotoName !== name) {
        URL.revokeObjectURL(upgradedUrl);
        return;
      }
    }
    if (photoHdUrl) URL.revokeObjectURL(photoHdUrl);
    photoHdUrl = upgradedUrl;
    activeViewMode = 'hd';
    activeLastPhotoMode = 'hd';
    activePhotoMeta.isFullOriginal = true;
    activePhotoMeta.fullDims = `${upgraded.naturalWidth} × ${upgraded.naturalHeight}`;
    if (photoDepthLegend) photoDepthLegend.hidden = true;
    photoFull.src = upgradedUrl;
    storePhotoCache(cacheKey, fullBlob, true);
    const fullDims = activePhotoMeta.fullDims;
    if (photoResolution) photoResolution.textContent = viewerResolutionText(fullDims, 'Original', clean);
    syncViewerViewButtons();
  } catch {
    if (!request.signal.aborted && photoDialog.open && activePhotoName === name) {
      setPhotoHdState('available', 'HD', `Retry loading full-resolution original (${fileSize(bytes)})`);
      if (photoResolution) photoResolution.textContent = viewerResolutionText(sdDims, 'SD', clean);
    }
  } finally {
    if (photoHdRequest === request) photoHdRequest = undefined;
  }
}

async function openPhoto(name, encoded, bytes, saved, { hasClean = false, initialMode = null, animateTraffic = false } = {}) {
  clearPhoto();
  const request = new AbortController();
  photoRequest = request;
  activePhotoName = name;
  updatePhotoDialogNav();
  const original = /\.(jpe?g|png|webp)$/i.test(name);
  const clean = Boolean(original && hasClean && preferCleanPhoto);
  const cleanQuery = clean ? '?clean=1' : '';
  setPhotoTrafficState({ visible: Boolean(original && hasClean), clean, animate: animateTraffic });
  byId('photo-title').textContent = name.split('/').at(-1);
  if (photoResolution) {
    photoResolution.hidden = true;
    photoResolution.textContent = '';
  }
  byId('photo-download').href = '/download/' + encoded + cleanQuery;
  photoFull.alt = name.split('/').at(-1);
  photoStatus.textContent = '';
  photoLoading.hidden = false;
  showPhotoProgress(0, original ? bytes : 0);
  if (!photoDialog.open) photoDialog.showModal();
  void refreshPreview();
  const cacheKey = JSON.stringify([name, bytes, saved, clean ? 'clean' : 'raw']);
  try {
    const cached = photoCache.get(cacheKey);
    const validCache = cached?.expires > Date.now() ? cached : undefined;
    let blob = validCache?.hdBlob || validCache?.sdBlob;
    let isFullOriginal = Boolean(validCache?.hdBlob);
    const cacheHit = Boolean(blob);
    if (!blob) {
      const response = await fetch((original ? '/photo/' : '/thumbnail/') + encoded + (original ? cleanQuery : ''), { signal: request.signal });
      if (request.signal.aborted || !photoDialog.open) return;
      if (response.status === 401) return locked();
      if (!response.ok) throw new Error('Photo request failed');
      const encoding = response.headers.get('Content-Encoding');
      const length = !encoding || encoding === 'identity' ? Number(response.headers.get('Content-Length')) : 0;
      const total = length || (original ? bytes : 0);
      let received = 0;
      const chunks = [];
      showPhotoProgress(received, total);
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (request.signal.aborted || !photoDialog.open) return;
          if (done) break;
          chunks.push(value);
          received += value.byteLength;
          showPhotoProgress(received, total);
        }
      } finally {
        reader.releaseLock();
      }
      showPhotoProgress(received, total, true);
      blob = new Blob(chunks, { type: response.headers.get('Content-Type') });
      isFullOriginal = !original;
    }
    photoLoading.hidden = cacheHit;
    const objectUrl = URL.createObjectURL(blob);
    if (isFullOriginal) {
      photoHdUrl = objectUrl;
      if (validCache?.sdBlob) photoSdUrl = URL.createObjectURL(validCache.sdBlob);
    } else {
      photoSdUrl = objectUrl;
    }
    await new Promise((resolve, reject) => {
      const signal = request.signal;
      photoFull.addEventListener('load', resolve, { once: true, signal });
      photoFull.addEventListener('error', reject, { once: true, signal });
      signal.addEventListener('abort', resolve, { once: true });
      photoFull.src = objectUrl;
    });
    if (request.signal.aborted || !photoDialog.open) return;
    photoFull.hidden = false;
    photoLoading.hidden = true;
    if (!cacheHit) storePhotoCache(cacheKey, blob, isFullOriginal);
    const dims = `${photoFull.naturalWidth} × ${photoFull.naturalHeight}`;
    const canUpgrade = original && !isFullOriginal;
    if (photoResolution && original) {
      photoResolution.hidden = false;
      photoResolution.textContent = viewerResolutionText(dims, canUpgrade ? 'SD' : 'Original', clean);
    }
    if (original) {
      activeViewMode = canUpgrade ? 'sd' : 'hd';
      activeLastPhotoMode = activeViewMode;
      activePhotoMeta = {
        name,
        encoded,
        bytes,
        saved,
        hasClean: Boolean(hasClean),
        clean,
        cacheKey,
        sdDims: isFullOriginal ? '' : dims,
        fullDims: isFullOriginal ? dims : '',
        isFullOriginal,
        depthDims: '',
        depthUnavailable: false,
      };
      syncViewerViewButtons();
      if (initialMode === 'hd' && !isFullOriginal) {
        void loadOriginalViewerPhoto();
      } else if (initialMode === 'depth') {
        void toggleViewerDepthView();
      }
    }
  } catch {
    if (!request.signal.aborted)
      photoStatus.textContent = 'Preview unavailable. You can still download the original.';
  } finally {
    if (photoRequest === request) photoLoading.hidden = true;
  }
}

photoDialog.addEventListener('close', () => {
  if (photoDialog.open) return;
  clearPhoto();
  activePhotoName = null;
  activePhotoIndex = -1;
  byId('photo-download').removeAttribute('href');
  void refreshPreview();
});
photoDialog.addEventListener('click', (event) => {
  if (event.target === photoDialog) photoDialog.close();
});
function switchViewerClean(nextClean) {
  if (!activePhotoMeta || !activePhotoMeta.hasClean) return;
  const targetClean = Boolean(nextClean);
  if (targetClean === activePhotoMeta.clean) return;
  preferCleanPhoto = targetClean;
  const { name, encoded, bytes, saved, hasClean } = activePhotoMeta;
  const keepMode = activeViewMode;
  void openPhoto(name, encoded, bytes, saved, {
    hasClean,
    initialMode: keepMode,
    animateTraffic: true,
  });
}

photoTrafficOn?.addEventListener('click', () => switchViewerClean(false));
photoTrafficOff?.addEventListener('click', () => switchViewerClean(true));
photoTrafficSwitch?.addEventListener('click', () => switchViewerClean(!activePhotoMeta?.clean));
photoSd?.addEventListener('click', () => void showViewerSdMode());
photoHd?.addEventListener('click', () => void loadOriginalViewerPhoto());
photoDepth?.addEventListener('click', () => void toggleViewerDepthView());
photoPrev?.addEventListener('click', (event) => {
  event.stopPropagation();
  stepPhotoDialog(-1);
});
photoNext?.addEventListener('click', (event) => {
  event.stopPropagation();
  stepPhotoDialog(1);
});
window.addEventListener('keydown', (event) => {
  if (!photoDialog.open || event.altKey || event.ctrlKey || event.metaKey) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target?.tagName)) return;
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    stepPhotoDialog(-1);
  } else if (event.key === 'ArrowRight') {
    event.preventDefault();
    stepPhotoDialog(1);
  } else if (event.key === 'Home' && visiblePhotos.length > 1) {
    event.preventDefault();
    stepPhotoDialog(-activePhotoIndex);
  } else if (event.key === 'End' && visiblePhotos.length > 1) {
    event.preventDefault();
    stepPhotoDialog(visiblePhotos.length - 1 - activePhotoIndex);
  }
});

async function fetchThumbnailUrl(encoded, key) {
  const cached = thumbCache.get(key);
  if (cached) return cached;
  let pending = thumbPending.get(key);
  if (!pending) {
    const signal = thumbAbort.signal;
    pending = fetch('/thumbnail/' + encoded, { signal }).then(async (response) => {
      if (signal.aborted) return null;
      if (response.status === 401) {
        locked();
        return null;
      }
      if (!response.ok) return null;
      const blob = await response.blob();
      if (signal.aborted) return null;
      const url = URL.createObjectURL(blob);
      thumbCache.set(key, url);
      return url;
    }).catch(() => null).finally(() => {
      thumbPending.delete(key);
    });
    thumbPending.set(key, pending);
  }
  return pending;
}

function hydrateThumbnail(image) {
  if (!image || image.dataset.loaded === '1') return;
  const key = image.dataset.thumbKey;
  const encoded = image.dataset.encoded;
  if (!key || !encoded) return;
  image.dataset.loaded = '1';
  void fetchThumbnailUrl(encoded, key).then((url) => {
    if (!url || !image.isConnected) return;
    image.addEventListener('load', () => image.classList.add('loaded'), { once: true });
    image.src = url;
    if (image.complete && image.naturalWidth > 0) image.classList.add('loaded');
  });
}

function ensureThumbObserver() {
  if (thumbObserver || typeof IntersectionObserver !== 'function') return thumbObserver;
  thumbObserver = new IntersectionObserver((items) => {
    for (const item of items) {
      if (!item.isIntersecting) continue;
      thumbObserver?.unobserve(item.target);
      hydrateThumbnail(item.target);
    }
  }, { root: photos, rootMargin: '0px 320px' });
  return thumbObserver;
}

function renderPhotos({ resetScroll = false } = {}) {
  const from = photosFrom?.value || '';
  const through = photosThrough?.value || '';
  const sort = photosSort?.value || 'new';
  const hasFixed = allPhotos.some((entry) => entry.scheduled === 'fixed' || entry.scheduled === 'scheduled');
  const fixedButton = photosKinds?.querySelector('button[data-kind="fixed"]');
  if (fixedButton) {
    fixedButton.hidden = !hasFixed;
    if (!hasFixed && activePhotoKind === 'fixed') {
      activePhotoKind = 'all';
      for (const item of photosKinds.querySelectorAll('button')) {
        item.setAttribute('aria-pressed', String(item.dataset.kind === 'all'));
      }
    }
  }
  const filtered = filterAndSortPhotos(allPhotos, { kind: activePhotoKind, from, through, sort });
  visiblePhotos = filtered;
  if (photoDialog.open) updatePhotoDialogNav();
  const isFiltered = activePhotoKind !== 'all' || Boolean(from || through) || sort !== 'new';
  if (photosToolbar) photosToolbar.hidden = allPhotos.length === 0;
  if (photosReset) photosReset.hidden = !isFiltered;

  const liveKeys = new Set(allPhotos.map(({ name, saved, bytes }) => `${name}:${saved ?? ''}:${bytes ?? ''}`));
  for (const [key, url] of thumbCache.entries()) {
    if (!liveKeys.has(key)) {
      URL.revokeObjectURL(url);
      thumbCache.delete(key);
    }
  }

  const prevScroll = resetScroll ? 0 : photos.scrollLeft;
  if (resetScroll) photoDock.reset();
  thumbObserver?.disconnect();
  thumbObserver = undefined;
  const observer = ensureThumbObserver();
  const imagesToLoad = [];
  const rows = filtered.map(({ name, bytes, saved, scheduled, hasClean }) => {
    const row = document.createElement('li');
    const link = document.createElement('button');
    const encoded = encodeURIComponent(name);
    const thumbKey = `${name}:${saved ?? ''}:${bytes ?? ''}`;
    link.type = 'button';
    link.onclick = () => openPhoto(name, encoded, bytes, saved, { hasClean: Boolean(hasClean) });
    link.className = 'photo-link';
    link.title = name;
    const thumb = document.createElement('span');
    thumb.className = 'photo-thumbnail';
    const image = document.createElement('img');
    image.alt = '';
    image.decoding = 'async';
    image.dataset.thumbKey = thumbKey;
    image.dataset.encoded = encoded;
    image.addEventListener('error', () => image.remove(), { once: true });
    thumb.append(image);
    const caption = document.createElement('span');
    caption.className = 'photo-caption';
    caption.textContent = Number.isFinite(saved) && saved > 0
      ? photoStamp.format(new Date(saved * 1000))
      : name;
    link.append(thumb, caption);
    const size = document.createElement('span');
    size.textContent = fileSize(bytes);
    const actions = document.createElement('div');
    actions.className = 'photo-actions';
    if (scheduled) {
      const badge = document.createElement('span');
      badge.className = 'capture-ribbon';
      badge.dataset.kind = scheduled;
      if (scheduled === 'sun' && Number.isFinite(saved) && saved > 0) {
        const sunInfo = describeSunCapture(new Date(saved * 1000));
        badge.style.setProperty('--sun-pos', `${sunInfo.posPercent.toFixed(1)}%`);
        badge.style.setProperty('--sun-bg', sunInfo.bg);
        badge.style.setProperty('--sun-glow', sunInfo.glow);
        badge.title = `Sun angle capture at ${sunInfo.clock} · ${sunInfo.phase}`;
        const orb = document.createElement('span');
        orb.className = 'sun-orb';
        orb.setAttribute('aria-hidden', 'true');
        badge.append(orb, 'Sun angle');
        link.title = `Open photo (${sunInfo.phase} · ${sunInfo.clock})`;
      } else {
        badge.textContent = {sunrise:'Sunrise', sunset:'Sunset', sun:'Sun angle', fixed:'Fixed time'}[scheduled] || 'Scheduled';
        link.title = `Open ${name} in photo viewer (${badge.textContent})`;
      }
      thumb.append(badge);
    } else {
      link.title = `Open ${name} in photo viewer`;
    }
    actions.append(size);
    row.append(link, actions);
    imagesToLoad.push([image, thumbKey]);
    return row;
  });
  photos.replaceChildren(...rows);
  for (const [image, thumbKey] of imagesToLoad) {
    if (thumbCache.has(thumbKey) || !observer) {
      hydrateThumbnail(image);
    } else {
      observer.observe(image);
    }
  }
  if (photosCount) {
    if (!allPhotos.length) {
      photosCount.textContent = '';
    } else if (filtered.length !== allPhotos.length) {
      photosCount.textContent = `${filtered.length} of ${allPhotos.length} photos`;
    } else {
      photosCount.textContent = `${allPhotos.length} ${allPhotos.length === 1 ? 'photo' : 'photos'}`;
    }
  }
  if (!rows.length) {
    const empty = document.createElement('li');
    empty.className = 'gallery-empty';
    empty.textContent = allPhotos.length ? 'No photos match these filters.' : 'No photos yet.';
    photos.append(empty);
  }
  photos.scrollLeft = Math.min(prevScroll, Math.max(0, photos.scrollWidth - photos.clientWidth));
  requestAnimationFrame(updateCarouselNav);
}

function showFrame(blob) {
  if (imageUrl) URL.revokeObjectURL(imageUrl);
  imageUrl = URL.createObjectURL(blob);
  preview.src = imageUrl;
  preview.hidden = false;
  previewStatus.hidden = true;
}

async function* streamFrames(body) {
  const reader = body.getReader();
  let unread = new Uint8Array();
  const decoder = new TextDecoder();
  async function fill() {
    while (unread.length === 0) {
      const part = await reader.read();
      if (part.done) throw new Error('Preview stream ended');
      unread = part.value;
    }
  }
  try {
    for (;;) {
      const header = [];
      let delimiter = 0;
      while (delimiter !== 0x0d0a0d0a && header.length < 128) {
        await fill();
        const byte = unread[0];
        unread = unread.subarray(1);
        header.push(byte);
        delimiter = (delimiter << 8) | byte;
      }
      const text = decoder.decode(Uint8Array.from(header));
      const match = /^--sony-preview\r\nContent-Type: image\/jpeg\r\nContent-Length: (\d+)\r\n\r\n$/.exec(text);
      const size = Number(match?.[1]);
      if (!Number.isInteger(size) || size < 4 || size > 2 * 1024 * 1024)
        throw new Error('Invalid preview frame');
      const bytes = new Uint8Array(size + 2);
      for (let offset = 0; offset < bytes.length;) {
        await fill();
        const count = Math.min(bytes.length - offset, unread.length);
        bytes.set(unread.subarray(0, count), offset);
        unread = unread.subarray(count);
        offset += count;
      }
      if (bytes[size] !== 13 || bytes[size + 1] !== 10) throw new Error('Invalid preview delimiter');
      yield new Blob([bytes.subarray(0, size)], { type: 'image/jpeg' });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function refreshPreview() {
  stopPreview();
  const current = previewGeneration;
  if (document.hidden || camera.hidden || photoDialog.open) return;
  if (manualSleep || sleeping) {
    clearFrame();
    previewStatus.textContent = manualSleep ? 'Preview asleep. Select Resume preview to start streaming.' :
      'Sleep mode. Move the pointer, tap, or press a key to wake the preview.';
    previewStatus.hidden = false;
    return;
  }
  try {
    streamRequest = new AbortController();
    const response = await fetch('/stream', { signal: streamRequest.signal });
    if (current !== previewGeneration) return;
    if (response.status === 401 || response.status === 403) return locked();
    if (!response.ok || !response.body) throw new Error();
    for await (const frame of streamFrames(response.body)) {
      if (current !== previewGeneration) return;
      showFrame(frame);
    }
  } catch {
    if (current === previewGeneration) {
      previewStatus.textContent = preview.hidden ? 'Preview unavailable. Reconnecting…' : 'Showing the last frame.';
      previewStatus.hidden = false;
    }
  } finally {
    if (current === previewGeneration) timer = setTimeout(refreshPreview, 2500);
  }
}

function scheduleIdle() {
  const remaining = idleSeconds * 1000 - (performance.now() - lastActivity);
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (document.hidden || camera.hidden) return;
    if (performance.now() - lastActivity < idleSeconds * 1000) {
      scheduleIdle();
      return;
    }
    sleeping = true;
    void refreshPreview();
  }, Math.max(0, remaining));
}

function noteActivity() {
  if (manualSleep || document.hidden || camera.hidden) return;
  lastActivity = performance.now();
  if (idleTimer === undefined) scheduleIdle();
  if (!sleeping) return;
  sleeping = false;
  previewStatus.textContent = 'Connecting to the camera…';
  void refreshPreview();
}

function synchronizePreviewVisibility() {
  stopIdleTimer();
  if (!document.hidden && !camera.hidden) {
    sleeping = false;
    noteActivity();
  }
  void refreshPreview();
}

async function refreshPhotos() {
  const current = ++galleryRequest;
  const response = await fetch('/photos');
  if (current !== galleryRequest) return;
  if (response.status === 401) return locked();
  if (!response.ok) throw new Error();
  const entries = await response.json();
  const snapshot = JSON.stringify(entries);
  if (current === galleryRequest && snapshot !== gallerySnapshot) {
    gallerySnapshot = snapshot;
    allPhotos = entries;
    renderPhotos();
  }
}

async function loadPhotos() {
  status.textContent = '';
  try {
    await refreshPhotos();
  } catch {
    status.textContent = 'Photos are temporarily unavailable. Reconnecting…';
  }
}

unlock.addEventListener('submit', async (event) => {
  event.preventDefault();
  const password = byId('password');
  passwordSubmit.disabled = passkeyButton.disabled = true;
  try {
    await post('/access/login', { password: password.value });
    unlock.reset();
    if (canUsePasskeys) {
      unlock.hidden = true;
      passkeyOffer.hidden = false;
      status.textContent = '';
      byId('save-passkey').focus();
    } else await enter();
  } catch (error) {
    status.textContent = error.status === 401 ? 'Check your camera password.' :
      error.status === 429 ? 'Too many attempts. Try again later.' : 'Could not open the viewer.';
  } finally {
    passwordSubmit.disabled = passkeyButton.disabled = false;
  }
});

passkeyButton.addEventListener('click', async () => {
  passwordSubmit.disabled = passkeyButton.disabled = true;
  status.textContent = '';
  try {
    const { passkeys } = await import('/passkey-client.js');
    await passkeys.authenticatePasskey();
    unlock.reset();
    await enter();
  } catch {
    status.textContent = 'Could not sign in with a passkey. Try again or use your password.';
  } finally {
    passwordSubmit.disabled = passkeyButton.disabled = false;
  }
});

async function finishPasskeyOffer(save) {
  const saveButton = byId('save-passkey');
  const skipButton = byId('skip-passkey');
  saveButton.disabled = skipButton.disabled = true;
  status.textContent = '';
  try {
    if (save) {
      const { passkeys } = await import('/passkey-client.js');
      await passkeys.registerPasskey('Live Camera');
    }
    await enter();
  } catch (error) {
    if (!save) status.textContent = 'Could not open the viewer. Try again.';
    else if (error.message === 'cancelled')
      status.textContent = 'Passkey setup did not finish. Choose this device in the browser prompt and confirm with Touch ID or your device PIN.';
    else if (error.status === 401 || error.status === 403)
      status.textContent = 'The camera rejected passkey setup. Reload the page and sign in again to retry.';
    else status.textContent = 'Could not save the passkey. Try again or continue without one.';
  } finally {
    saveButton.disabled = skipButton.disabled = false;
  }
}

byId('save-passkey').addEventListener('click', () => void finishPasskeyOffer(true));
byId('skip-passkey').addEventListener('click', () => void finishPasskeyOffer(false));

invite.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = invite.querySelector('button');
  button.disabled = true;
  try {
    await post('/access/redeem-invitation', { code: inviteCode });
    inviteCode = null;
    await enter();
  } catch (error) {
    status.textContent = error.status === 401 ? 'This invitation has expired or already been used.' :
      'Could not accept the invitation. Try again.';
  } finally {
    button.disabled = false;
  }
});

lock.addEventListener('click', async () => {
  try {
    await post('/access/logout');
    status.textContent = '';
    locked();
  } catch {
    status.textContent = 'Could not sign out. Try again.';
  }
});
document.addEventListener('visibilitychange', synchronizePreviewVisibility);
previewSleep.addEventListener('click', () => {
  setManualSleep(!manualSleep);
  if (!manualSleep) previewStatus.textContent = 'Connecting to the camera…';
  synchronizePreviewVisibility();
});
window.addEventListener('pagehide', () => {
  stopIdleTimer();
  stopPreview();
  timelapse.pause();
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) synchronizePreviewVisibility();
});
for (const event of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'change']) {
  document.addEventListener(event, noteActivity, { passive: true });
}
function syncGallery() {
  if (!document.hidden && !camera.hidden) {
    void loadPhotos();
    void timelapse.refresh();
  }
}
document.addEventListener('visibilitychange', syncGallery);
setInterval(syncGallery, 15000);

async function enter() {
  const response = await fetch('/session');
  if (!response.ok) return locked();
  const session = await response.json();
  const { role } = session;
  passkeyOffer.hidden = true;
  idleSeconds = session.idleSeconds ?? 15;
  if (role === 'admin') {
    location.replace('/controls');
    return;
  }
  camera.hidden = false;
  lock.hidden = lanPage;
  unlock.hidden = invite.hidden = true;
  const current = generation;
  await loadPhotos();
  if (current === generation) {
    void timelapse.refresh();
    synchronizePreviewVisibility();
  }
}
void enter().catch(() => {
  locked();
  status.textContent = 'The camera viewer is temporarily unavailable.';
});
