(() => {
  function connectSectionNav(header, onTabSelect) {
    const track = header.querySelector('.mkm-secnav-track');
    const slider = track.querySelector('.mkm-secnav-slider');
    const controls = [...track.querySelectorAll('.mkm-secnav-link')];
    const tabs = controls.filter(control => control.matches('[role="tab"]'));
    const sections = controls.filter(control => control.hash).map(control => ({
      control,
      target: document.getElementById(control.hash.slice(1)),
    })).filter(item => item.target);
    const root = document.documentElement;
    const scroller = document.scrollingElement;
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    const events = new AbortController();
    const options = { signal: events.signal };
    let active;
    let drag;
    let frame;
    let destination;
    let suppressClick = false;

    function position(control) {
      const pill = control.getBoundingClientRect();
      const bounds = track.getBoundingClientRect();
      slider.style.width = `${pill.width}px`;
      slider.style.height = `${pill.height}px`;
      slider.style.setProperty('--slider-x', `${pill.left - bounds.left - track.clientLeft}px`);
      slider.style.setProperty('--slider-y', `${pill.top - bounds.top - track.clientTop}px`);
      track.classList.add('has-slider');
    }

    function highlight(control) {
      if (!control) return;
      if (active !== control) {
        active?.classList.remove('is-active');
        active?.removeAttribute('aria-current');
        control.classList.add('is-active');
        control.setAttribute('aria-current', 'location');
        active = control;
      }
      if (!drag?.moved) position(control);
    }

    function update() {
      frame = undefined;
      const clearance = Math.max(112, Math.ceil(header.getBoundingClientRect().height) + 8);
      root.style.setProperty('--mkm-secnav-extra-offset', `${clearance - 112}px`);
      const atBottom = scroller.scrollTop > 0 &&
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 2;
      const section = atBottom ? sections.at(-1) :
        sections.findLast(({ target }) => target.getBoundingClientRect().top <= clearance + 2);
      const selected = tabs.find(tab => tab.getAttribute('aria-selected') === 'true');
      highlight(destination ?? section?.control ?? selected ?? controls[0]);
    }

    function scheduleUpdate() {
      frame ??= requestAnimationFrame(update);
    }

    function selectTab(tab) {
      if (onTabSelect) onTabSelect(tabs.indexOf(tab));
      else {
        for (const candidate of tabs) {
          const selected = candidate === tab;
          candidate.setAttribute('aria-selected', String(selected));
          candidate.tabIndex = selected ? 0 : -1;
          document.getElementById(candidate.getAttribute('aria-controls')).hidden = !selected;
        }
      }
    }

    function activate(control) {
      const section = sections.find(item => item.control === control);
      if (!section && !tabs.includes(control)) return;
      if (location.hash) history.replaceState(history.state, '', location.pathname + location.search);
      if (!section) selectTab(control);
      const target = section?.target ?? document.getElementById(control.getAttribute('aria-controls'));
      destination = control;
      highlight(control);
      // React must apply the selected panel before asking the browser to scroll to it.
      requestAnimationFrame(() => target?.scrollIntoView({
        behavior: reducedMotion.matches ? 'instant' : 'smooth',
      }));
    }

    track.addEventListener('click', event => {
      const control = event.target.closest('.mkm-secnav-link');
      if (!control || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (!suppressClick) activate(control);
    }, options);

    const tablist = track.querySelector('[role="tablist"]');
    tablist?.addEventListener('keydown', event => {
      const current = tabs.indexOf(event.target);
      if (current < 0) return;
      const index = {
        ArrowRight: (current + 1) % tabs.length,
        ArrowLeft: (current + tabs.length - 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      }[event.key];
      if (index === undefined) return;
      event.preventDefault();
      activate(tabs[index]);
      tabs[index].focus({ preventScroll: true });
    }, options);

    function pickControl(event) {
      let closest;
      let distance = Infinity;
      for (const control of controls) {
        const pill = control.getBoundingClientRect();
        const x = Math.max(pill.left - event.clientX, 0, event.clientX - pill.right);
        const y = Math.max(pill.top - event.clientY, 0, event.clientY - pill.bottom);
        const score = Math.hypot(x, y);
        if (score < distance) {
          closest = control;
          distance = score;
        }
      }
      return closest;
    }

    track.addEventListener('pointerdown', event => {
      suppressClick = false;
      if (!event.isPrimary || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
    }, options);

    track.addEventListener('pointermove', event => {
      if (drag?.id !== event.pointerId) return;
      if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
      if (!drag.moved) {
        drag.moved = true;
        track.setPointerCapture(event.pointerId);
        track.classList.add('is-dragging');
      }
      position(pickControl(event));
    }, options);

    function finishDrag(event) {
      if (drag?.id !== event.pointerId) return;
      const { moved } = drag;
      drag = undefined;
      track.classList.remove('is-dragging');
      if (!moved) return;
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 0);
      if (event.type === 'pointerup') activate(pickControl(event));
      else if (active) position(active);
    }

    window.addEventListener('pointerup', finishDrag, options);
    track.addEventListener('pointercancel', finishDrag, options);
    track.addEventListener('lostpointercapture', event => {
      if (event.target === track) finishDrag(event);
    }, options);
    track.addEventListener('dragstart', event => event.preventDefault(), options);
    document.addEventListener('scrollend', scheduleUpdate, options);
    window.addEventListener('scroll', scheduleUpdate, { ...options, passive: true });
    window.addEventListener('resize', scheduleUpdate, options);
    window.addEventListener('hashchange', scheduleUpdate, options);
    window.addEventListener('pageshow', scheduleUpdate, options);
    function resumeScrollTracking() {
      destination = undefined;
      scheduleUpdate();
    }
    window.addEventListener('wheel', resumeScrollTracking, { ...options, passive: true });
    window.addEventListener('touchstart', event => {
      if (!track.contains(event.target)) resumeScrollTracking();
    }, { ...options, passive: true });
    window.addEventListener('keydown', event => {
      if (!event.defaultPrevented && ['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)) {
        resumeScrollTracking();
      }
    }, options);
    document.addEventListener('scrollend', () => {
      // Keep an explicitly selected destination when several sections share the page end.
      if (scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 2) {
        destination = undefined;
        scheduleUpdate();
      }
    }, options);
    const resize = new ResizeObserver(scheduleUpdate);
    [header, track, ...controls].forEach(element => resize.observe(element));
    document.fonts.ready.then(() => {
      if (!events.signal.aborted) scheduleUpdate();
    });
    update();

    return () => {
      events.abort();
      resize.disconnect();
      cancelAnimationFrame(frame);
    };
  }

  connectSectionNav(document.querySelector('.mkm-topbar'));
})();

// Keep section links shareable while leaving in-page navigation out of history.
document.addEventListener('click', event => {
  const link = event.target.closest('.hero a[href^="#"], a[href="#prototype"]');
  if (!link || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const section = document.getElementById(link.hash.slice(1));
  if (!section) return;
  event.preventDefault();
  if (location.hash) history.replaceState(history.state, '', location.pathname + location.search);
  section.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
});
