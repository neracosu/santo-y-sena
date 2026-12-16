# Santo y Seña: especificación del protocolo «apertura aprobada», v1

Estado: borrador v1 (etapa 0). Este documento es la fuente de verdad del protocolo. El modelo formal
y el código de referencia lo implementan tal cual; si difieren, manda este texto.

Palabras clave (DEBE, NO DEBE, PUEDE) como en RFC 2119.

## 1. Alcance

Un emisor E comparte un secreto corto `m` (una credencial) con un receptor R a través de un servidor S
no confiable. R abre el secreto solo si E, en ese momento, aprueba a ese R concreto tras verificar un
código por un canal aparte (llamada de voz). El servidor nunca ve `m` ni puede abrirlo por sí solo.

## 2. Actores y modelo de amenazas

- **E**: emisor. Tiene una identidad de firma Ed25519 de larga duración, `IK_E` (clave pública de 32 bytes).
- **R**: receptor. Abre el enlace en un navegador o app; no tiene cuenta ni claves previas.
- **S**: servidor. Guarda el cifrado y media los mensajes.

El atacante:

- controla la red y el servidor S por completo (lee, altera, reordena, repite y descarta mensajes);
- PUEDE tener el enlace completo, incluido el fragmento `#...` (por ejemplo, porque se filtró);
- NO controla los dispositivos de E ni de R ni la llamada de voz entre ellos. La llamada de voz se
  supone autenticada por reconocimiento humano de la voz: el atacante no puede insertar ni alterar lo
  que E y R se dicen por ella.

## 3. Primitivas y convenciones

| Uso | Algoritmo |
|---|---|
| Firma | Ed25519 puro (RFC 8032, sin prehash ni contexto) con verificacion estricta: se rechazan firmas no canonicas (`S >= L`), claves de orden pequeno y codificaciones no canonicas |
| Hash | SHA-256 |
| Derivación | HKDF-SHA256 (RFC 5869) |
| AEAD del secreto | XChaCha20-Poly1305, nonce de 24 bytes |
| Entrega de `k_aprob` | HPKE (RFC 9180), modo base (`0x00`), `kem_id = 0x0020` (DHKEM(X25519, HKDF-SHA256)), `kdf_id = 0x0001` (HKDF-SHA256), `aead_id = 0x0003` (ChaCha20-Poly1305) |

Convenciones de codificación:

- `||` es concatenación de bytes, sin separadores, sin relleno y sin prefijos de longitud. Todos los
  campos de la concatenación tienen longitud fija, salvo las etiquetas, que son constantes conocidas
  (la cadena es inequívoca porque la etiqueta va primero y es fija).
- Las **etiquetas de dominio** son cadenas ASCII exactas, sin byte nulo final, distintas entre sí:

  | Etiqueta | Uso |
  |---|---|
  | `SyS v1 secreto` | `info` del HKDF que deriva `K` |
  | `SyS v1 compromiso` | compromiso `C` de R |
  | `SyS v1 codigo` | código de 4 dígitos |
  | `SyS v1 aprobacion` | prefijo de lo que firma E |
  | `SyS v1 entrega` | prefijo del `info` de HPKE (seguido de `id`) |

  Ninguna etiqueta puede reutilizarse para otro fin. Cambiar el protocolo implica `version` nueva y
  etiquetas nuevas (`SyS v2 ...`).
- **base64url** (RFC 4648 §5) **sin relleno** `=` para toda representación textual de bytes.
  El decodificador DEBE rechazar `=`, caracteres fuera del alfabeto y longitudes no canónicas.
- Enteros: `uint8`, `uint32_be`, `uint64_be` son big-endian de ancho fijo.
- Tiempos: `creada` y `vence` son segundos Unix UTC, `uint64_be` (8 bytes) en binario.
- Valores «al azar» salen de un CSPRNG del sistema.

### 3.1 Tamaños fijos

| Campo | Bytes | Notas |
|---|---|---|
| `version` | 1 | `uint8`, vale `1` |
| `id` | 16 | al azar; en texto: 22 caracteres base64url |
| `IK_E` | 32 | clave pública Ed25519 cruda |
| `k_enlace` | 32 | al azar |
| `k_aprob` | 32 | al azar |
| `K` | 32 | derivada |
| `nonce` | 24 | al azar, único por cifrado |
| `huella` | 16 | `SHA-256(IK_E)[0..16]`; en texto: 22 caracteres |
| `pk_R` | 32 | clave pública X25519 cruda |
| `n_R`, `n_E` | 32 | al azar |
| `C` | 32 | salida de SHA-256 |
| `firma` | 64 | Ed25519 |
| `vence` | 8 | `uint64_be` |

