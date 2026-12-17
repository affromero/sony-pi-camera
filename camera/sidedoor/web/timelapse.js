const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const frameStamp = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
});
const SPEED_FPS_OPTIONS = ['0.5', '1', '3', '5', '10'];
const DEFAULT_FPS = '3';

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
  const header = el('div', { className: 'timelapse-heading' },
    el('div', { className: 'timelapse-title' }, headingTitle, meta),
    tabs);

  const video = el('video', { playsinline: '', preload: 'auto', loop: '' });
  const stage = el('div', { className: 'timelapse-stage' }, video);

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

  const playButton = el('button', {
    type: 'button',
    className: 'timelapse-play',
    textContent: 'Play',
    title: 'Play or pause the timelapse',
  });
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

  const loopButton = el('button', {
    type: 'button',
    textContent: 'Loop',
    'aria-pressed': 'true',
    title: 'Repeat the timelapse automatically',
  });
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
  let loadedVersion = '';
  let scrubbing = false;
  let pendingSeekFrame = null;
  let seekingFrame = null;
  let queuedSeekFrame = null;
  let requestSeq = 0;
  let blobAbort = null;
  const blobCache = new Map();
  const MAX_BLOB_BYTES = 128_000_000;

  function clearBlobCache() {
    blobAbort?.abort();
    blobAbort = null;
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const url of blobCache.values()) URL.revokeObjectURL(url);
    }
    blobCache.clear();
  }

  function renderMeta(stream) {
    if (!stream) {
      meta.textContent = '';
      return;
    }
    const sizeText = formatBytes(stream.bytes);
    const span = stream.from && stream.to
      ? `${shortDate.format(stream.from * 1000)} to ${shortDate.format(stream.to * 1000)}`
      : '';
    const w = video.videoWidth || stream.width || 0;
    const h = video.videoHeight || stream.height || 0;
    const resText = w > 0 && h > 0 ? `${w} × ${h}` : '';
    const pieces = [
      span,
      `${stream.frames} ${stream.frames === 1 ? 'frame' : 'frames'}`,
      sizeText,
      resText,
    ].filter(Boolean);
    meta.textContent = pieces.join(' · ');
  }

  function activeStream() {
    return streams.find((item) => item.id === activeId) ?? streams[0] ?? null;
  }

  function selectedFpsValue() {
    return SPEED_FPS_OPTIONS.includes(speedSelect.value) ? speedSelect.value : DEFAULT_FPS;
  }

  function clampFrame(stream, index) {
    if (!stream || stream.frames <= 0) return 0;
    const numeric = Number.isFinite(index) ? Math.round(index) : 0;
    return Math.min(stream.frames - 1, Math.max(0, numeric));
  }

  function frameTime(stream, index) {
    const clamped = clampFrame(stream, index);
    const fps = stream.fps > 0 ? stream.fps : 4;
    const duration = Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : stream.duration;
    const maxTime = duration > 0 ? Math.max(0, duration - 0.01) : 0;
    return Math.min(maxTime, (clamped + 0.05) / fps);
  }

  function currentFrameIndex(stream) {
    if (!stream || stream.frames <= 0) return 0;
    const fps = stream.fps > 0 ? stream.fps : 4;
    const raw = Math.floor((video.currentTime || 0) * fps + 1e-4);
    return Math.min(stream.frames - 1, Math.max(0, raw));
  }

  function renderCounter(stream, index) {
    const ts = stream.timestamps?.[index];
    const stampText = ts ? frameStamp.format(ts * 1000) : '';
    const countText = `${index + 1} / ${stream.frames}`;
    counter.textContent = stampText ? `${stampText} · ${countText}` : countText;
  }

  function updateReadout(forcedIndex = null) {
    const stream = activeStream();
    if (!stream) return;
    range.max = String(Math.max(0, stream.frames - 1));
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
    playButton.textContent = video.paused ? 'Play' : 'Pause';
    playButton.title = video.paused ? 'Play the timelapse video' : 'Pause the timelapse video';
  }

  function updateDownloadLink(stream) {
    if (!stream) return;
    const fpsText = selectedFpsValue();
    const w = video.videoWidth || stream.width || 0;
    const h = video.videoHeight || stream.height || 0;
    const resText = w > 0 && h > 0 ? ` (${w} × ${h})` : '';
    downloadLink.href = `/timelapse/${stream.id}/download?fps=${encodeURIComponent(fpsText)}`;
    downloadLink.download = `timelapse-${stream.id}-${fpsText}fps.mp4`;
    downloadLink.title = `Download the currently selected ${stream.label} timelapse MP4 at ${fpsText} fps${resText}`;
  }

  function applySpeed() {
    const stream = activeStream();
    const nativeFps = stream?.fps > 0 ? stream.fps : 4;
    const rate = Number(selectedFpsValue()) / nativeFps;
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
    if (!stream || stream.frames <= 0) return;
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

  async function preloadStreamBlob(stream, version, mediaUrl) {
    if (
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function' ||
      typeof AbortController === 'undefined' ||
      blobCache.has(version) ||
      (stream.bytes && stream.bytes > MAX_BLOB_BYTES)
    ) {
      return;
    }
    blobAbort?.abort();
    const controller = new AbortController();
    blobAbort = controller;
    try {
      const response = await fetch(mediaUrl, { signal: controller.signal });
      if (controller.signal.aborted || !response.ok || typeof response.blob !== 'function') return;
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const blobUrl = URL.createObjectURL(blob);
      blobCache.set(version, blobUrl);
      if (blobCache.size > 4) {
        const oldestKey = blobCache.keys().next().value;
        const oldestUrl = blobCache.get(oldestKey);
        blobCache.delete(oldestKey);
        if (oldestUrl) URL.revokeObjectURL(oldestUrl);
      }
      if (loadedVersion !== version || video.src === blobUrl) return;
      const resumePlayback = !video.paused && !video.ended;
      const targetFrame = pendingSeekFrame ?? queuedSeekFrame ?? seekingFrame ?? currentFrameIndex(stream);
      video.pause();
      pendingSeekFrame = targetFrame;
      seekingFrame = targetFrame;
      queuedSeekFrame = null;
      video.src = blobUrl;
      video.load();
      applySpeed();
      if (resumePlayback) void video.play().catch(() => {});
    } catch {
      // Keep streaming directly over HTTP range requests if background preload fails.
    } finally {
      if (blobAbort === controller) blobAbort = null;
    }
  }

  function loadStream(stream, { force = false, preservePlayback = false } = {}) {
    if (!stream) return;
    const version = `${stream.id}:${stream.fingerprint}:${stream.bytes}`;
    renderMeta(stream);
    updateDownloadLink(stream);
    status.textContent = '';

    for (const button of tabs.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.stream === stream.id));
    }

    if (!force && version === loadedVersion) {
      applySpeed();
      updateReadout();
      return;
    }
    const shouldResume = preservePlayback && !video.paused && !video.ended;
    loadedVersion = version;
    scrubbing = false;
    pendingSeekFrame = null;
    seekingFrame = null;
    queuedSeekFrame = null;
    const cacheBust = stream.fingerprint ? `?v=${encodeURIComponent(stream.fingerprint.slice(0, 12))}` : '';
    const mediaUrl = `/timelapse/${stream.id}${cacheBust}`;
    const cachedBlobUrl = blobCache.get(version);
    video.pause();
    if (stream.poster) video.poster = `/timelapse/${stream.id}/poster${cacheBust}`;
    else clearPoster();
    video.src = cachedBlobUrl || mediaUrl;
    video.load();
    applySpeed();
    updatePlayButton();
    updateReadout(0);
    if (shouldResume) {
      void video.play().catch(() => {});
    }
    if (!cachedBlobUrl) void preloadStreamBlob(stream, version, mediaUrl);
  }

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
    if (!stream || stream.frames <= 1) return;
    video.pause();
    scrubbing = false;
    const base = queuedSeekFrame !== null
      ? queuedSeekFrame
      : pendingSeekFrame !== null
        ? pendingSeekFrame
        : (seekingFrame !== null && video.seeking ? seekingFrame : currentFrameIndex(stream));
    seekToFrame(base + delta);
    updatePlayButton();
  }

  function togglePlay() {
    if (!activeStream()) return;
    if (video.paused) {
      applySpeed();
      void video.play().catch(() => {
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
    renderMeta(activeStream());
    updateReadout();
  });
  video.addEventListener('play', () => {
    clearPoster();
    applySpeed();
    updatePlayButton();
  });
  video.addEventListener('pause', updatePlayButton);
  video.addEventListener('ended', updatePlayButton);
  video.addEventListener('timeupdate', () => updateReadout());
  video.addEventListener('seeked', () => {
    seekingFrame = null;
    clearPoster();
    if (queuedSeekFrame !== null) {
      const nextTarget = queuedSeekFrame;
      queuedSeekFrame = null;
      seekToFrame(nextTarget);
      return;
    }
    updateReadout();
  });
  video.addEventListener('error', () => {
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
    const current = activeStream();
    if (current) {
      const nextVersion = `${current.id}:${current.fingerprint}:${current.bytes}`;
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
    loadedVersion = '';
    scrubbing = false;
    pendingSeekFrame = null;
    seekingFrame = null;
    queuedSeekFrame = null;
    video.pause();
    video.removeAttribute('src');
    clearPoster();
    video.load();
    status.textContent = '';
    section.hidden = true;
  }

  return { refresh, pause, reset };
}
