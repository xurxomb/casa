#!/usr/bin/env python3
"""Casa · agente del Mac.

Escucha las órdenes del panel (https://xurxomb.github.io/casa/) en un tema de ntfy,
las comprueba y responde en otro tema. Todo va cifrado y firmado con una clave que
solo tienen el Mac y tu móvil: ntfy solo ve texto ilegible.

  · Configuración: ~/DVR/casa/casa.json (0600) — la crea instala.sh
  · Órdenes permitidas: estado, reinicia_threadfin, reinicia_plex, revisa_grabaciones, prueba_iptv,
    borra_grabacion, limpieza, canales, comprueba_canales, internet, velocidad, red, red_ajusta,
    copia, reinicia_agente, actualiza_guia, salud, sensores, sensor_nombre, informe, luz, apple, todo
  · Nada más se puede ejecutar: no hay órdenes libres.

Cifrado (igual que en app.js):
  kEnc = HMAC(K, "casa-enc"), kMac = HMAC(K, "casa-mac")
  texto = deflate(JSON); flujo = HMAC(kEnc, nonce ‖ contador) por bloques; c = texto XOR flujo
  firma = HMAC(kMac, "v1" ‖ nonce ‖ c)   (cifrar y luego firmar)
"""
import base64, concurrent.futures, fcntl, hashlib, hmac, http.server, json, math, os, re, secrets, shutil, socket, struct, subprocess, sys, threading, time, unicodedata, urllib.error, urllib.parse, urllib.request, zlib
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

HOME = os.path.expanduser('~')
CONF = os.environ.get('CASA_CONF') or os.path.join(HOME, 'DVR/casa/casa.json')
LOG = os.path.join(HOME, 'DVR/casa/agente.log')
NTFY = 'https://ntfy.sh'
VERSION = '1.0'
UID = os.getuid()
TF_HOSTS = ('127.0.0.1', '192.168.1.40')   # Threadfin escucha en la IP de la red de casa


def threadfin():
    """URL base de Threadfin que responde (o la de la red de casa si ninguna)"""
    ip = sh(['ipconfig', 'getifaddr', 'en0']).strip()
    for h in dict.fromkeys((*TF_HOSTS, ip)):
        if h and http_code(f'http://{h}:34400/web/', 3) == 200:
            return f'http://{h}:34400'
    return 'http://192.168.1.40:34400'


def log(msg):
    line = f'{datetime.now():%Y-%m-%d %H:%M:%S} {msg}'
    print(line, flush=True)
    try:
        with open(LOG, 'a') as f:
            f.write(line + '\n')
    except OSError:
        pass


# ---------------- cifrado ----------------
b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b'=').decode()
unb64 = lambda s: base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))


class Sobre:
    def __init__(self, clave_b64):
        k = unb64(clave_b64)
        self.kenc = hmac.new(k, b'casa-enc', hashlib.sha256).digest()
        self.kmac = hmac.new(k, b'casa-mac', hashlib.sha256).digest()

    def _flujo(self, nonce, n):
        out = bytearray()
        i = 0
        while len(out) < n:
            out += hmac.new(self.kenc, nonce + struct.pack('>I', i), hashlib.sha256).digest()
            i += 1
        return bytes(out[:n])

    def cierra(self, obj):
        z = zlib.compressobj(9, zlib.DEFLATED, -15)
        pt = z.compress(json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode()) + z.flush()
        nonce = secrets.token_bytes(16)
        c = bytes(a ^ b for a, b in zip(pt, self._flujo(nonce, len(pt))))
        t = hmac.new(self.kmac, b'v1' + nonce + c, hashlib.sha256).digest()
        return json.dumps({'v': 1, 'n': b64(nonce), 'c': b64(c), 't': b64(t)})

    def abre(self, txt):
        e = json.loads(txt)
        if e.get('v') != 1:
            raise ValueError('versión')
        nonce, c, t = unb64(e['n']), unb64(e['c']), unb64(e['t'])
        if not hmac.compare_digest(t, hmac.new(self.kmac, b'v1' + nonce + c, hashlib.sha256).digest()):
            raise ValueError('firma')
        pt = bytes(a ^ b for a, b in zip(c, self._flujo(nonce, len(c))))
        return json.loads(zlib.decompress(pt, -15))


# ---------------- utilidades ----------------
def sh(cmd, timeout=15):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:
        return ''


def http_code(url, timeout=6):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return 0


def plex_token():
    p = os.path.join(HOME, 'DVR/revisor/.plex/token')
    try:
        return json.load(open(p))
    except Exception:
        return None


def plex(path, t, method='GET'):
    r = urllib.request.Request('http://127.0.0.1:32400' + path, method=method, headers={
        'Accept': 'application/json', 'X-Plex-Token': t['token'], 'X-Plex-Client-Identifier': t['cid'], 'X-Plex-Product': 'MiHOME'})
    with urllib.request.urlopen(r, timeout=20) as f:
        body = f.read()
        return json.loads(body) if body.strip() else {}


def sintonizador():
    """¿Plex tiene abierto el sintonizador de Threadfin? y qué canal"""
    ocupado = any('Plex' in l for l in sh(['lsof', '-nP', '-iTCP:34400', '-sTCP:ESTABLISHED']).splitlines())
    canal = None
    if ocupado:
        for l in reversed(tail(os.path.join(HOME, 'DVR/threadfin.log'), 400)):
            m = re.search(r'Channel Name:\s+(.*)$', l)
            if m:
                canal = re.sub(r'\x1b\[[0-9;]*m', '', m.group(1)).replace('ES: ', '').strip()
                break
    return ocupado, canal


def tail(path, n):
    try:
        with open(path, 'rb') as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - 200 * n))
            return f.read().decode(errors='ignore').splitlines()[-n:]
    except OSError:
        return []


# ---------------- otras apps: Tailscale, UHF Server, NordVPN y otras VPN ----------------
TS_CLI = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'


def _fecha(iso):
    try:
        t = int(datetime.fromisoformat(iso.replace('Z', '+00:00')[:19] + '+00:00').timestamp())
        return t if t > 0 else None
    except Exception:
        return None


def apps_red():
    out = {}
    nc = sh(['scutil', '--nc', 'list'], 5).splitlines()
    # Tailscale: el túnel (VPN del sistema) y el servicio, con los equipos de la red
    if os.path.exists(TS_CLI):
        ts = {'vpn': next((l.split('(')[1].split(')')[0] for l in nc if 'io.tailscale' in l and '(' in l), '')}
        try:
            d = json.loads(sh([TS_CLI, 'status', '--json'], 8))
            ts['estado'] = d.get('BackendState')
            ts['equipos'] = [{'n': (p.get('DNSName') or p.get('HostName') or '').split('.')[0], 'os': p.get('OS'),
                              'on': bool(p.get('Online')), 'visto': _fecha(p.get('LastSeen') or '')}
                             for p in (d.get('Peer') or {}).values()]
        except Exception:
            pass
        ts['ok'] = ts.get('estado') == 'Running' and ts['vpn'] == 'Connected'
        out['tailscale'] = ts
    # UHF Server: su API en el puerto 8000 y desde dónde se abre
    pr = sh(['pgrep', '-fl', 'uhf-server-bin/uhf-server'], 5)
    if pr.strip() or os.path.exists('/Applications/UHF Server.app') or os.path.exists(os.path.join(HOME, 'Downloads/UHF Server.app')):
        u = {'corre': bool(pr.strip()), 'descargas': 'AppTranslocation' in pr or '/Downloads/' in pr}
        t0 = time.time()
        try:
            with urllib.request.urlopen('http://127.0.0.1:8000/server/stats', timeout=4) as r:
                d = json.load(r)
            u.update(ok=True, version=d.get('version'), desde=int(time.time() - float(d.get('uptime_seconds') or 0)))
        except Exception:
            u['ok'] = False
        u['ms'] = round((time.time() - t0) * 1000)
        out['uhf'] = u
    # NordVPN: si está abierta y si tiene el túnel puesto
    if os.path.exists('/Applications/NordVPN.app'):
        out['nordvpn'] = {'abierta': bool(sh(['pgrep', '-x', 'NordVPN'], 5).strip()),
                          'conectada': any('nordvpn' in l.lower() and '(Connected)' in l for l in nc)}
    # cualquier otra VPN del sistema que esté puesta
    out['otras_vpn'] = [l.split('"')[1] for l in nc if '(Connected)' in l and l.count('"') >= 2
                        and 'io.tailscale' not in l and 'nordvpn' not in l.lower()]
    return out


# ---------------- estado ----------------
def estado():
    s = {'v': VERSION, 'ts': int(time.time())}
    s['mac'] = {'nombre': sh(['scutil', '--get', 'ComputerName']).strip(), 'ip': sh(['ipconfig', 'getifaddr', 'en0']).strip()}
    try:
        bt = int(re.search(r'sec = (\d+)', sh(['sysctl', '-n', 'kern.boottime'])).group(1))
        s['mac']['arranque'] = bt
    except Exception:
        pass
    s['mac']['carga'] = round(os.getloadavg()[0], 2)
    s['mac']['nucleos'] = os.cpu_count()
    # energía
    b = sh(['pmset', '-g', 'batt'])
    m = re.search(r'(\d+)%', b)
    s['energia'] = {'bateria': int(m.group(1)) if m else None, 'cargador': 'AC Power' in b,
                    'despierto': re.search(r'SleepDisabled\s+1', sh(['pmset', '-g'])) is not None}
    # disco
    try:
        st = os.statvfs('/')
        s['disco'] = {'libre': st.f_bavail * st.f_frsize, 'total': st.f_blocks * st.f_frsize}
        du = sh(['du', '-sk', os.path.join(HOME, 'Grabaciones')], timeout=20).split()
        s['disco']['grabaciones'] = int(du[0]) * 1024 if du else 0
    except Exception:
        pass
    s['discos'] = discos()
    s['externo'] = externo_info()
    s['copia'] = copias_info()
    # servicios
    t0 = time.time(); c = http_code('http://127.0.0.1:32400/identity'); tp = time.time() - t0
    s['plex'] = {'ok': c == 200, 'codigo': c, 'ms': round(tp * 1000)}
    c = http_code(threadfin() + '/web/')
    ocupado, canal = sintonizador()
    s['threadfin'] = {'ok': c == 200, 'codigo': c, 'ocupado': ocupado, 'canal': canal}
    t0 = time.time(); r = sh(['dig', '@127.0.0.1', 'apple.com', '+short', '+time=2', '+tries=1'], timeout=5).strip()
    s['dns'] = {'ok': bool(r), 'ms': round((time.time() - t0) * 1000)}
    try:
        s.update(apps_red())
    except Exception as e:
        log(f'apps_red: {e}')
    # IPTV: cortes del proveedor hoy (EC 1204 = ffmpeg se cortó; desde el 12/12 los apunta ffmpeg_reintenta.sh)
    hoy = datetime.now().strftime('%Y/%m/%d')
    cortes = [l for l in tail(os.path.join(HOME, 'DVR/threadfin.log'), 4000) if hoy in l and 'EC: 1204' in l]
    cortes += [l for l in tail(CORTES, 500) if l.startswith(hoy.replace('/', '-')) and '(intento 1)' in l]
    cortes.sort(key=lambda l: re.search(r'\d\d:\d\d:\d\d', l).group(0))
    s['iptv'] = {'cortes_hoy': len(cortes),
                 'ultimo_corte': (re.search(r'(\d\d:\d\d):\d\d', cortes[-1]).group(1) if cortes else None)}
    # guía
    ult = [l for l in tail(os.path.join(HOME, 'DVR/actualizacion.log'), 50) if 'OK: EPG' in l]
    s['guia'] = {'ultima': ult[-1][:16] if ult else None,
                 'programas': (re.search(r'(\d+) programas', ult[-1]).group(1) if ult else None)}
    # vigilancia: los problemas que ve ahora mismo
    try:
        st = open(os.path.join(HOME, 'DVR/vigilancia.state')).read().strip()
        s['vigilancia'] = [x for x in st.splitlines() if x]
    except OSError:
        s['vigilancia'] = []
    # grabaciones (con la clave del revisor, si está vinculado)
    s['grab'] = grabaciones()
    return s


def grabaciones():
    g = {'vinculado': False, 'proximas': [], 'ultimas': []}
    rev = {}
    try:
        rev = json.load(open(os.path.join(HOME, 'DVR/revisor/revisadas.json')))
    except Exception:
        pass
    t = plex_token()
    if not t:
        for k, v in sorted(rev.items(), key=lambda kv: kv[1].get('cuando', ''), reverse=True)[:5]:
            g['ultimas'].append({'t': v.get('titulo', ''), 'ok': not v['resultado'].get('fallos'), 'fallo': '; '.join(v['resultado'].get('fallos') or [])[:400]})
        return g
    g['vinculado'] = True
    try:
        subs = plex('/media/subscriptions?includeGrabs=1', t)['MediaContainer'].get('MediaSubscription', [])
        xe = _xepg()
        for sub in subs:
            for op in sub.get('MediaGrabOperation', []):
                md = op.get('Metadata', {}); me = (md.get('Media') or [{}])[0]
                g['proximas'].append({'t': (md.get('grandparentTitle') or md.get('title') or ''), 'ini': me.get('beginsAt'), 'fin': me.get('endsAt'),
                                      'ch': me.get('channelVcn') or me.get('channelIdentifier'), 'st': op.get('status'),
                                      'chn': xe.get(str(me.get('channelVcn') or me.get('channelIdentifier')), (None, None))[1]})
        g['proximas'].sort(key=lambda x: x['ini'] or 0)
        g['proximas'] = g['proximas'][:5]
        for p in g['proximas'][:3]:   # canales de reserva: los otros en los que la guía pone el mismo programa
            sub = next((sb.get('key') for sb in subs for op in sb.get('MediaGrabOperation', [])
                        if ((op.get('Metadata') or {}).get('Media') or [{}])[0].get('beginsAt') == p['ini']), None)
            if sub and p['st'] != 'inprogress':
                try:
                    p['alt'] = [xe[c][1] or f'canal {c}' for c in _alternativas(t, sub)[1] if c != str(p['ch']) and c in xe]
                except Exception:
                    pass
        g['reserva'] = [{k: v.get(k) for k in ('ini', 'de', 'den', 'a', 'an', 'motivo', 'cambio', 'ok')}
                        for v in _lee_json(RESERVA, {}).values() if v.get('cambio') and time.time() - v['cambio'] < 86400]
        for d in plex('/library/sections', t)['MediaContainer'].get('Directory', []):
            if d.get('type') != 'show':
                continue
            for it in plex(f"/library/sections/{d['key']}/all?type=4&sort=addedAt:desc&X-Plex-Container-Start=0&X-Plex-Container-Size=5", t)['MediaContainer'].get('Metadata', []):
                md = (it.get('Media') or [{}])[0]
                m = re.match(r'^(✅|⚠️) Grabación (?:revisada|con fallos): ?(.*)$', it.get('summary') or '', re.M)
                g['ultimas'].append({'rk': it.get('ratingKey'), 't': (it.get('grandparentTitle') or ''), 'ini': int(md.get('mediaGrabBeginsAt') or it.get('addedAt') or 0),
                                     'dur': round((it.get('duration') or 0) / 1000), 'ok': (m.group(1) == '✅') if m else None,
                                     'fallo': (m.group(2)[:400] if m and m.group(1) != '✅' else ''), 'nota': (m.group(2)[:400] if m and m.group(1) == '✅' and m.group(2).startswith('Se ve bien') else ''), 'visto': bool(it.get('viewCount'))})
        g['ultimas'] = sorted(g['ultimas'], key=lambda x: x['ini'], reverse=True)[:5]
    except Exception as e:
        g['error'] = str(e)[:80]
    return g


