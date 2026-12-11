# MiHOME 🏠

Panel del Mac que hace de servidor en casa: Plex, Threadfin, IPTV, AdGuard, disco, energía, guía y grabaciones, con botones para arreglar lo típico desde el móvil, estés donde estés.

**https://xurxomb.github.io/casa/**

## Cómo funciona

```
móvil (este panel)  ──orden cifrada──▶  ntfy.sh/<tema>-ord  ──▶  Mac (mac/casa_agente.py)
                    ◀──respuesta cifrada── ntfy.sh/<tema>-res ◀──
```

- La web es estática (GitHub Pages) y no puede hablar directamente con el Mac. Le deja órdenes en un tema de ntfy y lee las respuestas en otro. No hay que abrir puertos ni montar una VPN.
- Todo va **cifrado y firmado** con una clave de 256 bits que solo tienen el Mac y tus dispositivos. ntfy solo ve texto ilegible. Las órdenes caducan a los 2 minutos y no se pueden repetir.
- El Mac solo acepta 5 órdenes fijas: `estado`, `reinicia_threadfin`, `reinicia_plex` (no lo hace si está grabando, salvo que lo fuerces), `revisa_grabaciones` y `prueba_iptv` (10 s del canal 1, solo con el sintonizador libre).
- Las acciones se confirman **manteniendo pulsado** el botón.
- Los avisos de la vigilancia del Mac (`~/DVR/vigilancia.sh`) aparecen abajo, leídos de su tema de ntfy.

## Instalar en el Mac

```bash
./mac/instala.sh
```

Crea `~/DVR/casa/casa.json` con el tema y la clave (solo la primera vez, permisos 0600), escribe el enlace de emparejado en `~/DVR/casa/enlace.txt` y deja el agente siempre en marcha (`com.xurxo.casa`).

Abre ese enlace **una vez** en cada dispositivo. La clave va después del `#`, así que nunca llega a GitHub ni a ningún servidor. Para cambiar la clave, borra `casa.json`, vuelve a ejecutar `instala.sh` y empareja otra vez.

Las grabaciones programadas y hechas salen si el revisor de grabaciones (`~/DVR/revisor`) está vinculado con Plex.

## Límites

ntfy.sh es gratis y tiene un límite diario de mensajes. Por eso el panel se actualiza al abrirlo, al volver a él y cada 3 minutos mientras lo miras, no cada segundo.
