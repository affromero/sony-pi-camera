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
