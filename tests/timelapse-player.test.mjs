import assert from 'node:assert/strict';
import test from 'node:test';
import { mountTimelapse } from '../camera/sidedoor/web/timelapse.js';

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.attributes = new Map();
    this.children = [];
    this.listeners = new Map();
    this.classList = { add: (...names) => { this.className = [this.className, ...names].filter(Boolean).join(' '); } };
    this.className = '';
    this.textContent = '';
    this.dataset = {};
    this.hidden = false;
    this.value = '';
    this.href = '';
    this.download = '';
    this.title = '';
    this.onclick = null;
    this.onchange = null;
    if (this.tagName === 'VIDEO') {
      this.paused = true;
      this.ended = false;
      this.loop = false;
      this.seeking = false;
      this.readyState = 0;
      this.duration = NaN;
      this.currentTime = 0;
      this.playbackRate = 1;
      this.defaultPlaybackRate = 1;
      this.src = '';
      this.playCalls = 0;
      this.loadCalls = 0;
    }
  }

  set poster(value) {
    this.setAttribute('poster', value);
  }

  get poster() {
    return this.getAttribute('poster') ?? '';
  }

  setAttribute(name, value) {
    const str = String(value);
    this.attributes.set(name, str);
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[key] = str;
    }
    if (name === 'loop') this.loop = true;
    if (name === 'value') this.value = str;
    if (name === 'max') this.max = str;
    if (name === 'min') this.min = str;
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'src') this.src = '';
  }

  append(...items) {
    for (const item of items) {
      if (item !== null && item !== undefined) this.children.push(item);
    }
  }

  replaceChildren(...items) {
    this.children = [];
    this.append(...items);
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  dispatch(type, event = {}) {
    const payload = { target: this, preventDefault() {}, ...event };
    if (type === 'change' && this.onchange) this.onchange(payload);
    for (const fn of this.listeners.get(type) ?? []) fn(payload);
  }

  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => {
      if (!(node instanceof FakeElement)) return;
      if (
        (selector === 'button' && node.tagName === 'BUTTON') ||
        (selector === 'video' && node.tagName === 'VIDEO') ||
        (selector === 'select' && node.tagName === 'SELECT') ||
        (selector === 'option' && node.tagName === 'OPTION') ||
        (selector === 'a' && node.tagName === 'A') ||
        (selector === 'input' && node.tagName === 'INPUT') ||
        (selector.startsWith('.') && node.className.split(/\s+/).includes(selector.slice(1)))
      ) {
        out.push(node);
      }
      for (const child of node.children) visit(child);
    };
    visit(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  pause() {
    this.paused = true;
    this.dispatch('pause');
  }

  play() {
    this.playCalls++;
    this.paused = false;
    this.ended = false;
    this.dispatch('play');
    return Promise.resolve();
  }

  load() {
    this.loadCalls++;
    this.readyState = 0;
    this.duration = NaN;
    this.currentTime = 0;
    this.seeking = false;
  }
}

function setupEnvironment(t, manifest) {
  const previousDocument = globalThis.document;
  const previousFetch = globalThis.fetch;
  const previousCreateObjectURL = globalThis.URL.createObjectURL;
  globalThis.URL.createObjectURL = undefined;
  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
  };
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => manifest,
  });
  t.after(() => {
    globalThis.document = previousDocument;
    globalThis.fetch = previousFetch;
    globalThis.URL.createObjectURL = previousCreateObjectURL;
  });
  const section = new FakeElement('section');
  const player = mountTimelapse(section);
  return { section, player };
}

const SAMPLE_MANIFEST = {
  updatedAt: 1797378118,
  streams: [
    {
      id: 'sunrise',
      label: 'Sunrise',
      frames: 16,
      fps: 4,
      duration: 4.0,
      bytes: 5_200_000,
      from: 1796045284,
      to: 1797342094,
      timestamps: Array.from({ length: 16 }, (_, idx) => 1796045284 + idx * 86400),
      fingerprint: 'aaaaaaaaaaaa1111',
      poster: true,
    },
    {
      id: 'sunset',
      label: 'Sunset',
      frames: 11,
      fps: 4,
      duration: 2.75,
      bytes: 4_000_000,
      from: 1796507363,
      to: 1797371410,
      timestamps: Array.from({ length: 11 }, (_, idx) => 1796507363 + idx * 86400),
      fingerprint: 'bbbbbbbbbbbb2222',
      poster: true,
    },
    {
      id: 'all',
      label: 'All scheduled',
      frames: 27,
      fps: 4,
      duration: 6.75,
      bytes: 8_700_000,
      from: 1796045284,
      to: 1797371410,
      timestamps: Array.from({ length: 27 }, (_, idx) => 1796045284 + idx * 43200),
      fingerprint: 'cccccccccccc3333',
      poster: true,
    },
  ],
};

