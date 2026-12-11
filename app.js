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
  let animated = false;
  function render() {
    const app = $('#app');
    if (!cfg) {
      app.innerHTML = `<section class="card pair">${ico('link')}<h1>Empareja este dispositivo</h1>
        <p>Escanea con la cámara el código que muestra el Mac, o copia allí el enlace y pégalo aquí. Solo hace falta una vez: la clave se queda en este dispositivo y nunca pasa por ningún servidor.</p>
        <button class="pair-btn" data-act="paste">${ico('link')}Pegar enlace</button>
        <form class="pair-form" hidden><input type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Pega aquí el enlace"><button>Emparejar</button></form></section>`;
      $('.foot .link').hidden = true;
      return;
    }
    if (!S) { app.innerHTML = '<div class="skel"></div><div class="bento"><div class="skel"></div><div class="skel"></div><div class="skel"></div><div class="skel"></div></div>'; return; }
    if (!animated) { animated = true; app.classList.add('anim'); setTimeout(() => app.classList.remove('anim'), 1200); }
    const s = S, P = problems(s), bad = P.filter((x) => x[0] === 'bad').length;
    const old = Date.now() / 1000 - s.ts > 300;
    document.body.classList.toggle('alert', bad > 0);
    $('#macName').textContent = s.mac.nombre || 'Servidor';
    const c = bad ? 'var(--bad)' : P.length ? 'var(--warn)' : 'var(--ok)';
    const okCount = 8 - Math.min(8, P.length);
    const title = !P.length ? 'Todo en orden' : bad ? (bad > 1 ? `${bad} cosas fallan` : 'Algo falla') : (P.length > 1 ? `${P.length} avisos` : 'Un aviso');
    const t = (k, cls, label, v, sub, extra = '') => `<article class="card tile ${cls}"><div class="k">${ico(k)}${label}<span class="dot"></span></div><div class="v">${v}</div><div class="s">${sub}</div>${extra}</article>`;
    const usedPct = s.disco ? Math.round(100 * (1 - s.disco.libre / s.disco.total)) : 0;
    const now = (s.grab.proximas || []).filter((r) => r.st === 'inprogress');
    const next = (s.grab.proximas || []).filter((r) => r.st !== 'inprogress');
    app.innerHTML = `
      <section class="card hero">
        <div class="ring" style="--c:${c};--p:${okCount / 8}">${ico(P.length ? 'warn' : 'ok')}</div>
        <div>
          <h1>${title}</h1>
          ${P.length ? `<ul>${P.map(([k, x]) => `<li class="${k}">${esc(x)}</li>`).join('')}</ul>` : `<p>Plex, Threadfin, IPTV, DNS y disco funcionan.${now.length ? ' Ahora mismo está grabando.' : ''}</p>`}
          <span class="stale ${old ? 'old' : ''}"><i></i>${busy ? 'Preguntando al Mac…' : `Datos del Mac ${ago(s.ts)}`}</span>
        </div>
      </section>
      <section class="bento">
        ${t('plex', s.plex.ok ? '' : 'bad', 'Plex', s.plex.ok ? 'En marcha' : 'Caído', s.plex.ok ? `responde en ${s.plex.ms} ms` : `código ${s.plex.codigo}`)}
        ${t('tuner', !s.threadfin.ok ? 'bad' : s.threadfin.ocupado ? 'warn' : '', 'Sintonizador', !s.threadfin.ok ? 'Caído' : s.threadfin.ocupado ? '<span class="live-dot"></span>En uso' : 'Libre', !s.threadfin.ok ? 'Threadfin no responde' : s.threadfin.ocupado ? esc(s.threadfin.canal || 'Plex lo está usando') : 'Threadfin listo · 1 sintonizador')}
        ${t('wave', s.iptv.cortes_hoy >= 3 ? 'warn' : '', 'IPTV', `${s.iptv.cortes_hoy}<small>${s.iptv.cortes_hoy === 1 ? 'corte' : 'cortes'}</small>`, s.iptv.ultimo_corte ? `hoy · el último a las ${s.iptv.ultimo_corte}` : 'sin cortes hoy')}
        ${t('shield', s.dns.ok ? '' : 'bad', 'AdGuard', s.dns.ok ? `${s.dns.ms}<small>ms</small>` : 'Caído', s.dns.ok ? 'el DNS de casa responde' : 'sin DNS: puede fallar internet')}
        ${s.disco ? t('disk', s.disco.libre < 15e9 ? 'bad' : s.disco.libre < 40e9 ? 'warn' : '', 'Disco', `${GB(s.disco.libre)}<small>GB libres</small>`, `de ${GB(s.disco.total)} GB · grabaciones ${GB(s.disco.grabaciones || 0)} GB`, `<div class="bar"><b style="width:${usedPct}%"></b></div><button class="tile-btn" data-act="clean">${ico('sparkle')}Limpiar</button>`) : ''}
        ${t('bolt', !s.energia.cargador || !s.energia.despierto ? 'warn' : '', 'Energía', `${s.energia.bateria ?? '–'}<small>%</small>`, `${s.energia.cargador ? 'con cargador' : 'sin cargador'} · ${s.energia.despierto ? 'no se duerme' : 'se dormirá'}`)}
        ${t('guide', '', 'Guía', s.guia.ultima ? esc(s.guia.ultima.slice(11)) : '–', s.guia.ultima ? `${day(Date.parse(s.guia.ultima.replace(' ', 'T')) / 1000)} · ${Number(s.guia.programas || 0).toLocaleString('es-ES')} programas` : 'sin registro')}
        ${t('mac', '', 'Mac', s.mac.arranque ? up(s.mac.arranque) : '–', `encendido · carga ${String(s.mac.carga).replace('.', ',')} · ${esc(s.mac.ip || 'sin red')}`)}
      </section>
      ${cleanHtml()}
      <section class="card">
        <h2>${ico('rec')}Grabaciones</h2>
        <div class="recs">
          ${now.map((r) => `<div class="rec"><span class="ic on"><span class="live-dot" style="margin:0"></span></span><div><b>${esc(r.t)}</b><small>Grabando · canal ${esc(r.ch)}</small></div><span class="tm">hasta ${hm(r.fin)}</span></div>`).join('')}
          ${next.length ? `<div class="sub">Próximas</div>` + next.map((r) => `<div class="rec"><span class="ic">${ico('guide')}</span><div><b>${esc(r.t)}</b><small>canal ${esc(r.ch)}${r.st === 'error' ? ' · <span style="color:var(--bad)">choca con otra</span>' : ''}</small></div><span class="tm">${day(r.ini)} ${hm(r.ini)}</span></div>`).join('') : ''}
          ${(s.grab.ultimas || []).length ? `<div class="sub">Últimas</div>` + s.grab.ultimas.map((r) => `<div class="rec"><span class="ic ${r.ok === true ? 'ok' : r.ok === false ? 'bad' : ''}">${r.ok === true ? '✓' : r.ok === false ? '!' : '·'}</span><div><b>${esc(r.t)}</b><small>${r.ok === true ? 'revisada: bien' : r.ok === false ? '' : 'sin revisar'}${r.visto ? ' · vista' : ''}${r.dur ? ` · ${dur(r.dur)}` : ''}</small>${r.fallo ? `<small class="why">${esc(r.fallo)}</small>` : ''}</div><span class="tm">${r.ini ? `${day(r.ini)}` : ''}</span>${r.rk ? `<button class="del" data-del="${esc(r.rk)}" aria-label="Borrar grabación">${ico('trash')}<span>¿Borrar?</span></button>` : ''}</div>`).join('') : ''}
          ${!now.length && !next.length && !(s.grab.ultimas || []).length ? `<p class="empty">${s.grab.vinculado ? 'No hay grabaciones programadas ni hechas.' : 'Vincula el revisor de grabaciones con Plex para ver aquí las programadas.'}</p>` : ''}
        </div>
      </section>
      <section class="card">
        <h2>${ico('restart')}Acciones<span class="count">mantén pulsado</span></h2>
        <div class="acts">
          ${actBtn('reinicia_threadfin', 'restart', 'Reiniciar Threadfin', 'Si los canales no cargan o se repiten', 'danger')}
          ${actBtn('reinicia_plex', 'plex', 'Reiniciar Plex', 'Si Plex no responde. No lo hace si está grabando', 'danger')}
          ${actBtn('prueba_iptv', 'test', 'Probar el IPTV', '10 s del canal 1: velocidad de la señal')}
          ${actBtn('revisa_grabaciones', 'scan', 'Revisar grabaciones', 'Analiza ya las que falten')}
        </div>
        ${Object.entries(actResult).map(([k, r]) => `<div class="result ${r.ok ? 'ok' : 'bad'}">${esc(r.texto)}${r.ocupado ? `<br>${actBtn('reinicia_plex:forzar', 'warn', 'Reiniciar igualmente', 'Corta lo que esté grabando', 'danger')}` : ''}</div>`).join('')}
      </section>
      ${cfg.v ? `<section class="card"><h2>${ico('bell')}Avisos de vigilancia<span class="count">últimas 12 h</span></h2><div class="feed">${feedHtml()}</div></section>` : ''}`;
  }
  const actBtn = (cmd, ic, b, small, cls = '') => `<button class="act ${cls}" data-cmd="${cmd}"><span class="fill"></span>${ico(ic)}<div><b>${b}</b><small>${small}</small></div></button>`;
  // ---------- limpiar el disco ----------
  let clean = null;   // null · {loading} · {items, sel:Set} · {error}
  const fmtB = (b) => (b == null ? '' : b >= 1e9 ? `${(b / 1e9).toFixed(1).replace('.', ',')} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : b > 0 ? '<1 MB' : 'vacío');
  function cleanHtml() {
    if (!clean) return '';
    const head = `<h2>${ico('sparkle')}Limpiar disco<button class="x" data-act="clean-close" aria-label="Cerrar">✕</button></h2>`;
    if (clean.loading) return `<section class="card clean">${head}<p class="empty">Mirando qué se puede borrar…</p></section>`;
    if (clean.error) return `<section class="card clean">${head}<p class="empty">${esc(clean.error)}</p></section>`;
    const sel = clean.items.filter((i) => clean.sel.has(i.id));
    const total = sel.reduce((a, i) => a + (i.b || 0), 0);
    const rows = clean.items.map((i) => `<button class="ci ${clean.sel.has(i.id) ? 'on' : ''} ${i.no ? 'no' : ''} ${i.def ? '' : 'opt'}" data-clean="${esc(i.id)}" ${i.no ? 'disabled' : ''}>
        <span class="box">${clean.sel.has(i.id) ? '✓' : ''}</span>
        <span class="ct"><b>${esc(i.n)}</b><small>${esc(i.d)}</small></span>
        <span class="cb">${i.no ? '' : esc(fmtB(i.b))}</span></button>`).join('');
    const opt = `<p class="hint">${clean.items.some((i) => !i.def && !i.no) ? 'Lo de las pruebas y UHF no viene marcado: márcalo solo si ya no lo quieres. ' : ''}Esto no toca las grabaciones de Plex: esas se borran una a una con la papelera de cada grabación.</p>`;
    return `<section class="card clean">${head}<div class="cl">${rows}</div>${opt}
      ${sel.length ? actBtn('limpieza', 'sparkle', total ? `Liberar ${fmtB(total)}` : 'Limpiar', 'Mantén pulsado · lo marcado se borra para siempre', 'danger') : '<p class="hint">Marca algo para limpiar.</p>'}</section>`;
  }
  async function openClean() {
    clean = { loading: true }; render();
    $('.clean')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    try {
      const r = await send('limpieza', {});
      clean = { items: r.items, sel: new Set(r.items.filter((i) => i.def && !i.no).map((i) => i.id)) };
    } catch (e) { clean = { error: e.message }; }
    render();
  }

  function feedHtml() {
    if (feed === null) return '<p class="empty">Cargando…</p>';
    if (!feed.length) return '<p class="empty">Sin avisos: nada que contar.</p>';
    return feed.slice(0, 12).map((e) => `<div class="ev"><time>${hm(e.time)}</time><div><b>${esc(e.title || 'Aviso')}</b><p>${esc((e.message || '').slice(0, 300))}</p></div></div>`).join('');
  }

  // ---------- refrescar ----------
  async function refresh(manual = false) {
    if (!cfg || busy) return;
    busy = true; $('#refresh').classList.add('spin'); render();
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
    const f = $('.feed'); if (f) f.innerHTML = feedHtml();
  }

  // ---------- acciones: mantener pulsado para confirmar ----------
  const HOLD = 900;
  let holdT = null;
  function startHold(btn) {
    if (btn.classList.contains('busy')) return;
    clearTimeout(holdT);
    btn.style.setProperty('--hold', HOLD + 'ms');
    btn.classList.add('holding');
    navigator.vibrate?.(8);
    holdT = setTimeout(() => { btn.classList.remove('holding'); navigator.vibrate?.([12, 40, 12]); run(btn); }, HOLD);
  }
  function cancelHold(btn) { clearTimeout(holdT); btn?.classList.remove('holding'); }
  async function run(btn) {
    if (btn.classList.contains('busy')) return;
    const [cmd, flag] = btn.dataset.cmd.split(':');
    btn.classList.add('busy');
    const label = btn.querySelector('b').textContent;
    toast(`${label}…`);
    try {
      const r = await send(cmd, cmd === 'limpieza' ? { ids: [...clean.sel] } : flag === 'forzar' ? { forzar: true } : {});
      if (cmd === 'limpieza') { clean = null; if (S?.disco && r.libre) { S.disco.libre = r.libre; store.set('last', S); } }
      actResult = { [cmd]: r };
      toast(r.texto);
      if (cmd.startsWith('reinicia')) setTimeout(() => refresh(), 1500);
    } catch (e) { actResult = { [cmd]: { ok: false, texto: e.message } }; toast(e.message); }
    render();
  }
  document.addEventListener('pointerdown', (e) => { const b = e.target.closest('.act'); if (b) { e.preventDefault(); startHold(b); } });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((t) => document.addEventListener(t, (e) => { const b = e.target.closest?.('.act'); cancelHold(b || $('.act.holding')); }, true));
  document.addEventListener('keydown', (e) => { const b = document.activeElement?.closest?.('.act'); if (b && (e.key === 'Enter' || e.key === ' ') && !e.repeat) { e.preventDefault(); startHold(b); } });
  document.addEventListener('keyup', (e) => { if (e.key === 'Enter' || e.key === ' ') cancelHold($('.act.holding')); });
  document.addEventListener('contextmenu', (e) => { if (e.target.closest('.act')) e.preventDefault(); });

  document.addEventListener('click', (e) => {
    if (e.target.closest('#refresh')) refresh(true);
    const del = e.target.closest('[data-del]'); if (del) delRec(del);
    if (e.target.closest('[data-act="clean"]')) openClean();
    if (e.target.closest('[data-act="clean-close"]')) { clean = null; render(); }
    const ci = e.target.closest('[data-clean]');
    if (ci && clean?.sel) { const id = ci.dataset.clean; clean.sel.has(id) ? clean.sel.delete(id) : clean.sel.add(id); render(); }
    if (e.target.closest('[data-act="paste"]')) pastePair();
    if (e.target.closest('[data-act="unpair"]') && confirm('¿Desemparejar este dispositivo? Necesitarás el enlace del Mac para volver a usar el panel.')) {
      store.set('cfg', null); store.set('last', null); location.reload();
    }
  });

  // ---------- borrar una grabación: un toque arma la papelera, el segundo la borra ----------
  let delT = null;
  async function delRec(btn) {
    const rk = btn.dataset.del;
    if (btn.classList.contains('busy')) return;
    if (!btn.classList.contains('armed')) {
      document.querySelectorAll('.del.armed').forEach((b) => b.classList.remove('armed'));
      btn.classList.add('armed'); navigator.vibrate?.(8);
      clearTimeout(delT); delT = setTimeout(() => btn.classList.remove('armed'), 4000);
      return;
    }
    clearTimeout(delT);
    btn.classList.remove('armed'); btn.classList.add('busy');
    btn.closest('.rec').classList.add('going');
    toast('Borrando…');
    try {
      const r = await send('borra_grabacion', { rk });
      toast(r.texto);
      if (r.ok && S?.grab?.ultimas) { S.grab.ultimas = S.grab.ultimas.filter((x) => String(x.rk) !== rk); store.set('last', S); }
    } catch (e) { toast(e.message); }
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
    setInterval(() => { const st = $('.stale'); if (st && S && !busy) st.lastChild.textContent = `Datos del Mac ${ago(S.ts)}`; }, 20e3);
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
