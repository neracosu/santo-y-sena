#!/usr/bin/env bash
# instalar.sh: instala santo en el servidor a partir de la carpeta que armo preparar.sh.
# Se corre como root. Es idempotente: se puede repetir (por ejemplo, para actualizar).
# Muestra cada paso y pide confirmacion antes de hacerlo, salvo con --si.
#
# Este script debe correr desde una carpeta bajo /root (copiarlo antes, ver LEEME.md). La
# unidades de systemd y el lanzador /usr/local/bin/santo van fijos aqui dentro (unidad_fijada,
# unidad_relevo_fijada, lanzador_fijado); santo-agente.service, relevo/instalar/santo-relevo.service
# y lanzador-santo.sh en el repo son solo las copias de referencia y una prueba de vitest exige que sean identicas. La carpeta de preparacion es de micuenta: se lee como micuenta (tar),
# se arma aparte en /opt/santo.nuevo, se revisa y normaliza, y solo entonces reemplaza
# /opt/santo. Nunca se hace chmod/chown a traves de un enlace.
#
# Uso: instalar.sh [--si] [--puerta <dominio> [--propias <ips>]] <carpeta-de-preparacion>
#   --puerta <dominio>  ademas instala la puerta (santo-puerta.service, Chromium en /opt/santo/chromium) y
#                       apunta el relevo a https://<dominio>. Sin esta opcion el script hace lo de siempre y nada mas.
#   --propias <ips>     IP publicas propias de este servidor, separadas por comas (PUERTA_PROPIAS); hace falta
#                       si el servidor esta tras NAT (ver puerta/instalar/LEEME.md). Solo con --puerta.
# Apache, DNS y el certificado de la puerta NO los toca este script (ver puerta/instalar/LEEME.md).
set -euo pipefail
umask 022

# el usuario normal del servidor (el de la IA y los sitios; en cPanel, el de la cuenta). Se pasa por el
# entorno y no va escrito aqui: SANTO_USUARIO_IA=<usuario> instalar.sh ...
USUARIO_IA="${SANTO_USUARIO_IA:-}"
case "$USUARIO_IA" in
  '' | root | santo | santo-* | *[!a-z0-9_-]*)
    echo "Falta decir cuál es el usuario normal del servidor (el de la IA): SANTO_USUARIO_IA=<usuario> $0 ... No puede ser root ni un usuario de santo." >&2
    exit 1
    ;;
esac
USUARIO=santo
GRUPO_USO=santo-uso
HOGAR=/var/lib/santo
DESTINO=/opt/santo
NUEVO=/opt/santo.nuevo
ANTERIOR=/opt/santo.anterior
# existe mientras falte reiniciar lo que usa la version nueva: si la instalacion se corta, la proxima lo retoma
PENDIENTE=/opt/santo.reiniciar-agente
LANZADOR=/usr/local/bin/santo
UNIDAD=santo-agente.service
RUTA_UNIDAD=/etc/systemd/system/$UNIDAD
SOCKET=/run/santo/agente.sock

# el relevo (fase 1b): usuario propio, sin acceso a la boveda del agente
USUARIO_RELEVO=santo-relevo
HOGAR_RELEVO=/var/lib/santo-relevo
UNIDAD_RELEVO=santo-relevo.service
RUTA_UNIDAD_RELEVO=/etc/systemd/system/$UNIDAD_RELEVO
VAPID=$HOGAR_RELEVO/vapid.json
# secreto que Apache manda en X-Santo-Proxy: sin el, el relevo no le cree el X-Forwarded-For a un proceso local
PROXY_SECRETO=$HOGAR_RELEVO/proxy.secreto
URL_RELEVO=http://127.0.0.1:3050
# el codigo con el que el relevo admite al agente: el agente lo lee y lo borra cuando queda admitido
ALTA=$HOGAR/alta.codigo

# la puerta (solo con --puerta <dominio>): usuario propio, estado propio y Chromium dentro de /opt/santo
USUARIO_PUERTA=santo-puerta
GRUPO_PUERTA=santo-puerta
HOGAR_PUERTA=/var/lib/santo-puerta
UNIDAD_PUERTA=santo-puerta.service
RUTA_UNIDAD_PUERTA=/etc/systemd/system/$UNIDAD_PUERTA
SOCKET_PUERTA=/run/santo/puerta.sock
URL_PUERTA=http://127.0.0.1:3060
CHROMIUM_VERSION=chromium-1243
CHROMIUM_DESTINO=/opt/santo/chromium
CHROMIUM_NUEVO=/opt/santo-chromium.nuevo
PUERTA_DOMINIO=""
PUERTA_PROPIAS=""
PUERTA_BIEN=1

falla() {
  echo "instalar.sh: $*" >&2
  exit 1
}

# un dominio de la puerta: minusculas, digitos, guiones y puntos (nada de /, espacios ni caracteres de shell)
dominio_valido() {
  local re='^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
  [ "${#1}" -le 253 ] && [[ "$1" =~ $re ]] && [[ "${1##*.}" =~ ^[a-z]{2,}$ ]]
}

SI=0
STAGING=""
while [ "$#" -gt 0 ]; do
  a="$1"
  case "$a" in
    --si) SI=1 ;;
    --puerta)
      [ "$#" -ge 2 ] || falla "--puerta necesita el dominio de la puerta."
      [ -z "$PUERTA_DOMINIO" ] || falla "--puerta se indica una sola vez."
      PUERTA_DOMINIO="$2"
      shift
      ;;
    --propias)
      [ "$#" -ge 2 ] || falla "--propias necesita una lista de IP separadas por comas."
      PUERTA_PROPIAS="$2"
      shift
      ;;
    -*) falla "opción desconocida: $a" ;;
    *) [ -z "$STAGING" ] || falla "sobra el argumento: $a"; STAGING="$a" ;;
  esac
  shift
done

[ "$(id -u)" -eq 0 ] || falla "hay que correrlo como root."
[ -n "$STAGING" ] || falla "uso: instalar.sh [--si] [--puerta <dominio> [--propias <ips>]] <carpeta-de-preparacion>"
[ -z "$PUERTA_PROPIAS" ] || [ -n "$PUERTA_DOMINIO" ] || falla "--propias solo se usa junto con --puerta."
if [ -n "$PUERTA_DOMINIO" ]; then
  dominio_valido "$PUERTA_DOMINIO" ||
    falla "el dominio de la puerta no es válido: minúsculas, dígitos, guiones y puntos, con terminación de letras y sin esquema, ruta ni puerto."
  # lista de IP (v4 o v6) separadas por comas; la puerta las revisa de nuevo al arrancar
  if [ -n "$PUERTA_PROPIAS" ]; then
    [[ "$PUERTA_PROPIAS" =~ ^[0-9a-fA-F:.]+(,[0-9a-fA-F:.]+)*$ ]] ||
      falla "--propias debe ser una lista de direcciones IP separadas por comas (solo dígitos, a-f, ':' y '.')."
  fi
fi

# GUARDA-PUERTA-INICIO
# Actualizar sin --puerta cuando la puerta ya esta instalada dejaria al agente sin el grupo de su socket
# (el agente no arranca si el grupo santo-puerta existe y el no pertenece a el), borraria /opt/santo/puerta y
# /opt/santo/chromium y quitaria RELEVO_PUERTA en silencio. Se niega antes de cambiar nada.
# desinstalar.sh quita TODO Santo y Sena (no hay como quitar solo la puerta); si alli se dijo que no a borrar el
# usuario y el grupo santo-puerta, queda el grupo sin la unidad: el mensaje da las dos salidas.
if [ -z "$PUERTA_DOMINIO" ] && [ ! -e "$RUTA_UNIDAD_PUERTA" ] && getent group "$GRUPO_PUERTA" > /dev/null; then
  falla "existe el grupo $GRUPO_PUERTA pero no $UNIDAD_PUERTA (queda de una desinstalación que no borró el usuario y el grupo). Dos salidas: repetir con --puerta <dominio> (y --propias <ips> si hace falta) para instalar también la puerta, o, si no la quieres, borrar el usuario y el grupo (userdel $USUARIO_PUERTA; groupdel $GRUPO_PUERTA) y repetir sin --puerta. No se cambió nada."
fi
if [ -z "$PUERTA_DOMINIO" ] && { [ -e "$RUTA_UNIDAD_PUERTA" ] || getent group "$GRUPO_PUERTA" > /dev/null; }; then
  falla "la puerta ya está instalada (existe $UNIDAD_PUERTA o el grupo $GRUPO_PUERTA): para actualizar, repite con --puerta <dominio> (y --propias <ips> si se usó). Sin --puerta se niega a seguir para no dejar al agente sin el grupo de su socket ni borrar /opt/santo/puerta y /opt/santo/chromium. No hay forma de quitar solo la puerta: desinstalar.sh quita TODO Santo y Seña (agente, relevo, puerta y /opt/santo). No se cambió nada."
