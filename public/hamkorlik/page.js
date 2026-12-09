(function () {
  'use strict';
  var html = document.documentElement;
  var still = html.classList.contains('still');
  var slides = [].slice.call(document.querySelectorAll('main > section'));
  var nf = function (n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' '); };

  /* Count-ups: 0 → the number, once, when its slide arrives. */
  function countUp(el) {
    var to = +el.getAttribute('data-count'), suf = el.getAttribute('data-suffix') || '';
    if (still || !to) return;
    var t0 = null, dur = to > 100 ? 1500 : 1100;
    el.textContent = '0' + suf;
    function step(t) {
      if (t0 === null) t0 = t;
      var k = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - k, 3);
      var v = Math.round(to * e);
      if (to >= 1000) v = Math.round(v / 50) * 50;
      el.textContent = nf(k < 1 ? v : to) + suf;
      if (k < 1) requestAnimationFrame(step);
    }
    setTimeout(function () { requestAnimationFrame(step); }, 350);
  }

  /* Lines that draw themselves. */
  var draws = [].slice.call(document.querySelectorAll('path.draw'));
  function armDraws(root) {
    [].forEach.call(root.querySelectorAll('path.draw'), function (p) {
      var L; try { L = p.getTotalLength(); } catch (e) { return; }
      if (!L) return;
      p.style.strokeDasharray = L; p.style.strokeDashoffset = still ? 0 : L;
    });
  }
  function playDraws(root) {
    [].forEach.call(root.querySelectorAll('path.draw'), function (p) {
      if (still) return;
      p.style.transition = 'stroke-dashoffset 1.8s cubic-bezier(.6,0,.2,1) .6s';
      requestAnimationFrame(function () { p.style.strokeDashoffset = 0; });
    });
  }
  armDraws(document);

  /* A slide plays its entrance once, when it comes into view. */
  function enter(s) {
    if (s.classList.contains('in')) return;
    s.classList.add('in');
    [].forEach.call(s.querySelectorAll('[data-count]'), countUp);
    playDraws(s);
    if (s.id === 'hub') wire();
  }
  if (!('IntersectionObserver' in window)) { slides.forEach(enter); }
  else {
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) enter(e.target); });
    }, { rootMargin: '0px 0px -28% 0px' });
    slides.forEach(function (s) { if (s.classList.contains('slide')) io.observe(s); });
  }
  if (still) slides.forEach(function (s) { s.classList.add('in'); });

  /* Hub wires: drawn between the real boxes, so they fit any layout. */
  var hubd = document.querySelector('.hubd'), wires = hubd && hubd.querySelector('.wires');
  var NS = 'http://www.w3.org/2000/svg';
  function wire() {
    if (!hubd) return;
    var box = hubd.getBoundingClientRect(), core = hubd.querySelector('[data-w="hub"]').getBoundingClientRect();
    var cx = core.left + core.width / 2 - box.left, cy = core.top + core.height / 2 - box.top, rad = core.width / 2;
    wires.setAttribute('viewBox', '0 0 ' + box.width + ' ' + box.height);
    var sw = Math.max(2, core.width / 55);
    wires.style.setProperty('--sw', sw + 'px');
    while (wires.firstChild) wires.removeChild(wires.firstChild);
    var k = 0;
    [].forEach.call(hubd.querySelectorAll('[data-w="in"], [data-w="out"]'), function (n) {
      var r = n.getBoundingClientRect(), out = n.getAttribute('data-w') === 'out';
      var nx = r.left + r.width / 2 - box.left, ny = r.top + r.height / 2 - box.top;
      var d, side = r.bottom > core.top && r.top < core.bottom;
      if (side) {
        var dx = nx - cx;
        var ex = dx > 0 ? r.left - box.left : r.right - box.left, sx = cx + (dx > 0 ? rad : -rad), m = (ex + sx) / 2;
        d = out ? 'M' + sx + ' ' + cy + ' C' + m + ' ' + cy + ' ' + m + ' ' + ny + ' ' + ex + ' ' + ny
                : 'M' + ex + ' ' + ny + ' C' + m + ' ' + ny + ' ' + m + ' ' + cy + ' ' + sx + ' ' + cy;
      } else {
        var dy = ny - cy, ey = dy > 0 ? r.top - box.top : r.bottom - box.top, sy = cy + (dy > 0 ? rad : -rad), mm = (ey + sy) / 2;
        d = out ? 'M' + cx + ' ' + sy + ' C' + cx + ' ' + mm + ' ' + nx + ' ' + mm + ' ' + nx + ' ' + ey
                : 'M' + nx + ' ' + ey + ' C' + nx + ' ' + mm + ' ' + cx + ' ' + mm + ' ' + cx + ' ' + sy;
      }
      var p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d);
      if (n.hasAttribute('data-main')) p.setAttribute('class', 'main');
      wires.appendChild(p);
      if (still) return;
      var c = document.createElementNS(NS, 'circle');
      c.setAttribute('r', (n.hasAttribute('data-main') ? 2.4 : 1.8) * sw);
      var a = document.createElementNS(NS, 'animateMotion');
      a.setAttribute('dur', n.hasAttribute('data-main') ? '1.2s' : '1.6s');
      a.setAttribute('repeatCount', 'indefinite');
      a.setAttribute('path', d);
      a.setAttribute('begin', (0.15 + 0.3 * k++) + 's');
      c.appendChild(a);
      wires.appendChild(c);
    });
    if (wires.setCurrentTime) { try { wires.setCurrentTime(0); } catch (e) {} }
  }
  var rt;
  window.addEventListener('resize', function () {
    clearTimeout(rt);
    rt = setTimeout(function () { var h = document.getElementById('hub'); if (h && h.classList.contains('in')) wire(); armDraws(document); slides.forEach(function (s) { if (s.classList.contains('in')) [].forEach.call(s.querySelectorAll('path.draw'), function (p) { p.style.transition = 'none'; p.style.strokeDashoffset = 0; }); }); }, 150);
  });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { var h = document.getElementById('hub'); if (h && h.classList.contains('in')) wire(); });

  /* Dots, progress, and the logo in the header once the cover is gone. */
  var dots = document.querySelector('.dots'), bar = document.querySelector('.progress');
  slides.forEach(function (s) {
    var a = document.createElement('a');
    a.href = '#' + s.id; a.setAttribute('aria-label', s.getAttribute('data-title') || s.id); a.title = a.getAttribute('aria-label');
    dots.appendChild(a);
  });
  var dotEls = [].slice.call(dots.children), cur = -1;
  function current() {
    var y = window.scrollY + window.innerHeight * 0.4, i = 0;
    for (var j = 0; j < slides.length; j++) if (slides[j].offsetTop <= y) i = j;
    return i;
  }
  var ticking = false;
  function onScroll() {
    if (ticking) return; ticking = true;
    requestAnimationFrame(function () {
      ticking = false;
      var max = document.documentElement.scrollHeight - window.innerHeight;
      bar.style.transform = 'scaleX(' + (max > 0 ? Math.min(1, window.scrollY / max) : 0) + ')';
      var i = current();
      if (i !== cur) { if (cur >= 0) dotEls[cur].classList.remove('on'); dotEls[i].classList.add('on'); cur = i; }
      document.body.classList.toggle('on-cover', window.scrollY < window.innerHeight * 0.6);
    });
  }
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  /* Keys and presenter clickers: next / previous slide; inside the long terms, a screen at a time. */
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
