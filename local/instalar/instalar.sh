#!/usr/bin/env bash
# instalar.sh: instala santo en el servidor a partir de la carpeta que armo preparar.sh.
# Se corre como root. Es idempotente: se puede repetir (por ejemplo, para actualizar).
# Muestra cada paso y pide confirmacion antes de hacerlo, salvo con --si.
#
# Este script debe correr desde una carpeta bajo /root (copiarlo antes, ver LEEME.md). La
# unidad de systemd y el lanzador /usr/local/bin/santo van fijos aqui dentro (unidad_fijada,
# lanzador_fijado); santo-agente.service y lanzador-santo.sh en el repo son solo las copias de
# referencia y una prueba de vitest exige que sean identicas. La carpeta de preparacion es de micuenta: se lee como micuenta (tar),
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
LANZADOR=/usr/local/bin/santo
UNIDAD=santo-agente.service
RUTA_UNIDAD=/etc/systemd/system/$UNIDAD
SOCKET=/run/santo/agente.sock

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
  [ ! -L "$1" ] || falla "$1 es un enlace; copia instalar.sh a /root/santo-instalar (ver LEEME.md)."
  m="$(stat -c '%u %a' -- "$1")"
  [ "${m%% *}" -eq 0 ] && [ $((8#${m##* } & 8#022)) -eq 0 ] ||
    falla "$1 no es de root o lo pueden escribir otros; copia instalar.sh a /root/santo-instalar (ver LEEME.md)."
}

# el script corre desde /root/...: el y cada carpeta hasta / son de root y nadie mas los escribe
DIR_SCRIPT="$(realpath -e -- "$(dirname "${BASH_SOURCE[0]}")")"
case "$DIR_SCRIPT/" in
  /root/*) ;;
  *) falla "instalar.sh debe correr desde una carpeta bajo /root (está en $DIR_SCRIPT); ver LEEME.md." ;;
esac
de_root "$DIR_SCRIPT/$(basename "${BASH_SOURCE[0]}")"
d="$DIR_SCRIPT"
while :; do
  de_root "$d"
  [ "$d" != / ] || break
  d="$(dirname "$d")"
done

# la unidad de systemd, fija: nunca se lee de un archivo
unidad_fijada() {
  cat << 'UNIDAD'
# Servicio de santo: guarda la boveda y ejecuta los usos como el usuario santo.
# instalar.sh lleva este mismo texto fijo (heredoc UNIDAD) y lo escribe en /etc/systemd/system/;
# este archivo es la copia de referencia (una prueba exige que sean identicos). No es PM2.
[Unit]
Description=Santo y Sena: agente de credenciales (nivel Blindado)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=santo
Group=santo
# santo-uso: el agente pasa el socket a ese grupo (chgrp) y para eso debe pertenecer a el
SupplementaryGroups=santo-uso
Environment=HOME=/var/lib/santo
Environment=SANTO_ESTADO=/var/lib/santo SANTO_SOCKET=/run/santo/agente.sock
# /usr/bin/node existe en este servidor (enlace a nsolid)
ExecStart=/usr/bin/node /opt/santo/local/bin/santo.mjs agente
Restart=on-failure
RestartSec=5

RuntimeDirectory=santo
# 0755: systemd vuelve a dejar /run/santo en santo:santo antes de cada Exec*, asi que un chgrp no
# dura. La puerta es el socket (el agente lo deja 0660 santo:santo-uso; conectar exige escritura).
RuntimeDirectoryMode=0755
StateDirectory=santo
StateDirectoryMode=0700
ReadWritePaths=/var/lib/santo
UMask=0007
LimitCORE=0

# Endurecimiento. Sin PrivateDevices: /dev/shm debe quedar escribible (credencial de mysqldump
# por archivo anonimo). Sin MemoryDenyWriteExecute: el JIT de Node necesita W+X. Sin ProcSubset=pid:
# Node, ssh y mysqldump leen /proc/meminfo, /proc/stat, /proc/cpuinfo y /proc/filesystems.
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
RestrictSUIDSGID=yes
RestrictNamespaces=yes
RestrictRealtime=yes
LockPersonality=yes
CapabilityBoundingSet=
AmbientCapabilities=
# AF_NETLINK: getaddrinfo (Node y ssh) lo usa para resolver nombres con AI_ADDRCONFIG
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
SystemCallArchitectures=native
# @system-service ya trae @process y @network-io; pkey_* lo pide V8 al arrancar. Lo que quede
# fuera falla con EPERM en vez de matar el proceso.
SystemCallFilter=@system-service pkey_alloc pkey_free pkey_mprotect
SystemCallErrorNumber=EPERM

[Install]
WantedBy=multi-user.target
UNIDAD
}

# el lanzador /usr/local/bin/santo, fijo: limpia el entorno antes de llamar a node (I2)
lanzador_fijado() {
  cat << 'LANZADOR'
#!/bin/sh
# santo: lanzador fijo de root. instalar.sh lleva este mismo texto (heredoc LANZADOR) y lo instala
# como /usr/local/bin/santo (root:root 755); este archivo es la copia de referencia (una prueba exige
# que sean identicos). env -i limpia el entorno y node va por ruta absoluta: ni PATH, ni NODE_OPTIONS,
# ni SANTO_SOCKET puestos en el perfil de micuenta llegan al programa.
exec /usr/bin/env -i PATH=/usr/bin:/bin HOME="$HOME" LANG=C.UTF-8 TERM="${TERM:-dumb}" /usr/bin/node /opt/santo/local/bin/santo.mjs "$@"
LANZADOR
}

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
# lo lee el dueno, no root: la marca de preparar.sh y las dependencias ya instaladas
for f in -f:.santo-staging -d:nucleo/node_modules -d:local/node_modules -f:nucleo/dist/primitivas.js -f:local/dist/cli.js -f:local/bin/santo.mjs; do
  runuser -u "$DUENO" -- test "${f%%:*}" "$STAGING/${f#*:}" ||
    falla "falta $STAGING/${f#*:}: no es una carpeta de preparación completa (corre de nuevo preparar.sh)."
done
[ ! -L "$DESTINO" ] || falla "$DESTINO es un enlace; revísalo a mano."
if [ -e "$ANTERIOR" ]; then
  [ -d "$DESTINO" ] || falla "existe $ANTERIOR y no $DESTINO (un cambio quedó a medias): restáuralo a mano."
fi

# lo que se arma en /opt/santo.nuevo y los temporales se borran al salir, pase lo que pase
TMP_UNIDAD=""
TMP_LANZADOR=""
trap 'rm -rf -- "$NUEVO"; [ -z "$TMP_UNIDAD" ] || rm -f -- "$TMP_UNIDAD"; [ -z "$TMP_LANZADOR" ] || rm -f -- "$TMP_LANZADOR"' EXIT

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
  # un salto de linea en el nombre o el destino saltaria el recorrido de abajo (que va por lineas)
  case "$l" in *$'\n'*) falla "hay un enlace con un salto de línea en el nombre. Revisa la carpeta de preparación." ;; esac
  # la x evita que $(...) se coma los saltos de linea del final del destino
  destino="$(readlink -- "$l"; printf x)"
  destino="${destino%x}"
  destino="${destino%$'\n'}"
  case "$destino" in
    *$'\n'*) falla "el enlace ${l#"$NUEVO"/} tiene un salto de línea en el destino. Revisa la carpeta de preparación." ;;
    /*) falla "el enlace ${l#"$NUEVO"/} es absoluto ($destino); npm no hace esos. Revisa la carpeta de preparación." ;;
  esac
  # como texto, relativo a la raiz de la copia: los '..' van solo al principio del destino (como
  # los hace npm; asi no se sube a traves de otro enlace) y no suben por encima de la raiz (ni
  # para volver a entrar: al mover la copia a /opt/santo el nombre de la raiz cambia)
  pila=0
  IFS=/ read -r -a partes <<< "$(dirname -- "${l#"$NUEVO"/}")"
  for c in "${partes[@]}"; do
    case "$c" in '' | .) ;; *) pila=$((pila + 1)) ;; esac
  done
  bajando=0
  IFS=/ read -r -a partes <<< "$destino"
  for c in "${partes[@]}"; do
    case "$c" in
      '' | .) ;;
      ..)
        pila=$((pila - 1))
        [ "$bajando" -eq 0 ] && [ "$pila" -ge 0 ] ||
          falla "el enlace ${l#"$NUEVO"/} ($destino) sale de la instalación o sube después de bajar. Revisa la carpeta de preparación."
        ;;
      *) pila=$((pila + 1)); bajando=1 ;;
    esac
  done
  real="$(realpath -m -- "$l")"
  case "$real" in
    "$NUEVO"/*) ;;
    *) falla "el enlace ${l#"$NUEVO"/} ($destino) sale de la instalación. Revisa la carpeta de preparación." ;;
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

echo
if [ -f "$LANZADOR" ] && [ ! -L "$LANZADOR" ] && lanzador_fijado | cmp -s - "$LANZADOR"; then
  CAMBIO_LANZADOR=0
  echo "El lanzador $LANZADOR ya es igual al de este instalador."
else
  CAMBIO_LANZADOR=1
  echo "Lanzador que se va a instalar en $LANZADOR (reemplaza lo que haya, también un enlace):"
  lanzador_fijado
fi
paso "Lanzador $LANZADOR (root, 755): limpia el entorno y corre /usr/bin/node $DESTINO/local/bin/santo.mjs"
if [ "$CAMBIO_LANZADOR" -eq 1 ]; then
  [ ! -d "$LANZADOR" ] || falla "$LANZADOR es una carpeta; revísalo a mano."
  TMP_LANZADOR="$(mktemp "$(dirname "$LANZADOR")/.santo.XXXXXX")"
  lanzador_fijado > "$TMP_LANZADOR"
  chown root:root "$TMP_LANZADOR"
  chmod 755 "$TMP_LANZADOR"
  # rename: reemplaza tambien el enlace de instalaciones anteriores, sin seguirlo
  mv -T -f -- "$TMP_LANZADOR" "$LANZADOR"
  TMP_LANZADOR=""
  echo "Lanzador instalado."
fi
ls -l "$LANZADOR"

echo
CAMBIO_UNIDAD=0
if [ -f "$RUTA_UNIDAD" ]; then
  if unidad_fijada | cmp -s - "$RUTA_UNIDAD"; then
    echo "La unidad instalada ya es igual a la de este instalador."
  else
    CAMBIO_UNIDAD=1
    echo "Cambios de la unidad respecto de la instalada:"
    diff -u "$RUTA_UNIDAD" <(unidad_fijada) || true
  fi
else
  CAMBIO_UNIDAD=1
  echo "Unidad que se va a instalar:"
  unidad_fijada
fi
paso "Instalar $RUTA_UNIDAD (la que va fija en este instalador), systemctl daemon-reload y enable --now (si ya corría y hubo cambios, se reinicia y la bóveda queda bloqueada)"
if [ "$CAMBIO_UNIDAD" -eq 1 ]; then
  TMP_UNIDAD="$(mktemp)"
  unidad_fijada > "$TMP_UNIDAD"
  install -o root -g root -m 644 "$TMP_UNIDAD" "$RUTA_UNIDAD"
  rm -f -- "$TMP_UNIDAD"
  TMP_UNIDAD=""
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
if runuser -u "$USUARIO_IA" -- "$LANZADOR" estado; then
  echo
  echo "Instalación lista."
  if [ ! -e "$HOGAR/boveda.syb" ]; then
    echo
    echo "AHORA, antes que nada: entra por SSH en una sesión nueva y crea la bóveda con"
    echo "  $LANZADOR iniciar"
    echo "Mientras no exista, cualquier programa de $USUARIO_IA (la IA o un sitio) podría crearla"
    echo "primero con su propia frase. 'santo estado' muestra cuándo se creó: si no fuiste tú, avisa"
    echo "y bórrala como root ($HOGAR/boveda.syb) antes de guardar credenciales."
  else
    echo "Prueba también '$LANZADOR estado' desde tu propia sesión SSH (sesión nueva)."
  fi
  exit 0
fi

echo
echo "'santo estado' falló como $USUARIO_IA."
echo "Dueño, grupo y modo de lo que debería ver $USUARIO_IA (primero esto):"
stat -c '  %U:%G %a  %n' /run/santo "$SOCKET" 2> /dev/null || echo "  /run/santo o el socket no existen: revisa systemctl status $UNIDAD"
echo "Si el servicio está activo (systemctl status $UNIDAD) y el socket existe, revisa que el grupo y el"
echo "modo dejen entrar a $USUARIO_IA."
CAGEFS=/usr/sbin/cagefsctl
if [ -x "$CAGEFS" ] && "$CAGEFS" --user-status "$USUARIO_IA" 2> /dev/null | grep -qi 'enabled'; then
  echo
  echo "$USUARIO_IA está dentro de CageFS y quizá no vea /run/santo. Pasos (NO se ejecutan; hazlos a mano con root):"
  echo
  echo "  1. Agregar la línea  /run/santo  a /etc/cagefs/cagefs.mp"
  echo "       echo '/run/santo' >> /etc/cagefs/cagefs.mp"
  echo "  2. Volver a montar las jaulas:"
  echo "       cagefsctl --remount-all"
  echo "  3. Repetir la comprobación:"
  echo "       runuser -u $USUARIO_IA -- $LANZADOR estado"
fi
echo
echo "Diagnóstico: journalctl -u $UNIDAD -n 50 --no-pager"
exit 1
