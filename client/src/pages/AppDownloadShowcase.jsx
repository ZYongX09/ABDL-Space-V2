import { Fragment, useEffect, useRef, useState } from 'react';
import {
  DOWNLOAD_HERO_MOTION, adjacentGalleryId, featureAtReadingLine, galleryEdges,
  heroIntroVisible, nextGalleryOffset, scheduleHeroIntro, watchHeroImages,
} from './appDownloadPresentation.js';

const HERO_POSITIONS = ['center', 'left', 'right'];
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';
const DESKTOP_FEATURES = '(min-width: 761px) and (min-height: 640px)';
const EMPTY_EDGES = { overflow: false, start: true, end: true };
const number = value => String(value).padStart(2, '0');

export function Icon({ name, brand = false }) {
  return <i className={`fa-${brand ? 'brands' : 'solid'} fa-${name}`} aria-hidden="true" />;
}

function ScreenImage({ feature, image, decorative = false, loading, onError }) {
  return <img src={image.url} width={image.width} height={image.height} alt={decorative ? '' : feature.alt}
    loading={loading} decoding="async" onError={onError} />;
}

function Phone({ feature, image, decorative = false, loading }) {
  const [failedSource, setFailedSource] = useState(null);
  if (failedSource === image.url) return null;
  // 外扩边框不占布局，机身与截图同比例。
  return <span className="adl-phone" style={{ aspectRatio: `${image.width} / ${image.height}` }}>
    <ScreenImage key={image.url} feature={feature} image={image} decorative={decorative} loading={loading}
      onError={() => setFailedSource(image.url)} />
  </span>;
}

function HeroLine({ runs }) {
  return <>{runs.map((run, index) => typeof run === 'string'
    ? <Fragment key={index}>{run}</Fragment>
    : <span className={`adl-hero-word${run.length > 1 ? ' adl-hero-word-group' : ''}`} key={index}>
      {run.map(({ glyph, delay }, i) => <span className="adl-hero-glyph" style={{ '--adl-glyph-delay': `${delay}ms` }} key={i}>{glyph}</span>)}
    </span>)}</>;
}

export function HeroCopy({ title, subtitle, timing, children }) {
  return <div className="adl-hero-copy">
    <h1 id="adl-title" aria-label={title.join(' ')}>
      <span aria-hidden="true"><HeroLine runs={timing.title[0]} /><br /><HeroLine runs={timing.title[1]} /></span>
    </h1>
    <p className="adl-intro">
      <span className="adl-hero-screen-reader">{subtitle}</span>
      <span aria-hidden="true"><HeroLine runs={timing.subtitle} /></span>
    </p>
    {children}
  </div>;
}

