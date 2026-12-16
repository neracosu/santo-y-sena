#!/usr/bin/env bash
# instalar.sh: instala santo en el servidor a partir de la carpeta que armo preparar.sh.
# Se corre como root. Es idempotente: se puede repetir (por ejemplo, para actualizar).
# Muestra cada paso y pide confirmacion antes de hacerlo, salvo con --si.
#
# Uso: instalar.sh [--si] <carpeta-de-preparacion>
set -euo pipefail

USUARIO_IA=micuenta
USUARIO=santo
GRUPO_USO=santo-uso
HOGAR=/var/lib/santo
DESTINO=/opt/santo
ENLACE_BIN=/usr/local/bin/santo
UNIDAD=santo-agente.service
RUTA_UNIDAD=/etc/systemd/system/$UNIDAD
SOCKET=/run/santo/agente.sock
DIR_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

falla() {
  echo "instalar.sh: $*" >&2
  exit 1
}

SI=0
STAGING=""
for a in "$@"; do
  case "$a" in
    --si) SI=1 ;;
    -*) falla "opción desconocida: $a" ;;
    *) [ -z "$STAGING" ] || falla "sobra el argumento: $a"; STAGING="$a" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || falla "hay que correrlo como root."
[ -n "$STAGING" ] || falla "uso: instalar.sh [--si] <carpeta-de-preparacion>"
STAGING="$(cd "$STAGING" && pwd)" || falla "no existe la carpeta $STAGING"
[ -f "$STAGING/.santo-staging" ] || falla "$STAGING no es una carpeta de preparación (corre antes preparar.sh)."
for f in nucleo/package.json nucleo/dist/primitivas.js nucleo/node_modules local/package.json local/dist/cli.js local/bin/santo.mjs local/node_modules/@santo-y-sena/nucleo; do
  [ -e "$STAGING/$f" ] || falla "falta $STAGING/$f (corre de nuevo preparar.sh)."
done
[ -f "$DIR_SCRIPT/$UNIDAD" ] || falla "falta $DIR_SCRIPT/$UNIDAD"
id "$USUARIO_IA" > /dev/null 2>&1 || falla "no existe el usuario $USUARIO_IA"

N=0
# paso "descripcion": la muestra y, sin --si, pide confirmacion
paso() {
  N=$((N + 1))
  echo
  echo "== Paso $N: $1"
  if [ "$SI" -eq 0 ]; then
    local r
    read -r -p "¿Hacerlo? [s/N] " r
    case "$r" in
      s | S | si | sí | SI | Sí) ;;
      *) echo "Cancelado por la persona en el paso $N. Lo hecho hasta aquí queda; se puede volver a correr."; exit 1 ;;
    esac
  fi
}

paso "Usuario de sistema '$USUARIO' sin shell de entrada, hogar $HOGAR (700), sin ~/.ssh"
if id "$USUARIO" > /dev/null 2>&1; then
  echo "Ya existe el usuario $USUARIO."
else
  useradd --system --user-group --home-dir "$HOGAR" --no-create-home --shell /usr/sbin/nologin "$USUARIO"
  echo "Creado el usuario $USUARIO."
fi
install -d -o "$USUARIO" -g "$USUARIO" -m 700 "$HOGAR"
if [ -e "$HOGAR/.ssh" ]; then
  echo "AVISO: existe $HOGAR/.ssh y no debería; revísalo a mano (no se borra solo)."
fi

paso "Grupo '$GRUPO_USO' con $USUARIO_IA y $USUARIO como miembros (es lo que deja hablar con el socket)"
if getent group "$GRUPO_USO" > /dev/null; then
  echo "Ya existe el grupo $GRUPO_USO."
else
  groupadd --system "$GRUPO_USO"
  echo "Creado el grupo $GRUPO_USO."
fi
for u in "$USUARIO_IA" "$USUARIO"; do
  if id -nG "$u" | tr ' ' '\n' | grep -qx "$GRUPO_USO"; then
    echo "$u ya está en $GRUPO_USO."
  else
    usermod -a -G "$GRUPO_USO" "$u"
    echo "Agregado $u a $GRUPO_USO."
  fi
