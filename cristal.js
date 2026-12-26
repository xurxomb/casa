/* cristal.js · la pieza que marca la opción elegida en una barra y se desliza hasta ella, sin dependencias
   (el mismo archivo en MiFU, MiHOME y MiVID). El acabado mate de los botones está en styles.css.
   Los números del muelle salen de Liquid Glass UI (https://github.com/bilalgursen/liquid-glass).
   MIT License · Copyright (c) 2026 Bilal Abdullah Gürşen

   Cristal.viaja(barra, elegido, opciones)  crea en la barra una pieza que viaja hasta la opción elegida; con `opciones` se arrastra
   Cristal.barras({ sel, on, op })  lo mismo para todas las barras `sel` que aparezcan en la página, aunque se repinte entera:
                                    la barra nueva sigue desde donde estaba la anterior con el mismo data-barra */
window.Cristal = (() => {
  const quieto = matchMedia('(prefers-reduced-motion: reduce)');
  const MUELLE = { pulsa: [16, 0.6], viaja: [14, 0.75] };

  // muelle amortiguado, resuelto de forma exacta: no depende de los fotogramas por segundo
  const muelle = (s, meta, [w, z], dt) => {
    const d = s.x - meta, wd = w * Math.sqrt(1 - z * z), b = (s.v + z * w * d) / wd, e = Math.exp(-z * w * dt), c = Math.cos(wd * dt), n = Math.sin(wd * dt), x = (d * c + b * n) * e, g = Math.max(1, Math.abs(meta));
    s.x = meta + x; s.v = e * wd * (b * c - d * n) - z * w * x;
    if (Math.abs(x) < 5e-4 * g && Math.abs(s.v) < 5e-3 * g) { s.x = meta; s.v = 0; return false; }
    return true;
  };
  const cero = () => ({ x: 0, v: 0 });

  // la opción elegida viaja: se alarga por el camino y se asienta con un rebote.
  // La barra puede repintar sus opciones entera (innerHTML): la lente se vuelve a poner y sigue desde donde estaba.
  // Con `opciones`, la lente también se coge y se arrastra; al soltarla se elige la opción que tenga debajo
  function viaja(barra, elegido, opciones, previa) {
    if (!barra) return;
    const l = document.createElement('span'); l.className = 'cr-lente'; l.setAttribute('aria-hidden', 'true');
    barra.classList.add('cr-viaja'); barra.prepend(l);
    const x = cero(), y = cero(), w = cero(), h = cero(), z = cero(), todos = [x, y, w, h];
    let raf = 0, ult = 0, meta = null, puesta = false, tipo = '', sc = barra.scrollLeft, d = null;
    const todo = () => ({ q: todos.map((s) => ({ ...s })), s: sc, tipo, puesta });
    if (previa?.puesta) { todos.forEach((s, i) => Object.assign(s, previa.q[i])); barra.scrollLeft = previa.s; sc = barra.scrollLeft; tipo = previa.tipo; puesta = true; }
    const sitio = (b) => {
      const r = b.getBoundingClientRect(), c = barra.getBoundingClientRect();
      return { x: r.left - c.left - barra.clientLeft + barra.scrollLeft, y: r.top - c.top - barra.clientTop + barra.scrollTop, w: r.width, h: r.height };
    };
    const visibles = () => [...barra.querySelectorAll(opciones)].filter((b) => b.offsetWidth);
    const pinta = () => {
      const ex = Math.min(0.16, Math.abs(x.v) * 1.1e-4), ey = Math.min(0.16, Math.abs(y.v) * 1.1e-4), a = 0.05 * z.x;
      l.style.transform = `translate(${x.x.toFixed(2)}px, ${y.x.toFixed(2)}px) scale(${(1 + ex - ey * 0.5 + a).toFixed(4)}, ${(1 + ey - ex * 0.5 + a).toFixed(4)})`;
      l.style.width = `${Math.max(0, w.x).toFixed(2)}px`; l.style.height = `${Math.max(0, h.x).toFixed(2)}px`;
    };
    const anda = (t) => {
      const dt = Math.min(0.034, Math.max(0.001, (t - ult) / 1000)); ult = t;
      if (d?.on) {
        const c = barra.getBoundingClientRect(), lado = d.vert ? 0 : d.px < c.left + 44 ? (d.px - c.left - 44) / 44 : d.px > c.right - 44 ? (d.px - c.right + 44) / 44 : 0;
        if (lado) barra.scrollLeft += Math.max(-1, Math.min(1, lado)) * 620 * dt;   // al llegar al borde, la barra corre
        sigue();
      }
      const k = d?.on ? [40, 0.99] : MUELLE.viaja; let m = !!d?.on;
      for (const [s, q] of [[x, 'x'], [y, 'y'], [w, 'w'], [h, 'h']]) if (muelle(s, meta[q], k, dt)) m = true;
      if (muelle(z, d?.on ? 1 : 0, MUELLE.pulsa, dt)) m = true;
      pinta(); raf = m ? requestAnimationFrame(anda) : 0;
    };
    const arranca = () => { if (!raf) { ult = performance.now(); raf = requestAnimationFrame(anda); } };
    const mide = (ya) => {
      if (d?.on) return;
      if (l.parentNode !== barra) barra.prepend(l);
      const b = barra.querySelector(elegido), s = barra.scrollLeft;
      x.x += s - sc; sc = s;                            // si la barra ha saltado, la lente sigue donde se la veía
      if (!b || !b.offsetWidth) { l.style.display = 'none'; puesta = false; return; }
      l.style.display = ''; meta = sitio(b);
      const t = b.classList[0] || ''; if (t !== tipo) ya = true; tipo = t;
      if (barra.scrollWidth > barra.clientWidth + 1 && (meta.x < s + 8 || meta.x + meta.w > s + barra.clientWidth - 8)) barra.scrollTo({ left: meta.x - (barra.clientWidth - meta.w) / 2, behavior: ya || quieto.matches ? 'instant' : 'smooth' });   // que se vea entera
      if (ya || !puesta || quieto.matches) { todos.forEach((q, i) => { q.x = meta['xywh'[i]]; q.v = 0; }); puesta = true; pinta(); return; }
      const lejos = barra.clientWidth; if (Math.abs(meta.x - x.x) > lejos) x.x = meta.x - Math.sign(meta.x - x.x) * lejos * 0.6;
      arranca();
    };
    let tam = `${barra.clientWidth}x${barra.clientHeight}`;
    if (puesta) pinta(); mide(!puesta);
    new MutationObserver(() => mide(false)).observe(barra, { childList: true, attributes: true, attributeFilter: ['class', 'hidden', 'aria-selected', 'aria-checked'], subtree: true });
    new ResizeObserver(() => { const n = `${barra.clientWidth}x${barra.clientHeight}`; if (n !== tam && barra.isConnected) { tam = n; mide(true); } }).observe(barra);
    if (previa === undefined) {
      document.fonts?.addEventListener?.('loadingdone', () => mide(true));   // la letra que llega tarde cambia los anchos
      document.fonts?.ready.then(() => mide(true));
    }
    barra.addEventListener('scroll', () => { sc = barra.scrollLeft; }, { passive: true });
    if (!opciones) return todo;

    function sigue() {
      const L = d.vert ? 'y' : 'x', G = d.vert ? 'h' : 'w', ss = d.sitios, u = ss[ss.length - 1];
      const p = d.ini + (d.vert ? d.py - d.y0 : d.px - d.x0 + barra.scrollLeft - d.s0), c = p + d.g / 2;
      let cerca = 0; ss.forEach((s, i) => { if (Math.abs(s[L] + s[G] / 2 - c) < Math.abs(ss[cerca][L] + ss[cerca][G] / 2 - c)) cerca = i; });
      if (d.cerca !== cerca) { d.ops[d.cerca]?.classList.remove('cr-cerca'); d.ops[cerca].classList.add('cr-cerca'); d.cerca = cerca; }
      meta = { ...ss[cerca], [L]: Math.max(ss[0][L] - 3, Math.min(u[L] + u[G] - ss[cerca][G] + 3, c - ss[cerca][G] / 2)) };
    }
    barra.addEventListener('pointerdown', (e) => {
      const b = e.button ? null : e.target.closest(elegido); if (!b || !puesta) return;
      d = { id: e.pointerId, x0: e.clientX, y0: e.clientY, px: e.clientX, py: e.clientY, s0: barra.scrollLeft, on: false };
      addEventListener('pointermove', mueve, { passive: true }); addEventListener('pointerup', fin); addEventListener('pointercancel', fin);
    });
    const mueve = (e) => {
      if (!d || e.pointerId !== d.id) return;
      d.px = e.clientX; d.py = e.clientY;
      if (!d.on) {
        if (Math.hypot(d.px - d.x0, d.py - d.y0) < 6) return;
        const ops = visibles(), ss = ops.map(sitio); if (ops.length < 2 || !barra.isConnected) return deja();
        Object.assign(d, { ops, sitios: ss, vert: Math.abs(ss[1].x - ss[0].x) < 2, cerca: -1, on: true });
        d.ini = d.vert ? meta.y : meta.x; d.g = d.vert ? meta.h : meta.w; d.modo = barra.style.scrollBehavior;
        barra.style.scrollBehavior = 'auto'; barra.classList.add('cr-coge');
        try { barra.setPointerCapture(d.id); } catch { /* ya se ha soltado */ }
      }
      sigue(); arranca();
    };
    const deja = () => { d = null; removeEventListener('pointermove', mueve); removeEventListener('pointerup', fin); removeEventListener('pointercancel', fin); };
    const fin = (e) => {
      if (!d || e.pointerId !== d.id) return;
      const a = d; deja(); if (!a.on) return;
      const b = a.ops[a.cerca]; b.classList.remove('cr-cerca'); barra.classList.remove('cr-coge'); barra.style.scrollBehavior = a.modo; sc = barra.scrollLeft;
      if (e.type === 'pointerup' && b.isConnected && !b.matches(elegido)) b.click();
      mide(false);
    };
    return todo;
  }

  function barras({ sel, on, op }) {
    const memo = new Map();
    const pon = () => document.querySelectorAll(sel).forEach((b) => {
      if (b.classList.contains('cr-viaja')) return;
      const k = b.dataset.barra || '', antes = memo.get(k);
      memo.set(k, viaja(b, on, op, antes ? antes() : null));
    });
    pon(); new MutationObserver(pon).observe(document.body, { childList: true, subtree: true });
  }
  return { viaja, barras };
})();
