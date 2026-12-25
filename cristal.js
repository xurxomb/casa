/* cristal.js · botones de cristal líquido, sin dependencias (el mismo archivo en MiVID, MiHOME y MiFU).
   Adaptación de Liquid Glass UI (https://github.com/bilalgursen/liquid-glass): su acabado «hybrid» y los
   números de sus muelles, del tirón y de la luz al pulsar.
   MIT License · Copyright (c) 2026 Bilal Abdullah Gürşen · Copyright (c) 2026 Glass HQ (tirón y luz)

   Cristal.app({ botones, barras, lentes })
     botones  selector de los botones: filo de luz, se hinchan, se estiran como gel y se encienden donde se tocan
     barras   selector de las barras con varias opciones: cristal quieto que se enciende donde se toca
     lentes   selector de la pieza que marca la opción elegida dentro de una barra
   Cristal.viaja(barra, elegido)  crea en la barra una lente que viaja hasta la opción elegida */
window.Cristal = (() => {
  const quieto = matchMedia('(prefers-reduced-motion: reduce)');
  const HINCHA = 0.08, MAX = 6;                       // cuánto crece: 8 % de cada lado, 6 px como mucho
  const MUELLE = { pulsa: [16, 0.6], x: [17, 0.42], y: [12, 0.34], suelta: [12.57, 0.58], viaja: [14, 0.75] };
  const LUZ = { sube: 60, baja: 5.5, abre: 5, minimo: 0.2 };

  const css = (b, r, l) => {
    const todo = [b, r, l].filter(Boolean).join(', '), cuerpos = [b, r].filter(Boolean).join(', ');
    return `
:is(${todo}) {
  --cr-luz: 255 255 255; --cr-filo: .6; --cr-eco: .26; --cr-borde: rgb(255 255 255 / .1); --cr-seno: rgb(255 255 255 / .13); --cr-sombra: 0 7px 12px -7px rgb(0 0 0 / .5);
  border-width: 0 !important;
  background-image:
    radial-gradient(circle at var(--gx, 50%) var(--gy, 50%), rgb(var(--cr-luz) / calc(var(--ga, 0) * .42)), rgb(var(--cr-luz) / calc(var(--ga, 0) * .16)) calc(var(--gr, 60px) * .45), transparent var(--gr, 60px)),
    linear-gradient(180deg, rgb(255 255 255 / .07), transparent 42%, transparent 62%, rgb(255 255 255 / .05)) !important;
  box-shadow:
    inset 0 0 0 var(--cr-aro-g, 1.5px) var(--cr-aro, transparent),
    inset calc(var(--lx, .75) * -1.2px) calc(var(--ly, .75) * -1.2px) .7px -.35px rgb(255 255 255 / var(--cr-filo)),
    inset calc(var(--lx, .75) * 1.1px) calc(var(--ly, .75) * 1.1px) .7px -.35px rgb(255 255 255 / var(--cr-eco)),
    inset 0 0 0 .6px var(--cr-borde),
    inset 0 0 11px -2px var(--cr-seno),
    var(--cr-sombra) !important;
}
:is(${b}) { transform: none !important;
  transition: background-color .25s, color .25s, opacity .25s, width .25s cubic-bezier(.22, 1, .36, 1), padding .25s !important; }
html[data-theme="light"] :is(${todo}) {
  --cr-filo: .95; --cr-eco: .9; --cr-borde: rgb(20 24 12 / .13); --cr-seno: rgb(20 24 12 / .07); --cr-sombra: 0 6px 12px -7px rgb(20 24 12 / .3); }
.cr-lente { position: absolute; left: 0; top: 0; z-index: 0; border-radius: 99px; pointer-events: none; }
.cr-viaja { position: relative; } .cr-viaja > :not(.cr-lente) { position: relative; z-index: 1; }
@media (prefers-contrast: more) { :is(${cuerpos}) { --cr-borde: rgb(255 255 255 / .55); } html[data-theme="light"] :is(${cuerpos}) { --cr-borde: rgb(20 24 12 / .6); } }`;
  };

  // muelle amortiguado, resuelto de forma exacta: no depende de los fotogramas por segundo
  const muelle = (s, meta, [w, z], dt) => {
    const d = s.x - meta, wd = w * Math.sqrt(1 - z * z), b = (s.v + z * w * d) / wd, e = Math.exp(-z * w * dt), c = Math.cos(wd * dt), n = Math.sin(wd * dt), x = (d * c + b * n) * e, g = Math.max(1, Math.abs(meta));
    s.x = meta + x; s.v = e * wd * (b * c - d * n) - z * w * x;
    if (Math.abs(x) < 5e-4 * g && Math.abs(s.v) < 5e-3 * g) { s.x = meta; s.v = 0; return false; }
    return true;
  };
  const cero = () => ({ x: 0, v: 0 });

  // solo se guardan los que se mueven (y el que está bajo el ratón): en reposo no hay bucle ni estilos puestos
  const vivos = new Map(), reposo = new WeakMap();
  let bucle = 0, antes = 0;
  const coge = (el, barra) => {
    let g = vivos.get(el);
    if (!g) {
      g = reposo.get(el) || { el, barra, w: el.offsetWidth || 1, h: el.offsetHeight || 1, enc: false, pul: false, t: 1, gx: cero(), gy: cero(), p: cero(), tx: cero(), ty: cero(), mx: 0, my: 0, a: 0, r: 0, luz: false };
      reposo.delete(el); vivos.set(el, g);
    }
    if (!bucle) { antes = performance.now(); bucle = requestAnimationFrame(paso); }
    return g;
  };
  const crece = (s, p, l) => 1 + Math.min(HINCHA * l, MAX) / l * (0.5 * s.x + p.x);
  function paso(ahora) {
    const dt = Math.min(0.034, Math.max(0.001, (ahora - antes) / 1000)); antes = ahora;
    for (const [el, g] of vivos) {
      if (!el.isConnected) { vivos.delete(el); continue; }
      g.t += dt;
      const abajo = g.pul || g.t < 0.12;              // un toque muy corto también se ve
      let anda = false;
      if (!g.barra && !quieto.matches) {
        const e = g.enc ? 1 : 0, L = Math.max(g.w, g.h), m = g.pul ? [2 * Math.PI / (0.18 + 5e-4 * L), 0.99] : MUELLE.suelta;
        for (const [s, meta, k] of [[g.gx, e, MUELLE.x], [g.gy, e, MUELLE.y], [g.p, abajo ? 1 : 0, MUELLE.pulsa], [g.tx, g.mx, m], [g.ty, g.my, m]]) if (muelle(s, meta, k, dt)) anda = true;
        const tope = L <= 72 ? 0.2 : 0.12, est = (s, l) => 1 + Math.min(tope, 0.5 * Math.abs(s.x) / l + 7e-5 * Math.abs(s.v)), ex = est(g.tx, g.w), ey = est(g.ty, g.h);
        el.style.scale = `${(crece(g.gx, g.p, g.w) * ex / Math.sqrt(ey)).toFixed(4)} ${(crece(g.gy, g.p, g.h) * ey / Math.sqrt(ex)).toFixed(4)}`;
        el.style.translate = `${g.tx.x.toFixed(2)}px ${g.ty.x.toFixed(2)}px`;
      }
      if (g.luz) {
        const recien = g.t < LUZ.minimo, meta = recien ? 1 : g.pul ? 0.55 : 0;
        g.a += (meta - g.a) * (1 - Math.exp(-(recien ? LUZ.sube : LUZ.baja) * dt));
        g.r += (1 - g.r) * (1 - Math.exp(-LUZ.abre * dt));
        el.style.setProperty('--ga', g.a.toFixed(3));
        el.style.setProperty('--gr', `${(Math.min(g.h, 64) * (1.65 + 3 * g.r)).toFixed(1)}px`);
        if (!meta && g.a < 0.008) g.luz = false; else anda = true;
      }
      if (!anda && !abajo) {
        for (const v of ['--ga', '--gr', '--gx', '--gy']) el.style.removeProperty(v);
        vivos.delete(el);
        if (g.enc) reposo.set(el, g); else el.style.scale = el.style.translate = '';
      }
    }
    bucle = vivos.size ? requestAnimationFrame(paso) : 0;
  }

  const goma = (d, tope) => (1 - 1 / (d * 0.55 / tope + 1)) * tope;   // cede como el tope de una lista en iOS

  function app({ botones, barras = '', lentes = '' }) {
    const st = document.createElement('style'); st.textContent = css(botones, barras, lentes); document.head.append(st);
    const busca = (t) => {
      if (!t?.closest) return null;
      const b = t.closest(botones);
      if (b) return b.matches('button, a, summary, [role="button"], [data-act]') && !b.disabled && b.getAttribute('aria-disabled') !== 'true' ? [b, false] : null;
      const r = barras && t.closest(barras);
      return r ? [r, true] : null;
    };
    let cogido = null, x0 = 0, y0 = 0, id = null;
    const enciende = (el, barra, x, y) => {
      const g = coge(el, barra), c = el.getBoundingClientRect();
      Object.assign(g, { w: el.offsetWidth || 1, h: el.offsetHeight || 1, pul: true, luz: true, t: 0, r: 0 });
      el.style.setProperty('--gx', `${(x ?? c.left + c.width / 2) - c.left}px`); el.style.setProperty('--gy', `${(y ?? c.top + c.height / 2) - c.top}px`);
      return g;
    };
    const suelta = () => { if (!cogido) return; const g = cogido; cogido = id = null; g.pul = false; g.mx = g.my = 0; };
    const oye = (tipo, f) => addEventListener(tipo, f, { passive: true, capture: true });
    oye('pointerdown', (e) => {
      if (e.button) return;
      const b = busca(e.target); if (!b) return;
      suelta(); cogido = enciende(b[0], b[1], e.clientX, e.clientY); x0 = e.clientX; y0 = e.clientY; id = e.pointerId;
    });
    oye('pointermove', (e) => {
      if (cogido && e.pointerId === id && !cogido.barra && !cogido.el.matches('.cap')) {   // .cap: el arrastre ya regula la luz
        const g = cogido, L = Math.max(g.w, g.h);
        let dx = e.clientX - x0, dy = e.clientY - y0, tope = 4 + 0.15 * L;
        if (L > 72) {                                 // los grandes solo ceden cuando el dedo ya se ha salido
          const c = g.el.getBoundingClientRect(), i = c.left - g.tx.x, a = c.top - g.ty.x, fuera = (p, ini, l) => (p < ini ? p - ini : p > ini + l ? p - ini - l : 0);
          dx = fuera(e.clientX, i, c.width); dy = fuera(e.clientY, a, c.height); tope = Math.min(10, 3 + 0.04 * L);
        }
        const d = Math.hypot(dx, dy), k = d ? goma(d, tope) / d : 0;
        g.mx = dx * k; g.my = dy * k;
      }
      if (e.pointerType === 'mouse') {                // con ratón, el filo se ilumina del lado del puntero
        const b = busca(e.target); if (!b) return;
        const c = b[0].getBoundingClientRect(), x = e.clientX - c.left - c.width / 2, y = e.clientY - c.top - c.height / 2, d = Math.hypot(x, y) || 1, f = Math.min(1, d / 12);
        b[0].style.setProperty('--lx', (0.75 + (x / d - 0.75) * f).toFixed(2)); b[0].style.setProperty('--ly', (0.75 + (y / d - 0.75) * f).toFixed(2));
      }
    });
    for (const t of ['pointerup', 'pointercancel']) oye(t, (e) => { if (e.pointerId === id) suelta(); });
    addEventListener('blur', suelta);
    oye('pointerover', (e) => {
      if (e.pointerType !== 'mouse') return;
      const b = busca(e.target); if (!b || b[1] || b[0].contains(e.relatedTarget)) return;
      coge(b[0], false).enc = true;
    });
    oye('pointerout', (e) => {
      if (e.pointerType !== 'mouse') return;
      const b = e.target.closest?.(barras ? `${botones}, ${barras}` : botones); if (!b || b.contains(e.relatedTarget)) return;
      b.style.removeProperty('--lx'); b.style.removeProperty('--ly');
      if (vivos.has(b) || reposo.has(b)) coge(b, false).enc = false;
    });
    addEventListener('keydown', (e) => {
      if (e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return;
      const b = busca(e.target); if (b && !b[1]) enciende(b[0], false).pul = false;
    });
    addEventListener('dragstart', (e) => { if (e.target.closest?.(botones)) e.preventDefault(); });
  }

  // la opción elegida viaja como una lente: se alarga por el camino y se asienta con un rebote
  function viaja(barra, elegido) {
    if (!barra) return;
    const l = document.createElement('span'); l.className = 'cr-lente'; l.setAttribute('aria-hidden', 'true');
    barra.classList.add('cr-viaja'); barra.prepend(l);
    const x = cero(), w = cero(); let raf = 0, ult = 0, meta = null, puesta = false;
    const pinta = () => {
      const est = Math.min(0.16, Math.abs(x.v) * 1.1e-4);
      l.style.transform = `translate(${x.x.toFixed(2)}px, ${meta.y}px) scale(${1 + est}, ${1 - est * 0.7})`; l.style.width = `${Math.max(0, w.x).toFixed(2)}px`; l.style.height = `${meta.h}px`;
    };
    const anda = (t) => {
      const dt = Math.min(0.034, Math.max(0.001, (t - ult) / 1000)); ult = t;
      const a = muelle(x, meta.x, MUELLE.viaja, dt), b = muelle(w, meta.w, MUELLE.viaja, dt);
      pinta(); raf = a || b ? requestAnimationFrame(anda) : 0;
    };
    const mide = (ya) => {
      const b = barra.querySelector(elegido);
      if (!b || !b.offsetWidth) { l.style.display = 'none'; return; }
      l.style.display = ''; meta = { x: b.offsetLeft, y: b.offsetTop, w: b.offsetWidth, h: b.offsetHeight };
      if (ya || !puesta || quieto.matches) { x.x = meta.x; w.x = meta.w; x.v = w.v = 0; puesta = true; pinta(); return; }
      if (!raf) { ult = performance.now(); raf = requestAnimationFrame(anda); }
    };
    mide(true);
    new MutationObserver(() => mide(false)).observe(barra, { attributes: true, attributeFilter: ['class'], subtree: true });
    new ResizeObserver(() => mide(true)).observe(barra);
  }
  return { app, viaja };
})();
