/* Fondo de cine · 10 gradientes vivos que se cambian con un clic.
   Un solo archivo, sin dependencias. Es el mismo en MiFU, MiHOME y MiVID.

   Suelto:   <fondo-cine escena="tokyo" modo="vivo"></fondo-cine>   el.siguiente() · el.ir('seoul')
   En apps:  FondoCine.app({ clave: 'mivid.fondo', inicial: 'hongkong', boton: '#fondoBtn', viejo: '.room' })

   modo «ambiente»: oscuro y suave, para poner cosas encima. modo «vivo»: el gradiente a todo color. */
(() => {
  // c: luz, color, contraste y sombra · haz: dónde cae el rayo de luz y cuánto se inclina
  const ESCENAS = [
    { id: 'parisian', n: 'Parisian Dawn', c: ['#F8F2EC', '#D6A4A8', '#5E758E', '#171C24'], haz: [.72, .55] },
    { id: 'nordic', n: 'Nordic Winter', c: ['#EFF4F6', '#9CB8C6', '#335B5E', '#0D171C'], haz: [.62, -.28] },
    { id: 'tokyo', n: 'Tokyo Midnight', c: ['#F4E6D2', '#E59654', '#1F6E6A', '#0A1114'], haz: [.46, -.42] },
    { id: 'california', n: 'California Haze', c: ['#FCE3C4', '#E08266', '#6A587B', '#181722'], haz: [.43, .05] },
    { id: 'hongkong', n: 'Hong Kong 1962', c: ['#F7DFC2', '#B23532', '#265952', '#120A0A'], haz: [.47, .16] },
    { id: 'arrakis', n: 'Arrakis Gold', c: ['#FAF0DC', '#E2AF6F', '#9E5B34', '#1A130F'], haz: [.70, .60] },
    { id: 'ocean', n: 'Ocean Solitude', c: ['#EAF3F5', '#78B0BE', '#244A73', '#07111F'], haz: [.70, .14] },
    { id: 'silver', n: 'Silver Gelatin', c: ['#F4F3EE', '#BAB8B1', '#545558', '#0D0E10'], haz: [.48, -.40] },
    { id: 'roman', n: 'Roman Afternoon', c: ['#FAF1E1', '#D97B54', '#5E6B47', '#1C1612'], haz: [.42, .04] },
    { id: 'seoul', n: 'Seoul Afterglow', c: ['#F2EDF6', '#D47B9E', '#3A589C', '#0C1020'], haz: [.47, .22] },
  ];
  const DURA = 1900;              // lo que tarda la ola en cruzar
  const QUIETO = matchMedia('(prefers-reduced-motion: reduce)');
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const busca = (id) => ESCENAS.findIndex((e) => e.id === id);

  const VERT = 'attribute vec2 a;varying vec2 v;void main(){v=vec2(a.x*.5+.5,.5-a.y*.5);gl_Position=vec4(a,0.,1.);}';
  const FRAG = `precision highp float;
varying vec2 v;
uniform vec3 A[4]; uniform vec3 B[4]; uniform vec2 hA; uniform vec2 hB;
uniform float p, t, vivo, claro; uniform vec2 px;
float az(vec2 q){ return fract(sin(dot(q, vec2(12.9898, 78.233))) * 43758.5453); }
float bola(vec2 q, vec2 c, vec2 r){ vec2 d = (q - c) / r; return exp(-dot(d, d)); }

// el haz: una banda de luz inclinada, con un borde más marcado que el otro
float haz(vec2 q, vec2 h, float dx){
  float x = q.x - h.x - dx + (q.y - .3) * h.y;
  return smoothstep(-.17, .02, x) * (1. - smoothstep(.03, .19, x));
}
vec3 ambiente(vec3 c0, vec3 c1, vec3 c2, vec3 c3, vec2 h, vec2 q){
  float s = sin(t * .21), k = cos(t * .16);
  float izq = bola(q, vec2(.08 + .05 * s, .36 + .05 * k), vec2(.46, .40));
  float der = bola(q, vec2(1.02 - .05 * k, .44 + .07 * s), vec2(.40, .46));
  float bajo = bola(q, vec2(.42 + .06 * k, .72), vec2(.30, .22));
  float hz = haz(q, h, .035 * s) * (1. - smoothstep(.36, .92, q.y));
  vec3 mezcla = mix(c1, c2, smoothstep(.35, .95, q.x));
  if (claro > .5) {
    vec3 f = mix(c0, vec3(1.), .30);
    f = mix(f, mix(c1, vec3(1.), .42), izq * .55 + bajo * .22);
    f = mix(f, mix(c2, vec3(1.), .55), der * .48);
    return mix(f, vec3(1.), hz * .45);
  }
  vec3 f = c3 * .82;
  f += c1 * izq * .27 + c2 * der * .42 + c1 * bajo * .07;
  f += mezcla * hz * .23 + c0 * hz * .025;
  f *= .80 + .20 * smoothstep(0., .22, q.y);
  return f * (1. - .56 * smoothstep(.62, 1., q.y));
}
vec3 pleno(vec3 c0, vec3 c1, vec3 c2, vec3 c3, vec2 h, vec2 q){
  float x = q.x + (q.y - .5) * .07 + .02 * sin(t * .3 + q.y * 3.);
  float y = smoothstep(.10, .95, q.y);          // arriba le da la luz, abajo coge cuerpo
  vec3 medio = mix(mix(c1, c0, .30), c1 * .90, y);
  vec3 f = mix(c0 * .975, mix(c0, c1, .42), smoothstep(-.02, .27, x));
  f = mix(f, medio, smoothstep(.17, .42, x));
  f = mix(f, mix(mix(c1, c0, .14), c1 * .74, y), smoothstep(.42, .66, x));
  f = mix(f, mix(c1 * .52, c2 * .92, .42), smoothstep(.61, .82, x));
  f = mix(f, mix(c2, c3, .62) + .075 * (1. - .6 * y), smoothstep(.82, 1.03, x));
  f *= 1. - .10 * y;
  return f + c0 * .045 * haz(q, h, .05 * sin(t * .24));
}
// lo que aún no ha alcanzado la ola en modo vivo
vec3 noche(vec3 c0, vec3 c2, vec3 c3, vec2 q, float d){
  vec3 f = mix(c3 * .85, c2 * .72, exp(d * 3.4) * (.55 + .45 * sin(q.y * 3.1416)));
  return f + c0 * .16 * bola(vec2(-d, q.y), vec2(.07, .78), vec2(.09, .26));
}
void main(){
  vec2 q = v;
  float cola = 1. - p;
  // el frente es una S que se va estirando hasta quedar recta
  float S = (.105 * sin(q.y * 3.7 + 1.35 + p * 1.5) + .028 * sin(q.y * 7. - p * 4.)) * (.25 + .75 * sqrt(max(cola, 0.)));
  float frente = -.16 + 1.34 * p + S * smoothstep(0., .12, p);
  float d = frente - q.x;                     // >0: ya ha pasado
  vec3 nA = ambiente(B[0], B[1], B[2], B[3], hB, q);
  vec3 vA = pleno(B[0], B[1], B[2], B[3], hB, q);
  float onda = p >= 1. ? 0. : 1.;
  float estela = onda * exp(-max(d, 0.) * 3.6) * smoothstep(0., .10, p) * (1. - smoothstep(.72, 1., p));

  // pliegues: copias del frente, cada vez más juntas cuanto más cerca
  float e = clamp(d / .46, 0., 1.);
  float f = 7. * pow(1. - e, 1.7) - q.y * .35 * e;
  float g = fract(f);
  // no todos pesan igual: unos se marcan arriba, otros abajo, y se deshacen al alejarse
  float peso = .45 + .55 * sin(floor(f) * 2.4 + q.y * 4.2 + 1.);
  float fuerza = pow(1. - e, 1.5) * smoothstep(0., .05, e + .02);
  float pli = ((smoothstep(0., 1., g) - .55) * .40 * peso + .10 * smoothstep(.95, 1., g) * smoothstep(.2, .9, q.y)) * fuerza;
  float pv = vivo > .5 ? mix(1., .75, smoothstep(.8, 1., p)) : 0.;
  vec3 nuevo, viejo;
  if (vivo > .5) {
    nuevo = vA * (1. + pli * 1.25 * pv) + B[0] * .035 * smoothstep(.95, 1., g) * fuerza;
    vec3 antes = pleno(A[0], A[1], A[2], A[3], hA, q);
    viejo = mix(antes, noche(B[0], B[2], B[3], q, min(d, 0.)), smoothstep(.02, .20, p));
  } else {
    float w = estela * (claro > .5 ? .55 : .62);
    nuevo = mix(nA, vA * (1. + pli * 1.5), w);
    viejo = ambiente(A[0], A[1], A[2], A[3], hA, q);
    viejo += (claro > .5 ? 0. : 1.) * B[2] * .30 * onda * exp(min(d, 0.) * 7.) * smoothstep(0., .1, p);
  }
  float aa = max(px.x, .0009);
  vec3 col = mix(viejo, nuevo, onda > .5 ? smoothstep(-aa, aa, d) : 1.);
  // el filo de luz
  float filo = exp(-abs(d) / (px.x * .8)) + .16 * exp(-abs(d) / (px.x * 7.));
  col += mix(B[0], vec3(1.), .4) * filo * .72 * onda * smoothstep(.02, .12, p) * (1. - smoothstep(.93, 1., p));
  // grano de película: además evita que se vean escalones en lo oscuro
  col += (az(gl_FragCoord.xy + (vivo > .5 ? fract(t) * 61. : 0.)) - .5) * (vivo > .5 ? .028 : .009);
  gl_FragColor = vec4(col, 1.);
}`;

  // ---------- el lienzo ----------
  class Lienzo {
    constructor(canvas, { modo = 'ambiente', escena = 0, claro = false } = {}) {
      this.cv = canvas; this.vivo = modo === 'vivo'; this.claro = claro;
      this.de = this.a = escena; this.p = 1; this.t = 8; this.on = true; this.toque = performance.now();
      this.colorDe = this.plano(escena);
      this.ok = this.prepara();
      canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.ok = false; });
      canvas.addEventListener('webglcontextrestored', () => { this.ok = this.prepara(); this.pinta(); this.sigue(); });
      this.despierta = () => { this.toque = performance.now(); this.sigue(); };
      ['pointerdown', 'scroll', 'keydown'].forEach((n) => addEventListener(n, this.despierta, { passive: true, capture: true }));
      document.addEventListener('visibilitychange', this.despierta);
      this.ro = new ResizeObserver(() => this.pinta()); this.ro.observe(canvas);
      this.sigue();
    }
    plano(i) { const e = ESCENAS[i]; return { c: e.c.flatMap(rgb), h: e.haz.slice() }; }
    prepara() {
      const gl = this.gl = this.cv.getContext('webgl', { alpha: false, antialias: false, depth: false, powerPreference: 'low-power' });
      if (!gl) { this.liso(); return false; }
      const pr = gl.createProgram();
      for (const [tipo, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
        const s = gl.createShader(tipo); gl.shaderSource(s, src); gl.compileShader(s); gl.attachShader(pr, s);
      }
      gl.linkProgram(pr);
      if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) { console.warn('fondo:', gl.getProgramInfoLog(pr)); this.liso(); return false; }
      gl.useProgram(pr);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const a = gl.getAttribLocation(pr, 'a'); gl.enableVertexAttribArray(a);
      gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
      this.u = {}; for (const n of ['A', 'B', 'hA', 'hB', 'p', 't', 'vivo', 'claro', 'px']) this.u[n] = gl.getUniformLocation(pr, n);
      return true;
    }
    // sin gráfica: los mismos colores, quietos
    liso() {
      const [c0, c1, c2, c3] = ESCENAS[this.a].c;
      this.cv.style.background = this.vivo ? `linear-gradient(100deg,${c0},${c1} 45%,${c2} 80%,${c3})`
        : `radial-gradient(70% 60% at 5% 30%,${c1}55,transparent),radial-gradient(60% 60% at 100% 40%,${c2}77,transparent),${this.claro ? c0 : c3}`;
    }
    pinta() {
      if (!this.ok) { this.liso(); return; }
      const { gl, u, cv } = this, w = cv.clientWidth, h = cv.clientHeight;
      if (!w || !h) return;
      // nítido mientras pasa la ola; después el degradado es tan suave que sobra con menos puntos
      const k = this.vivo ? Math.min(devicePixelRatio, 2) : this.p < 1 ? Math.min(devicePixelRatio, 1.5) : .6;
      const W = Math.round(w * k), H = Math.round(h * k);
      if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; gl.viewport(0, 0, W, H); }
      const B = this.plano(this.a);
      gl.uniform3fv(u.A, this.colorDe.c); gl.uniform2fv(u.hA, this.colorDe.h);
      gl.uniform3fv(u.B, B.c); gl.uniform2fv(u.hB, B.h);
      gl.uniform1f(u.p, this.p); gl.uniform1f(u.t, this.t);
      gl.uniform1f(u.vivo, +this.vivo); gl.uniform1f(u.claro, +this.claro);
      gl.uniform2f(u.px, 1 / w, 1 / h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    sigue() { if (!this.raf && this.on && !document.hidden) { this.antes = 0; this.raf = requestAnimationFrame((n) => this.paso(n)); } }
    paso(n) {
      this.raf = 0;
      if (!this.on || document.hidden) return;
      const enOla = this.p < 1, dt = this.antes ? n - this.antes : 16;
      // en reposo va a 15 imágenes por segundo y se para tras un minuto sin tocar nada: no gasta batería
      if (!enOla && (QUIETO.matches || n - this.toque > 60000)) { this.pinta(); return; }
      if (enOla || this.vivo || !this.antes || dt > 62) {
        this.antes = n; this.t += Math.min(dt, 100) / 1000;
        if (enOla) { const x = Math.min(1, (n - this.t0) / DURA); this.p = x >= 1 ? 1 : curva(x); }
        this.pinta();
        if (this.p >= 1 && enOla) { this.de = this.a; this.colorDe = this.plano(this.a); this.pinta(); }
      }
      this.raf = requestAnimationFrame((m) => this.paso(m));
    }
    ir(i, ola = true) {
      if (i === this.a && this.p >= 1) { this.pinta(); return; }
      // si pillas la ola a medias, la nueva sale desde el color en el que iba
      const A = this.colorDe, B = this.plano(this.a), q = this.p;
      this.colorDe = { c: A.c.map((v, j) => v + (B.c[j] - v) * q), h: A.h.map((v, j) => v + (B.h[j] - v) * q) };
      this.a = i; this.toque = this.t0 = performance.now();
      this.p = ola && this.ok && !QUIETO.matches ? .0001 : 1;
      if (this.p >= 1) this.colorDe = this.plano(i);
      this.pinta(); this.sigue();
    }
    enciende(si) { this.on = si; if (si) { this.pinta(); this.sigue(); } }
    fuera() { this.on = false; this.ro.disconnect(); ['pointerdown', 'scroll', 'keydown'].forEach((n) => removeEventListener(n, this.despierta, { capture: true })); document.removeEventListener('visibilitychange', this.despierta); }
  }
  // arranca rápido y frena: medido en el vídeo (25 % a 0,25 s, 70 % a 0,75 s, 95 % a 1,3 s)
  const curva = (x) => { const s = 1 - Math.pow(1 - x, 2.6); return s * (.72 + .28 * Math.min(1, x * 3)); };

  // ---------- como etiqueta ----------
  customElements.define('fondo-cine', class extends HTMLElement {
    static observedAttributes = ['escena'];
    connectedCallback() {
      if (this.lz) return;
      if (!this.style.display) this.style.display = 'block';
      const cv = document.createElement('canvas'); cv.style.cssText = 'display:block;width:100%;height:100%'; this.append(cv);
      this.lz = new Lienzo(cv, { modo: this.getAttribute('modo') || 'ambiente', escena: Math.max(0, busca(this.getAttribute('escena'))), claro: this.hasAttribute('claro') });
    }
    disconnectedCallback() { this.lz?.fuera(); this.lz = null; this.textContent = ''; }
    attributeChangedCallback(_, viejo, id) { if (this.lz && viejo !== id && busca(id) >= 0) { this.lz.ir(busca(id)); this.dispatchEvent(new CustomEvent('escena', { detail: ESCENAS[busca(id)], bubbles: true })); } }
    get escena() { return ESCENAS[this.lz ? this.lz.a : 0]; }
    ir(id) { this.setAttribute('escena', id); }
    siguiente() { this.ir(ESCENAS[(this.lz.a + 1) % ESCENAS.length].id); }
  });

  // ---------- dentro de una app ----------
  const CSS = `
canvas.cine { position: fixed; inset: 0 0 auto; width: 100vw; height: 100vh; height: 100lvh; z-index: -1; pointer-events: none; opacity: 0; transition: opacity .45s; }
[data-cine] canvas.cine { opacity: 1; }
.cine-chip { display: block; width: 22px; height: 22px; border-radius: 50%; box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.55), 0 0 0 1px rgba(0,0,0,.18);
  background: linear-gradient(135deg, var(--cine-0, #ffd2ad), var(--cine-1, #ff7a33) 42%, var(--cine-2, #7a3a1a) 76%, var(--cine-3, #0b0c0b)); }
.cine-carta { position: fixed; z-index: 45; left: 50%; bottom: calc(var(--cine-abajo, 22px) + env(safe-area-inset-bottom, 0px)); width: min(430px, calc(100vw - 20px)); padding: 12px 10px 6px; border-radius: 24px; color: #fff;
  background: rgba(14, 12, 12, .82); backdrop-filter: blur(26px) saturate(160%); -webkit-backdrop-filter: blur(26px) saturate(160%); box-shadow: inset 0 0 0 1px rgba(255,255,255,.12), 0 20px 50px -14px rgba(0,0,0,.7);
  transform: translate(-50%, 18px); opacity: 0; visibility: hidden; transition: opacity .25s, transform .4s cubic-bezier(.22,1,.36,1), visibility 0s .3s; }
.cine-carta.on { transform: translate(-50%, 0); opacity: 1; visibility: visible; transition-delay: 0s; }
.cine-carta p { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin: 0; padding: 0 8px; font-size: 16px; line-height: 1.3; }
.cine-carta b { font-weight: 600; } .cine-carta span { color: rgba(255,255,255,.66); font-size: 13px; font-variant-numeric: tabular-nums; }
.cine-carta div { display: grid; grid-template-columns: repeat(11, minmax(0, 1fr)); }
.cine-carta button { display: grid; place-items: center; height: 44px; padding: 0; border: 0; background: none; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.cine-carta i { width: 20px; height: 20px; border-radius: 50%; background: linear-gradient(135deg, #4a4a48, #111); box-shadow: inset 0 0 0 1px rgba(255,255,255,.25); transition: transform .3s cubic-bezier(.34,1.5,.64,1), box-shadow .2s; }
.cine-carta [aria-pressed="true"] i { transform: scale(1.12); box-shadow: 0 0 0 2px #14110f, 0 0 0 3.5px #fff; }
.cine-carta button:focus-visible { outline: 2px solid #fff; outline-offset: -4px; border-radius: 12px; }
@media (prefers-reduced-motion: reduce) { canvas.cine, .cine-carta { transition: none; } }`;
  function app({ clave, inicial, boton, viejo, claro = () => false, original }) {
    document.head.insertAdjacentHTML('beforeend', `<style>${CSS}</style>`);
    const raiz = document.documentElement, b = document.querySelector(boton), antiguo = document.querySelector(viejo);
    const meta = document.querySelector('meta[name=theme-color]'), suyo = meta?.content;
    let id = inicial;
    try { id = localStorage.getItem(clave) || inicial; } catch {}
    if (id !== 'original' && busca(id) < 0) id = inicial;

    const cv = document.createElement('canvas');
    cv.className = 'cine'; cv.setAttribute('aria-hidden', 'true'); antiguo.after(cv);
    const lz = new Lienzo(cv, { escena: Math.max(0, busca(id)), claro: claro() });

    const carta = document.createElement('div');
    carta.className = 'cine-carta'; carta.setAttribute('role', 'group'); carta.setAttribute('aria-label', 'Fondos'); carta.inert = true;
    carta.innerHTML = `<p aria-live="polite"><b></b><span></span></p><div>${[...ESCENAS, { id: 'original', n: 'Original' }]
      .map((e) => `<button type="button" data-cine="${e.id}" aria-label="${e.n}" title="${e.n}"><i${e.c ? ` style="background:linear-gradient(135deg,${e.c[0]},${e.c[1]} 45%,${e.c[2]})"` : ''}></i></button>`).join('')}</div>`;
    document.body.append(carta);

    const viste = () => {
      const e = ESCENAS[busca(id)], luz = claro();
      if (e) raiz.dataset.cine = id; else delete raiz.dataset.cine;
      (e ? e.c : ['', '', '', '']).forEach((c, i) => (c ? raiz.style.setProperty('--cine-' + i, c) : raiz.style.removeProperty('--cine-' + i)));
      if (meta) meta.content = e ? (luz ? e.c[0] : e.c[3]) : original ? original() : suyo;
      b.title = `Fondo: ${e ? e.n : 'Original'} · pulsa para cambiar`; b.setAttribute('aria-label', b.title);
      carta.querySelector('b').textContent = e ? e.n : 'Original';
      carta.querySelector('span').textContent = e ? `${busca(id) + 1} de ${ESCENAS.length}` : 'El de siempre';
      carta.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x.dataset.cine === id));
    };
    let reloj;
    const asoma = () => { carta.inert = false; carta.classList.add('on'); clearTimeout(reloj); reloj = setTimeout(esconde, 3600); };
    const esconde = () => { clearTimeout(reloj); carta.classList.remove('on'); carta.inert = true; };
    const pon = (nuevo) => {
      const era = id; id = nuevo;
      try { localStorage.setItem(clave, id); } catch {}
      const i = busca(id);
      if (i >= 0) { if (era === 'original') lz.ir(i, false); lz.enciende(true); lz.ir(i); }
      viste(); asoma();
      if (i < 0) setTimeout(() => id === 'original' && lz.enciende(false), 500);
    };
    b.addEventListener('click', () => pon(ESCENAS[(busca(id) + 1) % ESCENAS.length].id));
    carta.addEventListener('click', (ev) => { const x = ev.target.closest('[data-cine]'); if (x) pon(x.dataset.cine); });
    carta.addEventListener('pointerover', () => clearTimeout(reloj));
    carta.addEventListener('pointerout', () => { if (carta.classList.contains('on')) asoma(); });
    addEventListener('keydown', (ev) => { if (ev.key === 'Escape') esconde(); });
    new MutationObserver(() => { lz.claro = claro(); viste(); if (id !== 'original') lz.pinta(); }).observe(raiz, { attributes: true, attributeFilter: ['data-theme'] });
    viste(); if (id === 'original') lz.enciende(false);
    return { pon, get id() { return id; } };
  }

  window.FondoCine = { ESCENAS, Lienzo, app };
})();
