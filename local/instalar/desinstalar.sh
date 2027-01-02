#!/usr/bin/env bash
# desinstalar.sh: quita santo del servidor. Se corre como root.
# Detiene y deshabilita la puerta (si esta), el agente y el relevo y borra /opt/santo (con el Chromium de la
# puerta), /usr/local/bin/santo y las unidades.
# La boveda (/var/lib/santo), los datos del relevo (/var/lib/santo-relevo), el estado de la puerta
# (/var/lib/santo-puerta: ahi vive el secreto que fija los subdominios) y los usuarios/grupos se borran solo si
# se confirma aparte. Apache, DNS y el certificado de la puerta no los toca (los hizo con root quien administra el servidor).
set -euo pipefail

USUARIO=santo
GRUPO_USO=santo-uso
HOGAR=/var/lib/santo
DESTINO=/opt/santo
LANZADOR=/usr/local/bin/santo
UNIDAD=santo-agente.service
RUTA_UNIDAD=/etc/systemd/system/$UNIDAD
USUARIO_RELEVO=santo-relevo
HOGAR_RELEVO=/var/lib/santo-relevo
UNIDAD_RELEVO=santo-relevo.service
RUTA_UNIDAD_RELEVO=/etc/systemd/system/$UNIDAD_RELEVO
USUARIO_PUERTA=santo-puerta
GRUPO_PUERTA=santo-puerta
HOGAR_PUERTA=/var/lib/santo-puerta
UNIDAD_PUERTA=santo-puerta.service
RUTA_UNIDAD_PUERTA=/etc/systemd/system/$UNIDAD_PUERTA
CHROMIUM_DESTINO=/opt/santo/chromium