fi
# GUARDA-PUERTA-FIN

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
unidad_base() {
  cat << 'UNIDAD'
# Servicio de santo: guarda la boveda y ejecuta los usos como el usuario santo.
# instalar.sh lleva este mismo texto fijo (heredoc UNIDAD) y lo escribe en /etc/systemd/system/;
# este archivo es la copia de referencia (una prueba exige que sean identicos). No es PM2.
[Unit]
Description=Santo y Sena: agente de credenciales (nivel Blindado)
After=network-online.target
Wants=network-online.target

[Service]
# tope de memoria: una salida enorme que nadie lee no debe agotar la memoria del servidor
MemoryMax=1G
Type=simple
User=santo
Group=santo
# santo-uso: el agente pasa el socket a ese grupo (chgrp) y para eso debe pertenecer a el
SupplementaryGroups=santo-uso
Environment=HOME=/var/lib/santo
Environment=SANTO_ESTADO=/var/lib/santo SANTO_SOCKET=/run/santo/agente.sock
# node va por su ruta absoluta; puede ser un enlace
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

# con --puerta el agente tambien pertenece a santo-puerta (para dejar el socket de la puerta en ese grupo);
# sin --puerta sale tal cual el heredoc
unidad_fijada() {
  if [ -n "$PUERTA_DOMINIO" ]; then
    unidad_base | sed 's/^SupplementaryGroups=santo-uso$/SupplementaryGroups=santo-uso santo-puerta/'
  else
    unidad_base
  fi
}

# la unidad del relevo, fija: nunca se lee de un archivo
unidad_relevo_base() {
  cat << 'UNIDAD_RELEVO'
# Servicio del relevo de Santo y Sena: buzones cifrados y aviso push entre el agente y el telefono.
# instalar.sh lleva este mismo texto fijo (heredoc UNIDAD_RELEVO) y lo escribe en /etc/systemd/system/;
# este archivo es la copia de referencia (una prueba exige que sean identicos). No es PM2.
# Escucha solo en 127.0.0.1:3050; Apache lo expone en https://app.santoysena.app (un include de root, no un .htaccess).
[Unit]
Description=Santo y Sena: relevo de aprobaciones (buzones y Web Push)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=santo-relevo
Group=santo-relevo
Environment=HOME=/var/lib/santo-relevo NODE_ENV=production
Environment=RELEVO_DATOS=/var/lib/santo-relevo/buzones.json RELEVO_VAPID=/var/lib/santo-relevo/vapid.json RELEVO_PWA=/opt/santo/pwa/dist RELEVO_PROXY=/var/lib/santo-relevo/proxy.secreto
# node va por su ruta absoluta; puede ser un enlace
ExecStart=/usr/bin/node /opt/santo/relevo/bin/relevo.mjs
Restart=on-failure
RestartSec=5

StateDirectory=santo-relevo
StateDirectoryMode=0700
ReadWritePaths=/var/lib/santo-relevo
UMask=0077
LimitCORE=0

# Mismo endurecimiento que santo-agente.service. Sin MemoryDenyWriteExecute (el JIT de Node necesita
# W+X) ni ProcSubset=pid (Node lee /proc/meminfo y otros). Sin AF_UNIX: el relevo no abre sockets de
# archivo; sale a internet solo por https para el aviso Web Push.
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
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
# AF_NETLINK: getaddrinfo de Node lo usa para resolver nombres con AI_ADDRCONFIG
RestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK
SystemCallArchitectures=native
# @system-service ya trae @process y @network-io; pkey_* lo pide V8 al arrancar. Lo que quede
# fuera falla con EPERM en vez de matar el proceso.
SystemCallFilter=@system-service pkey_alloc pkey_free pkey_mprotect
SystemCallErrorNumber=EPERM

[Install]
WantedBy=multi-user.target
UNIDAD_RELEVO
}

# con --puerta el relevo sabe a que origen https apuntar la app (origen exacto: sin :443, sin ruta, en minusculas)
unidad_relevo_fijada() {
  if [ -n "$PUERTA_DOMINIO" ]; then
    unidad_relevo_base | sed "/^Environment=RELEVO_DATOS=/a Environment=RELEVO_PUERTA=https://$PUERTA_DOMINIO"
  else
    unidad_relevo_base
  fi
}

# la unidad de la puerta, fija: nunca se lee de un archivo. El dominio (y --propias) se agregan ya validados.
if [ -n "$PUERTA_DOMINIO" ]; then
  unidad_puerta_base() {
    cat << 'UNIDAD_PUERTA'
# Servicio de la puerta de Santo y Sena: proxy inverso que deja usar un sistema web sin que la clave ni la
# cookie de sesion real lleguen al navegador. Corre como santo-puerta, sin acceso a la boveda del agente.
# instalar.sh lleva este mismo texto fijo (heredoc UNIDAD_PUERTA) y lo escribe en /etc/systemd/system/;
# este archivo es la copia de referencia (una prueba exige que sean identicos). No es PM2.
# PUERTA_DOMINIO (y PUERTA_PROPIAS, si se pasa --propias) NO estan aqui: instalar.sh --puerta <dominio> las
# agrega ya validadas justo despues de la linea de PUERTA_CHROMIUM.
# Escucha solo en 127.0.0.1:3060; Apache lo expone en el dominio de la puerta y en sus subdominios.
[Unit]
Description=Santo y Sena: puerta (proxy de entrada a sistemas web)
After=network-online.target santo-agente.service
Wants=network-online.target

[Service]
Type=simple
User=santo-puerta
Group=santo-puerta
# santo-puerta: el agente deja /run/santo/puerta.sock en santo:santo-puerta (0660); conectar exige ese grupo
SupplementaryGroups=santo-puerta
Environment=HOME=/var/lib/santo-puerta NODE_ENV=production
Environment=PUERTA_PUERTO=3060 PUERTA_SOCKET=/run/santo/puerta.sock PUERTA_ESTADO=/var/lib/santo-puerta
Environment=PUERTA_CHROMIUM=/opt/santo/chromium/chrome-linux64/chrome PUERTA_SANDBOX=1
# node va por su ruta absoluta; puede ser un enlace
ExecStart=/usr/bin/node /opt/santo/puerta/bin/puerta.mjs
Restart=on-failure
RestartSec=5

StateDirectory=santo-puerta
StateDirectoryMode=0700
ReadWritePaths=/var/lib/santo-puerta
UMask=0077
LimitCORE=0
# Chromium y las entradas en cola no deben poder tumbar el servidor.
MemoryMax=1G
TasksMax=256

# Mismo endurecimiento que santo-relevo.service, mas AF_UNIX (el socket de la puerta del agente). SIN
# RestrictNamespaces=yes: el sandbox de Chromium necesita espacios de nombres de usuario. Sin
# MemoryDenyWriteExecute (el JIT de Node y Chromium necesitan W+X) ni ProcSubset=pid (Node lee /proc/meminfo).
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
RestrictSUIDSGID=yes
RestrictRealtime=yes
LockPersonality=yes
CapabilityBoundingSet=
AmbientCapabilities=
# AF_UNIX: el socket del agente. AF_NETLINK: getaddrinfo de Node lo usa para resolver nombres
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
SystemCallArchitectures=native
# @system-service ya trae @process y @network-io; pkey_* lo pide V8 al arrancar. Lo que quede
# fuera falla con EPERM en vez de matar el proceso.
SystemCallFilter=@system-service pkey_alloc pkey_free pkey_mprotect
# El sandbox de Chromium hace chroot a una carpeta vacia y carga su filtro con seccomp. Segun
# systemd-analyze syscall-filter (systemd 249), chroot solo esta en @mount y @privileged, y seccomp solo
# en @known: se dejan pasar esas dos por nombre, sin ningun grupo entero. No probado en el servidor real.
SystemCallFilter=chroot seccomp
SystemCallErrorNumber=EPERM

[Install]
WantedBy=multi-user.target
UNIDAD_PUERTA
}

  unidad_puerta_fijada() {
    unidad_puerta_base | awk -v d="$PUERTA_DOMINIO" -v p="$PUERTA_PROPIAS" '
      { print }
      /^Environment=PUERTA_CHROMIUM=/ {
        print "Environment=PUERTA_DOMINIO=" d
        if (p != "") print "Environment=PUERTA_PROPIAS=" p
      }'
  }
fi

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

# un usuario existente (santo o santo-relevo) debe ser el nuestro: de sistema, sin shell, con su hogar
# comprobar_usuario <nombre> <hogar>
comprobar_usuario() {
  local u="$1" h="$2" nombre clave uid gid gecos home shell
  IFS=: read -r nombre clave uid gid gecos home shell <<< "$(getent passwd "$u")"
  [ "$uid" -gt 0 ] && [ "$uid" -le "$SYS_UID_MAX" ] ||
    falla "el usuario $u existe con uid $uid (debe ser de sistema, 1..$SYS_UID_MAX). Revísalo a mano."
  [ "$home" = "$h" ] || falla "el usuario $u existe con hogar $home (debe ser $h). Revísalo a mano."
  case "$shell" in
    /usr/sbin/nologin | /bin/false) ;;
    *) falla "el usuario $u existe con shell $shell (debe ser /usr/sbin/nologin o /bin/false). Revísalo a mano." ;;
  esac
  [ "$(id -gn "$u")" = "$u" ] || falla "el grupo principal de $u no es $u. Revísalo a mano."
}