### 3.2 Cabecera

```
cabecera = uint8(version) || id || IK_E        (1 + 16 + 32 = 49 bytes)
```

## 4. Creación (E)

0. E DEBE rechazar `m` vacío y `|m| > 65536` bytes (64 KiB). R aplica la misma regla al abrir: tras descifrar,
   si `|m| = 0` o `|m| > 65536`, aborta. Como `|c| = |m| + 16`, también rechaza `c` de más de 65552 bytes antes de descifrar.
1. E elige `id` (16 bytes) y `k_enlace`, `k_aprob` (32 bytes cada uno), todos al azar e independientes.
2. `K = HKDF-SHA256(ikm = k_enlace || k_aprob, salt = id, info = "SyS v1 secreto", L = 32)`.
   `ikm` mide 64 bytes: primero `k_enlace`, después `k_aprob`.
3. `nonce` = 24 bytes al azar.
   `c = XChaCha20-Poly1305.Seal(K, nonce, m, aad = cabecera)` con `cabecera` de 3.2 (`version = 1`).
   `c` incluye la etiqueta de autenticación de 16 bytes al final.
4. E fija `creada` y `vence` (ver §7). E DEBE cumplir `vence - creada <= 7 días` (604800 s); por omisión 72 h.
5. E sube a S el registro `{version, id, c, nonce, IK_E, creada, vence}`.
   `k_enlace` y `k_aprob` NO se suben nunca.
6. E conserva localmente `{id, k_aprob}`. `k_enlace` solo viaja en el enlace.
   E borra `k_aprob` al recibir el `acuse`, al quinto fallo (§7) o al pasar `vence`, lo que ocurra primero.
7. Enlace:

```
<base>/i/<id>#<b64url(k_enlace)>.<b64url(huella)>
```

con `id` en base64url (22 caracteres), `k_enlace` en base64url (43 caracteres) y `huella` en base64url
(22 caracteres). Todo lo que sigue a `#` es el fragmento: el navegador no lo envía al servidor. La página
servida NO DEBE enviar el fragmento a ningún origen (sin analíticas ni «referrer» con fragmento).

Lectura del enlace por R (estricta; cualquier desviación se rechaza como enlace inválido):

- `<base>` es solo un origen: `http://` o `https://` (en minúsculas) seguido de `host[:puerto]`, sin ruta, sin `/` final y sin `?`,
  `#` ni espacios. La ruta es exactamente `/i/<id>` y hay un único `#`.
- El fragmento contiene exactamente un `.`, con `k_enlace` antes (43 caracteres) y `huella` después (22 caracteres);
  `id` mide 22 caracteres. Todo en base64url sin relleno, canónico (los bits sobrantes del último carácter son cero).

## 5. Apertura

R abre el enlace y obtiene `id`, `k_enlace` y `huella` del fragmento. Pide a S el registro de `id`.

### Paso 1: compromiso de R

R genera un par HPKE X25519 nuevo (`sk_R`, `pk_R`) y `n_R` (32 bytes al azar). Envía a S, para E:

```
C = SHA-256( "SyS v1 compromiso" || pk_R || n_R )
```

Largo de la entrada: 17 + 32 + 32 = 81 bytes. El par `pk_R` es de un solo uso: NO DEBE reutilizarse
entre solicitudes.

### Paso 2: reto de E

E recibe la solicitud con `C`. Solo después de recibir `C`, E elige `n_E` (32 bytes al azar) y lo envía.
E NO DEBE revelar `n_E` antes de tener `C`. R NO DEBE enviar `pk_R` ni `n_R` antes de recibir `n_E`.

### Paso 3: revelación de R

R revela `pk_R` y `n_R`. E recalcula `C` con el `C` de su solicitud activa (§7) y verifica igualdad en tiempo
constante. Si no coincide, E responde `rechazo` con motivo `codigo`, cuenta un fallo y cierra la solicitud (§7).

### Paso 4: código

Ambos lados calculan:

```
h      = SHA-256( "SyS v1 codigo" || id || IK_E || pk_R || n_E || n_R )
codigo = uint32_be(h[0..4]) mod 10000
```

Entrada: 13 + 16 + 32 + 32 + 32 + 32 = 157 bytes. `h[0..4]` son los 4 primeros bytes (índices 0 a 3).
Se muestra en decimal con 4 dígitos y ceros a la izquierda (`0042`).

Para R, `IK_E` es el que le entregó S, verificado contra la huella del enlace (paso 6). Si R aún no pudo
verificarlo, DEBE verificar la huella antes de mostrar el código.

R y E se dictan el código por la llamada de voz, que es el canal autenticado E↔R (§2). E teclea el código que le dice R.

Entrada del código: se quitan espacios y guiones `-`; lo que queda DEBE ser exactamente 4 dígitos decimales
(`0-9`). Si no, la entrada es «código inválido» y NO gasta intento. Si son 4 dígitos y coinciden con el código
propio, E continúa; si no coinciden, E rechaza con `rechazo` motivo `codigo` y cuenta un fallo (§7).

### Paso 5: aprobación de E

Solo si E escribió correctamente el código:

```
A      = cabecera || id || pk_R || SHA-256(nonce || c) || vence
         (49 + 16 + 32 + 32 + 8 = 137 bytes)
firma  = Ed25519.Sign(IK_E, "SyS v1 aprobacion" || A)
enc, ct = HPKE.SealBase(pkR = pk_R,
                        info = "SyS v1 entrega" || id,
                        aad  = A,
                        pt   = k_aprob)
```

`id` aparece dos veces en `A` (dentro de `cabecera` y suelto) a propósito: el formato es fijo y no hay
ambigüedad. `info` usa `id` crudo (16 bytes). E envía `{aprobado, firma, enc, ct}` a S, con `aprobado = A`, y S los
retransmite a R. El mensaje `aprobacion` no lleva `vence` como campo aparte: va dentro de `A`. R reconstruye `A` con el
`vence` del registro y lo compara con `aprobado` (paso 6); es la firma sobre `A` la que liga `vence`.
`enc` mide 32 bytes; `ct` mide 32 + 16 = 48 bytes.

### Paso 6: verificación y apertura de R

R, con el registro de S (`version, id, c, nonce, IK_E, vence`) y `{aprobado, firma, enc, ct}`:

1. Comprueba `SHA-256(IK_E)[0..16] == huella` del enlace. Si falla, aborta.
2. Reconstruye `A` con SU `pk_R`, `SHA-256(nonce || c)` calculado sobre el `nonce` y `c` del registro recibido y el `vence` del registro.
   Si difiere de `aprobado`, aborta. Verifica `firma` con `IK_E` sobre `"SyS v1 aprobacion" || A`. Si falla, aborta.
3. Comprueba que `vence` no ha pasado. R NO verifica `vence - creada <= 7 días`: `creada` no va firmada, y ese
   tope lo hace cumplir E al crear (paso 0/4 de §4).
4. `k_aprob = HPKE.OpenBase(sk_R, enc, info = "SyS v1 entrega" || id, aad = A, ct)`. Si falla, aborta.
5. `K = HKDF-SHA256(ikm = k_enlace || k_aprob, salt = id, info = "SyS v1 secreto", L = 32)`.
6. `m = XChaCha20-Poly1305.Open(K, nonce, c, aad = cabecera)`. Si falla, aborta.
7. Envía un **acuse** a S, que lo reenvía a E y borra `c` (§7).

Ante cualquier aborto R NO DEBE mostrar contenido parcial.

Si E rechaza (`rechazo`), R recibe el `rechazo` reenviado por S, descarta `sk_R`, cierra la solicitud y muestra
«La aprobación no fue concedida» (sin distinguir el motivo ante el usuario). Para un nuevo intento R empieza de cero
con un `pk_R` nuevo (paso 1) y gasta el cupo de §7.

## 6. Mensajes

Todos los mensajes son JSON UTF-8. Los bytes van en base64url sin relleno. Todo mensaje lleva
`"version": 1`; el receptor DEBE rechazar una `version` desconocida y campos faltantes, y DEBE ignorar
(no confiar en) cualquier campo no listado.