# ---------------- acciones ----------------
def espera(pred, segundos):
    for _ in range(segundos * 2):
        if pred():
            return True
        time.sleep(0.5)
    return False


def reinicia_threadfin(args):
    sh(['launchctl', 'kickstart', '-k', f'gui/{UID}/com.threadfin'])
    ok = espera(lambda: http_code(threadfin() + '/web/', 2) == 200, 25)
    return {'texto': 'Threadfin reiniciado' if ok else 'Threadfin no vuelve a responder', 'ok': ok}


def reinicia_plex(args):
    ocupado, canal = sintonizador()
    if ocupado and not args.get('forzar'):
        return {'texto': f'Plex está grabando o reproduciendo ({canal or "un canal"}). Reiniciarlo cortaría la grabación.', 'ok': False, 'ocupado': True}
    sh(['osascript', '-e', 'quit app "Plex Media Server"'], 30)
    espera(lambda: http_code('http://127.0.0.1:32400/identity', 2) != 200, 20)
    sh(['open', '-a', os.path.join(HOME, 'Applications/Plex Media Server.app')])
    ok = espera(lambda: http_code('http://127.0.0.1:32400/identity', 2) == 200, 60)
    return {'texto': 'Plex reiniciado' if ok else 'Plex no vuelve a responder', 'ok': ok}


def revisa_grabaciones(args):
    r = os.path.join(HOME, 'DVR/revisor/revisor.py')
    if not os.path.exists(r):
        return {'texto': 'El revisor no está instalado', 'ok': False}
    subprocess.Popen(['/usr/bin/python3', r], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
                     env={**os.environ, 'PATH': '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'})
    return {'texto': 'Revisando: te llegará un aviso por cada grabación nueva', 'ok': True}


def prueba_iptv(args):
    with _vig_lock:
        return _prueba_iptv(args)


def _prueba_iptv(args):
    ocupado, canal = sintonizador()
    if ocupado:
        return {'texto': f'El sintonizador está ocupado ({canal or "Plex"}): no hago la prueba para no cortar nada.', 'ok': False}
    try:
        with urllib.request.urlopen(threadfin() + '/lineup.json', timeout=8) as f:
            lu = json.load(f)
    except Exception:
        return {'texto': 'Threadfin no responde', 'ok': False}
    num = str(args.get('canal') or '1')
    ch = next((c for c in lu if c.get('GuideNumber') == num), lu[0] if lu else None)
    if not ch:
        return {'texto': 'No hay canales en Threadfin', 'ok': False}
    seg = 10
    t0 = time.time(); n = 0; primero = None
    try:
        with urllib.request.urlopen(ch['URL'], timeout=15) as f:
            while time.time() - t0 < seg:
                b = f.read(65536)
                if not b:
                    break
                if primero is None:
                    primero = time.time() - t0
                n += len(b)
    except Exception as e:
        return {'texto': f'Sin señal: {str(e)[:80]}', 'ok': False}
    dur = max(0.1, time.time() - t0)
    mbps = n * 8 / dur / 1e6
    nombre = re.sub(r'^ES:\s*', '', ch.get('GuideName', '')).strip()
    ok = mbps > 1.5
    return {'texto': f"{nombre}: {mbps:.1f} Mbit/s, primer dato en {primero or 0:.1f} s" + ('' if ok else ' · muy poca señal'), 'ok': ok,
            'mbps': round(mbps, 1)}


def informe(args):
    """el informe completo del revisor sobre una grabación (se pide al abrirla en MiHOME)"""
    v = _lee_json(os.path.join(HOME, 'DVR/revisor/revisadas.json'), {}).get(str(args.get('rk', '')))
    if not v:
        return {'ok': False, 'texto': 'El revisor todavía no ha mirado esta grabación'}
    r = v.get('resultado') or {}
    if not r.get('informe'):
        return {'ok': False, 'texto': 'Se revisó antes de que hubiera informe detallado'}
    return {'ok': True, 'cuando': v.get('cuando'), 'tardo': v.get('tardo'), 'bytes': r.get('bytes'),
            'lineas': [[str(x)[:420] for x in l] for l in r['informe'][:10]]}


def borra_grabacion(args):
    """Borra de Plex (y del disco) una grabación ya terminada. Solo grabaciones del DVR."""
    rk = str(args.get('rk', ''))
    if not rk.isdigit():
        return {'texto': 'Grabación no válida', 'ok': False}
    t = plex_token()
    if not t:
        return {'texto': 'Hace falta vincular el revisor con Plex', 'ok': False}
    try:
        it = plex(f'/library/metadata/{rk}', t)['MediaContainer']['Metadata'][0]
    except Exception:
        return {'texto': 'Esa grabación ya no está en Plex', 'ok': False}
    me = (it.get('Media') or [{}])[0]
    if it.get('type') != 'episode' or me.get('origin', 'dvr') != 'dvr':
        return {'texto': 'Solo se pueden borrar grabaciones', 'ok': False}
    if me.get('mediaGrabStatus', 'complete') != 'complete':
        return {'texto': 'Se está grabando todavía', 'ok': False}
    files = [p.get('file') for m in it.get('Media') or [] for p in m.get('Part') or [] if p.get('file')]
    if any(f.startswith(EXT_VOL + '/') for f in files) and not ext_montado():
        return {'texto': 'Está en el disco externo: conéctalo para borrarla', 'ok': False}
    size = sum(os.path.getsize(f) for f in files if os.path.exists(f))
    titulo = (it.get('grandparentTitle') or it.get('title') or '')
    plex(f'/library/metadata/{rk}', t, 'DELETE')
    fuera = espera(lambda: not any(os.path.exists(f) for f in files), 10)
    log(f'grabación borrada: {rk} · {titulo}')
    if not fuera:
        return {'texto': f'Quitada de Plex, pero el archivo sigue en el disco: {titulo}', 'ok': False}
    gb = f'{size / 1e9:.1f}'.replace('.', ',')
    return {'texto': f'Borrada: {titulo} · {gb} GB liberados' if size >= 1e8 else f'Borrada: {titulo}', 'ok': True}


# ---------------- limpieza del disco ----------------
CACHES = os.path.join(HOME, 'Library/Caches')
LOGS = [os.path.join(HOME, 'Library/Logs'), os.path.join(HOME, 'Library/Application Support/Plex Media Server/Logs')]
PRUEBAS = os.path.join(HOME, 'DVR/prueba_grabaciones')
UHF = os.path.join(HOME, 'UHF Recordings')
TRASH = os.path.join(HOME, '.Trash')


def ocupa(path):
    """Bytes en disco de un archivo o carpeta (sin seguir enlaces; lo que no se puede leer, no cuenta)."""
    try:
        st = os.lstat(path)
    except OSError:
        return 0
    if not os.path.isdir(path) or os.path.islink(path):
        return st.st_blocks * 512
    n = 0
    for raiz, dirs, files in os.walk(path, onerror=lambda e: None):
        for f in files:
            try:
                n += os.lstat(os.path.join(raiz, f)).st_blocks * 512
            except OSError:
                pass
    return n


def quita(path):
    try:
        if os.path.isdir(path) and not os.path.islink(path):
            import shutil
            shutil.rmtree(path, ignore_errors=True)
        else:
            os.remove(path)
    except OSError:
        pass


def _caches():
    # las de Apple y Safari se dejan: macOS las gestiona y algunas están protegidas
    try:
        return [os.path.join(CACHES, n) for n in os.listdir(CACHES) if not n.startswith(('com.apple.', '.')) and 'safari' not in n.lower()]
    except OSError:
        return []


def _logs_viejos():
    lim = time.time() - 14 * 86400
    out = []
    for d in LOGS:
        for raiz, _, files in os.walk(d, onerror=lambda e: None):
            for f in files:
                p = os.path.join(raiz, f)
                try:
                    if os.lstat(p).st_mtime < lim:
                        out.append(p)
                except OSError:
                    pass
    return out


def _pruebas():
    try:
        return [os.path.join(PRUEBAS, n) for n in os.listdir(PRUEBAS) if n.endswith('.ts')]
    except OSError:
        return []


def _uhf():
    try:
        return [os.path.join(UHF, n) for n in os.listdir(UHF) if not n.startswith('.')]
    except OSError:
        return []


def _papelera():
    try:
        return [os.path.join(TRASH, n) for n in os.listdir(TRASH) if n != '.DS_Store']
    except OSError:
        return None   # macOS no deja leerla sin permiso


def _snapshots():
    out = sh(['tmutil', 'listlocalsnapshots', '/'], 20)
    return [l for l in out.splitlines() if 'com.apple.TimeMachine' in l]


def limpieza(args):
    ids = args.get('ids')
    if not ids:   # solo mirar: qué hay y cuánto ocupa
        it = []
        cs = _caches(); it.append({'id': 'cache', 'n': 'Cachés de las apps', 'd': 'Temporales que las apps vuelven a crear solas', 'b': sum(map(ocupa, cs)), 'def': True})
        lg = _logs_viejos(); it.append({'id': 'logs', 'n': 'Registros antiguos', 'd': f'{len(lg)} logs de más de 14 días (Mac y Plex)', 'b': sum(map(ocupa, lg)), 'def': True})
        pa = _papelera()
        if pa is None:
            it.append({'id': 'papelera', 'n': 'Papelera', 'd': 'El Mac no deja vaciarla desde aquí sin darle permiso', 'b': 0, 'def': False, 'no': True})
        else:
            it.append({'id': 'papelera', 'n': 'Papelera', 'd': f'{len(pa)} elementos · se borran para siempre', 'b': sum(map(ocupa, pa)), 'def': True})
        sn = _snapshots()
        if sn:
            it.append({'id': 'tm', 'n': 'Copias locales de Time Machine', 'd': f'{len(sn)} instantáneas guardadas en este disco; tu copia externa no se toca', 'b': None, 'def': True})
        pr = _pruebas()
        if pr:
            it.append({'id': 'pruebas', 'n': 'Vídeos de las pruebas del IPTV', 'd': f'{len(pr)} vídeos sueltos de las pruebas · no son los de la lista de grabaciones', 'b': sum(map(ocupa, pr)), 'def': False})
        uh = _uhf()
        if uh:
            it.append({'id': 'uhf', 'n': 'Carpeta vieja de UHF Server', 'd': ('No salen en la lista de Plex: ' + ', '.join(os.path.basename(u) for u in uh)), 'b': sum(map(ocupa, uh)), 'def': False})
        return {'items': it, 'libre': os.statvfs('/').f_bavail * os.statvfs('/').f_frsize}
    antes = os.statvfs('/'); antes = antes.f_bavail * antes.f_frsize
    hecho = []
    for i in ids:
        if i == 'cache':
            for p in _caches(): quita(p)
        elif i == 'logs':
            for p in _logs_viejos(): quita(p)
        elif i == 'papelera':
            for p in _papelera() or []: quita(p)
        elif i == 'tm':
            sh(['tmutil', 'thinlocalsnapshots', '/', '999999999999', '4'], 120)
        elif i == 'pruebas':
            for p in _pruebas(): quita(p)
        elif i == 'uhf':
            for p in _uhf(): quita(p)
        else:
            continue
        hecho.append(i)
    time.sleep(2)   # APFS tarda un momento en contar el espacio liberado
    st = os.statvfs('/'); despues = st.f_bavail * st.f_frsize
    log(f'limpieza: {",".join(hecho)} · {(despues - antes) / 1e9:.2f} GB')
    gb = f'{max(0, despues - antes) / 1e9:.1f}'.replace('.', ',')
    libre = f'{despues / 1e9:.0f}'
    return {'texto': f'Disco limpio: {gb} GB liberados · quedan {libre} GB libres', 'ok': True, 'libre': despues}


# ---------------- vigilante de canales LaLiga ----------------
# Cada 15 min pide un trocito (≈380 KB) de cada variante, directo al proveedor, y lo tira:
# no se guarda vídeo en el disco. Si el proveedor redirige al servidor del vídeo negro de relleno
# (185.202.100.52, siempre los mismos bytes), el canal está caído aunque «funcione».
# Solo se guarda el resultado (estado, Mbit/s) en ~/DVR/casa/canales.json, y cada noche a las 4:00
# se recorta a las últimas 24 h.
VIGILADOS = [
    # fuera desde el 12/12: Movistar LaLiga HDR (2126793) y DAZN LaLiga HD (839982) solo daban vídeo negro;
    # están desactivados en Threadfin (904, 910 y 914) para que nada se grabe de ellos.
    # fuera desde el 14/12: DAZN LaLiga VIP UHD (839974), que no es un canal sino un rótulo del proveedor con un vídeo
    # decorativo en bucle. Del 14/12 al 16/12 los canales 1 y 4 fueron los HEVC; desde el 16/12 los canales 1, 2, 4 y 5
    # son las variantes originales (Movistar LaLiga ULTRA RAW, LaLiga 2 RAW, DAZN LaLiga UHD y DAZN LaLiga 2 UHD): las
    # que el proveedor recodifica (HEVC, HD 720p, SD, con sonido AAC 44,1 kHz) llevan el sonido desfasado a ratos.
    ('Movistar LaLiga', 'HD', '2126805'), ('Movistar LaLiga', 'UHD', '2126796'), ('Movistar LaLiga', 'HEVC', '2126798'),
    ('DAZN LaLiga', 'UHD', '839972'), ('DAZN LaLiga', 'RAW', '2133295'), ('DAZN LaLiga', 'HEVC', '839973'),
    ('Movistar Plus+', 'HD', '840100'), ('Movistar Plus+', 'UHD', '840088'),
]
PASO = 900
CANALES = os.path.join(HOME, 'DVR/casa/canales.json')
RELLENO_HOST = '185.202.100.52'
UA = 'VLC/3.0.20 LibVLC/3.0.20'
_vig_lock = threading.Lock()


def _urls():
    try:
        lines = open(os.path.join(HOME, 'DVR/iptv.m3u'), errors='ignore').read().splitlines()
    except OSError:
        return {}
    out = {}
    for i, l in enumerate(lines[:-1]):
        if l.startswith('#EXTINF'):
            m = re.search(r'/(\d+)(?:\.\w+)?$', lines[i + 1])
            if m:
                out[m.group(1)] = lines[i + 1]
    return out


