#!/usr/bin/env bash
# instalar.sh: instala santo en el servidor a partir de la carpeta que armo preparar.sh.
# Se corre como root. Es idempotente: se puede repetir (por ejemplo, para actualizar).
# Muestra cada paso y pide confirmacion antes de hacerlo, salvo con --si.
#
# Este script y la unidad deben ser de root: copiar antes local/instalar/ a una carpeta de
# root (ver LEEME.md). La carpeta de preparacion es de micuenta: se lee como micuenta (tar),
# se arma aparte en /opt/santo.nuevo, se revisa y normaliza, y solo entonces reemplaza
# /opt/santo. Nunca se hace chmod/chown a traves de un enlace.
#
# Uso: instalar.sh [--si] <carpeta-de-preparacion>
set -euo pipefail
umask 022

USUARIO_IA=micuenta
USUARIO=santo
GRUPO_USO=santo-uso
HOGAR=/var/lib/santo
DESTINO=/opt/santo
NUEVO=/opt/santo.nuevo
ANTERIOR=/opt/santo.anterior
ENLACE_BIN=/usr/local/bin/santo
UNIDAD=santo-agente.service
RUTA_UNIDAD=/etc/systemd/system/$UNIDAD
SOCKET=/run/santo/agente.sock
EXEC_START='ExecStart=/usr/bin/node /opt/santo/local/bin/santo.mjs agente'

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

# ---------- comprobaciones previas (no cambian nada) ----------

# la ruta debe ser de root, no un enlace y sin escritura para grupo ni otros
de_root() {
  local m
  [ ! -L "$1" ] || falla "$1 es un enlace; copia local/instalar/ a una carpeta de root (ver LEEME.md)."
  m="$(stat -c '%u %a' -- "$1")"
  [ "${m%% *}" -eq 0 ] && [ $((8#${m##* } & 8#022)) -eq 0 ] ||
    falla "$1 no es de root o lo pueden escribir otros; copia local/instalar/ a una carpeta de root (ver LEEME.md)."
}

DIR_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
de_root "$DIR_SCRIPT"
de_root "$DIR_SCRIPT/$(basename "${BASH_SOURCE[0]}")"
[ -f "$DIR_SCRIPT/$UNIDAD" ] || falla "falta $DIR_SCRIPT/$UNIDAD"
de_root "$DIR_SCRIPT/$UNIDAD"

# la unidad no puede cambiar de usuario ni pedir privilegios
validar_unidad() {
  local f="$1" n
  if grep -qE '\\[[:space:]]*$' "$f"; then falla "la unidad tiene líneas con continuación (\\); no se acepta."; fi
  n="$(grep -cE '^[[:space:]]*User[[:space:]]*=' "$f" || true)"
  [ "$n" -eq 1 ] && grep -qx 'User=santo' "$f" || falla "la unidad debe tener una sola línea User=, y ser User=santo."
  n="$(grep -cE '^[[:space:]]*Group[[:space:]]*=' "$f" || true)"
  [ "$n" -eq 1 ] && grep -qx 'Group=santo' "$f" || falla "la unidad debe tener una sola línea Group=, y ser Group=santo."
  n="$(grep -cE '^[[:space:]]*ExecStart[[:space:]]*=' "$f" || true)"
  [ "$n" -eq 1 ] && grep -qxF "$EXEC_START" "$f" || falla "la unidad debe tener una sola línea ExecStart= y ser: $EXEC_START"
  if grep -nE '^[[:space:]]*Exec[A-Za-z]*[[:space:]]*=[[:space:]]*[-@:+!]*[+!@]' "$f"; then
    falla "la unidad tiene Exec* con prefijo +, ! o @ (privilegios o argv[0] cambiado); no se acepta."
  fi
  if grep -nE '^[[:space:]]*(DynamicUser|AmbientCapabilities|CapabilityBoundingSet|PermissionsStartOnly|RootDirectory|RootImage)[[:space:]]*=' "$f"; then
    falla "la unidad tiene opciones de privilegios o raíz que no corresponden; no se acepta."
  fi
}
validar_unidad "$DIR_SCRIPT/$UNIDAD"

SYS_UID_MAX="$(awk '$1 == "SYS_UID_MAX" { print $2 }' /etc/login.defs 2> /dev/null || true)"
case "$SYS_UID_MAX" in '' | *[!0-9]*) SYS_UID_MAX=999 ;; esac

# un usuario santo existente debe ser el nuestro: de sistema, sin shell, hogar /var/lib/santo
comprobar_usuario() {
  local nombre clave uid gid gecos home shell
  IFS=: read -r nombre clave uid gid gecos home shell <<< "$(getent passwd "$USUARIO")"
  [ "$uid" -gt 0 ] && [ "$uid" -le "$SYS_UID_MAX" ] ||
    falla "el usuario $USUARIO existe con uid $uid (debe ser de sistema, 1..$SYS_UID_MAX). Revísalo a mano."
  [ "$home" = "$HOGAR" ] || falla "el usuario $USUARIO existe con hogar $home (debe ser $HOGAR). Revísalo a mano."
  case "$shell" in
    /usr/sbin/nologin | /bin/false) ;;
    *) falla "el usuario $USUARIO existe con shell $shell (debe ser /usr/sbin/nologin o /bin/false). Revísalo a mano." ;;
  esac
  [ "$(id -gn "$USUARIO")" = "$USUARIO" ] || falla "el grupo principal de $USUARIO no es $USUARIO. Revísalo a mano."
}