| Mensaje | De → a | Campos |
|---|---|---|
| `registro` | E → S | `version, id, c, nonce, ik_e, creada, vence` |
| `solicitud` | R → S → E | `version, id, compromiso` (`C`) |
| `reto` | E → S → R | `version, id, n_e` |
| `revelacion` | R → S → E | `version, id, pk_r, n_r` |
| `aprobacion` | E → S → R | `version, id, aprobado, firma, enc, ct` (`aprobado` es `A`, 137 bytes) |
| `acuse` | R → S → E | `version, id` |
| `rechazo` | E → S → R | `version, id, motivo` (`"codigo"` o `"rechazado-por-emisor"`) |

`creada` y `vence` van como enteros JSON (segundos Unix). S enlaza cada mensaje con su solicitud por `id`
y por el orden de los pasos; un mensaje fuera de orden se descarta.

## 7. Reglas de E, del servidor y vencimientos

S es el atacante del modelo (§2): sus reglas NO son la defensa. Lo que protege el secreto es lo que
hace E, porque `k_aprob` solo existe en los dispositivos de E.

### Normativo para E

- E lleva su propio **contador de fallos por `id`**, con tope 5. Cuenta como fallo: código tecleado que no
  coincide (`rechazo` motivo `codigo`), compromiso `C` que no coincide en el paso 3 (también `rechazo` motivo
  `codigo`), y rechazo manual de E (`rechazado-por-emisor`). Un «código inválido» por formato (§5 paso 4) no
  cuenta.
- E acepta **una sola solicitud activa** a la vez por `id` y la guarda en su propio estado como `{C, n_E, desde}`
  (en el código de referencia: `solicitudActiva`, que llena `recibirSolicitud`). Al recibir `C`, y solo entonces,
  E genera `n_E` al azar (paso 2) y lo guarda junto con `C`; en los pasos 3 y 4 E usa ese `C` y ese `n_E`, nunca
  valores que lleguen de la red. Sin solicitud activa E no aprueba (no cuenta fallo).
- Una segunda `solicitud` mientras hay una activa no genera `n_E`: E la ignora y avisa al usuario «posiblemente
  filtrada» (alguien más tiene el enlace). E puede descartar la solicitud activa sospechosa (`liberarSolicitud`),
  sin contar fallo; eso también quita el aviso.
- Todo fallo y toda aprobación cierran la solicitud activa: para otro intento R empieza de cero con un `pk_R` nuevo
  (paso 1). Un «código inválido» por formato no la cierra.
- Al **5.º fallo**, al recibir el `acuse` o al pasar `vence`, E **borra `k_aprob`** (y la solicitud activa). Eso es lo
  que destruye de verdad el secreto: sin `k_aprob` nadie puede derivar `K`.
- **Vencimiento de la solicitud**: 24 horas desde que E la recibió (paso 2). Pasado ese plazo E la descarta sin contar
  fallo: no aprueba con ella y una `solicitud` nueva la reemplaza sin aviso de «posiblemente filtrada».
- E NO DEBE crear invitaciones con `vence - creada` mayor a 7 días (604800 s).

### Defensa adicional en S (no confiable)

- Una solicitud pendiente por invitación; la segunda se rechaza y se marca «posiblemente filtrada» para avisar a E.
- Tras 5 fallos por invitación, S borra `c` y `nonce` y la invitación queda inservible.
- Vencimiento: pasado `vence`, S borra `c` y `nonce`. Al recibir el `acuse`, S borra `c` y `nonce`.
- S NO DEBE aceptar `registro` con `vence - creada` mayor a 7 días ni con `|c|` fuera de límites (§4).
- Un `id` inexistente se trata exactamente como uno vencido: mismo error (`vencida`) y mismo mensaje, para no
  revelar si una invitación existió.

Si S miente o no cumple estas reglas, la seguridad no cambia: P1 y P2 dependen solo de E y de R.

### Lo que el servidor ve (se declara)

IP y navegador de E y de R, las horas de cada paso, el número de intentos y fallos, y quién fue aprobado
(la identidad `IK_E` y el `pk_R` aprobado). No ve `m`, ni `k_enlace`, ni `k_aprob`, ni el código.
Ver DISENO §9.

## 8. Propiedades buscadas

Supuestos de modelado: la llamada de voz es un canal autenticado E↔R que transporta el código (y nada más);
el atacante controla red y S (§2). El **código aporta una propiedad concreta: E aprueba solo el `pk_R` del R
que está en la llamada** (cierra el caso de un atacante que tiene el enlace y pide su propia aprobación).

