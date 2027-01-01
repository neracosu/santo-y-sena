#!/usr/bin/env bash
# Corre todos los modelos ProVerif (apertura aprobada, aprobacion local, la
# puerta y los aprobadores de respaldo) y
# compara cada linea RESULT con la esperada. Sale con 1 si algo difiere.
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
  # los nombres de las consultas de secreto llevan sus variables de sesion
  # entre corchetes (k_tel[cod = v,...]): se quitan para comparar
  obt=$(timeout "$LIMITE" "$PV" -lib "$DIR/comun.pvl" "$DIR/$archivo" 2>&1 | grep '^RESULT' |
        sed -E 's/^(RESULT not attacker\([a-z_]+)\[[^]]*\]/\1[]/')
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

# ---------- Aprobacion local v1 (ESPECIFICACION.md, seccion 11) ----------

l1='RESULT not attacker(k_tel[]) is'
l2='RESULT not attacker(dk[]) is'
l3='RESULT not attacker(clave_generada[]) is'
l4='RESULT inj-event(AgenteAcepta(i,t,d_2)) ==> inj-event(TelefonoAprueba(i,t,d_2)) is'
l4n='event(AgenteAcepta(i,t,d_2)) ==> event(TelefonoAprueba(i,t,d_2)) is'
l5='RESULT event(AgenteEmpareja(i,p)) ==> event(PersonaConfirma(i,p)) is'

# esperado_local <k_tel> <dk> <clave> <inj> <no-inj> <empareja>; clave "-" la omite
esperado_local() {
  printf '%s %s.\n%s %s.\n' "$l1" "$1" "$l2" "$2"
  if [ "$3" != - ]; then printf '%s %s.\n' "$l3" "$3"; fi
  printf '%s %s.\n' "$l4" "$4"
  # si la inyectiva cae, ProVerif agrega la no inyectiva: "(even" si tambien
  # cae, "(but" si sigue cierta
  if [ "$4" = false ]; then
    if [ "$5" = false ]; then printf 'RESULT (even %s %s.)\n' "$l4n" "$5"
    else printf 'RESULT (but %s %s.)\n' "$l4n" "$5"; fi
  fi
  printf '%s %s.\n' "$l5" "$6"
}

verificar aprobacion-local.pv                      "$(esperado_local true true true true true true)"
verificar mutantes/local-sin-frase-al-emparejar.pv  "$(esperado_local false false false false false false)"
verificar mutantes/local-sin-codigo.pv              "$(esperado_local false false false false false false)"
verificar mutantes/local-sin-un-solo-uso.pv         "$(esperado_local true true true false true true)"
verificar mutantes/local-sin-autenticar-solicitud.pv "$(esperado_local false false - true true true)"
verificar mutantes/local-registro-sin-separar.pv     "$(esperado_local false false - true true true)"
# defensa en profundidad: no cae ninguna consulta (ver LEEME.md)
verificar mutantes/local-sin-id-en-desbloqueo.pv    "$(esperado_local true true true true true true)"

verificar alcance-local.pv "$(printf '%s\n' \
  'RESULT not event(AgenteEmpareja(i,p)) is false.' \
  'RESULT not event(TelefonoAprueba(i,t,d_2)) is false.' \
  'RESULT not event(AgenteAcepta(i,t,d_2)) is false.' \
  'RESULT not event(AgenteDesbloquea(i)) is false.')"

# ---------- La puerta, entrega 2 (ESPECIFICACION.md, seccion 13) ----------

pa1='RESULT event(AgenteDaDeAlta(nom,k,cod_2)) ==> event(DuenoConfirma(nom,cod_2)) is'
pa2='RESULT event(AgenteDaDeAlta(nom,k,cod_2)) ==> event(MiembroCrea(nom,k)) is'
pb='RESULT inj-event(PuertaDaPase(p_2,s_5,ip_1)) ==> inj-event(MiembroAprueba(p_2,e,s_5,(nv,ip_1),num)) || event(Corrupta(p_2)) is'
pbn='event(PuertaDaPase(p_2,s_5,ip_1)) ==> event(MiembroAprueba(p_2,e,s_5,(nv,ip_1),num)) || event(Corrupta(p_2)) is'
pc='RESULT event(PuertaDaPase(p_2,s_5,ip_1)) ==> (event(MiembroAprueba(p_2,e,s_5,(nv,ip_1),num)) && event(MiembroMira(p_2,ip_1,num))) || event(TelefonoPide(p_2,ip_1)) || event(Corrupta(p_2)) is'
pd='RESULT not attacker(clave_web[]) is'
pe='RESULT event(PuertaDaPase(p_2,s_5,ip_1)) ==> event(DuenoDaSistema(p_2,s_5)) is'

# esperado_puerta <a1> <a2> <b> <b no inyectiva> <c> <d> <e>; "-" en b y c las
# omite (los mutantes del alta no las llevan, ver LEEME.md)
esperado_puerta() {
  printf '%s %s.\n%s %s.\n' "$pa1" "$1" "$pa2" "$2"
  if [ "$3" != - ]; then
    printf '%s %s.\n' "$pb" "$3"
    if [ "$3" = false ]; then
      if [ "$4" = false ]; then printf 'RESULT (even %s %s.)\n' "$pbn" "$4"
      else printf 'RESULT (but %s %s.)\n' "$pbn" "$4"; fi
    fi
  fi
  if [ "$5" != - ]; then printf '%s %s.\n' "$pc" "$5"; fi
  printf '%s %s.\n%s %s.\n' "$pd" "$6" "$pe" "$7"
}