# un grupo santo-uso existente solo puede tener a micuenta y santo
comprobar_grupo() {
  local nombre clave gid miembros m primarios
  local -a lista=()
  IFS=: read -r nombre clave gid miembros <<< "$(getent group "$GRUPO_USO")"
  [ "$gid" -gt 0 ] || falla "el grupo $GRUPO_USO tiene gid $gid. Revísalo a mano."
  IFS=, read -r -a lista <<< "$miembros"
  for m in "${lista[@]}"; do
    case "$m" in
      "$USUARIO_IA" | "$USUARIO" | "") ;;
      *) falla "el grupo $GRUPO_USO tiene un miembro inesperado ($m); daría acceso al socket. Revísalo a mano." ;;
    esac
  done
  primarios="$(awk -F: -v g="$gid" '$4 == g { print $1 }' /etc/passwd)"
  [ -z "$primarios" ] || falla "hay usuarios con $GRUPO_USO como grupo principal: $primarios. Revísalo a mano."
}

if id "$USUARIO" > /dev/null 2>&1; then comprobar_usuario; fi
if getent group "$GRUPO_USO" > /dev/null; then comprobar_grupo; fi
id "$USUARIO_IA" > /dev/null 2>&1 || falla "no existe el usuario $USUARIO_IA"

# la carpeta de preparacion: de micuenta (nunca de root); su contenido se revisa despues de copiarlo
[ -d "$STAGING" ] && [ ! -L "$STAGING" ] || falla "no existe la carpeta $STAGING (o es un enlace)."
DUENO="$(stat -c %U -- "$STAGING")"
[ "$DUENO" != root ] || falla "la carpeta de preparación es de root; debe armarla $USUARIO_IA con preparar.sh."
[ "$DUENO" = "$USUARIO_IA" ] || falla "la carpeta de preparación es de $DUENO; se espera $USUARIO_IA."
[ ! -L "$DESTINO" ] || falla "$DESTINO es un enlace; revísalo a mano."
if [ -e "$ANTERIOR" ]; then
  [ -d "$DESTINO" ] || falla "existe $ANTERIOR y no $DESTINO (un cambio quedó a medias): restáuralo a mano."
fi

# lo que se arma en /opt/santo.nuevo se borra al salir, pase lo que pase
trap 'rm -rf -- "$NUEVO"' EXIT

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

# ---------- pasos ----------

paso "Usuario de sistema '$USUARIO' sin shell de entrada, hogar $HOGAR (700), sin ~/.ssh"
if id "$USUARIO" > /dev/null 2>&1; then
  echo "Ya existe el usuario $USUARIO (comprobado: de sistema, sin shell, hogar $HOGAR)."
else
  useradd --system --user-group --home-dir "$HOGAR" --no-create-home --shell /usr/sbin/nologin "$USUARIO"
  echo "Creado el usuario $USUARIO."
fi
comprobar_usuario
[ ! -L "$HOGAR" ] || falla "$HOGAR es un enlace; revísalo a mano."
install -d -o "$USUARIO" -g "$USUARIO" -m 700 "$HOGAR"
if [ -e "$HOGAR/.ssh" ]; then
  echo "AVISO: existe $HOGAR/.ssh y no debería; revísalo a mano (no se borra solo)."
fi

paso "Grupo '$GRUPO_USO' con $USUARIO_IA y $USUARIO como únicos miembros (es lo que deja hablar con el socket)"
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
comprobar_grupo
echo "Nota: las sesiones de $USUARIO_IA ya abiertas no ven el grupo nuevo; hace falta entrar de nuevo por SSH."

paso "Copiar $STAGING a $DESTINO: se lee como $DUENO, se arma en $NUEVO, se revisa (enlaces, tipos), se deja de root (carpetas 755, archivos 644, local/bin/santo.mjs 755) y reemplaza $DESTINO"
rm -rf -- "$NUEVO"
mkdir -m 700 -- "$NUEVO"
# root nunca recorre la carpeta de micuenta: la lee micuenta y root solo desempaca el flujo
runuser -u "$DUENO" -- tar -C "$STAGING" --exclude=./.santo-staging -cf - . |
  tar -C "$NUEVO" --no-same-owner --no-same-permissions -xf -