_SUP = {'ᵁᴴᴰ': 'UHD', 'ᴴᴰᴿ': 'HDR', 'ᴴᴰ': 'HD', 'ᴿᴬᵂ': 'RAW', 'ʰᵉᵛᶜ': 'HEVC', 'ᴸᴼᵂ': 'LOW', 'ᵁᴸᵀᴿᴬ': 'ULTRA', '⁽ᴮᴷ⁾': '(BK)'}
_PAL = {'LALIGA': 'LaLiga', 'PLUS+': 'Plus+', 'DE': 'de', 'DEL': 'del', 'Y': 'y'}
_SIGLAS = {'HD', 'UHD', 'SD', 'RAW', 'HEVC', 'HDR', 'LOW', 'TV', 'TV3', 'DAZN', 'M+', 'F1', 'AXN', 'AMC', 'TCM', 'ETB', 'DMAX', 'XTRM', 'BOM', 'TCM', '(BK)'}


def nombre_canal(raw):
    """«3 ES: MOVISTAR LALIGA 3 ᴴᴰ» → «Movistar LaLiga 3» (la calidad HD se da por hecha)"""
    s = re.sub(r'^\d+\s+', '', raw or '')
    s = re.sub(r'^ES:\s*', '', s)
    for k, v in _SUP.items():
        s = s.replace(k, ' ' + v)
    s = re.sub(r'\bLA LIGA\b', 'LALIGA', s)
    s = re.sub(r'\(\s*SOLO EVENTOS\s*\)', '', s)
    pal = [_PAL.get(w, w if w in _SIGLAS or w.isdigit() else w.title()) for w in s.split()]
    if pal and pal[-1] == 'HD':
        pal.pop()
    return ' '.join(pal)


def _xepg():
    """canales activos de Threadfin: número → (id del stream, nombre)"""
    try:
        d = json.load(open(os.path.join(HOME, '.threadfin/xepg.json')))
    except Exception:
        return {}
    out = {}
    for c in d.values():
        m = re.search(r'/(\d+)(?:\.\w+)?$', c.get('url', ''))
        if c.get('x-active') and m:
            out[str(c.get('x-channelID'))] = (m.group(1), nombre_canal(c.get('x-name', '')))
    return out


def _vigilados():
    """los fijos + el canal de cada grabación de las próximas 24 h (o en marcha)"""
    lista = list(VIGILADOS)
    t = plex_token()
    if not t:
        return lista
    xe = _xepg()
    try:
        for sub in plex('/media/subscriptions?includeGrabs=1', t)['MediaContainer'].get('MediaSubscription', []):
            for op in sub.get('MediaGrabOperation', []):
                me = ((op.get('Metadata') or {}).get('Media') or [{}])[0]
                ini = me.get('beginsAt') or 0
                num = str(me.get('channelVcn') or '')
                if num in xe and (op.get('status') == 'inprogress' or -3600 < ini - time.time() < 24 * 3600):
                    sid = xe[num][0]
                    if all(v[2] != sid for v in lista):
                        lista.append(('Próximas grabaciones', xe[num][1] or f'Canal {num}', sid))
    except Exception:
        pass
    return lista


def _hist():
    try:
        return json.load(open(CANALES))
    except Exception:
        return {'relleno': [], 'muestras': []}


def _guarda_hist(h):
    corte = time.time() - 24 * 3600
    h['muestras'] = [m for m in h['muestras'] if m[0] >= corte]
    tmp = CANALES + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(h, f, separators=(',', ':'))
    os.replace(tmp, CANALES)


def _calidad(buf):
    """resolución, bitrate real y códec del trozo descargado (sin abrir otra conexión)"""
    try:
        cmd = ['/opt/homebrew/bin/ffprobe', '-v', 'error', '-probesize', '5000000', '-analyzeduration', '5000000', '-select_streams', 'v:0']
        st = json.loads(subprocess.run(cmd + ['-show_entries', 'stream=codec_name,height,field_order,r_frame_rate', '-of', 'json', '-i', 'pipe:0'],
                                       input=buf, capture_output=True, timeout=15).stdout)['streams'][0]
        pts = [float(x) for x in subprocess.run(cmd + ['-show_entries', 'packet=pts_time', '-of', 'csv=p=0', '-i', 'pipe:0'],
                                                 input=buf, capture_output=True, timeout=15).stdout.decode().split() if x not in ('', 'N/A')]
    except Exception:
        return None
    dur = max(pts) - min(pts) if len(pts) > 2 else 0
    a, b = (st.get('r_frame_rate') or '0/1').split('/')
    fps = float(a) / max(1, float(b))
    entrelazado = st.get('field_order') in ('tt', 'bb', 'tb', 'bt')
    alto = st.get('height') or 0
    r = f"{alto}{'i' if entrelazado else 'p'}{'50' if fps >= 48 and not entrelazado else ''}" if alto else None
    return {'r': r, 'c': (st.get('codec_name') or '').upper(), 'b': round(len(buf) * 8 / dur / 1e6, 1) if dur > .5 else None, 'dur': dur}


def _sonda(url, relleno):
    """estado de una variante: o = va bien · n = vídeo negro de relleno · x = caído · l = llega justo o muy lento
    devuelve (estado, Mbit/s de descarga, segundos hasta el primer dato, huella del relleno, calidad)"""
    t0 = time.time()
    try:
        r = urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': UA}), timeout=10)
    except Exception:
        return 'x', 0, None, None, None
    try:
        host = urllib.parse.urlparse(r.geturl()).hostname
        first = None; buf = bytearray(); huella = None
        while len(buf) < 1536 * 1024 and time.time() - t0 < 6:
            b = r.read(65536)
            if not b:
                break
            if first is None:
                first = time.time() - t0
                huella = hashlib.sha1(b[:4096]).hexdigest()[:12]
            buf += b
    except Exception:
        return 'x', 0, None, None, None
    finally:
        r.close()
    total = max(.1, time.time() - t0)
    mbps = round(len(buf) * 8 / total / 1e6, 1)
    if host == RELLENO_HOST or (huella and huella in relleno):
        return 'n', mbps, first, huella if host == RELLENO_HOST else None, None
    if not buf:
        return 'x', 0, None, None, None
    cal = _calidad(bytes(buf))
    # margen: cuántos segundos de vídeo llegan por cada segundo de espera (por debajo de 1,5 va justo y se puede cortar)
    if cal and cal['dur']:
        cal['x'] = round(cal['dur'] / max(.05, total - (first or 0)), 1)
    justo = cal and cal.get('x') is not None and cal['x'] < 1.5
    return ('l' if justo or (first or 9) > 5 or mbps < 1 else 'o'), mbps, round(first or 0, 2), None, cal


def _ocupado_por_plex():
    if sintonizador()[0]:
        return True
    t = plex_token()   # una grabación a punto de empezar: no molestar
    if t:
        try:
            for sub in plex('/media/subscriptions?includeGrabs=1', t)['MediaContainer'].get('MediaSubscription', []):
                for op in sub.get('MediaGrabOperation', []):
                    me = ((op.get('Metadata') or {}).get('Media') or [{}])[0]
                    ini = me.get('beginsAt') or 0
                    if op.get('status') == 'inprogress' or 0 <= ini - time.time() < 300:
                        return True
        except Exception:
            pass
    return False


def comprueba_canales(args=None):
    if not _vig_lock.acquire(blocking=False):
        return canales()
    try:
        h = _hist()
        ahora = int(time.time())
        if _ocupado_por_plex():
            h['muestras'] += [[ahora, sid, 's', 0] for _, _, sid in _vigilados()]
            _guarda_hist(h)
            return {**canales(), 'texto': 'El sintonizador está en uso: no compruebo para no cortar nada', 'ok': False}
        urls = _urls()
        relleno = set(h.get('relleno', []))
        lista = _vigilados()
        for _, _, sid in lista:
            if sid not in urls:
                continue
            st, mbps, first, huella, cal = _sonda(urls[sid], relleno)
            if huella:
                relleno.add(huella)
            h['muestras'].append([int(time.time()), sid, st, mbps, first])
            if cal:
                h.setdefault('calidad', {})[sid] = {k: cal.get(k) for k in ('r', 'c', 'b', 'x')}
            time.sleep(1.5)
        h['relleno'] = sorted(relleno)[-10:]
        _guarda_hist(h)
        bien = sum(1 for m in h['muestras'] if m[0] >= ahora and m[2] == 'o')
        return {**canales(), 'texto': f'Canales comprobados: {bien} de {len(lista)} van bien', 'ok': True}
    finally:
        _vig_lock.release()


