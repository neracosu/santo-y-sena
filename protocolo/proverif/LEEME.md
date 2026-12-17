# Modelo formal en ProVerif: «apertura aprobada» v1 y «aprobación local» v1

Modelos de los protocolos de `protocolo/ESPECIFICACION.md` (§4–§8, apertura aprobada; §11, aprobación local de la
fase 1b) para el verificador [ProVerif](https://bblanche.gitlabpages.inria.fr/proverif/) 2.05. La aprobación local
tiene su propia sección: [Aprobación local v1](#aprobación-local-v1-fase-1b).

| Archivo | Qué es | Secreto | P2 |
|---|---|---|---|
| `comun.pvl` | Declaraciones comunes: canales, secreto, tipos, primitivas, eventos. Se carga con `-lib`. | | |
| `apertura-aprobada.pv` | El protocolo, con el código como canal perfecto. | `true` | `true` |
| `apertura-aprobada-codigo-corto.pv` | El protocolo con código de 4 dígitos y fuerza bruta del atacante. | `true` | `true` |
| `apertura-aprobada-sin-codigo.pv` | Control: E aprueba **sin** la llamada de voz. | `false` | `true` |
| `mutantes/codigo-corto-sin-verificar-c.pv` | Código corto; E no verifica el compromiso `C`. | `false` | `true` |
| `mutantes/codigo-corto-revela-antes.pv` | Código corto; R revela `pk_R`, `n_R` antes de recibir `n_E`. | `false` | `true` |
| `mutantes/sin-huella.pv` | R no verifica la huella de `IK_E`. | `true` | `false` |
| `mutantes/sin-pkr-en-a.pv` | `A` (lo que firma E) no incluye `pk_R`. | `true` | `false` solo a nivel de firma |
| `mutantes/sin-id-en-info.pv` | El `info` de HPKE no incluye `id`. | `true` | `true` |
| `alcance.pv` | Control de alcance: la corrida honesta llega al final. | | |
| `aprobacion-local.pv` y `mutantes/local-*.pv`, `alcance-local.pv` | Aprobación local v1 (§11): ver su sección. | | |
| `verificar.sh` | Corre todo y compara cada `RESULT` con lo esperado. | | |

## Cómo correrlo

```sh
protocolo/proverif/verificar.sh
```

Imprime `OK` o `FALLA` por archivo (con el `diff` de las líneas `RESULT`) y sale con `1` si algo difiere.
Todo junto tarda unos 12 segundos. Un archivo suelto:

```sh
proverif -lib protocolo/proverif/comun.pvl protocolo/proverif/apertura-aprobada.pv | grep RESULT
```

Resultado del modelo principal (todas las líneas en `is true.`):

```
RESULT not attacker(m_secreto[]) is true.
RESULT event(ReceptorAcepta(x)) ==> event(EmisorAprueba(x)) is true.
RESULT event(ReceptorAceptaCompleto(i,k,x,hc_2)) ==> event(EmisorApruebaCompleto(i,k,x,hc_2)) is true.
RESULT inj-event(ReceptorAcepta(x)) ==> inj-event(EmisorAprueba(x)) is true.
RESULT event(ReceptorFirmaValida(x)) ==> event(EmisorAprueba(x)) is true.
```

## Consultas

- **P1 y P3**: `query attacker(m_secreto)`. P3 (S sin el enlace) queda cubierta porque el atacante del
  modelo es más fuerte: tiene el enlace.
- **P2** en cuatro formas: la del plan (`ReceptorAcepta(pk_R) ==> EmisorAprueba(pk_R)`, con el evento de R
  al final, tras descifrar `m`); la de la especificación con todos los valores (`id`, `IK_E`, `pk_R`,
  `H(nonce || c)`); la inyectiva; y **a nivel de firma** (`ReceptorFirmaValida`, emitido apenas R verifica la
  firma del paso 6.2, antes de abrir HPKE).

## El compromiso previo, en dos mitades

El código mide 4 dígitos: si alguien puede elegir un valor **después** de conocer todo lo demás que entra
en `h_codigo`, puede probar 10⁴ valores sin hablar con nadie hasta que el código le salga igual al que
dicta el R honesto. La especificación lo impide con dos reglas, una por lado:

1. **R se compromete antes de `n_E`** (E verifica `C`, paso 3). Un R falso que ya vio `n_E` no puede elegir
   su `n_R` a la medida: `C = H(pk_R || n_R)` lo fijó antes. Sin esta mitad, el atacante pide su propia
   aprobación con un `n_R` forjado (`mutantes/codigo-corto-sin-verificar-c.pv`; la traza usa `forjar_nR`).
2. **R revela después de recibir `n_E`** (paso 2). Un E falso (el atacante en medio, frente al R honesto) no
   puede elegir el `n_E` que le manda a R conociendo ya `pk_R` y `n_R`. Sin esta mitad, el atacante fuerza
   que el código del R honesto sea igual al de su propia sesión ante E
   (`mutantes/codigo-corto-revela-antes.pv`; la traza usa `forjar_nE`).

`apertura-aprobada-codigo-corto.pv` lo verifica: por la voz viaja `corto(h_codigo(...))`, de tipo `codigo4`, y
el atacante tiene dos funciones que modelan la fuerza bruta sobre el **último** valor que elige:

```
equation corto(h_codigo(i, k, p, ne, forjar_nR(i, k, p, ne, t))) = t.
equation corto(h_codigo(i, k, p, forjar_nE(i, k, p, nr, t), nr)) = t.
```

Con las dos mitades, el secreto y P2 dan `true`; quitando cualquiera de las dos, el secreto da `false` con traza.

Ese modelo usa `set preciseActions = true.`: sin la opción, ProVerif responde «cannot be proved» por un
ataque falso de su abstracción (en las cláusulas de Horn una misma sesión de R puede «repetirse» con otro
`n_E` después de haber revelado `n_R`, y el atacante usa `forjar_nE` con un `n_R` que en la ejecución real
todavía no conoce; ProVerif no logra reconstruir esa traza). La opción no oculta ataques reales.

## Lo que NO verifica ningún modelo: el tope de 5 intentos

**El tope de 5 fallos por invitación es un argumento en papel: ningún modelo lo verifica.** Tampoco el
azar: que un atacante que no puede adaptar nada acierte el código de 4 dígitos con probabilidad 1/10 000 por
intento. ProVerif es simbólico: en el modelo de código corto el atacante solo «acierta» con `forjar_*` (cuando
puede elegir tarde) y nunca por suerte. El argumento: cada intento fallido cuenta en E, que al quinto borra
`k_aprob`, así que la probabilidad total de acertar al azar es a lo sumo 5/10 000.

## Mutantes del modelo principal: qué consulta cae

| Mutante | Cae | Por qué |
|---|---|---|
| `sin-huella` | Las cuatro formas de P2 (`false`). El secreto sigue `true`. | El servidor le entrega a R un `IK_E` y un `c` propios, firma con su clave y R acepta algo que E nunca aprobó. `m` no se filtra: E nunca entrega `k_aprob` a nadie que no haya aprobado. |
| `sin-pkr-en-a` | Solo P2 a nivel de firma (`false`). | Sin `pk_R` en `A`, la firma de una aprobación para otro R vale también para este. La P2 final se salva porque R necesita el `k_aprob` verdadero para descifrar el `c` ligado por la firma, y ese `k_aprob` solo llega cifrado a un `pk_R` aprobado. |
| `sin-id-en-info` | Ninguna. | En el modelo, `id` ya va en el `aad` de HPKE (dentro de `A`) y en la sal de HKDF; ponerlo también en `info` es redundante aquí. Se mantiene por la especificación (separación de dominios a nivel de HPKE). |

## Control de alcance

`alcance.pv` es el modelo principal con consultas de alcanzabilidad. Debe dar, cada una con «A trace has
been found»:

```
RESULT not event(EmisorAprueba(x)) is false.
RESULT not event(ReceptorFirmaValida(x)) is false.
RESULT not event(ReceptorAcepta(x)) is false.
```

O sea, R sí llega a abrir cuando E lo aprueba: las correspondencias de P2 no son ciertas en el vacío.

## Qué modela

- **Atacante**: el canal público `c` es la red y el servidor S. Recibe el `registro`, retransmite, altera,
  repite o inventa cualquier mensaje. Además recibe el **enlace completo** (`id`, `k_enlace`, `huella`):
  el grupo donde se mandó el enlace se filtró.
- **Llamada de voz**: canal privado `voz` de R hacia E, que el atacante no lee ni escribe (§2). Lleva el
  código: el hash completo `h_codigo(id, IK_E, pk_R, n_E, n_R)` en el modelo principal y `corto(...)` en el de
  código corto. R dicta el código en paralelo, sin quedarse esperando a que E lo reciba: un canal privado de
  ProVerif bloquea al emisor hasta que alguien lee, y con esa escritura bloqueante `sin-huella` daba «cannot be
  proved» sin traza (ProVerif no llegaba a reconstruir el ataque; no es que el modelo lo escondiera).
- **Enlace para el R honesto**: canal privado `enlace_r`. R recibe el enlace auténtico (§9: la confianza
  inicial en el enlace queda fuera).
- **E**: una identidad `IK_E`, un número ilimitado de invitaciones (todas con el mismo `m_secreto`) y, por
  invitación, un número ilimitado de solicitudes. Por cada una: recibe `C`, recién entonces elige `n_E`,
  verifica `C` contra `pk_R, n_R`, recibe el código por `voz`, lo compara y solo entonces firma `A` y cifra
  `k_aprob` con HPKE bajo `pk_R`.
- **R**: un número ilimitado de sesiones. Verifica la huella antes de mostrar el código, se compromete, recibe
  `n_E`, revela, dicta el código, verifica la firma sobre `A` (que reconstruye con su `pk_R` y `H(nonce || c)`
  del registro recibido), abre `k_aprob`, deriva `K` y descifra con la cabecera como `aad`.

## Qué abstrae

- **Tope de intentos, una solicitud activa, vencimientos y borrado de `k_aprob`**: no se modelan. E acepta
  solicitudes sin límite, lo que le da más poder al atacante. `vence` es un valor público por invitación, sin reloj.
- **Primitivas ideales** (modelo simbólico de Dolev-Yao): hashes sin colisiones ni preimágenes (salvo la
  fuerza bruta explícita sobre `corto`), AEAD, HPKE y firma perfectos. Cada etiqueta de dominio de los hashes
  es una función distinta (`h_compromiso`, `h_codigo`, `huella`, `h_cifrado`); `HKDF` es `hkdf_secreto`. La
  firma no oculta el mensaje. HPKE junta `enc` y `ct` en un solo término. La huella truncada a 16 bytes se
  modela como un hash de `IK_E`. La fuerza bruta sobre `pk_R` (además de `n_R`) no se modela aparte: es el
  mismo caso que `forjar_nR`, porque `C` fija a ambos.
- **Codificación**: los mensajes llevan una constante de tipo (`t_solicitud`, `t_reto`, ...) que representa
  los nombres de campo del JSON de §6. Los tamaños, base64url y la verificación estricta de Ed25519 quedan
  fuera del modelo.
- **Longitud de `m`**: el modelo simbólico no ve longitudes (§9 ya declara que se revela).
- **Dispositivos tomados y llamada comprometida** (§9): fuera del modelo.

## Aprobación local v1 (fase 1b)

Modelo de la §11 de la especificación: emparejar el teléfono y aprobar solicitudes del agente con la passkey.

| Archivo | Qué es | `k_tel` | `dk` | clave generada | Inyectiva | Emparejar |
|---|---|---|---|---|---|---|
| `aprobacion-local.pv` | El protocolo. | `true` | `true` | `true` | `true` | `true` |
| `mutantes/local-sin-frase-al-emparejar.pv` | El agente empareja sin la frase. | `false` | `false` | `false` | `false` | `false` |
| `mutantes/local-sin-codigo.pv` | El agente no pide el código de 6 dígitos. | `false` | `false` | `false` | `false` | `false` |
| `mutantes/local-sin-un-solo-uso.pv` | El agente acepta varias respuestas por solicitud. | `true` | `true` | `true` | `false` (la no inyectiva sigue `true`) | `true` |
| `mutantes/local-sin-autenticar-solicitud.pv` | La solicitud va en HPKE base: el teléfono no sabe si la mandó el agente. | `false` | `false` | (sin consulta) | `true` | `true` |
| `mutantes/local-sin-id-en-desbloqueo.pv` | El `info` del HPKE de `K_tel` sin `id`. | `true` | `true` | `true` | `true` | `true` |
| `alcance-local.pv` | Control de alcance: empareja, aprueba, acepta y desbloquea. | | | | | |

Resultado del modelo (cada nombre secreto sale con sus variables de sesión entre corchetes, que `verificar.sh`
quita para comparar):

```
RESULT not attacker(k_tel[...]) is true.
RESULT not attacker(dk[]) is true.
RESULT not attacker(clave_generada[...]) is true.
RESULT inj-event(AgenteAcepta(i,t,d_2)) ==> inj-event(TelefonoAprueba(i,t,d_2)) is true.
RESULT event(AgenteEmpareja(i,p)) ==> event(PersonaConfirma(i,p)) is true.
```

Cada archivo tarda menos de 2 segundos.

### Qué modela

- **Atacante**: el canal público `c` es el relevo y la red, y también **la IA**: abre su propia conexión al socket
  del agente (por `c`) y le pide emparejar o cualquier solicitud (`op_pedir` con el tipo y el detalle que quiera),
  pero no conoce la frase. Recibe además el **enlace de emparejar completo** (`idSesion`, `pkAgente`, `secreto`) y la
  **bóveda en disco** (las ranuras y el contenido cifrados). El mensaje de emparejar y las respuestas del teléfono
  viajan en claro (en la especificación van además en HPKE para `pkAgente`): el atacante ve más que en la realidad.
- **Persona**: escribe la frase por su conexión al socket (canal privado `sock`), lee el enlace en su terminal
  (`terminal`), se lo muestra al teléfono (`qr`), lee el código en la pantalla del teléfono (`pantalla`) y lo escribe
  en `sock`. El evento `PersonaConfirma(idSesion, spki)` dice «en la sesión `idSesion`, la persona confirmó el código del
  teléfono que tiene en la mano, cuya passkey es `spki`». El agente acepta el código solo por la conexión que
  presentó la frase (§11.4). Los cuatro canales son privados: ni el relevo ni la IA los leen ni los escriben.
- **Agente**: una clave X25519 `skAgente`. Por cada emparejamiento (por la conexión de la persona o por la de la IA,
  elegida con el canal privado `conexion` para que el proceso se escriba una vez): exige la frase, crea `idSesion` y
  `secreto`, verifica el `mac`, pide el código por la **misma** conexión, lo compara, crea `K_tel`, publica la ranura
  y manda `K_tel` en HPKE auth para la llave de entrega. Después atiende solicitudes sin límite para ese teléfono:
  `pk_efimera` nueva, solicitud en HPKE auth para la llave de lectura, **una** respuesta, verificación de la firma de
  la passkey sobre el `challenge`, y según el tipo abre la ranura con `K_tel` o genera, guarda y entrega la clave.
- **Teléfono**: recibe el enlace por `qr`, crea passkey, `credId`, llaves de lectura (X25519 y P-256) y de entrega,
  manda la transcripción con el `mac`, muestra el código, abre `K_tel` (solo si viene del `pkAgente` del enlace) y
  aprueba toda solicitud autenticada por el agente (aprobar todo le da más al atacante que rechazar).

### Qué abstrae

- **El código** es el hash completo `codigo_emp(secreto, transcripcion)`: sin colisiones. **Que el atacante con el
  enlace acierte el código de 6 dígitos es un argumento en papel**: no puede elegir la transcripción del teléfono
  honesto (no la conoce: va cifrada para el agente) y tiene un solo intento por sesión, así que acierta con
  probabilidad 1/10⁶ por sesión.
- **WebAuthn** se reduce a una firma de la passkey sobre `(et_webauthn, reto(solicitud))`: `rpIdHash`, las marcas
  UP y UV, `type`, `origin` y el contador son constantes. El contador no se modela (las passkeys sincronizadas dan 0);
  el «un solo uso» lo da que cada solicitud acepte una sola respuesta.
- **Vencimientos, antifatiga, reinicios y el estado de la bóveda** (abierta o no) no se modelan: el agente usa `dk`
  siempre, y acepta solicitudes sin límite, lo que le da más al atacante.
- **Un teléfono por emparejamiento**: cada solicitud va al teléfono de ese emparejamiento. Con dos teléfonos, cada uno
  tiene su `K_tel` y su ranura; el agente abre la ranura del `credId` que firmó.
- **Detalle**: todos los tipos llevan `pk_efimera` en el modelo (en la especificación solo `desbloquear`); el teléfono
  sella `K_tel` solo en `desbloquear`. La cabecera y el descriptor de la ranura son una constante pública.
- **HPKE**: el modo auth se modela ideal (sin compromiso de la llave del receptor, KCI: ver §11.10 de la
  especificación). La clave generada va en HPKE base en el modelo (la especificación usa auth; para el secreto da
  igual).
- **Primitivas ideales** como en la apertura aprobada; Argon2id es una función `argon(frase)` y la frase no se adivina.

### Mutantes: qué consulta cae

| Mutante | Cae | Por qué |
|---|---|---|
| `local-sin-frase-al-emparejar` | La correspondencia del emparejamiento, y con ella todo. | La IA abre su conexión, pide emparejar, hace de teléfono con un autenticador suyo, calcula el código y lo escribe por su propia conexión. El agente le entrega `K_tel` (ranura en disco → `dk` → clave generada) y acepta las aprobaciones de su passkey. |
| `local-sin-codigo` | La correspondencia del emparejamiento, y con ella todo. | El relevo tiene el enlace filtrado: manda su propia transcripción con un `mac` válido y el agente la empareja. El `mac` solo protege si el enlace no se filtró. |
| `local-sin-un-solo-uso` | Solo la inyectiva. | El relevo repite la respuesta del teléfono y el agente acepta dos veces una sola aprobación (dos permisos, dos generaciones). La no inyectiva sigue cierta. |
| `local-sin-autenticar-solicitud` | `k_tel` y `dk`. | El relevo conoce `pkLecturaX25519` y fabrica un `desbloquear` con su propia `pk_efimera`: el teléfono, al aprobarlo, le sella `K_tel`. Por eso la solicitud va en HPKE auth desde `pkAgente` (§11.5). La consulta de la clave generada se quitó de este mutante: no termina (la saturación no converge cuando el atacante puede hacer firmar al teléfono solicitudes arbitrarias) y no hace falta, porque con `dk` el atacante abre la clave guardada en la bóveda. |
| `local-sin-id-en-desbloqueo` | Ninguna. | `pk_efimera` es nueva en cada solicitud: un `K_tel` sellado para una solicitud no se abre en otra aunque el `info` no lleve `id`. El `id` queda como defensa en profundidad (separación de dominios), igual que `sin-id-en-info` en la apertura aprobada. Lo que impide la repetición de `K_tel` entre solicitudes es la `pk_efimera` de un solo uso (§11.5) y el «un solo uso» de la respuesta. |

### Control de alcance

`alcance-local.pv` es el modelo con consultas de alcanzabilidad; cada una da «A trace has been found»:

```
RESULT not event(AgenteEmpareja(i,p)) is false.
RESULT not event(TelefonoAprueba(i,t,d_2)) is false.
RESULT not event(AgenteAcepta(i,t,d_2)) is false.
RESULT not event(AgenteDesbloquea(i)) is false.
```

`AgenteDesbloquea` llega solo si el agente abrió la ranura con el `K_tel` que le selló el teléfono: la corrida honesta
completa existe.

## Instalación (sin root)

`opam install proverif` pide `lablgtk` (GTK, paquetes del sistema) solo para la interfaz gráfica.
Se instaló así, todo en el espacio del usuario:

```sh
# opam oficial (binario estático) en ~/.local/bin/opam
opam init -y --disable-sandboxing --bare
opam switch create default ocaml-base-compiler --no-depexts -y
eval $(opam env --switch=default)
opam install -y ocamlfind
cd ~/.local/src && opam source proverif          # tarball oficial 2.05, con su suma
cd proverif.2.05 && ./build -nointeract          # sin interfaz gráfica
ln -s ~/.local/src/proverif.2.05/proverif ~/.local/bin/proverif
```