- **P1 (secreto de `m`).** Si E solo aprueba el `pk_R` del R honesto que está en la llamada, un atacante que
  controla S y conoce el enlace completo no obtiene información sobre `m`, salvo su longitud exacta (§9). Razón:
  `K` exige `k_aprob`, que solo viaja cifrada bajo un `pk_R` aprobado.
- **P2 (aprobación exacta).** Formalmente:
  `R_acepta(id, IK_E, pk_R, H(nonce || c))  =>  E_aprueba(id, IK_E, pk_R, H(nonce || c))`, con los mismos
  valores, y con `vence` del registro. Razón: `firma` cubre `A` (con `pk_R`, `SHA-256(nonce || c)` y `vence`), HPKE
  liga `A` como `aad`, y la huella del enlace ancla `IK_E`. El `id` en el `info` de HPKE es defensa en profundidad
  (separación de dominios), no una condición de P1 ni de P2: `A` ya lleva `id`, y el modelo sin `id` en `info`
  (mutante `sin-id-en-info`) también prueba todas las propiedades. El compromiso `C` impide que un
  atacante en medio elija `pk_R` después de ver `n_E` para forzar un código que coincida.
- **P3 (S solo no obtiene `m`).** El servidor, sin el enlace ni la aprobación, no puede obtener `m`,
  ni siquiera ofreciendo versiones alteradas de `c`, `IK_E` o `pk_R`.

Adivinar el código es un intento de 1 entre 10 000 por solicitud, y E limita los intentos a 5 por invitación (§7).

## 9. Lo que NO cubre

- **Copia por el receptor legítimo.** Una vez R abre `m`, puede copiarlo, fotografiarlo o reenviarlo.
- **Dispositivo tomado.** Si el dispositivo de E (con `IK_E` y `k_aprob`) o el de R (en sesión) queda en
  manos del atacante, el protocolo no protege.
- **Metadatos.** S ve quién, cuándo, desde dónde y cuántas veces (§7). No hay anonimato.
- **Llamada de voz comprometida.** Si el atacante suplanta la voz de R ante E, E puede aprobar a un
  impostor. El protocolo supone que E reconoce a R.
- **Disponibilidad.** S puede negarse a servir, borrar o retrasar mensajes (denegación de servicio).
- **Longitud de `m`.** Se revela exacta: `|c| = |m| + 16`.
- **Confianza inicial en el enlace.** Si el enlace llega por un canal que el atacante reemplazó entero
  (enlace y huella), R verifica contra la huella equivocada. La huella protege contra un `IK_E`
  falso con enlace verdadero, no contra un enlace falso.
- **Colisión del código.** 4 dígitos dan 1/10 000 por intento; el `mod 10000` tiene un sesgo despreciable
  (menor a 0,0003 %) que se acepta.

## 10. Vectores de prueba

Los vectores se publican en `protocolo/vectores-v1.json`. Una implementación v1 conforme DEBE reproducir byte a
byte todos los valores que trae.

- **Azar determinista.** Solo para los vectores, el CSPRNG se sustituye por un generador SHA-256 en modo contador a
  partir de una `semilla` de 32 bytes: bloque `i = SHA-256(semilla || uint32_be(i))`, con `i` desde 0, consumido como
  un flujo continuo (lo que sobra de un bloque se usa en la extracción siguiente).
- **Orden de extracción** del flujo: `sk_E` (32, semilla Ed25519), `id` (16), `k_enlace` (32), `k_aprob` (32),
  `nonce` (24), `ikm_R` (32), `n_R` (32), `n_E` (32). `pk_R = DeriveKeyPair(ikm_R)` de HPKE (RFC 9180, KEM
  `0x0020`). `n_E` sale último porque E lo genera al recibir `C` (paso 2).
- **Sin `enc` ni `ct` de HPKE.** La clave efímera de `SealBase` la genera WebCrypto y no se puede fijar sin alterar la
  biblioteca, así que los vectores no traen `enc` ni `ct`. En su lugar traen `pk_R` (con `ikm_R`), el `info`
  (`hpke_info`), el `aad` (`hpke_aad`, igual a `A`) y el texto plano (`hpke_plano`, igual a `k_aprob`): una
  implementación conforme debe poder sellar con ellos y abrir con `sk_R`. `A` y `firma` no dependen de `enc` ni `ct`.
