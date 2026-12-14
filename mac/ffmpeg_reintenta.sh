#!/bin/bash
# Threadfin lanza este script en lugar de ffmpeg (para arreglar el audio de los canales).
# Si el IPTV corta y ffmpeg se cierra, Threadfin no lo vuelve a abrir y Plex se queda
# grabando el mismo trozo en bucle (pasó en el Elche-Sevilla del 11/12/2026).
# Aquí, si ffmpeg se cierra, lo volvemos a abrir a los pocos segundos: Plex pierde
# solo esos segundos y sigue grabando la señal en directo.
FF=/opt/homebrew/bin/ffmpeg
LOG="$HOME/DVR/cortes_iptv.log"
yo=$$
hijo=0

trap '[ $hijo -gt 0 ] && kill $hijo 2>/dev/null; exit 0' TERM INT HUP PIPE

seguidos=0   # cierres rápidos seguidos (ffmpeg duró menos de 20 s)
while :; do
  ini=$(date +%s)
  # Límite de 60 s (de serie son 10): si al IPTV se le pierden unos 10 s justos, ffmpeg dejaba el
  # hueco en la imagen y lo cerraba en el sonido, que quedaba adelantado (Dépor-Athletic, 13/12/2026).
  "$FF" -dts_delta_threshold 60 "$@" &
  hijo=$!
  # Si Threadfin mata este script de golpe (kill -9), este vigilante cierra ffmpeg
  # para que no se quede ocupando la única conexión del IPTV.
  ( while kill -0 $yo 2>/dev/null && kill -0 $hijo 2>/dev/null; do sleep 1; done
    kill $hijo 2>/dev/null ) &
  vig=$!
  wait $hijo; rc=$?
  kill $vig 2>/dev/null
  dur=$(( $(date +%s) - ini ))
  # Threadfin ya no existe: no hay nadie a quien mandar vídeo
  kill -0 $PPID 2>/dev/null || exit 0
  if [ $dur -lt 20 ]; then seguidos=$((seguidos+1)); else seguidos=0; fi
  echo "$(date '+%F %T') ffmpeg se cerró (código $rc) tras $dur s; vuelvo a conectar (intento $((seguidos+1)))" >> "$LOG"
  # Si falla una y otra vez nada más abrir (p. ej. nadie lee ya el vídeo), lo dejamos
  if [ $seguidos -ge 15 ]; then
    echo "$(date '+%F %T') me rindo tras 15 fallos seguidos" >> "$LOG"; exit 1
  fi
  if [ $seguidos -le 2 ]; then sleep 2; else sleep 5; fi
done
