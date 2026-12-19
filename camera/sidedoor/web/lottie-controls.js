const dataCache = new Map();

function prefersReducedMotion() {
  return typeof globalThis.matchMedia === 'function' &&
    globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function getLottie() {
  return typeof globalThis.lottie?.loadAnimation === 'function' ? globalThis.lottie : null;
}

function cloneData(data) {
  return typeof globalThis.structuredClone === 'function'
    ? globalThis.structuredClone(data)
    : JSON.parse(JSON.stringify(data));
}

function loadAnimationData(src) {
  if (typeof globalThis.fetch !== 'function') return Promise.resolve(null);
  let pending = dataCache.get(src);
  if (!pending) {
    pending = globalThis.fetch(src, { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null);
    dataCache.set(src, pending);
  }
  return pending;
}

export function mountLottieToggle(container, { src, initialOn = false } = {}) {
  let currentOn = Boolean(initialOn);
  let anim = null;
  let endFrame = 0;
  let destroyed = false;

  const lottie = getLottie();
  if (lottie && container && src) {
    void loadAnimationData(src).then((data) => {
      if (destroyed || !data) return;
      anim = lottie.loadAnimation({
        container,
        renderer: 'svg',
        loop: false,
        autoplay: false,
        animationData: cloneData(data),
      });
      endFrame = Math.max(0, Math.round(anim.totalFrames) - 1);
      container.classList.add('has-lottie');
      anim.goToAndStop(currentOn ? endFrame : 0, true);
    });
  }

  return {
    setOn(nextOn, animate = true) {
      const target = Boolean(nextOn);
      if (target === currentOn) return;
      currentOn = target;
      if (!anim) return;
      if (!animate || prefersReducedMotion()) {
        anim.goToAndStop(currentOn ? endFrame : 0, true);
      } else {
        anim.playSegments(currentOn ? [0, endFrame] : [endFrame, 0], true);
      }
    },
    destroy() {
      destroyed = true;
      anim?.destroy();
      anim = null;
    },
  };
}

export function mountLottiePulse(container, { src } = {}) {
  let anim = null;
  let endFrame = 0;
  let destroyed = false;

  const lottie = getLottie();
  if (lottie && container && src) {
    void loadAnimationData(src).then((data) => {
      if (destroyed || !data) return;
      anim = lottie.loadAnimation({
        container,
        renderer: 'svg',
        loop: false,
        autoplay: false,
        animationData: cloneData(data),
      });
      endFrame = Math.max(0, Math.round(anim.totalFrames) - 1);
      container.classList.add('has-lottie');
      anim.goToAndStop(0, true);
    });
  }

  return {
    trigger() {
      if (!anim || prefersReducedMotion()) return;
      anim.playSegments([0, endFrame], true);
    },
    destroy() {
      destroyed = true;
      anim?.destroy();
      anim = null;
    },
  };
}

export function mountLottieLoop(container, { src, playing = false } = {}) {
  let anim = null;
  let isPlaying = Boolean(playing);
  let destroyed = false;

  const lottie = getLottie();
  if (lottie && container && src) {
    void loadAnimationData(src).then((data) => {
      if (destroyed || !data) return;
      anim = lottie.loadAnimation({
        container,
        renderer: 'svg',
        loop: true,
        autoplay: false,
        animationData: cloneData(data),
      });
      container.classList.add('has-lottie');
      if (isPlaying && !prefersReducedMotion()) anim.play();
      else anim.goToAndStop(Math.min(15, Math.max(0, Math.round(anim.totalFrames) - 1)), true);
    });
  }

  return {
    setPlaying(next) {
      isPlaying = Boolean(next);
      if (!anim) return;
      if (isPlaying && !prefersReducedMotion()) anim.play();
      else anim.pause();
    },
    destroy() {
      destroyed = true;
      anim?.destroy();
      anim = null;
    },
  };
}

export function upgradeCheckboxes(root, {
  selector = 'label.checkbox-row input[type="checkbox"]',
  src = '/lottie/toggle-switch.json',
} = {}) {
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  const controllers = [];
  const protoDesc = typeof globalThis.HTMLInputElement === 'function'
    ? Object.getOwnPropertyDescriptor(globalThis.HTMLInputElement.prototype, 'checked')
    : null;

  for (const input of root.querySelectorAll(selector)) {
    if (input.dataset.lottieUpgraded) continue;
    const label = input.closest('label');
    if (!label) continue;
    input.dataset.lottieUpgraded = '1';
    label.classList.add('lottie-switch-label');
    input.classList.add('lottie-switch-input');

    const track = input.ownerDocument.createElement('span');
    track.className = 'lottie-switch-track';
    track.setAttribute('aria-hidden', 'true');
    input.insertAdjacentElement('afterend', track);

    const ctrl = mountLottieToggle(track, { src, initialOn: input.checked });
    input.addEventListener('change', () => ctrl.setOn(input.checked, true));

    if (protoDesc?.get && protoDesc?.set) {
      Object.defineProperty(input, 'checked', {
        configurable: true,
        get() {
          return protoDesc.get.call(this);
        },
        set(value) {
          const prev = protoDesc.get.call(this);
          protoDesc.set.call(this, value);
          const next = protoDesc.get.call(this);
          if (prev !== next) ctrl.setOn(next, false);
        },
      });
    }
    controllers.push(ctrl);
  }
  return controllers;
}