test('timelapse speed uses fps options and keeps download link and playbackRate synced', async (t) => {
  const { section, player } = setupEnvironment(t, SAMPLE_MANIFEST);
  await player.refresh();

  const select = section.querySelector('select');
  const options = select.querySelectorAll('option');
  assert.deepEqual(
    options.map((opt) => [opt.value, opt.textContent]),
    [
      ['0.5', '0.5 fps'],
      ['1', '1 fps'],
      ['3', '3 fps'],
      ['5', '5 fps'],
      ['10', '10 fps'],
    ],
  );

  const video = section.querySelector('video');
  const download = section.querySelector('a');
  assert.equal(select.value, '3');
  assert.equal(video.playbackRate, 0.75);
  assert.equal(video.defaultPlaybackRate, 0.75);
  assert.equal(download.href, '/timelapse/all/download?fps=3');
  assert.equal(download.download, 'timelapse-all-3fps.mp4');

  select.value = '0.5';
  select.dispatch('change');
  assert.equal(video.playbackRate, 0.125);
  assert.equal(video.defaultPlaybackRate, 0.125);
  assert.equal(download.href, '/timelapse/all/download?fps=0.5');
  assert.equal(download.download, 'timelapse-all-0.5fps.mp4');

  select.value = '10';
  select.dispatch('change');
  assert.equal(video.playbackRate, 2.5);
  assert.equal(download.href, '/timelapse/all/download?fps=10');
  assert.equal(download.download, 'timelapse-all-10fps.mp4');
});

test('seeking works cleanly across sunrise, sunset, and all switches even before metadata loads', async (t) => {
  const { section, player } = setupEnvironment(t, SAMPLE_MANIFEST);
  await player.refresh();

  const video = section.querySelector('video');
  const range = section.querySelector('input');
  const counter = section.querySelector('.timelapse-counter');
  const download = section.querySelector('a');
  const select = section.querySelector('select');
  const tabs = section.querySelectorAll('.timelapse-tab');
  const sunriseTab = tabs.find((tab) => tab.dataset.stream === 'sunrise');
  const sunsetTab = tabs.find((tab) => tab.dataset.stream === 'sunset');
  const allTab = tabs.find((tab) => tab.dataset.stream === 'all');
  const nextButton = section.querySelectorAll('button').find((btn) => btn.getAttribute('aria-label') === 'Next frame');

  // Switch to sunrise, set 1 fps, and start scrubbing without releasing (simulates interrupted drag).
  sunriseTab.onclick();
  select.value = '1';
  select.dispatch('change');
  video.readyState = 4;
  video.duration = 4.0;
  video.dispatch('loadedmetadata');
  range.value = '9';
  range.dispatch('input');
  assert.equal(video.hasAttribute('poster'), false);
  assert.match(counter.textContent, /10 \/ 16$/);

  // Switch to sunset mid-scrub: range.max resets to sunset (10) and fps stays 1 fps.
  sunsetTab.onclick();
  assert.equal(range.max, '10');
  assert.equal(range.value, '0');
  assert.equal(video.playbackRate, 0.25);
  assert.equal(download.href, '/timelapse/sunset/download?fps=1');
  assert.match(counter.textContent, /1 \/ 11$/);

  // Seek to frame 6 on sunset BEFORE loadedmetadata arrives (readyState === 0).
  assert.equal(video.readyState, 0);
  range.value = '6';
  range.dispatch('input');
  range.dispatch('change');
  assert.equal(video.hasAttribute('poster'), false);
  assert.equal(range.value, '6');
  assert.match(counter.textContent, /7 \/ 11$/);
  // Stale timeupdate while waiting for metadata must not snap range back to 0.
  video.dispatch('timeupdate');
  assert.equal(range.value, '6');

  // When metadata arrives, the queued seek applies to video.currentTime.
  video.readyState = 1;
  video.duration = 2.75;
  video.dispatch('loadedmetadata');
  assert.ok(Math.abs(video.currentTime - (6.05 / 4)) < 1e-6);
  assert.equal(range.value, '6');
  assert.match(counter.textContent, /7 \/ 11$/);

  // Switch to all while playing, verify playback resumes and rapid Next clicks queue cleanly.
  await video.play();
  const playsBeforeSwitch = video.playCalls;
  allTab.onclick();
  assert.equal(video.playCalls, playsBeforeSwitch + 1);
  assert.equal(range.max, '26');
  assert.equal(download.href, '/timelapse/all/download?fps=1');

  nextButton.onclick();
  nextButton.onclick();
  assert.equal(range.value, '2');
  video.readyState = 1;
  video.duration = 6.75;
  video.dispatch('loadedmetadata');
  assert.ok(Math.abs(video.currentTime - (2.05 / 4)) < 1e-6);
  assert.match(counter.textContent, /3 \/ 27$/);
});

