(function () {
  'use strict';
  var html = document.documentElement;
  var still = html.classList.contains('still');
  var slides = [].slice.call(document.querySelectorAll('main > section'));

  /* Count-up: 0 to the number, once, when its slide arrives. */
  function countUp(el) {
    var to = +el.getAttribute('data-count'), suf = el.getAttribute('data-suffix') || '';
    if (still || !to) return;
    var t0 = null, dur = 2600;
    el.textContent = '0';
    function step(t) {
      if (t0 === null) t0 = t;
      var k = Math.min(1, (t - t0) / dur);
      el.textContent = Math.round(to * k) + (k < 1 ? '' : suf);
      if (k < 1) requestAnimationFrame(step);
    }
    setTimeout(function () { requestAnimationFrame(step); }, 500);
  }

  /* A slide plays its entrance once, when it comes into view. */
  function enter(s) {
    if (s.classList.contains('in')) return;
    s.classList.add('in');
    [].forEach.call(s.querySelectorAll('[data-count]'), countUp);
    if (s.id === 'ulanish') wire();
  }
  if (still || !('IntersectionObserver' in window)) slides.forEach(enter);
  else {
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) { enter(e.target); io.unobserve(e.target); } });
    }, { rootMargin: '0px 0px -28% 0px' });
    slides.forEach(function (s) { io.observe(s); });
  }

  /* The four lanes: from each box, through its protocol, into Voli. Drawn between the real boxes, so they fit any screen. */
  var lanes = document.querySelector('.lanes'), wires = lanes && lanes.querySelector('.wires');
  var NS = 'http://www.w3.org/2000/svg';
  function wire() {
    if (!lanes || getComputedStyle(wires).display === 'none') return;
    var box = lanes.getBoundingClientRect(), core = lanes.querySelector('[data-core]').getBoundingClientRect();
    if (!box.width) return;
    var cx = core.left - box.left, cy = core.top + core.height / 2 - box.top, sw = Math.max(2, core.width / 60);
    wires.setAttribute('viewBox', '0 0 ' + box.width + ' ' + box.height);
    wires.style.setProperty('--sw', sw + 'px');
    while (wires.firstChild) wires.removeChild(wires.firstChild);
    var ns = lanes.querySelectorAll('[data-n]'), ps = lanes.querySelectorAll('[data-p]');
    [].forEach.call(ns, function (n, i) {
      var r = n.getBoundingClientRect(), q = ps[i].getBoundingClientRect();
      var x0 = r.right - box.left, y = r.top + r.height / 2 - box.top, x1 = q.right - box.left;
      var ty = cy + (i - (ns.length - 1) / 2) * core.height * .16, m = (x1 + cx) / 2;
      var d = 'M' + x0 + ' ' + y + ' H' + x1 + ' C' + m + ' ' + y + ' ' + m + ' ' + ty + ' ' + (cx + 4) + ' ' + ty;
      var p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d);
      wires.appendChild(p);
      if (still) return;
      var c = document.createElementNS(NS, 'circle');
      c.setAttribute('r', 2.2 * sw);
      var a = document.createElementNS(NS, 'animateMotion');
      a.setAttribute('dur', '2.2s'); a.setAttribute('repeatCount', 'indefinite'); a.setAttribute('path', d);
      a.setAttribute('begin', (i * .4) + 's');
      c.appendChild(a);
      wires.appendChild(c);
    });
  }
  function rewire() { var s = document.getElementById('ulanish'); if (s && s.classList.contains('in')) wire(); }
  var rt;
  window.addEventListener('resize', function () { clearTimeout(rt); rt = setTimeout(rewire, 150); });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(rewire);
  setTimeout(rewire, 1600);

  /* Dots, progress, and the logo in the header once the cover is gone. */
  var dots = document.querySelector('.dots'), bar = document.querySelector('.progress');
  slides.forEach(function (s) {
    var a = document.createElement('a');
    a.href = '#' + s.id; a.title = s.getAttribute('data-title') || s.id; a.setAttribute('aria-label', a.title);
    dots.appendChild(a);
  });
  var dotEls = [].slice.call(dots.children), cur = -1;
  function current() {
    var y = window.scrollY + window.innerHeight * 0.4, i = 0;
    for (var j = 0; j < slides.length; j++) if (slides[j].offsetTop <= y) i = j;
    return i;
  }
  /* The other language opens on the same slide. */
  var other = document.querySelector('.lang a'), base = other && other.getAttribute('href');
  var ticking = false;
  function onScroll() {
    if (ticking) return; ticking = true;
    requestAnimationFrame(function () {
      ticking = false;
      var max = document.documentElement.scrollHeight - window.innerHeight;
      bar.style.transform = 'scaleX(' + (max > 0 ? Math.min(1, window.scrollY / max) : 0) + ')';
      var i = current();
      if (i !== cur) {
        if (cur >= 0) dotEls[cur].classList.remove('on');
        dotEls[i].classList.add('on'); cur = i;
        if (other) other.setAttribute('href', base + (i ? '#' + slides[i].id : ''));
      }
      document.body.classList.toggle('on-cover', window.scrollY < window.innerHeight * 0.6);
    });
  }
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  /* Keys and presenter clickers: next and previous slide; a long slide goes a screen at a time. */
  function go(dir) {
    var i = current(), s = slides[i], vh = window.innerHeight, top = s.offsetTop, bottom = top + s.offsetHeight, y = window.scrollY;
    if (dir > 0) {
      if (bottom - (y + vh) > 8) window.scrollTo({ top: Math.min(y + vh * 0.85, bottom - vh), behavior: 'smooth' });
      else if (slides[i + 1]) window.scrollTo({ top: slides[i + 1].offsetTop, behavior: 'smooth' });
    } else {
      if (y - top > 8) window.scrollTo({ top: Math.max(top, y - vh * 0.85), behavior: 'smooth' });
      else if (slides[i - 1]) window.scrollTo({ top: Math.max(slides[i - 1].offsetTop, slides[i - 1].offsetTop + slides[i - 1].offsetHeight - vh), behavior: 'smooth' });
    }
  }
  document.addEventListener('keydown', function (e) {
    if (e.altKey || e.ctrlKey || e.metaKey || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test((e.target && e.target.tagName) || '')) return;
    var k = e.key;
    if (k === 'ArrowDown' || k === 'PageDown' || k === 'ArrowRight' || (k === ' ' && !e.shiftKey)) { e.preventDefault(); go(1); }
    else if (k === 'ArrowUp' || k === 'PageUp' || k === 'ArrowLeft' || (k === ' ' && e.shiftKey)) { e.preventDefault(); go(-1); }
    else if (k === 'Home') { e.preventDefault(); window.scrollTo({ top: 0, behavior: 'smooth' }); }
    else if (k === 'End') { e.preventDefault(); window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' }); }
    else if (k === 'f' || k === 'F') toggleFs();
  });

  /* Full screen where the browser allows it (not on iPhone). */
  var fsBtn = document.querySelector('.fs-btn');
  function toggleFs() {
    var d = document, el = d.documentElement;
    if (d.fullscreenElement || d.webkitFullscreenElement) (d.exitFullscreen || d.webkitExitFullscreen).call(d);
    else if (el.requestFullscreen) el.requestFullscreen().catch(function () {});
    else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
  }
  if (document.fullscreenEnabled || document.webkitFullscreenEnabled) { fsBtn.hidden = false; fsBtn.addEventListener('click', toggleFs); }
})();