falla() {
  echo "desinstalar.sh: $*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || falla "hay que correrlo como root."
[ "$#" -eq 0 ] || falla "no lleva argumentos."

# el script corre desde /root/...: el y cada carpeta hasta / son de root y nadie mas los escribe
DIR_SCRIPT="$(realpath -e -- "$(dirname "${BASH_SOURCE[0]}")")"
case "$DIR_SCRIPT/" in
  /root/*) ;;
  *) falla "desinstalar.sh debe correr desde una carpeta bajo /root (está en $DIR_SCRIPT); ver LEEME.md." ;;
esac
r="$DIR_SCRIPT/$(basename "${BASH_SOURCE[0]}")"
while :; do
  m="$(stat -c '%u %a' -- "$r")"
  [ ! -L "$r" ] && [ "${m%% *}" -eq 0 ] && [ $((8#${m##* } & 8#022)) -eq 0 ] ||
    falla "$r no es de root o lo pueden escribir otros; copia desinstalar.sh a /root/santo-instalar (ver LEEME.md)."
  [ "$r" != / ] || break
  r="$(dirname "$r")"
done

SYS_UID_MAX="$(awk '$1 == "SYS_UID_MAX" { print $2 }' /etc/login.defs 2> /dev/null || true)"
case "$SYS_UID_MAX" in '' | *[!0-9]*) SYS_UID_MAX=999 ;; esac

# 0 si el usuario es el que crea instalar.sh: de sistema, sin shell, con su hogar
# es_nuestro_usuario <nombre> <hogar>
es_nuestro_usuario() {
  local u="$1" h="$2" nombre clave uid gid gecos home shell
  IFS=: read -r nombre clave uid gid gecos home shell <<< "$(getent passwd "$u")"
  case "$uid" in '' | *[!0-9]*) return 1 ;; esac
  [ "$uid" -gt 0 ] && [ "$uid" -le "$SYS_UID_MAX" ] || return 1
  [ "$home" = "$h" ] || return 1
  case "$shell" in /usr/sbin/nologin | /bin/false) ;; *) return 1 ;; esac
  [ "$(id -gn "$u")" = "$u" ]
}

# pregunta "texto": 0 si la respuesta es si
pregunta() {
  local r
  read -r -p "$1 [s/N] " r
  case "$r" in
    s | S | si | sí | SI | Sí) return 0 ;;
    *) return 1 ;;
  esac
}

echo "Se va a detener y deshabilitar $UNIDAD, $UNIDAD_RELEVO y (si está instalada) $UNIDAD_PUERTA y borrar $DESTINO, $LANZADOR, $RUTA_UNIDAD, $RUTA_UNIDAD_RELEVO y $RUTA_UNIDAD_PUERTA."
pregunta "¿Seguir?" || { echo "Cancelado."; exit 1; }

# lo ultimo que se instalo, lo primero que se quita
if [ -f "$RUTA_UNIDAD_PUERTA" ]; then
  systemctl disable --now "$UNIDAD_PUERTA" || true
  rm -f "$RUTA_UNIDAD_PUERTA"
  systemctl daemon-reload
  systemctl reset-failed "$UNIDAD_PUERTA" 2> /dev/null || true
  echo "Puerta detenida y unidad borrada."
fi

if [ -f "$RUTA_UNIDAD" ]; then
  systemctl disable --now "$UNIDAD" || true
  rm -f "$RUTA_UNIDAD"
  systemctl daemon-reload
  systemctl reset-failed "$UNIDAD" 2> /dev/null || true
  echo "Servicio detenido y unidad borrada."
else
  echo "No había unidad instalada."
fi

if [ -f "$RUTA_UNIDAD_RELEVO" ]; then
  systemctl disable --now "$UNIDAD_RELEVO" || true
  rm -f "$RUTA_UNIDAD_RELEVO"
  systemctl daemon-reload
  systemctl reset-failed "$UNIDAD_RELEVO" 2> /dev/null || true
  echo "Relevo detenido y unidad borrada."
else
  echo "No había unidad del relevo instalada."
fi

# el lanzador de instalar.sh (archivo de root que llama a /opt/santo) o el enlace de versiones viejas
if [ -L "$LANZADOR" ]; then
  rm -f -- "$LANZADOR"
  echo "Borrado $LANZADOR (enlace)."
elif [ -f "$LANZADOR" ] && [ "$(stat -c %u -- "$LANZADOR")" -eq 0 ] &&
  grep -qx 'exec /usr/bin/env -i .* /usr/bin/node /opt/santo/local/bin/santo.mjs "$@"' "$LANZADOR"; then
  rm -f -- "$LANZADOR"
  echo "Borrado $LANZADOR."
elif [ -e "$LANZADOR" ]; then
  echo "AVISO: $LANZADOR existe y no es el lanzador de santo; no se toca."
fi

# el Chromium de la puerta vive dentro de /opt/santo; se nombra aparte para que no quede dudas
if [ -d "$CHROMIUM_DESTINO" ] && [ ! -L "$CHROMIUM_DESTINO" ]; then
  rm -rf -- "$CHROMIUM_DESTINO"
  echo "Borrado $CHROMIUM_DESTINO."
fi
rm -rf -- /opt/santo-chromium.nuevo
if [ -e "$DESTINO" ] || [ -L "$DESTINO" ]; then
  rm -rf -- "$DESTINO"
  echo "Borrado $DESTINO."
fi
rm -rf -- "$DESTINO.nuevo" "$DESTINO.anterior"
rm -f -- /opt/santo.reiniciar-agente

echo
if [ -L "$HOGAR" ]; then
  echo "AVISO: $HOGAR es un enlace; no se toca."
elif [ -d "$HOGAR" ]; then
  echo "La bóveda está en $HOGAR (con su copia .bak, el registro de usos y la caja de programas con su llave)."
  echo "Borrarla es irreversible: las credenciales guardadas se pierden."
  if pregunta "¿Borrar $HOGAR?"; then
    rm -rf "$HOGAR"
    echo "Borrado $HOGAR."
  else
    echo "Se conserva $HOGAR."
  fi
fi

echo
if [ -L "$HOGAR_RELEVO" ]; then
  echo "AVISO: $HOGAR_RELEVO es un enlace; no se toca."
elif [ -d "$HOGAR_RELEVO" ]; then
  echo "Los datos del relevo están en $HOGAR_RELEVO (buzones, enlaces, agentes admitidos y llaves de los avisos)."
  echo "Si los borras, los teléfonos quedan sin conexión hasta que vuelvas a instalar y el agente quede dado de alta otra vez, y los avisos hay que activarlos de nuevo en cada uno. Si piensas reinstalar, consérvalos."
  if pregunta "¿Borrar $HOGAR_RELEVO?"; then
    rm -rf "$HOGAR_RELEVO"
    echo "Borrado $HOGAR_RELEVO."
  else
    echo "Se conserva $HOGAR_RELEVO."
  fi
fi

echo
if [ -L "$HOGAR_PUERTA" ]; then
  echo "AVISO: $HOGAR_PUERTA es un enlace; no se toca."
elif [ -d "$HOGAR_PUERTA" ]; then
  echo "El estado de la puerta está en $HOGAR_PUERTA (el secreto que fija los subdominios y el registro)."
  echo "Borrarlo cambia todos los subdominios de la puerta: los enlaces y favoritos viejos dejan de servir."
  if pregunta "¿Borrar $HOGAR_PUERTA?"; then
    rm -rf "$HOGAR_PUERTA"
    echo "Borrado $HOGAR_PUERTA."
  else
    echo "Se conserva $HOGAR_PUERTA (con su secreto)."
  fi
fi

echo
if id "$USUARIO_PUERTA" > /dev/null 2>&1 || getent group "$GRUPO_PUERTA" > /dev/null; then
  if pregunta "¿Borrar el usuario $USUARIO_PUERTA y el grupo $GRUPO_PUERTA?"; then
    if id "$USUARIO_PUERTA" > /dev/null 2>&1; then
      if es_nuestro_usuario "$USUARIO_PUERTA" "$HOGAR_PUERTA"; then
        # santo es miembro suplementario del grupo: se le saca antes para que userdel pueda borrarlo
        gpasswd -d "$USUARIO" "$GRUPO_PUERTA" > /dev/null 2>&1 || true
        userdel "$USUARIO_PUERTA"
        echo "Borrado el usuario $USUARIO_PUERTA."
      else
        echo "AVISO: el usuario $USUARIO_PUERTA no es el que crea instalar.sh (uid, shell u hogar distintos); no se borra. Revísalo a mano."
      fi
    fi
    if getent group "$GRUPO_PUERTA" > /dev/null; then
      groupdel "$GRUPO_PUERTA" || echo "AVISO: no se pudo borrar el grupo $GRUPO_PUERTA (¿sigue en uso?). Revísalo a mano."
      echo "Grupo $GRUPO_PUERTA tratado."
    fi
  else
    echo "Se conservan el usuario y el grupo de la puerta."
  fi
fi

echo
if id "$USUARIO" > /dev/null 2>&1 || getent group "$GRUPO_USO" > /dev/null; then
  if pregunta "¿Borrar el usuario $USUARIO y el grupo $GRUPO_USO?"; then
    if id "$USUARIO" > /dev/null 2>&1; then
      if es_nuestro_usuario "$USUARIO" "$HOGAR"; then
        userdel "$USUARIO"
        echo "Borrado el usuario $USUARIO."
      else
        echo "AVISO: el usuario $USUARIO no es el que crea instalar.sh (uid, shell u hogar distintos); no se borra. Revísalo a mano."
      fi
    fi
    if getent group "$GRUPO_USO" > /dev/null; then
      groupdel "$GRUPO_USO"
      echo "Borrado el grupo $GRUPO_USO."
    fi
  else
    echo "Se conservan el usuario y el grupo."
  fi
fi

echo
if id "$USUARIO_RELEVO" > /dev/null 2>&1; then
  if pregunta "¿Borrar el usuario $USUARIO_RELEVO?"; then
    if es_nuestro_usuario "$USUARIO_RELEVO" "$HOGAR_RELEVO"; then
      userdel "$USUARIO_RELEVO"
      echo "Borrado el usuario $USUARIO_RELEVO."
    else
      echo "AVISO: el usuario $USUARIO_RELEVO no es el que crea instalar.sh (uid, shell u hogar distintos); no se borra. Revísalo a mano."
    fi
  else
    echo "Se conserva el usuario $USUARIO_RELEVO."
  fi
fi

echo "Si se instaló la puerta: el host virtual de Apache, el DNS comodín y el certificado de su dominio los quita con root quien administra el servidor (puerta/instalar/LEEME.md); este script no los toca."
echo "Recuerda quitar a mano, con root, los include de Apache de app.santoysena.app (relevo/instalar/LEEME-apache.md)."

if [ -f /etc/cagefs/cagefs.mp ] && grep -qx '/run/santo' /etc/cagefs/cagefs.mp; then
  echo
  echo "Queda la línea /run/santo en /etc/cagefs/cagefs.mp; quítala a mano y corre cagefsctl --remount-all."
fi
echo
echo "Desinstalación terminada."
