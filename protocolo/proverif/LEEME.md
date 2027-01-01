# Modelo formal en ProVerif: «apertura aprobada» v1, «aprobación local» v1, la puerta y los respaldos

Modelos de los protocolos de `protocolo/ESPECIFICACION.md` (§4–§8, apertura aprobada; §11, aprobación local de la
fase 1b; §13, la puerta, entrega 2; «Aprobadores de respaldo (fase 3)») para el verificador
[ProVerif](https://bblanche.gitlabpages.inria.fr/proverif/) 2.05. La aprobación local, la puerta y los respaldos
tienen su propia sección: [Aprobación local v1](#aprobación-local-v1-fase-1b),
[La puerta, entrega 2](#la-puerta-entrega-2-miembros) y
[Aprobadores de respaldo](#aprobadores-de-respaldo-fase-3).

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
| `puerta-miembros.pv` y `mutantes/puerta-*.pv`, `alcance-puerta.pv` | La puerta, entrega 2 (§13): ver su sección. | | |
| `apertura-respaldo.pv`, `apertura-respaldo-codigo-corto.pv`, `mutantes/respaldo-*.pv`, `alcance-respaldo.pv` | Aprobadores de respaldo (fase 3): ver su sección. | | |
| `verificar.sh` | Corre todo y compara cada `RESULT` con lo esperado. | | |

## Cómo correrlo

```sh
protocolo/proverif/verificar.sh
```

Imprime `OK` o `FALLA` por archivo (con el `diff` de las líneas `RESULT`) y sale con `1` si algo difiere.
Todo junto tarda unos tres minutos; casi todo ese tiempo es de los modelos de la puerta (ningún archivo pasa
de un minuto). Un archivo suelto:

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
| `mutantes/local-registro-sin-separar.pv` | La prueba de alta usa el `info` de una solicitud. | `false` | `false` | (sin consulta) | `true` | `true` |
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
- **Prueba de alta en el relevo** (`Registrar`): para probar quién es, el agente sella su llave Ed25519 en HPKE modo
  auth, con su `skAgente`, hacia una llave que le da el relevo. El relevo es el atacante, así que es un **oráculo**:
  elige la llave destino (`pkR`) y también el contenido (`pkEd`, más de lo que puede en la realidad) y recibe el
  sellado, cuantas veces quiera. Lo único que lo separa de una solicitud es el `info` (`et_registro`, «SyS v1
  relevo» ‖ «registro»). El oráculo está también en `alcance-local.pv`, `puerta-miembros.pv` y `alcance-puerta.pv`: es el mismo
  agente y la misma `skAgente`, y los controles de alcance tienen que ser el mismo sistema que comprueban. En los de
  la puerta el modo auth se declara solo para este oráculo. Allí el oráculo no puede hacer caer ninguna consulta (nada
  abre en modo auth: las solicitudes van en modo base), así que la evidencia de que la etiqueta separa está en los
  modelos locales, donde el teléfono sí abre en modo auth: `aprobacion-local.pv` y su mutante (`alcance-local.pv` lleva
  el mismo oráculo, pero solo comprueba alcanzabilidad).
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
- **Acuse, respaldo y depósitos firmados del relevo** no se modelan: son disponibilidad y abuso (que no se pierdan
  solicitudes y que nadie ajeno ocupe o llene buzones), no secreto ni autenticidad, y el relevo ya es el canal del
  atacante.
- **Primitivas ideales** como en la apertura aprobada; Argon2id es una función `argon(frase)` y la frase no se adivina.

### Mutantes: qué consulta cae

| Mutante | Cae | Por qué |
|---|---|---|
| `local-sin-frase-al-emparejar` | La correspondencia del emparejamiento, y con ella todo. | La IA abre su conexión, pide emparejar, hace de teléfono con un autenticador suyo, calcula el código y lo escribe por su propia conexión. El agente le entrega `K_tel` (ranura en disco → `dk` → clave generada) y acepta las aprobaciones de su passkey. |
| `local-sin-codigo` | La correspondencia del emparejamiento, y con ella todo. | El relevo tiene el enlace filtrado: manda su propia transcripción con un `mac` válido y el agente la empareja. El `mac` solo protege si el enlace no se filtró. |
| `local-sin-un-solo-uso` | Solo la inyectiva. | El relevo repite la respuesta del teléfono y el agente acepta dos veces una sola aprobación (dos permisos, dos generaciones). La no inyectiva sigue cierta. |
| `local-sin-autenticar-solicitud` | `k_tel` y `dk`. | El relevo conoce `pkLecturaX25519` y fabrica un `desbloquear` con su propia `pk_efimera`: el teléfono, al aprobarlo, le sella `K_tel`. Por eso la solicitud va en HPKE auth desde `pkAgente` (§11.5). La consulta de la clave generada se quitó de este mutante: no termina (la saturación no converge cuando el atacante puede hacer firmar al teléfono solicitudes arbitrarias) y no hace falta, porque con `dk` el atacante abre la clave guardada en la bóveda. |
| `local-registro-sin-separar` | `k_tel` y `dk`. | El relevo pide una prueba de alta hacia `pkLecturaX25519` y pone como «llave» un `desbloquear` con su propia `pk_efimera`: con el `info` de una solicitud, el teléfono la toma por auténtica (viene del agente) y, al aprobarla, le sella `K_tel`. Por eso la prueba de alta lleva su propio `info`. Sin la consulta de la clave generada, por lo mismo que en `local-sin-autenticar-solicitud`. |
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

## La puerta, entrega 2 (miembros)

Modelo de la §13 de la especificación: el alta de un miembro del equipo, su entrada a un sistema (con QR desde una
computadora o desde el teléfono), el vale firmado que la puerta canjea por el pase, y la clave del sistema.

| Archivo | Qué es | (a1) | (a2) | (b) | (c) | (d) | (e) |
|---|---|---|---|---|---|---|---|
| `puerta-miembros.pv` | El protocolo. | `true` | `true` | `true` | `true` | `true` | `true` |
| `mutantes/puerta-sin-codigo-alta.pv` | El dueño aprueba el alta sin comparar el código. | `false` | `false` | (sin consulta) | (sin consulta) | `true` | `true` |
| `mutantes/puerta-alta-sin-sello.pv` | El alta viaja en claro, sin el sello para `pkAgente`. | `true` | `false` | (sin consulta) | (sin consulta) | `true` | `true` |
| `mutantes/puerta-sin-numero.pv` | Sin número: el agente no compara el número y el teléfono, que sigue exigiendo tres opciones, no compara con ellas lo que ve (escenario menor). | `true` | `true` | `true` | `false` | `true` | `true` |
| `mutantes/puerta-vale-sin-host.pv` | El vale no lleva `host` y el canje no compara el destino. | `true` | `true` | `true` | `true` | `true` | `false` |
| `mutantes/puerta-entrada-sin-un-solo-uso.pv` | El agente acepta varios `aprobar` por entrada. | `true` | `true` | `false` (la no inyectiva sigue `true`) | `true` | `true` | `true` |
| `alcance-puerta.pv` | Control de alcance, sin Eva: alta, aprobación tocando el número y pase de la computadora y del teléfono. | | | | | | |

Las consultas:

- **(a1)** `AgenteDaDeAlta(nombre, spki, codigo) ⇒ DuenoConfirma(nombre, codigo)`: el agente da de alta solo lo que
  el dueño confirmó con el código que le dictó ese miembro. `DuenoConfirma` registra el código **dictado** (en el
  modelo honesto, igual al de la solicitud); así el mutante `puerta-sin-codigo-alta` solo cambia la comparación.
- **(a2)** `AgenteDaDeAlta(nombre, spki, codigo) ⇒ MiembroCrea(nombre, spki)`: la passkey dada de alta es la que creó
  el miembro de ese nombre. (a1) sola no basta: si el atacante logra que su código coincida con el del miembro, el
  dueño sí confirma ese código y (a1) sigue cierta mientras su passkey queda dada de alta (`puerta-alta-sin-sello`).
- **(b)**, inyectiva: `PuertaDaPase(persona, sistema, ip) ⇒ MiembroAprueba(persona, idEntrada, sistema, (navegador,
  ip), numero) ∨ Corrupta(persona)`. Cada pase sale de una aprobación distinta de esa persona, para ese sistema, con
  un `desde` de esa IP.
- **(c)** `PuertaDaPase(persona, sistema, ip) ⇒ (MiembroAprueba(persona, idEntrada, sistema, (navegador, ip), numero)
  ∧ MiembroMira(persona, ip, numero)) ∨ TelefonoPide(persona, ip) ∨ Corrupta(persona)`. El miembro aprobó tocando un
  número, y ese número lo vio en la pantalla de la computadora que está en la IP del pase (en modo `telefono`, la IP
  del teléfono).
- **(d)** el secreto de la clave del sistema. Comprueba el sellado de `agregar-web` y la bóveda en disco; **no cubre
  la puerta**: en el modelo la puerta solo usa la clave hacia el sistema real, por construcción. Que no llegue al
  navegador lo fijan §12.7 y las pruebas de `puerta/`.
- **(e)** `PuertaDaPase(persona, sistema, ip) ⇒ DuenoDaSistema(persona, sistema)`: el pase de un sistema solo nace
  para quien el dueño le dio ese sistema.

`Corrupta(eva)` excluye de (b) y (c) a Eva, la persona deshonesta: sus aprobaciones las firma el atacante y no son
eventos. Para (e) Eva no tiene excepción.

Cada archivo tarda menos de un minuto: `puerta-miembros.pv` unos 12 s, `puerta-sin-codigo-alta.pv` unos 50 s y los
demás menos de 20 s.

### Qué modela

- **Atacante** (canal `c`): el relevo, la IA y **la red entre el teléfono del miembro y la puerta**. Además:
  - Recibe **cada enlace de invitación completo**: `idInv`, `secreto`, `pkAgente` y el dominio.
  - Ve todos los QR (el `idEntrada` de cada computadora) y le hace escanear al teléfono el que quiera: un QR
    reenviado.
  - El `abrir` y el `aprobar` del modo `qr` pasan por él, que los cambia, los repite o los inventa.
  - Tiene sus propias computadoras: manda a la puerta lo que quiera desde IP suyas (`RelevoIP`), pero nunca desde
    la IP de una computadora honesta.
  - Tiene la passkey de **Eva**, una persona dada de alta con un solo sistema: un miembro deshonesto del equipo.
  - Tiene la bóveda en disco.
- **El código de alta, con fuerza bruta**: como `forjar_nR` en `apertura-aprobada-codigo-corto.pv`. Quien conoce el
  `secreto`, el `idInv` y un código objetivo obtiene un `credId` que da ese código:

  ```
  equation corto(codigo_alta(s, (i, k, forjar_cred(s, i, k, t)))) = t.
  ```

  Con el alta sellada para `pkAgente`, el atacante nunca ve la transcripción del miembro ni su código (va por la
  voz y en la solicitud sellada para el dueño), así que no tiene objetivo. En claro sí lo tiene
  (`puerta-alta-sin-sello`).
- **Canales privados**:
  - `red`: el TLS entre cada cliente honesto y la puerta. Lleva la IP de origen y un canal de respuesta nuevo por
    pedido.
  - `pantalla_pc`: lo que el miembro ve en la computadora que tiene delante: la IP de esa computadora y su número. El
    teléfono emite `MiembroMira(nombre, ip, numero)` con lo que vio.
  - `voz`: el miembro le dicta su nombre y su código al dueño.
  - `mensajeria`: el dueño le da el enlace al miembro. Llega intacto, aunque también se filtre.
  - `sistema_real`: la puerta con el sistema real.
- **El agente y la puerta** son un solo proceso honesto: hablan por un socket que ni la IA ni el relevo alcanzan
  (§13.7). Las personas y los accesos son tablas.
  - **Alta.** Por cada invitación acepta cualquier número de altas selladas con `mac` válido y el dominio de la
    puerta. La especificación fija la primera; aceptar todas le da más al atacante. Por cada una manda una
    solicitud `persona`/`confirmar` sellada para el dueño, acepta **una** respuesta y verifica la firma de su passkey.
  - **Entrada `qr`.** Crea la entrada y la cookie de espera. Fija el `credId` con **un** `abrir`, elige el número y
    otros dos, muestra el número solo a la cookie y acepta **un** `aprobar`. Verifica la firma sobre el `reto` con
    sus valores, compara el número, mira el acceso, firma el vale para la IP de la computadora y se lo da solo a la
    cookie.
  - **Entrada `telefono`.** Exige `elegido` vacío y firma el vale para la IP del `aprobar`.
  - **Canje.** Un solo canje por vale. Verifica la firma, el `host`, que el sistema sea el del host y la IP.
- **El dueño**: aprueba `persona`/`confirmar` solo si el nombre y el código son los que le dictó ese miembro.
- **El miembro**: crea su passkey y manda el alta sellada.
  - En modo `qr` escanea lo que le den, exige tres opciones y toca el número que ve en la computadora que tiene
    delante, si está entre ellas.
  - En modo `telefono` hace todo por su TLS. La app es el navegador que recibe el pase: si esa red fuera del
    atacante, se llevaría la cookie misma (§13.8).
- **La clave**: el dueño la manda en `agregar-web`, sellada para el agente y firmada dentro del sellado con su llave
  de lectura. El agente la guarda en la bóveda (en disco) y la puerta la usa solo hacia el sistema real.

### Qué abstrae

- **Lo que es papel, no modelo**:
  - Acertar el código de alta sin ver la transcripción: 1 en 10⁶ por invitación.
  - Acertar el número: 1 en 90 con la propia computadora delante, y 1 de cada 3 sin computadora delante (§13.8). El
    número es un valor al azar sin colisiones.
- **La IP**: el atacante no usa las IP honestas. Con una IP compartida (NAT), lo que protege es la cookie de espera y
  que el `vf` solo viaje por TLS; es un argumento en papel.
- **Tiempos y estados**: vencimientos, `tope`, horario, personas cortadas, la bóveda bloqueada, la jornada, la
  antifatiga y el contador de la passkey no se modelan. El agente acepta sin límite, lo que le da más al atacante.
- **Lo que se simplifica**:
  - Los sistemas que el dueño les da a los miembros honestos los elige el atacante (`persona`/`cambiar` sin la
    aprobación).
  - `invitar` llega al agente como un pedido auténtico (el panel va firmado con la llave de lectura).
  - El modo `telefono` siempre entra al portal.
  - `puerta.vale` (pasar del portal a un sistema) no se modela: lo pide solo la puerta honesta, para una
    computadora que ya tiene un pase de esa entrada, con las mismas reglas del vale y del canje.
- **Lo que el agente comprueba y el modelo no**: que el `credId` de un alta no esté repetido (la tabla de personas
  acepta cualquiera), y el orden al azar de las opciones: salen siempre con el número primero. Eso le da más al
  atacante, que en el modelo ya sabe cuál es el número.
- **WebAuthn**, como en la aprobación local: una firma de la passkey sobre `(et_webauthn, reto)`.
- **HPKE**: el modo auth de la solicitud al dueño se modela en modo base; para el secreto del código da lo mismo.
- **`set preciseActions = true.`**: sin esta opción ProVerif no reconstruye las trazas de los mutantes (la computadora
  y el teléfono reciben varias respuestas de la puerta) y se queda probando. No oculta ataques reales.

### Mutantes: qué consulta cae

| Mutante | Cae | Por qué |
|---|---|---|
| `puerta-sin-codigo-alta` | (a1) y (a2). | El enlace se filtró: el atacante manda su propia alta con un `mac` válido y el dueño la aprueba al oír el nombre. El `mac` solo protege si el enlace no se filtró. |
| `puerta-alta-sin-sello` | (a2); (a1) sigue `true`. | Es el ataque que se encontró al modelar (ver abajo). El atacante lee el alta del miembro, calcula su código con el `secreto`, busca un `credId` propio que dé el mismo código (`forjar_cred`) y manda su alta primero. El dueño confirma el código correcto, y la passkey que queda dada de alta es la del atacante. Por eso el alta va sellada para `pkAgente` (§13.4). |
| `puerta-sin-numero` | Solo (c). | El atacante abre una entrada en su computadora y le hace escanear su QR al miembro, que tiene delante otra computadora. El miembro aprueba sin que se compare lo que ve, y el pase va a la IP del atacante, que no es la de la pantalla que miró. (b) sigue cierta: el miembro sí aprobó esa entrada, con su `desde`; el número es lo único que la ata a la computadora que tiene delante. |
| `puerta-vale-sin-host` | Solo (e). | Eva canjea el vale de una entrada suya (del portal o de su sistema) en el host de un sistema que no tiene. Un vale sin `host` solo puede usarlo quien lo tiene, y el único que lo tiene es el navegador para el que se emitió: el `host` protege contra la propia persona, no contra un tercero. Por eso no caen (b) ni (c). |
| `puerta-entrada-sin-un-solo-uso` | Solo la inyectiva de (b). | El atacante repite el `aprobar` del teléfono y la computadora recibe dos vales, o sea dos pases por una aprobación. La no inyectiva sigue cierta. |

**Los mutantes del alta no llevan las consultas (b) ni (c).** Con la passkey del atacante dada de alta como el
miembro, las dos caen como consecuencia: el atacante entra como él. Pero ProVerif no reconstruye esas trazas y
responde «cannot be proved», y (a2) ya muestra el ataque. Es lo mismo que pasa con la consulta de la clave generada
en `local-sin-autenticar-solicitud`.

**`puerta-sin-numero` usa un escenario menor.** Quitar solo la comparación del agente hace caer (c), pero el ataque
necesita dos sesiones del teléfono: en una el atacante aprende el número de la computadora honesta por las
opciones, y en la otra lo pone entre las opciones de su propia entrada. ProVerif no reconstruye esa traza («cannot be
proved» tras dos minutos). En el mutante:

- el teléfono sigue exigiendo tres opciones, pero no compara con ellas lo que el miembro ve;
- la pantalla de la computadora solo dice cuál tiene delante (su IP), con un valor que no es vacío.

Si fuera vacío, el teléfono firmaría un `elegido` vacío, que es justo el del modo `telefono`. El atacante podría
entonces darle a firmar una entrada `telefono` suya y mandar el `aprobar` desde otra IP, y caería también (b). Ese
caso lo impiden en el protocolo dos reglas de §13.5: el teléfono exige las tres opciones, y el agente exige
`elegido` vacío en modo `telefono`.

### El hallazgo del alta

El plan de construcción mandaba el alta en claro: `{inv, spki, credId, mac}`. Con el enlace filtrado y la red entre el
teléfono y la puerta en manos del atacante, el código de 6 dígitos no frenaba nada: el atacante ve la transcripción
del miembro, calcula su código y busca sin conexión un `credId` propio que dé el mismo, unas 10⁶ pruebas. En la 1b
eso no pasa porque `emparejar` va sellado para `pkAgente` (§11.4). La §13.4 sella el alta igual y agrega el dominio de
la puerta dentro del sello. `puerta-alta-sin-sello` es ese protocolo anterior.

### Control de alcance

`alcance-puerta.pv` es el modelo con consultas de alcanzabilidad. Cada una da «A trace has been found»:

```
RESULT not event(AgenteDaDeAlta(nom,k,cod_2)) is false.
RESULT not event(MiembroAprueba(nom,e,s_5,d_2,num)) is false.
RESULT not event(MiembroMira(nom,ip_1,num)) is false.
RESULT not event(NavegadorEntra(ip_1)) is false.
RESULT not event(TelefonoEntra(ip_1)) is false.
```

`NavegadorEntra` y `TelefonoEntra` se emiten cuando la computadora honesta y el teléfono honesto reciben su pase.
Este control no tiene a Eva: si la tuviera, el atacante podría llevar una computadora honesta al pase con la passkey
de Eva. Sin ella, cada pase es de un miembro honesto, y `MiembroMira` se alcanza solo en modo `qr`. La corrida honesta
completa existe en los dos modos.

## Aprobadores de respaldo (fase 3)

Modelo de la sección «Aprobadores de respaldo (fase 3)» de la especificación: la apertura aprobada cuando quien
envía dejó que un compañero (el respaldo B) apruebe por él. Es `apertura-aprobada.pv` más la delegación, la
custodia y la aprobación del respaldo; la vía de siempre (aprueba E) sigue en el modelo, sin cambios. Los modelos
anteriores no se tocaron: lo nuevo (etiquetas, mensajes, eventos, las llaves de B) se declara en cada archivo.

| Archivo | Qué es | Q1 | Q2 | Q3 | Q4 | Q5 | Q6 |
|---|---|---|---|---|---|---|---|
| `apertura-respaldo.pv` | El protocolo, con el código como canal perfecto. | `true` | `true` | `true` | `true` | `true` | `true` |
| `apertura-respaldo-codigo-corto.pv` | Con código de 4 dígitos y fuerza bruta del atacante. | `true` | `true` | `true` | `true` | `true` | `true` |
| `mutantes/respaldo-sin-codigo.pv` | Control: B aprueba **sin** la llamada de voz. | `false` | `true` | `true` | `true` | `true` | `true` |
| `mutantes/respaldo-sin-delegacion.pv` | R no verifica la firma de `IK_E` sobre la delegación. | `true` | `true` | `false` | `true` | `false` | `false` la de la delegación |
| `mutantes/respaldo-delegacion-general.pv` | La delegación no nombra la invitación: `D = (version, IK_E, IK_B)`. | `true` | `true` | `false` | `true` | `false` | `false` la de la delegación |
| `mutantes/respaldo-firma-sin-d.pv` | La firma de B y el `aad` de su entrega no llevan `D`. | `true` | `true` | `true` | `true` | `true` | `true` |
| `alcance-respaldo.pv` | Control de alcance: la corrida honesta llega al final por las dos vías. | | | | | | |

Las consultas:

- **Q1** `not attacker(m_secreto)`: el atacante que controla S y la red y tiene el enlace no obtiene el secreto
  sin que apruebe un aprobador autorizado.
- **Q2** `ReceptorAceptaCompleto(id, IK_E, pk_R, hc) ⇒ EmisorApruebaCompleto(id, IK_E, pk_R, hc)`: la vía de siempre
  no cambia (la P2 de `apertura-aprobada.pv`, con todos los valores).
- **Q3** `ReceptorAceptaRespaldo(id, IK_E, IK_B, pk_R, hc) ⇒ EmisorDelega(id, IK_E, IK_B, hc)`: R solo acepta la
  aprobación de un `IK_B` en el que E delegó **esa** invitación. Un B no delegado no produce una aprobación que R
  acepte.
- **Q4** `ReceptorAceptaRespaldo(id, IK_E, IK_B honesto, pk_R, hc) ⇒ RespaldoAprueba(id, IK_E, IK_B, pk_R, hc)`, y su
  versión inyectiva: si quien aprobó es el respaldo honesto, aprobó ese `pk_R` (tras recibir su código por la voz),
  y cada aceptación sale de una aprobación distinta.
- **Q5** `ReceptorAbre(id, IK_E, pk_R, hc) ⇒ EmisorApruebaCompleto(...) ∨ (EmisorDelega(id, IK_E, IK_B, hc) ∧
  RespaldoAprueba(id, IK_E, IK_B, pk_R, hc)) ∨ EmisorDelegaClase(id, IK_E, IK_B, hc, true)`: R abre (por cualquier vía)
  solo si un aprobador autorizado aprobó para ese `pk_R`. El tercer caso es el que el protocolo no cubre: E delegó
  esa invitación en una llave que eligió el atacante (un respaldo deshonesto).
- **Q6**, a nivel de firma (antes de abrir HPKE), en dos consultas: `ReceptorFirmaRespaldoValida(...) ⇒
  EmisorDelega(...)` y, para el respaldo honesto, `⇒ RespaldoAprueba(...)`.

Resultado de `apertura-respaldo.pv` (unos 3 segundos):

```
RESULT not attacker(m_secreto[]) is true.
RESULT event(ReceptorAceptaCompleto(i,k,x,hc_5)) ==> event(EmisorApruebaCompleto(i,k,x,hc_5)) is true.
RESULT event(ReceptorAceptaRespaldo(i,k,kb,x,hc_5)) ==> event(EmisorDelega(i,k,kb,hc_5)) is true.
RESULT event(ReceptorAceptaRespaldo(i,k,spk(ssk_b[]),x,hc_5)) ==> event(RespaldoAprueba(i,k,spk(ssk_b[]),x,hc_5)) is true.
RESULT inj-event(ReceptorAceptaRespaldo(i,k,spk(ssk_b[]),x,hc_5)) ==> inj-event(RespaldoAprueba(i,k,spk(ssk_b[]),x,hc_5)) is true.
RESULT event(ReceptorAbre(i,k,x,hc_5)) ==> event(EmisorApruebaCompleto(i,k,x,hc_5)) || (event(EmisorDelega(i,k,kb,hc_5)) && event(RespaldoAprueba(i,k,kb,x,hc_5))) || event(EmisorDelegaClase(i,k,kb,hc_5,true)) is true.
RESULT event(ReceptorFirmaRespaldoValida(i,k,kb,x,hc_5)) ==> event(EmisorDelega(i,k,kb,hc_5)) is true.
RESULT event(ReceptorFirmaRespaldoValida(i,k,spk(ssk_b[]),x,hc_5)) ==> event(RespaldoAprueba(i,k,spk(ssk_b[]),x,hc_5)) is true.
```

`apertura-respaldo-codigo-corto.pv` da las mismas ocho líneas en unos 15 segundos; los demás archivos, menos de 5.

### Qué modela

- **Atacante**: el de `apertura-aprobada.pv` (la red y S; tiene el enlace completo de todas las invitaciones). Además:
  - Ve todas las delegaciones y custodias: están en S.
  - Es un **compañero de equipo deshonesto**. E crea, además de las invitaciones con `m_secreto` (delegadas solo
    en el respaldo honesto B), invitaciones con otro contenido (`m_otro`, público) delegadas en la llave que el
    atacante diga. El atacante es respaldo legítimo de esas y conoce su `k_aprob`; el modelo comprueba que eso no
    le sirve contra las otras.
  - Le hace llegar a B custodias de cualquier emisor que él nombre: B es respaldo de quien sea.
- **E**: lo de siempre, y por cada invitación firma `D = (version, id, IK_E, IK_B, H(nonce || c), vence)` y manda la
  custodia (`k_aprob` en HPKE para la llave de B, con `D` y su firma como `aad`). No se delega en sí mismo. Sigue
  pudiendo aprobar él.
- **B** (llaves `ssk_b`, `skh_b`, nombres libres privados para poder nombrarlas en las consultas): recibe la
  custodia de S, exige que `D` nombre ese `id`, a él y al emisor que espera, verifica la firma de ese emisor, abre
  `k_aprob` y atiende solicitudes sin límite con el mismo flujo de E: recibe `C`, recién entonces elige su reto,
  verifica `C`, recibe el código por la voz, lo compara, firma `(A, D)` con su llave y sella `k_aprob` para `pk_R`
  con `(A, D)` como `aad`.
- **R**: una sesión acepta la aprobación de E (como siempre) o la de un respaldo: `D` debe nombrar su `id`, el
  `IK_E` de la huella, el `H(nonce || c)` y el `vence` del registro que recibió; verifica la firma de `IK_E` sobre
  `D` y la de `IK_B` sobre `(A, D)`, abre HPKE y descifra.
- **La voz**: el mismo canal privado. R dicta el código a quien lo atienda, E o B; compartir el canal le da más
  al atacante que una llamada con una persona concreta.

### Qué abstrae

- **El tope de intentos entre varios aprobadores no se modela, y además el protocolo no lo garantiza frente a un S
  malicioso**: con respaldos lo cuenta S (la especificación lo declara como límite). Cada aprobador cumple su tope
  de 5, pero un S malicioso consigue hasta `5 × (1 + número de respaldos)` intentos. En el modelo E y B atienden
  sin límite. Tampoco se modelan «una sola aprobación», los vencimientos ni el borrado de `k_aprob`.
- **El contador de fallos de cada respaldo tampoco se modela**: que B conserve su cuenta por `id` hasta `vence`
  aunque S deje de listar la custodia y la vuelva a listar (la especificación lo exige) es una regla del aparato
  que comprueban las pruebas de la app, no ProVerif.
- **El azar del código** (1 entre 10 000 por intento) sigue siendo un argumento en papel, como en la apertura
  aprobada. `apertura-respaldo-codigo-corto.pv` sí comprueba el papel del compromiso `C` cuando el reto lo genera
  un respaldo (`forjar_nR`, `forjar_nE`), con `set preciseActions = true.` por la misma razón que
  `apertura-aprobada-codigo-corto.pv`.
- **La nómina** no se modela: que E tome `IK_B` y la llave HPKE de B de una nómina verificada, y que B tome de ella
  el `IK_E` que espera, son supuestos. Si E toma del atacante la llave de un «respaldo», cae en el caso del
  respaldo deshonesto.
- **B no compara el registro**: toma `H(nonce || c)` y `vence` de `D` (en la especificación exige además que el
  registro que le sirve S coincida, que es lo mismo).
- **Respaldo deshonesto**, dispositivos tomados y llamada comprometida: fuera, como en §9. Lo demás (primitivas
  ideales, codificación) como en la apertura aprobada.

### Mutantes: qué consulta cae

| Mutante | Cae | Por qué |
|---|---|---|
| `respaldo-sin-codigo` | Q1 (`false`). | El atacante tiene el enlace: pide su propia aprobación con un `pk_R` suyo y B, que no espera el código, le sella `k_aprob`. La llamada es lo que ata la aprobación al R que está en ella, con E o con un respaldo. |
| `respaldo-sin-delegacion` | Q3, Q5 y la de la delegación de Q6. | El atacante tiene el enlace (`id`, `k_enlace`) y es S: le sirve a R un registro propio (otro cifrado, hecho con un `k_aprob` suyo, y el `IK_E` verdadero para que pase la huella), arma una «delegación» para una llave suya sin la firma de `IK_E`, firma la aprobación con esa llave y le sella su `k_aprob`. R abre un contenido que E nunca envió, «aprobado» por alguien en quien E no delegó. El secreto sigue `true`: el `k_aprob` de las invitaciones con `m_secreto` solo lo tienen E y B. |
| `respaldo-delegacion-general` | Q3, Q5 y la de la delegación de Q6. | Lo mismo, con una delegación verdadera: el compañero deshonesto es respaldo de **una** invitación, y como esa delegación no nombra la invitación ni su cifrado, la usa en **otra** de E cuyo enlace tiene, sirviéndole a R un registro propio. Por eso `D` lleva `id`, el hash del registro y `vence`. |
| `respaldo-firma-sin-d` | Ninguna. | `A` ya lleva `id`, `IK_E`, `pk_R`, el hash y `vence`, y R verifica la delegación aparte. Meter `D` en lo que firma B y en el `aad` es defensa en profundidad (ata la aprobación a la delegación exacta), como el `id` en el `info`. |

En los tres primeros, Q2 y Q4 siguen `true`: la vía de E no depende de nada de esto, y lo que firma el respaldo
honesto no lo puede fabricar nadie más.

### Control de alcance

`alcance-respaldo.pv` es el modelo sin el compañero deshonesto (solo invitaciones con el secreto, delegadas en B) y
con consultas de alcanzabilidad. Cada una da «A trace has been found»:

```
RESULT not event(EmisorDelega(i,k,kb,hc_3)) is false.
RESULT not event(RespaldoAprueba(i,k,kb,x,hc_3)) is false.
RESULT not event(ReceptorFirmaRespaldoValida(i,k,kb,x,hc_3)) is false.
RESULT not event(ReceptorAceptaRespaldo(i,k,kb,x,hc_3)) is false.
RESULT not event(ReceptorAceptaCompleto(i,k,x,hc_3)) is false.
RESULT not event(ReceptorAbre(i,k,x,hc_3)) is false.
```

R llega a abrir cuando aprueba B y cuando aprueba E: las correspondencias no son ciertas en el vacío.

### Una nota del modelado

La primera versión de Q5 dio `false`. No era el protocolo: el evento que marca «E delegó en una llave del
atacante» estaba en una rama en paralelo con el resto de E, y ProVerif encontró la traza en la que esa rama no
había corrido todavía. Se cambió por un evento en secuencia con un argumento (`EmisorDelegaClase(..., true)`).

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