function pause(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    function finish() {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    const timer = window.setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

export function HeroScreenshots({ features, images, header, theme, copyEnd }) {
  const stage = useRef(null);
  const spent = useRef(false);
  const present = features.filter(feature => images[feature.id]);
  const sources = JSON.stringify(present.map(({ id }) => [id, images[id].url]));

  useEffect(() => {
    const element = stage.current;
    const hero = element?.closest('.adl-hero');
    if (!element || !hero || spent.current) return;
    const motion = window.matchMedia(REDUCED_MOTION);
    const scheme = window.matchMedia('(prefers-color-scheme: light)');
    const eligible = () => {
      const { top, bottom } = hero.getBoundingClientRect();
      return heroIntroVisible({ reduced: motion.matches, hidden: document.hidden, hash: window.location.hash,
        top, bottom, headerBottom: header.current?.getBoundingClientRect().bottom ?? 0, viewportHeight: window.innerHeight });
    };
    const controller = new AbortController();
    const { signal } = controller;
    let cancelStart;
    function clear() {
      controller.abort();
      cancelStart?.();
      delete hero.dataset.textEnter;
      delete element.dataset.lightEnter;
      element.querySelectorAll('[data-enter]').forEach(phone => phone.removeAttribute('data-enter'));
    }
    function finish() { spent.current = true; clear(); }
    const check = () => { if (!eligible()) finish(); };
    window.addEventListener('scroll', check, { passive: true, signal });
    window.addEventListener('resize', check, { signal });
    window.addEventListener('hashchange', check, { signal });
    document.addEventListener('visibilitychange', check, { signal });
    motion.addEventListener('change', check, { signal });
    if (theme === 'system') scheme.addEventListener('change', finish, { signal });

    cancelStart = scheduleHeroIntro(() => {
      if (!eligible()) { finish(); return; }
      spent.current = true;
      hero.dataset.textEnter = '';
      const photos = Array.from(element.querySelectorAll('img'));
      void (async () => {
        const phones = photos.length ? (async () => {
          const [ready] = await Promise.all([
            watchHeroImages(photos, { signal, timeout: DOWNLOAD_HERO_MOTION.imageWait }),
            pause(DOWNLOAD_HERO_MOTION.phoneStart, signal),
          ]);
          if (signal.aborted || !eligible() || !ready.some(Boolean)) return;
          ready.forEach((ok, index) => {
            const phone = photos[index].closest('[data-hero-position]');
            if (ok && phone && element.contains(phone)) phone.dataset.enter = '';
          });
          element.dataset.lightEnter = '';
          await pause(DOWNLOAD_HERO_MOTION.lightDuration, signal);
        })() : null;
        await Promise.all([pause(copyEnd, signal), phones]);
        if (!signal.aborted) finish();
      })();
    });
    return clear;
  }, [sources, header, theme, copyEnd]);

  return <div ref={stage} className="adl-hero-stage" data-empty={!present.length || undefined} aria-hidden="true">
    {present.map((feature, index) => {
      const image = images[feature.id];
      const position = HERO_POSITIONS[index];
      return <div className={`adl-hero-phone adl-hero-phone-${position}`} key={position} data-hero-position={position}
        style={{ '--adl-phone-ratio': image.width / image.height }}>
        <Phone feature={feature} image={image} decorative />
      </div>;
    })}
  </div>;
}

export function FeatureShowcase({ features, images, header }) {
  const [active, setActive] = useState(0);
  const section = useRef(null);
  const articles = useRef([]);
  const feature = features[active];
  const image = images[feature.id];
  const hasImages = features.some(({ id }) => images[id]);

  useEffect(() => {
    if (!hasImages) return;
    const desktop = window.matchMedia(DESKTOP_FEATURES);
    const element = section.current;
    let frame = 0;
    function sync() {
      if (!desktop.matches || frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const viewport = window.innerHeight;
        const headerBottom = header.current?.getBoundingClientRect().bottom ?? 0;
        if (!desktop.matches || viewport <= headerBottom) return;
        const bounds = element.getBoundingClientRect();
        if (bounds.top >= viewport || bounds.bottom <= headerBottom) return;
        setActive(featureAtReadingLine(articles.current.map(article => article?.getBoundingClientRect().top ?? Infinity), headerBottom, viewport));
      });
    }
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null;
    observer?.observe(element);
    if (header.current) observer?.observe(header.current);
    window.addEventListener('scroll', sync, { passive: true });
    window.addEventListener('resize', sync);
    desktop.addEventListener('change', sync);
    sync();
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
      desktop.removeEventListener('change', sync);
      observer?.disconnect();
    };
  }, [hasImages, header]);

  return (
    <section ref={section} className={`adl-wrap adl-features${hasImages ? '' : ' adl-features-text'}`} id="features" aria-label="功能">
      <div className="adl-feature-copy">
        {features.map((entry, index) => (
          <article id={`feature-${entry.id}`} data-tone={entry.tone} data-active={index === active || undefined}
            ref={element => { articles.current[index] = element; }} key={entry.id}>
            <div className="adl-feature-text">
              <p className="adl-kicker"><span>{number(index + 1)}</span>{entry.name}</p>
              <h2>{entry.title}</h2>
              <p className="adl-section-description">{entry.description}</p>
              <dl className="adl-feature-facts">
                {entry.facts.map(([term, detail]) => <div key={term}><dt>{term}</dt><dd>{detail}</dd></div>)}
              </dl>
            </div>
            {images[entry.id] && <div className="adl-feature-mobile" style={{ '--adl-phone-ratio': images[entry.id].width / images[entry.id].height }}>
              <Phone feature={entry} image={images[entry.id]} loading="lazy" />
            </div>}
          </article>
        ))}
      </div>
      {hasImages && <div className="adl-feature-stage" data-tone={feature.tone}>
        {features.map(entry => <div className="adl-feature-wash" key={entry.id} data-tone={entry.tone}
          data-current={entry.id === feature.id || undefined} aria-hidden="true" />)}
        <div className="adl-feature-art">
          {image && <div className="adl-feature-preview" key={feature.id} style={{ '--adl-phone-ratio': image.width / image.height }}>
            <Phone feature={feature} image={image} loading="lazy" />
          </div>}
        </div>
        <p className="adl-feature-index"><b>{number(active + 1)}</b> / {number(features.length)}&nbsp; {feature.name}</p>
        <nav className="adl-feature-nav" aria-label="功能章节">
          {features.map((entry, index) => (
            <a key={entry.id} href={`#feature-${entry.id}`} aria-label={entry.name} title={entry.name}
              aria-current={index === active ? 'location' : undefined}><span /></a>
          ))}
        </nav>
      </div>}
    </section>
  );
}

