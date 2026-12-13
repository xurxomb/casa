#!/bin/bash
# Instala el agente de Casa en este Mac.
#  · Crea ~/DVR/casa/casa.json (0600) con un tema de ntfy y una clave al azar (solo la primera vez)
#  · Escribe ~/DVR/casa/enlace.txt (0600): ábrelo UNA vez en el móvil para emparejar el panel
#  · Carga el LaunchAgent com.xurxo.casa (siempre encendido, se reinicia solo)
set -euo pipefail
AQUI="$(cd "$(dirname "$0")" && pwd)"
D="$HOME/DVR/casa"
mkdir -p "$D"; chmod 700 "$D"
umask 077

if [ ! -f "$D/casa.json" ]; then
  /usr/bin/python3 - "$D/casa.json" <<'EOF'
import json, secrets, sys, base64, os
k = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b'=').decode()
t = 'casa-' + ''.join(secrets.choice('abcdefghijkmnpqrstuvwxyz23456789') for _ in range(22))
json.dump({'tema': t, 'clave': k}, open(sys.argv[1], 'w'))
EOF
  echo "Clave nueva creada"
fi

/usr/bin/python3 - "$D/casa.json" "$D/enlace.txt" "$HOME/DVR/vigilancia.conf" <<'EOF'
import json, sys, base64
c = json.load(open(sys.argv[1]))
v = ''
try:
    for l in open(sys.argv[3]):
        if l.startswith('TOPIC='):
            v = l.split('=', 1)[1].strip().strip('"\'')
except OSError:
    pass
s = base64.urlsafe_b64encode(json.dumps({'t': c['tema'], 'k': c['clave'], 'v': v}).encode()).rstrip(b'=').decode()
open(sys.argv[2], 'w').write(f'https://xurxomb.github.io/casa/#s={s}\n')
EOF

# tarea que apunta los dispositivos de la red (arp) para el agente
ARP="$HOME/Library/LaunchAgents/com.xurxo.arp.plist"
cat > "$ARP" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.xurxo.arp</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>-c</string><string>/usr/sbin/arp -an &gt; "$D/arp.txt"</string></array>
</dict>
</plist>
EOF
chmod 644 "$ARP"
launchctl bootout "gui/$(id -u)/com.xurxo.arp" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$ARP"

# si está MiHOME.app (la que tiene permiso para el disco externo), el agente arranca a través de ella
LANZA=""
[ -x "$D/MiHOME.app/Contents/MacOS/mihome" ] && LANZA="<string>$D/MiHOME.app/Contents/MacOS/mihome</string>"

PL="$HOME/Library/LaunchAgents/com.xurxo.casa.plist"
cat > "$PL" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.xurxo.casa</string>
  <key>ProgramArguments</key>
  <array>$LANZA<string>/usr/bin/python3</string><string>$AQUI/casa_agente.py</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>StandardOutPath</key><string>$D/salida.log</string>
  <key>StandardErrorPath</key><string>$D/salida.log</string>
</dict>
</plist>
EOF
chmod 644 "$PL"
launchctl bootout "gui/$(id -u)/com.xurxo.casa" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PL"
echo "Agente de Casa en marcha. Enlace para emparejar el móvil: $D/enlace.txt"