test('timelapse displays stream resolution and coalesces rapid seeks while seeking', async (t) => {
  const manifest = {
    updatedAt: 1797378118,
    streams: [
      { ...SAMPLE_MANIFEST.streams[0], width: 1920, height: 1280 },
      { ...SAMPLE_MANIFEST.streams[1], width: 1920, height: 1280 },
    ],
  };
  const { section, player } = setupEnvironment(t, manifest);
  await player.refresh();

  const meta = section.querySelector('.timelapse-meta');
  assert.match(meta.textContent, /1920 × 1280/);

  const counts = section.querySelectorAll('.timelapse-tab-count').map((node) => node.textContent);
  assert.deepEqual(counts, ['16', '11']);

  // Initial load picks the stream with the newest capture timestamp (sunset).
  const [sunriseTab, sunsetTab] = section.querySelectorAll('.timelapse-tab');
  assert.equal(sunsetTab.getAttribute('aria-pressed'), 'true');
  assert.equal(sunriseTab.getAttribute('aria-pressed'), 'false');

  // Switch to the 16-frame sunrise stream so we can coalesce rapid seeks up to frame 14.
  sunriseTab.onclick();
  const video = section.querySelector('video');
  const range = section.querySelector('input');
  video.readyState = 4;
  video.duration = 4.0;
  video.videoWidth = 1920;
  video.videoHeight = 1280;
  video.dispatch('loadedmetadata');
  assert.match(meta.textContent, /1920 × 1280/);

  // First scrub sets currentTime; while video.seeking is true, rapid drags coalesce cleanly.
  range.value = '4';
  range.dispatch('input');
  assert.ok(Math.abs(video.currentTime - (4.05 / 4)) < 1e-6);

  video.seeking = true;
  range.value = '8';
  range.dispatch('input');
  range.value = '14';
  range.dispatch('input');
  // In-flight seek was not interrupted yet.
  assert.ok(Math.abs(video.currentTime - (4.05 / 4)) < 1e-6);

  // When the in-flight seek finishes, the latest queued frame (14) applies immediately.
  video.seeking = false;
  video.dispatch('seeked');
  assert.ok(Math.abs(video.currentTime - (14.05 / 4)) < 1e-6);
});

