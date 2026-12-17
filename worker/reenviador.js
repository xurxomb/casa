/* MiHOME · reenviador de órdenes a ntfy
   Desde el 17-12-2026 ntfy.sh rechaza (403, código 40399) lo que se publica desde una página web de otro sitio;
   leer sí deja. Este Cloudflare Worker publica en nombre del panel, como un servidor normal.
   Solo reenvía: el mensaje ya va cifrado y firmado desde el panel, aquí no se puede leer ni cambiar sin que el Mac lo note.

   POST /<tema>-ord   (cuerpo: el mensaje cifrado)  →  lo mismo que contesta ntfy.sh */

const ORIGINS = ['https://xurxomb.github.io'];
const TEMA = /^[A-Za-z0-9_-]{16,64}-ord$/;   // solo el tema de órdenes de MiHOME: no es un reenviador abierto
const MAX = 16 * 1024;

export default {
  async fetch(req) {
    const origin = req.headers.get('Origin') || '';
    const ok = ORIGINS.includes(origin) || /^http:\/\/localhost(:\d+)?$/.test(origin);
    const cors = { 'Access-Control-Allow-Origin': ok ? origin : ORIGINS[0], 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': '*', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
    const send = (status, obj) => new Response(typeof obj === 'string' ? obj : JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const tema = new URL(req.url).pathname.replace(/^\/+|\/+$/g, '');
    if (req.method === 'GET' && !tema) return send(200, { ok: true, servicio: 'reenviador de MiHOME' });
    if (!ok) return send(403, { error: 'origen no permitido' });
    if (req.method !== 'POST' || !TEMA.test(tema)) return send(404, { error: 'aquí solo se reenvían órdenes de MiHOME' });
    const body = await req.text();
    if (body.length > MAX) return send(413, { error: 'mensaje demasiado grande' });
    try {
      const r = await fetch(`https://ntfy.sh/${tema}`, { method: 'POST', body });
      return send(r.status, await r.text());
    } catch (e) {
      return send(502, { error: `ntfy no responde: ${String(e && e.message || e).slice(0, 120)}` });
    }
  },
};