# un grupo existente (santo-uso o santo-puerta) solo puede tener como miembros a los usuarios indicados
# comprobar_grupo <grupo> <usuario que lo tiene de grupo principal (o "")> <miembros permitidos...>
comprobar_grupo() {
  local g="$1" principal="$2" nombre clave gid miembros m p permitido primarios
  local -a lista=()
  shift 2
  IFS=: read -r nombre clave gid miembros <<< "$(getent group "$g")"
  [ "$gid" -gt 0 ] || falla "el grupo $g tiene gid $gid. Revísalo a mano."
  IFS=, read -r -a lista <<< "$miembros"
  for m in "${lista[@]}"; do
    [ -n "$m" ] || continue
    permitido=0
    for p in "$@"; do
      if [ "$m" = "$p" ]; then permitido=1; fi
    done
    [ "$permitido" -eq 1 ] || falla "el grupo $g tiene un miembro inesperado ($m); daría acceso al socket. Revísalo a mano."
  done
  primarios="$(awk -F: -v g="$gid" '$4 == g { print $1 }' /etc/passwd)"
  if [ -n "$principal" ]; then primarios="$(printf '%s\n' "$primarios" | grep -vx "$principal" || true)"; fi
  [ -z "$primarios" ] || falla "hay usuarios con $g como grupo principal: $primarios. Revísalo a mano."
}

if id "$USUARIO" > /dev/null 2>&1; then comprobar_usuario "$USUARIO" "$HOGAR"; fi
if id "$USUARIO_RELEVO" > /dev/null 2>&1; then comprobar_usuario "$USUARIO_RELEVO" "$HOGAR_RELEVO"; fi
if getent group "$GRUPO_USO" > /dev/null; then comprobar_grupo "$GRUPO_USO" "" "$USUARIO_IA" "$USUARIO"; fi
if [ -n "$PUERTA_DOMINIO" ]; then
  if id "$USUARIO_PUERTA" > /dev/null 2>&1; then comprobar_usuario "$USUARIO_PUERTA" "$HOGAR_PUERTA"; fi
  # miembros exactos: santo y santo-puerta; micuenta nunca
  if getent group "$GRUPO_PUERTA" > /dev/null; then comprobar_grupo "$GRUPO_PUERTA" "$USUARIO_PUERTA" "$USUARIO" "$USUARIO_PUERTA"; fi
fi
id "$USUARIO_IA" > /dev/null 2>&1 || falla "no existe el usuario $USUARIO_IA"
# los dos secretos del relevo que ya existan se revisan antes de tocar nada, no a mitad de la instalacion
for f in "$VAPID" "$PROXY_SECRETO"; do
  if [ -e "$f" ] || [ -L "$f" ]; then
    [ ! -L "$f" ] && [ -f "$f" ] && [ "$(stat -c '%U %a' -- "$f")" = "$USUARIO_RELEVO 600" ] ||
      falla "$f debe ser un archivo de $USUARIO_RELEVO con modo 600 (es $(stat -c '%U %a' -- "$f")). Revísalo a mano y vuelve a correr este instalador. No se cambió nada."
  fi
done

# la carpeta de preparacion: de micuenta (nunca de root); su contenido se revisa despues de copiarlo
[ -d "$STAGING" ] && [ ! -L "$STAGING" ] || falla "no existe la carpeta $STAGING (o es un enlace)."
DUENO="$(stat -c %U -- "$STAGING")"
[ "$DUENO" != root ] || falla "la carpeta de preparación es de root; debe armarla $USUARIO_IA con preparar.sh."
[ "$DUENO" = "$USUARIO_IA" ] || falla "la carpeta de preparación es de $DUENO; se espera $USUARIO_IA."
# lo lee el dueno, no root: la marca de preparar.sh y las dependencias ya instaladas
for f in -f:.santo-staging -d:nucleo/node_modules -d:local/node_modules -f:nucleo/dist/primitivas.js -f:nucleo/dist/buzon.js -f:local/dist/cli.js -f:local/bin/santo.mjs -f:librerias/LEEME.md -f:librerias/php/Secreto.php -f:librerias/node/secreto.mjs -f:librerias/node/secreto.d.mts -d:relevo/node_modules -f:relevo/dist/servidor.js -f:relevo/dist/push.js -f:relevo/dist/operador.js -f:relevo/bin/relevo.mjs -f:relevo/bin/archivos.mjs -f:relevo/bin/altas.mjs -f:relevo/dist/altas.js -f:pwa/dist/index.html -f:pwa/dist/app.js -f:pwa/dist/sw.js -f:pwa/dist/recibir.html -f:pwa/dist/recibir.js; do
  runuser -u "$DUENO" -- test "${f%%:*}" "$STAGING/${f#*:}" ||
    falla "falta $STAGING/${f#*:}: no es una carpeta de preparación completa (corre de nuevo preparar.sh)."
done
if [ -n "$PUERTA_DOMINIO" ]; then
  for f in -f:puerta/package.json -f:puerta/bin/puerta.mjs -f:puerta/dist/arranque.js -f:puerta/dist-calce/calce.js -f:puerta/dist-calce/HASH -f:puerta/chromium.sha256 -d:puerta/node_modules -f:nucleo/dist/puerta.js; do
    runuser -u "$DUENO" -- test "${f%%:*}" "$STAGING/${f#*:}" ||
      falla "falta $STAGING/${f#*:}: la preparación no incluye la puerta (corre de nuevo preparar.sh)."
  done
  HOME_IA="$(getent passwd "$USUARIO_IA" | cut -d: -f6)"
  ORIGEN_CHROMIUM="$HOME_IA/.cache/ms-playwright/$CHROMIUM_VERSION"
  runuser -u "$DUENO" -- test -x "$ORIGEN_CHROMIUM/chrome-linux64/chrome" ||
    falla "falta $ORIGEN_CHROMIUM/chrome-linux64/chrome (Chromium de Playwright)."
fi
[ ! -L "$DESTINO" ] || falla "$DESTINO es un enlace; revísalo a mano."
if [ -e "$ANTERIOR" ]; then
  [ -d "$DESTINO" ] || falla "existe $ANTERIOR y no $DESTINO (un cambio quedó a medias): restáuralo a mano."
fi

# lo que se arma en /opt/santo.nuevo y los temporales se borran al salir, pase lo que pase
TMP_UNIDAD=""
TMP_LANZADOR=""
TMP_UNIDAD_RELEVO=""
TMP_UNIDAD_PUERTA=""
trap 'rm -rf -- "$NUEVO" "$CHROMIUM_NUEVO"; [ -z "$TMP_UNIDAD_PUERTA" ] || rm -f -- "$TMP_UNIDAD_PUERTA"; [ -z "$TMP_UNIDAD" ] || rm -f -- "$TMP_UNIDAD"; [ -z "$TMP_UNIDAD_RELEVO" ] || rm -f -- "$TMP_UNIDAD_RELEVO"; [ -z "$TMP_LANZADOR" ] || rm -f -- "$TMP_LANZADOR"' EXIT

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
      *)
        echo "Cancelado por la persona en el paso $N. Lo hecho hasta aquí queda; se puede volver a correr."
        if [ -e "$PENDIENTE" ]; then echo "La instalación quedó a medias: el relevo y el agente pueden ser de versiones distintas. Vuelve a correr este instalador y llega hasta el final."; fi
        exit 1
        ;;
    esac
  fi
}

# 0 si el relevo contesta; espera hasta 10 s. Al arrancar por primera vez pasa antes sus datos al formato nuevo
esperar_relevo() {
  for _ in $(seq 1 20); do
    if curl -fsS --max-time 3 "$URL_RELEVO/api/salud" > /dev/null 2>&1; then return 0; fi
    sleep 0.5
  done
  return 1
}

# los archivos que el relevo encontro dañados y aparto
apartados() {
  find "$HOGAR_RELEVO" -maxdepth 1 \( -name 'buzones.json.malo-*' -o -name 'agentes.json.malo-*' \) -printf '%f\n' 2> /dev/null | LC_ALL=C sort || true
}

