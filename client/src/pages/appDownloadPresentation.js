export const DOWNLOAD_HERO_MOTION = Object.freeze({
  titleDuration: 860, titleStep: 68, subtitleStart: 510, subtitleDuration: 610, subtitleStep: 6,
  phoneStart: 780, imageWait: 900, lightDuration: 900,
});

const heroSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'grapheme' }) : null;

// Spaces do not take a beat. Group Latin runs so the app name wraps like ordinary text.
export function heroGlyphRuns(text, { start = 0, step = 0 } = {}) {
  let index = 0;
  const glyphs = heroSegmenter ? Array.from(heroSegmenter.segment(text), part => part.segment) : Array.from(text);
  const runs = [];
  let word;
  for (const glyph of glyphs) {
    if (/^\s+$/u.test(glyph)) { runs.push(glyph); word = undefined; continue; }
    const entry = { glyph, delay: start + index++ * step };
    if (/^[\p{Script=Latin}\p{N}]\p{M}*$/u.test(glyph)) {
      if (!word) { word = []; runs.push(word); }
      word.push(entry);
    } else {
      runs.push([entry]);
      word = undefined;
    }
  }
  return runs;
}

export function heroCopyTiming([first, second], subtitle) {
  const { titleDuration, titleStep, subtitleStart, subtitleDuration, subtitleStep } = DOWNLOAD_HERO_MOTION;
  const glyphCount = runs => runs.reduce((count, run) => count + (typeof run === 'string' ? 0 : run.length), 0);
  const firstRuns = heroGlyphRuns(first, { step: titleStep });
  const secondStart = glyphCount(firstRuns) * titleStep;
  const secondRuns = heroGlyphRuns(second, { start: secondStart, step: titleStep });
  const subtitleRuns = heroGlyphRuns(subtitle, { start: subtitleStart, step: subtitleStep });
  const titleEnd = titleDuration + Math.max(0, glyphCount(firstRuns) + glyphCount(secondRuns) - 1) * titleStep;
  const subtitleEnd = subtitleStart + subtitleDuration + Math.max(0, glyphCount(subtitleRuns) - 1) * subtitleStep;
  return { title: [firstRuns, secondRuns], subtitle: subtitleRuns, end: Math.max(titleEnd, subtitleEnd) };
}

// Only decoded images join the intro; a slow or failed image cannot block the page.
export function watchHeroImages(images, { signal, timeout = 900 } = {}) {
  if (!images.length || signal?.aborted) return Promise.resolve([]);
  return new Promise(resolve => {
    const decoded = images.map(() => false);
    const pending = new Set(images.keys());
    const cleanup = [];
    let done = false;
    const finish = cancelled => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      cleanup.forEach(remove => remove());
      resolve(cancelled ? [] : decoded);
    };
    const cancel = () => finish(true);
    const timer = setTimeout(() => finish(false), timeout);
    signal?.addEventListener('abort', cancel, { once: true });
    images.forEach((image, index) => {
      const settle = ready => {
        if (done || !pending.delete(index)) return;
        decoded[index] = ready;
        if (!pending.size) finish(false);
      };
      const loaded = () => settle(image.naturalWidth > 0);
      const failed = () => settle(false);
      if (image.complete && !image.naturalWidth) failed();
      else if (typeof image.decode === 'function') Promise.resolve().then(() => image.decode()).then(loaded, failed);
      else if (image.complete) loaded();
      else {
        image.addEventListener('load', loaded, { once: true });
        image.addEventListener('error', failed, { once: true });
        cleanup.push(() => {
          image.removeEventListener('load', loaded);
          image.removeEventListener('error', failed);
        });
      }
    });
  });
}

export function heroIntroVisible({ reduced, hidden, hash, top, bottom, headerBottom, viewportHeight }) {
  return !reduced && !hidden && (!hash || hash === '#top') && top < viewportHeight && bottom > headerBottom;
}

// Give scroll restoration a frame without relying on a frame arriving in an embedded preview.
export function scheduleHeroIntro(run, clock = window) {
  let pending = true;
  function cancel() {
    if (!pending) return;
    pending = false;
    clock.cancelAnimationFrame(frame);
    clock.clearTimeout(fallback);
  }
  function start() {
    if (!pending) return;
    cancel();
    run();
  }
  const frame = clock.requestAnimationFrame(start);
  const fallback = clock.setTimeout(start, 120);
  return cancel;
}

export function featureAtReadingLine(tops, headerBottom, viewportHeight) {
  const line = headerBottom + Math.max(0, viewportHeight - headerBottom) * 0.3;
  for (let index = tops.length - 1; index > 0; index--) {
    if (tops[index] <= line) return index;
  }
  return 0;
}

const EDGE_TOLERANCE = 2;

export function galleryEdges(current, visible, content) {
  const maximum = Math.max(0, content - visible);
  return { maximum, overflow: maximum > EDGE_TOLERANCE, start: current <= EDGE_TOLERANCE, end: current >= maximum - EDGE_TOLERANCE };
}

export function nextGalleryOffset(offsets, current, maximum, direction) {
  const positions = offsets.map(offset => Math.max(0, Math.min(offset, maximum)));
  if (direction > 0) return positions.find(offset => offset > current + EDGE_TOLERANCE) ?? maximum;
  for (let index = positions.length - 1; index >= 0; index--) {
    if (positions[index] < current - EDGE_TOLERANCE) return positions[index];
  }
  return 0;
}

export function adjacentGalleryId(ids, selected, direction) {
  const index = ids.indexOf(selected);
  return ids.length > 1 && index >= 0 ? ids[(index + direction + ids.length) % ids.length] : selected;
}
