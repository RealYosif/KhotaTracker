"use strict";

(() => {
  const FRAME_COUNT = 180;
  const STARTUP_COUNT = 36;
  const STARTUP_FRAMES = Array.from({ length: STARTUP_COUNT }, (_, index) => index);
  const ALL_FRAMES = Array.from({ length: FRAME_COUNT }, (_, index) => index);
  const CHAPTERS = [
    { hash: "#overview", start: 0, end: 0.15, jump: 0 },
    { hash: "#architecture", start: 0.20, end: 0.45, jump: 0.255 },
    { hash: "#comfort", start: 0.50, end: 0.75, jump: 0.555 },
    { hash: "#power", start: 0.80, end: 1, jump: 0.855 },
  ];

  const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
  const smoothstep = (start, end, value) => {
    const fraction = clamp((value - start) / (end - start), 0, 1);
    return fraction * fraction * (3 - 2 * fraction);
  };

  function frameUrl(index) {
    return "./frames/compressO-khota-" + String(index + 1).padStart(4, "0") + ".webp";
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      const timeout = window.setTimeout(() => finish(new Error("Image load timed out")), 10000);

      function finish(error) {
        window.clearTimeout(timeout);
        image.onload = image.onerror = null;
        if (error) reject(error);
        else resolve(image);
      }

      image.onload = () => finish();
      image.onerror = () => finish(new Error("Unavailable frame"));
      image.src = url;
    });
  }

  async function fetchFrame(index, priority) {
    // Opening index.html directly works too. File URLs cannot be read with fetch().
    if (location.protocol === "file:") return loadImage(frameUrl(index));

    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(frameUrl(index), {
        signal: controller.signal,
        priority,
        // Recheck frame one in case the sequence has just been uploaded.
        cache: index === 0 ? "no-cache" : "force-cache",
      });
      if (!response.ok) throw new Error("Unavailable frame");
      return await response.blob();
    } finally {
      window.clearTimeout(timeout);
    }
  }

  async function decodeFrame(blob) {
    if (typeof createImageBitmap === "function") {
      try {
        return await createImageBitmap(blob);
      } catch {
        // Some browser setups decode more formats through an image element.
      }
    }
    const url = URL.createObjectURL(blob);
    try {
      return await loadImage(url);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  class FramePlayer {
    constructor(canvas, requestPaint) {
      this.canvas = canvas;
      this.context = canvas.getContext("2d");
      this.media = canvas.parentElement;
      this.poster = this.media.querySelector("img");
      this.loader = document.querySelector("#sequence-loader");
      this.progress = document.querySelector("#loading-progress");
      this.percent = document.querySelector("#loading-value");
      this.requestPaint = requestPaint;

      const compact = matchMedia("(max-width: 760px)").matches;
      this.blobLimit = (compact ? 16 : 36) * 1024 * 1024;
      this.bitmapLimit = compact ? 6 : 10;
      this.blobs = new Map();
      this.blobBytes = 0;
      this.bitmaps = new Map();
      this.inFlight = new Set();
      this.decoding = new Set();
      this.completed = new Set();
      this.missing = new Set();

      this.position = 0;
      this.direction = 1;
      this.visible = false;
      this.enabled = false;
      this.state = "idle";
      this.loading = false;
      this.backgroundScheduled = false;
      this.lastPaint = "";
    }

    setEnabled(enabled) {
      this.enabled = enabled && Boolean(this.context);
      if (!this.enabled) {
        this.closeLoader();
        this.showCanvas(false);
      }
    }

    setPosition(position, visible) {
      if (Math.abs(position - this.position) > 0.01) {
        this.direction = position < this.position ? -1 : 1;
      }
      this.position = position;
      this.visible = visible;
      if (!this.enabled) return;

      if (visible && this.state === "idle") this.start();
      this.pump();
      if (visible && this.state === "ready") this.draw();
    }

    async start() {
      this.state = "probing";
      this.loading = true;
      // Avoid flashing the loader when the sequence is cached or has yet to be uploaded.
      this.showTimer = window.setTimeout(() => {
        if (this.loading && this.enabled) this.loader.hidden = false;
      }, 150);
      this.closeTimer = window.setTimeout(() => this.closeLoader(), 4000);

      await this.download(0, "high");
      const blob = this.blobs.get(0);
      if (blob) await this.decode(0, blob);

      if (!this.bitmaps.has(0)) {
        this.state = "unavailable";
        this.closeLoader();
        return;
      }
      this.state = "ready";
      this.pump();
      this.requestPaint();
    }

    closeLoader() {
      this.loading = false;
      this.loader.hidden = true;
      window.clearTimeout(this.showTimer);
      window.clearTimeout(this.closeTimer);
    }

    updateLoader() {
      if (!this.loading) return;
      const count = STARTUP_FRAMES.filter((index) => this.completed.has(index)).length;
      this.progress.value = count;
      this.percent.textContent = Math.round((count / STARTUP_COUNT) * 100) + "%";
      if (count === STARTUP_COUNT) {
        window.clearTimeout(this.closeTimer);
        this.closeTimer = window.setTimeout(() => this.closeLoader(), 140);
      }
    }

    rememberBlob(index, blob) {
      this.blobs.set(index, blob);
      this.blobBytes += blob.size;
      // Keep compressed frames separately from the much larger decoded canvas sources.
      while (this.blobBytes > this.blobLimit && this.blobs.size > 1) {
        const oldest = this.blobs.keys().next().value;
        this.blobBytes -= this.blobs.get(oldest).size;
        this.blobs.delete(oldest);
      }
    }

    rememberBitmap(index, bitmap) {
      this.bitmaps.set(index, bitmap);
      if (this.bitmaps.size > this.bitmapLimit) {
        const visibleFrames = this.focusFrames().slice(0, 3);
        for (const [oldest, oldBitmap] of this.bitmaps) {
          if (oldest !== index && !visibleFrames.includes(oldest)) {
            oldBitmap.close?.();
            this.bitmaps.delete(oldest);
            break;
          }
        }
      }
    }

    async download(index, priority) {
      this.inFlight.add(index);
      try {
        const asset = await fetchFrame(index, priority);
        if (asset instanceof Blob) this.rememberBlob(index, asset);
        else this.rememberBitmap(index, asset);
      } catch {
        // Missing frames are skipped for this visit. The nearest available view stays on screen.
        this.missing.add(index);
      } finally {
        this.completed.add(index);
        this.inFlight.delete(index);
        this.updateLoader();
        this.requestPaint();
        this.pump();
      }
    }

    async decode(index, blob) {
      this.decoding.add(index);
      try {
        this.rememberBitmap(index, await decodeFrame(blob));
      } catch {
        this.missing.add(index);
      } finally {
        this.decoding.delete(index);
        this.requestPaint();
        this.pump();
      }
    }

    focusFrames() {
      const first = Math.floor(this.position);
      const second = Math.min(first + 1, FRAME_COUNT - 1);
      const lead = this.direction > 0 ? second : first;
      return [...new Set([first, second, lead + this.direction, lead + 2 * this.direction])]
        .filter((index) => index >= 0 && index < FRAME_COUNT);
    }

    pump() {
      if (!this.enabled || this.state !== "ready" || document.hidden) return;
      const focus = this.visible ? this.focusFrames() : [];

      for (const index of focus) {
        if (this.decoding.size >= 2) break;
        if (this.blobs.has(index) && !this.bitmaps.has(index) &&
            !this.decoding.has(index) && !this.missing.has(index)) {
          this.decode(index, this.blobs.get(index));
        }
      }

      const startupDone = STARTUP_FRAMES.every((index) => this.completed.has(index));
      const transferLimit = startupDone ? 4 : 6;
      const urgent = focus.filter((index) => !this.inFlight.has(index) &&
        !this.bitmaps.has(index) && !this.blobs.has(index) && !this.missing.has(index));
      const early = startupDone ? [] : STARTUP_FRAMES.filter(
        (index) => !this.completed.has(index) && !this.inFlight.has(index) && !urgent.includes(index),
      );

      for (const index of [...urgent, ...early]) {
        if (this.inFlight.size >= transferLimit) break;
        this.download(index, urgent.includes(index) ? "high" : "auto");
      }

      if (startupDone && this.completed.size < FRAME_COUNT && this.inFlight.size < 3) {
        this.scheduleBackground();
      }
    }

    scheduleBackground() {
      if (this.backgroundScheduled) return;
      this.backgroundScheduled = true;
      const preload = () => {
        this.backgroundScheduled = false;
        if (!this.enabled || document.hidden) return;
        for (const index of ALL_FRAMES) {
          if (this.inFlight.size >= 3) break;
          if (!this.completed.has(index) && !this.inFlight.has(index)) this.download(index, "low");
        }
      };
      if (typeof requestIdleCallback === "function") requestIdleCallback(preload, { timeout: 300 });
      else window.setTimeout(preload, 80);
    }

    resize() {
      if (!this.context) return;
      const bounds = this.media.getBoundingClientRect();
      const density = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.max(1, Math.round(bounds.width * density));
      const height = Math.max(1, Math.round(bounds.height * density));
      if (this.canvas.width === width && this.canvas.height === height) return;
      this.canvas.width = width;
      this.canvas.height = height;
      this.context.imageSmoothingQuality = "high";
      this.lastPaint = "";
    }

    showCanvas(visible) {
      this.media.classList.toggle("has-sequence", visible);
      this.canvas.setAttribute("aria-hidden", String(!visible));
      this.poster.setAttribute("aria-hidden", String(visible));
      if (!visible) this.lastPaint = "";
    }

    draw() {
      if (!this.bitmaps.size) return;
      let first = Math.floor(this.position);
      let second = Math.min(first + 1, FRAME_COUNT - 1);
      let fraction = this.position - first;

      if (!this.bitmaps.has(first) || !this.bitmaps.has(second) || first === second) {
        // During a fast jump, keep the closest decoded frame visible until the target arrives.
        first = [...this.bitmaps.keys()].reduce((near, index) =>
          Math.abs(index - this.position) < Math.abs(near - this.position) ? index : near);
        second = first;
        fraction = 0;
      }

      const paintKey = first + ":" + second + ":" + Math.round(fraction * 100);
      if (this.lastPaint === paintKey) return;
      this.lastPaint = paintKey;
      this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);

      // Add premultiplied weights so silhouettes interpolate without opaque trails.
      this.context.globalCompositeOperation = fraction > 0 ? "lighter" : "source-over";
      this.drawContained(this.bitmaps.get(first), 1 - fraction);
      if (fraction > 0) this.drawContained(this.bitmaps.get(second), fraction);
      this.context.globalCompositeOperation = "source-over";
      this.context.globalAlpha = 1;

      if (!this.media.classList.contains("has-sequence")) this.showCanvas(true);
    }

    drawContained(source, opacity) {
      const scale = Math.min(this.canvas.width / source.width, this.canvas.height / source.height);
      const width = source.width * scale;
      const height = source.height * scale;
      this.context.globalAlpha = opacity;
      this.context.drawImage(source, (this.canvas.width - width) / 2,
        (this.canvas.height - height) / 2, width, height);
    }
  }

  const track = document.querySelector(".story-track");
  const stage = document.querySelector(".story-stage");
  const canvas = document.querySelector("#tracker-canvas");
  const cards = [...document.querySelectorAll(".chapter")];
  const chapterLinks = [...document.querySelectorAll(".story-nav a")];
  const cue = document.querySelector(".scroll-cue");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const shortLandscape = matchMedia("(orientation: landscape) and (max-height: 510px)");
  let enabled = false;
  let animationRequest = 0;
  let currentChapter = -1;

  function requestPaint() {
    if (!animationRequest) animationRequest = requestAnimationFrame(paint);
  }

  const player = new FramePlayer(canvas, requestPaint);

  function paint() {
    animationRequest = 0;
    if (!enabled) return;

    const bounds = track.getBoundingClientRect();
    const travel = Math.max(1, bounds.height - stage.offsetHeight);
    const progress = clamp(-bounds.top / travel, 0, 1);
    const visible = bounds.bottom > 0 && bounds.top < window.innerHeight;
    stage.style.setProperty("--story-progress", progress.toFixed(4));

    let active = 0;
    CHAPTERS.forEach(({ start, end }, index) => {
      if (progress >= start) active = index;
      const entering = start === 0 ? 1 : smoothstep(start, start + 0.029, progress);
      const leaving = end === 1 ? 1 : 1 - smoothstep(end - 0.03, end, progress);
      const opacity = entering * leaving;
      cards[index].style.setProperty("--chapter-opacity", opacity.toFixed(3));
      cards[index].style.setProperty("--chapter-offset", (10 * (1 - opacity)).toFixed(1) + "px");
    });
    if (active !== currentChapter) {
      chapterLinks.forEach((link, index) => {
        if (index === active) link.setAttribute("aria-current", "location");
        else link.removeAttribute("aria-current");
      });
      currentChapter = active;
    }

    stage.style.setProperty("--cue-opacity", 1 - smoothstep(0.055, 0.145, progress));
    cue.hidden = progress >= 0.145;
    player.setPosition(progress * (FRAME_COUNT - 1), visible);
  }

  function resize() {
    player.resize();
    requestPaint();
  }

  function setMode() {
    enabled = !motion.matches && !shortLandscape.matches;
    document.documentElement.classList.toggle("is-scrolling", enabled);
    player.setEnabled(enabled);
    resize();
  }

  function goToChapter(hash, behavior) {
    if (!enabled) return false;
    const chapter = CHAPTERS.find((entry) => entry.hash === hash);
    if (!chapter) return false;

    const rect = track.getBoundingClientRect();
    const distance = Math.max(0, rect.height - stage.offsetHeight);
    window.scrollTo({ top: window.scrollY + rect.top + distance * chapter.jump, behavior });
    return true;
  }

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const link = event.target.closest('a[href^="#"]');
    const hash = link?.getAttribute("href");
    if (hash && goToChapter(hash, "smooth")) {
      event.preventDefault();
      if (location.hash !== hash) history.pushState(null, "", hash);
    }
  });

  window.addEventListener("hashchange", () => goToChapter(location.hash, "instant"));
  window.addEventListener("scroll", requestPaint, { passive: true });
  window.addEventListener("resize", resize, { passive: true });
  document.addEventListener("visibilitychange", requestPaint);
  motion.addEventListener("change", setMode);
  shortLandscape.addEventListener("change", setMode);
  new ResizeObserver(resize).observe(canvas.parentElement);

  setMode();
  if (location.hash) requestAnimationFrame(() => goToChapter(location.hash, "instant"));
})();



