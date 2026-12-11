/* MiHOME · panel del servidor de casa
   El panel no habla directamente con el Mac: le deja órdenes cifradas en un tema de ntfy
   y lee las respuestas en otro. El Mac (mac/casa_agente.py) escucha y responde.
   La clave viaja solo en el enlace de emparejado (#s=…), que nunca llega a ningún servidor. */
(() => {
  'use strict';
  const NTFY = 'https://ntfy.sh';
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const store = {
    get: (k, d = null) => { try { return JSON.parse(localStorage.getItem('casa.' + k)) ?? d; } catch { return d; } },
    set: (k, v) => { try { v == null ? localStorage.removeItem('casa.' + k) : localStorage.setItem('casa.' + k, JSON.stringify(v)); } catch { /* */ } },
  };

  // ---------- emparejado ----------
  const b64d = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
  const b64e = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  // Acepta el enlace entero o solo lo que va tras «#s=».
  function pairFrom(txt) {
    const m = String(txt || '').trim().match(/#s=([A-Za-z0-9_-]+)/) || String(txt || '').trim().match(/^([A-Za-z0-9_-]{40,})$/);
    if (!m) return false;
    try {
      const c = JSON.parse(new TextDecoder().decode(b64d(m[1])));
      if (!(c.t && c.k)) return false;
      store.set('cfg', c); store.set('last', null);
      return true;
    } catch { return false; }
  }
  if (location.hash.startsWith('#s=')) {
    if (pairFrom(location.hash)) setTimeout(() => toast('MiHOME emparejado con el Mac'), 400);
    history.replaceState(null, '', location.pathname);
  }
  let cfg = store.get('cfg');

  // ---------- cifrado (el mismo que casa_agente.py) ----------
  const enc = new TextEncoder();
  const hmacKey = (raw) => crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  let keys = null;
  async function getKeys() {
    if (keys) return keys;
    const k = await hmacKey(b64d(cfg.k));
    const kEnc = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode('casa-enc')));
    const kMac = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode('casa-mac')));
    keys = { enc: await hmacKey(kEnc), mac: await hmacKey(kMac) };
    return keys;
  }
  async function stream(nonce, n) {
    const { enc: k } = await getKeys();
    const blocks = await Promise.all(Array.from({ length: Math.ceil(n / 32) }, (_, i) => {
      const m = new Uint8Array(20); m.set(nonce); new DataView(m.buffer).setUint32(16, i);
      return crypto.subtle.sign('HMAC', k, m);
    }));
    const out = new Uint8Array(blocks.length * 32);
    blocks.forEach((b, i) => out.set(new Uint8Array(b), i * 32));
    return out.subarray(0, n);
  }
  const pipe = async (u8, T) => new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new T('deflate-raw'))).arrayBuffer());
  const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
  async function seal(obj) {
    const pt = await pipe(enc.encode(JSON.stringify(obj)), CompressionStream);
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const ks = await stream(nonce, pt.length);
    const c = pt.map((b, i) => b ^ ks[i]);
    const { mac } = await getKeys();
    const t = new Uint8Array(await crypto.subtle.sign('HMAC', mac, cat(enc.encode('v1'), nonce, c)));
    return JSON.stringify({ v: 1, n: b64e(nonce), c: b64e(c), t: b64e(t) });
  }
  async function unseal(txt) {
    const e = JSON.parse(txt);
    if (e.v !== 1) throw new Error('versión');
    const nonce = b64d(e.n), c = b64d(e.c);
    const { mac } = await getKeys();
    if (!(await crypto.subtle.verify('HMAC', mac, b64d(e.t), cat(enc.encode('v1'), nonce, c)))) throw new Error('firma');
    const ks = await stream(nonce, c.length);
    return JSON.parse(new TextDecoder().decode(await pipe(c.map((b, i) => b ^ ks[i]), DecompressionStream)));
  }

  // ---------- órdenes al Mac ----------
  const WAIT = { estado: 25e3, reinicia_plex: 110e3, reinicia_threadfin: 40e3, prueba_iptv: 45e3, revisa_grabaciones: 25e3, borra_grabacion: 40e3, limpieza: 150e3 };
  const seen = new Set();
  async function send(cmd, args = {}) {
    const id = crypto.randomUUID();
    const since = Math.floor(Date.now() / 1000) - 3;
    const body = await seal({ dir: 'ord', id, ts: Date.now(), cmd, args });
    const r = await fetch(`${NTFY}/${cfg.t}-ord`, { method: 'POST', body });
    if (!r.ok) throw new Error(r.status === 429 ? 'ntfy pide calma: demasiadas peticiones, espera un minuto' : `ntfy respondió ${r.status}`);
    const end = Date.now() + (WAIT[cmd] || 25e3);
    let gap = 500;
    while (Date.now() < end) {
      await sleep(gap); gap = Math.min(1500, gap + 150);
      let txt = '';
      try { txt = await fetch(`${NTFY}/${cfg.t}-res/json?poll=1&since=${since}`, { cache: 'no-store' }).then((x) => x.text()); } catch { continue; }
      for (const line of txt.split('\n')) {
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.event !== 'message' || seen.has(ev.id)) continue;
        try {
          const o = await unseal(ev.message);
          seen.add(ev.id);
          if (o.dir === 'res' && o.id === id) { if (!o.ok) throw Object.assign(new Error(o.error || 'Error en el Mac'), { remote: true }); return o.data; }
        } catch (e) { if (e.remote) throw e; seen.add(ev.id); }
      }
    }
    throw new Error('El Mac no contesta. ¿Está encendido y con internet?');
  }

  // ---------- formato ----------
  const GB = (b) => (b / 1e9).toLocaleString('es-ES', { maximumFractionDigits: b < 1e10 ? 1 : 0 });
  const hm = (t) => new Date(t * 1000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  const day = (t) => { const d = new Date(t * 1000), n = new Date(); const k = (x) => x.toDateString(); if (k(d) === k(n)) return 'hoy'; const y = new Date(n); y.setDate(n.getDate() - 1); if (k(d) === k(y)) return 'ayer'; const m = new Date(n); m.setDate(n.getDate() + 1); if (k(d) === k(m)) return 'mañana'; return d.toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric' }); };
  const ago = (t) => { const s = Math.max(0, Date.now() / 1000 - t); if (s < 50) return 'ahora mismo'; if (s < 3600) return `hace ${Math.round(s / 60)} min`; if (s < 86400) return `hace ${Math.round(s / 3600)} h`; return `hace ${Math.round(s / 86400)} d`; };
  const up = (t) => { const s = Date.now() / 1000 - t, d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600); return d ? `${d} d ${h} h` : `${h} h ${Math.floor((s % 3600) / 60)} min`; };
  const dur = (s) => { const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`; };
  const I = {
    ok: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    warn: '<path d="M12 8v5M12 16.5v.01"/><path d="M10.3 3.9L2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
    plex: '<path d="M8 4.5h4.5L17 12l-4.5 7.5H8l4.5-7.5z"/>',
    tuner: '<rect x="3" y="7" width="18" height="12" rx="2.5"/><path d="M8 3l4 4 4-4M7 12h4M7 15h7"/>',
    wave: '<path d="M2 12h3l3-7 4 14 3-7h7"/>',
    shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
    disk: '<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
    bolt: '<path d="M13 2L4.5 13.5H12L11 22l8.5-11.5H12z"/>',
    guide: '<rect x="3.5" y="4.5" width="17" height="16" rx="3"/><path d="M3.5 9.5h17M8 2.5v4M16 2.5v4M7.5 13.5h4M7.5 16.5h7"/>',
    mac: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M1.5 19.5h21"/>',
    restart: '<path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5"/>',
    trash: '<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l.9 12.2a1.5 1.5 0 0 0 1.5 1.3h6.2a1.5 1.5 0 0 0 1.5-1.3L17.5 7M10 11v6M14 11v6"/>',
    sparkle: '<path d="M12 3.5l1.6 4.4 4.4 1.6-4.4 1.6L12 15.5l-1.6-4.4L6 9.5l4.4-1.6zM18.5 15l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>',
    scan: '<path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16M7 12h10"/>',
    test: '<path d="M5 19l4-9 4 6 3-4 3 7"/><circle cx="17.5" cy="5.5" r="2"/>',
    rec: '<rect x="2.5" y="5.5" width="14" height="13" rx="3"/><path d="M16.5 10.5l5-3v9l-5-3"/>',
    bell: '<path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0"/>',
    gauge: '<path d="M4.6 17.5a8.5 8.5 0 1 1 14.8 0"/><path d="M12 14l3.6-4.2"/><circle cx="12" cy="14" r="1.3"/>',
    stack: '<rect x="3.5" y="4" width="17" height="6.5" rx="2"/><rect x="3.5" y="13.5" width="17" height="6.5" rx="2"/><path d="M7 7.25h.01M7 16.75h.01"/>',
    wrench: '<path d="M15 4.5a4.5 4.5 0 0 0-4.2 6.1L4.5 16.9a1.9 1.9 0 0 0 2.6 2.6l6.3-6.3A4.5 4.5 0 0 0 19.5 9l-2.7 2.7-2.6-.9-.9-2.6z"/>',
    chev: '<path d="M6 9.5l6 6 6-6"/>',
    left: '<path d="M14.5 6l-6 6 6 6"/>',
    right: '<path d="M9.5 6l6 6-6 6"/>',
    more: '<path d="M6 12h.01M12 12h.01M18 12h.01" stroke-width="3"/>',
    expand: '<path d="M14 4h6v6M10 20H4v-6M20 4l-6.5 6.5M4 20l6.5-6.5"/>',
    x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    link: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/>',
  };
  const ico = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${I[k]}</svg>`;

  // ---------- qué está mal ----------
  function problems(s) {
    const p = [];
    if (!s.plex.ok) p.push(['bad', `Plex no responde (código ${s.plex.codigo})`]);
    if (!s.threadfin.ok) p.push(['bad', `Threadfin no responde (código ${s.threadfin.codigo})`]);
    if (!s.dns.ok) p.push(['bad', 'AdGuard (DNS) no responde']);
    if (s.mac.ip && s.mac.ip !== '192.168.1.40') p.push(['bad', `El Mac tiene otra IP: ${s.mac.ip}`]);
    if (s.disco && s.disco.libre < 15e9) p.push(['bad', `Solo quedan ${GB(s.disco.libre)} GB libres`]);
    else if (s.disco && s.disco.libre < 40e9) p.push(['warn', `Quedan ${GB(s.disco.libre)} GB libres`]);
    if (!s.energia.cargador) p.push(['warn', `Sin cargador: batería al ${s.energia.bateria} %`]);
    if (!s.energia.despierto) p.push(['warn', 'El Mac se dormirá al cerrar la tapa']);
    if (s.guia.ultima && Date.now() - Date.parse(s.guia.ultima.replace(' ', 'T')) > 26 * 36e5) p.push(['warn', `La guía no se actualiza desde ${s.guia.ultima}`]);
    if (s.iptv.cortes_hoy >= 3) p.push(['warn', `El IPTV se ha cortado ${s.iptv.cortes_hoy} veces hoy`]);
    const lastBad = (s.grab.ultimas || []).find((r) => r.ok === false);
    if (lastBad) p.push(['warn', `Grabación con fallos: ${lastBad.t}`]);
    return p;
  }

  // ---------- pintar ----------
  let S = store.get('last'), busy = false, actResult = {}, feed = null;
  const running = new Set();   // órdenes enviadas que aún esperan respuesta (evita mandarlas dos veces)
  const TABS = ['resumen', 'grabaciones', 'mantenimiento', 'avisos'];
  let tab = TABS.includes(store.get('tab')) ? store.get('tab') : 'resumen';
  let slide = 0;
  const openG = store.get('grp', { servicios: true, proximas: true, avisos: true });

  // apariencia: color de acento y fondo, a elección
  const ACC = { verde: ['#8fd16a', 'Verde'], azul: ['#64b5ff', 'Azul'], morado: ['#c39bff', 'Morado'], rosa: ['#ff8fc7', 'Rosa'], naranja: ['#ffb25c', 'Naranja'], amarillo: ['#ffd84d', 'Amarillo'], blanco: ['#f2f2f2', 'Blanco'] };
  const BGS = { salon: ['linear-gradient(180deg,#5e6253,#b9ab92)', 'Salón'], noche: ['linear-gradient(180deg,#121826,#2a2a36)', 'Noche'], bosque: ['linear-gradient(180deg,#1e3326,#57704a)', 'Bosque'], arena: ['linear-gradient(180deg,#8a7a66,#d2bf9f)', 'Arena'] };
  function setLook(acc, bg) {
    if (acc) { if (!ACC[acc]) acc = 'verde'; document.documentElement.style.setProperty('--accent', ACC[acc][0]); store.set('accent', acc); }
    if (bg) { if (!BGS[bg]) bg = 'salon'; document.body.dataset.bg = bg; store.set('bg', bg); }
    document.querySelectorAll('[data-accent]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.accent === store.get('accent'))));
    document.querySelectorAll('[data-bg-go]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.bgGo === store.get('bg'))));
  }
  setLook(store.get('accent', 'verde'), store.get('bg', 'salon'));

  // ---------- ilustraciones propias (sin fotos): paisaje para la portada y campo de fútbol para las tarjetas ----------
  const TONES = {
    ok: ['#f6b23c', '#e0702a', '#5a3b2a', '#ffe7a3', '#8a6431', '#4d3b20', '#211d0e'],
    warn: ['#f5c75a', '#d0702c', '#4a2c1c', '#fff0b8', '#8b5a2b', '#55361c', '#24170c'],
    bad: ['#e0574a', '#8a2430', '#2a0f16', '#ffc0a8', '#6a2a2a', '#3e1a1e', '#1a0b0e'],
    rec: ['#2c4a8e', '#14204a', '#070b1c', '#dfe8ff', '#1d2b55', '#121a38', '#070a16'],
    disk: ['#57a39b', '#24524f', '#0d1c1e', '#d8fff6', '#2c5b55', '#1a3936', '#0a1716'],
  };
  function heroArt(k) {
    const [s1, s2, s3, sun, h1, h2, h3] = TONES[k];
    const lights = k === 'rec' ? `<g opacity=".55"><path d="M870 40L640 500h80z" fill="url(#beam)"/><path d="M990 60L860 500h70z" fill="url(#beam)"/><circle cx="870" cy="40" r="9" fill="#fff"/><circle cx="990" cy="60" r="8" fill="#fff"/></g>` : '';
    return `<svg viewBox="0 0 1200 500" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><defs>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${s3}"/><stop offset=".45" stop-color="${s2}"/><stop offset="1" stop-color="${s1}"/></linearGradient>
      <radialGradient id="glow"><stop offset="0" stop-color="${sun}" stop-opacity=".95"/><stop offset=".25" stop-color="${sun}" stop-opacity=".5"/><stop offset="1" stop-color="${sun}" stop-opacity="0"/></radialGradient>
      <linearGradient id="beam" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".9"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient></defs>
      <rect width="1200" height="500" fill="url(#sky)"/><circle cx="${k === 'rec' ? 930 : 860}" cy="${k === 'rec' ? 120 : 250}" r="330" fill="url(#glow)"/>${lights}
      <path d="M0 330C160 280 300 300 430 270s300-70 470-10 220 40 300 20V500H0z" fill="${h1}" opacity=".85"/>
      <path d="M0 390c140-40 260-20 400-50s330-50 480 0 250 30 320 10V500H0z" fill="${h2}"/>
      <path d="M0 450c200-30 380-10 560-30s420 0 640-20V500H0z" fill="${h3}"/></svg>`;
  }
  const COMP = [[/champions/i, 'Champions', ['#2b3fa8', '#120e3a']], [/europa league/i, 'Europa League', ['#f0712c', '#3b1608']], [/hypermotion/i, 'LaLiga Hypermotion', ['#2bb3a0', '#0b3530']], [/laliga|la liga/i, 'LaLiga', ['#ef3b36', '#5a0f12']], [/prensa/i, 'Rueda de prensa', ['#5c6b7a', '#1c232b']], [/f1|fórmula/i, 'Fórmula 1', ['#e10600', '#1a1a1a']]];
  function parseRec(t = '') {
    const c = COMP.find(([re]) => re.test(t));
    const h = [...t].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 360, 7);
    const kind = /resumen/i.test(t) ? 'Resumen' : /directo/i.test(t) ? 'Directo' : /prensa/i.test(t) ? 'Previa' : 'Grabación';
    let name = t.includes(':') ? t.split(':').slice(1).join(':') : t;
    name = name.replace(/\s*T\d\d\/\d\d.*$/, '').replace(/\s+-\s*$/, '').trim() || t;
    const j = t.match(/jornada (\d+)/i);
    return { comp: c ? c[1] : 'Plex', cols: c ? c[2] : [`hsl(${h} 45% 42%)`, `hsl(${(h + 40) % 360} 50% 14%)`], kind, name, j: j && j[1] };
  }
  const pitch = '<svg viewBox="0 0 200 250" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><circle cx="150" cy="40" r="120" fill="#fff" opacity=".1"/><g fill="none" stroke="#fff" stroke-opacity=".2" stroke-width="1.4"><rect x="18" y="14" width="164" height="222" rx="2"/><path d="M18 125h164"/><circle cx="100" cy="125" r="26"/><rect x="58" y="14" width="84" height="38"/><rect x="80" y="14" width="40" height="14"/><rect x="58" y="198" width="84" height="38"/><rect x="80" y="222" width="40" height="14"/></g></svg>';

  function svcs(s) {
    const disk = s.disco ? (s.disco.libre < 15e9 ? 'bad' : s.disco.libre < 40e9 ? 'warn' : 'ok') : 'ok';
    return [
      ['Plex', 'plex', ['#3a3a3a', '#111'], s.plex.ok ? 'ok' : 'bad', s.plex.ok ? `En marcha · ${s.plex.ms} ms` : `Caído · código ${s.plex.codigo}`],
      ['Sintonizador', 'tuner', ['#4f8df7', '#1d3f9a'], !s.threadfin.ok ? 'bad' : s.threadfin.ocupado ? 'warn' : 'ok', !s.threadfin.ok ? 'Threadfin no responde' : s.threadfin.ocupado ? `En uso${s.threadfin.canal ? ' · ' + s.threadfin.canal : ''}` : 'Libre · Threadfin listo'],
      ['IPTV', 'wave', ['#a46bf5', '#4b1fa0'], s.iptv.cortes_hoy >= 3 ? 'warn' : 'ok', s.iptv.cortes_hoy ? `${s.iptv.cortes_hoy} ${s.iptv.cortes_hoy === 1 ? 'corte' : 'cortes'} hoy · último ${s.iptv.ultimo_corte}` : 'Sin cortes hoy'],
      ['AdGuard', 'shield', ['#6fcf7a', '#1f7a3a'], s.dns.ok ? 'ok' : 'bad', s.dns.ok ? `El DNS responde · ${s.dns.ms} ms` : 'Sin DNS'],
      ['Disco', 'disk', ['#b8bcc4', '#5b616b'], disk, s.disco ? `${GB(s.disco.libre)} GB libres de ${GB(s.disco.total)} GB` : '–'],
      ['Energía', 'bolt', ['#ffd34d', '#e08a00'], !s.energia.cargador || !s.energia.despierto ? 'warn' : 'ok', `${s.energia.bateria ?? '–'} % · ${s.energia.cargador ? 'con cargador' : 'sin cargador'}${s.energia.despierto ? '' : ' · se dormirá'}`],
      ['Guía', 'guide', ['#ff6b5b', '#c0262b'], 'ok', s.guia.ultima ? `${day(Date.parse(s.guia.ultima.replace(' ', 'T')) / 1000)} ${s.guia.ultima.slice(11)} · ${Number(s.guia.programas || 0).toLocaleString('es-ES')} programas` : 'Sin registro'],
      ['Mac', 'mac', ['#8d96a3', '#39414d'], 'ok', s.mac.arranque ? `Encendido ${up(s.mac.arranque)} · ${s.mac.ip || 'sin red'}` : '–'],
    ];
  }
  const stIco = { ok: ico('ok'), warn: ico('warn'), bad: ico('warn') };

  function sidebarHtml(s, P, next) {
    const grp = (id, title, n, body) => `<div class="grp ${openG[id] ? 'open' : ''}"><button data-grp="${id}" aria-expanded="${!!openG[id]}">${title} <small>(${n})</small>${ico('chev')}</button><ul>${body}</ul></div>`;
    const item = (name, ic, cols, st, sub) => `<li class="it"><span class="ai" style="--a:${cols[0]};--b:${cols[1]}">${ico(ic)}</span><div><b>${esc(name)}</b><small class="${st}">${esc(sub)}${stIco[st] || ''}</small></div></li>`;
    return grp('servicios', 'Servicios', 8, svcs(s).map((x) => item(...x)).join(''))
      + (next.length ? grp('proximas', 'Próximas', next.length, next.map((r) => { const p = parseRec(r.t); return item(p.name, 'rec', p.cols, r.st === 'error' ? 'bad' : '', `${day(r.ini)} ${hm(r.ini)} · canal ${r.ch}${r.st === 'error' ? ' · choca con otra' : ''}`); }).join('')) : '')
      + (P.length ? grp('avisos', 'Avisos', P.length, P.map(([k, x]) => item(k === 'bad' ? 'Falla' : 'Aviso', 'warn', k === 'bad' ? ['#ff6b5b', '#a8202a'] : ['#ffc25c', '#c27a00'], k, x)).join('')) : '');
  }

  function render() {
    const app = $('#app');
    document.body.classList.toggle('unpaired', !cfg);
    if (!cfg) {
      app.innerHTML = `<section class="glass pair">${ico('link')}<h2>Empareja este dispositivo</h2>
        <p>Escanea con la cámara el código que muestra el Mac, o copia allí el enlace y pégalo aquí. Solo hace falta una vez: la clave se queda en este dispositivo y nunca pasa por ningún servidor.</p>
        <button class="btn white pair-btn" data-act="paste">${ico('link')}Pegar enlace</button>
        <form class="pair-form" hidden><input type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Pega aquí el enlace"><button class="btn white">Emparejar</button></form></section>`;
      return;
    }
    document.body.dataset.tab = tab;
    document.querySelectorAll('[data-tab-go]').forEach((b) => { const on = b.dataset.tabGo === tab; b.setAttribute('aria-selected', String(on)); b.classList.toggle('on', on && b.classList.contains('ob')); });
    if (!S) { app.innerHTML = '<div class="skel" style="height:330px"></div><div class="cards">' + '<div class="skel" style="aspect-ratio:4/5"></div>'.repeat(4) + '</div>'; updateSub(); return; }
    const s = S, P = problems(s), bad = P.filter((x) => x[0] === 'bad').length;
    const now = (s.grab.proximas || []).filter((r) => r.st === 'inprogress');
    const next = (s.grab.proximas || []).filter((r) => r.st !== 'inprogress');
    const ult = s.grab.ultimas || [];
    $('#macName').textContent = `Servidor de casa · ${s.mac.nombre || 'Mac'}`;
    $('#sbBody').innerHTML = sidebarHtml(s, P, next);
    $('#pip').className = `pip ${P.length ? 'on' : ''} ${bad ? '' : 'warn'}`;
    $('#macPip').className = `pip on ${bad ? 'bad' : P.length ? 'warn' : 'ok'}`;
    const body = tab === 'grabaciones' ? recsTab(now, next, ult) : tab === 'mantenimiento' ? toolsTab() : tab === 'avisos' ? avisosTab(P) : homeTab(s, P, bad, now, next, ult);
    app.innerHTML = body;
    updateSub(); scrollInd();
  }

  // portada en diapositivas: estado · próxima grabación · disco
  function homeTab(s, P, bad, now, next, ult) {
    const slides = [];
    const lvl = bad ? 'bad' : P.length ? 'warn' : 'ok';
    const sv = svcs(s);
    slides.push({ art: lvl, chips: sv.slice(0, 5).map(([n, , , st]) => `<span class="chip ${st}"><i></i>${n}</span>`).join('') + `<span class="chip">+${sv.length - 5}</span>`,
      title: !P.length ? 'Todo en orden' : bad ? (bad > 1 ? `${bad} cosas fallan` : 'Algo falla') : (P.length > 1 ? `${P.length} avisos` : 'Un aviso'),
      body: P.length ? `<ul>${P.map(([k, x]) => `<li class="${k}">${esc(x)}</li>`).join('')}</ul>` : `<p>Plex, Threadfin, IPTV, DNS y disco funcionan.${now.length ? ' Ahora mismo está grabando.' : ''} El Mac lleva ${s.mac.arranque ? up(s.mac.arranque) : '–'} encendido.</p>`,
      acts: `<button class="btn white" data-act="refresh">${ico('restart')}Actualizar</button><button class="btn" data-tab-go="mantenimiento">Mantenimiento</button>` });
    const nx = now[0] || next[0];
    if (nx) {
      const p = parseRec(nx.t), live = nx.st === 'inprogress';
      slides.push({ art: 'rec', chips: `<span class="chip">${esc(p.comp)}</span><span class="chip">${esc(p.kind)}${p.j ? ' · Jornada ' + p.j : ''}</span><span class="chip">Canal ${esc(nx.ch)}</span>${live ? '<span class="chip bad"><i></i>Grabando</span>' : ''}`,
        title: esc(p.name), body: `<p>${live ? `Grabando ahora hasta las ${hm(nx.fin)}.` : `${day(nx.ini)[0].toUpperCase() + day(nx.ini).slice(1)} a las ${hm(nx.ini)}${nx.fin ? ` · ${dur(nx.fin - nx.ini)}` : ''}.`}${next.length > 1 ? ` Hay ${next.length} programadas.` : ''}</p>`,
        acts: `<button class="btn white" data-tab-go="grabaciones">${ico('rec')}Ver grabaciones</button>` });
    }
    if (s.disco) {
      const pct = Math.round(100 * (1 - s.disco.libre / s.disco.total));
      slides.push({ art: 'disk', chips: `<span class="chip ${s.disco.libre < 15e9 ? 'bad' : s.disco.libre < 40e9 ? 'warn' : ''}"><i></i>Disco</span><span class="chip">Grabaciones ${GB(s.disco.grabaciones || 0)} GB</span>`,
        title: `${GB(s.disco.libre)} GB libres`, body: `<p>De ${GB(s.disco.total)} GB, usado al ${pct} %. Las cachés y los registros viejos se pueden borrar sin perder nada.</p><div class="meter"><b style="width:${pct}%"></b></div>`,
        acts: `<button class="btn white" data-act="clean">${ico('sparkle')}Limpiar disco</button>` });
    }
    slide = (slide + slides.length) % slides.length;
    const h = slides[slide];
    return `<section class="hero"><div class="art">${heroArt(h.art)}</div><div class="chips">${h.chips}</div>
        <h2>${h.title}</h2>${h.body}
        <div class="hacts">${h.acts}<button class="rb" data-tab-go="avisos" aria-label="Avisos">${ico('more')}</button>
          ${slides.length > 1 ? `<div class="hnav"><span class="dots">${slides.map((_, i) => `<i class="${i === slide ? 'on' : ''}"></i>`).join('')}</span><button class="rb" data-slide="-1" aria-label="Anterior">${ico('left')}</button><button class="rb" data-slide="1" aria-label="Siguiente">${ico('right')}</button></div>` : ''}</div></section>
      ${ult.length || now.length ? `<section><div class="sh"><h3>Últimas grabaciones</h3><small>${ult.length}</small><button class="btn sm" data-tab-go="grabaciones">Ver todas</button></div><div class="cards row1">${now.map(liveCard).join('')}${ult.map(recCard).join('')}</div></section>` : ''}`;
  }
  function liveCard(r) {
    const p = parseRec(r.t);
    return `<article class="card" style="--a:${p.cols[0]};--b:${p.cols[1]}"><div class="art">${pitch}</div><span class="chip bad"><span class="live-dot"></span>Grabando</span>
      <h4>${esc(p.name)}</h4><p>Canal ${esc(r.ch)} · hasta las ${hm(r.fin)}</p></article>`;
  }
  function nextCard(r) {
    const p = parseRec(r.t);
    return `<article class="card" style="--a:${p.cols[0]};--b:${p.cols[1]}"><div class="art">${pitch}</div><span class="chip">${esc(p.comp)}</span>
      <h4>${esc(p.name)}</h4><p>${day(r.ini)} ${hm(r.ini)} · canal ${esc(r.ch)}${r.st === 'error' ? ' · <span class="why">choca con otra</span>' : ''}</p></article>`;
  }
  function recCard(r) {
    const p = parseRec(r.t);
    const st = r.ok === true ? 'Revisada: bien' : r.ok === false ? 'Con fallos' : 'Sin revisar';
    return `<article class="card" style="--a:${p.cols[0]};--b:${p.cols[1]}"><div class="art">${pitch}</div>
      <span class="chip ${r.ok === false ? 'bad' : r.ok ? '' : 'warn'}"><i></i>${esc(p.comp)}</span>
      <button class="rb sm" data-open aria-label="Detalles" title="Detalles">${ico('expand')}</button>
      <div class="more"><dl><dt>Grabación</dt><dd>${esc(r.t)}</dd><dt>Cuándo</dt><dd>${r.ini ? `${day(r.ini)} a las ${hm(r.ini)}` : '–'}${r.dur ? ` · ${dur(r.dur)}` : ''}</dd><dt>Estado</dt><dd>${st}${r.visto ? ' · vista' : ''}</dd>${r.fallo ? `<dt>Fallo</dt><dd>${esc(r.fallo)}</dd>` : ''}</dl></div>
      <h4>${esc(p.name)}</h4><p>${esc(p.kind)}${p.j ? ` · J${p.j}` : ''} · ${r.ini ? day(r.ini) : ''}${r.dur ? ` · ${dur(r.dur)}` : ''}${r.fallo ? `<br><span class="why">${esc(r.fallo)}</span>` : `<br>${st}`}</p>
      ${r.rk ? `<button class="fab" data-del="${esc(r.rk)}" data-confirm aria-label="Borrar de Plex y del disco" title="Borrar de Plex y del disco">${ico('trash')}<span>¿Borrar?</span></button>` : ''}</article>`;
  }
  function recsTab(now, next, ult) {
    const sec = (t, n, cards) => `<section><div class="sh"><h3>${t}</h3><small>${n}</small></div><div class="cards">${cards}</div></section>`;
    const out = (now.length ? sec('Grabando ahora', now.length, now.map(liveCard).join('')) : '')
      + (next.length ? sec('Próximas', next.length, next.map(nextCard).join('')) : '')
      + (ult.length ? sec('Últimas', ult.length, ult.map(recCard).join('')) : '');
    return out || `<section class="glass"><p class="empty">${S.grab.vinculado ? 'No hay grabaciones programadas ni hechas.' : 'Vincula el revisor de grabaciones con Plex para ver aquí las programadas.'}</p></section>`;
  }
  function toolsTab() {
    const tool = (cmd, ic, cols, name, sub, label, danger) => `<article class="glass tool"><span class="ai" style="--a:${cols[0]};--b:${cols[1]}">${ico(ic)}</span><div><b>${name}</b><small>${sub}</small></div>${tbtn(cmd, name, label, danger)}</article>`;
    return `<section><div class="sh"><h3>Mantenimiento</h3><small>lo que reinicia pide confirmar con un segundo toque</small></div>
      <div class="tools">
        ${tool('reinicia_threadfin', 'restart', ['#4f8df7', '#1d3f9a'], 'Reiniciar Threadfin', 'Si los canales no cargan o se repiten', 'Reiniciar', true)}
        ${tool('reinicia_plex', 'plex', ['#3a3a3a', '#111'], 'Reiniciar Plex', 'Si Plex no responde. No lo hace si está grabando', 'Reiniciar', true)}
        ${tool('prueba_iptv', 'test', ['#a46bf5', '#4b1fa0'], 'Probar el IPTV', '10 s del canal 1: velocidad de la señal', 'Probar')}
        ${tool('revisa_grabaciones', 'scan', ['#6fcf7a', '#1f7a3a'], 'Revisar grabaciones', 'Analiza ya las que falten', 'Revisar')}
      </div>
      ${Object.entries(actResult).map(([, r]) => `<div class="glass note ${r.ok ? 'ok' : 'bad'}"><span>${esc(r.texto)}</span>${r.ocupado ? tbtn('reinicia_plex:forzar', 'Reiniciar Plex igualmente', 'Reiniciar igualmente', true) : ''}</div>`).join('')}</section>
      <section>${clean ? cleanHtml() : `<div class="glass tool" style="min-height:0"><span class="ai" style="--a:#b8bcc4;--b:#5b616b">${ico('sparkle')}</span><div><b>Limpiar disco</b><small>Cachés, registros viejos y archivos de pruebas. Primero mira cuánto ocupa cada cosa; no borra nada hasta que confirmes.</small></div><button class="btn white" data-act="clean">${ico('sparkle')}Mirar qué se puede borrar</button></div>`}</section>`;
  }
  function avisosTab(P) {
    return `<section><div class="sh"><h3>Ahora</h3><small>${P.length || 'nada'}</small></div><div class="glass list">${P.length ? P.map(([k, x]) => `<div class="li"><span class="ai" style="--a:${k === 'bad' ? '#ff6b5b' : '#ffc25c'};--b:${k === 'bad' ? '#a8202a' : '#c27a00'};width:34px;height:34px;border-radius:9px">${ico('warn')}</span><div><b>${esc(x)}</b></div><span></span></div>`).join('') : '<p class="empty">Todo en orden: no hay nada que avisar.</p>'}</div></section>
      ${cfg.v ? `<section><div class="sh"><h3>Vigilancia</h3><small>últimas 12 h</small></div><div class="glass list" id="feed">${feedHtml()}</div></section>` : ''}`;
  }
  // botón de acción; los que reinician o borran piden un segundo toque para confirmar
  const tbtn = (cmd, name, label, danger) => `<button class="btn ${danger ? '' : 'white'}${running.has(cmd.split(':')[0]) ? ' busy' : ''}" data-cmd="${cmd}" data-label="${esc(name)}"${danger ? ' data-confirm' : ''}>${label}</button>`;

  // ---------- limpiar el disco ----------
  let clean = null;   // null · {loading} · {items, sel:Set} · {error}
  const fmtB = (b) => (b == null ? '' : b >= 1e9 ? `${(b / 1e9).toFixed(1).replace('.', ',')} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : b > 0 ? '<1 MB' : 'vacío');
  function cleanHtml() {
    const head = `<div class="ch"><b>Limpiar disco</b><button class="rb sm" data-act="clean-close" aria-label="Cerrar" title="Cerrar (Esc)">${ico('x')}</button></div>`;
    if (clean.loading) return `<div class="glass clean">${head}<p class="empty"><span class="spinner"></span>&nbsp; Mirando qué se puede borrar…</p></div>`;
    if (clean.error) return `<div class="glass clean">${head}<p class="empty">${esc(clean.error)}</p></div>`;
    const sel = clean.items.filter((i) => clean.sel.has(i.id));
    const total = sel.reduce((a, i) => a + (i.b || 0), 0);
    const rows = clean.items.map((i) => `<label class="ck ${i.no ? 'no' : ''}"><input type="checkbox" data-clean="${esc(i.id)}" ${clean.sel.has(i.id) ? 'checked' : ''} ${i.no ? 'disabled' : ''}><div><b>${esc(i.n)}</b><small>${esc(i.d)}</small></div><span class="sz">${i.no ? '' : esc(fmtB(i.b))}</span></label>`).join('');
    const hint = `${clean.items.some((i) => !i.def && !i.no) ? 'Lo de las pruebas y UHF no viene marcado: márcalo solo si ya no lo quieres. ' : ''}Esto no toca las grabaciones de Plex: esas se borran una a una con su papelera.`;
    return `<div class="glass clean">${head}${rows}<div class="cf"><small>${hint}</small>${sel.length ? tbtn('limpieza', 'Limpiar disco', total ? `Liberar ${fmtB(total)}` : 'Limpiar', true) : '<button class="btn" disabled>Liberar</button>'}</div></div>`;
  }
  async function openClean() {
    if (!cfg || clean?.loading) return;
    clean = { loading: true }; setTab('mantenimiento');
    try {
      const r = await send('limpieza', {});
      clean = { items: r.items, sel: new Set(r.items.filter((i) => i.def && !i.no).map((i) => i.id)) };
    } catch (e) { clean = { error: e.message }; }
    render();
  }

  function feedHtml() {
    if (feed === null) return '<p class="empty">Cargando…</p>';
    if (!feed.length) return '<p class="empty">Sin avisos: nada que contar.</p>';
    return feed.slice(0, 12).map((e) => `<div class="li"><time>${hm(e.time)}</time><div><b>${esc(e.title || 'Aviso')}</b><p>${esc((e.message || '').slice(0, 300))}</p></div><span></span></div>`).join('');
  }

  // ---------- pestañas, desplazamiento y ventanas emergentes ----------
  function setTab(t) {
    if (!TABS.includes(t)) return;
    const changed = t !== tab;
    tab = t; store.set('tab', t); render();
    if (changed) { $('#scroller').scrollTop = 0; scrollTo(0, 0); const a = $('#app'); a.classList.remove('fade'); void a.offsetWidth; a.classList.add('fade'); }
  }
  function updateSub() {
    const txt = busy ? 'Preguntando al Mac…' : S ? `Datos del Mac ${ago(S.ts)}` : 'Sin datos todavía';
    $('#stamp span').textContent = txt;
    $('#mSub').textContent = S ? `${S.mac.nombre || 'Mac'} · ${txt.toLowerCase()}` : txt;
  }
  function scrollInd() {
    const sc = $('#scroller'), ind = $('.sind'), th = $('#thumb');
    const h = ind.clientHeight - 8, ratio = sc.clientHeight / sc.scrollHeight;
    ind.classList.toggle('none', ratio >= 1);
    const th_h = Math.max(36, h * Math.min(1, ratio));
    th.style.height = th_h + 'px';
    th.style.top = 4 + (h - th_h) * (sc.scrollTop / Math.max(1, sc.scrollHeight - sc.clientHeight)) + 'px';
  }
  $('#scroller').addEventListener('scroll', scrollInd, { passive: true });
  addEventListener('resize', () => { scrollInd(); closePop(); });

  function closePop() { $('#pop').hidden = true; }
  function openPop(kind, from) {
    const p = $('#pop');
    if (!p.hidden && p.dataset.kind === kind) return closePop();
    p.dataset.kind = kind;
    if (kind === 'look') p.innerHTML = `<h5>Color de acento</h5><div class="sw">${Object.entries(ACC).map(([k, [c, n]]) => `<button data-accent="${k}" style="--c:${c}" aria-label="${n}" title="${n}"></button>`).join('')}</div>
      <h5>Fondo</h5><div class="sw bgs">${Object.entries(BGS).map(([k, [c, n]]) => `<button data-bg-go="${k}" style="--c:${c}" aria-label="${n}" title="${n}"></button>`).join('')}</div>`;
    if (kind === 'help') p.innerHTML = `<h5>Atajos de teclado</h5><dl><dt>⌘R</dt><dd>Actualizar</dd><dt>⌘1–4</dt><dd>Cambiar de pestaña</dd><dt>← →</dt><dd>Diapositivas de la portada</dd><dt>Esc</dt><dd>Cancelar o cerrar</dd></dl>
      <h5 style="margin-top:14px">Seguridad</h5><p>Las órdenes viajan cifradas de punta a punta entre el Mac y este dispositivo. Lo que borra o reinicia pide un segundo toque.</p>`;
    if (kind === 'menu') p.innerHTML = `<button class="mi" data-act="refresh">${ico('restart')}Actualizar ahora</button><button class="mi" data-act="clean">${ico('sparkle')}Limpiar disco</button><button class="mi danger" data-act="unpair">${ico('link')}Desemparejar este dispositivo</button>`;
    setLook();
    p.hidden = false;
    const r = from.getBoundingClientRect(), pw = p.offsetWidth, ph = p.offsetHeight;
    const right = from.closest('.orn');
    p.style.left = Math.min(innerWidth - pw - 12, right ? r.right + 12 : r.left) + 'px';
    p.style.top = Math.max(12, Math.min(innerHeight - ph - 12, right ? r.top + r.height / 2 - ph / 2 : r.bottom + 10)) + 'px';
  }

  // ---------- refrescar ----------
  async function refresh(manual = false) {
    if (!cfg || busy) return;
    busy = true; $('#refresh').classList.add('spin'); updateSub();
    try {
      S = await send('estado'); store.set('last', S);
      if (manual) toast('Actualizado');
    } catch (e) { toast(e.message); }
    busy = false; $('#refresh').classList.remove('spin'); render();
    loadFeed();
  }
  async function loadFeed() {
    if (!cfg?.v) return;
    try {
      const txt = await fetch(`${NTFY}/${cfg.v}/json?poll=1&since=12h`, { cache: 'no-store' }).then((r) => r.text());
      feed = txt.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === 'message').reverse();
    } catch { feed = feed || []; }
    const f = $('#feed'); if (f) f.innerHTML = feedHtml();
  }

  // ---------- acciones: lo que reinicia o borra pide un segundo toque ----------
  let armT = null;
  function disarm() {
    clearTimeout(armT);
    document.querySelectorAll('.armed').forEach((b) => { b.classList.remove('armed'); if (b.dataset.orig) { b.innerHTML = b.dataset.orig; delete b.dataset.orig; } });
  }
  function confirmed(btn) {
    if (btn.classList.contains('armed')) { disarm(); return true; }
    disarm();
    btn.classList.add('armed');
    if (btn.classList.contains('btn')) { btn.dataset.orig = btn.innerHTML; btn.textContent = 'Toca otra vez para confirmar'; }
    navigator.vibrate?.(8);
    armT = setTimeout(disarm, 4000);
    return false;
  }
  async function run(btn) {
    const [cmd, flag] = btn.dataset.cmd.split(':');
    if (running.has(cmd)) return;
    running.add(cmd); btn.classList.add('busy');
    toast(`${btn.dataset.label}…`);
    try {
      const r = await send(cmd, cmd === 'limpieza' ? { ids: [...clean.sel] } : flag === 'forzar' ? { forzar: true } : {});
      if (cmd === 'limpieza') { clean = null; if (S?.disco && r.libre) { S.disco.libre = r.libre; store.set('last', S); } }
      actResult = { [cmd]: r };
      toast(r.texto);
      if (cmd.startsWith('reinicia')) setTimeout(() => refresh(), 1500);
    } catch (e) { actResult = { [cmd]: { ok: false, texto: e.message } }; toast(e.message); }
    running.delete(cmd);
    render();
  }

  document.addEventListener('click', (e) => {
    const tg = e.target;
    const del = tg.closest('[data-del]'); if (del) { if (confirmed(del)) delRec(del); return; }
    const cb = tg.closest('[data-cmd]'); if (cb) { if (!cb.hasAttribute('data-confirm') || confirmed(cb)) run(cb); return; }
    disarm();
    if (!tg.closest('#pop') && !tg.closest('[data-pop]')) closePop();
    const pp = tg.closest('[data-pop]'); if (pp) { openPop(pp.dataset.pop, pp); return; }
    const tb = tg.closest('[data-tab-go]'); if (tb) { closePop(); setTab(tb.dataset.tabGo); return; }
    const g = tg.closest('[data-grp]'); if (g) { openG[g.dataset.grp] = !openG[g.dataset.grp]; store.set('grp', openG); render(); return; }
    const sl = tg.closest('[data-slide]'); if (sl) { slide += +sl.dataset.slide; render(); return; }
    const op = tg.closest('[data-open]'); if (op) { op.closest('.card').classList.toggle('open'); return; }
    if (tg.closest('#refresh') || tg.closest('[data-act="refresh"]')) { closePop(); refresh(true); }
    if (tg.closest('[data-act="clean"]')) { closePop(); openClean(); }
    if (tg.closest('[data-act="clean-close"]')) { clean = null; render(); }
    const ac = tg.closest('[data-accent]'); if (ac) setLook(ac.dataset.accent);
    const bg = tg.closest('[data-bg-go]'); if (bg) setLook(null, bg.dataset.bgGo);
    if (tg.closest('[data-act="paste"]')) pastePair();
    if (tg.closest('[data-act="unpair"]') && confirm('¿Desemparejar este dispositivo? Necesitarás el enlace del Mac para volver a usar el panel.')) {
      store.set('cfg', null); store.set('last', null); location.reload();
    }
  });
  document.addEventListener('change', (e) => {
    const c = e.target.closest?.('[data-clean]');
    if (!c || !clean?.sel) return;
    const id = c.dataset.clean;
    c.checked ? clean.sel.add(id) : clean.sel.delete(id);
    render(); $(`[data-clean="${id}"]`)?.focus();
  });
  // atajos de teclado
  document.addEventListener('keydown', (e) => {
    if (e.target.closest?.('input, textarea')) return;
    const k = e.key.toLowerCase();
    if ((e.metaKey || e.ctrlKey) && k === 'r' && !e.shiftKey) { e.preventDefault(); refresh(true); }
    else if ((e.metaKey || e.ctrlKey) && /^[1-4]$/.test(k)) { e.preventDefault(); setTab(TABS[+k - 1]); }
    else if (tab === 'resumen' && (k === 'arrowleft' || k === 'arrowright') && !e.metaKey) { slide += k === 'arrowleft' ? -1 : 1; render(); }
    else if (k === 'escape') { if (!$('#pop').hidden) closePop(); else if (document.querySelector('.armed')) disarm(); else if (document.querySelector('.card.open')) document.querySelectorAll('.card.open').forEach((c) => c.classList.remove('open')); else if (clean) { clean = null; render(); } }
  });

  // ---------- borrar una grabación (segundo toque en la papelera) ----------
  async function delRec(btn) {
    const rk = btn.dataset.del;
    if (btn.classList.contains('busy') || running.has('del' + rk)) return;
    running.add('del' + rk);
    btn.classList.add('busy');
    btn.closest('.card')?.classList.add('going');
    toast('Borrando…');
    try {
      const r = await send('borra_grabacion', { rk });
      toast(r.texto);
      if (r.ok && S?.grab?.ultimas) { S.grab.ultimas = S.grab.ultimas.filter((x) => String(x.rk) !== rk); store.set('last', S); }
    } catch (e) { toast(e.message); }
    running.delete('del' + rk);
    render();
  }

  // ---------- emparejar pegando el enlace (sirve también en la app instalada) ----------
  function pairDone(ok) {
    if (!ok) { toast('Ese enlace no vale: copia de nuevo el del Mac'); return; }
    toast('Emparejado con el Mac'); setTimeout(() => location.reload(), 600);
  }
  async function pastePair() {
    const form = $('.pair-form');
    try {
      const t = await navigator.clipboard.readText();
      if (pairFrom(t)) return pairDone(true);
    } catch { /* sin permiso: se pega a mano */ }
    form.hidden = false; $('.pair-btn').hidden = true; form.querySelector('input').focus();
  }
  document.addEventListener('submit', (e) => {
    if (!e.target.closest('.pair-form')) return;
    e.preventDefault(); pairDone(pairFrom(e.target.querySelector('input').value));
  });
  document.addEventListener('paste', (e) => {
    if (!e.target.closest?.('.pair-form')) return;
    const t = e.clipboardData?.getData('text');
    if (t && pairFrom(t)) { e.preventDefault(); pairDone(true); }
  });

  // ---------- aviso ----------
  let toastT;
  function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('on'), 3200); }

  // ---------- arranque ----------
  render();
  if (cfg) {
    refresh();
    // mientras miras el panel, se pone al día cada 3 min (ntfy tiene un límite de mensajes diario)
    setInterval(() => { if (!document.hidden) refresh(); }, 180e3);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && (!S || Date.now() / 1000 - S.ts > 60)) refresh(); });
    setInterval(updateSub, 20e3);
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
