#!/usr/bin/env bash
# preparar.sh: compila nucleo y local y arma la carpeta de preparacion (staging) que
# despues instalar.sh copia a /opt/santo (nucleo, local, relevo y la PWA). Se corre como el usuario normal (micuenta),
# nunca como root. Un build a la vez: no correrlo en paralelo con otro build.
#
# Uso: local/instalar/preparar.sh [carpeta]     (por defecto ~/.cache/santo-staging)
#
# Resultado:
#   <carpeta>/nucleo/{package.json,package-lock.json,dist,node_modules}
#   <carpeta>/local/{package.json,package-lock.json,dist,bin,node_modules}
#   <carpeta>/local/node_modules/@santo-y-sena/nucleo -> ../../../nucleo
#   <carpeta>/relevo/{package.json,package-lock.json,dist,bin,node_modules}
#   <carpeta>/relevo/node_modules/@santo-y-sena/nucleo -> ../../../nucleo
#   <carpeta>/pwa/dist
set -euo pipefail

MARCA=.santo-staging

falla() {
  echo "preparar.sh: $*" >&2
  exit 1
}

if [ "$(id -u)" -eq 0 ]; then
  falla "no se corre como root; córrelo como tu usuario normal."
fi

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STAGING="${1:-$HOME/.cache/santo-staging}"
PEDIDA="$STAGING"
case "$STAGING" in
  /*) ;;
  *) STAGING="$PWD/$STAGING" ;;
esac
STAGING="${STAGING%/}"

# /tmp y /var/tmp son noexec en este servidor: la prueba de humo no correria ahi
case "$STAGING/" in
  /tmp/* | /var/tmp/* | /dev/shm/*) falla "la carpeta no puede estar bajo /tmp, /var/tmp ni /dev/shm (son noexec): $STAGING" ;;
esac
case "$STAGING" in
  "" | / | "$HOME" | "$RAIZ" | "$RAIZ"/*) falla "carpeta de preparación no válida: $PEDIDA" ;;
esac

for p in nucleo local relevo pwa; do
  [ -d "$RAIZ/$p/node_modules" ] || falla "falta $RAIZ/$p/node_modules; corre antes npm ci en $p."
done

echo "== 1/7 Compilar nucleo"
(cd "$RAIZ/nucleo" && rm -rf dist && npm run --silent construir)
[ -f "$RAIZ/nucleo/dist/primitivas.js" ] || falla "nucleo no dejó dist/primitivas.js"

echo "== 2/7 Compilar local"
(cd "$RAIZ/local" && rm -rf dist && npm run --silent construir)
[ -f "$RAIZ/local/dist/cli.js" ] || falla "local no dejó dist/cli.js"

echo "== 3/7 Compilar relevo"
(cd "$RAIZ/relevo" && rm -rf dist && npm run --silent construir)
[ -f "$RAIZ/relevo/dist/servidor.js" ] || falla "relevo no dejó dist/servidor.js"

echo "== 4/7 Construir la PWA"
(cd "$RAIZ/pwa" && npm run --silent construir)
for f in index.html app.js sw.js; do
  [ -f "$RAIZ/pwa/dist/$f" ] || falla "la PWA no dejó dist/$f"
done
# el build tiene que dar el HASH publicado en el repo: si no, lo que se serviria no es lo que se puede comparar
command -v git > /dev/null || falla "hace falta git para comparar pwa/HASH."
git -C "$RAIZ" diff --quiet --exit-code -- pwa/HASH || falla "construir la PWA cambió pwa/HASH: el build no corresponde al HASH publicado. Revisa el cambio (git diff pwa/HASH) y commitéalo antes de instalar."

echo "== 5/7 Armar $STAGING"
# solo se borra una carpeta que ya fue de preparacion (tiene la marca) o que esta vacia
if [ -e "$STAGING" ]; then
  if [ -f "$STAGING/$MARCA" ]; then
    rm -rf "$STAGING"
  elif [ -d "$STAGING" ] && [ -z "$(ls -A "$STAGING")" ]; then
    rmdir "$STAGING"
  else
    falla "$STAGING existe y no es una carpeta de preparación (le falta $MARCA); no se toca."
  fi
fi
mkdir -p "$STAGING/nucleo" "$STAGING/local" "$STAGING/relevo" "$STAGING/pwa"
touch "$STAGING/$MARCA"
cp "$RAIZ/nucleo/package.json" "$RAIZ/nucleo/package-lock.json" "$STAGING/nucleo/"
cp -R "$RAIZ/nucleo/dist" "$STAGING/nucleo/dist"
cp "$RAIZ/local/package.json" "$RAIZ/local/package-lock.json" "$STAGING/local/"
cp -R "$RAIZ/local/dist" "$STAGING/local/dist"
cp -R "$RAIZ/local/bin" "$STAGING/local/bin"
chmod 755 "$STAGING/local/bin/santo.mjs"
cp "$RAIZ/relevo/package.json" "$RAIZ/relevo/package-lock.json" "$STAGING/relevo/"
cp -R "$RAIZ/relevo/dist" "$STAGING/relevo/dist"
cp -R "$RAIZ/relevo/bin" "$STAGING/relevo/bin"
cp -R "$RAIZ/pwa/dist" "$STAGING/pwa/dist"

echo "== 6/7 Dependencias de producción (npm ci --omit=dev)"
(cd "$STAGING/nucleo" && npm ci --omit=dev --no-audit --no-fund)
(cd "$STAGING/local" && npm ci --omit=dev --no-audit --no-fund)
(cd "$STAGING/relevo" && npm ci --omit=dev --no-audit --no-fund)
ENLACE="$STAGING/local/node_modules/@santo-y-sena/nucleo"
[ -L "$ENLACE" ] || falla "$ENLACE no es un enlace simbólico"
[ "$(readlink "$ENLACE")" = "../../../nucleo" ] || falla "$ENLACE apunta a $(readlink "$ENLACE"), no a ../../../nucleo"
ENLACE="$STAGING/relevo/node_modules/@santo-y-sena/nucleo"
[ -L "$ENLACE" ] || falla "$ENLACE no es un enlace simbólico"
[ "$(readlink "$ENLACE")" = "../../../nucleo" ] || falla "$ENLACE apunta a $(readlink "$ENLACE"), no a ../../../nucleo"

echo "== 7/7 Prueba de humo desde la carpeta de preparación"
node "$STAGING/local/bin/santo.mjs" ayuda > /dev/null || falla "santo ayuda falló desde $STAGING"
# la ayuda podria no cargar nucleo: se carga la boveda para probar el export compilado
node --input-type=module -e "await import(process.argv[1]);" "$STAGING/local/dist/boveda.js" ||
  falla "no carga dist/boveda.js (export de nucleo)"
# el relevo: carga el servidor y web-push sin abrir el puerto
node --input-type=module -e "await import(process.argv[1]); await import(process.argv[2]);" \
  "$STAGING/relevo/dist/servidor.js" "$STAGING/relevo/dist/push.js" ||
  falla "no cargan relevo/dist/servidor.js y push.js"

echo
echo "Listo: $STAGING"
echo "Siguiente paso, como root: copiar local/instalar/ a /root/santo-instalar y correr desde ahí"
echo "  /root/santo-instalar/instalar.sh $STAGING   (ver local/instalar/LEEME.md, paso 2)"
