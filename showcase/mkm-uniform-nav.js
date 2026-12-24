/* MKM Portfolio Universal Liquid-Glass 2D Draggable Menu Slider (25 Dec 2026)
 * Works safely across static HTML showcases, React/Vite SPAs, and interactive labs
 * without reparenting React-managed DOM nodes.
 */
(() => {
  if (window.__MKM_UNIFORM_NAV_LOADED__) return;
  window.__MKM_UNIFORM_NAV_LOADED__ = true;

  const ACTIVE_SELECTOR = [
    '.mkm-secnav-link.is-active',
    '.mkm-secnav-link[aria-current="location"]',
    '.mkm-secnav-link[aria-current="page"]',
    '.mkm-secnav-link[aria-selected="true"]',
    '.mkm-secnav-link.active'
  ].join(', ');

  function findNavTrack() {
    let track = document.querySelector('.mkm-secnav-track');
    if (track) return track;

    // Pattern B: .mkm-secnav-inner containing direct links/buttons without .mkm-secnav-track
    const secnavInner = document.querySelector('.mkm-secnav-inner');
    if (secnavInner) {
      const items = [...secnavInner.querySelectorAll('a, button')];
      if (items.length >= 2) {
        secnavInner.classList.add('mkm-secnav-track');
        items.forEach((el) => el.classList.add('mkm-secnav-link'));
        return secnavInner;
      }
    }

    // Pattern C: Lab custom tab/section nav (e.g., nav.tabnav, .sh-tabs, .tab-bar, .view-tabs, .module-tabs, .section-nav)
    const candidates = [
      'nav.tabnav',
      '.tabnav',
      'nav.sh-tabs',
      '.sh-tabs',
      'nav.tab-bar',
      '.tab-bar',
      'nav.view-tabs',
      '.view-tabs',
      'nav.module-tabs',
      '.module-tabs',
      'nav.section-nav',
      '.section-nav',
      'nav.tabs',
      'nav.nav-tabs',
      'nav.view-nav',
      'nav.sh-tracks',
      'header.mkm-topbar nav'
    ];
    for (const sel of candidates) {
      const nav = document.querySelector(sel);
      if (!nav || nav.closest('.mkm-topbar-inner')) continue;
      const items = [...nav.querySelectorAll(':scope > a, :scope > button, :scope > [role="tab"]')];
      if (items.length < 2) continue;

      const row = nav.closest('.tabnav-row, .nav-row');
      if (row && !row.closest('.mkm-topbar')) {
        row.classList.add('mkm-adopted-nav-row', 'mkm-secnav');
      } else if (!nav.closest('.mkm-secnav')) {
        nav.parentElement?.classList.add('mkm-secnav-inner');
      }

      nav.classList.add('mkm-secnav-track');
      items.forEach((el) => el.classList.add('mkm-secnav-link'));
      return nav;
    }

    return null;
  }

  function mountLiquidSlider(track) {
    if (!track || track.dataset.mkmLiquidMounted === '1') return;
    track.dataset.mkmLiquidMounted = '1';

    let slider = track.querySelector(':scope > .mkm-secnav-slider');
    // Page ships its own slider + native drag handlers (section-nav.js / mkm-secnav.js): do not double-bind.
    const nativeBound = slider && (track.classList.contains('has-slider') || slider.style.getPropertyValue('--slider-x'));
    if (nativeBound) { track.dataset.mkmLiquidMounted = 'native'; return; }
    if (!slider) {
      slider = document.createElement('span');
      slider.className = 'mkm-secnav-slider';
      slider.setAttribute('aria-hidden', 'true');
      track.appendChild(slider);
    }

    const getPills = () => [...track.querySelectorAll('.mkm-secnav-link')];
    // Ensure all interactive children have .mkm-secnav-link
    [...track.querySelectorAll('a, button')].forEach((el) => {
      if (!el.classList.contains('mkm-secnav-link')) el.classList.add('mkm-secnav-link');
    });

    let gesture = null;
    let suppressClick = false;
    let rafId = 0;

    function getActivePill() {
      if (gesture?.preview) return gesture.preview;
      return track.querySelector(ACTIVE_SELECTOR) || getPills()[0] || null;
    }

    function positionSlider() {
      rafId = 0;
      const active = getActivePill();
      if (!active) return;

      // Use getBoundingClientRect relative to track so nested [role="tablist"] or wrappers align to exact 0px
      const trackRect = track.getBoundingClientRect();
      const pillRect = active.getBoundingClientRect();
      if (!pillRect.width || !pillRect.height) return;

      const x = Math.round((pillRect.left - trackRect.left + track.scrollLeft) * 10) / 10;
      const y = Math.round((pillRect.top - trackRect.top + track.scrollTop) * 10) / 10;

      // Clear any legacy inline transform from older secnav.js scripts
      if (slider.style.transform) slider.style.removeProperty('transform');
      slider.style.width = `${Math.round(pillRect.width * 10) / 10}px`;
      slider.style.height = `${Math.round(pillRect.height * 10) / 10}px`;
      slider.style.setProperty('--slider-x', `${x}px`);
      slider.style.setProperty('--slider-y', `${y}px`);
      track.classList.add('has-slider');
    }

    function schedulePosition() {
      if (!rafId) rafId = requestAnimationFrame(positionSlider);
    }

    function pillAt(clientX, clientY) {
      const hit = document.elementFromPoint(clientX, clientY)?.closest('.mkm-secnav-link');
      if (hit && track.contains(hit)) return hit;
      let nearest = null;
      let shortest = Infinity;
      for (const pill of getPills()) {
        const rect = pill.getBoundingClientRect();
        const dist = Math.hypot(
          clientX - (rect.left + rect.width / 2),
          clientY - (rect.top + rect.height / 2)
        );
        if (dist < shortest) {
          shortest = dist;
          nearest = pill;
        }
      }
      return nearest;
    }

    function startDrag(event) {
      if (!event.isPrimary || event.button !== 0 || gesture) return;
      suppressClick = false;
      const pill = event.target.closest('.mkm-secnav-link');
      if (!pill) return;
      try { pill.setPointerCapture(event.pointerId); } catch {}
      gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, preview: null };
    }

    function onDrag(event) {
      if (!gesture || event.pointerId !== gesture.id) return;
      if (!gesture.preview) {
        if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) <= 6) return;
        try { track.setPointerCapture(event.pointerId); } catch {}
        track.classList.add('is-dragging');
      }
      const next = pillAt(event.clientX, event.clientY);
      if (next && next !== gesture.preview) {
        gesture.preview = next;
        positionSlider();
      }
    }

    function endDrag(event) {
      if (!gesture || event.pointerId !== gesture.id) return;
      if (event.type === 'lostpointercapture' && gesture.preview && event.target !== track) return;
      const target = gesture.preview;
      const wasDragging = Boolean(target);
      gesture = null;
      track.classList.remove('is-dragging');
      if (!wasDragging) return;
      suppressClick = true;
      if (event.type === 'pointerup' && target) {
        target.click();
      }
      schedulePosition();
    }

    function preventDragClick(event) {
      if (!suppressClick || !event.detail) return;
      suppressClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    function preventNativeDrag(event) {
      if (event.target.closest('.mkm-secnav-link')) event.preventDefault();
    }

    // Only attach drag handlers if page didn't already mount native is-dragging handlers
    track.addEventListener('pointerdown', startDrag);
    track.addEventListener('pointermove', onDrag);
    track.addEventListener('pointerup', endDrag);
    track.addEventListener('pointercancel', endDrag);
    track.addEventListener('lostpointercapture', endDrag);
    track.addEventListener('dragstart', preventNativeDrag);
    track.addEventListener('click', preventDragClick, true);

    // Observe active state changes, style overwrites from legacy secnav.js, and resizes
    const mo = new MutationObserver(schedulePosition);
    mo.observe(track, {
      subtree: true,
      attributes: true,
      childList: true,
      attributeFilter: ['class', 'aria-current', 'aria-selected', 'style']
    });

    const ro = new ResizeObserver(schedulePosition);
    ro.observe(track);
    getPills().forEach((p) => ro.observe(p));

    window.addEventListener('resize', schedulePosition, { passive: true });
    window.addEventListener('scroll', schedulePosition, { passive: true });
    window.addEventListener('hashchange', schedulePosition);
    document.fonts?.ready.then(schedulePosition);

    // Initial alignment + post-hydration settle
    positionSlider();
    setTimeout(positionSlider, 120);
    setTimeout(positionSlider, 450);
  }

  function tryMount() {
    const track = findNavTrack();
    if (track) {
      mountLiquidSlider(track);
      return true;
    }
    return false;
  }

  function boot() {
    // Let page-native section-nav scripts initialise first so we never double-bind drag handlers.
    if (document.readyState !== 'complete') {
      window.addEventListener('load', () => setTimeout(boot, 200), { once: true });
      return;
    }
    if (tryMount()) return;
    const bodyObserver = new MutationObserver(() => {
      if (tryMount()) bodyObserver.disconnect();
    });
    bodyObserver.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => bodyObserver.disconnect(), 10000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