verificar puerta-miembros.pv                          "$(esperado_puerta true true true true true true true)"
verificar mutantes/puerta-sin-codigo-alta.pv          "$(esperado_puerta false false - - - true true)"
verificar mutantes/puerta-alta-sin-sello.pv           "$(esperado_puerta true false - - - true true)"
verificar mutantes/puerta-sin-numero.pv               "$(esperado_puerta true true true true false true true)"
verificar mutantes/puerta-vale-sin-host.pv            "$(esperado_puerta true true true true true true false)"
verificar mutantes/puerta-entrada-sin-un-solo-uso.pv  "$(esperado_puerta true true false true true true true)"

verificar alcance-puerta.pv "$(printf '%s\n' \
  'RESULT not event(AgenteDaDeAlta(nom,k,cod_2)) is false.' \
  'RESULT not event(MiembroAprueba(nom,e,s_5,d_2,num)) is false.' \
  'RESULT not event(MiembroMira(nom,ip_1,num)) is false.' \
  'RESULT not event(NavegadorEntra(ip_1)) is false.' \
  'RESULT not event(TelefonoEntra(ip_1)) is false.')"

# ---------- Aprobadores de respaldo (ESPECIFICACION.md, "Aprobadores de respaldo (fase 3)") ----------

r1='RESULT not attacker(m_secreto[]) is'
r2='RESULT event(ReceptorAceptaCompleto(i,k,x,hc_5)) ==> event(EmisorApruebaCompleto(i,k,x,hc_5)) is'
r3='RESULT event(ReceptorAceptaRespaldo(i,k,kb,x,hc_5)) ==> event(EmisorDelega(i,k,kb,hc_5)) is'
r4='RESULT event(ReceptorAceptaRespaldo(i,k,spk(ssk_b[]),x,hc_5)) ==> event(RespaldoAprueba(i,k,spk(ssk_b[]),x,hc_5)) is'
r4i='RESULT inj-event(ReceptorAceptaRespaldo(i,k,spk(ssk_b[]),x,hc_5)) ==> inj-event(RespaldoAprueba(i,k,spk(ssk_b[]),x,hc_5)) is'
r5='RESULT event(ReceptorAbre(i,k,x,hc_5)) ==> event(EmisorApruebaCompleto(i,k,x,hc_5)) || (event(EmisorDelega(i,k,kb,hc_5)) && event(RespaldoAprueba(i,k,kb,x,hc_5))) || event(EmisorDelegaClase(i,k,kb,hc_5,true)) is'
r6='RESULT event(ReceptorFirmaRespaldoValida(i,k,kb,x,hc_5)) ==> event(EmisorDelega(i,k,kb,hc_5)) is'
r6b='RESULT event(ReceptorFirmaRespaldoValida(i,k,spk(ssk_b[]),x,hc_5)) ==> event(RespaldoAprueba(i,k,spk(ssk_b[]),x,hc_5)) is'

# esperado_respaldo <Q1> <Q2> <Q3> <Q4> <Q4 inyectiva> <Q5> <Q6 delegacion> <Q6 respaldo>
# (en ningun mutante cae la inyectiva, asi que no hay linea "(even ...)")
esperado_respaldo() {
  printf '%s %s.\n%s %s.\n%s %s.\n%s %s.\n%s %s.\n%s %s.\n%s %s.\n%s %s.\n' \
    "$r1" "$1" "$r2" "$2" "$r3" "$3" "$r4" "$4" "$r4i" "$5" "$r5" "$6" "$r6" "$7" "$r6b" "$8"
}

verificar apertura-respaldo.pv                     "$(esperado_respaldo true true true true true true true true)"
verificar apertura-respaldo-codigo-corto.pv        "$(esperado_respaldo true true true true true true true true)"
# control: sin la llamada, el atacante con el enlace gana
verificar mutantes/respaldo-sin-codigo.pv          "$(esperado_respaldo false true true true true true true true)"
verificar mutantes/respaldo-sin-delegacion.pv      "$(esperado_respaldo true true false true true false false true)"
verificar mutantes/respaldo-delegacion-general.pv  "$(esperado_respaldo true true false true true false false true)"
# defensa en profundidad: no cae ninguna consulta (ver LEEME.md)
verificar mutantes/respaldo-firma-sin-d.pv         "$(esperado_respaldo true true true true true true true true)"

verificar alcance-respaldo.pv "$(printf '%s\n' \
  'RESULT not event(EmisorDelega(i,k,kb,hc_3)) is false.' \
  'RESULT not event(RespaldoAprueba(i,k,kb,x,hc_3)) is false.' \
  'RESULT not event(ReceptorFirmaRespaldoValida(i,k,kb,x,hc_3)) is false.' \
  'RESULT not event(ReceptorAceptaRespaldo(i,k,kb,x,hc_3)) is false.' \
  'RESULT not event(ReceptorAceptaCompleto(i,k,x,hc_3)) is false.' \
  'RESULT not event(ReceptorAbre(i,k,x,hc_3)) is false.')"

if [ "$fallos" -ne 0 ]; then
  echo "Hay resultados distintos de los esperados."
  exit 1
fi
echo "Todos los resultados coinciden con lo esperado."
