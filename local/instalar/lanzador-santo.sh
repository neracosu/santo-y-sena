#!/bin/sh
# santo: lanzador fijo de root. instalar.sh lleva este mismo texto (heredoc LANZADOR) y lo instala
# como /usr/local/bin/santo (root:root 755); este archivo es la copia de referencia (una prueba exige
# que sean identicos). env -i limpia el entorno y node va por ruta absoluta: ni PATH, ni NODE_OPTIONS,
# ni SANTO_SOCKET puestos en el perfil de micuenta llegan al programa.
exec /usr/bin/env -i PATH=/usr/bin:/bin HOME="$HOME" LANG="${LANG:-C.UTF-8}" TERM="${TERM:-dumb}" /usr/bin/node /opt/santo/local/bin/santo.mjs "$@"