def canales(args=None):
    """resumen compacto de las últimas 24 h, en franjas de 15 min, para el gráfico del panel"""
    h = _hist()
    fin = int(time.time()) // PASO * PASO + PASO
    ini = fin - 96 * PASO
    filas = []
    num = {sid: (n, nombre) for n, (sid, nombre) in _xepg().items()}
    for g, v, sid in _vigilados():
        tira = ['.'] * 96
        ult = None
        resp = []
        for m in h['muestras']:
            t, s_, st, mbps = m[:4]
            if s_ != sid or t < ini:
                continue
            i = (t - ini) // PASO
            prio = 'xnlos.'   # si hay varias en una franja, gana la peor
            if 0 <= i < 96 and prio.index(st) < prio.index(tira[i]):
                tira[i] = st
            if not ult or t >= ult[0]:
                ult = (t, st, mbps)
            if len(m) > 4 and m[4] is not None and st in 'ol':
                resp.append(m[4])
        cal = h.get('calidad', {}).get(sid) or {}
        resp.sort()
        filas.append({'r': cal.get('r'), 'c': cal.get('c'), 'b': cal.get('b'), 'x': cal.get('x'),
                      'f': round(resp[len(resp) // 2], 1) if resp else None,'g': g, 'v': v, 's': ''.join(tira), 'u': ult[1] if ult else None, 'm': ult[2] if ult else None, 't': ult[0] if ult else None,
                      'ch': num.get(sid, (None,))[0], 'nom': num.get(sid, (None, None))[1]})
    return {'ini': ini, 'paso': PASO, 'filas': filas}


def vigia():
    """hilo: comprueba cada 15 min (alineado al reloj) y a las 4:00 recorta el historial"""
    time.sleep(20)
    podado = None
    while True:
        try:
            comprueba_canales()
        except Exception as e:
            log(f'vigía de canales: {e}')
        hoy = datetime.now()
        if hoy.hour == 4 and podado != hoy.date():
            try:
                _guarda_hist(_hist())
                podado = hoy.date()
                log('vigía de canales: historial recortado a 24 h')
            except Exception:
                pass
        time.sleep(PASO - time.time() % PASO + 5)


def discos():
    """discos externos montados (p. ej. el de 1 TB por USB-C)"""
    out = []
    raiz = os.stat('/').st_dev
    rt = os.statvfs('/'); raiz_total = rt.f_blocks * rt.f_frsize   # los volúmenes del propio disco (Recovery…) comparten tamaño
    try:
        nombres = sorted(os.listdir('/Volumes'))
    except OSError:
        return out
    for n in nombres:
        p = os.path.join('/Volumes', n)
        try:
            if not os.path.ismount(p) or os.stat(p).st_dev == raiz or n.startswith('.') or 'TimeMachine' in n:
                continue
            st = os.statvfs(p)
            if st.f_blocks * st.f_frsize == raiz_total or n in ('Recovery', 'Preboot', 'VM', 'Update'):
                continue
            if st.f_blocks * st.f_frsize < 8e9:   # imágenes de disco, pendrives de instalación…
                continue
            out.append({'n': n, 'libre': st.f_bavail * st.f_frsize, 'total': st.f_blocks * st.f_frsize})
        except OSError:
            continue
    return out

# ---------------- internet de casa ----------------
NET = os.path.join(HOME, 'DVR/casa/internet.json')
_net_lock = threading.Lock()


def _router():
    m = re.search(r'gateway: (\S+)', sh(['route', '-n', 'get', 'default']))
    return m.group(1) if m else '192.168.1.1'


def _ping(host, n=3):
    out = sh(['ping', '-c', str(n), '-i', '0.3', '-t', '4', host], timeout=8)
    m = re.search(r'(\d+) packets received', out)
    rtt = re.search(r'= [\d.]+/([\d.]+)/', out)
    return (int(m.group(1)) if m else 0), (float(rtt.group(1)) if rtt else None)


def _net():
    try:
        h = json.load(open(NET))
    except Exception:
        h = {}
    corte = time.time() - 86400
    h['m'] = [x for x in h.get('m', []) if x[0] >= corte]
    return h


def _guarda_net(h):
    tmp = NET + '.tmp'
    json.dump(h, open(tmp, 'w'), separators=(',', ':'))
    os.replace(tmp, NET)


def mide_internet():
    """cada minuto: o bien · l lento o pierde paquetes · x sin internet · r sin router (wifi)"""
    rec, ms = _ping('1.1.1.1')
    if rec == 0:
        rec, ms = _ping('8.8.8.8')
    if rec == 0:
        st = 'x' if _ping(_router(), 2)[0] else 'r'
    else:
        st = 'o' if rec == 3 and ms is not None and ms < 100 else 'l'
    with _net_lock:
        h = _net()
        h['m'].append([int(time.time()), st, round(ms) if ms else None])
        _guarda_net(h)
    return st, ms


def velocidad(args=None):
    """prueba de velocidad con la herramienta de Apple (gasta unos cientos de MB)"""
    if _ocupado_por_plex() and not (args or {}).get('forzar'):
        return {**internet(), 'texto': 'Ahora no: Plex está grabando o va a grabar', 'ok': False}
    try:
        r = json.loads(sh(['networkQuality', '-c'], timeout=90))
        v = [int(time.time()), round(r['dl_throughput'] / 1e6), round(r['ul_throughput'] / 1e6)]
    except Exception as e:
        return {**internet(), 'texto': f'No pude medir la velocidad ({str(e)[:60]})', 'ok': False}
    with _net_lock:
        h = _net(); h['v'] = v; _guarda_net(h)
    return {**internet(), 'texto': f'Velocidad: {v[1]} Mbit/s de bajada y {v[2]} de subida', 'ok': True}


def internet(args=None):
    h = _net()
    ini = int(time.time() // PASO * PASO - 95 * PASO)
    tira = ['.'] * 96
    for ts, st, _ in h['m']:
        i = int((ts - ini) // PASO)
        if 0 <= i < 96 and 'rxlo.'.index(st) < 'rxlo.'.index(tira[i]):
            tira[i] = st
    ok = [x[2] for x in h['m'] if x[2]]
    caidos = sum(1 for x in h['m'] if x[1] in 'xr')
    ult = h['m'][-1] if h['m'] else None
    return {'ini': ini, 'paso': PASO, 's': ''.join(tira), 'u': ult[1] if ult else None, 'ms': ult[2] if ult else None,
            'med': round(sum(ok) / len(ok)) if ok else None, 'caido': caidos, 'v': h.get('v')}


# ---------------- dispositivos de la red ----------------
RED = os.path.join(HOME, 'DVR/casa/red.json')
_red_lock = threading.Lock()


def _red():
    try:
        return json.load(open(RED))
    except Exception:
        return {}


def _guarda_red(r):
    tmp = RED + '.tmp'
    json.dump(r, open(tmp, 'w'), ensure_ascii=False, separators=(',', ':'))
    os.replace(tmp, RED)


ARP = os.path.join(HOME, 'DVR/casa/arp.txt')


def _wiz(bcast):
    w = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    w.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    w.settimeout(1.5)
    out = set()
    try:
        w.sendto(b'{"method":"getSystemConfig","params":{}}', (bcast, 38899))
        while True:
            _, a = w.recvfrom(2048)
            out.add(a[0])
    except OSError:
        pass
    finally:
        w.close()
    return out


def luces():
    """estado de las bombillas WiZ, preguntándoselo a ellas por la wifi; las que no contestan no tienen corriente.
    Las marcadas con «nl» en red.json no se enseñan"""
    r = _red()
    con = {m: {'ip': d.get('ip')} for m, d in r.items() if d.get('n') == 'Bombilla WiZ' and not d.get('nl')}
    ip = sh(['ipconfig', 'getifaddr', 'en0']).strip()
    if not ip:
        return None
    w = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    w.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    vivas = {}
    try:
        for _ in range(3):   # UDP: si se pierde un mensaje, se vuelve a preguntar
            for d in {ip.rsplit('.', 1)[0] + '.255', *(c['ip'] for c in con.values() if c['ip'])}:
                try:
                    w.sendto(b'{"method":"getPilot","params":{}}', (d, 38899))
                except OSError:
                    pass   # sin ruta: está apagada en el interruptor
            fin = time.time() + 0.8
            while time.time() < fin:
                w.settimeout(max(0.05, fin - time.time()))
                try:
                    p = json.loads(w.recvfrom(2048)[0]).get('result') or {}
                except (OSError, ValueError):
                    continue
                mac = str(p.get('mac', '')).lower()
                if re.fullmatch(r'[0-9a-f]{12}', mac) and 'state' in p:
                    vivas[':'.join(mac[i:i + 2] for i in range(0, 12, 2))] = p
            if con and all(m in vivas for m in con):
                break
    finally:
        w.close()
    out = []
    for m in sorted({*con, *vivas}):
        p, d = vivas.get(m), r.get(m, {})
        if d.get('nl'):
            continue
        out.append({'m': m, 'n': d.get('a') or '', 'o': bool(p['state']) if p else None, 'i': p.get('dimming') if p else None})
    return {'u': int(time.time()), 'l': out}


def luz(args):
    """enciende, apaga o cambia la intensidad (10–100 %) de una bombilla WiZ de la casa; el color no se toca"""
    mac = str(args.get('m', '')).lower()
    d = _red().get(mac) or {}
    if d.get('n') != 'Bombilla WiZ' or d.get('nl') or not d.get('ip'):
        return {'texto': 'No conozco esa luz', 'ok': False}
    n = d.get('a') or 'La luz'
    if args.get('i') is not None:
        par = {'state': True, 'dimming': max(10, min(100, int(args['i'])))}
    elif isinstance(args.get('o'), bool):
        par = {'state': args['o']}
    else:
        return {'texto': 'Orden de luz no válida', 'ok': False}
    ok = False
    w = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        for _ in range(3):   # UDP: si se pierde el mensaje, se repite (es la misma orden: no pasa nada)
            try:
                w.sendto(json.dumps({'method': 'setPilot', 'params': par}).encode(), (d['ip'], 38899))
                w.settimeout(1)
                ok = bool((json.loads(w.recvfrom(2048)[0]).get('result') or {}).get('success'))
            except (OSError, ValueError):
                continue
            if ok:
                break
    finally:
        w.close()
    if ok:
        time.sleep(0.3)
    txt = f"{n}: {par['dimming']} %" if 'dimming' in par else f"{n}: {'encendida' if par['state'] else 'apagada'}"
    return {'texto': txt if ok else f'{n} no responde: puede que esté cortada en el interruptor', 'ok': ok, 'luces': luces()}


def _arp():
    """tabla de dispositivos de la red. macOS se la da vacía a lo que arranca desde MiHOME.app (necesario para el disco
    externo), así que la escribe una tarea aparte, com.xurxo.arp, que solo hace «arp -an»"""
    t = time.time()
    sh(['launchctl', 'kickstart', f'gui/{os.getuid()}/com.xurxo.arp'])
    for _ in range(20):
        time.sleep(0.25)
        try:
            if os.path.getmtime(ARP) >= t - 0.01 and os.path.getsize(ARP):
                time.sleep(0.25)
                return open(ARP).read()
        except OSError:
            pass
    return ''


def barre_red(nombres=False):
    """toca cada dirección de la red para que aparezca en la tabla ARP y la lee; avisa de lo nuevo"""
    ip = sh(['ipconfig', 'getifaddr', 'en0']).strip()
    if not ip:
        return
    base = ip.rsplit('.', 1)[0]
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    for i in range(1, 255):
        try:
            s.sendto(b'', (f'{base}.{i}', 9))
        except OSError:
            pass
    s.close()
    time.sleep(3)
    wiz = _wiz(f'{base}.255')
    router = _router()
    yo = (re.search(r'ether (\S+)', sh(['ifconfig', 'en0'])) or [None, ''])[1]
    ahora = int(time.time())
    vistos = {}
    for d_ip, mac in re.findall(r'\((\d+\.\d+\.\d+\.\d+)\) at ([0-9a-f:]+) on en0', _arp()):
        if mac.startswith('ff:ff') or d_ip.endswith('.255') or mac.startswith('1:0:5e'):
            continue
        mac = ':'.join(x.zfill(2) for x in mac.split(':'))
        vistos[mac] = d_ip
    with _red_lock:
        r = _red()
        inicio = min((d.get('p', ahora) for d in r.values()), default=ahora)
        nuevos = [m for m in vistos if m not in r]
        for mac, d_ip in vistos.items():
            d = r.setdefault(mac, {'p': ahora})
            d['ip'], d['u'] = d_ip, ahora
            if mac == yo.lower() or d_ip == ip:
                d['n'] = 'Este Mac'
            elif d_ip == router:
                d['n'] = 'Router'
            elif d_ip in wiz:
                d['n'] = 'Bombilla WiZ'
            elif 'n' not in d and int(mac[1], 16) & 2:
                d['n'] = 'Móvil o tablet'   # dirección privada: lo hacen iPhone y Android
        if nuevos or nombres:
            _pon_nombres_bonjour(r)   # tele, Apple TV, altavoces, iPhone… dicen su nombre por Bonjour
            _pon_nombres_router(r, vistos, router)
        # olvidar lo que no se ve en 7 días (salvo lo renombrado u oculto)
        r = {k: v for k, v in r.items() if ahora - v.get('u', 0) < 7 * 86400 or v.get('a') or v.get('h')}
        _guarda_red(r)
    if nuevos and ahora - inicio > 3600:   # el primer barrido no cuenta: ahí todo es «nuevo»
        lin = [f"{r[m].get('n') or 'Sin nombre'} · {r[m].get('ip')}" for m in nuevos[:6] if m in r]
        avisa_movil('📶 Dispositivo nuevo en el wifi' if len(nuevos) == 1 else f'📶 {len(nuevos)} dispositivos nuevos en el wifi',
                    '\n'.join(lin) + '\nSi no lo reconoces, míralo en MiHOME, en «Wifi de casa».', 'signal_strength', 'default')


def red(args=None):
    ahora = time.time()
    out = []
    r = _red()
    inicio = min((d.get('p', ahora) for d in r.values()), default=ahora)   # el primer barrido: nada es «nuevo»
    for mac, d in r.items():
        out.append({'m': mac, 'ip': d.get('ip'), 'n': d.get('a') or d.get('n') or '', 'r': bool(d.get('a')), 'o': ahora - d.get('u', 0) < 900,
                    'h': bool(d.get('h')), 'new': ahora - d.get('p', ahora) < 86400 and d.get('p', ahora) - inicio > 3600, 'u': d.get('u')})
    out.sort(key=lambda x: (not x['o'], x['n'] == '', x['n'].lower(), [int(p) for p in (x['ip'] or '0.0.0.0').split('.')]))
    return {'d': out, 'ts': int(ahora)}


def red_ajusta(args):
    mac = str(args.get('m', '')).lower()
    if not re.fullmatch(r'([0-9a-f]{2}:){5}[0-9a-f]{2}', mac):
        return {'texto': 'Dispositivo no válido', 'ok': False}
    with _red_lock:
        r = _red()
        if mac not in r:
            return {'texto': 'No conozco ese dispositivo', 'ok': False}
        if 'nombre' in args:
            n = re.sub(r'\s+', ' ', str(args['nombre'])).strip()[:40]
            if n:
                r[mac]['a'] = n
            else:
                r[mac].pop('a', None)
        if 'oculto' in args:
            r[mac]['h'] = bool(args['oculto'])
        _guarda_red(r)
    return {**red(), 'ok': True}


# ---------------- copia de seguridad ----------------
AJUSTES = os.path.join(HOME, 'DVR/casa/ajustes.json')
GUARDA = 7


def _destino_copias():
    try:
        d = json.load(open(AJUSTES)).get('copias')
    except Exception:
        d = None
    return d or os.path.join(HOME, 'DVR/copias')


def copias_info():
    d = _destino_copias()
    try:
        fs = sorted(f for f in os.listdir(d) if f.startswith('copia-') and f.endswith('.tar.gz'))
    except OSError:
        fs = []
    if not fs:
        return {'n': 0, 'dir': d.replace(HOME, '~')}
    ult = os.path.join(d, fs[-1])
    return {'n': len(fs), 'dir': d.replace(HOME, '~'), 'ts': int(os.path.getmtime(ult)), 'b': os.path.getsize(ult)}


def copia(args=None):
    """configuración de Plex (base de datos incluida), Threadfin, scripts del DVR y servicios del Mac"""
    import shutil, tempfile
    d = _destino_copias()
    os.makedirs(d, mode=0o700, exist_ok=True)
    plex_dir = os.path.join(HOME, 'Library/Application Support/Plex Media Server')
    tmp = tempfile.mkdtemp(prefix='copia-', dir=d)
    try:
        px = os.path.join(tmp, 'Plex'); os.makedirs(px)
        for pref in (os.path.join(HOME, 'Library/Preferences/com.plexapp.plexmediaserver.plist'), os.path.join(plex_dir, 'Preferences.xml')):
            if os.path.exists(pref):
                shutil.copy2(pref, px)
        dbs = os.path.join(plex_dir, 'Plug-in Support/Databases')
        for f in os.listdir(dbs):
            if f.endswith('.db') and '-20' not in f and 'epg' not in f:
                sh(['sqlite3', os.path.join(dbs, f), f".backup '{os.path.join(px, f)}'"], timeout=120)
        tf = os.path.join(tmp, 'Threadfin'); os.makedirs(tf)
        for f in os.listdir(os.path.join(HOME, '.threadfin')):
            if f.endswith('.json'):
                shutil.copy2(os.path.join(HOME, '.threadfin', f), tf)
        la = os.path.join(tmp, 'LaunchAgents'); os.makedirs(la)
        for f in os.listdir(os.path.join(HOME, 'Library/LaunchAgents')):
            if f.startswith(('com.xurxo.', 'com.threadfin')):
                shutil.copy2(os.path.join(HOME, 'Library/LaunchAgents', f), la)
        nombre = os.path.join(d, datetime.now().strftime('copia-%Y%m%d-%H%M.tar.gz'))
        sh(['tar', '-czf', nombre, '--exclude', '*.log', '--exclude', 'epg.xml', '--exclude', '__pycache__', '--exclude', 'prueba_grabaciones',
            '--exclude', 'copias', '-C', tmp, 'Plex', 'Threadfin', 'LaunchAgents', '-C', HOME, 'DVR'], timeout=300)
        os.chmod(nombre, 0o600)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    fs = sorted(f for f in os.listdir(d) if f.startswith('copia-') and f.endswith('.tar.gz'))
    for f in fs[:-GUARDA]:
        os.remove(os.path.join(d, f))
    i = copias_info()
    if not os.path.exists(nombre) or os.path.getsize(nombre) < 1e5:
        return {'texto': 'La copia ha fallado', 'ok': False, 'copia': i}
    log(f'copia de seguridad: {os.path.basename(nombre)} ({os.path.getsize(nombre) // 1_000_000} MB)')
    return {'texto': f'Copia hecha: {os.path.getsize(nombre) / 1e6:.0f} MB en {i["dir"]}', 'ok': True, 'copia': i}


# ---------------- reinicios ----------------
def reinicia_agente(args=None):
    threading.Timer(1.5, lambda: os._exit(0)).start()   # launchd lo vuelve a arrancar (KeepAlive)
    return {'texto': 'El agente del Mac se reinicia; vuelve en unos 15 s', 'ok': True}


def actualiza_guia(args=None):
    sh(['launchctl', 'kickstart', f'gui/{UID}/com.xurxo.iptvm3u'])
    return {'texto': 'Actualizando la guía y la lista de canales; tarda unos minutos', 'ok': True}


CORTES = os.path.join(HOME, 'DVR/cortes_iptv.log')   # lo escribe ~/DVR/ffmpeg_reintenta.sh
_vg = {'rescate': 0, 'aviso': 0, 'cortes': None}


def avisa_movil(titulo, texto, tags='warning', prioridad='high'):
    """aviso al móvil por el mismo tema de ntfy que usa vigilancia.sh (sale también en «Avisos» de MiHOME)"""
    try:
        m = re.search(r'^TOPIC=["\']?([^"\'\s]+)', open(os.path.join(HOME, 'DVR/vigilancia.conf')).read(), re.M)
        if m:
            q = urllib.parse.urlencode({'title': titulo, 'tags': tags, 'priority': prioridad})
            urllib.request.urlopen(urllib.request.Request(f'{NTFY}/{m.group(1)}?{q}', data=texto.encode()), timeout=10).read()
    except Exception as e:
        log(f'aviso al móvil: {e}')


def vigila_grabacion():
    """Durante una grabación: avisa de los cortes del IPTV y, si Plex se queda reconectando a
    Threadfin una y otra vez (grabando el mismo trozo en bucle), reinicia Threadfin."""
    ahora = time.time()
    n = os.path.getsize(CORTES) if os.path.exists(CORTES) else 0
    nuevos, _vg['cortes'] = (n - _vg['cortes'] if _vg['cortes'] is not None else 0), n
    if not sintonizador()[0]:
        return
    if nuevos > 0 and ahora - _vg['aviso'] > 900:
        _vg['aviso'] = ahora
        avisa_movil('Corte del IPTV', 'El IPTV se ha cortado durante la grabacion y ya se ha vuelto a conectar. '
                    'Se pierden unos segundos.')
    lim = datetime.fromtimestamp(ahora - 180).strftime('%Y/%m/%d %H:%M:%S')
    rec = [l for l in (re.sub(r'\x1b\[[0-9;]*m', '', l) for l in tail(os.path.join(HOME, 'DVR/threadfin.log'), 300))
           if '(Clients: 2)' in l and l[:19] >= lim]
    if len(rec) >= 3 and ahora - _vg['rescate'] > 600:
        _vg['rescate'] = ahora
        log('grabación atascada (Plex reconecta una y otra vez): reinicio Threadfin')
        r = reinicia_threadfin({})
        with open(CORTES, 'a') as f:
            f.write(f"{datetime.now():%Y-%m-%d %H:%M:%S} grabación atascada: Threadfin reiniciado ({'ok' if r['ok'] else 'no responde'})\n")
        avisa_movil('Grabacion atascada', 'Plex se habia quedado grabando el mismo trozo en bucle. '
                    + ('He reiniciado Threadfin y la grabacion sigue.' if r['ok'] else 'He intentado reiniciar Threadfin pero no responde.'))


def casa_vigia():
    """hilo: internet, grabaciones y canal de reserva cada minuto; red cada 5 min; temperatura cada 15; sensores cada 30;
    copia a las 4:30, velocidad a las 5:30 y actualizaciones de macOS a las 6:10"""
    time.sleep(10)
    hecho = {}
    n = 0
    while True:
        try:
            mide_internet()
        except Exception as e:
            log(f'internet: {e}')
        try:
            vigila_grabacion()
        except Exception as e:
            log(f'vigila grabación: {e}')
        for nombre, f in (('parar al final', para_al_final), ('avisos de grabaciones', avisa_grabaciones), ('destino', ajusta_destino), ('canal de reserva', revisa_reserva)):
            try:
                f()
            except Exception as e:
                log(f'{nombre}: {e}')
        if n % 5 == 0:
            try:
                barre_red(nombres=n % 15 == 0)
            except Exception as e:
                log(f'red: {e}')
            threading.Thread(target=_al_externo, daemon=True).start()   # una copia de 5 GB tarda: aparte
        # los sensores de temperatura y humedad ya no se leen solos: solo cuando se pide desde el panel (Actualizar)
        if n % 15 == 0:
            try:
                apunta_temperatura()
            except Exception as e:
                log(f'temperatura: {e}')
        h = datetime.now()
        for hora, minuto, clave, f in ((4, 30, 'copia', copia), (5, 30, 'vel', velocidad), (6, 10, 'upd', lambda a: busca_actualizaciones())):
            if (h.hour, h.minute // 10 * 10) == (hora, minuto) and hecho.get(clave) != h.date():
                hecho[clave] = h.date()
                try:
                    f({})
                except Exception as e:
                    log(f'{clave}: {e}')
        n += 1
        time.sleep(60 - time.time() % 60)


# ---------------- utilidades de archivos ----------------
def _lee_json(p, d):
    try:
        return json.load(open(p))
    except Exception:
        return d


def _guarda_json(p, o):
    tmp = p + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(o, f, ensure_ascii=False, separators=(',', ':'))
    os.replace(tmp, p)


def _hora(ts):
    return datetime.fromtimestamp(ts).strftime('%H:%M')


def _nombre_prog(t):
    """«DIRECTO Jornada 16: Malaga CF - FC Barcelona T26/27 - LALIGA…» → «Malaga CF - FC Barcelona»"""
    n = t.split(':', 1)[1] if ':' in t else t
    return re.sub(r'\s*T\d\d/\d\d.*$', '', n).strip(' -') or t


def _operaciones(t):
    """todas las grabaciones de Plex (programadas, en curso o con choque) con su canal"""
    xe = _xepg()
    out = []
    for sub in plex('/media/subscriptions?includeGrabs=1', t)['MediaContainer'].get('MediaSubscription', []):
        for op in sub.get('MediaGrabOperation', []):
            md = op.get('Metadata', {}); me = (md.get('Media') or [{}])[0]
            ch = str(me.get('channelVcn') or me.get('channelIdentifier') or '')
            out.append({'sub': sub.get('key'), 'st': op.get('status'), 'ini': me.get('beginsAt') or 0, 'fin': me.get('endsAt') or 0,
                        't': md.get('grandparentTitle') or md.get('title') or '', 'ch': ch, 'sid': xe.get(ch, (None, None))[0],
                        'op': str(op.get('id') or op.get('key') or '').rsplit('/', 1)[-1],
                        'chn': xe.get(ch, (None, None))[1] or f'canal {ch}'})
    return out


# ---------------- grabaciones al disco externo ----------------
# Por defecto Plex graba directo en el disco externo; si no está conectado o no le cabe, en el del Mac.
# ajusta_destino() lo decide cada minuto para las grabaciones que aún no han empezado.
# Lo que se haya quedado en el Mac pasa después al externo: cuando la grabación ha terminado y el revisor la ha
# mirado, se copia, se comprueba byte a byte, se espera a que Plex la vea allí (misma ficha) y solo entonces se borra la del Mac.
# El acceso al disco lo tiene MiHOME.app (mac/lanzador.c), que es quien arranca este agente.
EXT_VOL = '/Volumes/EXTERNO'
EXT_DIR = os.path.join(EXT_VOL, 'Grabaciones')
INT_DIR = os.path.join(HOME, 'Grabaciones')
EXT_ST = os.path.join(HOME, 'DVR/casa/externo.json')
_ext_lock = threading.Lock()


def ext_montado():
    return os.path.ismount(EXT_VOL)


def ajusta_destino():
    """cada minuto: las grabaciones por empezar van al disco externo, o al del Mac si no está o no tiene sitio"""
    t = plex_token()
    if not t:
        return
    ok = ext_montado() and os.path.isdir(EXT_DIR)
    if ok:
        v = os.statvfs(EXT_VOL)
        ok = v.f_bavail * v.f_frsize > 12e9
    quiero = EXT_DIR if ok else INT_DIR
    ids = {}
    for d in plex('/library/sections', t)['MediaContainer'].get('Directory', []):
        loc = {l.get('path'): l.get('id') for l in d.get('Location') or []}
        if INT_DIR in loc and EXT_DIR in loc:
            ids[str(d['key'])] = loc[quiero]
    if not ids:
        return
    ver = lambda: plex('/media/subscriptions?includeGrabs=1', t)['MediaContainer'].get('MediaSubscription', [])
    cambiar = [b['key'] for b in ver() if str(b.get('targetLibrarySectionID')) in ids and b.get('locationPath') != quiero
               and b.get('MediaGrabOperation') and not any(o.get('status') == 'inprogress' for o in b['MediaGrabOperation'])]
    if not cambiar:
        _dest_mal.clear()
        return
    for k in cambiar:
        sec = next(str(b['targetLibrarySectionID']) for b in ver() if b['key'] == k)
        plex(f'/media/subscriptions/{k}?targetSectionLocationID={ids[sec]}', t, 'PUT')
    quedan = {b['key'] for b in ver() if b['key'] in cambiar and b.get('locationPath') != quiero}
    for k in cambiar:
        if k not in quedan:
            log(f'destino: la grabación {k} irá a {quiero}')
        elif k not in _dest_mal:
            _dest_mal.add(k)
            log(f'destino: Plex no deja cambiar la grabación {k} a {quiero}')


_dest_mal = set()


def _huella(path):
    """sha256 leyendo del disco de verdad (sin la caché del sistema)"""
    h = hashlib.sha256()
    fd = os.open(path, os.O_RDONLY)
    try:
        fcntl.fcntl(fd, 48, 1)   # F_NOCACHE
        while True:
            b = os.read(fd, 4 << 20)
            if not b:
                return h.hexdigest()
            h.update(b)
    finally:
        os.close(fd)


def _copia_segura(src, dst):
    """copia con nombre provisional, comprueba la huella y le pone el nombre bueno"""
    tam = os.path.getsize(src)
    if os.path.exists(dst):
        if os.path.getsize(dst) == tam and _huella(dst) == _huella(src):
            return
        raise RuntimeError('ya hay otro archivo con ese nombre en el disco externo')
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + '.parcial'
    h = hashlib.sha256()
    with open(src, 'rb') as a, open(tmp, 'wb') as b:
        while True:
            t = a.read(4 << 20)
            if not t:
                break
            h.update(t)
            b.write(t)
        b.flush()
        os.fsync(b.fileno())
    if os.path.getsize(src) != tam or os.path.getsize(tmp) != tam or _huella(tmp) != h.hexdigest():
        raise RuntimeError('la copia no coincide con el original')
    shutil.copystat(src, tmp)
    os.rename(tmp, dst)


def _partes(t, rk):
    """archivos de una grabación según Plex (None si la ficha ya no existe)"""
    try:
        it = plex(f'/library/metadata/{rk}', t)['MediaContainer']['Metadata'][0]
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise
    return [p.get('file') for m in it.get('Media') or [] for p in m.get('Part') or []]


def _escanea(t, sec, carpeta):
    plex(f'/library/sections/{sec}/refresh?path=' + urllib.parse.quote(carpeta), t)


def _en_uso(t, rk):
    return any(str(v.get('ratingKey')) == str(rk) for v in plex('/status/sessions', t)['MediaContainer'].get('Metadata', []))


def _pendientes_mac(t):
    """grabaciones terminadas que siguen en el disco del Mac: [(sec, rk, título, archivo, revisada)]"""
    out = []
    for d in plex('/library/sections', t)['MediaContainer'].get('Directory', []):
        dirs = [l.get('path') for l in d.get('Location') or []]
        if d.get('type') != 'show' or INT_DIR not in dirs or EXT_DIR not in dirs:
            continue
        for it in plex(f"/library/sections/{d['key']}/all?type=4", t)['MediaContainer'].get('Metadata', []):
            for me in it.get('Media') or []:
                if me.get('mediaGrabStatus', 'complete') != 'complete':
                    continue
                for p in me.get('Part') or []:
                    f = p.get('file') or ''
                    if f.startswith(INT_DIR + '/') and '/.grab/' not in f and os.path.exists(f) and time.time() - os.path.getmtime(f) > 180:
                        out.append((d['key'], it['ratingKey'], it.get('grandparentTitle') or it.get('title') or '', f,
                                    bool(re.search(r'^(✅|⚠️) Grabación (revisada|con fallos):', it.get('summary') or '', re.M))))
    return out


def pasa_al_externo():
    """cada 5 min: lleva al disco externo lo que ya está terminado y revisado"""
    if not _ext_lock.acquire(blocking=False):
        return
    try:
        st = _lee_json(EXT_ST, {})
        t = plex_token()
        if not t:
            return
        if any(o['st'] == 'inprogress' for o in _operaciones(t)):
            return   # mientras graba, ni copiar ni escanear
        pend = _pendientes_mac(t)
        st['pend'] = len(pend)
        if not ext_montado():
            if pend and not st.get('av_falta'):
                st['av_falta'] = int(time.time())
                avisa_movil('💾 El disco externo no está conectado', f'{len(pend)} grabación(es) esperan en el Mac. Se pasarán solas al conectarlo.', 'floppy_disk', 'default')
            _guarda_json(EXT_ST, st)
            return
        st.pop('av_falta', None)
        _guarda_json(EXT_ST, st)
        for sec, rk, titulo, f, revisada in pend:
            if not revisada and time.time() - os.path.getmtime(f) < 3 * 3600:
                continue   # que la mire antes el revisor
            if _en_uso(t, rk):
                continue
            tam = os.path.getsize(f)
            v = os.statvfs(EXT_VOL)
            if v.f_bavail * v.f_frsize < tam + 5e9:
                if time.time() - st.get('av_lleno', 0) > 86400:
                    st['av_lleno'] = int(time.time())
                    avisa_movil('💾 Disco externo lleno', 'Las grabaciones nuevas se quedan en el Mac. Borra alguna desde MiHOME.', 'floppy_disk', 'high')
                break
            dst = os.path.join(EXT_DIR, os.path.relpath(f, INT_DIR))
            t0 = time.time()
            _copia_segura(f, dst)
            _escanea(t, sec, os.path.dirname(dst))
            visto, fin = False, time.time() + 180
            while time.time() < fin:
                ps = _partes(t, rk)
                if ps is None:
                    break
                if dst in ps:
                    visto = True
                    break
                time.sleep(4)
            if not visto:
                if ps is None and not os.path.exists(f):   # la han borrado mientras se copiaba: fuera también nuestra copia
                    os.remove(dst)
                    log(f'externo: {titulo}: borrada durante la copia')
                    continue
                log(f'externo: Plex no ve aún la copia de {titulo}; se queda también en el Mac')
                continue
            if _en_uso(t, rk):
                continue   # alguien ha empezado a verla: el original se quita en la próxima vuelta
            os.remove(f)
            for c in (os.path.dirname(f), os.path.dirname(os.path.dirname(f))):
                if c.startswith(INT_DIR + '/') and all(n == '.DS_Store' for n in os.listdir(c)):
                    shutil.rmtree(c)
            # repaso de la biblioteca entera: si solo se mira la carpeta del Mac, Plex da por perdida la del mismo nombre en
            # el externo y borra la ficha
            plex(f'/library/sections/{sec}/refresh', t)
            time.sleep(15)
            if not _partes(t, rk):
                log(f'externo: Plex ha perdido la ficha de {titulo}; repaso otra vez')
                plex(f'/library/sections/{sec}/refresh', t)
            st['pend'] = max(0, st.get('pend', 1) - 1)
            st['ult'] = {'t': titulo, 'ts': int(time.time()), 'b': tam}
            log(f'externo: {titulo} · {tam / 1e9:.1f} GB pasados en {time.time() - t0:.0f} s')
        _guarda_json(EXT_ST, st)
    finally:
        _ext_lock.release()


def _al_externo():
    try:
        pasa_al_externo()
    except Exception as e:
        log(f'externo: {e}')


def externo_info():
    st = _lee_json(EXT_ST, {})
    e = {'ok': ext_montado(), 'n': os.path.basename(EXT_VOL), 'pend': st.get('pend', 0), 'ult': st.get('ult')}
    if e['ok']:
        du = sh(['du', '-sk', EXT_DIR], timeout=20).split()
        e['gr'] = int(du[0]) * 1024 if du else 0
    return e


# ---------------- canal de reserva ----------------
# Entre 35 y 6 min antes de cada grabación el Mac mira su canal cada ~10 min. Si da el vídeo negro de relleno
# o no responde dos veces seguidas, prueba los otros canales que según la guía emiten ese mismo partido
# (los que Plex ofrece en «Limitar a canal») y pasa la grabación al primero que funcione.
RESERVA = os.path.join(HOME, 'DVR/casa/reserva.json')
RESERVA_DESDE, RESERVA_HASTA = 35 * 60, 6 * 60


def _alternativas(t, sub):
    """canal fijado ahora y canales en los que la guía pone este mismo programa"""
    s = plex(f'/media/subscriptions/{sub}?includeSettings=1', t)['MediaContainer']['MediaSubscription'][0]
    st = next((x for x in s.get('Setting', []) if x.get('id') == 'lineupChannel'), None)
    if not st:
        return '', []
    return st.get('value') or '', [e.split(':', 1)[0] for e in (st.get('enumValues') or '').split('|') if e.split(':', 1)[0]]


def _ultima_muestra(h, sid, edad):
    m = [x for x in h.get('muestras', []) if x[1] == sid and time.time() - x[0] < edad and x[2] != 's']
    return max(m)[2] if m else None


def _prueba(sid, urls, h):
    """una sonda a un canal, apuntada también en el historial del gráfico"""
    if sid not in urls:
        return 'x'
    relleno = set(h.get('relleno', []))
    st, mbps, first, huella, cal = _sonda(urls[sid], relleno)
    if huella:
        h['relleno'] = sorted(relleno | {huella})[-10:]
    h['muestras'].append([int(time.time()), sid, st, mbps, first])
    if cal:
        h.setdefault('calidad', {})[sid] = {k: cal.get(k) for k in ('r', 'c', 'b', 'x')}
    return st


def revisa_reserva():
    t = plex_token()
    if not t:
        return
    ahora = time.time()
    R = {k: v for k, v in _lee_json(RESERVA, {}).items() if ahora - v.get('ini', 0) < 2 * 86400}
    ops = [o for o in _operaciones(t) if o['st'] == 'scheduled' and RESERVA_HASTA < o['ini'] - ahora <= RESERVA_DESDE and o['sid']]
    for o in ops:
        r = R.setdefault(f"{o['sub']}-{o['ini']}", {'ini': o['ini'], 't': o['t'], 'malas': 0})
        if r.get('cambio') or ahora - r.get('mirado', 0) < 540:
            continue
        if _ocupado_por_plex() or not _vig_lock.acquire(timeout=90):
            continue   # con el sintonizador en uso no se abre otra conexión: se mira en la siguiente vuelta
        try:
            h = _hist()
            antes = _ultima_muestra(h, o['sid'], 1200)
            urls = _urls()
            st = _prueba(o['sid'], urls, h)
            r['mirado'], r['st'] = int(time.time()), st
            if st not in 'nx':
                r['malas'] = 0
                _guarda_hist(h)
                continue
            r['malas'] += 1
            if r['malas'] < 2 and antes not in ('n', 'x'):
                _guarda_hist(h)
                continue   # un solo fallo puede ser un tropiezo: se confirma en la siguiente vuelta
            xe = _xepg()
            _, opciones = _alternativas(t, o['sub'])
            mejor = None
            for c in (c for c in opciones if c != o['ch'] and c in xe):
                time.sleep(1.5)
                sc = _prueba(xe[c][0], urls, h)
                if sc == 'o':
                    mejor = c
                    break
                if sc == 'l' and not mejor:
                    mejor = c
            _guarda_hist(h)
        finally:
            _vig_lock.release()
        nombre, por = _nombre_prog(o['t']), ('da vídeo negro' if st == 'n' else 'no responde')
        if mejor:
            plex(f"/media/subscriptions/{o['sub']}?" + urllib.parse.urlencode({'prefs[lineupChannel]': mejor}), t, 'PUT')
            time.sleep(5)
            ok = any(x['sub'] == o['sub'] and x['ch'] == mejor for x in _operaciones(t))
            r.update({'cambio': int(time.time()), 'de': o['ch'], 'den': o['chn'], 'a': mejor, 'an': xe[mejor][1] or f'canal {mejor}', 'motivo': st, 'ok': ok})
            log(f"reserva: {nombre} pasa del canal {o['ch']} al {mejor} ({por})")
            avisa_movil(f'🔁 Canal cambiado: {nombre}', f"{o['chn']} {por}. Se grabará en {r['an']}, que sí emite."
                        + ('' if ok else ' Plex todavía no lo refleja: revísalo en MiHOME.'), 'repeat,tv', 'high')
        elif not r.get('avisado'):
            r['avisado'] = 1
            log(f"reserva: {nombre}: el canal {o['ch']} {por} y no hay otro que funcione")
            avisa_movil(f'⚠️ El canal no emite: {nombre}', f"{o['chn']} {por} y ningún otro canal con este partido funciona ahora. "
                        'Lo vuelvo a mirar en 10 minutos.', 'warning,tv', 'high')
    _guarda_json(RESERVA, R)


# ---------------- parar la grabación al acabar el partido ----------------
# Cuando MiFUT da el partido por terminado (FINAL), se graban 5 minutos más y se para. El estado sale del mismo sitio
# que el de la app (ESPN). Si no se encuentra el partido o no se puede consultar, la grabación sigue hasta su hora.
FINAL = os.path.join(HOME, 'DVR/casa/finales.json')
FINAL_EXTRA = 5 * 60
MIFUT = 'https://xurxomb.github.io/mifut/data/matches.json'
_mf = {'ts': 0, 'd': None}


def _mifut():
    if not _mf['d'] or time.time() - _mf['ts'] > 3600:
        try:
            with urllib.request.urlopen(MIFUT, timeout=15) as r:
                _mf.update(d=json.load(r), ts=time.time())
        except Exception:
            if not _mf['d']:
                raise
    return _mf['d']


def _palabras(t):
    t = unicodedata.normalize('NFD', t or '').encode('ascii', 'ignore').decode().lower()
    return set(re.findall(r'[a-z0-9]+', t))


def _partido(o, d):
    """el partido de MiFUT que se está grabando: tienen que salir los dos equipos en el título y cuadrar la hora"""
    if re.search(r'resumen|prensa|previa|diferido|repetici', o['t'], re.I):
        return None
    pal = _palabras(o['t'])
    comunes = {'club', 'real', 'city', 'united', 'deportivo', 'racing', 'sporting', 'atletico', 'athletic'}

    def sale(eq):
        ps = {w for n in (eq.get('n'), eq.get('s')) for w in _palabras(n) if len(w) > 3}
        return 2 * bool((ps - comunes) & pal) or bool(ps & pal)
    c = []
    for m in d.get('matches', []):
        k = datetime.strptime(m['d'], '%Y-%m-%dT%H:%MZ').replace(tzinfo=timezone.utc).timestamp()
        if o['ini'] - 2700 <= k <= o['fin']:
            h, a = sale(d['teams'].get(m['h'], {})), sale(d['teams'].get(m['a'], {}))
            if h and a:
                c.append((h + a, k, m))
    c.sort(key=lambda x: -x[0])
    if not c or (len(c) > 1 and c[0][0] == c[1][0]):
        return None   # ninguno, o dudoso: mejor no parar nada
    return c[0][1], c[0][2]


def _acabado(m, d):
    """¿MiFUT lo marca como FINAL? (misma consulta y misma regla que la app); None si no se sabe"""
    lg = next((x['espn'] for x in d['comps'] if x['id'] == m['c']), None)
    dia = datetime.strptime(m['d'], '%Y-%m-%dT%H:%MZ').replace(tzinfo=timezone.utc).astimezone(ZoneInfo('America/New_York'))
    with urllib.request.urlopen(f'https://site.api.espn.com/apis/site/v2/sports/soccer/{lg}/scoreboard?dates={dia:%Y%m%d}', timeout=15) as r:
        ev = next((e for e in json.load(r).get('events', []) if str(e['id']) == str(m['id'])), None)
    if not ev:
        return None
    ty = (ev['competitions'][0].get('status') or ev['status']).get('type', {})
    return ty.get('state') == 'post' and not re.search(r'POSTPONED|CANCEL|ABANDON|SUSPEND', ty.get('name', ''))


def _ajustes_sub(t, sub):
    s = plex(f'/media/subscriptions/{sub}?includeSettings=1', t)['MediaContainer']['MediaSubscription'][0]
    return {x['id']: str(x.get('value', '')) for x in s.get('Setting', [])}


def _pon_margen_final(t, sub, minutos):
    """cambia los minutos extra del final, también con la grabación en marcha; reenvía los demás ajustes tal como están"""
    aj = dict(_ajustes_sub(t, sub), endOffsetMinutes=str(minutos))
    plex(f'/media/subscriptions/{sub}?' + urllib.parse.urlencode({f'prefs[{k}]': v for k, v in aj.items()}), t, 'PUT')
    return espera(lambda: _ajustes_sub(t, sub) == aj, 10)


def _marca_final(o, si):
    av = _lee_json(GRAB_AV, {})
    a = av.get(f"{o['sub']}-{o['ini']}")
    if a:
        a.pop('final', None)
        if si:
            a['final'] = 1
        _guarda_json(GRAB_AV, av)


def para_al_final():
    """cada minuto, con el partido que se graba:
    · cuando acaba, adelanta la hora de fin de la grabación a 5 min después. La cierra el propio Plex, como cualquier
      otra: así la da por completa y la pasa a la biblioteca. Cancelarla (DELETE /media/grabbers/operations) no sirve:
      la marca como errónea y sigue grabando hasta su hora. El final tiene que verse dos minutos seguidos: al acabar
      los 90 de una eliminatoria, ESPN lo dio por acabado un minuto antes de la prórroga (15/12/2026).
    · si llega la hora de fin y el partido sigue (prórroga, penaltis, retraso), la alarga 15 min cada vez: el
      Cartagena-Sevilla del 15/12/2026 se quedó sin los penaltis con 45 min de margen."""
    t = plex_token()
    if not t:
        return
    todas = _operaciones(t)
    ops = [o for o in todas if o['st'] == 'inprogress']
    fin = {k: v for k, v in _lee_json(FINAL, {}).items() if isinstance(v, dict)}
    antes = json.dumps(fin)
    for k in [k for k in fin if k not in {o['op'] for o in ops}]:
        f = fin.pop(k)
        if f.get('hasta'):
            log(f"final: grabación terminada · {f['n']}")
    for o in ops:
        ahora, nombre = time.time(), _nombre_prog(o['t'])
        f = fin.setdefault(o['op'], {'n': nombre})
        d = _mifut()
        p = _partido(o, d)
        if not p or ahora < p[0] + 95 * 60:
            continue
        ac = _acabado(p[1], d)
        if ac is None:
            continue
        aj = _ajustes_sub(t, o['sub'])
        margen = int(aj.get('endOffsetMinutes') or 0)
        if not ac:
            f.pop('visto', None)
            if f.get('hasta'):   # se dio por acabado y sigue: vuelve a su margen de siempre
                if _pon_margen_final(t, o['sub'], f['orig']):
                    f.pop('hasta')
                    margen = f['orig']
                    _marca_final(o, False)
                    log(f"final: {nombre} sigue; la grabación vuelve a su hora de fin")
                else:
                    log(f"final: {nombre} sigue, pero Plex no ha aceptado volver a su hora; lo reintento")
                    continue
            acaba = o['fin'] + margen * 60
            if acaba - ahora < 4 * 60 and acaba < p[0] + 4 * 3600:
                nuevo = margen + 15
                otra = next((x for x in todas if x['st'] == 'scheduled' and x['op'] != o['op'] and x['ini'] - 5 * 60 < o['fin'] + nuevo * 60), None)
                if otra and not f.get('choca'):
                    f['choca'] = 1
                    log(f"final: {nombre} sigue, pero no alargo: a las {_hora(otra['ini'])} empieza {_nombre_prog(otra['t'])}")
                    avisa_movil(f'⚠️ El partido sigue: {nombre}', f"La grabación acaba a las {_hora(acaba)} y no se puede alargar porque luego se graba "
                                f"{_nombre_prog(otra['t'])}.", 'warning,tv', 'high')
                elif not otra and _pon_margen_final(t, o['sub'], nuevo):
                    f.setdefault('orig_alarga', margen)
                    log(f"final: {nombre} sigue; alargo la grabación hasta las {_hora(o['fin'] + nuevo * 60)}")
            continue
        if f.get('hasta'):
            if ahora > f['hasta'] + 180 and not f.get('tarde'):
                f['tarde'] = 1
                log(f'final: Plex no ha parado a tiempo · {nombre}')
            continue
        if not f.get('visto'):
            f['visto'] = ahora   # se confirma en la siguiente vuelta
            continue
        if ahora - f['visto'] < 90:
            continue
        # 5 min desde que se vio el final; Plex cierra casi medio minuto antes de la hora: se redondea hacia arriba
        m = math.ceil((f['visto'] + FINAL_EXTRA + 30 - o['fin']) / 60)
        if m >= margen:
            continue   # ya iba a acabar antes
        if _pon_margen_final(t, o['sub'], m):
            f.update(orig=margen, hasta=o['fin'] + m * 60)
            _marca_final(o, True)
            log(f"final: {nombre} ha acabado; la grabación termina a las {_hora(o['fin'] + m * 60)}")
        else:
            log(f'final: Plex no ha aceptado la nueva hora de fin · {nombre}; lo reintento')
    if json.dumps(fin) != antes:
        _guarda_json(FINAL, fin)


# ---------------- avisos de grabaciones al móvil ----------------
GRAB_AV = os.path.join(HOME, 'DVR/casa/grabaciones_avisos.json')


def _cortes_entre(a, b):
    n = 0
    for l in tail(CORTES, 3000):
        m = re.match(r'(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) .*\(intento 1\)', l)
        if m and a <= datetime.strptime(m.group(1), '%Y-%m-%d %H:%M:%S').timestamp() <= b:
            n += 1
    return n


def _duracion(seg):
    m = max(1, round(seg / 60))
    return f'{m // 60} h {m % 60:02d} min' if m >= 60 else f'{m} min'


def avisa_grabaciones():
    """cada minuto: avisa cuando empieza, termina, no arranca o choca una grabación"""
    t = plex_token()
    if not t:
        return
    ahora = time.time()
    ops = _operaciones(t)
    av = _lee_json(GRAB_AV, {})
    vivas = set()
    for o in ops:
        gid = f"{o['sub']}-{o['ini']}"
        vivas.add(gid)
        a = av.setdefault(gid, {'st': None})
        a.update({'t': o['t'], 'ini': o['ini'], 'fin': o['fin'], 'ch': o['ch'], 'chn': o['chn']})
        nombre = _nombre_prog(o['t'])
        if o['st'] == 'inprogress' and a['st'] != 'inprogress':
            a['empezo'] = int(ahora)
            cal = (_hist().get('calidad') or {}).get(o['sid']) or {}
            avisa_movil(f'🔴 Grabando: {nombre}', f"{o['chn']}{' · ' + cal['r'] if cal.get('r') else ''} · hasta las {_hora(o['fin'])} (más el margen).",
                        'red_circle,tv', 'default')
        elif o['st'] == 'scheduled' and ahora > o['ini'] + 120 and not a.get('no_empezo'):
            a['no_empezo'] = 1
            avisa_movil(f'⚠️ No ha empezado: {nombre}', f"Tenía que grabarse en {o['chn']} desde las {_hora(o['ini'])} y Plex no ha empezado. "
                        'Mira el sintonizador en MiHOME.', 'warning,tv', 'high')
        elif o['st'] == 'error' and 0 < o['ini'] - ahora < 3600 and not a.get('choca'):
            a['choca'] = 1
            avisa_movil(f'⚠️ Choca con otra grabación: {nombre}', f"A las {_hora(o['ini'])} hay otra grabación a la vez y solo se puede grabar una. "
                        'Arréglalo desde MiFU o Plex.', 'warning,tv', 'high')
        a['st'] = o['st']
    for gid in [g for g in av if g not in vivas]:
        a = av.pop(gid)
        if a.get('st') == 'inprogress':   # estaba grabando y ya no está en la lista: ha terminado
            ini = a.get('empezo') or a.get('ini') or ahora
            n = _cortes_entre(ini, ahora)
            avisa_movil(f"🎬 Grabación terminada: {_nombre_prog(a.get('t', ''))}",
                        # parada al final: sin decir la duración, que delataría una prórroga
                        (f"Parada sola tras el final, en {a.get('chn')} · " if a.get('final') else f"{_duracion(ahora - ini)} en {a.get('chn')} · ")
                        + (f"{n} corte{'s' if n > 1 else ''} del IPTV, ya reconectado{'s' if n > 1 else ''}" if n else 'sin cortes del IPTV')
                        + '. El revisor la comprobará en unos minutos.', 'clapper,tv', 'default')
    _guarda_json(GRAB_AV, av)


# ---------------- sensores Qingping (HomeKit) ----------------
# Los CGG3T son la versión HomeKit por Bluetooth: hablan solo con el Apple TV (central de Casa) y van cifrados.
# Se leen con atajos de Atajos, uno por lectura (los nombres son los que les puso Atajos al crearlos). Van por separado
# porque, si un sensor no responde, Atajos corta el atajo entero: así solo falla esa lectura. Para añadir un sensor basta
# un atajo «MiHOME <nombre>» que devuelva los dos números seguidos (temperatura y humedad).
ATAJO_PRE = 'MiHOME '
LECTURAS = {   # sensor: (atajos de temperatura, atajos de humedad); vale el primero que exista
    'Principal': (('MiHOME sensores',), ('Get state',)),
    'Salón': (('Get state 2',), ('Get state 3',)),
    'Teo': (('Get state 4',), ('Get state 5', 'New Shortcut 2')),
}
SENS = os.path.join(HOME, 'DVR/casa/sensores.json')


def _corre_atajo(nombre, vale):
    """ejecuta el atajo hasta dos veces (el Bluetooth de estos sensores falla a veces); lo que devuelva vale(salida) o None"""
    for _ in range(2):
        x = vale(sh(['shortcuts', 'run', nombre], timeout=30))
        if x is not None:
            return x
    return None


def _lectura(txt, lo, hi):
    """'20,5°C' → 20.5; None si no hay un único número dentro de lo razonable"""
    ns = re.findall(r'-?\d+(?:[.,]\d+)?', txt or '')
    v = float(ns[0].replace(',', '.')) if len(ns) == 1 else None
    return v if v is not None and lo <= v <= hi else None


def _sens_id(nombre):
    return 'hk:' + re.sub(r'[^a-z0-9]+', '-', nombre.lower().translate(str.maketrans('áéíóúüñ', 'aeiouun'))).strip('-')


def _lee_atajo(nombre, txt):
    """'20,5°C\\n53' → (id, nombre, temp, hum, batería o None); None si no están los dos números"""
    ns = [float(x.replace(',', '.')) for x in re.findall(r'-?\d+(?:[.,]\d+)?', txt)]
    if len(ns) < 2 or not -40 < ns[0] < 60 or not 0 <= ns[1] <= 100:
        return None
    return _sens_id(nombre), nombre, round(ns[0], 1), ns[1], int(ns[2]) if len(ns) > 2 else None


_sens_lock = threading.Lock()   # dos atajos de Casa a la vez se atascan


def lee_sensores(solo_fallidos=False):
    with _sens_lock:
        _lee_sensores(solo_fallidos)


def _lee_sensores(solo_fallidos):
    h = _lee_json(SENS, {'nombres': {}, 'm': []})
    if solo_fallidos and not h.get('fallan'):
        return
    toca = lambda nombre: not solo_fallidos or any(f == nombre or f.startswith(nombre + ' (') for f in h['fallan'])
    h['qp'] = h.get('qp') if isinstance(h.get('qp'), dict) else {}
    h['m'] = [m for m in h['m'] if str(m[1]).startswith('hk:')]   # fuera lo de pruebas anteriores
    hay = {l.strip() for l in sh(['shortcuts', 'list'], timeout=20).splitlines()}
    propios = sorted(a for a in hay if a.startswith(ATAJO_PRE) and a != 'MiHOME sensores')
    hechos = {_sens_id(a[len(ATAJO_PRE):]) for a in propios}
    atajos, leidos, fallan = list(propios), [], []
    for at in filter(toca, propios):
        x = _corre_atajo(at, lambda t, n=at[len(ATAJO_PRE):]: _lee_atajo(n, t))
        leidos.append(x) if x else fallan.append(at)
    for nombre, (ts, hs) in LECTURAS.items():
        at, ah = next((a for a in ts if a in hay), None), next((a for a in hs if a in hay), None)
        if not at or _sens_id(nombre) in hechos:
            continue
        atajos.append(at)
        if not toca(nombre):
            continue
        tc = _corre_atajo(at, lambda t: _lectura(t, -40, 60))
        hr = _corre_atajo(ah, lambda t: _lectura(t, 0, 100)) if ah else None
        if tc is None:
            fallan.append(nombre + ' (temperatura)')
        else:
            leidos.append((_sens_id(nombre), nombre, round(tc, 1), hr, None))
        if hr is None:
            fallan.append(nombre + ' (humedad)')
    ahora = int(time.time())
    if not atajos or leidos or not solo_fallidos:
        h['estado'] = 'sin_atajo' if not atajos else 'ok' if leidos else 'error'
    if leidos:
        h['leido'] = ahora
    if fallan and fallan != h.get('fallan'):
        log('sensores: no responden ' + ', '.join(fallan))
    h['fallan'] = fallan
    for sid, nombre, tc, hr, bat in leidos:
        h['qp'][sid] = {'n': nombre}
        # desde cuándo da exactamente lo mismo: Casa, si no logra hablar con el sensor, puede repetir el último valor que guardó
        c = h.setdefault('cambio', {}).get(sid)
        if not c:
            ant = [m for m in h['m'] if m[1] == sid]
            c = [tc, hr, ahora]
            for m in reversed(ant):
                if (m[2], m[3]) != (tc, hr):
                    break
                c[2] = m[0]
        elif c[:2] != [tc, hr]:
            c = [tc, hr, ahora]
        h['cambio'][sid] = c
        h['m'].append([ahora, sid, tc, hr, bat])
    h['m'] = [m for m in h['m'] if ahora - m[0] < 24 * 3600]
    _guarda_json(SENS, h)


def sensores(args=None):
    """resumen de 24 h en franjas de 15 min: temperatura (décimas de °C) y humedad de cada sensor"""
    h = _lee_json(SENS, {'nombres': {}, 'm': []})
    fin = int(time.time()) // PASO * PASO + PASO
    ini = fin - 96 * PASO
    por = {}
    for ts, mac, tc, hr, bat in h['m']:
        por.setdefault(mac, []).append((ts, tc, hr, bat))
    out = []
    nom = lambda mac: h['nombres'].get(mac) or h.get('qp', {}).get(mac, {}).get('n') or '~'
    for i, (mac, ms) in enumerate(sorted(por.items(), key=lambda kv: (nom(kv[0]), kv[0]))):
        ms.sort()
        tt, hh = [[] for _ in range(96)], [[] for _ in range(96)]
        for ts, tc, hr, _ in ms:
            j = (ts - ini) // PASO
            if 0 <= j < 96:
                tt[j].append(tc)
                if hr is not None:
                    hh[j].append(hr)
        ts, tc, hr, bat = ms[-1]
        temps = [m[1] for m in ms]
        qp = h.get('qp', {}).get(mac, {})
        out.append({'m': mac, 'n': h['nombres'].get(mac) or qp.get('n') or '', 'off': qp.get('off'), 'ri': qp.get('ri'), 't': tc, 'h': hr, 'b': next((m[3] for m in reversed(ms) if m[3] is not None), None),
                    'u': ts, 'c': (h.get('cambio', {}).get(mac) or [0, 0, None])[2], 'lo': min(temps), 'hi': max(temps),
                    'st': [round(sum(x) / len(x) * 10) if x else None for x in tt], 'sh': [round(sum(x) / len(x)) if x else None for x in hh]})
    try:
        lz = luces()
    except Exception as e:
        log(f'luces: {e}')
        lz = None
    return {'ini': ini, 'paso': PASO, 's': out, 'estado': h.get('estado'), 'leido': h.get('leido'), 'luces': lz}


def casa_ahora(args):
    """sensores (lo último leído; con «ya», se leen otra vez) y luces (siempre al momento)"""
    if args.get('ya'):
        lee_sensores()
    return {**sensores(), 'texto': 'Sensores leídos' if args.get('ya') else 'Luces al día', 'ok': True}


def sensor_nombre(args):
    mac = str(args.get('m', '')).lower()
    if not re.fullmatch(r'hk:[a-z0-9-]{1,40}', mac):
        return {'texto': 'Sensor no válido', 'ok': False}
    h = _lee_json(SENS, {'nombres': {}, 'm': []})
    n = str(args.get('nombre', '')).strip()[:40]
    if n:
        h.setdefault('nombres', {})[mac] = n
    else:
        h.setdefault('nombres', {}).pop(mac, None)
    _guarda_json(SENS, h)
    return {**sensores(), 'texto': 'Nombre guardado', 'ok': True}


# ---------------- salud del Mac ----------------
SALUD = os.path.join(HOME, 'DVR/casa/salud.json')
TEMPS = os.path.join(HOME, 'DVR/casa/temperaturas')


def _temperaturas():
    try:
        return json.loads(sh([TEMPS], timeout=10) or '{}')
    except Exception:
        return {}


def apunta_temperatura():
    """cada 15 min: guarda la temperatura del chip para la curva de 24 h"""
    s = _lee_json(SALUD, {})
    t = _temperaturas()
    if t.get('chip'):
        s['serie'] = [x for x in s.get('serie', []) if time.time() - x[0] < 24 * 3600] + [[int(time.time()), t['chip'], t.get('bateria')]]
        _guarda_json(SALUD, s)


def busca_actualizaciones():
    """una vez al día (tarda y usa internet): actualizaciones de macOS pendientes"""
    out = sh(['softwareupdate', '-l'], timeout=180)
    s = _lee_json(SALUD, {})
    if 'No new software available' in out:
        s['upd'] = []
    else:
        s['upd'] = [re.sub(r',\s*Version.*$', '', m) for m in re.findall(r'Title: ([^\n]+)', out)][:5]
    s['upd_ts'] = int(time.time())
    _guarda_json(SALUD, s)


def salud(args=None):
    if (args or {}).get('buscar'):
        busca_actualizaciones()
    s = _lee_json(SALUD, {})
    o = {'macos': sh(['sw_vers', '-productVersion']).strip(), 'upd': s.get('upd'), 'upd_ts': s.get('upd_ts')}
    try:
        d = json.loads(sh(['system_profiler', 'SPPowerDataType', '-json'], timeout=20))['SPPowerDataType']
        hi = next((x['sppower_battery_health_info'] for x in d if 'sppower_battery_health_info' in x), {})
        cap = str(hi.get('sppower_battery_health_maximum_capacity') or '').rstrip('%')
        o['bat'] = {'cic': hi.get('sppower_battery_cycle_count'), 'cap': int(cap) if cap.isdigit() else None, 'est': hi.get('sppower_battery_health')}
    except Exception:
        pass
    o['temp'] = _temperaturas()
    o['term'] = 'ok' if 'No thermal warning' in sh(['pmset', '-g', 'therm']) else 'aviso'
    m = re.search(r'(\d+)%', sh(['memory_pressure', '-Q']))
    o['mem'] = int(m.group(1)) if m else None
    m = re.search(r'SMART Status:\s+(.+)', sh(['diskutil', 'info', 'disk0']))
    o['smart'] = m.group(1).strip() if m else None
    tm = sh(['tmutil', 'latestbackup'], timeout=10).strip()
    m = re.search(r'(\d{4}-\d\d-\d\d)-(\d\d)(\d\d)', tm)
    o['tm'] = int(datetime.strptime(f'{m.group(1)} {m.group(2)}:{m.group(3)}', '%Y-%m-%d %H:%M').timestamp()) if m else None
    # curva del chip: franjas de 15 min de las últimas 24 h
    fin = int(time.time()) // PASO * PASO + PASO
    ini = fin - 96 * PASO
    tira = [None] * 96
    for ts, chip, _ in s.get('serie', []):
        j = (ts - ini) // PASO
        if 0 <= j < 96:
            tira[j] = round(chip)
    o['serie'], o['ini'], o['paso'] = tira, ini, PASO
    o['tmax'] = max((x for x in tira if x is not None), default=None)
    if args and args.get('buscar'):
        o['texto'] = ('macOS está al día' if not o['upd'] else f"{len(o['upd'])} actualización{'es' if len(o['upd']) > 1 else ''} pendiente{'s' if len(o['upd']) > 1 else ''}")
        o['ok'] = True
    return o


# ---------------- nombres por Bonjour ----------------
BJ_SERV = ('_airplay._tcp', '_googlecast._tcp', '_companion-link._tcp', '_hap._tcp', '_bose-passport._tcp',
           '_spotify-connect._tcp', '_raop._tcp', '_meshcop._udp', '_ipp._tcp', '_printer._tcp', '_smb._tcp')


def _escucha(cmds, seg):
    """lanza varios dns-sd a la vez, los deja escuchar «seg» segundos y devuelve lo que ha dicho cada uno"""
    ps = [subprocess.Popen(c, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) for c in cmds]
    time.sleep(seg)
    out = []
    for p in ps:
        p.kill()
        out.append(p.communicate()[0].decode('utf-8', 'replace'))
    return out


def _txt(s):
    return {k: v.replace('\\ ', ' ') for k, v in re.findall(r'(\w+)=((?:\\ |\S)*)', s)}


def _bj_nombre(sv):
    """nombre legible a partir de lo que anuncia el aparato"""
    if '_googlecast._tcp' in sv:
        x = sv['_googlecast._tcp'][1]
        md, fn = x.get('md') or 'Google Cast', x.get('fn')
        return f'{md} · {fn}' if fn and fn.lower() != md.lower() else md
    if '_airplay._tcp' in sv:
        i, x = sv['_airplay._tcp']
        m = x.get('model', '')
        for pre, tipo in (('AppleTV', 'Apple TV'), ('AudioAccessory', 'HomePod'), ('iPhone', 'iPhone'), ('iPad', 'iPad'), ('Mac', 'Mac')):
            if m.startswith(pre):
                return i if tipo.lower() in i.lower() else f'{tipo} · {i}'
        if '_hap._tcp' in sv and 'webos' in (sv['_hap._tcp'][1].get('md', '') + sv['_hap._tcp'][0]).lower() or m.startswith('OLED'):
            return f'Tele {i}' if not i.lower().startswith('tele') else i
        if 'bose' in i.lower():
            return 'Altavoz Bose' if i.lower() in ('bose speaker', 'bose') else f'Altavoz Bose · {i}'
        return i
    if '_hap._tcp' in sv and 'webos' in (sv['_hap._tcp'][1].get('md', '') + sv['_hap._tcp'][0]).lower():
        return 'Tele LG'
    for s in ('_companion-link._tcp', '_bose-passport._tcp', '_spotify-connect._tcp', '_ipp._tcp', '_printer._tcp', '_hap._tcp', '_smb._tcp', '_raop._tcp'):
        if s in sv:
            return sv[s][0].split('@', 1)[-1]
    return None


def bonjour():
    """ip → nombre, con lo que los aparatos de la red anuncian por Bonjour (televisores, altavoces, Apple TV, iPhone…)"""
    inst = []
    for s, out in zip(BJ_SERV, _escucha([['dns-sd', '-B', s, 'local.'] for s in BJ_SERV], 4)):
        for l in out.splitlines():
            p = l.split(None, 6)
            if len(p) == 7 and p[1] == 'Add' and p[3] != '1':
                inst.append((s, p[6].strip()))
    inst = list(dict.fromkeys(inst))
    res = _escucha([['dns-sd', '-L', n, s, 'local.'] for s, n in inst], 3)
    hosts = {}
    for (s, n), out in zip(inst, res):
        m = re.search(r'can be reached at (\S+?)\.?:\d+', out)
        if m:
            hosts.setdefault(m.group(1), {})[s] = (n, _txt(out.split('can be reached', 1)[1]))
    hs = list(hosts)
    ips = {}
    for host, out in zip(hs, _escucha([['dns-sd', '-G', 'v4', h] for h in hs], 2)):
        for ip in re.findall(r'\s(\d+\.\d+\.\d+\.\d+)\s', out):
            sv = ips.setdefault(ip, {})
            sv.update(hosts[host])
    try:
        _apple_airplay(ips)
    except Exception as e:
        log(f'apple: {e}')
    # cuánto se fía uno del nombre: lo de AirPlay, Cast o del propio iPhone es lo más completo
    fuerza = lambda sv: 2 if {'_airplay._tcp', '_googlecast._tcp', '_companion-link._tcp'} & set(sv) else 1
    return {ip: (n, fuerza(sv)) for ip, sv in ips.items() if (n := _bj_nombre(sv))}


def _pon_nombres_bonjour(r):
    try:
        bj = bonjour()
    except Exception as e:
        log(f'bonjour: {e}')
        return
    for d in r.values():
        n, f = bj.get(d.get('ip'), (None, 0))
        if n and d.get('n') not in ('Este Mac', 'Router') and (f >= d.get('nf', 0) or d.get('n') in (None, 'Móvil o tablet')):
            d['n'], d['nf'] = n, f   # un nombre peor (el aparato medio dormido) no pisa uno mejor


def _pon_nombres_router(r, vistos, router):
    """para lo que no se anuncia por Bonjour: el nombre con el que el aparato pidió su dirección al router"""
    for mac in vistos:
        d = r.get(mac, {})
        if not router or d.get('nf') or d.get('n') not in (None, 'Móvil o tablet') and not d.get('nr'):
            continue
        h = sh(['dig', '+short', '+time=1', '+tries=1', '-x', d['ip'], '@' + router], timeout=4).strip().split('\n')[0].rstrip('.')
        if not re.fullmatch(r'[\w-]{2,40}', h) or h == d['ip']:
            continue
        m = re.fullmatch(r'roborock-vacuum-(\w+)', h, re.I)
        d['n'], d['nr'] = (f'Robot aspirador Roborock {m.group(1).upper()}' if m else h), True


# ---------------- dispositivos Apple ----------------
# El Apple TV y los HomePod dicen su versión por AirPlay. Los iPhone y iPad no la dicen a nadie: la manda cada uno con el
# atajo «MiHOME versión» (mac/atajo_version.py) a este puerto, sin salir de la wifi. Solo acepta esos tres datos.
APPLE = os.path.join(HOME, 'DVR/casa/apple.json')
APPLE_PUERTO = 34500
_apple_lock = threading.Lock()


def _ver(v):
    return tuple(int(x) for x in re.findall(r'\d+', v or '')[:3])


def apple_recibe(ip, datos):
    """versión que manda un iPhone o iPad: {v: '27.2.1', m: modelo, n: nombre}"""
    v = str(datos.get('v', '')).strip()
    if not re.fullmatch(r'\d{1,2}(\.\d{1,2}){0,2}', v):
        return False
    lim = lambda x: re.sub(r'[^\w .,’\'()+-]', '', str(x or '')).strip()[:40]
    mac = next((m for m, d in _red().items() if d.get('ip') == ip), None)
    n, m = lim(datos.get('n')), lim(datos.get('m'))
    with _apple_lock:
        a = _lee_json(APPLE, {'d': {}})
        k = mac or 'n:' + n.lower()
        if k not in a['d'] and len(a['d']) >= 20:
            return False
        if a['d'].get(k, {}).get('v') != v:
            log(f'apple: {n or m or "dispositivo"} · {v}')
        a['d'][k] = {'n': n, 'md': m, 'v': v, 'u': int(time.time())}
        _guarda_json(APPLE, a)
    return True


class _Buzon(http.server.BaseHTTPRequestHandler):
    timeout = 10

    def do_POST(self):
        ok = False
        try:
            n = int(self.headers.get('Content-Length') or 0)
            if self.path == '/version' and 0 < n < 2000 and self.client_address[0].startswith(self.server.red):
                d = json.loads(self.rfile.read(n))
                ok = isinstance(d, dict) and apple_recibe(self.client_address[0], d)
        except (ValueError, OSError):
            pass
        b = ('MiHOME: versión apuntada' if ok else 'MiHOME: datos no válidos').encode()
        self.send_response(200 if ok else 400)
        self.send_header('Content-Type', 'text/plain; charset=utf-8')
        self.send_header('Content-Length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def log_message(self, *a):
        pass


def buzon_apple():
    while True:
        ip = sh(['ipconfig', 'getifaddr', 'en0']).strip()
        try:
            if ip:
                with http.server.HTTPServer((ip, APPLE_PUERTO), _Buzon) as h:
                    h.red = ip.rsplit('.', 1)[0] + '.'
                    log('apple: esperando versiones de iPhone y iPad')
                    h.serve_forever()
        except OSError as e:
            log(f'apple: {e}')
        time.sleep(60)


def apple_ultimas():
    """última versión publicada por Apple para cada modelo (lista pública de Apple), una vez al día"""
    d = json.loads(sh(['/usr/bin/curl', '-s', '-m', '20', 'https://gdmf.apple.com/v2/pmv'], timeout=25))
    ult = {}
    for x in d['PublicAssetSets']['iOS']:
        for m in x['SupportedDevices']:
            if m.startswith(('iPhone', 'iPad', 'AppleTV', 'AudioAccessory')) and _ver(x['ProductVersion']) > _ver(ult.get(m)):
                ult[m] = x['ProductVersion']
    if ult:
        with _apple_lock:
            a = _lee_json(APPLE, {'d': {}})
            a['ult'], a['ult_ts'] = ult, int(time.time())
            _guarda_json(APPLE, a)


def _apple_airplay(bj):
    """lo que AirPlay dice de la versión: Apple TV, HomePod y los iPad que aceptan AirPlay"""
    with _apple_lock:
        a = _lee_json(APPLE, {'d': {}})
        macs = {d.get('ip'): m for m, d in _red().items()}
        hay = False
        for ip, sv in bj.items():
            i, x = sv.get('_airplay._tcp', (None, {}))
            m = x.get('model', '')
            if m.startswith(('AppleTV', 'AudioAccessory', 'iPad', 'iPhone')) and _ver(x.get('osvers')) and macs.get(ip):
                a['d'][macs[ip]] = {'n': i, 'md': m, 'v': x['osvers'], 'u': int(time.time()), 'ap': True}
                hay = True
        if hay:
            _guarda_json(APPLE, a)


def apple(args=None):
    """dispositivos Apple de la casa: versión instalada y si hay una más nueva para ese modelo"""
    if time.time() - _lee_json(APPLE, {}).get('ult_ts', 0) > 20 * 3600:
        try:
            apple_ultimas()
        except Exception as e:
            log(f'apple: no pude leer las versiones de Apple ({type(e).__name__})')
    a, r, out = _lee_json(APPLE, {'d': {}}), _red(), []
    ult = a.get('ult', {})

    def ultima(tipo, md, v):
        if md in ult:
            return ult[md]
        # sin el modelo exacto: la última de su versión grande y, si ningún modelo se ha quedado en ella, la siguiente
        vs = [x for m, x in ult.items() if m.startswith(tipo) and _ver(x)[:1] >= _ver(v)[:1]]
        g = min((_ver(x)[0] for x in vs), default=None)
        return max((x for x in vs if _ver(x)[0] == g), key=_ver, default=None)
    for k, d in a['d'].items():
        if r.get(k, {}).get('n') == 'Este Mac' or time.time() - d['u'] > 30 * 86400:   # 30 días sin dar señales: ya no está
            continue
        s = f"{d.get('md', '')} {d.get('n', '')}".lower()
        tipo, so = next(((t, o) for c, t, o in (('appletv', 'AppleTV', 'tvOS'), ('audioaccessory', 'AudioAccessory', 'HomePod'), ('ipad', 'iPad', 'iPadOS')) if c in s), ('iPhone', 'iOS'))
        nu = ultima(tipo, d.get('md', ''), d['v'])
        out.append({'n': r.get(k, {}).get('a') or (f"Apple TV · {d['n']}" if tipo == 'AppleTV' else d.get('n')) or so, 'so': so, 'v': d['v'], 'u': d['u'],
                    'nu': nu if nu and _ver(nu) > _ver(d['v']) else None, 'k': bool(nu), 'ap': bool(d.get('ap'))})
    # iPhone y iPad que están en la wifi pero aún no han mandado su versión
    for k, d in r.items():
        s = f"{d.get('a') or ''} {d.get('n') or ''}".lower()
        if k not in a['d'] and not d.get('h') and re.search(r'iphone|ipad', s):
            out.append({'n': d.get('a') or d.get('n'), 'so': 'iPadOS' if 'ipad' in s else 'iOS', 'v': None, 'u': d.get('u')})
    h = _lee_json(SALUD, {})
    mac = sh(['sw_vers', '-productVersion']).strip()
    out.append({'n': 'Este Mac', 'so': 'macOS', 'v': mac, 'u': int(time.time()), 'mac': True, 'k': h.get('upd') is not None, 'nu': ' · '.join(h.get('upd') or [])[:60] or None})
    out.sort(key=lambda x: (not x.get('nu'), x['v'] is None, x['n'].lower()))
    return {'a': out, 'ult_ts': a.get('ult_ts'), 'ts': int(time.time())}


def _cupo():
    """mensajes que ntfy deja enviar hoy desde casa (250 al día, contando los avisos al móvil)"""
    try:
        with urllib.request.urlopen(f'{NTFY}/v1/account', timeout=4) as f:
            return json.load(f)['stats']['messages_remaining']
    except Exception:
        return None


def todo(args=None):
    """los datos del panel en un solo mensaje. Pedirlos uno a uno gastaba 14 mensajes de ntfy cada vez"""
    fs = {'cupo': _cupo, 'estado': estado, 'sensores': sensores, 'red': red, 'apple': apple, 'internet': internet, 'salud': salud, 'canales': canales}
    out = {}
    with concurrent.futures.ThreadPoolExecutor(8) as ex:
        for k, t in {k: ex.submit(f) for k, f in fs.items()}.items():
            try:
                out[k] = t.result()
            except Exception as e:
                log(f'todo: {k}: {e}')
    mide = Sobre('A' * 43)
    out['falta'] = []
    for k in ('canales', 'red', 'salud', 'apple'):   # si no cabe en un mensaje, el panel pide aparte lo que falte
        if len(mide.cierra({'dir': 'res', 'id': 'x' * 36, 'ts': 1, 'ok': True, 'cmd': 'todo', 'data': out})) <= 3950:
            break
        if out.pop(k, None) is not None:
            out['falta'].append(k)
    return out


ORDENES = {'limpieza': limpieza, 'borra_grabacion': borra_grabacion, 'estado': lambda a: estado(), 'reinicia_threadfin': reinicia_threadfin, 'reinicia_plex': reinicia_plex,
           'revisa_grabaciones': revisa_grabaciones, 'prueba_iptv': prueba_iptv,
           'canales': canales, 'comprueba_canales': comprueba_canales, 'internet': internet, 'velocidad': velocidad,
           'red': red, 'red_ajusta': red_ajusta, 'copia': copia, 'reinicia_agente': reinicia_agente, 'actualiza_guia': actualiza_guia,
           'salud': salud, 'sensores': casa_ahora, 'sensor_nombre': sensor_nombre, 'informe': informe, 'luz': luz, 'apple': apple, 'todo': todo}


# ---------------- ntfy ----------------
class Agente:
    def __init__(self, conf):
        self.sobre = Sobre(conf['clave'])
        self.tema = conf['tema']
        self.vistos = {}
        self.lock = threading.Lock()

    def publica(self, obj):
        body = self.sobre.cierra(obj).encode()
        if len(body) > 4000:
            obj = {**obj, 'data': {'error': 'respuesta demasiado grande'}}
            body = self.sobre.cierra(obj).encode()
        req = urllib.request.Request(f'{NTFY}/{self.tema}-res', data=body, method='POST')
        for intento in range(3):
            try:
                urllib.request.urlopen(req, timeout=10).read()
                return
            except Exception as e:
                log(f'no pude responder ({e}); reintento')
                time.sleep(2)

    def atiende(self, txt):
        try:
            o = self.sobre.abre(txt)
        except Exception as e:
            log(f'mensaje rechazado: {e}')
            return
        ahora = time.time() * 1000
        if o.get('dir') != 'ord' or abs(ahora - float(o.get('ts', 0))) > 120_000:
            log('mensaje rechazado: dirección u hora no válidas')
            return
        with self.lock:
            if o['id'] in self.vistos:
                return
            self.vistos = {k: v for k, v in self.vistos.items() if ahora - v < 600_000}
            self.vistos[o['id']] = ahora
        cmd, args = o.get('cmd'), o.get('args') or {}
        if cmd not in ORDENES:
            self.publica({'dir': 'res', 'id': o['id'], 'ts': int(time.time() * 1000), 'ok': False, 'error': 'orden desconocida'})
            return
        log(f'orden: {cmd}')
        try:
            data = ORDENES[cmd](args)
            self.publica({'dir': 'res', 'id': o['id'], 'ts': int(time.time() * 1000), 'ok': True, 'cmd': cmd, 'data': data})
        except Exception as e:
            log(f'error en {cmd}: {e}')
            self.publica({'dir': 'res', 'id': o['id'], 'ts': int(time.time() * 1000), 'ok': False, 'cmd': cmd, 'error': str(e)[:120]})

    def escucha(self):
        espera_s = 2
        while True:
            try:
                with urllib.request.urlopen(f'{NTFY}/{self.tema}-ord/json', timeout=90) as r:
                    log('escuchando órdenes')
                    espera_s = 2
                    for line in r:
                        ev = json.loads(line)
                        if ev.get('event') == 'message':
                            threading.Thread(target=self.atiende, args=(ev.get('message', ''),), daemon=True).start()
            except Exception as e:
                log(f'conexión con ntfy perdida ({e}); reconecto en {espera_s} s')
                time.sleep(espera_s)
                espera_s = min(60, espera_s * 2)


if __name__ == '__main__':
    conf = json.load(open(CONF))
    if sys.argv[1:] == ['estado']:
        print(json.dumps(estado(), ensure_ascii=False, indent=1))
    elif sys.argv[1:2] == ['orden']:
        print(json.dumps(ORDENES[sys.argv[2]]({}), ensure_ascii=False, indent=1))
    else:
        threading.Thread(target=vigia, daemon=True).start()
        threading.Thread(target=casa_vigia, daemon=True).start()
        threading.Thread(target=buzon_apple, daemon=True).start()
        Agente(conf).escucha()