# 0 si el relevo ya tiene a este agente entre los admitidos. Cada archivo lo lee su dueno; por la tuberia solo pasa
# el id del buzon, que es publico
agente_admitido() {
  (cd / && runuser -u "$USUARIO" -- /usr/bin/node --input-type=module -e '
import { readFileSync } from "node:fs";
console.log(JSON.parse(readFileSync(process.argv[1], "utf8")).buzon);
' "$HOGAR/dispositivo.json" 2> /dev/null |
    runuser -u "$USUARIO_RELEVO" -- /usr/bin/node --input-type=module -e '
import { readFileSync } from "node:fs";
const id = readFileSync(0, "utf8").trim();
process.exit(JSON.parse(readFileSync(process.argv[1], "utf8")).agentes[id]?.probado === true ? 0 : 1);
' "$HOGAR_RELEVO/agentes.json" 2> /dev/null)
}

# 0 si el relevo ya tiene la lista de telefonos de este agente, o si no hay telefonos que avisar. Por la tuberia pasan
# el id del buzon y cuantos telefonos hay, nada mas
lista_recibida() {
  (cd / && runuser -u "$USUARIO" -- /usr/bin/node --input-type=module -e '
import { existsSync, readFileSync } from "node:fs";
const leer = (ruta) => JSON.parse(readFileSync(ruta, "utf8"));
const hay = existsSync(process.argv[2]) ? leer(process.argv[2]).length : 0;
console.log(leer(process.argv[1]).buzon + " " + hay);
' "$HOGAR/dispositivo.json" "$HOGAR/telefonos.json" 2> /dev/null |
    runuser -u "$USUARIO_RELEVO" -- /usr/bin/node --input-type=module -e '
import { readFileSync } from "node:fs";
const [id, hay] = readFileSync(0, "utf8").trim().split(" ");
if (hay === "0") process.exit(0);
process.exit(JSON.parse(readFileSync(process.argv[1], "utf8")).agentes[id]?.respaldoTs > 0 ? 0 : 1);
' "$HOGAR_RELEVO/agentes.json" 2> /dev/null)
}

# anula los codigos que este instalador creo y nadie uso: un agente que ya tenia su buzon entra sin gastarlo
anular_sin_usar() {
  local id
  (cd / && runuser -u "$USUARIO_RELEVO" -- /usr/bin/node "$DESTINO/relevo/bin/altas.mjs" lista) |
    { grep -a -- "  sin usar  «$NOTA_ALTA»\$" || true; } | cut -d' ' -f1 |
    while read -r id; do
      (cd / && runuser -u "$USUARIO_RELEVO" -- /usr/bin/node "$DESTINO/relevo/bin/altas.mjs" anular "$id") > /dev/null < /dev/null || exit 1
    done
}
NOTA_ALTA="agente de este servidor"

# lo que ya estaba apartado antes de empezar. Si una corrida anterior quedo a medias vale su lista: lo que el relevo
# aparto entonces todavia no se resolvio
APARTADOS_ANTES="$(apartados)"
[ ! -e "$PENDIENTE" ] || APARTADOS_ANTES="$(cat -- "$PENDIENTE")"

# ---------- pasos ----------

paso "Usuario de sistema '$USUARIO' sin shell de entrada, hogar $HOGAR (700), sin ~/.ssh"
if id "$USUARIO" > /dev/null 2>&1; then
  echo "Ya existe el usuario $USUARIO (comprobado: de sistema, sin shell, hogar $HOGAR)."
else
  useradd --system --user-group --home-dir "$HOGAR" --no-create-home --shell /usr/sbin/nologin "$USUARIO"
  echo "Creado el usuario $USUARIO."
fi
comprobar_usuario "$USUARIO" "$HOGAR"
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
comprobar_grupo "$GRUPO_USO" "" "$USUARIO_IA" "$USUARIO"
echo "Nota: las sesiones de $USUARIO_IA ya abiertas no ven el grupo nuevo; hace falta entrar de nuevo por SSH."

# ---------- la puerta, parte 1: usuario y grupo (antes de las unidades: la del agente nombra al grupo) ----------

if [ -n "$PUERTA_DOMINIO" ]; then
  paso "Usuario de sistema '$USUARIO_PUERTA' sin shell de entrada, hogar $HOGAR_PUERTA (700), y grupo '$GRUPO_PUERTA' con $USUARIO y $USUARIO_PUERTA como únicos miembros ($USUARIO_IA nunca); el agente pasa el socket de la puerta a ese grupo"
  if id "$USUARIO_PUERTA" > /dev/null 2>&1; then
    echo "Ya existe el usuario $USUARIO_PUERTA (comprobado: de sistema, sin shell, hogar $HOGAR_PUERTA)."
  else
    useradd --system --user-group --home-dir "$HOGAR_PUERTA" --no-create-home --shell /usr/sbin/nologin "$USUARIO_PUERTA"
    echo "Creado el usuario $USUARIO_PUERTA."
  fi
  comprobar_usuario "$USUARIO_PUERTA" "$HOGAR_PUERTA"
  [ ! -L "$HOGAR_PUERTA" ] || falla "$HOGAR_PUERTA es un enlace; revísalo a mano."
  install -d -o "$USUARIO_PUERTA" -g "$USUARIO_PUERTA" -m 700 "$HOGAR_PUERTA"
  for u in "$USUARIO" "$USUARIO_PUERTA"; do
    if id -nG "$u" | tr ' ' '\n' | grep -qx "$GRUPO_PUERTA"; then
      echo "$u ya está en $GRUPO_PUERTA."
    else
      usermod -a -G "$GRUPO_PUERTA" "$u"
      echo "Agregado $u a $GRUPO_PUERTA."
    fi
  done
  comprobar_grupo "$GRUPO_PUERTA" "$USUARIO_PUERTA" "$USUARIO" "$USUARIO_PUERTA"
  if id -nG "$USUARIO_IA" | tr ' ' '\n' | grep -qx "$GRUPO_PUERTA"; then
    falla "$USUARIO_IA está en $GRUPO_PUERTA y no debe (abriría el socket de la puerta). Revísalo a mano."
  fi
fi

paso "Copiar $STAGING a $DESTINO: se lee como $DUENO, se arma en $NUEVO, se revisa (enlaces, tipos), se deja de root (carpetas 755, archivos 644, local/bin/santo.mjs 755) y reemplaza $DESTINO; si el relevo ya corría, se reinicia en seguida con la versión nueva. Si hay cambios, más adelante también se reinicia el agente y TU BÓVEDA QUEDA BLOQUEADA: si dices que sí aquí, termina la instalación (lleva nucleo, local, relevo, pwa/dist y librerias)"
rm -rf -- "$NUEVO"
mkdir -m 700 -- "$NUEVO"
# root nunca recorre la carpeta de micuenta: la lee micuenta y root solo desempaca el flujo
# chromium nunca viene del staging (se copia aparte y se conserva con enlaces duros): una carpeta ./chromium ahi no entra
EXCLUIR=(--exclude=./.santo-staging --exclude=./chromium)
# sin --puerta la copia es la de siempre: lo de la puerta (puerta/) no entra a /opt/santo
if [ -z "$PUERTA_DOMINIO" ]; then EXCLUIR+=(--exclude=./puerta); fi
runuser -u "$DUENO" -- tar -C "$STAGING" "${EXCLUIR[@]}" -cf - . |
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
# las librerias (lo que cargan los programas de $USUARIO_IA): solo archivos y carpetas, ningun enlace
if [ -e "$NUEVO/librerias" ]; then
  raro="$(find "$NUEVO/librerias" ! -type f ! -type d -print -quit)"
  [ -z "$raro" ] || falla "en librerias solo van archivos y carpetas: ${raro#"$NUEVO"/}"
fi
# 3) normalizar (sin seguir enlaces: chown -h, find no los recorre; 644 quita setuid/setgid)
chown -R -h root:root "$NUEVO"
find "$NUEVO" -type d -exec chmod 755 {} +
find "$NUEVO" -type f -exec chmod 644 {} +
find "$NUEVO" -type f -path "$NUEVO/local/bin/santo.mjs" -exec chmod 755 {} +
# 4) lo minimo para que arranque, como archivos regulares
for f in local/bin/santo.mjs local/dist/cli.js local/package.json nucleo/dist/primitivas.js nucleo/dist/buzon.js nucleo/package.json librerias/LEEME.md librerias/php/Secreto.php librerias/node/secreto.mjs librerias/node/secreto.d.mts \
  relevo/bin/relevo.mjs relevo/bin/archivos.mjs relevo/dist/servidor.js relevo/dist/operador.js relevo/bin/altas.mjs relevo/dist/altas.js relevo/dist/push.js relevo/package.json pwa/dist/index.html pwa/dist/app.js pwa/dist/sw.js pwa/dist/recibir.html pwa/dist/recibir.js; do
  [ -f "$NUEVO/$f" ] && [ ! -L "$NUEVO/$f" ] || falla "falta $f en la copia (corre de nuevo preparar.sh)."
done
[ "$(realpath -m -- "$NUEVO/local/node_modules/@santo-y-sena/nucleo")" = "$NUEVO/nucleo" ] ||
  falla "local/node_modules/@santo-y-sena/nucleo no apunta a nucleo (corre de nuevo preparar.sh)."
[ "$(realpath -m -- "$NUEVO/relevo/node_modules/@santo-y-sena/nucleo")" = "$NUEVO/nucleo" ] ||
  falla "relevo/node_modules/@santo-y-sena/nucleo no apunta a nucleo (corre de nuevo preparar.sh)."
if [ -n "$PUERTA_DOMINIO" ]; then
  for f in puerta/bin/puerta.mjs puerta/dist/arranque.js puerta/dist-calce/calce.js puerta/dist-calce/HASH puerta/package.json puerta/chromium.sha256 nucleo/dist/puerta.js; do
    [ -f "$NUEVO/$f" ] && [ ! -L "$NUEVO/$f" ] || falla "falta $f en la copia (corre de nuevo preparar.sh)."
  done
  [ "$(realpath -m -- "$NUEVO/puerta/node_modules/@santo-y-sena/nucleo")" = "$NUEVO/nucleo" ] ||
    falla "puerta/node_modules/@santo-y-sena/nucleo no apunta a nucleo (corre de nuevo preparar.sh)."
  # Chromium vive dentro de /opt/santo pero no viene de la preparacion: se conserva entre actualizaciones
  # con enlaces duros (misma particion, instantaneo) para que el reemplazo de /opt/santo no lo borre
  if [ -d "$DESTINO/chromium" ] && [ ! -L "$DESTINO/chromium" ]; then
    cp -al -- "$DESTINO/chromium" "$NUEVO/chromium"
  fi
fi
# 5) cambiar solo si hay diferencias
CAMBIOS=1
if [ -d "$DESTINO" ] && diff -rq --no-dereference "$NUEVO" "$DESTINO" > /dev/null 2>&1; then
  CAMBIOS=0
fi
# el agente, el relevo y la app se actualizan juntos: si cambia algo de ellos se reinician los dos servicios (y la
# boveda queda bloqueada). Lo demas de la copia no los reinicia
CAMBIOS_AGENTE=1
if [ -d "$DESTINO" ] && diff -rq --no-dereference "$NUEVO/nucleo" "$DESTINO/nucleo" > /dev/null 2>&1 &&
  diff -rq --no-dereference "$NUEVO/local" "$DESTINO/local" > /dev/null 2>&1 &&
  diff -rq --no-dereference "$NUEVO/relevo" "$DESTINO/relevo" > /dev/null 2>&1 &&
  diff -rq --no-dereference "$NUEVO/pwa" "$DESTINO/pwa" > /dev/null 2>&1; then
  CAMBIOS_AGENTE=0
fi
if [ "$CAMBIOS" -eq 0 ]; then
  rm -rf -- "$NUEVO"
  echo "Sin cambios: $DESTINO ya estaba al día."
else
  # antes de cambiar nada: si esto se corta, la proxima corrida ya no ve diferencias y no reiniciaria
  if [ "$CAMBIOS_AGENTE" -eq 1 ] && [ ! -e "$PENDIENTE" ]; then printf '%s\n' "$APARTADOS_ANTES" > "$PENDIENTE"; fi
  rm -rf -- "$ANTERIOR"
  if [ -e "$DESTINO" ]; then mv -T -- "$DESTINO" "$ANTERIOR"; fi
  if ! mv -T -- "$NUEVO" "$DESTINO"; then
    if [ -e "$ANTERIOR" ]; then mv -T -- "$ANTERIOR" "$DESTINO"; fi
    falla "no se pudo poner $NUEVO en $DESTINO; quedó la versión anterior."
  fi
  echo "Instalado en $DESTINO."
  if [ -e "$ANTERIOR" ]; then echo "La versión de antes quedó en $ANTERIOR (la próxima instalación con cambios la reemplaza)."; fi
fi
if [ -e "$PENDIENTE" ]; then
  # de ahora o de una corrida que quedo a medias: puede estar corriendo lo viejo
  CAMBIOS=1
  CAMBIOS_AGENTE=1
fi
# sin ninguna pregunta en el medio: el relevo de antes serviria la app nueva, que ya esta en el disco
RELEVO_REINICIADO=0
if [ "$CAMBIOS_AGENTE" -eq 1 ] && systemctl is-active --quiet "$UNIDAD_RELEVO"; then
  # si falla, lo dice la comprobacion del relevo, que para antes de tocar al agente
  systemctl restart "$UNIDAD_RELEVO" || true
  RELEVO_REINICIADO=1
  echo "Reiniciado $UNIDAD_RELEVO con la versión nueva (se comprueba más abajo)."
  # que termine de convertir sus datos antes de que otro paso lo vuelva a reiniciar
  esperar_relevo || true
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

# ---------- el relevo (fase 1b) ----------

paso "Usuario de sistema '$USUARIO_RELEVO' sin shell de entrada, hogar $HOGAR_RELEVO (700); no está en $GRUPO_USO ni toca la bóveda"
if id "$USUARIO_RELEVO" > /dev/null 2>&1; then
  echo "Ya existe el usuario $USUARIO_RELEVO (comprobado: de sistema, sin shell, hogar $HOGAR_RELEVO)."
else
  useradd --system --user-group --home-dir "$HOGAR_RELEVO" --no-create-home --shell /usr/sbin/nologin "$USUARIO_RELEVO"
  echo "Creado el usuario $USUARIO_RELEVO."
fi
comprobar_usuario "$USUARIO_RELEVO" "$HOGAR_RELEVO"
if id -nG "$USUARIO_RELEVO" | tr ' ' '\n' | grep -qx "$GRUPO_USO"; then
  falla "$USUARIO_RELEVO está en $GRUPO_USO y no debe (daría acceso al socket del agente). Revísalo a mano."
fi
[ ! -L "$HOGAR_RELEVO" ] || falla "$HOGAR_RELEVO es un enlace; revísalo a mano."
install -d -o "$USUARIO_RELEVO" -g "$USUARIO_RELEVO" -m 700 "$HOGAR_RELEVO"

paso "Llaves VAPID del relevo en $VAPID (600, dueño $USUARIO_RELEVO): se generan solo si no existen (si existen se comprueba dueño y modo, sin tocarlos); la clave privada no se muestra"
[ ! -L "$VAPID" ] || falla "$VAPID es un enlace; revísalo a mano."
if [ -e "$VAPID" ]; then
  [ -f "$VAPID" ] || falla "$VAPID existe y no es un archivo regular; revísalo a mano."
  # root no escribe nada dentro de $HOGAR_RELEVO (es de $USUARIO_RELEVO, que podria cambiar un
  # enlace entre la comprobacion y el uso): solo se lee el dueno y el modo, y si no son los
  # esperados se para
  [ "$(stat -c '%U %a' -- "$VAPID")" = "$USUARIO_RELEVO 600" ] ||
    falla "$VAPID debe ser de $USUARIO_RELEVO con modo 600 (es $(stat -c '%U %a' -- "$VAPID")). Revísalo a mano: root no lo corrige."
  echo "Ya existen las llaves VAPID (se conservan: cambiarlas invalida los avisos ya suscritos)."
else
  # se generan como santo-relevo con el web-push de /opt/santo; 'wx' no pisa nada y la clave nunca va por argumentos
  (cd / && runuser -u "$USUARIO_RELEVO" -- /usr/bin/node --input-type=module -e '
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
const webpush = createRequire("/opt/santo/relevo/package.json")("web-push");
const k = webpush.generateVAPIDKeys();
const v = { subject: "https://app.santoysena.app", publicKey: k.publicKey, privateKey: k.privateKey };
writeFileSync(process.argv[1], JSON.stringify(v) + "\n", { flag: "wx", mode: 0o600 });
' "$VAPID") || falla "no se pudieron generar las llaves VAPID (¿falta web-push en $DESTINO/relevo/node_modules?)."
  [ -f "$VAPID" ] || falla "no quedó $VAPID."
  echo "Llaves VAPID generadas."
fi
echo "$(stat -c '%U:%G %a' -- "$VAPID")  $VAPID"

paso "Secreto del proxy en $PROXY_SECRETO (600, dueño $USUARIO_RELEVO): se genera solo si no existe; va también en el include de Apache (relevo/instalar/LEEME-apache.md) y no se muestra"
[ ! -L "$PROXY_SECRETO" ] || falla "$PROXY_SECRETO es un enlace; revísalo a mano."
if [ -e "$PROXY_SECRETO" ]; then
  [ -f "$PROXY_SECRETO" ] || falla "$PROXY_SECRETO existe y no es un archivo regular; revísalo a mano."
  [ "$(stat -c '%U %a' -- "$PROXY_SECRETO")" = "$USUARIO_RELEVO 600" ] ||
    falla "$PROXY_SECRETO debe ser de $USUARIO_RELEVO con modo 600 (es $(stat -c '%U %a' -- "$PROXY_SECRETO")). Revísalo a mano: root no lo corrige."
  echo "Ya existe el secreto del proxy (se conserva: cambiarlo obliga a cambiar el include de Apache)."
else
  # se genera como santo-relevo; 'wx' no pisa nada y el secreto nunca va por argumentos
  (cd / && runuser -u "$USUARIO_RELEVO" -- /usr/bin/node --input-type=module -e '
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[1], randomBytes(32).toString("base64url") + "\n", { flag: "wx", mode: 0o600 });
' "$PROXY_SECRETO") || falla "no se pudo generar el secreto del proxy."
  [ -f "$PROXY_SECRETO" ] || falla "no quedó $PROXY_SECRETO."
  echo "Secreto del proxy generado."
fi
echo "$(stat -c '%U:%G %a' -- "$PROXY_SECRETO")  $PROXY_SECRETO"

echo
CAMBIO_UNIDAD_RELEVO=0
if [ -f "$RUTA_UNIDAD_RELEVO" ]; then
  if unidad_relevo_fijada | cmp -s - "$RUTA_UNIDAD_RELEVO"; then
    echo "La unidad del relevo instalada ya es igual a la de este instalador."
  else
    CAMBIO_UNIDAD_RELEVO=1
    echo "Cambios de la unidad del relevo respecto de la instalada:"
    diff -u "$RUTA_UNIDAD_RELEVO" <(unidad_relevo_fijada) || true
  fi
else
  CAMBIO_UNIDAD_RELEVO=1
  echo "Unidad del relevo que se va a instalar:"
  unidad_relevo_fijada
fi
paso "Instalar $RUTA_UNIDAD_RELEVO (la que va fija en este instalador), systemctl daemon-reload y enable --now (si ya corría y hubo cambios, se reinicia)"
if [ "$CAMBIO_UNIDAD_RELEVO" -eq 1 ]; then
  TMP_UNIDAD_RELEVO="$(mktemp)"
  unidad_relevo_fijada > "$TMP_UNIDAD_RELEVO"
  install -o root -g root -m 644 "$TMP_UNIDAD_RELEVO" "$RUTA_UNIDAD_RELEVO"
  rm -f -- "$TMP_UNIDAD_RELEVO"
  TMP_UNIDAD_RELEVO=""
  echo "Unidad del relevo instalada."
fi
systemctl daemon-reload
if systemctl is-active --quiet "$UNIDAD_RELEVO"; then
  systemctl enable "$UNIDAD_RELEVO"
  if [ "$CAMBIO_UNIDAD_RELEVO" -eq 1 ] || { [ "$CAMBIOS_AGENTE" -eq 1 ] && [ "$RELEVO_REINICIADO" -eq 0 ]; }; then
    systemctl restart "$UNIDAD_RELEVO"
    echo "Reiniciado $UNIDAD_RELEVO."
  else
    echo "$UNIDAD_RELEVO ya está activo y al día; no hace falta reiniciarlo ahora."
  fi
else
  # un puerto 3050 ocupado por otro programa haria fallar el arranque: se avisa antes
  if command -v ss > /dev/null 2>&1 && ss -H -ltn 'sport = :3050' | grep -q .; then
    falla "el puerto 3050 ya está en uso por otro programa; libéralo antes de arrancar $UNIDAD_RELEVO (ss -ltnp 'sport = :3050')."
  fi
  systemctl enable --now "$UNIDAD_RELEVO"
fi
systemctl --no-pager --lines=5 status "$UNIDAD_RELEVO" || true

paso "Comprobar que el relevo responde en $URL_RELEVO (/api/salud y /api/vapid) y que es la versión nueva (/api/relevo)"
RELEVO_BIEN=0
# el relevo de antes tambien contesta /api/salud: solo el nuevo dice "v":2
if ! esperar_relevo; then
  echo "El relevo NO respondió en $URL_RELEVO/api/salud." >&2
elif ! curl -fsS --max-time 3 -o /dev/null "$URL_RELEVO/api/vapid"; then
  echo "El relevo responde, pero /api/vapid falla: no pudo leer las llaves de los avisos ($VAPID)." >&2
elif [[ "$(curl -fsS --max-time 3 "$URL_RELEVO/api/relevo" 2> /dev/null || true)" != *'"v":2,'* ]]; then
  echo "El relevo responde, pero no es la versión nueva ($URL_RELEVO/api/relevo no dice \"v\":2): sigue corriendo el de antes." >&2
else
  RELEVO_BIEN=1
  echo "El relevo responde, tiene sus llaves de avisos y es la versión nueva."
fi
# con el relevo mal, el agente nuevo no podria hablar con el: el que corre se queda como esta
if [ "$RELEVO_BIEN" -ne 1 ]; then
  falla "el relevo no quedó bien, así que el agente no se reinició y tu bóveda sigue como estaba. Mira el motivo con: journalctl -u $UNIDAD_RELEVO -n 50 --no-pager. Corrígelo y vuelve a correr este instalador; si ya usabas Santo y Seña y necesitas los teléfonos ya, sigue «Volver a la versión anterior» de LEEME.md."
fi
# un archivo dañado no frena al relevo: lo aparta y arranca vacio, y por fuera todo parece bien
APARTADOS="$(LC_ALL=C comm -13 <(printf '%s\n' "$APARTADOS_ANTES") <(apartados))"
if [ -n "$APARTADOS" ]; then
  # el agente tiene que volver a registrarse y mandar su lista de telefonos
  CAMBIOS_AGENTE=1
  echo "AVISO: el relevo encontró datos dañados, los apartó en $HOGAR_RELEVO y siguió sin ellos:" $APARTADOS >&2
  case "$APARTADOS" in *buzones.json.malo-*) echo "Cuando termine esta instalación, cierra y abre la app en cada teléfono: así vuelven a recibir avisos. No hay que emparejarlos de nuevo." >&2 ;; esac
  case "$APARTADOS" in *agentes.json.malo-*) echo "Los códigos de alta que no se habían usado ya no sirven: si tenías alguno para otro servidor, crea otro." >&2 ;; esac
fi
echo "Falta, con root: el include de Apache que publica el relevo en https://app.santoysena.app (relevo/instalar/LEEME-apache.md). Este script no toca Apache."
echo "Mientras ese include no lleve el secreto de $PROXY_SECRETO, el relevo cuenta a todos los clientes como una sola IP."

# ---------- el agente ----------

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
# el codigo hace falta solo si el agente va a arrancar. Uno que el relevo no conoce (se perdieron los datos del relevo,
# o el codigo vencio sin usarse) se reinicia aunque no haya cambios: por eso basta con volver a correr este script
if ! agente_admitido; then CAMBIOS_AGENTE=1; fi
CREAR_ALTA=0
if [ "$CAMBIOS_AGENTE" -eq 1 ] || [ "$CAMBIO_UNIDAD" -eq 1 ] || ! systemctl is-active --quiet "$UNIDAD"; then CREAR_ALTA=1; fi
paso "Dar de alta al agente en el relevo: crear un código de un solo uso (vale 1 hora, no se muestra) y dejarlo en $ALTA (600, dueño $USUARIO). El agente lo usa al arrancar, en el paso que sigue, y ahí se comprueba"
if [ "$CREAR_ALTA" -eq 1 ]; then
  # el codigo va por la tuberia: ni en una variable, ni en los argumentos, ni en pantalla. Cada lado corre con el
  # usuario dueno de su carpeta; root no escribe en ninguna de las dos
  (cd / && runuser -u "$USUARIO_RELEVO" -- /usr/bin/node "$DESTINO/relevo/bin/altas.mjs" crear --horas 1 --solo-codigo --nota "$NOTA_ALTA" |
    runuser -u "$USUARIO" -- /usr/bin/node --input-type=module -e '
import { readFileSync, rmSync, writeFileSync } from "node:fs";
const codigo = readFileSync(0, "utf8").trim();
if (!/^[A-Za-z0-9_-]{22}$/.test(codigo)) process.exit(1);
rmSync(process.argv[1], { force: true });
writeFileSync(process.argv[1], codigo + "\n", { flag: "wx", mode: 0o600 });
' "$ALTA") || falla "no se pudo crear el código de alta, así que el agente no se reinició y tu bóveda sigue como estaba. Arregla lo que diga el mensaje de arriba y vuelve a correr este instalador."
  echo "Código creado."
else
  echo "El relevo ya conoce a este agente y no hay que reiniciarlo: no hace falta un código."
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
  if [ "$CAMBIOS_AGENTE" -eq 1 ] || [ "$CAMBIO_UNIDAD" -eq 1 ]; then
    systemctl restart "$UNIDAD"
    echo "Reiniciado $UNIDAD (la bóveda quedó bloqueada: hay que desbloquearla de nuevo)."
  else
    echo "$UNIDAD ya estaba activo y sin cambios; no se reinicia."
  fi
else
  systemctl enable --now "$UNIDAD"
fi
# el agente y el relevo ya corren la version nueva
rm -f -- "$PENDIENTE"
systemctl --no-pager --lines=5 status "$UNIDAD" || true

ALTA_BIEN=1
if [ "$CREAR_ALTA" -eq 1 ]; then
  # el agente borra el codigo cuando el relevo lo admite
  for _ in $(seq 1 40); do
    [ -e "$ALTA" ] || break
    sleep 0.5
  done
  if [ -e "$ALTA" ]; then
    ALTA_BIEN=0
    echo "El agente todavía no quedó dado de alta en el relevo: los teléfonos no recibirán avisos (la bóveda se sigue abriendo con la frase)." >&2
  else
    echo "El relevo admitió a este agente."
    # si no se puede, vence solo en una hora: no es motivo para terminar con error
    anular_sin_usar || echo "No se pudo revisar si quedó un código de alta sin usar. Si quedó, vence solo en una hora."
  fi
fi
# sin la lista, el relevo no deja que el agente les avise a los telefonos. El agente la manda al arrancar
LISTA_BIEN=1
if [ "$ALTA_BIEN" -eq 1 ]; then
  LISTA_BIEN=0
  for _ in $(seq 1 20); do
    if lista_recibida; then LISTA_BIEN=1; break; fi
    sleep 1
  done
  if [ "$LISTA_BIEN" -ne 1 ]; then
    echo "El relevo todavía no recibió la lista de teléfonos de este agente: los teléfonos no recibirán avisos (la bóveda se sigue abriendo con la frase)." >&2
  fi
fi

# ---------- la puerta, parte 2 (solo con --puerta): Chromium, unidad, relevo y comprobaciones ----------

if [ -n "$PUERTA_DOMINIO" ]; then
  paso "Comprobar que el agente quedó en el grupo $GRUPO_PUERTA y que el socket de la puerta ($SOCKET_PUERTA) es de $USUARIO:$GRUPO_PUERTA con modo 660"
  # el usermod de la parte 1 ya puso a $USUARIO en el grupo: lo que importa es si el PROCESO del agente lo tiene
  # (la unidad con SupplementaryGroups aplicada y el agente reiniciado), y eso se lee de /proc
  GID_PUERTA="$(getent group "$GRUPO_PUERTA" | cut -d: -f3)"
  PID_AGENTE="$(systemctl show -p MainPID --value "$UNIDAD" 2> /dev/null || true)"
  if [ -z "$GID_PUERTA" ] || [ -z "$PID_AGENTE" ] || [ "$PID_AGENTE" = "0" ] ||
    ! grep -m1 '^Groups:' "/proc/$PID_AGENTE/status" 2> /dev/null | tr -s ' \t' '\n' | grep -qx "$GID_PUERTA"; then
    systemctl disable --now "$UNIDAD_PUERTA" 2> /dev/null || true
    falla "el proceso del agente ($UNIDAD) no tiene el grupo $GRUPO_PUERTA: la unidad del agente no se aplicó o no se reinició. Se detuvo $UNIDAD_PUERTA si corría. Revisa $RUTA_UNIDAD y reinicia $UNIDAD (bloquea la bóveda)."
  fi
  for _ in $(seq 1 20); do
    [ -S "$SOCKET_PUERTA" ] && break
    sleep 0.5
  done
  ls -l "$SOCKET_PUERTA" 2> /dev/null || true
  if [ "$(stat -c '%U:%G %a' -- "$SOCKET_PUERTA" 2> /dev/null || true)" != "$USUARIO:$GRUPO_PUERTA 660" ]; then
    # falla cerrada: sin ese dueno, grupo y modo (o sin socket) no se copia Chromium ni se arranca la puerta, y la de
    # una instalacion anterior que estuviera corriendo se detiene
    systemctl disable --now "$UNIDAD_PUERTA" 2> /dev/null || true
    falla "el socket de la puerta ($SOCKET_PUERTA) no existe o no es $USUARIO:$GRUPO_PUERTA 660: se detiene la instalación aquí, sin copiar Chromium ni arrancar $UNIDAD_PUERTA (si corría, se detuvo). El agente lo ajusta al arrancar: reinícialo con 'systemctl restart $UNIDAD' (eso bloquea la bóveda) y repite instalar.sh."
  else
    echo "Socket de la puerta: $USUARIO:$GRUPO_PUERTA 660."
  fi

  # suma de una carpeta: los archivos regulares por nombre y contenido (la misma funcion que usa preparar.sh)
  suma_chromium() {
    (cd "$1" && LC_ALL=C find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
  }

  paso "Chromium: copiar $ORIGEN_CHROMIUM a $CHROMIUM_DESTINO (root, 755) y comprobar su suma contra la que dejó preparar.sh"
  ESPERADA="$(cat -- "$DESTINO/puerta/chromium.sha256")"
  [[ "$ESPERADA" =~ ^[0-9a-f]{64}$ ]] || falla "$DESTINO/puerta/chromium.sha256 no tiene una suma válida (corre de nuevo preparar.sh)."
  if [ -d "$CHROMIUM_DESTINO" ] && [ ! -L "$CHROMIUM_DESTINO" ] && [ -x "$CHROMIUM_DESTINO/chrome-linux64/chrome" ] && [ "$(suma_chromium "$CHROMIUM_DESTINO")" = "$ESPERADA" ]; then
    echo "Chromium ya está en $CHROMIUM_DESTINO con la suma esperada."
  else
    rm -rf -- "$CHROMIUM_NUEVO"
    mkdir -m 700 -- "$CHROMIUM_NUEVO"
    # root nunca recorre la carpeta de micuenta: la lee micuenta y root solo desempaca el flujo
    runuser -u "$DUENO" -- tar -C "$ORIGEN_CHROMIUM" -cf - . |
      tar -C "$CHROMIUM_NUEVO" --no-same-owner --no-same-permissions -xf -
    raro="$(find "$CHROMIUM_NUEVO" ! -type f ! -type d -print -quit)"
    [ -z "$raro" ] || falla "tipo de archivo no permitido en Chromium (solo archivos y carpetas): ${raro#"$CHROMIUM_NUEVO"/}"
    chown -R -h root:root "$CHROMIUM_NUEVO"
    find "$CHROMIUM_NUEVO" -type d -exec chmod 755 {} +
    find "$CHROMIUM_NUEVO" -type f -perm /111 -exec chmod 755 {} +
    find "$CHROMIUM_NUEVO" -type f ! -perm /111 -exec chmod 644 {} +
    [ "$(suma_chromium "$CHROMIUM_NUEVO")" = "$ESPERADA" ] ||
      falla "la suma de Chromium copiado no coincide con la de preparar.sh: cambió entre preparar e instalar. No se instala."
    [ -x "$CHROMIUM_NUEVO/chrome-linux64/chrome" ] || falla "no quedó $CHROMIUM_NUEVO/chrome-linux64/chrome ejecutable."
    rm -rf -- "$CHROMIUM_DESTINO"
    mv -T -- "$CHROMIUM_NUEVO" "$CHROMIUM_DESTINO"
    echo "Chromium instalado en $CHROMIUM_DESTINO."
  fi

  echo
  CAMBIO_UNIDAD_PUERTA=0
  if [ -f "$RUTA_UNIDAD_PUERTA" ]; then
    if unidad_puerta_fijada | cmp -s - "$RUTA_UNIDAD_PUERTA"; then
      echo "La unidad de la puerta instalada ya es igual a la de este instalador."
    else
      CAMBIO_UNIDAD_PUERTA=1
      echo "Cambios de la unidad de la puerta respecto de la instalada:"
      diff -u "$RUTA_UNIDAD_PUERTA" <(unidad_puerta_fijada) || true
    fi
  else
    CAMBIO_UNIDAD_PUERTA=1
    echo "Unidad de la puerta que se va a instalar:"
    unidad_puerta_fijada
  fi
  paso "Instalar $RUTA_UNIDAD_PUERTA (la que va fija en este instalador, con el dominio $PUERTA_DOMINIO), systemctl daemon-reload y enable --now (si ya corría y hubo cambios, se reinicia)"
  if [ "$CAMBIO_UNIDAD_PUERTA" -eq 1 ]; then
    TMP_UNIDAD_PUERTA="$(mktemp)"
    unidad_puerta_fijada > "$TMP_UNIDAD_PUERTA"
    install -o root -g root -m 644 "$TMP_UNIDAD_PUERTA" "$RUTA_UNIDAD_PUERTA"
    rm -f -- "$TMP_UNIDAD_PUERTA"
    TMP_UNIDAD_PUERTA=""
    echo "Unidad de la puerta instalada."
  fi
  systemctl daemon-reload
  if systemctl is-active --quiet "$UNIDAD_PUERTA"; then
    systemctl enable "$UNIDAD_PUERTA"
    if [ "$CAMBIOS" -eq 1 ] || [ "$CAMBIO_UNIDAD_PUERTA" -eq 1 ]; then # puerta, nucleo, chromium o unidad
      systemctl restart "$UNIDAD_PUERTA"
      echo "Reiniciado $UNIDAD_PUERTA."
    else
      echo "$UNIDAD_PUERTA ya estaba activo y sin cambios; no se reinicia."
    fi
  else
    # un puerto 3060 ocupado por otro programa haria fallar el arranque: se avisa antes
    if command -v ss > /dev/null 2>&1 && ss -H -ltn 'sport = :3060' | grep -q .; then
      falla "el puerto 3060 ya está en uso por otro programa; libéralo antes de arrancar $UNIDAD_PUERTA (ss -ltnp 'sport = :3060')."
    fi
    systemctl enable --now "$UNIDAD_PUERTA"
  fi
  systemctl --no-pager --lines=5 status "$UNIDAD_PUERTA" || true

  paso "Comprobar que el relevo arranca con RELEVO_PUERTA=https://$PUERTA_DOMINIO (así la app habla con la puerta; el relevo ya se reinició en su paso si la unidad cambió)"
  if grep -qx "Environment=RELEVO_PUERTA=https://$PUERTA_DOMINIO" "$RUTA_UNIDAD_RELEVO" && systemctl is-active --quiet "$UNIDAD_RELEVO"; then
    echo "La unidad del relevo lleva RELEVO_PUERTA=https://$PUERTA_DOMINIO y el relevo está activo."
  else
    PUERTA_BIEN=0
    echo "La unidad del relevo no lleva RELEVO_PUERTA=https://$PUERTA_DOMINIO o el relevo no está activo (systemctl status $UNIDAD_RELEVO)." >&2
  fi

  paso "Comprobar la puerta: /__puerta/salud por $URL_PUERTA con Host salud.$PUERTA_DOMINIO, y que $USUARIO_IA NO puede abrir $SOCKET_PUERTA"
  # la puerta lanza Chromium una vez antes de escuchar (hasta 30 s) y la salud dice si pudo: sin "chromium":true no
  # funcionan la entrada que escribe la clave, probar ni campos, asi que no se deja corriendo
  PUERTA_SALUD=0
  SALUD=""
  for _ in $(seq 1 90); do
    SALUD="$(curl -sS --max-time 3 -H "Host: salud.$PUERTA_DOMINIO" http://127.0.0.1:3060/__puerta/salud 2> /dev/null || true)"
    if [[ "$SALUD" == *'"chromium":true'* ]]; then PUERTA_SALUD=1; break; fi
    [[ "$SALUD" == *'"chromium":false'* ]] && break
    sleep 0.5
  done
  if [ "$PUERTA_SALUD" -eq 1 ]; then
    echo "La puerta responde en $URL_PUERTA/__puerta/salud (Host salud.$PUERTA_DOMINIO) y Chromium arranca bajo la unidad."
  else
    systemctl disable --now "$UNIDAD_PUERTA" || true
    falla "la puerta no dijo chromium verdadero en $URL_PUERTA/__puerta/salud (respondió: ${SALUD:-nada}): Chromium no arranca bajo la unidad o la puerta no levantó. Se detuvo y deshabilitó $UNIDAD_PUERTA. Mira journalctl -u $UNIDAD_PUERTA -n 50 --no-pager y relaja solo lo que indique, con el permiso de quien administra el servidor (puerta/instalar/LEEME.md, «Si algo falla»)."
  fi
  # micuenta (la IA) no debe poder conectar: el socket es santo:santo-puerta 660 y micuenta no esta en ese grupo
  # (exit 0 = conecto: mal; 3 = EACCES/EPERM: bien; 4 = otro error, no concluyente: mal por prudencia)
  if [ -S "$SOCKET_PUERTA" ]; then
    set +e
    runuser -u "$USUARIO_IA" -- /usr/bin/node -e '
const s = require("node:net").connect(process.argv[1]);
s.on("connect", () => { s.destroy(); process.exit(0); });
s.on("error", (e) => process.exit(e.code === "EACCES" || e.code === "EPERM" ? 3 : 4));
' "$SOCKET_PUERTA"
    rc=$?
    set -e
    case "$rc" in
      3) echo "Bien: $USUARIO_IA no puede abrir $SOCKET_PUERTA (EACCES)." ;;
      0)
        # falla cerrada: la puerta no se deja corriendo con el socket abierto a la IA
        systemctl disable --now "$UNIDAD_PUERTA" || true
        falla "$USUARIO_IA PUDO abrir $SOCKET_PUERTA: se detuvo y deshabilitó $UNIDAD_PUERTA. El agente sigue corriendo con ese socket expuesto: revisa dueño, grupo y modo de $SOCKET_PUERTA y los grupos de $USUARIO_IA (id $USUARIO_IA), y detén $UNIDAD si hace falta."
        ;;
      *)
        # no se sabe si la IA lo abre: falla cerrada, como si pudiera
        systemctl disable --now "$UNIDAD_PUERTA" || true
        falla "no se pudo concluir si $USUARIO_IA abre $SOCKET_PUERTA (código $rc): se detuvo y deshabilitó $UNIDAD_PUERTA. Revísalo a mano (dueño, grupo y modo del socket; id $USUARIO_IA) y repite instalar.sh."
        ;;
    esac
  else
    systemctl disable --now "$UNIDAD_PUERTA" || true
    falla "No existe $SOCKET_PUERTA: no se pudo comprobar que $USUARIO_IA no lo abre. Se detuvo y deshabilitó $UNIDAD_PUERTA. Revisa $UNIDAD (journalctl -u $UNIDAD -n 50 --no-pager) y repite instalar.sh."
  fi
  echo "Falta, con root y con el permiso de quien administra el servidor: dominio, DNS comodín, certificado comodín y el host virtual de Apache (puerta/instalar/LEEME.md). Este script no toca Apache."
