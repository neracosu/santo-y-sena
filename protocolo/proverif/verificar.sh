#!/usr/bin/env bash
# Corre todos los modelos ProVerif de la apertura aprobada y compara cada
# linea RESULT con la esperada. Sale con 1 si algo difiere.
# Uso: protocolo/proverif/verificar.sh   (PROVERIF=/ruta/proverif opcional)
set -u
DIR=$(cd "$(dirname "$0")" && pwd)
PV=${PROVERIF:-proverif}
LIMITE=${LIMITE:-900}   # segundos por archivo
fallos=0

# Las cinco consultas comunes, en el orden en que aparecen en cada .pv
q1='RESULT not attacker(m_secreto[]) is'
q2='RESULT event(ReceptorAcepta(x)) ==> event(EmisorAprueba(x)) is'
q3='RESULT event(ReceptorAceptaCompleto(i,k,x,hc_2)) ==> event(EmisorApruebaCompleto(i,k,x,hc_2)) is'
q4='RESULT inj-event(ReceptorAcepta(x)) ==> inj-event(EmisorAprueba(x)) is'
q4b='RESULT (even event(ReceptorAcepta(x)) ==> event(EmisorAprueba(x)) is'
q5='RESULT event(ReceptorFirmaValida(x)) ==> event(EmisorAprueba(x)) is'

# esperado <r1> <r2> <r3> <r4> <r5>: arma las lineas RESULT esperadas
esperado() {
  printf '%s %s.\n%s %s.\n%s %s.\n%s %s.\n' "$q1" "$1" "$q2" "$2" "$q3" "$3" "$q4" "$4"
  # si la inyectiva cae, ProVerif agrega la linea "(even ...)" con la no inyectiva
  if [ "$4" = false ]; then printf '%s %s.)\n' "$q4b" "$2"; fi
  printf '%s %s.\n' "$q5" "$5"
}

verificar() {
  local archivo=$1 esp=$2 obt
  obt=$(timeout "$LIMITE" "$PV" -lib "$DIR/comun.pvl" "$DIR/$archivo" 2>&1 | grep '^RESULT')
  if [ "$obt" = "$esp" ]; then
    echo "OK     $archivo"
  else
    echo "FALLA  $archivo"
    diff <(printf '%s\n' "$esp") <(printf '%s\n' "$obt") | sed 's/^/       /'
    fallos=1
  fi
}

if ! command -v "$PV" >/dev/null 2>&1; then
  echo "No se encontro proverif ($PV)." >&2
  exit 1
fi

# Modelo principal y codigo corto: todo cierto
verificar apertura-aprobada.pv              "$(esperado true true true true true)"
verificar apertura-aprobada-codigo-corto.pv "$(esperado true true true true true)"

# Controles de sanidad: el atacante debe ganar
verificar apertura-aprobada-sin-codigo.pv               "$(esperado false true true true true)"
verificar mutantes/codigo-corto-sin-verificar-c.pv      "$(esperado false true true true true)"
verificar mutantes/codigo-corto-revela-antes.pv         "$(esperado false true true true true)"

# Mutantes del modelo principal (ver LEEME.md)
verificar mutantes/sin-huella.pv                        "$(esperado true false false false false)"
verificar mutantes/sin-pkr-en-a.pv                      "$(esperado true true true true false)"
verificar mutantes/sin-id-en-info.pv                    "$(esperado true true true true true)"

# Control de alcance: la corrida honesta llega al final
verificar alcance.pv "$(printf '%s\n' \
  'RESULT not event(EmisorAprueba(x)) is false.' \
  'RESULT not event(ReceptorFirmaValida(x)) is false.' \
  'RESULT not event(ReceptorAcepta(x)) is false.')"

if [ "$fallos" -ne 0 ]; then
  echo "Hay resultados distintos de los esperados."
  exit 1
fi
echo "Todos los resultados coinciden con lo esperado."
