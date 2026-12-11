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
  const SECS = [['resumen', 'Resumen', 'gauge'], ['servicios', 'Servicios', 'stack'], ['grabaciones', 'Grabaciones', 'rec'], ['mantenimiento', 'Mantenimiento', 'wrench'], ['avisos', 'Avisos', 'bell']];
  $('#nav').innerHTML = SECS.map(([id, n, ic], i) => `<li><a href="#${id}" data-sec="${id}" title="${n} (⌘${i + 1})">${ico(ic)}<span>${n}</span><i class="badge"></i></a></li>`).join('');

  // colores de acento de macOS: la persona elige, como en Ajustes del Sistema
  const ACC = { azul: ['#007aff', 'Azul'], morado: ['#953d96', 'Morado'], rosa: ['#f74f9e', 'Rosa'], rojo: ['#e0383e', 'Rojo'], naranja: ['#f7821b', 'Naranja'], amarillo: ['#ffc600', 'Amarillo'], verde: ['#62ba46', 'Verde'], grafito: ['#8c8c8c', 'Grafito'] };
  $('#accents').innerHTML = Object.entries(ACC).map(([k, [c, n]]) => `<button data-accent="${k}" style="--c:${c}" aria-label="${n}" title="${n}"></button>`).join('');
  function setAccent(k) {
    if (!ACC[k]) k = 'azul';
    document.documentElement.style.setProperty('--accent', ACC[k][0]);
    document.documentElement.style.setProperty('--on-accent', k === 'amarillo' ? '#000' : '#fff');
    store.set('accent', k);
    document.querySelectorAll('[data-accent]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.accent === k)));
  }
  setAccent(store.get('accent', 'azul'));
  if (store.get('noside')) document.body.classList.add('noside');

  function render() {
    const app = $('#app');
    document.body.classList.toggle('unpaired', !cfg);
    if (!cfg) {
      app.innerHTML = `<section class="pair">${ico('link')}<h1>Empareja este dispositivo</h1>
        <p>Escanea con la cámara el código que muestra el Mac, o copia allí el enlace y pégalo aquí. Solo hace falta una vez: la clave se queda en este dispositivo y nunca pasa por ningún servidor.</p>
        <button class="pb primary pair-btn" data-act="paste">${ico('link')}Pegar enlace</button>
        <form class="pair-form" hidden><input type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Pega aquí el enlace"><button class="pb primary">Emparejar</button></form></section>`;
      $('.foot .link').hidden = true;
      $('#barTitle').textContent = 'MiHOME';
      return;
    }
    if (!S) { app.innerHTML = `<div class="skel big"></div><div class="grid">${'<div class="skel"></div>'.repeat(4)}</div>`; updateSub(); return; }
    const s = S, P = problems(s), bad = P.filter((x) => x[0] === 'bad').length;
    const lvl = bad ? 'bad' : P.length ? 'warn' : 'ok';
    $('#macName').textContent = s.mac.nombre || 'Servidor';
    const title = !P.length ? 'Todo en orden' : bad ? (bad > 1 ? `${bad} cosas fallan` : 'Algo falla') : (P.length > 1 ? `${P.length} avisos` : 'Un aviso');
    const t = (k, cls, label, v, sub, extra = '') => `<article class="tile ${cls}"><div class="k">${ico(k)}<span>${label}</span><i class="dot"></i></div><div class="v">${v}</div><div class="s">${sub}</div>${extra}</article>`;
    const usedPct = s.disco ? Math.round(100 * (1 - s.disco.libre / s.disco.total)) : 0;
    const now = (s.grab.proximas || []).filter((r) => r.st === 'inprogress');
    const next = (s.grab.proximas || []).filter((r) => r.st !== 'inprogress');
    const ult = s.grab.ultimas || [];
    const act = (cmd, ic, name, sub, label, danger = false) => `<div class="row"><span class="ri ${danger ? 'warn' : 'acc'}">${ico(ic)}</span><div class="rt"><b>${name}</b><small>${sub}</small></div>${pbtn(cmd, name, label, danger)}</div>`;
    app.innerHTML = `
      <section class="sec" id="resumen">
        <div class="status ${lvl}">
          <span class="bdg">${ico(P.length ? 'warn' : 'ok')}</span>
          <div><h1>${title}</h1>${P.length ? `<ul class="issues">${P.map(([k, x]) => `<li class="${k}">${esc(x)}</li>`).join('')}</ul>` : `<p>Plex, Threadfin, IPTV, DNS y disco funcionan.${now.length ? ' Ahora mismo está grabando.' : ''}</p>`}</div>
        </div>
      </section>
      <section class="sec" id="servicios">
        <h2 class="sh">Servicios</h2>
        <div class="grid">
          ${t('plex', s.plex.ok ? '' : 'bad', 'Plex', s.plex.ok ? 'En marcha' : 'Caído', s.plex.ok ? `responde en ${s.plex.ms} ms` : `código ${s.plex.codigo}`)}
          ${t('tuner', !s.threadfin.ok ? 'bad' : s.threadfin.ocupado ? 'warn' : '', 'Sintonizador', !s.threadfin.ok ? 'Caído' : s.threadfin.ocupado ? '<span class="live-dot"></span>En uso' : 'Libre', !s.threadfin.ok ? 'Threadfin no responde' : s.threadfin.ocupado ? esc(s.threadfin.canal || 'Plex lo está usando') : 'Threadfin listo · 1 sintonizador')}
          ${t('wave', s.iptv.cortes_hoy >= 3 ? 'warn' : '', 'IPTV', `${s.iptv.cortes_hoy}<small>${s.iptv.cortes_hoy === 1 ? 'corte' : 'cortes'}</small>`, s.iptv.ultimo_corte ? `hoy · el último a las ${s.iptv.ultimo_corte}` : 'sin cortes hoy')}
          ${t('shield', s.dns.ok ? '' : 'bad', 'AdGuard', s.dns.ok ? `${s.dns.ms}<small>ms</small>` : 'Caído', s.dns.ok ? 'el DNS de casa responde' : 'sin DNS: puede fallar internet')}
          ${s.disco ? t('disk', s.disco.libre < 15e9 ? 'bad' : s.disco.libre < 40e9 ? 'warn' : '', 'Disco', `${GB(s.disco.libre)}<small>GB libres</small>`, `de ${GB(s.disco.total)} GB · grabaciones ${GB(s.disco.grabaciones || 0)} GB`, `<div class="meter"><b style="width:${usedPct}%"></b></div>${clean ? '' : `<button class="pb" data-act="clean">${ico('sparkle')}Limpiar…</button>`}`) : ''}
          ${t('bolt', !s.energia.cargador || !s.energia.despierto ? 'warn' : '', 'Energía', `${s.energia.bateria ?? '–'}<small>%</small>`, `${s.energia.cargador ? 'con cargador' : 'sin cargador'} · ${s.energia.despierto ? 'no se duerme' : 'se dormirá'}`)}
          ${t('guide', '', 'Guía', s.guia.ultima ? esc(s.guia.ultima.slice(11)) : '–', s.guia.ultima ? `${day(Date.parse(s.guia.ultima.replace(' ', 'T')) / 1000)} · ${Number(s.guia.programas || 0).toLocaleString('es-ES')} programas` : 'sin registro')}
          ${t('mac', '', 'Mac', s.mac.arranque ? up(s.mac.arranque) : '–', `encendido · carga ${String(s.mac.carga).replace('.', ',')} · ${esc(s.mac.ip || 'sin red')}`)}
        </div>
        ${cleanHtml()}
      </section>
      <section class="sec" id="grabaciones">
        <h2 class="sh">Grabaciones${ult.length ? '<small class="fine">pasa el puntero por una para borrarla</small><small class="coarse">toca la papelera para borrarla</small>' : ''}</h2>
        ${now.length ? `<div class="gl">Grabando ahora</div><div class="group">${now.map((r) => `<div class="row"><span class="ri live"><i class="live-dot"></i></span><div class="rt"><b>${esc(r.t)}</b><small>canal ${esc(r.ch)}</small></div><span class="tm">hasta ${hm(r.fin)}</span></div>`).join('')}</div>` : ''}
        ${next.length ? `<div class="gl">Próximas</div><div class="group">${next.map((r) => `<div class="row"><span class="ri acc">${ico('guide')}</span><div class="rt"><b>${esc(r.t)}</b><small>canal ${esc(r.ch)}${r.st === 'error' ? ' · <span class="why">choca con otra</span>' : ''}</small></div><span class="tm">${day(r.ini)} ${hm(r.ini)}</span></div>`).join('')}</div>` : ''}
        ${ult.length ? `<div class="gl">Últimas</div><div class="group">${ult.map((r) => `<div class="row"><span class="ri ${r.ok === true ? 'ok' : r.ok === false ? 'bad' : ''}">${r.ok === true ? ico('ok') : r.ok === false ? '!' : ico('rec')}</span><div class="rt"><b>${esc(r.t)}</b><small>${r.ok === true ? 'revisada: bien' : r.ok === false ? 'con fallos' : 'sin revisar'}${r.visto ? ' · vista' : ''}${r.dur ? ` · ${dur(r.dur)}` : ''}</small>${r.fallo ? `<small class="why">${esc(r.fallo)}</small>` : ''}</div><span class="tm">${r.ini ? day(r.ini) : ''}</span>${r.rk ? `<button class="del" data-del="${esc(r.rk)}" data-confirm aria-label="Borrar grabación de Plex y del disco" title="Borrar de Plex y del disco">${ico('trash')}<span>¿Borrar?</span></button>` : ''}</div>`).join('')}</div>` : ''}
        ${!now.length && !next.length && !ult.length ? `<div class="group"><p class="empty">${s.grab.vinculado ? 'No hay grabaciones programadas ni hechas.' : 'Vincula el revisor de grabaciones con Plex para ver aquí las programadas.'}</p></div>` : ''}
      </section>
      <section class="sec" id="mantenimiento">
        <h2 class="sh">Mantenimiento<small>lo que reinicia pide confirmación</small></h2>
        <div class="group">
          ${act('reinicia_threadfin', 'restart', 'Reiniciar Threadfin', 'Si los canales no cargan o se repiten', 'Reiniciar…', true)}
          ${act('reinicia_plex', 'plex', 'Reiniciar Plex', 'Si Plex no responde. No lo hace si está grabando', 'Reiniciar…', true)}
          ${act('prueba_iptv', 'test', 'Probar el IPTV', '10 s del canal 1: velocidad de la señal', 'Probar')}
          ${act('revisa_grabaciones', 'scan', 'Revisar grabaciones', 'Analiza ya las que falten', 'Revisar')}
        </div>
        ${Object.entries(actResult).map(([k, r]) => `<div class="note ${r.ok ? 'ok' : 'bad'}"><span>${esc(r.texto)}</span>${r.ocupado ? pbtn('reinicia_plex:forzar', 'Reiniciar Plex igualmente', 'Reiniciar igualmente…', true) : ''}</div>`).join('')}
      </section>
      ${cfg.v ? `<section class="sec" id="avisos"><h2 class="sh">Avisos de vigilancia<small>últimas 12 h</small></h2><div class="group" id="feed">${feedHtml()}</div></section>` : ''}`;
    // insignias de la barra lateral
    const badge = (id, n, cls) => { const b = $(`[data-sec="${id}"] .badge`); b.textContent = n || ''; b.className = `badge ${cls || ''}`; };
    badge('resumen', P.length, bad ? '' : 'warn');
    badge('grabaciones', ult.filter((r) => r.ok === false).length, 'warn');
    $('[data-sec="avisos"]').parentElement.hidden = !cfg.v;
    updateSub(); track();
  }
  // botón de Mac; los que reinician o borran piden un segundo clic para confirmar
  const pbtn = (cmd, name, label, danger) => `<button class="pb${danger ? ' danger' : ''}${running.has(cmd.split(':')[0]) ? ' busy' : ''}" data-cmd="${cmd}" data-label="${esc(name)}"${danger ? ' data-confirm' : ''}>${label}</button>`;

  // ---------- limpiar el disco ----------
  let clean = null;   // null · {loading} · {items, sel:Set} · {error}
  const fmtB = (b) => (b == null ? '' : b >= 1e9 ? `${(b / 1e9).toFixed(1).replace('.', ',')} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : b > 0 ? '<1 MB' : 'vacío');
  function cleanHtml() {
    if (!clean) return '';
    const head = `<div class="gh">${ico('sparkle')}Limpiar disco<button class="x" data-act="clean-close" aria-label="Cerrar" title="Cerrar (Esc)">${ico('x')}</button></div>`;
    if (clean.loading) return `<div class="group clean">${head}<div class="row"><span class="spinner"></span><div class="rt"><small>Mirando qué se puede borrar…</small></div><span></span></div></div>`;
    if (clean.error) return `<div class="group clean">${head}<p class="empty">${esc(clean.error)}</p></div>`;
    const sel = clean.items.filter((i) => clean.sel.has(i.id));
    const total = sel.reduce((a, i) => a + (i.b || 0), 0);
    const rows = clean.items.map((i) => `<label class="row ${i.no ? 'no' : ''}"><input type="checkbox" data-clean="${esc(i.id)}" ${clean.sel.has(i.id) ? 'checked' : ''} ${i.no ? 'disabled' : ''}><div class="rt"><b>${esc(i.n)}</b><small>${esc(i.d)}</small></div><span class="tm">${i.no ? '' : esc(fmtB(i.b))}</span></label>`).join('');
    const hint = `${clean.items.some((i) => !i.def && !i.no) ? 'Lo de las pruebas y UHF no viene marcado: márcalo solo si ya no lo quieres. ' : ''}Esto no toca las grabaciones de Plex: esas se borran una a una con su papelera.`;
    return `<div class="group clean">${head}${rows}<div class="gf"><small>${hint}</small>${sel.length ? pbtn('limpieza', 'Limpiar disco', total ? `Liberar ${fmtB(total)}…` : 'Limpiar…', true) : '<button class="pb" disabled>Liberar</button>'}</div></div>`;
  }
  async function openClean() {
    if (!cfg || clean?.loading) return;
    clean = { loading: true }; render();
    goSec('servicios');
    try {
      const r = await send('limpieza', {});
      clean = { items: r.items, sel: new Set(r.items.filter((i) => i.def && !i.no).map((i) => i.id)) };
    } catch (e) { clean = { error: e.message }; }
    render();
  }

  function feedHtml() {
    if (feed === null) return '<p class="empty">Cargando…</p>';
    if (!feed.length) return '<p class="empty">Sin avisos: nada que contar.</p>';
    return feed.slice(0, 12).map((e) => `<div class="row ev"><time>${hm(e.time)}</time><div class="rt"><b>${esc(e.title || 'Aviso')}</b><p>${esc((e.message || '').slice(0, 300))}</p></div></div>`).join('');
  }

  // ---------- barra de herramientas y barra lateral ----------
  function updateSub() { $('#barSub').textContent = busy ? 'Preguntando al Mac…' : S ? `${S.mac.nombre || 'Mac'} · datos ${ago(S.ts)}` : ''; }
  function track() {
    const secs = [...document.querySelectorAll('.sec')];
    if (!secs.length) return;
    let cur = secs[0].id;
    for (const x of secs) if (x.getBoundingClientRect().top <= 110) cur = x.id;
    if (innerHeight + scrollY >= document.documentElement.scrollHeight - 4) cur = secs[secs.length - 1].id;
    document.querySelectorAll('[data-sec]').forEach((a) => a.classList.toggle('on', a.dataset.sec === cur));
    const n = SECS.find((x) => x[0] === cur);
    if (n) $('#barTitle').textContent = n[1];
  }
  addEventListener('scroll', track, { passive: true });
  addEventListener('resize', track);
  function goSec(id) {
    const el = document.getElementById(id); if (!el) return;
    el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  }
  function toggleSide() { const on = document.body.classList.toggle('noside'); store.set('noside', on || null); }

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

  // ---------- acciones: lo que reinicia o borra pide un segundo clic ----------
  let armT = null;
  function disarm() {
    clearTimeout(armT);
    document.querySelectorAll('.armed').forEach((b) => { b.classList.remove('armed'); if (b.dataset.orig) { b.innerHTML = b.dataset.orig; delete b.dataset.orig; } });
  }
  function confirmed(btn) {
    if (btn.classList.contains('armed')) { disarm(); return true; }
    disarm();
    btn.classList.add('armed');
    if (btn.classList.contains('pb')) { btn.dataset.orig = btn.innerHTML; btn.textContent = 'Confirmar'; }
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
    const nav = tg.closest('[data-sec]'); if (nav) { e.preventDefault(); goSec(nav.dataset.sec); return; }
    const del = tg.closest('[data-del]'); if (del) { if (confirmed(del)) delRec(del); return; }
    const cb = tg.closest('[data-cmd]'); if (cb) { if (!cb.hasAttribute('data-confirm') || confirmed(cb)) run(cb); return; }
    disarm();
    if (tg.closest('#refresh')) refresh(true);
    if (tg.closest('#sideBtn')) toggleSide();
    if (tg.closest('[data-act="clean"]')) openClean();
    if (tg.closest('[data-act="clean-close"]')) { clean = null; render(); }
    const ac = tg.closest('[data-accent]'); if (ac) setAccent(ac.dataset.accent);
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
  // atajos de teclado de Mac
  document.addEventListener('keydown', (e) => {
    if (e.target.closest?.('input, textarea')) return;
    const k = e.key.toLowerCase();
    if (e.metaKey && e.ctrlKey && k === 's') { e.preventDefault(); toggleSide(); }
    else if ((e.metaKey || e.ctrlKey) && k === 'r' && !e.shiftKey) { e.preventDefault(); refresh(true); }
    else if ((e.metaKey || e.ctrlKey) && /^[1-5]$/.test(k)) { const x = SECS[+k - 1]; if (x && document.getElementById(x[0])) { e.preventDefault(); goSec(x[0]); } }
    else if (k === 'escape') { if (document.querySelector('.armed')) disarm(); else if (clean) { clean = null; render(); } }
  });

  // ---------- borrar una grabación (segundo clic en la papelera) ----------
  async function delRec(btn) {
    const rk = btn.dataset.del;
    if (btn.classList.contains('busy') || running.has('del' + rk)) return;
    running.add('del' + rk);
    btn.classList.add('busy');
    btn.closest('.row').classList.add('going');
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