export function ScreenshotGallery({ features, images }) {
  const gallery = features.filter(({ id }) => images[id]);
  const count = gallery.length;
  const heading = useRef(null);
  const rail = useRef(null);
  const track = useRef(null);
  const controls = useRef(null);
  const dialog = useRef(null);
  const opener = useRef(null);
  const [selected, setSelected] = useState(null);
  const [edges, setEdges] = useState(EMPTY_EDGES);
  const selectedFeature = gallery.find(({ id }) => id === selected);
  const selectedImage = selectedFeature ? images[selected] : null;

  useEffect(() => {
    const element = rail.current;
    if (!element) { setEdges(EMPTY_EDGES); return; }
    function sync() {
      const { overflow, start, end } = galleryEdges(element.scrollLeft, element.clientWidth, element.scrollWidth);
      const canScroll = count > 1 && overflow;
      if (!canScroll && controls.current?.contains(document.activeElement)) heading.current?.focus({ preventScroll: true });
      setEdges(previous => previous.overflow === canScroll && previous.start === start && previous.end === end ? previous : { overflow: canScroll, start, end });
    }
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null;
    observer?.observe(element);
    observer?.observe(track.current);
    element.addEventListener('scroll', sync, { passive: true });
    element.addEventListener('load', sync, true);
    window.addEventListener('resize', sync);
    sync();
    // Recheck after initial layout even if an embedded browser defers resize observations.
    const layoutTimer = window.setTimeout(sync, 180);
    return () => {
      window.clearTimeout(layoutTimer);
      observer?.disconnect();
      element.removeEventListener('scroll', sync);
      element.removeEventListener('load', sync, true);
      window.removeEventListener('resize', sync);
    };
  }, [count]);

  useEffect(() => {
    if (selected && !selectedFeature && dialog.current?.open) dialog.current.close();
  }, [selected, selectedFeature]);

  function moveRail(direction) {
    const element = rail.current;
    if (!element) return;
    const left = element.getBoundingClientRect().left;
    const padding = parseFloat(getComputedStyle(element).scrollPaddingLeft) || 0;
    const current = element.scrollLeft;
    const { maximum, start, end } = galleryEdges(current, element.clientWidth, element.scrollWidth);
    if (direction < 0 ? start : end) return;
    const offsets = Array.from(track.current.children, card => card.getBoundingClientRect().left - left + current - padding);
    element.scrollTo({ left: nextGalleryOffset(offsets, current, maximum, direction) });
  }

  function open(feature, event) {
    opener.current = event.currentTarget;
    setSelected(feature.id);
    dialog.current.showModal();
  }

  function close() {
    setSelected(null);
    const target = opener.current?.isConnected ? opener.current : heading.current;
    target?.focus({ preventScroll: true });
    opener.current = null;
  }

  function step(direction) {
    setSelected(previous => adjacentGalleryId(gallery.map(({ id }) => id), previous, direction));
  }

  function onDialogKey(event) {
    if (count < 2 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    step(event.key === 'ArrowLeft' ? -1 : 1);
  }

  return (
    <section className="adl-section adl-gallery" id="screenshots" aria-labelledby="adl-gallery-title">
      <div className="adl-wrap">
        <div className="adl-section-heading adl-gallery-heading">
          <div><p className="adl-kicker">界面</p><h2 id="adl-gallery-title" ref={heading} tabIndex={-1}>打开 App，会看到什么？</h2></div>
          <div className="adl-gallery-actions" ref={controls} hidden={!edges.overflow}>
            <button type="button" aria-label="向左浏览截图" aria-controls="adl-gallery-rail" aria-disabled={edges.start} onClick={() => moveRail(-1)}><Icon name="arrow-left" /></button>
            <button type="button" aria-label="向右浏览截图" aria-controls="adl-gallery-rail" aria-disabled={edges.end} onClick={() => moveRail(1)}><Icon name="arrow-right" /></button>
          </div>
        </div>
        {count ? (
          <div className="adl-gallery-rail" id="adl-gallery-rail" ref={rail}>
            <div className="adl-gallery-track" ref={track}>
              {gallery.map(feature => <button type="button" key={feature.id} className="adl-gallery-card" data-tone={feature.tone}
                aria-label={`放大：${feature.name}`} onClick={event => open(feature, event)}>
                <Phone feature={feature} image={images[feature.id]} decorative loading="lazy" /><b>{feature.name}</b>
              </button>)}
            </div>
          </div>
        ) : (
          <div className="adl-gallery-empty" role="status"><Icon name="images" /><p>暂无可展示的实机截图。</p></div>
        )}
        <dialog className="adl-lightbox" ref={dialog} aria-label="实机截图" onClose={close} onKeyDown={onDialogKey}>
          <div className="adl-lightbox-heading">
            <p aria-live="polite">{selectedFeature?.name}</p>
            <form method="dialog"><button type="submit" aria-label="关闭截图" autoFocus><Icon name="xmark" /></button></form>
          </div>
          {selectedImage && <ScreenImage key={selectedImage.url} feature={selectedFeature} image={selectedImage} />}
          {selectedFeature && count > 1 && <div className="adl-lightbox-actions">
            <button type="button" aria-label="上一张截图" onClick={() => step(-1)}><Icon name="chevron-left" /></button>
            <span aria-label="截图进度">{gallery.indexOf(selectedFeature) + 1} / {count}</span>
            <button type="button" aria-label="下一张截图" onClick={() => step(1)}><Icon name="chevron-right" /></button>
          </div>}
        </dialog>
      </div>
    </section>
  );
}