# 1) solo archivos, carpetas y enlaces (nada de dispositivos, tuberias ni sockets)
raro="$(find "$NUEVO" ! -type f ! -type d ! -type l -print -quit)"
[ -z "$raro" ] || falla "tipo de archivo no permitido en la copia: ${raro#"$NUEVO"/}"
# 2) enlaces solo dentro de node_modules y sin salir de la copia
raro="$(find "$NUEVO" -type l ! -path "$NUEVO/*/node_modules/*" -print -quit)"
[ -z "$raro" ] || falla "enlace fuera de node_modules: ${raro#"$NUEVO"/}"
while IFS= read -r -d '' l; do
  real="$(realpath -m -- "$l")"
  case "$real" in
    "$NUEVO"/*) ;;
    *) falla "el enlace ${l#"$NUEVO"/} apunta fuera de la instalación ($real). Revisa la carpeta de preparación." ;;
  esac
done < <(find "$NUEVO" -type l -print0)
# 3) normalizar (sin seguir enlaces: chown -h, find no los recorre; 644 quita setuid/setgid)
chown -R -h root:root "$NUEVO"
find "$NUEVO" -type d -exec chmod 755 {} +
find "$NUEVO" -type f -exec chmod 644 {} +
find "$NUEVO" -type f -path "$NUEVO/local/bin/santo.mjs" -exec chmod 755 {} +
# 4) lo minimo para que arranque, como archivos regulares
for f in local/bin/santo.mjs local/dist/cli.js local/package.json nucleo/dist/primitivas.js nucleo/package.json; do
  [ -f "$NUEVO/$f" ] && [ ! -L "$NUEVO/$f" ] || falla "falta $f en la copia (corre de nuevo preparar.sh)."
done
[ "$(realpath -m -- "$NUEVO/local/node_modules/@santo-y-sena/nucleo")" = "$NUEVO/nucleo" ] ||
  falla "local/node_modules/@santo-y-sena/nucleo no apunta a nucleo (corre de nuevo preparar.sh)."
# 5) cambiar solo si hay diferencias
CAMBIOS=1
if [ -d "$DESTINO" ] && diff -rq --no-dereference "$NUEVO" "$DESTINO" > /dev/null 2>&1; then
  CAMBIOS=0
fi
if [ "$CAMBIOS" -eq 0 ]; then
  rm -rf -- "$NUEVO"
  echo "Sin cambios: $DESTINO ya estaba al día."
else
  rm -rf -- "$ANTERIOR"
  if [ -e "$DESTINO" ]; then mv -T -- "$DESTINO" "$ANTERIOR"; fi
  if ! mv -T -- "$NUEVO" "$DESTINO"; then
    if [ -e "$ANTERIOR" ]; then mv -T -- "$ANTERIOR" "$DESTINO"; fi
    falla "no se pudo poner $NUEVO en $DESTINO; quedó la versión anterior."
  fi
  rm -rf -- "$ANTERIOR"
  echo "Instalado en $DESTINO."
fi

paso "Enlace $ENLACE_BIN -> $DESTINO/local/bin/santo.mjs"
ln -sfn "$DESTINO/local/bin/santo.mjs" "$ENLACE_BIN"
ls -l "$ENLACE_BIN"

echo
CAMBIO_UNIDAD=0
if [ -f "$RUTA_UNIDAD" ]; then
  if cmp -s "$DIR_SCRIPT/$UNIDAD" "$RUTA_UNIDAD"; then
    echo "La unidad instalada ya es igual a $DIR_SCRIPT/$UNIDAD."
  else
    CAMBIO_UNIDAD=1
    echo "Cambios de la unidad respecto de la instalada:"
    diff -u "$RUTA_UNIDAD" "$DIR_SCRIPT/$UNIDAD" || true
  fi
else
  CAMBIO_UNIDAD=1
  echo "Unidad que se va a instalar ($DIR_SCRIPT/$UNIDAD):"
  cat "$DIR_SCRIPT/$UNIDAD"
fi
paso "Instalar $RUTA_UNIDAD (validada: User=santo, Group=santo, Exec sin + ! @), systemctl daemon-reload y enable --now (si ya corría y hubo cambios, se reinicia y la bóveda queda bloqueada)"
if [ "$CAMBIO_UNIDAD" -eq 1 ]; then
  validar_unidad "$DIR_SCRIPT/$UNIDAD"
  install -o root -g root -m 644 "$DIR_SCRIPT/$UNIDAD" "$RUTA_UNIDAD"
  echo "Unidad instalada."
fi
systemctl daemon-reload
if systemctl is-active --quiet "$UNIDAD"; then
  systemctl enable "$UNIDAD"
  if [ "$CAMBIOS" -eq 1 ] || [ "$CAMBIO_UNIDAD" -eq 1 ]; then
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
ls -ld /run/santo "$SOCKET" 2> /dev/null || true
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