test('Raw/Flow and No traffic toggles hide when unavailable and switch all four variants cleanly', async (t) => {
  const { section: plainSection, player: plainPlayer } = setupEnvironment(t, SAMPLE_MANIFEST);
  await plainPlayer.refresh();
  assert.equal(plainSection.querySelector('.timelapse-mode').hidden, true);
  assert.equal(plainSection.querySelector('.timelapse-traffic').hidden, true);

  const fullManifest = {
    updatedAt: 1797688285,
    streams: [
      {
        ...SAMPLE_MANIFEST.streams[0],
        width: 6000,
        height: 4000,
        clean: {
          frames: 16,
          fps: 4,
          width: 6000,
          height: 4000,
          duration: 4.0,
          bytes: 5_100_000,
          from: 1796045284,
          to: 1797342094,
          timestamps: SAMPLE_MANIFEST.streams[0].timestamps,
          fingerprint: 'clean111122223333',
          model: 'sam3.1',
        },
        flow: {
          photos: 16,
          frames: 241,
          transitionFrames: 16,
          fps: 24,
          width: 1536,
          height: 1024,
          duration: 10.042,
          bytes: 3_100_000,
          from: 1796045284,
          to: 1797342094,
          timestamps: SAMPLE_MANIFEST.streams[0].timestamps,
          fingerprint: '1111222233334444',
          model: 'ltx-2.3',
        },
        flowClean: {
          photos: 16,
          frames: 241,
          transitionFrames: 16,
          fps: 24,
          width: 1536,
          height: 1024,
          duration: 10.042,
          bytes: 3_050_000,
          from: 1796045284,
          to: 1797342094,
          timestamps: SAMPLE_MANIFEST.streams[0].timestamps,
          fingerprint: '5555666677778888',
          model: 'ltx-2.3+sam3.1',
        },
      },
      {
        ...SAMPLE_MANIFEST.streams[1],
        width: 6000,
        height: 4000,
      },
    ],
  };

  const { section, player } = setupEnvironment(t, fullManifest);
  await player.refresh();

  const modeSwitch = section.querySelector('.timelapse-mode');
  const trafficSwitch = section.querySelector('.timelapse-traffic');
  const [rawBtn, flowBtn] = section.querySelectorAll('.timelapse-mode-btn');
  const [trafficOnBtn, trafficOffBtn] = section.querySelectorAll('.timelapse-traffic-btn');
  const [sunriseTab, sunsetTab] = section.querySelectorAll('.timelapse-tab');
  const video = section.querySelector('video');
  const range = section.querySelector('input');
  const counter = section.querySelector('.timelapse-counter');
  const meta = section.querySelector('.timelapse-meta');
  const select = section.querySelector('select');
  const download = section.querySelector('a');
  const nextButton = section.querySelectorAll('button').find((btn) => btn.getAttribute('aria-label') === 'Next frame');
  const prevButton = section.querySelectorAll('button').find((btn) => btn.getAttribute('aria-label') === 'Previous frame');

  // Sunset has newest timestamp and no clean/flow yet: controls visible, Flow & No traffic disabled.
  assert.equal(modeSwitch.hidden, false);
  assert.equal(trafficSwitch.hidden, false);
  assert.equal(sunsetTab.getAttribute('aria-pressed'), 'true');
  assert.equal(rawBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(trafficOnBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(flowBtn.disabled, true);
  assert.equal(trafficOffBtn.disabled, true);

  // Switch to sunrise (all 4 variants available), seek to photo index 3, toggle No traffic in Raw.
  sunriseTab.onclick();
  assert.equal(flowBtn.disabled, false);
  assert.equal(trafficOffBtn.disabled, false);
  video.readyState = 4;
  video.duration = 4.0;
  video.videoWidth = 6000;
  video.videoHeight = 4000;
  video.dispatch('loadedmetadata');
  range.value = '3';
  range.dispatch('input');
  range.dispatch('change');
  assert.match(counter.textContent, /4 \/ 16$/);

  trafficOffBtn.onclick();
  assert.equal(trafficOffBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(trafficOnBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(trafficSwitch.getAttribute('data-selected'), '1');
  assert.equal(video.src, '/timelapse/sunrise/clean?v=clean1111222');
  assert.equal(range.value, '3');
  assert.match(meta.textContent, /No traffic/);
  assert.equal(download.href, '/timelapse/sunrise/clean/download?fps=3');
  assert.equal(download.download, 'timelapse-sunrise-clean-3fps.mp4');

  // Toggle Flow while No traffic is active -> loads flow-clean and preserves photo 4 (frame 48).
  await video.play();
  const playsBeforeFlow = video.playCalls;
  flowBtn.onclick();
  assert.equal(flowBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(modeSwitch.getAttribute('data-selected'), '1');
  assert.equal(trafficOffBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(video.src, '/timelapse/sunrise/flow-clean?v=555566667777');
  assert.equal(video.playCalls, playsBeforeFlow + 1);
  assert.equal(range.max, '240');
  assert.equal(range.value, '48');
  assert.match(counter.textContent, /Photo 4 \/ 16$/);
  assert.match(meta.textContent, /16 photos/);
  assert.match(meta.textContent, /10\.0s flow/);
  assert.match(meta.textContent, /No traffic/);
  assert.match(meta.textContent, /1536 × 1024/);
  assert.deepEqual(
    select.querySelectorAll('option').map((opt) => [opt.value, opt.textContent]),
    [['6', '6 fps'], ['12', '12 fps'], ['24', '24 fps'], ['36', '36 fps'], ['48', '48 fps']],
  );
  assert.equal(select.value, '24');
  assert.equal(video.playbackRate, 1);
  select.value = '12';
  select.onchange();
  assert.equal(video.playbackRate, 0.5);
  select.value = '24';
  select.onchange();
  assert.equal(video.playbackRate, 1);
  assert.equal(download.href, '/timelapse/sunrise/flow-clean/download');
  assert.equal(download.download, 'timelapse-sunrise-flow-clean.mp4');

  // Toggle Traffic back ON while in Flow -> loads standard flow MP4 at same position.
  trafficOnBtn.onclick();
  assert.equal(trafficOnBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(trafficOffBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(trafficSwitch.getAttribute('data-selected'), '0');
  assert.equal(flowBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(video.src, '/timelapse/sunrise/flow?v=111122223333');
  assert.equal(download.href, '/timelapse/sunrise/flow/download');
  assert.equal(download.download, 'timelapse-sunrise-flow.mp4');

  // Selecting 48 fps plays 24 fps Flow video at 2x playbackRate.
  select.value = '48';
  select.dispatch('change');
  assert.equal(video.playbackRate, 2);

  // Mid-transition scrub displays transition range; Prev/Next step between photo keyframes.
  video.readyState = 4;
  video.duration = 10.042;
  video.dispatch('loadedmetadata');
  assert.ok(Math.abs(video.currentTime - (48.05 / 24)) < 1e-6);

  range.value = '55';
  range.dispatch('input');
  range.dispatch('change');
  assert.match(counter.textContent, /Photo 4 → 5 \/ 16$/);

  prevButton.onclick();
  assert.equal(range.value, '48');
  assert.match(counter.textContent, /Photo 4 \/ 16$/);

  nextButton.onclick();
  assert.equal(range.value, '64');
  assert.match(counter.textContent, /Photo 5 \/ 16$/);

  // Switching to sunset (no flow/clean) falls back to Raw cleanly.
  sunsetTab.onclick();
  assert.equal(rawBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(flowBtn.disabled, true);
  assert.equal(trafficOffBtn.disabled, true);
  assert.equal(video.src, '/timelapse/sunset?v=bbbbbbbbbbbb');
  assert.equal(download.href, '/timelapse/sunset/download?fps=3');

  // Switching back to sunrise restores Flow mode since user kept Flow selected.
  sunriseTab.onclick();
  assert.equal(flowBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(video.src, '/timelapse/sunrise/flow?v=111122223333');

  // Toggling back to Raw maps frame position back to photo index and restores fps selector.
  range.value = '32';
  range.dispatch('input');
  range.dispatch('change');
  rawBtn.onclick();
  assert.equal(rawBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(video.src, '/timelapse/sunrise?v=aaaaaaaaaaaa');
  assert.equal(range.value, '2');
  assert.match(counter.textContent, /3 \/ 16$/);
  assert.equal(select.value, '3');
  assert.equal(download.href, '/timelapse/sunrise/download?fps=3');
});

test('timelapse streams video download with live percentage and becomes ready to play at 100%', async (t) => {
  const fetchUrls = [];
  const createdUrls = [];
  const previousDocument = globalThis.document;
  const previousFetch = globalThis.fetch;
  const previousCreateObjectURL = globalThis.URL.createObjectURL;
  const previousRevokeObjectURL = globalThis.URL.revokeObjectURL;
  const manifest = {
    updatedAt: 1797688285,
    streams: [
      {
        ...SAMPLE_MANIFEST.streams[0],
        bytes: 80_000_000,
        clean: {
          frames: 16,
          fps: 4,
          width: 6000,
          height: 4000,
          duration: 4.0,
          bytes: 91_000_000,
          from: 1796045284,
          to: 1797342094,
          timestamps: SAMPLE_MANIFEST.streams[0].timestamps,
          fingerprint: 'clean111122223333',
          model: 'sam3.1',
        },
      },
    ],
  };

  let releaseCleanSecondHalf;
  globalThis.URL.createObjectURL = (blob) => {
    const url = `blob:test/${createdUrls.length + 1}?bytes=${blob.size}`;
    createdUrls.push(url);
    return url;
  };
  globalThis.URL.revokeObjectURL = () => {};
  globalThis.document = { createElement: (tag) => new FakeElement(tag) };
  globalThis.fetch = async (url) => {
    fetchUrls.push(url);
    if (url === '/timelapse') {
      return { ok: true, status: 200, json: async () => manifest };
    }
    if (url.includes('/clean')) {
      let step = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k === 'content-length' ? '1000' : 'video/mp4') },
        body: {
          getReader: () => ({
            async read() {
              step += 1;
              if (step === 1) return { done: false, value: new Uint8Array(500) };
              if (step === 2) {
                await new Promise((resolve) => { releaseCleanSecondHalf = resolve; });
                return { done: false, value: new Uint8Array(500) };
              }
              return { done: true, value: undefined };
            },
            async cancel() {},
          }),
        },
      };
    }
    let rawDone = false;
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k === 'content-length' ? '400' : 'video/mp4') },
      body: {
        getReader: () => ({
          async read() {
            if (rawDone) return { done: true, value: undefined };
            rawDone = true;
            return { done: false, value: new Uint8Array(400) };
          },
          async cancel() {},
        }),
      },
    };
  };
  t.after(() => {
    globalThis.document = previousDocument;
    globalThis.fetch = previousFetch;
    globalThis.URL.createObjectURL = previousCreateObjectURL;
    globalThis.URL.revokeObjectURL = previousRevokeObjectURL;
  });

  const section = new FakeElement('section');
  const player = mountTimelapse(section);
  await player.refresh();
  await new Promise((resolve) => setTimeout(resolve, 10));

  const video = section.querySelector('video');
  const loading = section.querySelector('.timelapse-loading');
  const loadingText = section.querySelector('.timelapse-loading-text');
  const progress = section.querySelector('.timelapse-progress');
  const playButton = section.querySelector('.timelapse-play');
  const [trafficOnBtn, trafficOffBtn] = section.querySelectorAll('.timelapse-traffic-btn');

  // Initial raw stream downloaded into a blob URL and became ready on loadeddata.
  assert.equal(video.src, 'blob:test/1?bytes=400');
  video.readyState = 4;
  video.dispatch('loadeddata');
  assert.equal(loading.hidden, true);

  // Switching to No traffic keeps the current video on screen while streaming with live % progress.
  trafficOffBtn.onclick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(video.src, 'blob:test/1?bytes=400');
  assert.equal(loading.hidden, false);
  assert.equal(progress.hidden, false);
  assert.equal(progress.getAttribute('aria-valuenow'), '50');
  assert.match(loadingText.textContent, /Loading No traffic · 50%/);

  // Clicking Play while downloading queues autoplay instead of aborting or stalling.
  playButton.onclick();
  assert.match(loadingText.textContent, /will play when ready/);

  // Finishing the download assigns the full in-memory blob URL and auto-starts playback on loadeddata.
  releaseCleanSecondHalf();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(video.src, 'blob:test/2?bytes=1000');
  assert.equal(progress.getAttribute('aria-valuenow'), '100');
  const playsBeforeReady = video.playCalls;
  video.readyState = 4;
  video.dispatch('loadeddata');
  assert.equal(loading.hidden, true);
  assert.equal(video.playCalls, playsBeforeReady + 1);

  // Switching back to Traffic uses the cached blob URL immediately with zero extra fetch.
  const fetchesBeforeBack = fetchUrls.length;
  trafficOnBtn.onclick();
  assert.equal(video.src, 'blob:test/1?bytes=400');
  assert.equal(loading.hidden, true);
  assert.equal(fetchUrls.length, fetchesBeforeBack);
});

test('timelapse Lottie switches toggle variants and animate play, loop, and reduced motion', async (t) => {
  const previousDocument = globalThis.document;
  const previousFetch = globalThis.fetch;
  const previousLottie = globalThis.lottie;
  const previousMatchMedia = globalThis.matchMedia;
  const instances = [];
  let reducedMotion = false;

  const manifest = {
    updatedAt: 1797688285,
    streams: [
      {
        ...SAMPLE_MANIFEST.streams[0],
        clean: {
          frames: 16,
          fps: 4,
          width: 6000,
          height: 4000,
          duration: 4.0,
          bytes: 88_000_000,
          from: 1796045284,
          to: 1797342094,
          timestamps: SAMPLE_MANIFEST.streams[0].timestamps,
          fingerprint: 'clean000011112222',
        },
        flow: {
          frames: 241,
          fps: 24,
          photos: 16,
          transitionFrames: 16,
          width: 1536,
          height: 1024,
          duration: 10.04,
          bytes: 12_000_000,
          from: 1796045284,
          to: 1797342094,
          timestamps: SAMPLE_MANIFEST.streams[0].timestamps,
          fingerprint: 'flow000011112222',
        },
        flowClean: {
          frames: 241,
          fps: 24,
          photos: 16,
          transitionFrames: 16,
          width: 1536,
          height: 1024,
          duration: 10.04,
          bytes: 11_500_000,
          from: 1796045284,
          to: 1797342094,
          timestamps: SAMPLE_MANIFEST.streams[0].timestamps,
          fingerprint: 'flowclean11112222',
        },
      },
    ],
  };

  globalThis.document = { createElement: (tag) => new FakeElement(tag) };
  globalThis.matchMedia = () => ({ matches: reducedMotion });
  globalThis.lottie = {
    loadAnimation({ container, animationData }) {
      const rec = {
        container,
        name: animationData.nm,
        totalFrames: animationData.op,
        stops: [],
        segments: [],
        playing: false,
        goToAndStop(frame) { this.stops.push(frame); },
        playSegments(seg) { this.segments.push(seg); },
        play() { this.playing = true; },
        pause() { this.playing = false; },
        destroy() {},
      };
      instances.push(rec);
      return rec;
    },
  };
  globalThis.fetch = async (url) => {
    if (url === '/timelapse') return { ok: true, status: 200, json: async () => manifest };
    if (url.startsWith('/lottie/')) return { ok: true, status: 200, json: async () => ({ nm: url, op: 25 }) };
    return { ok: true, status: 200, blob: async () => ({ size: 100 }) };
  };
  t.after(() => {
    globalThis.document = previousDocument;
    globalThis.fetch = previousFetch;
    globalThis.lottie = previousLottie;
    globalThis.matchMedia = previousMatchMedia;
  });

  const section = new FakeElement('section');
  const player = mountTimelapse(section);
  await player.refresh();
  await new Promise((resolve) => setTimeout(resolve, 0));

  const modeSwitchBtn = section.querySelector('.timelapse-mode').querySelector('.timelapse-lottie-switch');
  const trafficSwitchBtn = section.querySelector('.timelapse-traffic').querySelector('.timelapse-lottie-switch');
  const loopButton = section.querySelector('.timelapse-loop');
  const modeAnim = instances.find((item) => item.name.includes('indigo'));
  const trafficAnim = instances.find((item) => item.name.includes('emerald'));
  const loopAnim = instances.find((item) => item.name.includes('loop-icon'));

  assert.ok(modeAnim && trafficAnim && loopAnim);
  assert.equal(modeAnim.stops.at(-1), 0);
  assert.equal(trafficAnim.stops.at(-1), 0);

  // Clicking the central Lottie toggle switches switches to Flow and No traffic and plays forward segments.
  modeSwitchBtn.onclick();
  assert.equal(section.querySelector('.timelapse-mode').getAttribute('data-selected'), '1');
  assert.deepEqual(modeAnim.segments.at(-1), [0, 24]);

  trafficSwitchBtn.onclick();
  assert.equal(section.querySelector('.timelapse-traffic').getAttribute('data-selected'), '1');
  assert.deepEqual(trafficAnim.segments.at(-1), [0, 24]);

  // Clicking Loop triggers the pulse animation.
  loopButton.onclick();
  assert.deepEqual(loopAnim.segments.at(-1), [0, 24]);

  // Under prefers-reduced-motion, toggling snaps directly to frame 0 instead of playing segments.
  reducedMotion = true;
  const segCountBefore = trafficAnim.segments.length;
  trafficSwitchBtn.onclick();
  assert.equal(section.querySelector('.timelapse-traffic').getAttribute('data-selected'), '0');
  assert.equal(trafficAnim.segments.length, segCountBefore);
  assert.equal(trafficAnim.stops.at(-1), 0);
});

test('large streams above blob limit stream directly over HTTP without full-file JS preload', async (t) => {
  const fetchUrls = [];
  const previousDocument = globalThis.document;
  const previousFetch = globalThis.fetch;
  const previousCreateObjectURL = globalThis.URL.createObjectURL;
  const manifest = {
    updatedAt: 1798898213,
    streams: [
      {
        ...SAMPLE_MANIFEST.streams[2],
        bytes: 152_818_220,
      },
    ],
  };

  globalThis.URL.createObjectURL = () => {
    throw new Error('should not allocate a blob URL for >96 MB streams');
  };
  globalThis.document = { createElement: (tag) => new FakeElement(tag) };
  globalThis.fetch = async (url) => {
    fetchUrls.push(url);
    return { ok: true, status: 200, json: async () => manifest };
  };
  t.after(() => {
    globalThis.document = previousDocument;
    globalThis.fetch = previousFetch;
    globalThis.URL.createObjectURL = previousCreateObjectURL;
  });

  const section = new FakeElement('section');
  const player = mountTimelapse(section);
  await player.refresh();

  const video = section.querySelector('video');
  assert.deepEqual(fetchUrls, ['/timelapse']);
  assert.equal(video.src, '/timelapse/all?v=cccccccccccc');
});

test('clicking Play during Preparing queues playback, and blob failures fall back to direct HTTP streaming', async (t) => {
  const revokedUrls = [];
  const fetchUrls = [];
  const previousDocument = globalThis.document;
  const previousFetch = globalThis.fetch;
  const previousCreateObjectURL = globalThis.URL.createObjectURL;
  const previousRevokeObjectURL = globalThis.URL.revokeObjectURL;
  const manifest = {
    updatedAt: 1798898213,
    streams: [
      SAMPLE_MANIFEST.streams[0],
      SAMPLE_MANIFEST.streams[1],
    ],
  };

  let createdCount = 0;
  globalThis.URL.createObjectURL = () => `blob:test/${++createdCount}`;
  globalThis.URL.revokeObjectURL = (url) => { revokedUrls.push(url); };
  globalThis.document = { createElement: (tag) => new FakeElement(tag) };
  globalThis.fetch = async (url) => {
    fetchUrls.push(url);
    if (url === '/timelapse') {
      return { ok: true, status: 200, json: async () => manifest };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k === 'content-length' ? '128' : 'video/mp4') },
      blob: async () => new Blob([new Uint8Array(128)], { type: 'video/mp4' }),
    };
  };
  t.after(() => {
    globalThis.document = previousDocument;
    globalThis.fetch = previousFetch;
    globalThis.URL.createObjectURL = previousCreateObjectURL;
    globalThis.URL.revokeObjectURL = previousRevokeObjectURL;
  });

  const section = new FakeElement('section');
  const player = mountTimelapse(section);
  await player.refresh();
  await new Promise((resolve) => setTimeout(resolve, 10));

  const video = section.querySelector('video');
  const playButton = section.querySelector('.timelapse-play');
  const loadingText = section.querySelector('.timelapse-loading-text');
  const status = section.querySelector('.timelapse-status');

  // While blob video is still Preparing (readyState 0), Play queues instead of calling video.play() early.
  assert.equal(video.src, 'blob:test/1');
  assert.equal(video.readyState, 0);
  playButton.onclick();
  assert.equal(video.playCalls, 0);
  assert.match(loadingText.textContent, /will play when ready/);

  // Simulate Safari rejecting blob playback with NotSupportedError once play is attempted.
  const originalPlay = video.play.bind(video);
  video.play = function () {
    if (this.src.startsWith('blob:')) {
      this.playCalls++;
      const err = new Error('The operation is not supported.');
      err.name = 'NotSupportedError';
      return Promise.reject(err);
    }
    return originalPlay();
  };

  video.readyState = 4;
  video.dispatch('loadeddata');
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Automatically revoked the failing blob, fell back to direct HTTP Range URL, and started playback.
  assert.deepEqual(revokedUrls, ['blob:test/1']);
  assert.equal(video.src, '/timelapse/sunset?v=bbbbbbbbbbbb');
  assert.equal(video.paused, false);
  assert.equal(status.textContent, '');

  // Subsequent stream switches in this session skip blob preload and stream directly over HTTP.
  const fetchesBeforeSwitch = fetchUrls.length;
  const sunriseTab = section.querySelectorAll('.timelapse-tab').find((b) => b.dataset.stream === 'sunrise');
  sunriseTab.onclick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(video.src, '/timelapse/sunrise?v=aaaaaaaaaaaa');
  assert.equal(fetchUrls.length, fetchesBeforeSwitch);
});

test('direct stream NotSupportedError explains unsupported format and suggests Flow or Download MP4', async (t) => {
  const { section, player } = setupEnvironment(t, SAMPLE_MANIFEST);
  await player.refresh();

  const video = section.querySelector('video');
  const playButton = section.querySelector('.timelapse-play');
  const status = section.querySelector('.timelapse-status');
  video.readyState = 4;
  video.play = () => {
    const err = new Error('The operation is not supported.');
    err.name = 'NotSupportedError';
    return Promise.reject(err);
  };

  playButton.onclick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match(status.textContent, /unsupported video format/i);
  assert.match(status.textContent, /Flow mode or Download MP4/);
});
