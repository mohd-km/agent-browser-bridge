(() => {
  const row = document.querySelector('.mkm-secnav-inner');
  const track = row.querySelector('.mkm-secnav-track');
  const slider = track.querySelector('.mkm-secnav-slider');
  const links = [...track.querySelectorAll('.mkm-secnav-link')];
  const sections = links.map(link => document.getElementById(link.hash.slice(1)));
  const header = document.querySelector('.mkm-topbar');
  let activeIndex = -1;
  let observer;
  let wasAtEnd = false;

  function setActive(index) {
    const link = links[index];
    if (activeIndex !== index) {
      if (activeIndex >= 0) {
        links[activeIndex].classList.remove('is-active');
        links[activeIndex].removeAttribute('aria-current');
      }

      link.classList.add('is-active');
      link.setAttribute('aria-current', 'location');
      activeIndex = index;
    }

    slider.style.width = `${link.offsetWidth}px`;
    slider.style.transform = `translateX(${link.offsetLeft - 4}px)`;
    slider.style.opacity = '1';
    track.classList.add('has-slider');

    const visible = row.getBoundingClientRect();
    const pill = link.getBoundingClientRect();
    if (pill.left < visible.left) row.scrollLeft += pill.left - visible.left - 16;
    if (pill.right > visible.right) row.scrollLeft += pill.right - visible.right + 16;
  }

  function activationLine() {
    return Math.max(116, header.offsetHeight + 12);
  }

  function atPageEnd() {
    const page = document.scrollingElement;
    // The final section can be shorter than the viewport.
    return page.scrollTop > 0 && page.scrollTop + page.clientHeight >= page.scrollHeight - 2;
  }

  function updateActive() {
    const line = activationLine();
    let index = 0;
    for (const [position, section] of sections.entries()) {
      if (section.getBoundingClientRect().top > line) break;
      index = position;
    }

    wasAtEnd = atPageEnd();
    setActive(wasAtEnd ? sections.length - 1 : index);
  }

  function updateHeaderOffset() {
    const extra = Math.max(0, header.offsetHeight + 8 - 112);
    document.documentElement.style.setProperty('--mkm-secnav-extra-offset', `${extra}px`);
  }

  function observeSections() {
    updateHeaderOffset();
    observer?.disconnect();
    const line = Math.min(activationLine(), window.innerHeight - 2);
    observer = new IntersectionObserver(updateActive, {
      rootMargin: `-${line - 1}px 0px -${window.innerHeight - line - 1}px 0px`,
    });
    sections.forEach(section => observer.observe(section));
    updateActive();
  }

  links.forEach((link, index) => link.addEventListener('click', () => setActive(index)));
  document.addEventListener('scrollend', updateActive);
  window.addEventListener('pageshow', updateActive);
  if ('ResizeObserver' in window) {
    const resizeObserver = new ResizeObserver(() => {
      if (activeIndex >= 0) setActive(activeIndex);
    });
    links.forEach(link => resizeObserver.observe(link));
  }

  if ('IntersectionObserver' in window) {
    if ('ResizeObserver' in window) {
      new ResizeObserver(observeSections).observe(header);
    }
    window.addEventListener('resize', observeSections);
    document.addEventListener('scroll', () => {
      if (atPageEnd() !== wasAtEnd) updateActive();
    }, { passive: true });
    observeSections();
  } else {
    updateHeaderOffset();
    window.addEventListener('resize', () => {
      updateHeaderOffset();
      updateActive();
    });
    document.addEventListener('scroll', updateActive, { passive: true });
    updateActive();
  }
})();

// Keep section links shareable while leaving in-page navigation out of history.
document.addEventListener('click', event => {
  const link = event.target.closest('.mkm-secnav a[href^="#"], .hero a[href^="#"], a[href="#prototype"]');
  if (!link || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const section = document.getElementById(link.hash.slice(1));
  if (!section) return;
  event.preventDefault();
  if (location.hash) history.replaceState(history.state, '', location.pathname + location.search);
  section.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
});
