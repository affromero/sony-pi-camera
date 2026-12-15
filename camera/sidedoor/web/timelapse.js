const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const frameStamp = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
});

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

  const video = el('video', { playsinline: '', preload: 'metadata', loop: '' });
  const stage = el('div', { className: 'timelapse-stage' }, video);

  const range = el('input', {
    className: 'timelapse-range',
    type: 'range',
    min: '0',
    max: '0',
    step: '0.01',
    value: '0',
    'aria-label': 'Timelapse timeline',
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
  const speedSelect = el('select', { 'aria-label': 'Playback speed', title: 'Playback speed' },
    el('option', { value: '0.5', textContent: '0.5×' }),
    el('option', { value: '1', textContent: '1×' }),
    el('option', { value: '2', textContent: '2×' }),
    el('option', { value: '4', textContent: '4×' }));
  speedSelect.value = '1';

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
  let requestSeq = 0;

  function activeStream() {
    return streams.find((item) => item.id === activeId) ?? streams[0] ?? null;
  }

  function currentFrameIndex(stream) {
    if (!stream || stream.frames <= 0) return 0;
    const raw = Math.floor(video.currentTime * stream.fps + 1e-4);
    return Math.min(stream.frames - 1, Math.max(0, raw));
  }

  function updateReadout() {
    const stream = activeStream();
    if (!stream) return;
    const duration = Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : stream.duration;
    if (!scrubbing) {
      range.max = String(duration || 0);
      range.value = String(Math.min(duration || 0, video.currentTime || 0));
    }
    const index = currentFrameIndex(stream);
    const ts = stream.timestamps?.[index];
    const stampText = ts ? frameStamp.format(ts * 1000) : '';
    const countText = `${index + 1} / ${stream.frames}`;
    counter.textContent = stampText ? `${stampText} · ${countText}` : countText;
  }

  function updatePlayButton() {
    playButton.textContent = video.paused ? 'Play' : 'Pause';
  }

  function applySpeed() {
    const rate = Number(speedSelect.value);
    if (Number.isFinite(rate) && rate > 0) video.playbackRate = rate;
  }

  function loadStream(stream, { force = false } = {}) {
    if (!stream) return;
    const version = `${stream.id}:${stream.fingerprint}:${stream.bytes}`;
    const sizeText = formatBytes(stream.bytes);
    const span = stream.from && stream.to
      ? `${shortDate.format(stream.from * 1000)} to ${shortDate.format(stream.to * 1000)}`
      : '';
    const pieces = [
      span,
      `${stream.frames} ${stream.frames === 1 ? 'frame' : 'frames'}`,
      sizeText,
    ].filter(Boolean);
    meta.textContent = pieces.join(' · ');
    downloadLink.href = `/timelapse/${stream.id}/download`;
    downloadLink.download = `timelapse-${stream.id}.mp4`;
    status.textContent = '';

    for (const button of tabs.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.stream === stream.id));
    }

    if (!force && version === loadedVersion) {
      updateReadout();
      return;
    }
    loadedVersion = version;
    const cacheBust = stream.fingerprint ? `?v=${encodeURIComponent(stream.fingerprint.slice(0, 12))}` : '';
    video.pause();
    if (stream.poster) video.poster = `/timelapse/${stream.id}/poster${cacheBust}`;
    else video.removeAttribute('poster');
    video.src = `/timelapse/${stream.id}${cacheBust}`;
    video.load();
    applySpeed();
    updatePlayButton();
    updateReadout();
  }

  function renderTabs() {
    tabs.hidden = streams.length <= 1;
    tabs.replaceChildren(...streams.map((stream) => {
      const button = el('button', {
        type: 'button',
        className: 'timelapse-tab',
        'data-stream': stream.id,
        'aria-pressed': String(stream.id === activeId),
      }, el('span', { className: 'timelapse-dot', 'aria-hidden': 'true' }), stream.label);
      button.onclick = () => {
        if (activeId === stream.id) return;
        activeId = stream.id;
        loadStream(stream, { force: true });
      };
      return button;
    }));
  }

  function stepFrame(delta) {
    const stream = activeStream();
    if (!stream || stream.frames <= 1) return;
    video.pause();
    const next = Math.min(stream.frames - 1, Math.max(0, currentFrameIndex(stream) + delta));
    const maxTime = Number.isFinite(video.duration) && video.duration > 0
      ? Math.max(0, video.duration - 0.01)
      : stream.duration;
    video.currentTime = Math.min(maxTime, (next + 0.05) / stream.fps);
    updatePlayButton();
    updateReadout();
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
    video.currentTime = Number(range.value);
    updateReadout();
  });
  range.addEventListener('change', () => {
    scrubbing = false;
    updateReadout();
  });

  video.addEventListener('loadedmetadata', () => {
    applySpeed();
    updateReadout();
  });
  video.addEventListener('play', () => {
    applySpeed();
    updatePlayButton();
  });
  video.addEventListener('pause', updatePlayButton);
  video.addEventListener('ended', updatePlayButton);
  video.addEventListener('timeupdate', updateReadout);
  video.addEventListener('seeked', updateReadout);
  video.addEventListener('error', () => {
    if (video.getAttribute('src')) {
      status.textContent = 'Timelapse video is unavailable right now.';
    }
  });

  section.addEventListener('keydown', (event) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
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
      activeId = streams[0].id;
    }
    section.hidden = false;
    renderTabs();
    const current = activeStream();
    if (current) {
      const nextVersion = `${current.id}:${current.fingerprint}:${current.bytes}`;
      if (!loadedVersion || (nextVersion !== loadedVersion && video.paused)) {
        loadStream(current);
      } else {
        updateReadout();
      }
    }
  }

  function pause() {
    video.pause();
  }

  function reset() {
    requestSeq++;
    streams = [];
    activeId = null;
    loadedVersion = '';
    video.pause();
    video.removeAttribute('src');
    video.removeAttribute('poster');
    video.load();
    status.textContent = '';
    section.hidden = true;
  }

  return { refresh, pause, reset };
}