done
echo "Nota: las sesiones de $USUARIO_IA ya abiertas no ven el grupo nuevo; hace falta entrar de nuevo por SSH."

paso "Copiar $STAGING a $DESTINO (dueño root, carpetas 755, archivos 644, local/bin/santo.mjs 755)"
install -d -o root -g root -m 755 "$DESTINO"
CAMBIOS="$(rsync -rlt --delete --itemize-changes --exclude=/.santo-staging "$STAGING/" "$DESTINO/")"
chown -R -h root:root "$DESTINO"
find "$DESTINO" -type d -exec chmod 755 {} +
find "$DESTINO" -type f -exec chmod 644 {} +
chmod 755 "$DESTINO/local/bin/santo.mjs"
# ningun enlace puede salir de /opt/santo: apuntaria a algo que root no controla
while IFS= read -r -d '' l; do
  real="$(realpath -m "$l")"
  case "$real" in
    "$DESTINO"/*) ;;
    *) falla "el enlace $l apunta fuera de $DESTINO ($real). Revisa la carpeta de preparación." ;;
  esac
done < <(find "$DESTINO" -type l -print0)
if [ -n "$CAMBIOS" ]; then
  echo "Copiado ($(printf '%s\n' "$CAMBIOS" | wc -l) cambios)."
else
  echo "Sin cambios: $DESTINO ya estaba al día."
fi

paso "Enlace $ENLACE_BIN -> $DESTINO/local/bin/santo.mjs"
ln -sfn "$DESTINO/local/bin/santo.mjs" "$ENLACE_BIN"
ls -l "$ENLACE_BIN"

paso "Instalar $RUTA_UNIDAD, systemctl daemon-reload y enable --now (si ya corría y hubo cambios, se reinicia y la bóveda queda bloqueada)"
CAMBIO_UNIDAD=0
if ! cmp -s "$DIR_SCRIPT/$UNIDAD" "$RUTA_UNIDAD"; then
  install -o root -g root -m 644 "$DIR_SCRIPT/$UNIDAD" "$RUTA_UNIDAD"
  CAMBIO_UNIDAD=1
  echo "Unidad instalada."
else
  echo "La unidad ya estaba al día."
fi
systemctl daemon-reload
if systemctl is-active --quiet "$UNIDAD"; then
  systemctl enable "$UNIDAD"
  if [ -n "$CAMBIOS" ] || [ "$CAMBIO_UNIDAD" -eq 1 ]; then
    systemctl restart "$UNIDAD"
    echo "Reiniciado $UNIDAD (la bóveda quedó bloqueada: hay que desbloquearla de nuevo)."
  else
    echo "$UNIDAD ya estaba activo y sin cambios; no se reinicia."
  fi
else
  systemctl enable --now "$UNIDAD"
fi
systemctl --no-pager --lines=5 status "$UNIDAD" || true

paso "Comprobar como $USUARIO_IA que 'santo estado' responde"
for _ in $(seq 1 20); do
  [ -S "$SOCKET" ] && break
  sleep 0.5
done
ls -ld /run/santo "$SOCKET" 2>/dev/null || true
if runuser -u "$USUARIO_IA" -- "$ENLACE_BIN" estado; then
  echo
  echo "Instalación lista. Prueba también 'santo estado' desde tu propia sesión SSH (sesión nueva)."
  exit 0
fi

echo
echo "'santo estado' falló como $USUARIO_IA."
echo "Si el servicio está activo (systemctl status $UNIDAD) y el socket existe, lo más probable es que"
echo "$USUARIO_IA esté dentro de CageFS y no vea /run/santo. Pasos (NO se ejecutan; hazlos a mano con root):"
echo
echo "  1. Agregar la línea  /run/santo  a /etc/cagefs/cagefs.mp"
echo "       echo '/run/santo' >> /etc/cagefs/cagefs.mp"
echo "  2. Volver a montar las jaulas:"
echo "       cagefsctl --remount-all"
echo "  3. Repetir la comprobación:"
echo "       runuser -u $USUARIO_IA -- $ENLACE_BIN estado"
echo
echo "Diagnóstico: journalctl -u $UNIDAD -n 50 --no-pager"
exit 1
