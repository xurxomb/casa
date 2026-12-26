/* MiHOME · panel del servidor de casa
   El panel no habla directamente con el Mac: le deja órdenes cifradas en un tema de ntfy
   y lee las respuestas en otro. El Mac (mac/casa_agente.py) escucha y responde.
   La clave viaja solo en el enlace de emparejado (#s=…), que nunca llega a ningún servidor. */
(() => {
  'use strict';
  const NTFY = 'https://ntfy.sh';
  // desde el 17-12-2026 ntfy.sh no deja publicar desde una web de otro sitio (leer sí): las órdenes salen por un Worker de Cloudflare
  const RELAY = 'https://mihome-reenvio.xurxomoba.workers.dev';
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // calidad real (resolución y bitrate del vídeo) y rapidez: lo que tarda en empezar a llegar (mediana de 24 h)
  const coma = (n) => String(n).replace('.', ',');
  const chInfo = (f) => [f.r, f.b != null ? `${coma(f.b)} Mbit/s` : null, f.f != null ? `responde ${coma(f.f)} s` : null,
    f.x != null && f.x < 3 ? 'llega justo' : null].filter(Boolean).map((t) => esc(t).replace(/ /g, '\u00a0')).join(' · ');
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
  const WAIT = { estado: 25e3, reinicia_plex: 110e3, reinicia_threadfin: 40e3, prueba_iptv: 45e3, revisa_grabaciones: 25e3, borra_grabacion: 40e3, limpieza: 150e3, canales: 25e3, comprueba_canales: 100e3, internet: 25e3, velocidad: 120e3, red: 25e3, red_ajusta: 25e3, copia: 300e3, reinicia_agente: 25e3, actualiza_guia: 25e3, salud: 220e3, sensores: 120e3, sensor_nombre: 25e3, informe: 25e3, luz: 25e3, apple: 45e3, todo: 60e3 };
  const seen = new Set();
  async function send(cmd, args = {}) {
    const id = crypto.randomUUID();
    const since = Math.floor(Date.now() / 1000) - 3;
    const body = await seal({ dir: 'ord', id, ts: Date.now(), cmd, args });
    let r = await fetch(`${RELAY}/${cfg.t}-ord`, { method: 'POST', body }).catch(() => null);
    if (!r) r = await fetch(`${NTFY}/${cfg.t}-ord`, { method: 'POST', body }).catch(() => null);
    if (!r) throw new Error('No llego a ntfy: ¿hay internet en el móvil?');
    if (r.status === 403) throw new Error('ntfy no deja enviar órdenes desde la web y el reenviador de Cloudflare no responde');
    if (!r.ok) {
      const dia = r.status === 429 && (await r.json().catch(() => ({}))).code === 42908;
      throw new Error(dia ? 'Se han agotado los mensajes de hoy en ntfy: MiHOME volverá a responder mañana' : r.status === 429 ? 'ntfy pide calma: demasiadas peticiones, espera un minuto' : `ntfy respondió ${r.status}`);
    }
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
    casa: '<path d="M4 11l8-7 8 7v9h-5v-6H9v6H4z"/>',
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
    wifi: '<path d="M2.5 9a14 14 0 0 1 19 0M5.5 12.3a9.5 9.5 0 0 1 13 0M8.6 15.6a5 5 0 0 1 6.8 0"/><path d="M12 19h.01" stroke-width="3"/>',
    eye: '<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/>',
    eyeoff: '<path d="M3 3l18 18M10.6 5.6A10 10 0 0 1 12 5.5c6.4 0 10 6.5 10 6.5a17 17 0 0 1-3.1 3.9M6.6 6.6C3.7 8.4 2 12 2 12s3.6 6.5 10 6.5c1.6 0 3-.4 4.3-1"/><path d="M9.9 9.9a2.8 2.8 0 0 0 4 4"/>',
    pen: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
    save: '<path d="M5 4h11l3 3v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1z"/><path d="M8 4v5h7V4M8 20v-6h8v6"/>',
    repeat: '<path d="M4 11V9.5A3.5 3.5 0 0 1 7.5 6H19M16 3l3 3-3 3M20 13v1.5a3.5 3.5 0 0 1-3.5 3.5H5M8 21l-3-3 3-3"/>',
    thermo: '<path d="M10 4.5a2 2 0 0 1 4 0v9.3a4 4 0 1 1-4 0z"/><path d="M12 10v6.5"/>',
    battery: '<rect x="2.5" y="7" width="17" height="10" rx="2.5"/><path d="M21.5 10.5v3M6 10.5v3M9.5 10.5v3"/>',
    chip: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/><path d="M9.5 3v3.5M14.5 3v3.5M9.5 17.5V21M14.5 17.5V21M3 9.5h3.5M3 14.5h3.5M17.5 9.5H21M17.5 14.5H21"/>',
    memory: '<rect x="3" y="7" width="18" height="10" rx="1.5"/><path d="M7 10.5v3M11 10.5v3M15 10.5v3M6 17v2.5M18 17v2.5"/>',
    update: '<path d="M12 4v11M7.5 10.5L12 15l4.5-4.5"/><path d="M4.5 16.5v2a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-2"/>',
    bulb: '<path d="M9 18h6M10 21h4M8.6 14.6A6 6 0 1 1 15.4 14.6c-.6.5-.9 1-.9 1.7v1.2h-5v-1.2c0-.7-.3-1.2-.9-1.7z"/>',
    drop: '<path d="M12 3.5s6 6.3 6 10.5a6 6 0 0 1-12 0c0-4.2 6-10.5 6-10.5z"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.6"/><path d="M11 18.5h2"/>',
    tv: '<rect x="2.5" y="4.5" width="19" height="12.5" rx="2"/><path d="M8 20.5h8"/>',
    net: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/>',
    lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>',
    link: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/>',
  };
  const ico = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${I[k]}</svg>`;

  // ---------- qué está mal ----------
  function problems(s) {
    const p = [];
    if (!s.plex.ok) p.push(['bad', `Plex no responde (código ${s.plex.codigo})`, 'f']);
    if (!s.threadfin.ok) p.push(['bad', `Threadfin no responde (código ${s.threadfin.codigo})`, 'f']);
    if (!s.dns.ok) p.push(['bad', 'AdGuard (DNS) no responde']);
    if (s.tailscale && !s.tailscale.ok) p.push(['warn', 'Tailscale está desconectado: no podrás entrar al Mac desde fuera']);
    if (s.uhf && !s.uhf.ok) p.push(['warn', s.uhf.corre ? 'UHF Server no responde' : 'UHF Server está cerrado', 'f']);
    if (s.uhf?.ok && s.uhf.descargas) p.push(['warn', 'UHF Server se abre desde Descargas: si se reinicia el Mac no arrancará solo', 'f']);
    if (s.mac.ip && s.mac.ip !== '192.168.1.40') p.push(['bad', `El Mac tiene otra IP: ${s.mac.ip}`]);
    if (s.disco && s.disco.libre < 15e9) p.push(['bad', `Solo quedan ${GB(s.disco.libre)} GB libres`]);
    else if (s.disco && s.disco.libre < 40e9) p.push(['warn', `Quedan ${GB(s.disco.libre)} GB libres`]);
    if (s.externo && !s.externo.ok) p.push(['warn', `El disco externo no está conectado${s.externo.pend ? `: ${s.externo.pend} ${s.externo.pend > 1 ? 'grabaciones esperan' : 'grabación espera'} en el Mac` : ''}`]);
    if (!s.energia.cargador) p.push(['warn', `Sin cargador: batería al ${s.energia.bateria} %`]);
    if (!s.energia.despierto) p.push(['warn', 'El Mac se dormirá al cerrar la tapa']);
    if (s.guia.ultima && Date.now() - Date.parse(s.guia.ultima.replace(' ', 'T')) > 26 * 36e5) p.push(['warn', `La guía no se actualiza desde ${s.guia.ultima}`, 'f']);
    if (s.iptv.cortes_hoy >= 3) p.push(['warn', `El IPTV se ha cortado ${s.iptv.cortes_hoy} veces hoy`, 'f']);
    if (SAL?.bat?.cap && SAL.bat.cap < 80) p.push(['warn', `La batería del Mac ha bajado al ${SAL.bat.cap} % de su capacidad`]);
    if (SAL?.temp?.chip > 90) p.push(['warn', `El chip del Mac está a ${Math.round(SAL.temp.chip)} °C`]);
    if (SAL?.smart && SAL.smart !== 'Verified') p.push(['bad', `El disco del Mac da un aviso SMART: ${SAL.smart}`]);
    const lastBad = (s.grab.ultimas || []).find((r) => r.ok === false);
    if (lastBad) p.push(['warn', `Grabación con fallos: ${lastBad.t}`, 'f']);
    return p;
  }


  // ---------- las tres partes: Casa (lo de cada día), Grabaciones y Servidor (el detalle) ----------
  const VISTAS = ['casa', 'futbol', 'servidor'];
  const TIT = { casa: 'MiHOME', futbol: 'Grabaciones', servidor: 'Servidor' };
  let vista = VISTAS.includes(location.hash.slice(1)) ? location.hash.slice(1) : store.get('vista', 'casa');
  if (!VISTAS.includes(vista)) vista = 'casa';
  const scrolls = { casa: 0, futbol: 0, servidor: 0 };
  const problemsOf = (s, v) => problems(s).filter((x) => v === 'casa' || (x[2] === 'f') === (v === 'futbol'));
  const nivel = (P) => (P.some((x) => x[0] === 'bad') ? 'bad' : P.length ? 'warn' : 'ok');
  function pintaVista() {
    document.body.dataset.vista = vista;
    document.title = TIT[vista];
    $('.ttl h1').innerHTML = vista === 'casa' ? 'Mi<em>HOME</em>' : TIT[vista];
    document.querySelectorAll('#nav [data-vista]').forEach((b) => {
      const v = b.dataset.vista, on = v === vista, lv = S && v !== 'casa' ? nivel(problemsOf(S, v)) : 'ok';
      b.setAttribute('aria-selected', on); b.tabIndex = on ? 0 : -1;
      b.querySelector('i').className = lv;
      b.setAttribute('aria-label', b.textContent + (lv === 'ok' ? '' : lv === 'bad' ? ', algo falla' : ', con avisos'));
    });
    document.querySelectorAll('.vista').forEach((v) => { v.hidden = v.dataset.v !== vista; });
  }
  const quieto = matchMedia('(prefers-reduced-motion: reduce)');
  function ponVista(v) {
    if (v === vista) { scrollTo({ top: 0, behavior: quieto.matches ? 'instant' : 'smooth' }); return; }
    scrolls[vista] = scrollY;
    const dir = VISTAS.indexOf(v) > VISTAS.indexOf(vista) ? 1 : -1;
    vista = v; store.set('vista', v); disarm();
    pintaVista(); updateSub();
    scrollTo(0, scrolls[v]);
    const el = document.querySelector(`.vista[data-v="${v}"]`);
    if (el && !quieto.matches) el.animate([{ opacity: 0, transform: `translateX(${dir * 28}px)` }, { opacity: 1, transform: 'none' }], { duration: 320, easing: 'cubic-bezier(.22,1,.36,1)' });
  }
  function montaMenu() {
    // lo crea el código, no el HTML: así una página guardada de antes no se queda sin él al actualizar
    document.body.insertAdjacentHTML('beforeend', `<nav class="nav" id="nav" role="tablist" aria-label="Secciones">${
      [['casa', 'casa', 'Casa'], ['futbol', 'rec', 'Grabaciones'], ['servidor', 'stack', 'Servidor']].map(([v, ic, n]) => `<button role="tab" data-vista="${v}">${ico(ic)}<span>${n}</span><i></i></button>`).join('')}</nav>`);
    const g = $('#nav');
    pintaVista();
    window.Cristal?.viaja(g, '[aria-selected="true"]', '[role="tab"]');
    g.addEventListener('click', (e) => { const b = e.target.closest('[data-vista]'); if (b) ponVista(b.dataset.vista); });
    g.addEventListener('keydown', (e) => {
      const d = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
      if (!d) return;
      e.preventDefault(); ponVista(VISTAS[(VISTAS.indexOf(vista) + d + VISTAS.length) % VISTAS.length]); g.querySelector('[aria-selected="true"]').focus();
    });
    addEventListener('hashchange', () => { const v = location.hash.slice(1); if (VISTAS.includes(v)) ponVista(v); });
  }

  // ---------- escudos: los partidos de MiFU (mismo dominio) ----------
  let MF = null;
  // escudos en blanco de footylogos (LaLiga y Champions 2026-27); el resto, los PNG de línea
  const FL = new Set([83,85,86,87,88,89,90,93,94,96,97,99,101,102,104,110,114,124,132,134,142,148,160,166,175,243,244,359,360,362,382,432,436,437,493,494,510,521,570,887,1068,1538,2250,2572,2922,2980,3751,4411,11420,21922]);
  const norm = (x = '') => x.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  async function loadMF() {
    if (MF && Date.now() - MF.at < 6 * 3600e3) return;
    try { const d = await (await fetch('https://xurxomb.github.io/mifut/data/matches.json', { cache: 'no-cache' })).json(); MF = { at: Date.now(), teams: d.teams, matches: d.matches }; render(); } catch { /* sin escudos */ }
  }
  function matchFor(r) {
    if (!MF || !r.ini) return null;
    const t = norm(r.t), hit = (id) => { const x = MF.teams[id] || {}; return [x.n, x.s].some((n) => n && norm(n).split(/\s+/).some((w) => w.length > 3 && t.includes(w))); };
    const m = MF.matches.find((m) => Math.abs(Date.parse(m.d) / 1000 - r.ini) < 5400 && (hit(m.h) || hit(m.a)));
    return m ? { d: m.d, h: { ...MF.teams[m.h], id: m.h }, a: { ...MF.teams[m.a], id: m.a } } : null;
  }
  const when = (ini) => { const d = new Date(ini * 1000), t = new Date(), dd = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 864e5);
    return dd === 0 ? 'hoy' : dd === 1 ? 'mañana' : d.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric' }); };

  // ---------- pintar ----------
  let senLee = false;   // midiendo los sensores ahora mismo
  let S = store.get('last'), CH = store.get('canales'), NET = store.get('internet'), RED = store.get('red'), SAL = store.get('salud'), SEN = store.get('sensores'), APL = store.get('apple'), showHidden = false, busy = false, actResult = null, feed = null, animated = false;
  const running = new Set();   // órdenes enviadas que aún esperan respuesta (evita mandarlas dos veces)
  const COMP = [[/champions/i, 'Champions'], [/europa league/i, 'Europa League'], [/hypermotion/i, 'LaLiga Hypermotion'], [/laliga|la liga/i, 'LaLiga'], [/prensa/i, 'Rueda de prensa'], [/f1|fórmula/i, 'Fórmula 1']];
  function parseRec(t = '') {
    const c = COMP.find(([re]) => re.test(t));
    const kind = /resumen/i.test(t) ? 'Resumen' : /directo/i.test(t) ? 'Directo' : /prensa/i.test(t) ? 'Previa' : '';
    let name = t.includes(':') ? t.split(':').slice(1).join(':') : t;
    name = name.replace(/\s*T\d\d\/\d\d.*$/, '').replace(/\s+-\s*$/, '').trim() || t;
    return { comp: c ? c[1] : '', kind, name };
  }
  const left = (t) => { const s = t - Date.now() / 1000; if (s <= 0) return 'ya'; const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60); return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`; };

  // informe del revisor: se pide al Mac al abrir una grabación
  const INF = new Map();   // rk → { d } | { e: texto } | { w: true } mientras llega
  let infOpen = null;
  function infHtml(rk) {
    const x = INF.get(rk) || {};
    if (x.w) return '<p class="inf-m">Pidiendo el informe al Mac…</p>';
    if (x.e) return `<p class="inf-m">${esc(x.e)}</p>`;
    if (!x.d) return '';
    const pie = [x.d.cuando ? `Revisada el ${x.d.cuando.slice(8, 10)}/${x.d.cuando.slice(5, 7)} a las ${x.d.cuando.slice(11)}` : '', x.d.tardo ? `tardó ${Math.max(1, Math.round(x.d.tardo / 60))} min` : '', x.d.bytes ? `${GB(x.d.bytes)} GB` : ''].filter(Boolean).join(' · ');
    const N = { ok: 'Bien', warn: 'Aviso', bad: 'Fallo', info: 'Nota' };
    return `<dl>${x.d.lineas.map(([n, a, t]) => `<div class="${N[n] ? n : 'info'}"><dt><i role="img" aria-label="${N[n] || 'Nota'}"></i>${esc(a)}</dt><dd>${esc(t)}</dd></div>`).join('')}</dl><p class="inf-m">${esc(pie)}</p>`;
  }
  async function toggleInf(rk) {
    if (infOpen === rk) { infOpen = null; render(); document.querySelector(`[data-inf="${rk}"]`)?.focus({ preventScroll: true }); return; }
    infOpen = rk;
    if (INF.get(rk)?.d || INF.get(rk)?.w) { render(); return; }
    INF.set(rk, { w: true }); render();
    try { const r = await send('informe', { rk }); INF.set(rk, r.ok ? { d: r } : { e: r.texto }); } catch (e) { INF.set(rk, { e: e.message }); }
    render();
    document.querySelector(`[data-inf="${rk}"]`)?.focus({ preventScroll: true });
  }

  // medidor de rayitas en arco
  function gauge(pct, center, sm = false) {
    const n = sm ? 34 : 46, R = 100, r = sm ? 84 : 82;
    let t = '';
    for (let i = 0; i < n; i++) {
      const f = i / (n - 1), a = (-225 + 270 * f) * Math.PI / 180, on = pct > 0 && f <= pct + 1e-9;
      t += `<line class="tk${on ? ' on' : ''}${on && f > .85 ? ' hot' : ''}" x1="${(110 + R * Math.cos(a)).toFixed(1)}" y1="${(110 + R * Math.sin(a)).toFixed(1)}" x2="${(110 + r * Math.cos(a)).toFixed(1)}" y2="${(110 + r * Math.sin(a)).toFixed(1)}"/>`;
    }
    return `<div class="gauge${sm ? ' sm' : ''}"><svg viewBox="0 0 220 190" aria-hidden="true">${t}</svg><div class="c">${center}</div></div>`;
  }
  const badge = (cls, txt) => `<span class="badge ${cls}"><i></i>${txt}</span>`;
  // botón redondo de acción; los que reinician o borran piden un segundo toque
  const rbtn = (cmd, ic, name, danger) => `<button class="rbtn${running.has(cmd.split(':')[0]) ? ' busy' : ''}" data-cmd="${cmd}" data-label="${esc(name)}"${danger ? ' data-confirm' : ''} aria-label="${esc(name)}" title="${esc(name)}">${ico(ic)}<span>Confirmar</span></button>`;
  const tile = (cls, title, sub, btn, body) => `<article class="tile ${cls}"><div class="th"><h3>${title}${sub ? `<small>${sub}</small>` : ''}</h3>${btn || ''}</div>${body}</article>`;

  function render() {
    if (luzMueve) return;
    const app = $('#app');
    document.body.classList.toggle('unpaired', !cfg);
    if (!cfg) {
      app.innerHTML = `<section class="tile pair">${ico('link')}<h2>Empareja este dispositivo</h2>
        <p>Escanea con la cámara el código que muestra el Mac, o copia allí el enlace y pégalo aquí. Solo hace falta una vez: la clave se queda en este dispositivo y nunca pasa por ningún servidor.</p>
        <button class="pill lime pair-btn" data-act="paste">${ico('link')}Pegar enlace</button>
        <form class="pair-form" hidden><input type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Pega aquí el enlace"><button class="pill lime">Emparejar</button></form></section>`;
      return;
    }
    if (!S) { pintaVista(); app.innerHTML = `<div class="bento"><div class="skel w2"></div><div class="skel h2"></div><div class="skel h2"></div><div class="skel"></div><div class="skel"></div></div>`; updateSub(); return; }
    if (!animated) { animated = true; app.classList.add('anim'); setTimeout(() => app.classList.remove('anim'), 1000); }
    const s = S;
    const now = (s.grab.proximas || []).filter((r) => r.st === 'inprogress');
    const next = (s.grab.proximas || []).filter((r) => r.st !== 'inprogress');
    const ult = s.grab.ultimas || [];

    const tf = s.threadfin;
    const svc = (ic, name, sub, lv, val, btn) => `<div class="sv"><span class="si">${ico(ic)}</span><div><b>${name}</b><small>${sub}</small></div><span class="sval ${lv}">${esc(val)}</span>${btn || '<span></span>'}</div>`;
    const eqName = (e) => (e.os === 'tvOS' ? 'Apple TV' : /iphone/i.test(e.n) ? 'iPhone' : /ipad/i.test(e.n) ? 'iPad' : e.os === 'macOS' ? `Mac «${e.n.split('-')[0]}»` : e.n);
    const tsRow = (t) => {
      if (!t) return '';
      const eq = t.equipos || [], on = eq.filter((e) => e.on).map(eqName);
      const sub = t.ok ? (eq.length ? `en línea: ${on.length ? esc(on.join(', ')) : 'ningún otro equipo'} · ${eq.length - on.length} fuera` : 'acceso desde fuera') : 'acceso desde fuera';
      return svc('net', 'Tailscale', sub, t.ok ? 'ok' : 'warn', t.ok ? 'conectado' : t.estado === 'Running' ? 'sin túnel' : 'apagado', '');
    };
    const nvRow = (n) => (n ? svc('lock', 'NordVPN', n.abierta ? 'VPN · app abierta' : 'VPN · app cerrada', n.conectada ? 'ok' : 'off', n.conectada ? 'conectada' : 'apagada', '') : '');
    const estado = (v, bien, filas) => {
      const P = problemsOf(s, v), bad = P.filter((x) => x[0] === 'bad').length, lvl = nivel(P);
      const title = !P.length ? 'Todo en orden' : bad ? (bad > 1 ? `${bad} cosas fallan` : 'Algo falla') : (P.length > 1 ? `${P.length} avisos` : 'Un aviso');
      return tile(`w2 status ${bad ? 'bad' : ''}`, 'Estado', '', badge(lvl, lvl === 'ok' ? 'Bien' : lvl === 'warn' ? 'Revisar' : 'Falla'),
        `<h2>${title}</h2>${P.length ? `<ul>${P.map(([k, x]) => `<li class="${k}">${esc(x)}</li>`).join('')}</ul>` : `<p>${bien}</p>`}<div class="svc">${filas}</div>`);
    };
    const stCasa = estado('servidor', 'El Mac, sus discos, AdGuard y Tailscale funcionan.', `
        ${svc('mac', esc(s.mac.nombre || 'Mac'), `${s.mac.arranque ? `encendido ${up(s.mac.arranque)} · ` : ''}batería ${s.energia.bateria ?? '–'} %${s.energia.cargador ? '' : ' sin cargador'}`, s.energia.despierto ? 'ok' : 'warn', s.energia.despierto ? 'no duerme' : 'se dormirá', rbtn('reinicia_agente', 'restart', 'Reiniciar el agente del Mac', true))}
        ${svc('shield', 'AdGuard', 'bloquea anuncios', s.dns.ok ? 'ok' : 'bad', s.dns.ok ? `${s.dns.ms} ms` : 'caído', '')}
        ${tsRow(s.tailscale)}${nvRow(s.nordvpn)}${(s.otras_vpn || []).map((n) => svc('lock', esc(n), 'VPN del sistema', 'ok', 'conectada', '')).join('')}`);
    const stFut = estado('futbol', `Plex, UHF Server, el sintonizador y la guía funcionan.${now.length ? ' Ahora mismo está grabando.' : ''}`, `
        ${svc('plex', 'Plex', 'servidor de vídeo', s.plex.ok ? 'ok' : 'bad', s.plex.ok ? `${s.plex.ms} ms` : 'caído', rbtn('reinicia_plex', 'restart', 'Reiniciar Plex', true))}
        ${s.uhf ? svc('rec', 'UHF Server', `grabador${s.uhf.version ? ` · v${esc(s.uhf.version)}` : ''}${s.uhf.ok && s.uhf.desde ? ` · encendido ${up(s.uhf.desde)}` : ''}`, s.uhf.ok ? (s.uhf.descargas ? 'warn' : 'ok') : 'bad', s.uhf.ok ? `${s.uhf.ms} ms` : s.uhf.corre ? 'no responde' : 'cerrado', '') : ''}
        ${svc('tuner', 'Sintonizador', tf.ocupado ? esc(tf.canal || 'Plex lo está usando') : 'Threadfin', !tf.ok ? 'bad' : tf.ocupado ? 'warn' : 'ok', !tf.ok ? 'caído' : tf.ocupado ? 'en uso' : 'libre', rbtn('reinicia_threadfin', 'restart', 'Reiniciar Threadfin', true))}
        ${svc('guide', 'Guía', `${Number(s.guia.programas || 0).toLocaleString('es-ES')} programas`, s.guia.ultima && Date.now() - Date.parse(s.guia.ultima.replace(' ', 'T')) < 26 * 36e5 ? 'ok' : 'warn', s.guia.ultima ? `${day(Date.parse(s.guia.ultima.replace(' ', 'T')) / 1000)} ${s.guia.ultima.slice(11)}` : 'sin datos', rbtn('actualiza_guia', 'restart', 'Actualizar la guía ahora', true))}`);

    let disk = '';
    if (s.disco) {
      const used = 1 - s.disco.libre / s.disco.total, dl = s.disco.libre < 15e9 ? 'bad' : s.disco.libre < 40e9 ? 'warn' : 'ok';
      disk = tile(`w2 disk ${dl === 'bad' ? 'bad' : ''}`, 'Disco del Mac', `de ${GB(s.disco.total)} GB${(s.discos || []).length ? ` · + ${s.discos.length} externo${s.discos.length > 1 ? 's' : ''}` : ''}`, `<button class="rbtn" data-act="clean" aria-label="Limpiar disco" title="Limpiar disco">${ico('sparkle')}</button>`,
        `${badge(dl, dl === 'ok' ? 'Con espacio' : dl === 'warn' ? 'Se va llenando' : 'Casi lleno')}
        ${gauge(used, `<b>${GB(s.disco.libre)}<span class="u">GB</span></b><small>libres</small>`)}
        <div class="legend"><span><i></i>Usado ${Math.round(used * 100)} %</span><span><i class="d"></i>${s.externo ? 'Grabaciones aquí' : 'Grabaciones'} ${GB(s.disco.grabaciones || 0)} GB</span></div>
        ${(s.discos || []).map((d) => `<div class="ext"><div class="row"><b>${ico('disk')}${esc(d.n)}</b><small>${GB(d.libre)} de ${GB(d.total)} GB libres${s.externo?.ok && s.externo.n === d.n ? ` · grabaciones ${GB(s.externo.gr || 0)} GB` : ''}</small></div><div class="meter"><b style="width:${Math.round(100 * (1 - d.libre / d.total))}%"></b></div></div>`).join('')}
        <div class="bk"><span class="si">${ico('save')}</span><div><b>Copia de seguridad</b><small>${s.copia?.ts ? `${day(s.copia.ts)} ${hm(s.copia.ts)} · ${fmtB(s.copia.b)} · guarda ${s.copia.n} de 7 en ${esc(s.copia.dir)}` : 'cada noche a las 4:30'}</small></div>${rbtn('copia', 'save', 'Hacer una copia de seguridad ahora')}</div>`);
    }

    const recRows = [
      ...now.map((r) => `<div class="li"><div><b>${esc(parseRec(r.t).name)}</b><small>grabando · ${esc(r.chn || `canal ${r.ch}`)} · hasta ${hm(r.fin)}</small></div><div class="end"><span class="st bad">● EN DIRECTO</span></div></div>`),
      ...ult.map((r) => { const p = parseRec(r.t), inf = r.rk && r.ok != null, op = inf && infOpen === String(r.rk); return `<div class="li"><div><b>${esc(p.name)}</b><small>${[p.comp, p.kind].filter(Boolean).join(' · ') || 'Plex'} · ${r.ini ? day(r.ini) : ''}${r.dur ? ` · ${dur(r.dur)}` : ''}</small>${r.fallo ? `<small class="why">${esc(r.fallo)}</small>` : r.nota ? `<small>${esc(r.nota)}</small>` : ''}${inf ? `<button class="linkb inf-b" data-inf="${esc(r.rk)}" aria-expanded="${op}">${op ? 'Ocultar informe' : 'Ver informe'}</button>` : ''}</div>
        <div class="end"><span class="st ${r.ok === true ? 'ok' : r.ok === false ? 'bad' : 'none'}">${r.ok === true ? 'BIEN' : r.ok === false ? (/^Se puede ver/.test(r.fallo || '') ? 'REGULAR' : 'FALLOS') : 'SIN REVISAR'}</span>${r.rk ? `<button class="rbtn" data-del="${esc(r.rk)}" data-confirm aria-label="Borrar de Plex y del disco" title="Borrar de Plex y del disco">${ico('trash')}<span>¿Borrar?</span></button>` : ''}</div>${op ? `<div class="inf" aria-live="polite">${infHtml(String(r.rk))}</div>` : ''}</div>`; }),
    ];
    const recs = tile('w2 h3 recs', 'Grabaciones', `${ult.length} hechas${now.length ? ' · 1 grabando' : ''}`, rbtn('revisa_grabaciones', 'scan', 'Revisar grabaciones ahora'),
      recRows.length ? `<div class="list">${recRows.join('')}</div>
        <div class="rfoot"><span><b class="okc">${ult.filter((r) => r.ok === true).length}</b> bien</span><span><b class="badc">${ult.filter((r) => r.ok === false).length}</b> con fallos</span><span><b>${ult.filter((r) => r.ok == null).length}</b> sin revisar</span><span><b>${GB(s.disco?.grabaciones || 0)}</b> GB en disco</span></div>` : `<p class="empty">${s.grab.vinculado ? 'Todavía no hay grabaciones.' : 'Vincula el revisor de grabaciones con Plex para verlas aquí.'}</p>`);

    const upc = [...now, ...next].slice(0, 2);
    const nexts = tile('w2 next', 'Próximas grabaciones', `${next.length} programada${next.length === 1 ? '' : 's'}`, '',
      upc.length ? `<div class="nexts">${upc.map((r) => { const p = parseRec(r.t), live = r.st === 'inprogress', frac = live ? Math.min(1, (Date.now() / 1000 - r.ini) / Math.max(1, r.fin - r.ini)) : Math.max(.03, 1 - (r.ini - Date.now() / 1000) / (7 * 86400));
        return `<div class="nx"><div class="meter"><b style="width:${Math.round(frac * 100)}%"></b></div><div class="row"><span class="when">${live ? `hasta ${hm(r.fin)}` : `en ${left(r.ini)}`}</span><span class="tag ${live ? 'live' : r.st === 'error' ? 'live' : ''}">${live ? '● GRABANDO' : r.st === 'error' ? 'CHOCA CON OTRA' : esc((r.chn || `canal ${r.ch}`).toUpperCase())}</span></div><b>${esc(p.name)}</b><small>${[p.comp, p.kind].filter(Boolean).join(' · ')}${live ? '' : ` · ${day(r.ini)} ${hm(r.ini)}`}</small></div>`; }).join('')}</div>`
        : '<p class="empty">No hay nada programado.</p>');

    const nx = now[0] || next[0];
    const row = nx && CH?.filas?.find((f) => String(f.ch) === String(nx.ch));
    const hechas = row ? [...row.s].filter((c) => 'onxl'.includes(c)).length : 0, okp = row && hechas ? Math.round(100 * [...row.s].filter((c) => c === 'o').length / hechas) : null;
    // estado del canal: la última comprobación REAL (las de «sintonizador en uso» no dicen nada del canal)
    const real = row ? [...(row.s || '')].reverse().find((c) => 'onxl'.includes(c)) : null;
    const grabando = row && row.u === 's';
    const chLvl = grabando ? 'ok' : !real ? '' : real === 'o' ? 'ok' : real === 'l' ? 'warn' : 'bad';
    const chTxt = grabando ? 'Grabando: no se comprueba para no cortar' : !real ? 'Sin comprobar todavía' : real === 'o' ? 'Está emitiendo' : real === 'l' ? 'Emite, pero lento' : real === 'n' ? 'No emite: da el relleno' : 'Canal caído';
    const vs = nx && matchFor(nx), pr = nx && parseRec(nx.t);
    const side = (t, cls) => `<div class="vs-t ${cls}">${t?.l ? `<img class="crest-cu" src="escudos/${esc(t.id)}.${FL.has(+t.id) ? 'svg' : 'png'}" alt="" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'crest-cu mono',textContent:'${esc((t.a || '?').slice(0, 3))}'}))">` : `<span class="crest-cu mono">${esc((t?.a || '?').slice(0, 3))}</span>`}<b>${esc(t?.s || t?.n || '')}</b></div>`;
    const nextCh = !nx ? tile('w2', 'Canal del próximo partido', 'nada programado', '', '<p class="empty">Cuando programes una grabación, aquí verás si su canal está emitiendo bien.</p>')
      : tile(`w2 chnext ${chLvl === 'bad' ? 'bad' : ''}`, 'Canal del próximo partido', vs ? `${esc(pr.comp || '')}${pr.comp ? ' · ' : ''}${esc(when(nx.ini))}` : esc(pr.name), rbtn('comprueba_canales', 'scan', 'Comprobar los canales ahora'),
        `${badge(chLvl || 'warn', chTxt)}
        ${vs ? `<div class="vs">${side(vs.h, 'h')}<div class="vs-m"><span>${esc(hm(Date.parse(vs.d) / 1000))}</span><em>${esc(nx.chn || `canal ${nx.ch}`)}</em></div>${side(vs.a, 'a')}</div>`
          : `<div class="big">${esc(String(nx.ch))}<span class="u">canal</span></div>`}
        <div class="sub">${row ? `${esc(row.g === 'Próximas grabaciones' ? (row.nom || row.v) : `${row.g} ${row.v}`)}${okp != null ? ` · ${okp} % bien en 24 h` : ''}${row.r ? ` · ${esc(row.r)}${row.b != null ? ` a ${coma(row.b)} Mbit/s` : ''}` : ''}` : 'El Mac lo vigilará en cuanto falten menos de 24 h'}</div>
        ${row ? `<div class="strip mini-strip">${[...row.s].map((c) => `<i class="c-${c === '.' ? 'e' : c}"></i>`).join('')}</div>` : ''}
        ${rsvLine(nx)}`);


    app.innerHTML = `
      ${actResult ? `<div class="note ${actResult.ok ? 'ok' : 'bad'}"><span>${esc(actResult.texto)}</span>${actResult.ocupado ? `<button class="pill" data-cmd="reinicia_plex:forzar" data-label="Reiniciar Plex igualmente" data-confirm>Reiniciar igualmente</button>` : ''}<button class="x" data-act="note-close" aria-label="Cerrar">✕</button></div>` : ''}
      ${clean ? cleanHtml() : ''}
      <div class="vista" data-v="casa">${avisosHtml(s)}<div class="ancha"><div>${lucesHtml()}${tempsHtml()}</div><div>${grabaHtml(upc, vs, nx, chLvl, chTxt)}${filasHtml(s)}</div></div></div>
      <div class="vista" data-v="futbol"><section class="bento">${nexts}${nextCh}${recs}${stFut}${chanTile()}</section>${feedTile('futbol', 'grabaciones y canales')}</div>
      <div class="vista" data-v="servidor"><section class="bento">${stCasa}${netTile()}${disk}${saludTile()}${wifiTile()}${appleTile()}</section>${feedTile('casa', 'wifi, discos y servidor')}</div>`;
    pintaVista();
    updateSub();
  }

  // canal de reserva: lo que el Mac ha cambiado o cambiaría si el canal falla 30 min antes
  function rsvLine(nx) {
    if (nx.st === 'inprogress') return '';
    const c = (S.grab.reserva || []).find((x) => x.ini === nx.ini && String(x.a) === String(nx.ch));
    if (c) return `<div class="rsv done">${ico('repeat')}<span>Cambiado a las ${hm(c.cambio)} de ${esc(c.den)} a ${esc(c.an)}: ${c.motivo === 'n' ? 'daba vídeo negro' : 'no respondía'}.${c.ok ? '' : ' Plex aún no lo refleja.'}</span></div>`;
    if (nx.alt?.length) return `<div class="rsv">${ico('repeat')}<span>Reserva: si 30 min antes no emite, pasa solo a ${nx.alt.map(esc).join(' o ')}.</span></div>`;
    return nx.alt ? `<div class="rsv mute">${ico('repeat')}<span>Sin reserva: ningún otro canal da este partido.</span></div>` : '';
  }

  // curva de 24 h (franjas de 15 min; los huecos se quedan en blanco)
  function spark(vals, cls = '', salto = 1) {
    const pts = vals.map((v, i) => (v == null ? null : [i, v])).filter(Boolean);
    if (pts.length < 2) return `<div class="spark-e">la curva aparece en cuanto haya datos de un rato</div>`;
    const lo = Math.min(...pts.map((p) => p[1])), hi = Math.max(...pts.map((p) => p[1])), span = Math.max(1e-9, hi - lo) || 1;
    let d = '', prev = -99;
    for (const [i, v] of pts) { d += `${i - prev <= salto ? 'L' : 'M'}${(i + .5).toFixed(1)} ${(26 - (hi === lo ? .5 : (v - lo) / span) * 22).toFixed(1)}`; prev = i; }
    return `<svg class="spark ${cls}" viewBox="0 0 96 28" preserveAspectRatio="none" aria-hidden="true"><path d="${d}"/></svg>`;
  }
  const axis24 = (ini) => `<div class="ax">${[0, 6, 12, 18, 24].map((h) => `<span>${h === 24 ? 'ahora' : hm(ini + h * 3600)}</span>`).join('')}</div>`;
  const grados = (v, dec = 1) => `${coma(Math.round(v * 10 ** dec) / 10 ** dec)}<span class="u">°C</span>`;

  // ---------- salud del Mac ----------
  function saludTile() {
    const h = SAL, btn = rbtn('salud:buscar', 'update', 'Buscar actualizaciones de macOS ahora');
    if (!h) return tile('w4 health', 'Salud del Mac', 'batería, temperatura y sistema', btn, '<p class="empty">Todavía no hay datos: llegan con la próxima actualización.</p>');
    const b = h.bat || {}, t = h.temp || {};
    const avisos = [b.cap && b.cap < 80 && 'batería gastada', t.chip > 90 && 'chip muy caliente', h.term !== 'ok' && 'el Mac se frena por calor', h.smart && h.smart !== 'Verified' && 'aviso del disco'].filter(Boolean);
    const upd = h.upd || [];
    const lv = avisos.length ? 'warn' : 'ok';
    const sv = (ic, name, sub, cls, val) => `<div class="sv"><span class="si">${ico(ic)}</span><div><b>${name}</b><small>${sub}</small></div><span class="sval ${cls}">${val}</span><span></span></div>`;
    const exts = S?.discos || [];
    const espacio = (d) => { const u = d.total - d.libre; return `${GB(u)} GB usados · ${GB(d.libre)} GB libres de ${GB(d.total)} GB<span class="meter${d.libre < 40e9 ? ' lleno' : ''}" role="img" aria-label="${Math.round(100 * u / d.total)} % usado"><i style="width:${Math.max(1, Math.round(100 * u / d.total))}%"></i></span>`; };
    return tile(`w4 health ${avisos.length ? '' : ''}`, 'Salud del Mac', `macOS ${esc(h.macos || '')}`, btn,
      `${badge(lv, avisos.length ? `Ojo: ${avisos.join(', ')}` : 'Todo sano')}
      <div class="hstats">
        <div class="mini"><small>${ico('battery')}Batería</small><b>${b.cap ?? '–'}<span class="u">%</span></b><em>${b.cic != null ? `${b.cic} ciclos` : ''}${b.est ? ` · ${b.est === 'Good' ? 'bien' : esc(b.est)}` : ''}</em></div>
        <div class="mini"><small>${ico('chip')}Chip</small><b>${t.chip != null ? grados(t.chip, 0) : '–'}</b><em>${h.tmax != null ? `máx. ${h.tmax}\u00a0°C en 24\u00a0h` : ''}</em></div>
        <div class="mini"><small>${ico('memory')}Memoria</small><b>${h.mem ?? '–'}<span class="u">%</span></b><em>libre</em></div>
      </div>
      <div class="sparkw">${spark(h.serie || [], 'heat')}${axis24(h.ini)}</div>
      <div class="svc">
        ${sv('thermo', 'Temperaturas', `batería ${t.bateria != null ? `${coma(Math.round(t.bateria))} °C` : '–'} · disco ${t.ssd != null ? `${coma(Math.round(t.ssd))} °C` : '–'}`, h.term === 'ok' ? 'ok' : 'warn', h.term === 'ok' ? 'normal' : 'frenado')}
        ${sv('disk', 'Disco interno', S?.disco ? espacio(S.disco) : 'estado SMART', h.smart === 'Verified' ? 'ok' : 'bad', h.smart === 'Verified' ? 'sano' : esc(h.smart || '–'))}
        ${exts.map((d) => sv('disk', `Disco externo${exts.length > 1 ? ` · ${esc(d.n)}` : ''}`, espacio(d), d.libre < 40e9 ? 'warn' : 'ok', d.libre < 40e9 ? 'casi lleno' : 'conectado')).join('')}
        ${!exts.length && S?.externo && !S.externo.ok ? sv('disk', 'Disco externo', 'las grabaciones se quedan en el Mac', 'warn', 'no conectado') : ''}
        ${sv('update', 'Actualizaciones', upd.length ? upd.map(esc).join(' · ') : h.upd_ts ? `mirado ${day(h.upd_ts)} ${hm(h.upd_ts)}` : 'se mira cada mañana', upd.length ? 'warn' : h.upd ? 'ok' : '', upd.length ? `${upd.length} pendiente${upd.length > 1 ? 's' : ''}` : h.upd ? 'al día' : '–')}
        ${sv('save', 'Time Machine', h.tm ? `última copia ${day(h.tm)} ${hm(h.tm)}` : 'sin configurar · la copia de MiHOME se hace cada noche', h.tm ? 'ok' : '', h.tm ? 'activa' : 'no')}
      </div>`);
  }

  // ---------- Casa: avisos, luces, temperatura, lo que se graba y el servidor, sin deslizar ----------
  // un sensor «viejo» no contestó en la última medida: lo que se ve es un dato anterior
  const viejo = (x) => x.off || (SEN?.leido && x.u < SEN.leido - 600);
  // Casa puede repetir el último valor que guardó sin haber hablado con el sensor: si lleva 12 h clavado, se avisa
  const fijo = (x) => (x.c ? x.u - x.c : 0) > 12 * 3600;
  const nomSen = (x, i) => x.n || `Sensor ${i + 1}`;
  const MSG_SEN = {
    sin_atajo: 'El Mac no encuentra los atajos con los que pide a Casa la temperatura. ¿Se han borrado o cambiado de nombre en la app Atajos?',
    error: 'Ningún sensor responde: ejecuta en el Mac los atajos «Get state…» y «MiHOME sensores», puede que pidan permiso para acceder a Casa.',
  };
  function avisosHtml(s) {
    const lee = `<button class="txb" data-cmd="sensores:ya" data-label="Leyendo los sensores"${senLee || running.has('sensores') ? ' disabled' : ''}>${senLee || running.has('sensores') ? 'Leyendo…' : 'Leer ahora'}</button>`;
    const filas = problems(s).map(([lv, t, f]) => `<button class="av1 ${lv}" data-ir="${f === 'f' ? 'futbol' : 'servidor'}"><span>${esc(t)}</span>${ico('right')}</button>`);
    if (MSG_SEN[SEN?.estado]) filas.push(`<div class="av1 warn"><span>${MSG_SEN[SEN.estado]}</span>${lee}</div>`);
    else {
      const v = (SEN?.s || []).map((x, i) => [x, nomSen(x, i)]).filter(([x]) => viejo(x));
      if (v.length) filas.push(`<div class="av1 warn"><span><b>${v.map(([x, n]) => `${esc(n)} no mide desde ${ago(x.u)}`).join('. ')}.</b> Puede ser la pila del sensor.</span>${lee}</div>`);
    }
    return filas.length ? `<section class="avisos">${filas.join('')}</section>` : '';
  }
  const h2 = (t, btn = '') => `<div class="th2"><h2>${t}</h2>${btn}</div>`;
  function tempsHtml() {
    const ss = SEN?.s || [];
    if (!ss.length) return SEN ? '' : '<p class="empty">La temperatura llega con la primera lectura del Mac.</p>';
    const f = ss.map((x, i) => (!viejo(x) && fijo(x) ? `${nomSen(x, i)}: mismo valor desde ${ago(x.c)}, puede que Casa repita un dato guardado.` : '')).filter(Boolean);
    return `<div class="temps">${ss.map((x, i) => `<div class="temp${viejo(x) ? ' off' : ''}"${x.b != null ? ` title="batería ${x.b} %"` : ''}><button data-sens="${esc(x.m)}" data-sn="${esc(x.n || '')}" title="Cambiar el nombre">${esc(nomSen(x, i))}</button><small>${ago(x.u)}</small>
      <b>${x.t != null ? `${coma(x.t.toFixed(1))}°` : '–'}</b><span>${x.h != null ? `${Math.round(x.h)} %` : ''}</span></div>`).join('')}</div>${f.length ? `<p class="capnota">${f.map(esc).join('<br>')}</p>` : ''}`;
  }
  function grabaHtml(upc, vs, nx, lv, txt) {
    const cre = (t) => (t?.l ? `<img src="escudos/${esc(t.id)}.${FL.has(+t.id) ? 'svg' : 'png'}" alt="" onerror="this.remove()">` : '');
    return h2('Se graba', '<button class="txb" data-ir="futbol">Ver todas</button>') + `<div class="fichas">${upc.length ? upc.map((r) => {
      const live = r.st === 'inprogress', m = matchFor(r);
      return `<button class="fila" data-ir="futbol">${m ? `<span class="cres">${cre(m.h)}${cre(m.a)}</span>` : ''}<span class="c"><b>${esc(parseRec(r.t).name)}</b><small>${live ? `Grabando hasta ${hm(r.fin)}` : `${when(r.ini)}, ${hm(r.ini)}`}, ${esc(r.chn || `canal ${r.ch}`)}</small></span>${
        live ? '<span class="punto bad">Grabando</span>' : r.st === 'error' ? '<span class="punto bad">Choca</span>' : r === nx && lv ? `<span class="punto ${lv}" title="${esc(txt)}">${lv === 'ok' ? 'Canal bien' : lv === 'warn' ? 'Canal lento' : 'Canal caído'}</span>` : ''}</button>`;
    }).join('') : '<p class="fila empty">No hay nada programado.</p>'}</div>`;
  }
  const filaAbierta = new Set();
  function filasHtml(s) {
    const fila = (k, n, lv, val, cuerpo) => `<details class="fd" data-fila="${k}"${filaAbierta.has(k) ? ' open' : ''}><summary class="fila"><span class="c"><b>${n}</b></span><span class="punto ${lv}">${val}</span>${ico('right')}</summary><div class="fdc">${cuerpo}</div></details>`;
    const pill = (cmd, t, conf) => `<button class="pill${running.has(cmd) ? ' busy' : ''}" data-cmd="${cmd}" data-label="${t}"${conf ? ' data-confirm' : ''}>${t}</button>`;
    const plexMal = !s.plex.ok ? 'Plex no responde' : !s.threadfin.ok ? 'Sintonizador caído' : !s.energia.cargador ? 'Sin cargador' : !s.energia.despierto ? 'Se dormirá' : '';
    const dl = !s.disco ? 'warn' : s.disco.libre < 15e9 ? 'bad' : s.disco.libre < 40e9 ? 'warn' : 'ok', on = (RED?.d || []).filter((x) => x.o && !x.h).length;
    const nl = !NET?.s ? 'none' : NET.u === 'o' ? 'ok' : NET.u === 'l' ? 'warn' : 'bad';
    return h2('Servidor', '<button class="txb" data-ir="servidor">Detalles</button>') + `<div class="fichas">
      ${fila('mac', 'Mac y Plex', !s.plex.ok || !s.threadfin.ok ? 'bad' : plexMal ? 'warn' : 'ok', plexMal || 'Bien', `<p>${s.mac.arranque ? `Encendido ${up(s.mac.arranque)}. ` : ''}${s.copia?.ts ? `Última copia ${day(s.copia.ts)} a las ${hm(s.copia.ts)}.` : ''}</p>${pill('reinicia_plex', 'Reiniciar Plex', true)}${pill('copia', 'Copia de seguridad')}`)}
      ${s.disco ? fila('disco', 'Disco', dl, `${GB(s.disco.libre)} GB libres`, `<p>${GB(s.disco.grabaciones || 0)} GB son grabaciones.${(s.discos || []).map((d) => ` ${esc(d.n)}: ${GB(d.libre)} GB libres.`).join('')}</p><button class="pill" data-act="clean">Limpiar el disco</button>`) : ''}
      ${fila('wifi', 'Internet y wifi', nl, !NET?.s ? 'Sin datos' : nl === 'ok' && NET.v ? `${NET.v[1]} Mb/s` : NST[NET.u] || 'Sin datos', `<p>${on ? `${on} aparatos conectados. ` : ''}${NET?.s ? (NET.caido ? `${NET.caido} min sin conexión en 24 h.` : 'Sin cortes en 24 h.') : ''}</p>${pill('velocidad', 'Medir la velocidad')}`)}
    </div>`;
  }
  // ---------- luces (bombillas WiZ): tocar enciende o apaga; arrastrar a los lados cambia la intensidad (10–100 %) ----------
  let luzMueve = false;   // mientras se arrastra una luz no se repinta nada
  const lleno = (x) => (x.o ? Math.max(8, x.i ?? 100) : 0);
  function lucesHtml() {
    const ls = SEN?.luces?.l || [], on = ls.some((x) => x.o);
    return h2('Luces', on ? '<button class="txb" data-act="apaga">Apagar todas</button>' : ls.length ? '<small>Todas apagadas</small>' : '')
      + (ls.length ? `<div class="luces">${ls.map((x, i) => {
        const n = x.n || `Luz ${i + 1}`, hay = x.o != null;
        return `<button class="luz${x.o ? ' on' : ''}${hay ? '' : ' off'}${running.has(`luz${x.m}`) ? ' busy' : ''}" style="--v:${lleno(x) / 100}" data-luz="${esc(x.m)}" role="slider" aria-label="${esc(n)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${x.o ? x.i ?? 100 : 0}" aria-valuetext="${x.o ? `${x.i ?? 100} %` : 'apagada'}"${hay ? '' : ' disabled'}><b>${esc(n)}</b><span>${x.o ? (x.i != null ? `${x.i} %` : 'Encendida') : hay ? 'Apagada' : 'Sin corriente'}</span></button>`;
      }).join('')}</div>` : '<p class="empty">Todavía no hay datos de las luces.</p>');
  }
  async function apagaTodas() {
    const ls = (SEN?.luces?.l || []).filter((x) => x.o && !running.has(`luz${x.m}`)); if (!ls.length) return;
    for (const x of ls) { x.o = false; running.add(`luz${x.m}`); }
    render();
    const rs = await Promise.allSettled(ls.map((x) => send('luz', { m: x.m, o: false })));
    // cada respuesta trae todas las luces como estaban en ese momento: aquí solo cuenta si la suya se apagó
    const mal = ls.filter((x, i) => rs[i].status === 'rejected' || rs[i].value.ok === false);
    for (const x of ls) running.delete(`luz${x.m}`);
    for (const y of SEN.luces.l) { if (mal.some((x) => x.m === y.m)) y.o = true; else if (ls.some((x) => x.m === y.m)) y.o = false; }
    store.set('sensores', SEN); render();
    toast(mal.length ? `No contesta: ${mal.map((x) => x.n || 'una luz').join(', ')}` : 'Luces apagadas');
  }
  // arrastre: la intensidad sigue al dedo desde donde estaba
  let arr = null, sinClic = false;
  const pinta = (c, v) => { c.style.setProperty('--v', v / 100); c.classList.add('on', 'arr'); c.querySelector('span').textContent = `${v} %`; c.setAttribute('aria-valuenow', v); };
  document.addEventListener('pointerdown', (e) => {
    const c = e.target.closest?.('.luz'); if (!c || c.disabled || e.button > 0) return;
    const x = SEN?.luces?.l?.find((y) => y.m === c.dataset.luz); if (!x) return;
    arr = { c, m: x.m, x: e.clientX, w: c.getBoundingClientRect().width, v0: x.o ? x.i ?? 100 : 0, v: null, id: e.pointerId };
  });
  document.addEventListener('pointermove', (e) => {
    if (!arr || e.pointerId !== arr.id) return;
    const dx = e.clientX - arr.x;
    if (arr.v == null && Math.abs(dx) < 7) return;
    if (arr.v == null) { luzMueve = true; try { arr.c.setPointerCapture(e.pointerId); } catch { /* */ } }
    arr.v = Math.min(100, Math.max(10, Math.round(arr.v0 + dx / arr.w * 100)));
    pinta(arr.c, arr.v);
  });
  const suelta = () => {
    if (!arr) return;
    const a = arr; arr = null;
    if (a.v == null) return;
    luzMueve = false; sinClic = true; setTimeout(() => { sinClic = false; }, 350);
    luzAct(a.m, { i: a.v });
  };
  document.addEventListener('pointerup', suelta);
  document.addEventListener('pointercancel', suelta);
  document.addEventListener('keydown', (e) => {
    const c = e.target.closest?.('.luz'); if (!c || !['ArrowUp', 'ArrowDown', 'ArrowRight', 'ArrowLeft'].includes(e.key)) return;
    e.preventDefault();
    const x = SEN?.luces?.l?.find((y) => y.m === c.dataset.luz); if (!x) return;
    const sube = e.key === 'ArrowUp' || e.key === 'ArrowRight';
    luzAct(x.m, { i: Math.min(100, Math.max(10, (x.o ? x.i ?? 100 : 0) + (sube ? 10 : -10))) });
  });
  async function luzAct(m, args) {
    const k = `luz${m}`, x = SEN?.luces?.l?.find((y) => y.m === m);
    if (!x || running.has(k)) { render(); return; }
    const antes = { o: x.o, i: x.i };
    running.add(k);
    if (args.i != null) { x.o = true; x.i = args.i; } else x.o = args.o;   // se ve al momento; si falla, vuelve atrás
    render();
    try {
      const r = await send('luz', { m, ...args });
      if (r.luces) SEN.luces = r.luces; else Object.assign(x, antes);
      store.set('sensores', SEN);
      toast(r.texto);
    } catch (e) { Object.assign(x, antes); toast(e.message); }
    running.delete(k);
    render();
  }
  // ---------- dispositivos Apple: versión y si hay otra más nueva ----------
  function appleTile() {
    const as = APL?.a || [], pend = as.filter((x) => x.nu).length, sin = as.filter((x) => !x.v).length;
    const row = (x) => `<div class="sv"><span class="si">${ico(x.mac ? 'mac' : x.so === 'tvOS' || x.so === 'HomePod' ? 'tv' : 'phone')}</span><div><b>${esc(x.n)}</b><small>${x.v ? `${esc(x.so)} ${esc(x.v)} · ${x.mac ? 'ahora' : ago(x.u)}` : 'aún no ha enviado su versión'}</small></div><span class="sval ${x.nu ? 'warn' : x.v && x.k ? 'ok' : ''}">${x.nu ? (x.mac ? 'pendiente' : `hay ${esc(x.nu)}`) : !x.v ? 'falta el atajo' : x.k ? 'al día' : '–'}</span><span></span></div>`;
    return tile('w2 apple', 'Dispositivos Apple', APL ? 'versión instalada y actualizaciones' : 'iPhone, iPad, Apple TV y Mac', rbtn('apple', 'scan', 'Mirar los dispositivos Apple'),
      !as.length ? '<p class="empty">Todavía no hay datos: llegan con la próxima actualización.</p>'
        : `${badge(pend ? 'warn' : 'ok', pend ? `${pend} con actualización pendiente` : sin ? 'Al día los que han informado' : 'Todos al día')}<div class="svc">${as.map(row).join('')}</div>`);
  }
  async function sensAct(args) {
    toast('Guardando el nombre…');
    try { const r = await send('sensor_nombre', args); if (r.s) { SEN = r; store.set('sensores', r); } render(); } catch (e) { toast(e.message); }
  }

  // ---------- canales LaLiga: gráfico de las últimas 24 h ----------
  const STN = { o: 'va bien', n: 'vídeo negro de relleno', x: 'caído', l: 'llega justo o lento', s: 'sin comprobar: sintonizador en uso', '.': 'sin datos' };
  function chanTile() {
    const head = (sub) => `<div class="th"><h3>Canales LaLiga<small>${sub}</small></h3>${rbtn('comprueba_canales', 'scan', 'Comprobar los canales ahora')}</div>`;
    if (!CH?.filas) return `<article class="tile w4 chans">${head('cada 15 min · últimas 24 h')}<p class="empty">Todavía no hay datos: el Mac comprueba los canales cada 15 minutos.</p></article>`;
    const rows = CH.filas.map((f, i) => {
      const hechas = [...f.s].filter((c) => 'onxl'.includes(c)).length, bien = [...f.s].filter((c) => c === 'o').length;
      const pct = hechas ? Math.round(100 * bien / hechas) : null;
      const bars = [...f.s].map((c, j) => `<i class="c-${c === '.' ? 'e' : c}" title="${hm(CH.ini + j * CH.paso)} · ${STN[c]}"></i>`).join('');
      const first = i === 0 || CH.filas[i - 1].g !== f.g;
      return `${first ? `<div class="cg">${esc(f.g)}</div>` : ''}<div class="cr"><b>${esc(f.v)}</b><div class="strip">${bars}</div>
        <div class="cs"><span class="st c-${f.u || 'e'}">${f.u ? STN[f.u].split(':')[0].toUpperCase() : '—'}</span><small>${pct == null ? '' : `${pct} % bien`}</small>${chInfo(f) ? `<small class="ci">${chInfo(f)}</small>` : ''}</div></div>`;
    }).join('');
    const axis = [0, 6, 12, 18, 24].map((h) => `<span>${h === 24 ? 'ahora' : hm(CH.ini + h * 3600)}</span>`).join('');
    const caidos = CH.filas.filter((f) => f.u === 'n' || f.u === 'x');
    const ct = S?.iptv ? ` · ${S.iptv.cortes_hoy ? `${S.iptv.cortes_hoy} corte${S.iptv.cortes_hoy > 1 ? 's' : ''} hoy, el último a las ${S.iptv.ultimo_corte}` : 'sin cortes hoy'}` : '';
    return `<article class="tile w4 chans">${head(`cada 15 min · últimas 24 h${ct}${CH.filas[0]?.t ? ` · última ${ago(Math.max(...CH.filas.map((f) => f.t || 0)))}` : ''}`)}
      ${badge(caidos.length ? 'warn' : 'ok', caidos.length ? `Ahora no van: ${caidos.map((f) => `${f.g.split(' ')[0]} ${f.v}`).join(', ')}` : 'Todas las variantes van bien')}
      <div class="chart">${rows}<div class="cr axis"><b></b><div class="ax">${axis}</div><div></div></div></div>
      <div class="legend"><span><i></i>Va bien</span><span><i class="r"></i>Vídeo negro</span><span><i class="x"></i>Caído</span><span><i class="y"></i>Justo o lento</span><span><i class="d"></i>Sin comprobar</span></div>
      <p class="chan-note">Resolución y Mbit/s son la calidad real del vídeo. «Responde» es lo que tarda en empezar a llegar la imagen (mediana de 24 h): cuanto menos, mejor.</p></article>`;
  }

  // ---------- internet y wifi ----------
  const NST = { o: 'Va bien', l: 'Lento o pierde paquetes', x: 'Sin internet', r: 'Sin router ni wifi', '.': 'Sin datos' };
  function netTile() {
    const btn = rbtn('velocidad', 'gauge', 'Medir la velocidad ahora (gasta unos cientos de MB)');
    if (!NET?.s) return tile('w2 net', 'Internet', 'cada minuto · últimas 24 h', btn, '<p class="empty">Todavía no hay datos: el Mac lo mide cada minuto.</p>');
    const lv = NET.u === 'o' ? 'ok' : NET.u === 'l' ? 'warn' : 'bad';
    const bars = [...NET.s].map((c, j) => `<i class="c-${c === '.' ? 'e' : c === 'r' ? 'x' : c === 'x' ? 'n' : c}" title="${hm(NET.ini + j * NET.paso)} · ${NST[c]}"></i>`).join('');
    const axis = [0, 6, 12, 18, 24].map((h) => `<span>${h === 24 ? 'ahora' : hm(NET.ini + h * 3600)}</span>`).join('');
    const v = NET.v;
    return tile(`w2 net ${lv === 'bad' ? 'bad' : ''}`, 'Internet', `cada minuto · últimas 24 h · ${NET.caido ? `${NET.caido} min sin conexión` : 'sin cortes'}`, btn,
      `${badge(lv, NST[NET.u] || 'Sin datos')}
      <div class="nrow"><div><div class="big">${NET.ms ?? '–'}<span class="u">ms</span></div><div class="sub">respuesta ahora · media ${NET.med ?? '–'} ms</div></div>
      ${v ? `<div><div class="big">${v[1]}<span class="u">↓</span> ${v[2]}<span class="u">↑</span></div><div class="sub">Mbit/s · medido ${day(v[0])} ${hm(v[0])}</div></div>` : '<div><div class="big">–</div><div class="sub">la velocidad se mide de madrugada</div></div>'}</div>
      <div class="strip">${bars}</div><div class="ax">${axis}</div>`);
  }
  function wifiTile() {
    const d = RED?.d || [];
    const vis = d.filter((x) => showHidden || !x.h), on = vis.filter((x) => x.o), off = vis.filter((x) => !x.o), hid = d.filter((x) => x.h).length;
    const nuevos = d.filter((x) => x.new && x.o && !x.h && !x.r).length;
    const row = (x) => `<div class="dv${x.o ? '' : ' off'}${x.h ? ' hid' : ''}"><i class="dot${x.o ? '' : ' off'}"></i><div><b>${esc(x.n || 'Sin nombre')}${x.new && !x.r ? ' <em>nuevo</em>' : ''}</b><small>${esc(x.ip || '')}${x.o ? '' : ` · ${ago(x.u)}`}</small></div>
      <button class="ib" data-dev="${esc(x.m)}" data-dn="${esc(x.r ? x.n : '')}" aria-label="Poner nombre" title="Poner nombre">${ico('pen')}</button><button class="ib" data-hide="${esc(x.m)}" data-h="${x.h ? 0 : 1}" aria-label="${x.h ? 'Mostrar' : 'Ocultar'}" title="${x.h ? 'Mostrar' : 'Ocultar'}">${ico(x.h ? 'eye' : 'eyeoff')}</button></div>`;
    return tile('w2 wifi', 'Wifi de casa', RED ? `${on.length} conectado${on.length === 1 ? '' : 's'}${hid ? ` · ${hid} oculto${hid > 1 ? 's' : ''}` : ''}` : 'cada 5 min', rbtn('red', 'scan', 'Actualizar la lista'),
      !RED ? '<p class="empty">Todavía no hay datos: el Mac mira la red cada 5 minutos.</p>'
        : `${nuevos ? badge('warn', `${nuevos} nuevo${nuevos > 1 ? 's' : ''} en las últimas 24 h`) : ''}<div class="devs">${on.map(row).join('')}${off.length ? `<div class="dsep">desconectados</div>${off.map(row).join('')}` : ''}</div>
        ${hid ? `<button class="linkb" data-act="hidden">${showHidden ? 'Esconder los ocultos' : `Ver los ocultos (${hid})`}</button>` : ''}`);
  }
  async function devAct(args, label) {
    toast(`${label}…`);
    try { const r = await send('red_ajusta', args); if (r.d) { RED = r; store.set('red', r); const l = SEN?.luces?.l?.find((x) => x.m === args.m); if (l && 'nombre' in args) { l.n = args.nombre.trim(); store.set('sensores', SEN); } } render(); } catch (e) { toast(e.message); }
  }

  // ---------- limpiar el disco ----------
  let clean = null;   // null · {loading} · {items, sel:Set} · {error}
  const fmtB = (b) => (b == null ? '' : b >= 1e9 ? `${(b / 1e9).toFixed(1).replace('.', ',')} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : b > 0 ? '<1 MB' : 'vacío');
  function cleanHtml() {
    const head = `<div class="th"><h3>Limpiar disco<small>marca lo que quieras borrar</small></h3><button class="rbtn" data-act="clean-close" aria-label="Cerrar" title="Cerrar (Esc)">${ico('x')}</button></div>`;
    if (clean.loading) return `<section class="tile clean" style="min-height:0">${head}<p class="empty"><span class="spinner"></span>Mirando qué se puede borrar…</p></section>`;
    if (clean.error) return `<section class="tile clean" style="min-height:0">${head}<p class="empty">${esc(clean.error)}</p></section>`;
    const sel = clean.items.filter((i) => clean.sel.has(i.id));
    const total = sel.reduce((a, i) => a + (i.b || 0), 0);
    const rows = clean.items.map((i) => `<label class="ck ${i.no ? 'no' : ''}"><input type="checkbox" data-clean="${esc(i.id)}" ${clean.sel.has(i.id) ? 'checked' : ''} ${i.no ? 'disabled' : ''}><div><b>${esc(i.n)}</b><small>${esc(i.d)}</small></div><span class="sz">${i.no ? '' : esc(fmtB(i.b))}</span></label>`).join('');
    const hint = `${clean.items.some((i) => !i.def && !i.no) ? 'Lo de las pruebas y UHF no viene marcado: márcalo solo si ya no lo quieres. ' : ''}Esto no toca las grabaciones de Plex: esas se borran una a una con su papelera.`;
    return `<section class="tile clean" style="min-height:0">${head}<div>${rows}</div><div class="cf"><small>${hint}</small>${sel.length ? `<button class="pill lime${running.has('limpieza') ? ' busy' : ''}" data-cmd="limpieza" data-label="Limpiar disco" data-confirm>${total ? `Liberar ${fmtB(total)}` : 'Limpiar'}</button>` : '<button class="pill" disabled>Liberar</button>'}</div></section>`;
  }
  async function openClean() {
    if (!cfg || clean?.loading) return;
    clean = { loading: true }; render(); scrollTo({ top: 0, behavior: 'smooth' });
    try {
      const r = await send('limpieza', {});
      clean = { items: r.items, sel: new Set(r.items.filter((i) => i.def && !i.no).map((i) => i.id)) };
    } catch (e) { clean = { error: e.message }; }
    render();
  }

  // cada aviso, en su parte: por su título (lo demás es del Mac, los discos o el wifi)
  const deFutbol = (e) => /grab|canal|iptv|partido|choca|no ha empezado|sintoniz|threadfin|plex|gu[ií]a/i.test(e.title || '') && !/disco|wifi/i.test(e.title || '');
  // plegados: el resumen dice cuántos hay y el último; dentro, una línea por aviso que se despliega al tocarla
  const feedAbierto = new Set(), avAbierto = new Set();
  const avKey = (e) => `${e.time}|${e.title || ''}`;
  const deVista = (v) => (feed || []).filter((e) => deFutbol(e) === (v === 'futbol'));
  const feedTile = (v, que) => (cfg.v ? `<details class="tile w4 feed" data-fd="${v}"${feedAbierto.has(v) ? ' open' : ''}><summary class="th"><h3>Avisos al móvil<small data-feedn="${v}" data-que="${que}">${feedSub(v, que)}</small></h3><span class="fchev">${ico('chev')}</span></summary><div class="list" data-feed="${v}">${feedHtml(v)}</div></details>` : '');
  function feedSub(v, que) {
    if (feed === null) return `últimas 12 h · ${que}`;
    const L = deVista(v);
    return L.length ? `${L.length} en 12 h · último ${hm(L[0].time)}, ${esc(L[0].title || 'Aviso')}` : `ninguno en 12 h · ${que}`;
  }
  function feedHtml(v) {
    if (feed === null) return '<p class="empty">Cargando…</p>';
    const L = deVista(v);
    if (!L.length) return '<p class="empty">Sin avisos: nada que contar.</p>';
    return L.slice(0, 12).map((e) => `<details class="av" data-av="${esc(avKey(e))}"${avAbierto.has(avKey(e)) ? ' open' : ''}><summary><time>${hm(e.time)}</time><b>${esc(e.title || 'Aviso')}</b></summary>${e.message ? `<p>${esc(e.message)}</p>` : ''}</details>`).join('');
  }
  document.addEventListener('toggle', (e) => {   // «toggle» no sube: se escucha en captura
    const d = e.target;
    if (d.dataset?.fd) d.open ? feedAbierto.add(d.dataset.fd) : feedAbierto.delete(d.dataset.fd);
    else if (d.dataset?.fila) d.open ? filaAbierta.add(d.dataset.fila) : filaAbierta.delete(d.dataset.fila);
    else if (d.dataset?.av) d.open ? avAbierto.add(d.dataset.av) : avAbierto.delete(d.dataset.av);
  }, true);
  function updateSub() {
    const s = S && problemsOf(S, vista), que = 'Servidor de casa';
    // en Casa cuentan también los sensores que no contestan
    if (s && vista === 'casa' && (MSG_SEN[SEN?.estado] || (SEN?.s || []).some(viejo))) s.push(['warn']);
    $('#sub').innerHTML = busy ? 'Preguntando al Mac…' : S ? `<i class="dot ${nivel(s) === 'ok' ? '' : nivel(s)}"></i><b>${s.length ? (s.length === 1 ? '1 aviso' : `${s.length} avisos`) : 'Todo bien'}</b><span>datos ${ago(S.ts)}${ahorra() ? ', automático en pausa' : ''}</span>` : que;
  }

  // ---------- refrescar ----------
  // los avisos al móvil salen del mismo cupo diario de ntfy: con menos de 80 mensajes ya no se actualiza solo
  let cupo = null;
  async function leeSensores() {
    if (senLee) return;
    senLee = true; render();
    try { const r = await send('sensores', { ya: true }); if (r.s) { SEN = r; store.set('sensores', r); } } catch { /* se queda la última medida */ }
    senLee = false; render();
  }
  const ahorra = () => cupo != null && cupo < 80;
  async function refresh(manual = false) {
    if (!cfg || busy) return;
    busy = true; $('#refresh').classList.add('spin'); updateSub();
    loadMF();
    try {
      const PON = { estado: (r) => { S = r; }, sensores: (r) => { SEN = r; }, red: (r) => { RED = r; }, apple: (r) => { APL = r; }, internet: (r) => { NET = r; }, salud: (r) => { SAL = r; }, canales: (r) => { CH = r; } };
      const pon = (c, r) => { if (!r) return; PON[c](r); store.set(c === 'estado' ? 'last' : c, r); };
      const t = await send('todo');   // todo en un mensaje: ntfy solo deja 250 al día
      cupo = t.cupo ?? null;
      for (const c of Object.keys(PON)) pon(c, t[c]);
      if (manual) toast('Actualizado');
      render();
      for (const c of t.falta || []) { try { pon(c, await send(c)); render(); } catch { /* se queda con lo último */ } }
    } catch (e) { toast(e.message); }
    busy = false; $('#refresh').classList.remove('spin'); render();
    loadFeed();
    if (manual) leeSensores();   // la temperatura y la humedad solo se miden al pulsar Actualizar
  }
  async function loadFeed() {
    if (!cfg?.v) return;
    try {
      const txt = await fetch(`${NTFY}/${cfg.v}/json?poll=1&since=12h`, { cache: 'no-store' }).then((r) => r.text());
      feed = txt.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === 'message').reverse();
    } catch { feed = feed || []; }
    document.querySelectorAll('[data-feed]').forEach((f) => { f.innerHTML = feedHtml(f.dataset.feed); });
    document.querySelectorAll('[data-feedn]').forEach((f) => { f.innerHTML = feedSub(f.dataset.feedn, f.dataset.que); });
  }

  // ---------- acciones: lo que reinicia o borra pide un segundo toque ----------
  let armT = null;
  function disarm() { clearTimeout(armT); document.querySelectorAll('.armed').forEach((b) => { b.classList.remove('armed'); if (b.dataset.orig) { b.innerHTML = b.dataset.orig; delete b.dataset.orig; } }); }
  function confirmed(btn) {
    if (btn.classList.contains('armed')) { disarm(); return true; }
    disarm();
    btn.classList.add('armed');
    if (btn.classList.contains('pill')) { btn.dataset.orig = btn.innerHTML; btn.textContent = 'Toca otra vez para confirmar'; }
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
      const r = await send(cmd, cmd === 'limpieza' ? { ids: [...clean.sel] } : flag ? { [flag]: true } : {});
      if (cmd === 'limpieza') { clean = null; if (S?.disco && r.libre) { S.disco.libre = r.libre; store.set('last', S); } }
      if (r.filas) { CH = r; store.set('canales', r); }
      if (r.s && 'caido' in r) { NET = r; store.set('internet', r); }
      if (r.d) { RED = r; store.set('red', r); }
      if (cmd === 'sensores' && r.s) { SEN = r; store.set('sensores', r); }
      if (r.a && 'ult_ts' in r) { APL = r; store.set('apple', r); }
      if (cmd === 'salud') { SAL = r; store.set('salud', r); }
      if (r.copia && S) { S.copia = r.copia; store.set('last', S); }
      actResult = r;
      toast(r.texto);
      if (cmd.startsWith('reinicia')) setTimeout(() => refresh(), cmd === 'reinicia_agente' ? 16000 : 1500);
    } catch (e) { actResult = { ok: false, texto: e.message }; toast(e.message); }
    running.delete(cmd);
    render();
  }

  document.addEventListener('click', (e) => {
    const tg = e.target;
    const inf = tg.closest('[data-inf]'); if (inf) { toggleInf(inf.dataset.inf); return; }
    const del = tg.closest('[data-del]'); if (del) { if (confirmed(del)) delRec(del); return; }
    const cb = tg.closest('[data-cmd]'); if (cb) { if (!cb.hasAttribute('data-confirm') || confirmed(cb)) run(cb); return; }
    disarm();
    if (tg.closest('#refresh')) refresh(true);
    const hb = tg.closest('[data-hide]'); if (hb) { devAct({ m: hb.dataset.hide, oculto: hb.dataset.h === '1' }, hb.dataset.h === '1' ? 'Ocultando' : 'Mostrando'); return; }
    const lb = tg.closest('[data-luz]'); if (lb) { if (!sinClic) luzAct(lb.dataset.luz, { o: !lb.classList.contains('on') }); return; }
    const sb = tg.closest('[data-sens]'); if (sb) { const n = prompt('Nombre para este sensor (p. ej. Salón):', sb.dataset.sn || ''); if (n !== null) sensAct({ m: sb.dataset.sens, nombre: n }); return; }
    const db = tg.closest('[data-dev]'); if (db) { const n = prompt('Nombre para este dispositivo (vacío = quitar el nombre):', db.dataset.dn || ''); if (n !== null) devAct({ m: db.dataset.dev, nombre: n }, 'Guardando el nombre'); return; }
    if (tg.closest('[data-act="hidden"]')) { showHidden = !showHidden; render(); }
    const ir = tg.closest('[data-ir]'); if (ir) { scrolls[ir.dataset.ir] = 0; ponVista(ir.dataset.ir); return; }
    if (tg.closest('[data-act="apaga"]')) { apagaTodas(); return; }
    if (tg.closest('[data-act="clean"]')) openClean();
    if (tg.closest('[data-act="clean-close"]')) { clean = null; render(); }
    if (tg.closest('[data-act="note-close"]')) { actResult = null; render(); }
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
  document.addEventListener('keydown', (e) => {
    if (e.target.closest?.('input, textarea')) return;
    const k = e.key.toLowerCase();
    if ((e.metaKey || e.ctrlKey) && k === 'r' && !e.shiftKey) { e.preventDefault(); refresh(true); }
    else if (k === 'escape') { if (document.querySelector('.armed')) disarm(); else if (clean) { clean = null; render(); } }
  });

  // ---------- borrar una grabación (segundo toque en la papelera) ----------
  async function delRec(btn) {
    const rk = btn.dataset.del;
    if (btn.classList.contains('busy') || running.has('del' + rk)) return;
    running.add('del' + rk);
    btn.classList.add('busy');
    btn.closest('.li')?.classList.add('going');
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
  montaMenu();
  render();
  if (cfg) {
    refresh();
    // mientras miras el panel, se pone al día cada 3 min (ntfy tiene un límite de mensajes diario)
    setInterval(() => { if (!document.hidden && !ahorra()) refresh(); }, 600e3);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && (!S || Date.now() / 1000 - S.ts > (ahorra() ? 3600 : 300))) refresh(); });
    setInterval(updateSub, 20e3);
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
