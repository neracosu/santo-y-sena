#!/usr/bin/env bash
# desinstalar.sh: quita santo del servidor. Se corre como root.
# Detiene y deshabilita el servicio y borra /opt/santo, /usr/local/bin/santo y la unidad.
# La boveda (/var/lib/santo) y el usuario/grupo se borran solo si se confirma aparte.
set -euo pipefail

USUARIO=santo
GRUPO_USO=santo-uso
HOGAR=/var/lib/santo
DESTINO=/opt/santo
ENLACE_BIN=/usr/local/bin/santo
UNIDAD=santo-agente.service
RUTA_UNIDAD=/etc/systemd/system/$UNIDAD

falla() {
  echo "desinstalar.sh: $*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || falla "hay que correrlo como root."
[ "$#" -eq 0 ] || falla "no lleva argumentos."

# pregunta "texto": 0 si la respuesta es si
pregunta() {
  local r
  read -r -p "$1 [s/N] " r
  case "$r" in
    s | S | si | sí | SI | Sí) return 0 ;;
    *) return 1 ;;
  esac
}

echo "Se va a detener y deshabilitar $UNIDAD y borrar $DESTINO, $ENLACE_BIN y $RUTA_UNIDAD."
pregunta "¿Seguir?" || { echo "Cancelado."; exit 1; }

if [ -f "$RUTA_UNIDAD" ]; then
  systemctl disable --now "$UNIDAD" || true
  rm -f "$RUTA_UNIDAD"
  systemctl daemon-reload
  systemctl reset-failed "$UNIDAD" 2> /dev/null || true
  echo "Servicio detenido y unidad borrada."
else
  echo "No había unidad instalada."
fi

if [ -L "$ENLACE_BIN" ]; then
  rm -f "$ENLACE_BIN"
  echo "Borrado $ENLACE_BIN."
elif [ -e "$ENLACE_BIN" ]; then
  echo "AVISO: $ENLACE_BIN existe y no es un enlace; no se toca."
fi

if [ -d "$DESTINO" ]; then
  rm -rf "$DESTINO"
  echo "Borrado $DESTINO."
fi

echo
if [ -d "$HOGAR" ]; then
  echo "La bóveda está en $HOGAR (con su copia .bak y el registro de usos)."
  echo "Borrarla es irreversible: las credenciales guardadas se pierden."
  if pregunta "¿Borrar $HOGAR?"; then
    rm -rf "$HOGAR"
    echo "Borrado $HOGAR."
  else
    echo "Se conserva $HOGAR."
  fi
fi

echo
if id "$USUARIO" > /dev/null 2>&1 || getent group "$GRUPO_USO" > /dev/null; then
  if pregunta "¿Borrar el usuario $USUARIO y el grupo $GRUPO_USO?"; then
    if id "$USUARIO" > /dev/null 2>&1; then
      userdel "$USUARIO"
      echo "Borrado el usuario $USUARIO."
    fi
    if getent group "$GRUPO_USO" > /dev/null; then
      groupdel "$GRUPO_USO"
      echo "Borrado el grupo $GRUPO_USO."
    fi
  else
    echo "Se conservan el usuario y el grupo."
  fi
fi

if [ -f /etc/cagefs/cagefs.mp ] && grep -qx '/run/santo' /etc/cagefs/cagefs.mp; then
  echo
  echo "Queda la línea /run/santo en /etc/cagefs/cagefs.mp; quítala a mano y corre cagefsctl --remount-all."
fi
echo
echo "Desinstalación terminada."
