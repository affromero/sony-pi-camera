import { mountLottieLoop, mountLottiePulse, mountLottieToggle } from './lottie-controls.js';

const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const frameStamp = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
});
const SPEED_FPS_OPTIONS = ['0.5', '1', '3', '5', '10'];
const DEFAULT_FPS = '3';
const FLOW_RATE_OPTIONS = ['0.5', '1', '1.5', '2'];
const DEFAULT_FLOW_RATE = '1';

function formatBytes(bytes) {
  if (!bytes) return '';
  return bytes < 1_000_000
    ? `${Math.ceil(bytes / 1000)} KB`
    : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'className') node.className = value;
    else if (key === 'textContent') node.textContent = value;
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

export function mountTimelapse(section, { onUnauthorized } = {}) {
  section.classList.add('timelapse');
  section.setAttribute('aria-labelledby', 'timelapse-heading');

  const headingTitle = el('h2', { id: 'timelapse-heading', textContent: 'Daily timelapse' });
  const meta = el('p', { className: 'timelapse-meta' });
  const tabs = el('div', { className: 'timelapse-tabs', role: 'group', 'aria-label': 'Timelapse stream' });
  const rawModeButton = el('button', {
    type: 'button',
    className: 'timelapse-mode-btn',
    'data-mode': 'raw',
    'aria-pressed': 'true',
    textContent: 'Raw',
    title: 'Original full-resolution stills played frame by frame',
  });
  const flowModeButton = el('button', {
    type: 'button',
    className: 'timelapse-mode-btn',
    'data-mode': 'flow',
    'aria-pressed': 'false',
    textContent: 'Flow',
    title: 'Smooth video-diffusion transitions between consecutive photos',
  });
  const modeLottieEl = el('button', {
    type: 'button',
    className: 'timelapse-lottie-switch',
    'aria-label': 'Toggle between Raw and Flow playback mode',
    title: 'Toggle between Raw stills and Flow transitions',
  });
  const modeSwitch = el('div', {
    className: 'timelapse-mode timelapse-segmented',
    role: 'group',
    'aria-label': 'Timelapse playback mode',
    'data-selected': '0',
  }, rawModeButton, modeLottieEl, flowModeButton);
  modeSwitch.hidden = true;
  const trafficOnButton = el('button', {
    type: 'button',
    className: 'timelapse-traffic-btn',
    'data-traffic': 'on',
    'aria-pressed': 'true',
    textContent: 'Traffic',
    title: 'Original scene with vehicles',
  });
  const trafficOffButton = el('button', {
    type: 'button',
    className: 'timelapse-traffic-btn',
    'data-traffic': 'off',
    'aria-pressed': 'false',
    textContent: 'No traffic',
    title: 'Remove cars and trucks with SAM 3.1 clean plates',
  });
  const trafficLottieEl = el('button', {
    type: 'button',
    className: 'timelapse-lottie-switch',
    'aria-label': 'Toggle vehicle removal',
    title: 'Toggle between Traffic and No traffic',
  });
  const trafficSwitch = el('div', {
    className: 'timelapse-traffic timelapse-segmented',
    role: 'group',
    'aria-label': 'Timelapse vehicle filter',
    'data-selected': '0',
  }, trafficOnButton, trafficLottieEl, trafficOffButton);
  trafficSwitch.hidden = true;
  const switchers = el('div', { className: 'timelapse-switchers' }, tabs, modeSwitch, trafficSwitch);
  const header = el('div', { className: 'timelapse-heading' },
    el('div', { className: 'timelapse-title' }, headingTitle, meta),
    switchers);

  const video = el('video', { playsinline: '', muted: '', preload: 'auto', loop: '' });
  video.muted = true;
  const loadingSpinner = el('span', { className: 'timelapse-spinner', 'aria-hidden': 'true' });
  const loadingText = el('span', { className: 'timelapse-loading-text' });
  const loadingOverlay = el('div', {
    className: 'timelapse-loading',
    role: 'status',
    'aria-live': 'polite',
  }, loadingSpinner, loadingText);
  loadingOverlay.hidden = true;
  const stage = el('div', { className: 'timelapse-stage' }, video, loadingOverlay);

  const range = el('input', {
    className: 'timelapse-range',
    type: 'range',
    min: '0',
    max: '0',
    step: '1',
    value: '0',
    'aria-label': 'Timelapse timeline',
    title: 'Drag to scrub through timelapse frames',
  });
  const counter = el('span', { className: 'timelapse-counter' });
  const scrubber = el('div', { className: 'timelapse-scrubber' }, range, counter);

  const playIcon = el('span', { className: 'timelapse-btn-icon timelapse-play-icon', 'aria-hidden': 'true' });
  const playLabel = el('span', { className: 'timelapse-play-label', textContent: 'Play' });
  const playButton = el('button', {
    type: 'button',
    className: 'timelapse-play',
    title: 'Play or pause the timelapse',
  }, playIcon, playLabel);
  const prevButton = el('button', {
    type: 'button',
    textContent: 'Prev',
    title: 'Step to the previous frame',
    'aria-label': 'Previous frame',
  });
  const nextButton = el('button', {
    type: 'button',
    textContent: 'Next',
    title: 'Step to the next frame',
    'aria-label': 'Next frame',
  });
  const speedSelect = el('select', { 'aria-label': 'Playback speed', title: 'Playback speed (frames per second)' },
    ...SPEED_FPS_OPTIONS.map((fps) => el('option', { value: fps, textContent: `${fps} fps` })));
  speedSelect.value = DEFAULT_FPS;

  const loopIcon = el('span', { className: 'timelapse-btn-icon timelapse-loop-icon', 'aria-hidden': 'true' });
  const loopLabel = el('span', { className: 'timelapse-loop-label', textContent: 'Loop' });
  const loopButton = el('button', {
    type: 'button',
    className: 'timelapse-loop',
    'aria-pressed': 'true',
    title: 'Repeat the timelapse automatically',
  }, loopIcon, loopLabel);
  const fullscreenButton = el('button', {
    type: 'button',
    textContent: 'Fullscreen',
    title: 'Open timelapse fullscreen',
  });
  if (!video.requestFullscreen && typeof video.webkitEnterFullscreen !== 'function') {
    fullscreenButton.hidden = true;
  }
  const downloadLink = el('a', {
    className: 'timelapse-download',
    textContent: 'Download MP4',
    title: 'Download this timelapse video',
    download: '',
  });
  const status = el('p', { className: 'timelapse-status', role: 'status' });

  const bar = el('div', { className: 'timelapse-bar' },
    el('div', { className: 'timelapse-group' }, playButton, prevButton, nextButton),
    el('div', { className: 'timelapse-group' }, speedSelect, loopButton, fullscreenButton, downloadLink));

  const controls = el('div', { className: 'timelapse-controls' }, scrubber, bar);
  section.replaceChildren(header, stage, controls, status);

  let streams = [];
  let activeId = null;
  let activeMode = 'raw';
  let noTraffic = false;
  let rawFps = DEFAULT_FPS;
  let flowRate = DEFAULT_FLOW_RATE;
  let speedOptionsMode = 'raw';
  let loadedVersion = '';
  let scrubbing = false;
  let pendingSeekFrame = null;
  let seekingFrame = null;
  let queuedSeekFrame = null;
  let requestSeq = 0;
  let blobAbort = null;
  let pendingPreload = null;
  const blobCache = new Map();
  const MAX_BLOB_BYTES = 128_000_000;

  const modeLottie = mountLottieToggle(modeLottieEl, { src: '/lottie/toggle-switch-indigo.json', initialOn: false });
  const trafficLottie = mountLottieToggle(trafficLottieEl, { src: '/lottie/toggle-switch-emerald.json', initialOn: false });
  const playLottie = mountLottieToggle(playIcon, { src: '/lottie/play-pause.json', initialOn: false });
  const loopLottie = mountLottiePulse(loopIcon, { src: '/lottie/loop-icon.json' });
  const spinnerLottie = mountLottieLoop(loadingSpinner, { src: '/lottie/loading-spinner.json' });
  let hasRenderedSwitches = false;

  function setLoading(message = '') {
    loadingText.textContent = message;
    loadingOverlay.hidden = !message;
    spinnerLottie.setPlaying(Boolean(message));
  }

  function loadingLabel(stream) {
    const media = resolveMedia(stream);
    if (!stream || !media) return 'Loading timelapse…';
    const labelMap = {
      'flow-clean': 'Flow (No traffic)',
      flow: 'Flow',
      clean: 'No traffic',
      raw: stream.label || 'timelapse',
    };
    const name = labelMap[media.variant] ?? 'timelapse';
    const sizeText = formatBytes(media.bytes);
    return sizeText ? `Loading ${name} (${sizeText})…` : `Loading ${name}…`;
  }

  function abortPreload() {
    blobAbort?.abort();
    blobAbort = null;
  }

  function clearBlobCache() {
    abortPreload();
    pendingPreload = null;
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const url of blobCache.values()) URL.revokeObjectURL(url);
    }
    blobCache.clear();
  }

  function resolveMedia(stream) {
    if (!stream) return null;
    let variant = 'raw';
    if (activeMode === 'flow') {
      if (noTraffic && stream.flowClean) variant = 'flow-clean';
      else if (stream.flow) variant = 'flow';
      else if (noTraffic && stream.clean) variant = 'clean';
      else if (stream.flowClean) variant = 'flow-clean';
    } else if (noTraffic && stream.clean) {
      variant = 'clean';
    }

    if (variant === 'flow' || variant === 'flow-clean') {
      const src = variant === 'flow-clean' ? stream.flowClean : stream.flow;
      const transitionFrames = src.transitionFrames > 0 ? src.transitionFrames : 16;
      const photos = src.photos > 0
        ? src.photos
        : (src.timestamps?.length || stream.timestamps?.length || stream.frames || 0);
      return {
        variant,
        isFlow: true,
        isClean: variant === 'flow-clean',
        frames: src.frames > 0 ? src.frames : 0,
        fps: src.fps > 0 ? src.fps : 24,
        width: src.width || 0,
        height: src.height || 0,
        duration: Number.isFinite(src.duration) ? src.duration : 0,
        bytes: src.bytes || 0,
        from: src.from ?? stream.from,
        to: src.to ?? stream.to,
        timestamps: src.timestamps?.length ? src.timestamps : (stream.timestamps ?? []),
        fingerprint: src.fingerprint || '',
        photos,
        transitionFrames,
      };
    }

    const src = variant === 'clean' ? stream.clean : stream;
    return {
      variant,
      isFlow: false,
      isClean: variant === 'clean',
      frames: src.frames > 0 ? src.frames : 0,
      fps: src.fps > 0 ? src.fps : 4,
      width: src.width || stream.width || 0,
      height: src.height || stream.height || 0,
      duration: Number.isFinite(src.duration) ? src.duration : 0,
      bytes: src.bytes || 0,
      from: src.from ?? stream.from,
      to: src.to ?? stream.to,
      timestamps: src.timestamps?.length ? src.timestamps : (stream.timestamps ?? []),
      fingerprint: src.fingerprint || '',
      photos: src.frames > 0 ? src.frames : 0,
      transitionFrames: 1,
    };
  }

  function renderMeta(stream) {
    const media = resolveMedia(stream);
    if (!stream || !media) {
      meta.textContent = '';
      return;
    }
    const sizeText = formatBytes(media.bytes);
    const span = media.from && media.to
      ? `${shortDate.format(media.from * 1000)} to ${shortDate.format(media.to * 1000)}`
      : '';
    const useVideoDims = video.readyState >= 1 && video.videoWidth > 0 && video.videoHeight > 0;
    const w = (useVideoDims ? video.videoWidth : 0) || media.width || 0;
    const h = (useVideoDims ? video.videoHeight : 0) || media.height || 0;
    const resText = w > 0 && h > 0 ? `${w} × ${h}` : '';
    const countText = media.isFlow
      ? `${media.photos} ${media.photos === 1 ? 'photo' : 'photos'}`
      : `${media.frames} ${media.frames === 1 ? 'frame' : 'frames'}`;
    const flowDurText = media.isFlow && media.duration > 0
      ? `${media.duration.toFixed(1)}s flow`
      : '';
    const cleanText = media.isClean ? 'No traffic' : '';
    const pieces = [
      span,
      countText,
      flowDurText,
      cleanText,
      sizeText,
      resText,
    ].filter(Boolean);
    meta.textContent = pieces.join(' · ');
  }

  function activeStream() {
    return streams.find((item) => item.id === activeId) ?? streams[0] ?? null;
  }

  function selectedFpsValue() {
    if (speedOptionsMode === 'raw' && SPEED_FPS_OPTIONS.includes(speedSelect.value)) {
      rawFps = speedSelect.value;
    }
    return SPEED_FPS_OPTIONS.includes(rawFps) ? rawFps : DEFAULT_FPS;
  }

  function selectedFlowRateValue() {
    if (speedOptionsMode === 'flow' && FLOW_RATE_OPTIONS.includes(speedSelect.value)) {
      flowRate = speedSelect.value;
    }
    return FLOW_RATE_OPTIONS.includes(flowRate) ? flowRate : DEFAULT_FLOW_RATE;
  }

  function syncSpeedOptions(isFlow) {
    const targetMode = isFlow ? 'flow' : 'raw';
    if (speedOptionsMode === targetMode) return;
    speedOptionsMode = targetMode;
    if (isFlow) {
      speedSelect.replaceChildren(
        ...FLOW_RATE_OPTIONS.map((rate) => el('option', { value: rate, textContent: `${rate}×` })),
      );
      speedSelect.value = FLOW_RATE_OPTIONS.includes(flowRate) ? flowRate : DEFAULT_FLOW_RATE;
      speedSelect.title = 'Flow playback speed';
    } else {
      speedSelect.replaceChildren(
        ...SPEED_FPS_OPTIONS.map((fps) => el('option', { value: fps, textContent: `${fps} fps` })),
      );
      speedSelect.value = SPEED_FPS_OPTIONS.includes(rawFps) ? rawFps : DEFAULT_FPS;
      speedSelect.title = 'Playback speed (frames per second)';
    }
  }

  function renderModeSwitch() {
    const anyFlow = streams.some((item) => Boolean(item.flow || item.flowClean));
    const anyClean = streams.some((item) => Boolean(item.clean || item.flowClean));
    modeSwitch.hidden = !anyFlow;
    trafficSwitch.hidden = !anyClean;
    const current = activeStream();
    const media = resolveMedia(current);
    const isFlow = Boolean(media?.isFlow);
    const isClean = Boolean(media?.isClean);
    const canFlow = Boolean(current?.flow || current?.flowClean);
    const canClean = isFlow ? Boolean(current?.flowClean) : Boolean(current?.clean);

    modeSwitch.setAttribute('data-selected', isFlow ? '1' : '0');
    rawModeButton.setAttribute('aria-pressed', String(!isFlow));
    flowModeButton.setAttribute('aria-pressed', String(isFlow));
    flowModeButton.disabled = !canFlow;
    modeLottieEl.disabled = !canFlow && !isFlow;
    flowModeButton.title = canFlow
      ? 'Smooth video-diffusion transitions between consecutive photos'
      : 'Flow video is still building for this stream';
    modeLottie.setOn(isFlow, hasRenderedSwitches);

    trafficSwitch.setAttribute('data-selected', isClean ? '1' : '0');
    trafficOnButton.setAttribute('aria-pressed', String(!isClean));
    trafficOffButton.setAttribute('aria-pressed', String(isClean));
    trafficOffButton.disabled = !canClean && !isClean;
    trafficLottieEl.disabled = !canClean && !isClean;
    trafficOffButton.title = canClean || isClean
      ? 'Remove cars and trucks with SAM 3.1 clean plates'
      : (isFlow
        ? 'No-traffic Flow video is still building for this stream'
        : 'No-traffic video is still building for this stream');
    trafficLottie.setOn(isClean, hasRenderedSwitches);
    hasRenderedSwitches = true;
  }

  function clampFrame(stream, index) {
    const media = resolveMedia(stream);
    if (!media || media.frames <= 0) return 0;
    const numeric = Number.isFinite(index) ? Math.round(index) : 0;
    return Math.min(media.frames - 1, Math.max(0, numeric));
  }

  function frameTime(stream, index) {
    const media = resolveMedia(stream);
    if (!media || media.frames <= 0) return 0;
    const clamped = clampFrame(stream, index);
    const fps = media.fps > 0 ? media.fps : 4;
    const duration = Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : media.duration;
    const maxTime = duration > 0 ? Math.max(0, duration - 0.01) : 0;
    return Math.min(maxTime, (clamped + 0.05) / fps);
  }

  function currentFrameIndex(stream) {
    const media = resolveMedia(stream);
    if (!media || media.frames <= 0) return 0;
    const fps = media.fps > 0 ? media.fps : 4;
    const raw = Math.floor((video.currentTime || 0) * fps + 1e-4);
    return Math.min(media.frames - 1, Math.max(0, raw));
  }

  function renderCounter(stream, index) {
    const media = resolveMedia(stream);
    if (!media) return;
    if (media.isFlow) {
      const stride = media.transitionFrames;
      const photos = Math.max(1, media.photos);
      const photoIdx = Math.min(photos - 1, Math.floor(index / stride));
      const rem = index - photoIdx * stride;
      const ts = media.timestamps?.[photoIdx];
      const stampText = ts ? frameStamp.format(ts * 1000) : '';
      const countText = rem > 0 && photoIdx + 1 < photos
        ? `Photo ${photoIdx + 1} → ${photoIdx + 2} / ${photos}`
        : `Photo ${photoIdx + 1} / ${photos}`;
      counter.textContent = stampText ? `${stampText} · ${countText}` : countText;
      return;
    }
    const ts = media.timestamps?.[index];
    const stampText = ts ? frameStamp.format(ts * 1000) : '';
    const countText = `${index + 1} / ${media.frames}`;
    counter.textContent = stampText ? `${stampText} · ${countText}` : countText;
  }

  function updateReadout(forcedIndex = null) {
    const stream = activeStream();
    const media = resolveMedia(stream);
    if (!stream || !media) return;
    range.max = String(Math.max(0, media.frames - 1));
    let index;
    if (forcedIndex !== null) {
      index = clampFrame(stream, forcedIndex);
      range.value = String(index);
    } else if (scrubbing) {
      index = clampFrame(stream, Number(range.value));
    } else if (pendingSeekFrame !== null) {
      index = clampFrame(stream, pendingSeekFrame);
      range.value = String(index);
    } else if (seekingFrame !== null && video.seeking) {
      index = clampFrame(stream, seekingFrame);
      range.value = String(index);
    } else {
      index = currentFrameIndex(stream);
      range.value = String(index);
    }
    renderCounter(stream, index);
  }

  function updatePlayButton() {
    const playing = !video.paused;
    playLabel.textContent = playing ? 'Pause' : 'Play';
    playButton.title = playing ? 'Pause the timelapse video' : 'Play the timelapse video';
    playLottie.setOn(playing, true);
  }

  function updateDownloadLink(stream) {
    const media = resolveMedia(stream);
    if (!stream || !media) return;
    const useVideoDims = video.readyState >= 1 && video.videoWidth > 0 && video.videoHeight > 0;
    const w = (useVideoDims ? video.videoWidth : 0) || media.width || 0;
    const h = (useVideoDims ? video.videoHeight : 0) || media.height || 0;
    const resText = w > 0 && h > 0 ? ` (${w} × ${h})` : '';
    if (media.isFlow) {
      const pathPart = media.isClean ? 'flow-clean' : 'flow';
      const labelPart = media.isClean ? 'no-traffic flow' : 'flow';
      downloadLink.href = `/timelapse/${stream.id}/${pathPart}/download`;
      downloadLink.download = `timelapse-${stream.id}-${pathPart}.mp4`;
      downloadLink.title = `Download the ${stream.label} ${labelPart} timelapse MP4${resText}`;
      return;
    }
    const fpsText = selectedFpsValue();
    if (media.isClean) {
      downloadLink.href = `/timelapse/${stream.id}/clean/download?fps=${encodeURIComponent(fpsText)}`;
      downloadLink.download = `timelapse-${stream.id}-clean-${fpsText}fps.mp4`;
      downloadLink.title = `Download the ${stream.label} no-traffic timelapse MP4 at ${fpsText} fps${resText}`;
      return;
    }
    downloadLink.href = `/timelapse/${stream.id}/download?fps=${encodeURIComponent(fpsText)}`;
    downloadLink.download = `timelapse-${stream.id}-${fpsText}fps.mp4`;
    downloadLink.title = `Download the currently selected ${stream.label} timelapse MP4 at ${fpsText} fps${resText}`;
  }

  function applySpeed() {
    const stream = activeStream();
    const media = resolveMedia(stream);
    const isFlow = Boolean(media?.isFlow);
    syncSpeedOptions(isFlow);
    const rate = isFlow
      ? Number(selectedFlowRateValue())
      : Number(selectedFpsValue()) / (media?.fps > 0 ? media.fps : 4);
    if (Number.isFinite(rate) && rate > 0) {
      video.defaultPlaybackRate = rate;
      video.playbackRate = rate;
    }
    updateDownloadLink(stream);
  }

  function clearPoster() {
    if (video.hasAttribute('poster')) video.removeAttribute('poster');
  }

  function seekToFrame(index) {
    const stream = activeStream();
    const media = resolveMedia(stream);
    if (!stream || !media || media.frames <= 0) return;
    const target = clampFrame(stream, index);
    clearPoster();
    if (video.readyState >= 1) {
      pendingSeekFrame = null;
      if (video.seeking) {
        queuedSeekFrame = target;
      } else {
        queuedSeekFrame = null;
        seekingFrame = target;
        video.currentTime = frameTime(stream, target);
      }
    } else {
      pendingSeekFrame = target;
      seekingFrame = target;
      queuedSeekFrame = null;
    }
    updateReadout(target);
  }

  async function preloadStreamBlob(mediaBytes, version, mediaUrl) {
    if (
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function' ||
      typeof AbortController === 'undefined' ||
      blobCache.has(version) ||
      blobAbort !== null ||
      (mediaBytes && mediaBytes > MAX_BLOB_BYTES)
    ) {
      return;
    }
    const controller = new AbortController();
    blobAbort = controller;
    try {
      const response = await fetch(mediaUrl, { signal: controller.signal });
      if (controller.signal.aborted || !response.ok || typeof response.blob !== 'function') return;
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const blobUrl = URL.createObjectURL(blob);
      blobCache.set(version, blobUrl);
      if (blobCache.size > 8) {
        const oldestKey = blobCache.keys().next().value;
        const oldestUrl = blobCache.get(oldestKey);
        blobCache.delete(oldestKey);
        if (oldestUrl) URL.revokeObjectURL(oldestUrl);
      }
      // Keep the blob cached silently for future stream/variant switches without
      // hot-swapping video.src out from under the active player.
    } catch {
      // Keep streaming directly over HTTP range requests if background preload fails.
    } finally {
      if (blobAbort === controller) blobAbort = null;
    }
  }

  function maybePreloadIdle() {
    if (!pendingPreload || !video.paused || video.readyState < 2) return;
    if (pendingPreload.version !== loadedVersion || blobCache.has(loadedVersion)) return;
    const { bytes, version, mediaUrl } = pendingPreload;
    void preloadStreamBlob(bytes, version, mediaUrl);
  }

  function loadStream(stream, { force = false, preservePlayback = false, initialFrame = 0 } = {}) {
    const media = resolveMedia(stream);
    if (!stream || !media) return;
    const version = `${stream.id}:${media.variant}:${media.fingerprint}:${media.bytes}`;
    renderModeSwitch();
    renderMeta(stream);
    applySpeed();
    status.textContent = '';

    for (const button of tabs.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.stream === stream.id));
    }

    if (!force && version === loadedVersion) {
      updateReadout();
      return;
    }
    const shouldResume = preservePlayback && !video.paused && !video.ended;
    const targetInitial = clampFrame(stream, initialFrame);
    loadedVersion = version;
    scrubbing = false;
    pendingSeekFrame = targetInitial > 0 ? targetInitial : null;
    seekingFrame = targetInitial > 0 ? targetInitial : null;
    queuedSeekFrame = null;
    abortPreload();
    const cacheBust = media.fingerprint ? `?v=${encodeURIComponent(media.fingerprint.slice(0, 12))}` : '';
    const variantPath = media.variant === 'raw' ? '' : `/${media.variant}`;
    const mediaUrl = `/timelapse/${stream.id}${variantPath}${cacheBust}`;
    const cachedBlobUrl = blobCache.get(version);
    pendingPreload = cachedBlobUrl ? null : { stream, bytes: media.bytes, version, mediaUrl };
    video.pause();
    if (!media.isClean && stream.poster && targetInitial === 0) {
      const posterBust = stream.fingerprint ? `?v=${encodeURIComponent(stream.fingerprint.slice(0, 12))}` : '';
      video.poster = `/timelapse/${stream.id}/poster${posterBust}`;
    } else {
      clearPoster();
    }
    setLoading(cachedBlobUrl ? '' : loadingLabel(stream));
    video.src = cachedBlobUrl || mediaUrl;
    video.load();
    renderMeta(stream);
    applySpeed();
    updatePlayButton();
    updateReadout(targetInitial);
    if (shouldResume) {
      void video.play().catch(() => {});
    }
  }

  function switchVariant(updateState) {
    const stream = activeStream();
    if (!stream) return;
    const prevMedia = resolveMedia(stream);
    if (!prevMedia) return;
    const base = queuedSeekFrame !== null
      ? queuedSeekFrame
      : pendingSeekFrame !== null
        ? pendingSeekFrame
        : (seekingFrame !== null && video.seeking ? seekingFrame : currentFrameIndex(stream));
    const currentPhoto = prevMedia.isFlow
      ? Math.round(base / prevMedia.transitionFrames)
      : base;
    updateState();
    const nextMedia = resolveMedia(stream);
    if (!nextMedia || nextMedia.variant === prevMedia.variant) {
      renderModeSwitch();
      return;
    }
    const targetFrame = nextMedia.isFlow
      ? currentPhoto * nextMedia.transitionFrames
      : currentPhoto;
    loadStream(stream, { force: true, preservePlayback: true, initialFrame: targetFrame });
  }

  rawModeButton.onclick = () => switchVariant(() => { activeMode = 'raw'; });
  flowModeButton.onclick = () => {
    const stream = activeStream();
    if (!stream || (!stream.flow && !stream.flowClean)) return;
    switchVariant(() => { activeMode = 'flow'; });
  };
  modeLottieEl.onclick = () => {
    const current = resolveMedia(activeStream());
    if (current?.isFlow) rawModeButton.onclick();
    else flowModeButton.onclick();
  };
  trafficOnButton.onclick = () => switchVariant(() => { noTraffic = false; });
  trafficOffButton.onclick = () => {
    const stream = activeStream();
    const current = resolveMedia(stream);
    if (!stream || !current) return;
    if (current.isFlow ? !stream.flowClean : !stream.clean) return;
    switchVariant(() => { noTraffic = true; });
  };
  trafficLottieEl.onclick = () => {
    const current = resolveMedia(activeStream());
    if (current?.isClean) trafficOnButton.onclick();
    else trafficOffButton.onclick();
  };

  function renderTabs() {
    tabs.hidden = streams.length <= 1;
    tabs.replaceChildren(...streams.map((stream) => {
      const span = stream.from && stream.to
        ? `, ${shortDate.format(stream.from * 1000)} to ${shortDate.format(stream.to * 1000)}`
        : '';
      const button = el('button', {
        type: 'button',
        className: 'timelapse-tab',
        'data-stream': stream.id,
        'aria-pressed': String(stream.id === activeId),
        title: `View ${stream.label} timelapse (${stream.frames} ${stream.frames === 1 ? 'frame' : 'frames'}${span})`,
      },
        el('span', { className: 'timelapse-dot', 'aria-hidden': 'true' }),
        stream.label,
        el('span', { className: 'timelapse-tab-count', textContent: String(stream.frames) }));
      button.onclick = () => {
        if (activeId === stream.id) return;
        activeId = stream.id;
        loadStream(stream, { force: true, preservePlayback: true });
      };
      return button;
    }));
  }

  function stepFrame(delta) {
    const stream = activeStream();
    const media = resolveMedia(stream);
    if (!stream || !media || media.frames <= 1) return;
    video.pause();
    scrubbing = false;
    const base = queuedSeekFrame !== null
      ? queuedSeekFrame
      : pendingSeekFrame !== null
        ? pendingSeekFrame
        : (seekingFrame !== null && video.seeking ? seekingFrame : currentFrameIndex(stream));
    if (media.isFlow) {
      const stride = media.transitionFrames;
      const photoIdx = Math.floor(base / stride);
      const onKeyframe = base % stride === 0;
      const targetPhoto = delta > 0
        ? photoIdx + delta
        : photoIdx + (onKeyframe ? delta : delta + 1);
      seekToFrame(targetPhoto * stride);
    } else {
      seekToFrame(base + delta);
    }
    updatePlayButton();
  }

  function togglePlay() {
    if (!activeStream()) return;
    if (video.paused) {
      abortPreload();
      applySpeed();
      void video.play().catch(() => {
        setLoading('');
        status.textContent = 'Could not start playback. Try again.';
      });
    } else {
      video.pause();
    }
  }

  playButton.onclick = togglePlay;
  video.onclick = togglePlay;
  prevButton.onclick = () => stepFrame(-1);
  nextButton.onclick = () => stepFrame(1);
  speedSelect.onchange = applySpeed;
  loopButton.onclick = () => {
    video.loop = !video.loop;
    loopButton.setAttribute('aria-pressed', String(video.loop));
    loopLottie.trigger();
  };
  fullscreenButton.onclick = () => {
    if (video.requestFullscreen) void video.requestFullscreen().catch(() => {});
    else if (typeof video.webkitEnterFullscreen === 'function') video.webkitEnterFullscreen();
  };

  range.addEventListener('input', () => {
    scrubbing = true;
    if (!video.paused) video.pause();
    seekToFrame(Number(range.value));
  });
  range.addEventListener('change', () => {
    scrubbing = false;
    seekToFrame(Number(range.value));
  });

  video.addEventListener('loadedmetadata', () => {
    applySpeed();
    renderMeta(activeStream());
    if (pendingSeekFrame !== null) {
      const target = pendingSeekFrame;
      pendingSeekFrame = null;
      seekToFrame(target);
      return;
    }
    updateReadout();
  });
  video.addEventListener('loadeddata', () => {
    clearPoster();
    if (video.paused || video.readyState >= 3) setLoading('');
    renderMeta(activeStream());
    updateReadout();
    maybePreloadIdle();
  });
  video.addEventListener('canplay', () => {
    setLoading('');
    maybePreloadIdle();
  });
  video.addEventListener('playing', () => {
    setLoading('');
  });
  video.addEventListener('waiting', () => {
    abortPreload();
    if (!video.paused) setLoading('Buffering…');
  });
  video.addEventListener('play', () => {
    abortPreload();
    clearPoster();
    applySpeed();
    updatePlayButton();
    if (video.readyState < 3) setLoading('Buffering…');
  });
  video.addEventListener('pause', () => {
    setLoading('');
    updatePlayButton();
    maybePreloadIdle();
  });
  video.addEventListener('ended', () => {
    setLoading('');
    updatePlayButton();
  });
  video.addEventListener('timeupdate', () => updateReadout());
  video.addEventListener('seeked', () => {
    seekingFrame = null;
    clearPoster();
    if (video.paused || video.readyState >= 3) setLoading('');
    if (queuedSeekFrame !== null) {
      const nextTarget = queuedSeekFrame;
      queuedSeekFrame = null;
      seekToFrame(nextTarget);
      return;
    }
    updateReadout();
  });
  video.addEventListener('error', () => {
    setLoading('');
    if (video.getAttribute('src')) {
      status.textContent = 'Timelapse video is unavailable right now.';
    }
  });

  section.addEventListener('keydown', (event) => {
    if (['INPUT', 'SELECT'].includes(event.target?.tagName)) return;
    if (event.key === ' ') {
      event.preventDefault();
      togglePlay();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      stepFrame(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      stepFrame(1);
    }
  });

  async function refresh() {
    const seq = ++requestSeq;
    let response;
    try {
      response = await fetch('/timelapse');
    } catch {
      return;
    }
    if (seq !== requestSeq) return;
    if (response.status === 401) {
      onUnauthorized?.();
      return;
    }
    if (!response.ok) return;
    const data = await response.json();
    if (seq !== requestSeq) return;
    streams = Array.isArray(data.streams) ? data.streams : [];
    if (!streams.length) {
      reset();
      return;
    }
    if (!streams.some((item) => item.id === activeId)) {
      const best = [...streams].sort((a, b) => (b.to ?? 0) - (a.to ?? 0) || b.frames - a.frames)[0];
      activeId = best.id;
    }
    section.hidden = false;
    renderTabs();
    renderModeSwitch();
    const current = activeStream();
    if (current) {
      const media = resolveMedia(current);
      const nextVersion = `${current.id}:${media.variant}:${media.fingerprint}:${media.bytes}`;
      if (!loadedVersion || (nextVersion !== loadedVersion && video.paused)) {
        loadStream(current);
      } else {
        applySpeed();
        updateReadout();
      }
    }
  }

  function pause() {
    video.pause();
  }

  function reset() {
    requestSeq++;
    clearBlobCache();
    streams = [];
    activeId = null;
    activeMode = 'raw';
    noTraffic = false;
    loadedVersion = '';
    scrubbing = false;
    pendingSeekFrame = null;
    seekingFrame = null;
    queuedSeekFrame = null;
    modeSwitch.hidden = true;
    trafficSwitch.hidden = true;
    setLoading('');
    video.pause();
    video.removeAttribute('src');
    clearPoster();
    video.load();
    status.textContent = '';
    section.hidden = true;
  }

  return { refresh, pause, reset };
}