fi

paso "Comprobar como $USUARIO_IA que 'santo estado' responde (el agente sigue vivo junto al relevo)"
for _ in $(seq 1 20); do
  [ -S "$SOCKET" ] && break
  sleep 0.5
done
ls -ld /run/santo "$SOCKET" 2> /dev/null || true
if runuser -u "$USUARIO_IA" -- "$LANZADOR" estado; then
  if [ "$ALTA_BIEN" -ne 1 ]; then
    echo
    echo "Resultado: el agente responde, pero NO quedó dado de alta en el relevo. Espera un minuto y vuelve a correr este instalador: crea otro código. Si sigue igual, el motivo está en: journalctl -u $UNIDAD -n 50 --no-pager"
    exit 1
  fi
  if [ "$LISTA_BIEN" -ne 1 ]; then
    echo
    echo "Resultado: el agente responde, pero el relevo NO tiene su lista de teléfonos. El agente la vuelve a mandar solo: espera un minuto y vuelve a correr este instalador. Si sigue igual, el motivo está en: journalctl -u $UNIDAD -n 50 --no-pager"
    exit 1
  fi
  if [[ "$APARTADOS" == *buzones.json.malo-* ]]; then
    echo
    echo "Resultado: todo quedó corriendo, pero el relevo perdió los buzones de tus teléfonos (estaban dañados). Falta que cierres y abras la app en cada teléfono para que vuelvan a recibir avisos; no hay que emparejarlos de nuevo."
    exit 1
  fi
  if [ "$PUERTA_BIEN" -ne 1 ]; then
    echo
    echo "Resultado: el agente responde pero la PUERTA no quedó bien (ver arriba). La instalación no está lista."
    exit 1
  fi
  echo
  echo "Instalación lista."
  echo "Librerías para tus programas (PHP y Node): $DESTINO/librerias (ver $DESTINO/librerias/LEEME.md)."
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
echo "Resultado: el relevo responde, pero el agente no."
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
