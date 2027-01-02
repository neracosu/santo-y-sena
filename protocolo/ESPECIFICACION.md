# Santo y Seña: especificación del protocolo «apertura aprobada», v1

Estado: borrador v1 (etapa 0; la sección 11 es de la fase 1b). Este documento es la fuente de verdad del protocolo. El modelo formal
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
(la identidad `IK_E` y el `pk_R` aprobado). No ve `m`, ni `k_enlace`, ni `k_aprob`. El código sí puede
calcularlo, porque sale de valores que S ve (`id`, `IK_E`, `pk_R`, `n_E`, `n_R`): la seguridad no depende de que
el código sea secreto, sino de que E lo reciba por la llamada (§8).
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
- **Borrado de `k_aprob` con la aplicación de E cerrada.** E solo borra `k_aprob` (§7: al vencer, con el acuse o
  al 5.º fallo) cuando su aplicación está abierta; hasta entonces `k_aprob` sigue guardada en su dispositivo,
  aunque E ya no aprueba nada con un enlace vencido.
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

## 11. Aprobación local v1 (fase 1b)

Protocolo aparte de §1–§10: no comparte mensajes ni claves con la «apertura aprobada». Aquí el aprobador es
el teléfono de la persona y lo que se aprueba es una acción del agente local (abrir la bóveda, dar un
permiso, guardar o generar una credencial). Modelo formal: `protocolo/proverif/aprobacion-local.pv` (§11.12).

### 11.1 Actores y modelo de amenazas

- **Agente**: proceso del usuario de sistema `santo`. Guarda la bóveda (§11.9) y, mientras está abierta, la
  llave de datos `DK` en memoria. Tiene una **clave de dispositivo** en su estado (archivo `600`, nunca en la
  bóveda): un par X25519 (`skAgente`, `pkAgente`) para HPKE y un par Ed25519 para presentarse ante el relevo.
- **Teléfono**: la PWA servida en `https://app.santoysena.app/app/`, con una passkey ES256 y la extensión PRF. Ese
  origen lo responde entero el relevo (ninguna ruta sale de una carpeta que escriba la cuenta normal del servidor) y
  es el `rp.id` de la passkey: una página de `santoysena.app` o de otro subdominio no puede pedir esa passkey ni
  leer lo que guarda la app.
- **Persona**: conoce la frase de la bóveda, tiene el teléfono en la mano y su terminal delante.
- **Relevo**: servidor de buzones bajo `https://app.santoysena.app/api/`. No confiable.
- **IA**: maneja una terminal de `micuenta` y el MCP; abre sus propias conexiones al socket del agente.

El atacante:

- controla el relevo y la red por completo (lee, altera, reordena, repite, descarta e inventa mensajes);
- **es también la IA**: pide al agente por el socket todo lo que el socket permita, pero NO conoce la frase,
  NO lee la conexión de la persona al socket ni la pantalla de su terminal;
- PUEDE tener el enlace de emparejar completo (§11.4), incluido el secreto;
- NO controla el teléfono, el agente ni lo que la persona ve en la pantalla del teléfono.

### 11.2 Primitivas y convenciones

Valen las de §3, con estos agregados:

| Uso | Algoritmo |
|---|---|
| Aprobación | Aserción WebAuthn ES256 (ECDSA P-256 con SHA-256, firma DER tal cual la da `response.signature`). `rp.id = "app.santoysena.app"`, `origin = "https://app.santoysena.app"` |
| Clave pública de la passkey | SPKI DER de P-256 sin comprimir, 91 bytes (`response.getPublicKey()`); el agente rechaza cualquier otro algoritmo o formato |
| HPKE | la suite de §3, en modo base (`0x00`) y en modo auth (`0x02`, `SealAuth`/`OpenAuth` de RFC 9180 §5.1.3) |
| MAC | HMAC-SHA256 (RFC 2104) |
| Bóveda | XChaCha20-Poly1305 y Argon2id, como la 1a |
| Guardado en el teléfono | AES-256-GCM de WebCrypto, nonce de 12 bytes al azar por cifrado, `aad` vacío |
| Llave de lectura P-256 | ECDSA P-256 con SHA-256, firma en formato IEEE P1363 (`r ‖ s`, 64 bytes), como la da WebCrypto |

Convenciones propias de esta sección:

- `‖` es concatenación de bytes, como `||` en §3. «vacío» es la cadena de 0 bytes.
- **Campo con largo**: `uint16_be(largo) ‖ bytes`. Lo usa la solicitud (§11.5).
- **Tiempos en milisegundos**: `creada`, `vence` y `ts` son milisegundos Unix UTC en `uint64_be` (a diferencia
  de §3, que usa segundos).
- base64url sin relleno, con el decodificador estricto de §3.

Etiquetas nuevas (cadenas ASCII exactas, sin byte nulo final, distintas de las de §3):

| Etiqueta | Uso |
|---|---|
| `SyS v1 aprobar-local` | prefijo del `challenge` de cada solicitud |
| `SyS v1 desbloqueo` | prefijo del `info` de HPKE de `K_tel` en un `desbloquear` (seguido de `id`) |
| `SyS v1 emparejar` | `info` del HKDF del código de emparejamiento |
| `SyS v1 prf` | entrada de la PRF: `eval.first = SHA-256("SyS v1 prf")` |
| `SyS v1 ktel` | `info` del HKDF de `llavePrf` |
| `SyS v1 ranura` | prefijo del `aad` de cada ranura de la bóveda v2 |
| `SyS v1 relevo` | prefijo del `info` de HPKE de los mensajes entre buzones (seguido del tipo `t` en ASCII, §11.8) y de la prueba de alta del agente (seguido de `registro`, §11.8); prefijo de lo que se firma ante el relevo y de los mensajes de control |
| `SyS v1 buzon` | prefijo del SHA-256 que da el id del buzón del teléfono: `base64url(SHA-256("SyS v1 buzon" ‖ pkLecturaP256))` (§11.4) |
| `SyS v1 alta` | prefijo de la huella de un código de alta: `base64url(SHA-256("SyS v1 alta" ‖ ASCII(código)))` (§11.8) |

`SyS v1 relevo` tiene más de un uso, siempre en primitivas distintas: HPKE (que antepone sus propias etiquetas
`HPKE-v1` en cada extracción y expansión) frente a una firma. Ninguna entrada de un uso puede tomarse por la de otro.
Entre los usos de HPKE, lo que sigue a la etiqueta (el tipo `t` de un mensaje, o `registro` en la prueba de alta) separa
los dominios: un cifrado de un tipo no abre como de otro. Dentro de las firmas con la etiqueta `SyS v1 relevo`, lo
que la sigue distingue el uso (§11.8).

### 11.3 Claves del teléfono y PRF

- **Passkey**: `navigator.credentials.create` con `rp.id = "app.santoysena.app"`,
  `pubKeyCredParams = [{type: "public-key", alg: -7}]`, `authenticatorSelection = {residentKey: "required",
  userVerification: "required"}`, `hints = ["client-device"]` y `extensions.prf.eval.first = SHA-256("SyS v1 prf")`
  (32 bytes). Si el teléfono no da PRF, el emparejamiento se detiene con un mensaje claro.
- **Llave PRF**: con `prf` = `prf.results.first` (32 bytes),
  `llavePrf = HKDF-SHA256(ikm = prf, salt = vacío, info = "SyS v1 ktel", L = 32)`. El `salt` vacío equivale a 32
  bytes en cero (RFC 5869). `llavePrf` existe solo en memoria, tras una huella.
- **Llave de lectura**: un par X25519 (`pkLecturaX25519`, 32 bytes crudos) y un par ECDSA P-256
  (`pkLecturaP256`, 65 bytes: punto sin comprimir). No exportables, sin PRF. La X25519 abre las solicitudes; la
  P-256 firma ante el relevo (es la dueña del buzón del teléfono), los rechazos y los mensajes de control.
- **Llave de entrega**: un par X25519 (`pkEntregaX25519`, 32 bytes). Su privada se guarda **solo cifrada con
  `llavePrf`**: lo que llega para ella (`K_tel` al emparejar y la clave generada) se lee únicamente tras una huella.
- **`K_tel`** (32 bytes): se guarda solo cifrada con `llavePrf`.

No pasan a otro aparato con la passkey sincronizada: la llave de lectura, la de entrega y `K_tel` viven en el
IndexedDB del teléfono que se emparejó. Una passkey restaurada en otro aparato no abre la bóveda sin emparejarlo.

### 11.4 Emparejamiento

**Emparejar exige la frase**: es la única prueba de que lo pide la persona y no la IA. `santo dispositivos` y
`santo olvidar <idTel>` también la exigen.

1. **Agente.** La persona corre `santo emparejar` y escribe la frase. El agente abre la bóveda con ella (y así
   tiene `DK`); si no abre, rechaza sin crear nada. Genera `idSesion` (16 bytes) y `secreto` (32 bytes), al azar.
   La sesión vence a los **10 minutos**. La CLI muestra un código QR y el enlace:

   ```
   https://app.santoysena.app/app/#p=<idSesion>.<pkAgente>.<secreto>
   ```

   Los tres en base64url sin relleno (22, 43 y 43 caracteres). Lectura estricta: exactamente un `#`, el fragmento
   empieza por `p=`, tiene exactamente dos `.` y cada parte tiene su largo y es canónica; cualquier desviación es
   «enlace inválido». El fragmento no se envía al relevo.

   **Buzón del agente.** Su id en el relevo es `base64url(pkAgente)` (43 caracteres) y su dueño es la clave
   Ed25519 del agente (§11.8). El enlace no lo trae aparte: el teléfono lo calcula de `pkAgente`.

   **Respaldo de la sesión.** Antes de mostrar el enlace, el agente registra su buzón si hace falta y manda al relevo su
   lista con `idSesion` entre las sesiones abiertas (§11.8). Si el relevo no la acepta, no hay enlace y la sesión se
   cierra. El relevo solo crea el buzón de un teléfono que aún no está en la lista mientras viva una sesión que su agente
   anunció. Al terminar la sesión, por lo que sea, el agente manda la lista sin ella.
2. **Teléfono.** Crea la passkey (huella), obtiene `prf` y `llavePrf`, crea la llave de lectura y la de entrega,
   crea su buzón en el relevo y arma la transcripción (abajo).

   **Buzón del teléfono.** Su dueño es `pkLecturaP256` y su id sale de esa llave (43 caracteres):

   ```
   buzonTel = base64url(SHA-256("SyS v1 buzon" ‖ pkLecturaP256))
   ```

   Al registrarlo, el teléfono nombra a su agente (`agente = base64url(pkAgente)`) y la sesión
   (`sesion = base64url(idSesion)`). El buzón es **provisional** hasta que el agente incluya la llave en su lista (§11.8).

   **Transcripción:**

   ```
   transcripcion = idSesion ‖ pkAgente ‖ spkiPasskey ‖ credId ‖ pkLecturaX25519 ‖ pkLecturaP256 ‖ pkEntregaX25519
                   (16 + 32 + 91 + |credId| + 32 + 65 + 32 bytes)
   mac           = HMAC-SHA256(clave = secreto, mensaje = transcripcion)
   ```

   `credId` (de 1 a 1023 bytes, el `rawId` de la passkey) es el único campo de largo variable: como todos los demás
   son fijos, la concatenación es inequívoca. El teléfono manda al buzón del agente (§11.8):

   ```
   {"t": "emparejar", "sesion", "spki", "credId", "pkLecturaX25519", "pkLecturaP256", "pkEntregaX25519", "buzonTel", "mac"}
   ```

   con `sesion = idSesion`, y muestra el código (paso 3).
3. **Código.** Los dos lados calculan:

   ```
   h      = HKDF-SHA256(ikm = secreto, salt = SHA-256(transcripcion), info = "SyS v1 emparejar", L = 4)
   codigo = uint32_be(h) mod 1000000
   ```

   en decimal con **6 dígitos** y ceros a la izquierda (`004217`). El sesgo del `mod` (menor a 0,03 %) se acepta.
   El agente, al recibir el mensaje: comprueba que la sesión está viva y que `sesion` es su `idSesion`, los largos,
   que `spki` es P-256 (prefijo SPKI fijo), que `buzonTel` es exactamente
   `base64url(SHA-256("SyS v1 buzon" ‖ pkLecturaP256))` (si no, descarta el mensaje) y `mac` en tiempo constante. Si
   `mac` no coincide, descarta el mensaje y lo avisa en la terminal **sin mostrar ni pedir código**; la sesión sigue esperando hasta vencer. El primer
   mensaje válido fija la transcripción; los siguientes se descartan. Entonces la CLI pide «Escribe el código de
   6 dígitos que ves en el teléfono»: **la persona lo escribe** (no basta un «sí»).
   El agente DEBE aceptar el código **solo por la misma conexión al socket** que presentó la frase para esa sesión
   de emparejar, y DEBE ignorar (y registrar) un código que llegue por cualquier otra conexión. No existe una
   operación `codigo` suelta: el código es parte del diálogo de `emparejar` en esa conexión. Así la IA, que no
   conoce la frase, no puede escribir el código de una sesión ajena (el modelo lo supone, §11.12). Se quitan espacios y guiones;
   si no quedan exactamente 6 dígitos, se vuelve a pedir sin gastar el intento. Hay **un solo intento**: si no
   coincide, la sesión se cierra y no se crea nada («El código no coincide; no se emparejó nada»).
4. **Entrega de `K_tel`.** Si coincide, el agente genera `K_tel` (32 bytes al azar) e `idTel` (8 bytes al azar en
   base64url, 11 caracteres), escribe la ranura `tel:<idTel>` (§11.9), guarda el teléfono
   (`idTel`, nombre, `credId`, `spki`, contador 0, las tres claves públicas, `buzonTel`, fecha) y manda al relevo la lista
   que ya incluye `pkLecturaP256`. Solo cuando el relevo la acepta deja en el buzón del teléfono:

   ```
   enc, ct = HPKE.SealAuth(pkR = pkEntregaX25519, skS = skAgente,
                           info = "SyS v1 relevo" ‖ "ktel" ‖ idSesion ‖ ASCII(idTel), aad = vacío, pt = K_tel)
   {"t": "ktel", "sesion", "idTel", "enc", "ct"}
   ```

   y borra `K_tel` de su memoria. El teléfono abre con `OpenAuth(pkS = pkAgente del enlace)` y el `info` armado
   con su `idSesion` y el `idTel` del mensaje: solo el agente del enlace pudo mandarlo, y un relevo que cambie
   `idTel` hace que no abra (`idSesion` mide 16 bytes fijos, así que el `info` es inequívoco). Guarda `pkAgente`,
   `idTel` y `K_tel` (esta última cifrada con `llavePrf`). Si la lista o el envío fallan, el agente deshace la ranura y el
   teléfono guardado: no queda nada emparejado.

   Para escribirle a un teléfono, el agente calcula siempre el id del buzón de su `pkLecturaP256`. El `buzonTel` guardado
   no se usa para eso ni se reescribe: en los teléfonos emparejados antes de que el id saliera de la llave es otro, al azar.

**Olvidar.** `santo olvidar` quita el teléfono y manda la lista sin él. Al recibirla, el relevo deja de aceptar sus
mensajes y los que van para él, y borra su buzón a las 24 h. Durante la gracia del buzón del agente (§11.8) el relevo
todavía le responde `202`, y el agente descarta todo lo que venga de él, porque ya no está emparejado.

El `mac` impide que un relevo **sin** el enlace reemplace el mensaje del teléfono; el código lo impide **aunque**
el enlace se haya filtrado (el modelo lo supone filtrado). `buzonTel` no está en la transcripción, pero lo cubre
`pkLecturaP256`, que sí está: el agente solo acepta el id que sale de esa llave.

### 11.5 Solicitud

Hay un solo formato para todo lo que se aprueba. Campos, en este orden:

| # | Campo | Bytes | Contenido |
|---|---|---|---|
| 1 | `id` | 16 | al azar |
| 2 | `tipo` | 3 a 11 | ASCII: `desbloquear`, `permiso`, `agregar` o `generar` (y los de §13.2 y §18.8) |
| 3 | `detalle` | 2 a 4096 | objeto JSON en UTF-8, según el tipo (abajo) |
| 4 | `quien` | 1 a 255 | UTF-8: `cli@<máquina>` o `mcp@<máquina>` (`mcp` es la IA) |
| 5 | `pk_efimera` | 32 o 0 | X25519 del agente, nueva para esta solicitud; 32 bytes en `desbloquear`, 0 en los demás |
| 6 | `creada` | 8 | `uint64_be`, ms |
| 7 | `vence` | 8 | `uint64_be`, ms; exactamente `creada + 300000` (5 minutos) |

```
solicitudCanonica = campo(id) ‖ campo(tipo) ‖ campo(detalle) ‖ campo(quien) ‖ campo(pk_efimera) ‖ campo(creada) ‖ campo(vence)
campo(x)          = uint16_be(|x|) ‖ x
challenge         = SHA-256("SyS v1 aprobar-local" ‖ solicitudCanonica)
```

El decodificador DEBE rechazar: bytes de más o de menos, un largo fuera de la tabla, un `tipo` desconocido, un
`pk_efimera` que no corresponda al tipo, `vence ≠ creada + 300000` y un `detalle` que no sea un objeto JSON en
UTF-8 válido. El `challenge` se calcula sobre los bytes recibidos, sin volver a serializar nada.

`detalle` por tipo (lo arma el agente; el teléfono lo muestra):

- `desbloquear`: `{}` o `{"alias": "<alias>"}`. Con `alias`, aprobarlo abre la bóveda **y** da el permiso de ese
  alias: un solo aviso cuando un uso llega con la bóveda bloqueada.
- `permiso`: `{"alias", "tipo", "destino"}`.
- `agregar`: `{"alias", "tipo", "destino"}`. Nunca el valor de la credencial.
- `generar`: `{"admin", "usuario", "base", "permisos"}`, con `admin` el alias de la credencial de cPanel y
  `permisos` igual a `"SELECT"` o `"SELECT, INSERT, UPDATE, DELETE"`.
- Las políticas por credencial agregan tres tipos con este mismo formato: `politica` (cambiar la política de una
  credencial), `tope` (otra tanda de usos al pasar el tope) y `uso` (una huella para un solo uso). Su `detalle` y lo
  que hace el agente al aceptarlos están en §18.8.

**Envío.** Para cada teléfono emparejado, el agente deja en su buzón (§11.4):

```
enc, ct = HPKE.SealAuth(pkR = pkLecturaX25519, skS = skAgente, info = "SyS v1 relevo" ‖ "solicitud", aad = vacío, pt = solicitudCanonica)
{"t": "solicitud", "enc", "ct"}
```

El modo auth es la «firma» del agente sobre la solicitud: el teléfono abre con `OpenAuth(pkS = pkAgente)` y, si
falla, la descarta sin mostrarla. Sin esto, un relevo que conozca `pkLecturaX25519` podría fabricar un
`desbloquear` con su propia `pk_efimera` y quedarse con `K_tel` tras una huella legítima (mutante
`local-sin-autenticar-solicitud`, §11.12). Si `vence` ya pasó según su reloj, el teléfono no deja aprobar y muestra
«Venció; vuelve a pedirla».

### 11.6 Respuesta del teléfono

**Aprobar.** Tras mostrar el detalle, el teléfono pide la passkey:

```
navigator.credentials.get({publicKey: {rpId: "app.santoysena.app", challenge, allowCredentials: [{type: "public-key", id: credId}],
                                       userVerification: "required", extensions: {prf: {eval: {first: SHA-256("SyS v1 prf")}}}}})
```

En un `desbloquear`, con la misma huella obtiene `llavePrf`, descifra `K_tel` y la sella para el agente:

```
enc, ct = HPKE.SealBase(pkR = pk_efimera, info = "SyS v1 desbloqueo" ‖ id, aad = vacío, pt = K_tel)   (enc 32, ct 48 bytes)
```

y manda al buzón del agente (§11.8):

```
{"t": "respuesta", "id", "decision": "aprobar",
 "asercion": {"credId", "authenticatorData", "clientDataJSON", "firma"},
 "ktel": {"enc", "ct"}}                                      (ktel solo en desbloquear)
```

**Rechazar** no cuesta huella: `{"t": "respuesta", "id", "decision": "rechazar", "firmaLectura"}`, con `firmaLectura`
la firma de la llave de lectura P-256 sobre `challenge` (32 bytes). Una firma ante el relevo nunca mide 32 bytes
(§11.8), así que no se confunden.

### 11.7 Reglas del agente

El agente acepta una aprobación solo si se cumple **todo** esto:

1. `id` es de una solicitud **suya**, **pendiente** (no resuelta) y **viva** (`ahora ≤ vence` según su reloj). Las
   solicitudes viven solo en memoria: tras un reinicio no queda ninguna y toda aprobación anterior se rechaza.
2. `credId` es de un teléfono emparejado, y `firma` (DER) verifica con su `spki` sobre
   `authenticatorData ‖ SHA-256(clientDataJSON)`.
3. `authenticatorData` mide al menos 37 bytes; `rpIdHash` (bytes 0 a 31) es `SHA-256("app.santoysena.app")`; las marcas
   (byte 32) tienen **UP** (`0x01`) y **UV** (`0x04`) encendidas.
4. `clientDataJSON` es JSON UTF-8 con `type = "webauthn.get"`, `origin = "https://app.santoysena.app"` exacto,
   `crossOrigin` ausente o `false`, sin `topOrigin`, y `challenge` (base64url sin relleno) igual al `challenge` de
   esa solicitud, comparado en tiempo constante.
5. Contador (`uint32_be` de los bytes 33 a 36): si es 0, se acepta sin cambiar nada (las passkeys sincronizadas dan
   0); si no, DEBE ser mayor que el guardado para ese teléfono, y se guarda. Un contador que retrocede o se repite se
   rechaza.

**Un solo uso.** La primera respuesta válida (aprobación que cumple 1–5, o rechazo con `firmaLectura` válida de un
teléfono emparejado) **resuelve** la solicitud antes de actuar. Toda respuesta posterior para ese `id` se descarta y
el agente le manda a ese teléfono `{"t": "resuelta", "id"}` («Esa solicitud ya se resolvió»): si los dos teléfonos
aprueban casi a la vez, cuenta la primera y no se dan dos permisos. Al resolverla, el agente manda también
`{"t": "resuelta", "id"}` a los demás teléfonos, para que no gasten una huella en ella (como `resuelta` va en
claro y el relevo puede fabricarla, solo sirve de aviso). Una respuesta inválida se descarta y se registra
**sin** resolver la solicitud (si no, cualquiera la anularía). Una respuesta para una solicitud vencida se rechaza
sin contar como rechazo de la antifatiga.

**Al aceptar:**

- `desbloquear`: exige `ktel`. `K_tel = HPKE.OpenBase(sk_efimera, enc, info = "SyS v1 desbloqueo" ‖ id, aad = vacío, ct)`
  y con ella abre la ranura `tel:<idTel>` **del teléfono de ese `credId`** (§11.9) y obtiene `DK`. Si algo falla, no
  se desbloquea y se registra (no cuenta como rechazo). `K_tel` y `sk_efimera` se ponen en cero después. La bóveda se
  bloquea igual que en la 1a (8 h desde el desbloqueo o 2 h sin uso). Con `detalle.alias`, además da ese permiso.
- `permiso`: el alias queda permitido **hasta que la bóveda se bloquee**; lo cortan `revocar`, `bloquear` y el
  bloqueo automático, como en la 1a.
- `agregar`: guarda la entrada que mandó la CLI, con `DK` (sin frase).
- `generar`: genera una contraseña al azar de 24 caracteres, crea el usuario por la UAPI de cPanel (`SELECT` con
  `--solo-lectura`; si no, `SELECT, INSERT, UPDATE, DELETE`; nunca `ALL`; nombres con el prefijo `micuenta_`), la
  guarda en la bóveda y la entrega **una sola vez** al teléfono que aprobó:

  ```
  enc, ct = HPKE.SealAuth(pkR = pkEntregaX25519, skS = skAgente, info = "SyS v1 relevo" ‖ "generada" ‖ id, aad = vacío, pt = clave)
  {"t": "generada", "id", "enc", "ct"}
  ```

  El teléfono la abre tras la huella (la privada de entrega está bajo `llavePrf`). A quien pidió solo vuelve el alias.

**Quién dispara y antifatiga.** Un uso (CLI o MCP) sin permiso crea un `permiso` (o un `desbloquear` con `alias` si
la bóveda está bloqueada) y espera la respuesta hasta **60 s**; si no llega: «Pedí aprobación en tu teléfono;
vuelve a intentar». Como máximo **3** solicitudes pendientes; al menos **20 s** entre solicitudes del mismo alias;
**3 rechazos seguidos** pausan las solicitudes **10 minutos**, con aviso en la terminal y en el registro. Una
aprobación aceptada pone en cero la cuenta de rechazos.

### 11.8 Mensajes entre buzones

Todos son JSON UTF-8, con los bytes en base64url sin relleno. **Las formas de los mensajes de esta sección y de
§11.4–§11.7 mandan sobre las del plan de construcción**: si difieren, se sigue este texto.

**Separación de dominios.** Todo HPKE entre buzones usa `info = "SyS v1 relevo" ‖ ASCII(t)`, con `t` el tipo del
mensaje (`emparejar`, `respuesta`, `bloquear`, `revocar`, `solicitud`, `estado`, `ktel`, `generada`, y los de §13), seguido de
`idSesion ‖ ASCII(idTel)` en `ktel` y de `id` en `generada`. `registro` también es un tipo: el de la prueba de alta (abajo),
que va al relevo y no a un buzón. Ningún tipo es prefijo de otro. El receptor DEBE abrir con el `info` del
`t` que espera y rechazar si el `t` del JSON interior (cuando lo hay) no es el mismo.

- **Al buzón del agente** (id `base64url(pkAgente)`, §11.4; `emparejar`, `respuesta`, `bloquear`, `revocar`): el
  JSON de arriba va sellado para el agente, `enc, ct = HPKE.SealBase(pkR = pkAgente, info = "SyS v1 relevo" ‖ t, aad = vacío, pt = JSON)`, y se deja
  `{"t", "enc", "ct"}`. El relevo ve el tipo de mensaje, no su contenido.
- **Al buzón del teléfono**: `solicitud` (§11.5), `ktel` (§11.4), `generada` (§11.7), `resuelta` (en claro: solo
  lleva `id`) y `{"t": "estado", "enc", "ct"}`, sellado como una solicitud (`SealAuth` para `pkLecturaX25519`,
  `info = "SyS v1 relevo" ‖ "estado"`), con este texto plano exacto:

  ```
  {"t": "estado", "desbloqueada": <bool>, "permisos": [{"alias": <string>, "vence": <string ISO-8601 UTC | null>}]}
  ```

  `vence` es la hora en que el permiso deja de valer si se conoce (el bloqueo automático), o `null`.
- **Control desde el teléfono** (bajar privilegios no cuesta huella): `{"t": "bloquear", "ts", "firmaLectura"}` y
  `{"t": "revocar", "alias", "ts", "firmaLectura"}`, con `firmaLectura` de la llave de lectura P-256 sobre
  `"SyS v1 relevo" ‖ uint64_be(ts) ‖ campo(t) ‖ campo(alias)` (`alias` vacío en `bloquear`). El agente los acepta
  solo de un teléfono emparejado, con `ts` a ±120 s de su reloj y mayor que el último `ts` aceptado de ese teléfono
  (el último `ts` vive en memoria: tras un reinicio la bóveda ya está bloqueada y la ventana de 120 s acota la repetición).
  Uno falso o repetido solo podría bloquear o revocar: nunca da acceso.
- **Ante el relevo**, el dueño de un buzón firma exactamente estos bytes:

  ```
  "SyS v1 relevo" ‖ método ‖ ruta ‖ uint64_be(ts) ‖ SHA-256(cuerpo)
  ```

  `método` en ASCII (`GET`, `POST`, `PUT`, `DELETE`); `ruta` en ASCII, exacta, con el prefijo `/api` y sin la query
  (`/api/buzon/<id>/mensajes`); `ts` en milisegundos Unix; `SHA-256` del cuerpo tal cual se envía, o de la cadena
  vacía si no hay cuerpo. Va en la cabecera `x-santo-firma: <ts en decimal, ms>.<firma en base64url>`. Algoritmo según
  el dueño del buzón: el del agente, **Ed25519** (firma de 64 bytes); el del teléfono, **ECDSA P-256 con SHA-256**
  sobre esos bytes, firma IEEE P1363 (`r ‖ s`, 64 bytes, la que da WebCrypto). El relevo acepta `ts` a ±120 s de su
  reloj y cada firma **una sola vez**: recuerda el SHA-256 de los bytes firmados, no la firma, así que otra firma ECDSA de
  los mismos bytes tampoco sirve. En las rutas del dueño lo recuerda por el id de buzón enviado; en los depósitos, por
  la llave pública de quien deja. Guarda como máximo 2048 por cada uno; con ese tope lleno no acepta más hasta que
  caduquen. Lo recuerda solo en memoria: tras reiniciar el relevo, una petición capturada se puede repetir una vez mientras su
  `ts` siga dentro de los 120 s. La última lista de cada agente y los códigos gastados sí están en disco. El método
  empieza por una letra ASCII y `uint64_be(ts)` de un tiempo actual empieza por `0x00`: las dos firmas de la llave de
  lectura que llevan esta etiqueta no se confunden, y la de un rechazo (32 bytes sin etiqueta) tampoco.
- **Rutas del relevo.** Las firma el dueño del buzón, salvo el depósito, que lo firma quien deja el mensaje:

  | Ruta | Cuerpo | Respuesta buena |
  |---|---|---|
  | `GET /api/relevo` (sin firma) | — | `200` `{"v": 2, "pk"}`: versión y llave X25519 del relevo (32 bytes) |
  | `POST /api/buzon` | agente: `{"id", "tipo": "ed25519", "publica", "prueba"?: {"enc", "ct"}, "alta"?}`; teléfono: `{"id", "tipo": "p256", "publica", "agente"?, "sesion"?}` | `201` `{"ok": true, "v": 2}` |
  | `PUT /api/buzon/<id>/telefonos` (solo un agente) | `{"telefonos": [pkLecturaP256], "sesiones": [{"id", "dura"}]}` | `204` |
  | `POST /api/buzon/<id>/mensajes` | `{"cuerpo"}`, con `x-santo-de` | `202` `{"ok": true}` |
  | `GET /api/buzon/<id>/mensajes?espera=<s>&acuse=1` | — | `200` `{"epoca", "mensajes": [{"n", "cuerpo"}]}` |
  | `POST /api/buzon/<id>/acuse` | `{"epoca", "hasta"}` | `204` |
  | `PUT /api/buzon/<id>/push` | `{"suscripcion"}` | `204` |
  | `DELETE /api/buzon/<id>` | — | `204` |

  `<id>` cumple `[A-Za-z0-9_-]{1,64}`. Un cliente que recibe otra cosa que un `v` de 2 o más trata al relevo como no
  disponible.
- **Errores.** El cuerpo es `{"error": "<texto>", "codigo": "<clave>"}`:

  | `codigo` | Estado | Cuándo |
  |---|---|---|
  | `invalido` | 400 | el cuerpo, la suscripción, el acuse o la lista no tienen su forma |
  | `firma` | 401 | la firma falta, no vale, está fuera de la ventana o ya se usó; también si no existe el buzón de quien firma, o si manda una lista quien no es un agente admitido |
  | `prueba` | 403 | la prueba de alta no vale, o falta y el buzón del agente no existe |
  | `alta-cerrada` | 403 | el agente necesita un código de alta y no trae uno que sirva |
  | `sin-respaldo` | 403 | el agente no tiene ese teléfono en su lista, o no hay una sesión viva que lo respalde |
  | `no-existe` | 404 | se deja un mensaje en un buzón que no existe |
  | `otra-llave` | 409 | el buzón, o el agente admitido, existe con otra llave |
  | `viejo` | 409 | ya hay una lista de teléfonos igual de reciente o más nueva |
  | `epoca` | 409 | el acuse es de otra época del buzón |
  | `grande` | 413 | el cuerpo pasa de su tope |
  | `actualizar` | 426 | así hablaba un cliente anterior, y ya no se acepta (ver «Migración y gracia») |
  | `ritmo` | 429 | demasiados mensajes por minuto o buzones nuevos por hora |
  | `lleno` | 429 | el buzón de destino no tiene lugar |
  | `cupo` | 429 | se llegó al tope de buzones, de agentes o de teléfonos, de mensajes de un buzón provisional, o de bytes de un agente |
  | `lleno-total` | 503 | no cabe nada más en el relevo |

  En las rutas del dueño un buzón que no existe da `401`, igual que una firma mala: el dueño lo registra otra vez. El
  `404` es solo del buzón de destino de un depósito. Una ruta desconocida (404), un método no permitido (405) y un error
  interno (500) no llevan `codigo`.
- **Registro del buzón.** Un buzón existe solo si su dueño lo registró con `POST /api/buzon`, firmado con **la misma
  llave que registra** (`publica`) sobre los bytes de arriba, con `método = "POST"` y `ruta = "/api/buzon"`. Registrar otra
  vez con la misma llave responde `201` y cuenta como lectura; con otra, `409` `otra-llave`. El agente registra el suyo al
  arrancar si tiene teléfonos o un código de alta sin usar, una vez al día, antes de mostrar un enlace y cuando el relevo
  deja de reconocerlo; el teléfono, al emparejar, en la primera lectura de cada apertura de la app y cuando el relevo no lo reconoce.
- **Alta de un agente.** Para **crear** su buzón, el agente demuestra que tiene la privada X25519 de la que sale su id:

  ```
  enc, ct = HPKE.SealAuth(pkR = pk del relevo, skS = skAgente, info = "SyS v1 relevo" ‖ "registro", aad = vacío,
                          pt = publica)                      (la Ed25519 del agente, 32 bytes)
  prueba  = {"enc", "ct"}
  ```

  El relevo abre con `OpenAuth(pkS = el id decodificado)` y exige que el texto sea la `publica` del cuerpo. Su llave es
  nueva en cada arranque y no se guarda: ante `prueba`, el agente la pide otra vez y repite una sola vez.

  Además hace falta un **código de alta** (`alta`): 16 bytes al azar (22 caracteres), de un solo uso. Lo crea quien
  administra el relevo; vale 24 horas si no se indica otra cosa (de 1 a 168), y puede haber hasta 32 sin usar y sin
  vencer. El agente lo lee de un archivo de su carpeta de estado y lo borra cuando el relevo lo admite.

  | Situación del agente | Prueba | Código |
  |---|---|---|
  | Crea su buzón y no consta como probado | obligatoria | obligatorio |
  | Crea su buzón y ya consta como probado | obligatoria | no hace falta |
  | Reconfirma un buzón que existe con su misma llave | no hace falta; si la trae, tiene que valer | no se mira |

  Si falta la prueba de quien crea, el error es `prueba`. Si la trae pero el código falta o no sirve, el relevo responde
  `alta-cerrada` **sin abrir la prueba**. El código se gasta junto con la admisión, en una sola escritura; un alta
  rechazada no lo gasta.

  La admisión no vence: un agente probado sigue admitido, y ocupa uno de los 32 lugares, aunque su buzón se borre. Solo
  deja de estarlo si quien administra el relevo lo saca con una orden:

  | Orden | Qué hace |
  |---|---|
  | `altas.mjs agentes` | lista los agentes admitidos: su id, si consta como probado, desde cuándo, cuántos teléfonos tiene, si tiene buzón y si está por quitar |
  | `altas.mjs quitar-agente <id>` | deja una marca para ese agente en `quitados.json`; el id puede ser el completo o sus 8 primeros caracteres |

  El relevo aplica las marcas al arrancar y cada minuto, sin detenerse: borra el buzón del agente, da 24 h a los de sus
  teléfonos y lo saca de `agentes.json`, donde anota la marca aplicada para no aplicarla dos veces. Si vuelve un archivo de
  buzones viejo, ese agente sale otra vez en lugar de adoptarse. Para volver a entrar necesita la prueba y un código de alta
  nuevo. Si `agentes.json` se pierde, las marcas se aplican de nuevo, también a un agente que había vuelto a entrar. Con
  `quitados.json` dañado el relevo sigue funcionando, lo dice en su diario y lo intenta otra vez cada minuto.
- **Archivos de la admisión** (modo `600`, junto al de buzones). Cada uno tiene un solo escritor:

  | Archivo | Lo escribe | Contiene |
  |---|---|---|
  | `altas.json` | la orden de quien administra (`altas.mjs`) | de cada código, su huella, cuándo se creó, cuándo vence y una nota; nunca el código |
  | `quitados.json` | la orden de quien administra (`altas.mjs`) | el id de cada agente que se mandó sacar y su marca, distinta en cada orden |
  | `agentes.json` | el relevo | los agentes admitidos con su llave y su última lista, las huellas de los códigos gastados hasta que vencen y las marcas de `quitados.json` ya aplicadas |

  Si `agentes.json` falta al arrancar, o está dañado (se aparta una copia), el relevo lo crea con una **marca** de la hora: los
  códigos creados hasta ella, incluida, ya no sirven, porque no se sabe cuáles se gastaron. Los agentes que tienen buzón
  se **adoptan**: quedan en la lista sin constar como probados. Uno adoptado queda probado cuando registra su buzón con
  la prueba; si no lo hace en 14 días, sale de la lista y se borra su buzón.
- **Respaldo: cada agente responde por sus teléfonos.** Con `PUT …/telefonos` el agente manda su lista **completa**: las
  llaves `pkLecturaP256` de sus teléfonos y las sesiones de emparejar abiertas (`id` es `idSesion` en base64url; `dura`, los
  segundos que le quedan, de 1 a 900). Cada una reemplaza a la anterior. Una sesión que se repite conserva su primer
  vencimiento. La lista solo vale si su `ts` firmado es mayor que el de la última, o que la marca de `agentes.json` si no
  hubo ninguna; si no, `409` `viejo`. Un `ts` guardado que va más de 120 s por delante del reloj del relevo no cuenta.

  El agente manda la lista después de cada registro y cada vez que cambia. Si no puede leer su archivo de teléfonos **no
  manda ninguna**, porque una vacía los daría de baja a todos; solo un archivo que no existe equivale a no tener teléfonos.

  Al recibir una lista, el relevo:
  - deja **firmes** los buzones de las llaves listadas que son de ese agente o no tienen ninguno (estos pasan a ser suyos);
    nunca le quita un buzón a otro agente ni crea uno;
  - da 24 h a los buzones de ese agente cuya llave no está: son los **quitados**. Leer no alarga ese plazo. Los
    provisionales conservan el suyo.
- **Registro de un teléfono.** El relevo decide así:

  | Situación | Resultado |
  |---|---|
  | El buzón ya existe con esa llave | `201`. Si nombra a un agente que **lo tiene en su lista**, pasa a ser de ese agente; si no lo tiene, el buzón sigue como estaba |
  | Nuevo, con un id que no sale de la llave | `426` `actualizar` |
  | Nuevo, y el agente que nombra lo tiene en su lista | `201`, firme, sin sesión |
  | Nuevo, y nombra una sesión viva de ese agente | `201`, **provisional** |
  | Nuevo, sin nada de eso | `403` `sin-respaldo` |

  Así nadie carga sus buzones a la cuenta de un agente ajeno con solo nombrarlo. Un buzón provisional dura lo que la
  sesión más 5 minutos; hay hasta 3 vivos por sesión. Solo puede dejarle a su agente mensajes `emparejar`: 3 por buzón y
  sesión, de hasta 8192 bytes cada uno. Si el agente llegó a su tope de buzones, el relevo desaloja primero los quitados y,
  para un teléfono de la lista, también los provisionales. Si aun así no hay lugar, o ya hay 3 provisionales en la
  sesión, responde `429` `cupo`.
- **Depósito.** Quien deja un mensaje pone el id de su propio buzón en `x-santo-de` y firma con la llave de ese buzón. El
  relevo solo acepta mensajes entre un agente y un teléfono que es suyo y está en su lista, en los dos sentidos, más
  los de un provisional; si no, `sin-respaldo`. La firma se comprueba antes de decir si el destino existe.

  `x-santo-de` **no va en lo firmado**, y no hace falta: solo dice con qué llave comprobar. Si alguien la cambia por el id
  de otro buzón, la firma se comprueba contra otra llave y falla. Si la cambia por otro id del mismo dueño, no gana un
  segundo uso, porque las firmas se recuerdan por la llave pública y no por el id.

  Un depósito rechazado (por ritmo o por espacio, entre otros) no gasta su firma. No hay contador de firmas fallidas: uno
  por IP o por buzón dejaría que un extraño bloqueara al dueño verdadero.
- **Lectura y acuse.** El `GET` con `acuse=1` entrega los mensajes en orden y **no los borra**; si no hay, espera hasta
  `espera` segundos (25 como máximo). `n` siempre crece dentro de una misma `epoca` (8 bytes al azar, 11 caracteres), que
  cambia si el buzón se crea de nuevo; `n` puede saltar números. El acuse borra hasta `hasta`, incluido; repetirlo no hace nada.
  Con otra `epoca` da `409` `epoca`, y con un `hasta` que el relevo todavía no dio, `400`.

  Una lectura cortada se repite. Por eso quien lee recuerda hasta qué `n` llegó en cada `epoca`, no procesa dos veces lo ya
  visto y acusa también lo que descarta. El teléfono acusa un mensaje solo cuando ya lo guardó o lo descartó. Un mensaje que nadie acusa se borra a
  las **24 horas**.
- **Topes del relevo** (es público y puede compartir el servidor con otros sitios):

  | Qué | Tope |
  |---|---|
  | Agentes admitidos con código | 32 |
  | Buzones en total | 384 |
  | Buzones por agente, contando el suyo | 12 |
  | Teléfonos en la lista de un agente | 7 |
  | Sesiones de emparejar en la lista | 3 |
  | Mensajes por buzón | 50 |
  | Bytes de mensajes por buzón | 262 144 (256 KiB) |
  | Bytes de mensajes por agente, entre su buzón y los de sus teléfonos | 524 288 (512 KiB) |
  | Bytes de mensajes en total | 16 777 216 (16 MiB) |
  | Tamaño de un mensaje (`cuerpo`) | 65 536 bytes |
  | Cuerpo de las demás peticiones | registro 1024, acuse 256, lista 4096, suscripción 8192 bytes; el de un depósito, entero, 66 560 |
  | Depósitos firmados | 60 por minuto por llave de quien deja, y 60 por minuto por buzón de destino |
  | Depósitos que solo entran por la gracia (abajo) | 60 por minuto por buzón de destino, en una cuenta aparte, y 30 por minuto por IP |
  | Buzones nuevos | 10 por hora por IP |

  Los agentes adoptados no se rechazan por el tope de 32, pero ocupan lugar en él. Los teléfonos migrados que aún no
  tienen agente comparten entre todos una sola cuenta de 512 KiB. Una IPv6 cuenta por su red /64. Detrás de Apache la IP
  es la última de `X-Forwarded-For`, que solo se cree si el par del socket es `127.0.0.1` y, cuando el relevo tiene
  configurado el secreto del proxy, si la petición lo trae en `X-Santo-Proxy`. Un buzón que su dueño no lee (ni registra)
  en **30 días** se borra.
- **Migración y gracia.** Antes, el id del buzón del teléfono era al azar (22 caracteres), se leía sin acuse y se dejaba
  sin firmar. Al arrancar con un archivo de ese formato, el relevo guarda una copia, pasa cada buzón de teléfono a su id
  derivado y conserva el id viejo como **alias**: lo aceptan las rutas, `x-santo-de` y el `id` del cuerpo de
  `POST /api/buzon`, y la firma se comprueba sobre la ruta y el cuerpo tal como se enviaron. Ningún teléfono se empareja de nuevo.

  Cada buzón migrado, y solo ellos, tiene una **gracia** de 14 días como máximo:

  | Qué se sigue aceptando | Termina antes si |
  |---|---|
  | Leer sin `acuse=1` (entrega y borra) | buzón de un teléfono: 24 h después de su primera lectura con acuse; el de un agente: en cuanto registra con una prueba buena |
  | Dejar sin firma en el buzón de un teléfono (avisa por push como siempre) | el relevo **recibe** una lista de su agente que lo incluye |
  | Dejar sin firma en el buzón de un agente | 24 h después de que el relevo tenga su lista y hayan leído con acuse todos los teléfonos de ella que tienen buzón migrado (lo último que ocurra; si ninguno lo tiene, desde que llega la lista) |
  | Dejar, en el buzón de un agente, con una firma que vale pero de quien el agente todavía no respalda (sin push) | lo mismo que la fila anterior |

  Arrancar con una lista ya guardada no cambia ninguna gracia. La de dejar sin firma en el buzón de un teléfono termina
  antes solo cuando llega una lista; la del buzón del agente puede acortarse con la guardada, al leer un teléfono. Después
  de la gracia, un cliente anterior recibe `426` `actualizar` al leer y al dejar. Un depósito con `x-santo-firma` o `x-santo-de` nunca se trata como uno sin firma: si
  la firma no vale, es `401`.
- **Aviso push.** El relevo manda el aviso solo cuando llega una `solicitud` (carga `{"t":"hay-algo"}`, «Hay algo
  que aprobar») o una `generada` (carga `{"t":"generada"}`, «Llegó una clave nueva»); lo distingue por el `t`
  en claro. `estado`, `resuelta` y `ktel` no avisan.

### 11.9 Bóveda v2

```
cabecera   = "SYSB2" ‖ uint8(n) ‖ desc_1 ‖ … ‖ desc_n                    (1 ≤ n ≤ 8)
desc frase = uint8(1) ‖ uint32_be(m) ‖ uint32_be(t) ‖ uint8(p) ‖ sal(16)
desc tel   = uint8(2) ‖ uint8(largo) ‖ idTel (ASCII)
archivo    = cabecera ‖ (nonce_i(24) ‖ DKcifrada_i(48)) para i = 1…n ‖ nonce(24) ‖ contenidoCifrado

DKcifrada_i      = XChaCha20-Poly1305.Seal(llave_i, nonce_i, DK, aad = "SyS v1 ranura" ‖ desc_i)
contenidoCifrado = XChaCha20-Poly1305.Seal(DK, nonce, JSON del contenido, aad = cabecera)
llave_frase      = Argon2id(frase, sal, m, t, p, L = 32)      (parámetros de la 1a)
llave_tel        = K_tel                                       (32 bytes, directa)
```

- `DK` mide 32 bytes al azar y se crea con la bóveda (o en la migración).
- El `aad` de cada ranura es **su propio descriptor**, no la cabecera entera: agregar o quitar una ranura no obliga
  a volver a cifrar las demás, cuyas llaves el agente no tiene (la `K_tel` de otro teléfono). La lista completa de
  ranuras queda autenticada por el `aad` del contenido: cambiar cualquier byte de la cabecera impide abrir.
- Reglas de lectura: exactamente una ranura `frase`; `idTel` únicos, de 1 a 32 caracteres en `[A-Za-z0-9_-]`; ningún
  tipo desconocido; los topes de Argon2id de la 1a; ni bytes de más ni de menos. Cualquier desviación: «archivo de
  bóveda inválido».
- Cada escritura usa nonces nuevos para lo que vuelve a cifrar; las ranuras que no cambian se copian tal cual.
- La magia es `SYSB3` en lugar de `SYSB2` cuando alguna entrada lleva política (§18.1); el resto es idéntico.
- **Migración**: una bóveda v1 (`SYSB1`) se convierte a v2 la primera vez que se abre con la frase: `DK` nueva, una
  ranura `frase` con sal nueva, y el v1 se conserva como `.bak`.

### 11.10 Lo que ve el relevo y lo que no cubre

El relevo ve los ids de los buzones, tamaños y horas de los mensajes, `pkLecturaP256`, la clave Ed25519 del agente,
las suscripciones de Web Push, los `id` de `resuelta` y de `generada`, `sesion` e `idTel` de `ktel`, el tipo `t` de cada
mensaje, la IP de quien deja o lee y cuándo lee cada dueño. Por las listas y los depósitos firmados ve además **qué
teléfono es de qué agente**, cuántos tiene cada agente, cuándo se empareja o se quita uno, de qué buzón sale cada mensaje,
e `idSesion` **antes** de emparejar. Conocer `idSesion` no permite emparejar: el `mac` necesita `secreto`, que no pasa por el
relevo. No ve el detalle de las solicitudes, `K_tel`, `DK`, las credenciales, la clave generada ni
el código de emparejamiento. El aviso push solo dice «Hay algo que aprobar» (o «Llegó una clave nueva»).

No cubre:

- **PWA alterada** servida por un relevo comprometido: al aprobar algo legítimo podría quedarse con `K_tel`.
- **Llave de lectura robada**: con su privada X25519, el modo auth de HPKE permite fabricar solicitudes que ese
  teléfono acepta como del agente (KCI); con una huella engañada podría pedir `K_tel`. Quien la tiene ya ejecuta
  código en el origen del teléfono: es el caso anterior.
- **Teléfono robado y desbloqueado** con la huella o el PIN de su dueño, o la cuenta de Google tomada junto con un
  teléfono emparejado.
- **Adivinar el código**: con el enlace filtrado, 1 en 10⁶ por sesión (un intento por sesión).
- **Disponibilidad**: un relevo hostil puede retrasar, borrar o repetir cualquier mensaje y fabricar `resuelta`. También puede
  contestar al instante para que el agente lea sin parar: tras 60 lecturas instantáneas en un minuto, el agente espera 1 s
  antes de cada una, así que queda en una por segundo, más o menos.
- **Un `estado` viejo repetido**: un relevo hostil puede volver a entregar un `estado` que el agente selló antes, y el teléfono
  lo muestra como el actual, porque no lleva contador. No da acceso a nada. Queda abierto.
- **Mensajes sin firma durante la gracia** (§11.8): quien conozca el id del buzón **del agente** puede dejarle mensajes sin
  firma y llenarlo con unos cuatro de 64 KiB. Mientras esté lleno, las respuestas de los teléfonos reciben `429` `lleno`,
  hasta que el agente lee y acusa. El buzón de un teléfono deja de aceptarlos en cuanto el relevo recibe la primera lista
  de su agente que lo incluya; hasta entonces, quien conozca su id también puede llenarlo y provocar avisos push. En ningún caso puede fabricar una solicitud ni una respuesta: los sellos y
  las firmas de §11.5 a §11.7 no dependen del relevo. Lo que va en claro (`resuelta`) ya se trata solo como un aviso.
- **Enlace de emparejar filtrado**: quien lo tenga puede ocupar los 3 buzones provisionales de esa sesión, y el teléfono
  verdadero recibe `429` `cupo`. Se resuelve con otra sesión.
- **Saber si un buzón existe**: un depósito responde distinto si el destino existe (`202`, `403` o `426`) o no (`404`), y
  `POST /api/buzon` con una llave cualquiera también (`409` si existe; `403` o `426` si no). Para preguntarlo hay que conocer el id, que tiene 256 bits (128 en los alias de teléfonos migrados): no se encuentra probando.
- **Olvidar no rota `DK`**: `santo olvidar` quita la ranura `tel:<idTel>` (también del `.bak`, que queda igual a la
  versión nueva), pero `DK` sigue siendo la misma. La `K_tel` de un teléfono olvidado todavía abre las copias
  anteriores de la bóveda que tengan su ranura (respaldos). Rotar `DK` exigiría volver a cifrar las ranuras de los
  demás teléfonos, cuya `K_tel` el agente no tiene: habría que emparejarlos de nuevo. Quien pierde un teléfono debe
  borrar esas copias.

### 11.11 Fase 2: aprobaciones ES256

Las aprobaciones del teléfono son aserciones WebAuthn ES256, no firmas Ed25519. La fase 2 usará el mismo teléfono
para aprobar invitaciones, así que la «apertura aprobada» (§5, firma Ed25519 de `IK_E`) tendrá que aceptar también
una aprobación WebAuthn ES256. Se resuelve al diseñar la fase 2, con `version` nueva si hace falta.

### 11.12 Propiedades y modelo formal

`protocolo/proverif/aprobacion-local.pv`, con el relevo y la IA como atacante, verifica:

- **Secreto** de `K_tel`, `DK` y la clave generada (con la bóveda en disco y el enlace de emparejar en manos del
  atacante).
- **Aprobación exacta e inyectiva**: `AgenteAcepta(id, tipo, detalle) ⇒ TelefonoAprueba(id, tipo, detalle)`, una
  aceptación por aprobación (sin repeticiones).
- **Emparejamiento**: el agente solo empareja la passkey cuyo código confirmó la persona; la IA sin la frase no
  empareja nada.

Los mutantes (`protocolo/proverif/mutantes/local-*.pv`) quitan un control cada uno y muestran el ataque: sin la
frase, sin el código, sin un solo uso y sin autenticar la solicitud. Quitar `id` del `info` de `desbloquear` no hace
caer ninguna consulta: con una `pk_efimera` nueva por solicitud, `id` en el `info` es defensa en profundidad. Detalle
en `protocolo/proverif/LEEME.md`.

**La prueba de alta es un oráculo.** El agente sella en modo auth, con la misma `skAgente` que autentica las solicitudes,
hacia la llave que le dé el relevo, que es el atacante. El modelo se lo concede sin límite, y además le deja elegir el texto
sellado. Lo que separa esa prueba de una solicitud es su `info` (`registro`). El mutante `local-registro-sin-separar` le
pone el `info` de una solicitud y caen los secretos de `K_tel` y `DK`: el relevo pide una prueba hacia `pkLecturaX25519` con
un `desbloquear` suyo como texto, y el teléfono lo toma por auténtico.

El código de alta, el respaldo, el acuse y los depósitos firmados no se modelan: protegen la disponibilidad y evitan el
abuso del relevo, no el secreto ni la autenticidad. En el modelo el relevo ya es el canal del atacante. Tampoco se modela
que una petición firmada ante el relevo se puede repetir una vez, dentro de sus 120 s, si el relevo se reinicia (§11.8).

Los vectores de prueba de la solicitud, el `challenge`, el código de emparejamiento y la bóveda v2 se publican en
`protocolo/vectores-v1.json` (bajo `aprobacion_local`; la bóveda en `aprobacion_local.boveda_v2`). Los genera
`npm run vectores` en `nucleo/` (`nucleo/test/fijos/vectores.ts`, deterministas a partir de la semilla); las pruebas
de `nucleo/` comprueban que el archivo coincide con lo generado y `local/test/boveda.test.ts` abre la bóveda del
vector con la frase y con `K_tel`.

Los de §11.8 están en `protocolo/vectores-relevo.json`: el id derivado del buzón, la huella de un código de alta, los bytes
que se firman ante el relevo y una prueba de alta que se puede abrir. Cada entrada de `firmados` es una petición completa
(`ruta`, `cuerpo` y `cabeceras`), con llaves privadas fijas que también se publican. El relevo las acepta tal cual, en
el orden del archivo y a la hora de su `ts`, con esos dos buzones registrados y, para el acuse, con la `epoca` del ejemplo y el
mensaje 3 ya dejado; lo comprueba `relevo/test/vectores-relevo.test.ts`. Una firma ECDSA propia puede ser distinta de la publicada y valer igual. Los genera
`npm run vectores-relevo` en `nucleo/`.

## 12. La puerta, entrega 1

La puerta es un proxy inverso (`puerta/`) que deja a una persona usar un sistema web sin que la contraseña ni la
cookie de sesión real lleguen a su navegador. Esta sección fija los valores y las invariantes de la entrega 1. El
protocolo con el agente y con el teléfono (quién pide la entrada, quién la aprueba y cómo viaja el vale) es el de la
entrega 2, con su modelo ProVerif (§13).

### 12.1 Subdominio opaco

Cada sistema registrado se sirve en su propio subdominio, que no revela el nombre ni la marca del sistema real:

    p-<10 hex> = "p-" + primeros 10 hex de HMAC-SHA256(secreto de la instalación, idSistema ‖ "\n" ‖ origenReal)

El secreto de la instalación es local a la puerta y no sale de ella. Dos sistemas, o dos orígenes reales del mismo
sistema, dan subdominios distintos.

### 12.2 El pase

Tras una entrada válida, la puerta le da a la persona un **pase**:

- cookie `__Host-sys-pase`, con `HttpOnly; Secure; SameSite=Lax; Path=/` y sin `Domain`;
- valor opaco de 32 bytes al azar (base64url), sin significado fuera de la tabla de la puerta;
- dura **15 minutos** y se renueva con el uso; tope de jornada de **8 horas** (configurable);
- atado a la IP de la persona: la última de `X-Forwarded-For` si el par es `127.0.0.1`, como `ipDe` del relevo.

El pase vale solo en el subdominio donde se emitió. Como la cookie va sin `Domain` y con el prefijo `__Host-`, el
navegador no la manda a ningún otro subdominio; además la puerta guarda con cada pase el subdominio al que
pertenece y rechaza el que llegue a otro.

### 12.3 El vale

El **vale** es el medio de pasar de «la entrada fue aprobada» a «el navegador tiene un pase»:

- 32 bytes al azar;
- **un solo uso**: al canjearlo se borra, valga o no el canje;
- vence a los **60 segundos**;
- vale para **un solo subdominio**: canjearlo en otro falla y lo consume.

El vale que la puerta emite para saltar a un origen hermano del mismo sistema (`/__puerta/salto`) lleva además la
IP y el tope de jornada del pase que lo pidió: solo lo canjea esa IP, y el pase nuevo hereda ese tope. Saltar de un
origen a otro no reinicia las 8 horas ni suelta la atadura a la IP.

### 12.4 Prefijo reservado

Las rutas propias de la puerta cuelgan de `/__puerta/` y **nunca se reenvían** al sistema real. Una petición del
navegador bajo ese prefijo que la puerta no conozca recibe 404 de la puerta, no del sistema.

### 12.5 Cookies

- Toda cookie que la puerta deja pasar al navegador va **sin `Domain`**, para que quede atada al subdominio opaco.
- Las cookies `HttpOnly` del sistema real **nunca** pasan: la puerta las guarda en su propio almacén y las
  presenta ella al sistema real.
- En ese almacén cada cookie queda atada al **puerto** del origen que la puso: a diferencia de un navegador, la
  puerta nunca manda a `host:443` una cookie que puso `host:2083` (ni al revés), aunque el dominio coincida. Las
  cookies que llegan de la entrada con Chromium se atan a los puertos cuyas respuestas las pusieron; las que puso
  JavaScript, al puerto de la página de llegada.

### 12.6 Tiempos hacia el sistema real

Conexión **10 s**; cabeceras de respuesta **60 s**; flujo sin actividad **120 s**. Para la entrada con Chromium:
**45 s** como máximo, cola de **2** a la vez y un perfil nuevo en cada entrada.

### 12.7 Invariantes

1. **Ninguna cookie `HttpOnly` del sistema real llega al navegador**, ni la contraseña, ni aparecen en un mensaje
   de error, en el registro o en el disco de la puerta.
2. **La puerta solo conecta a orígenes registrados**: el de `inicio` de cada `Sistema`, más los dominios
   registrables de `permitidos`. Una redirección o un enlace a otro origen no se sigue; sale al navegador como
   enlace externo o se rechaza. Sin `permitirInternos`, tampoco conecta a IP internas ni usa `http`.
3. **El pase de un subdominio no vale en otro** (§12.2), y un vale canjeado en el subdominio equivocado queda
   consumido.
4. Los nombres de subdominio no dependen del nombre del sistema real (§12.1).
5. **Un sistema no alcanza a otro a través del navegador.** Todos los subdominios de la puerta son el mismo
   «site», así que `SameSite` no los separa. Una petición con `Sec-Fetch-Site: same-site` o `cross-site` solo se
   reenvía si su `Origin` (cuando viene, decide él) o, sin `Origin`, su `Referer` es de un subdominio del mismo
   sistema, o si es una navegación de primer nivel (`GET` con `Sec-Fetch-Mode: navigate` y
   `Sec-Fetch-Dest: document`); si no, 403. No hay excepciones por tipo de recurso. Un `Origin` ajeno nunca se
   traduce al origen del sistema real: se quita.

### 12.8 Pruebas de la entrega 1

La entrega 1 se prueba sola, sin el agente: con sistemas de mentira en puertos al azar
(`puerta/test/fijos/sistemas.ts`) y cuentas desechables. El archivo de claves de prueba vive fuera del repo con
modo `600`, y la puerta se niega a leerlo con otro modo. Sin una `autoridad` (§13), la puerta sigue funcionando
como en la entrega 1, con el vale aleatorio de §12.3. Con ella, el canje acepta además el vale firmado de §13.6.

## 13. La puerta, entrega 2

Esta sección fija cómo una persona del equipo (un **miembro**) entra a un sistema por la puerta con la passkey de
su teléfono, o con un QR desde una computadora; cómo la puerta obtiene la clave del sistema a través del agente,
con un permiso por jornada del dueño; y cómo el dueño administra personas, sistemas y reglas desde su teléfono.
La autoridad vive en el agente: personas y sistemas se guardan dentro de la bóveda, y todo lo que da acceso lo
aprueba el dueño con su huella (solicitudes de §11.5 con tipos nuevos). La puerta habla con el agente por un socket
propio (§13.7); el teléfono del miembro habla con la puerta por HTTPS y **nunca** con el relevo; el teléfono del
dueño sigue hablando con el agente por los buzones del relevo (§11.8). Modelo formal: `protocolo/proverif/puerta-miembros.pv`
(§13.9). **Esta sección manda sobre el plan de construcción** si difieren.

Valen las convenciones de §11.2: `campo(x) = uint16_be(|x|) ‖ x`, tiempos en milisegundos `uint64_be`, base64url sin
relleno con el decodificador estricto de §3.

Etiquetas nuevas (cadenas ASCII exactas, sin byte nulo final):

| Etiqueta | Uso |
|---|---|
| `SyS v1 miembro` | prefijo del mensaje del `mac` del alta; `info` del HKDF del código del alta; prefijo del `info` del HPKE del alta (seguido de `idInv`) |
| `SyS v1 entrar` | prefijo del `reto` que firma la passkey del miembro para entrar |
| `SyS v1 vale` | prefijo de lo que firma `skVales` en un vale |

`SyS v1 miembro` se usa en tres primitivas distintas (HMAC, HKDF y HPKE), como `SyS v1 relevo` en §11.2: ninguna
entrada de un uso puede tomarse por la de otro.

Tipos HPKE nuevos entre buzones (§11.8): `panel`, `r-panel` y `aviso`. Ninguno es prefijo de otro tipo ni tiene a
otro de prefijo.

### 13.1 Identificadores y registros de la bóveda

- `idPersona`: 8 bytes al azar en base64url (11 caracteres). `idSistema`: `[a-z0-9-]{1,32}`, nunca `portal`.
  `idEntrada`, `idVale` e `idInv`: 16 bytes al azar.
- El `Contenido` de la bóveda (§11.9) gana dos campos opcionales: `personas` y `sistemas`. Ausentes equivalen a la
  lista vacía, así que una bóveda de la 1b se lee sin migrar. `Horario`, `Persona`, `Reglas`, `RecetaEnsenada` y
  `SistemaGuardado` se definen y exportan en `nucleo/src/puerta.ts`, porque los usan tres paquetes. `Contenido` y la
  variante `web` de `Entrada` quedan en `local/src/boveda.ts`, que importa y reexporta esos cinco tipos. `nucleo`
  nunca depende de `local`. Su forma es esta:

```ts
type Horario = { dias: number[]; desde: string; hasta: string };   // dias 0 = domingo .. 6; "HH:MM" en la hora del servidor
type Persona = { id: string; nombre: string; credId: string; spki: string; contador: number;
  sistemas: string[]; horario: Horario | null; maxMinutos: number | null /* 15..480 */; creada: string };
type Reglas = { sensibles: string[]; descargas: 'permitir' | 'pedir' | 'bloquear'; ritmoPorMin: number; salir: string | null };
type RecetaEnsenada = { usuario: string; clave: string; boton: string; totp: string | null };   // selectores CSS
type SistemaGuardado = { id: string; nombre: string; inicio: string; alias: string; permitidos: string[];
  plantilla: 'cpanel' | 'whm' | 'wordpress' | null; entrada: 'puerta' | 'persona';
  reglas: Reglas; receta: RecetaEnsenada | null };
type Contenido = { entradas: Entrada[]; personas?: Persona[]; sistemas?: SistemaGuardado[] };
```

- Topes, que el agente DEBE hacer cumplir al guardar: 64 personas y 32 sistemas; `nombre` de 1 a 64 caracteres y
  sin caracteres engañosos (`tieneEnganosos` de `nucleo`); `inicio` empieza por `https://` y no lleva usuario;
  `reglas.sensibles` tiene hasta 16 cadenas de 1 a 64 caracteres; `ritmoPorMin` va de 30 a 6000 (por defecto 600);
  `reglas.descargas` vale `permitir` por defecto, salvo con plantilla `cpanel` o `whm`, donde vale `pedir`.
- **Credencial `web`**: `{ alias; tipo: 'web'; secreto: string; plantilla: { inicio: string; usuario: string } }`,
  con `secreto = JSON.stringify({ clave, totp? })`, donde `totp` es la semilla en base32. No tiene uso por
  `santo <uso>`: solo la lee `puerta.clave` (§13.7).
- Fuera de la bóveda quedan solo dos archivos, ambos con modo `600`: `cortadas.json` (los `idPersona` cortados) y
  `firma-puerta.json` (la clave Ed25519 de los vales, §13.6).

### 13.2 Solicitudes nuevas al teléfono del dueño

Usan el formato de §11.5 sin cambios: los mismos campos, el mismo `challenge`, la misma respuesta (§11.6) y las
mismas reglas del agente (§11.7), incluido el «un solo uso» y la antifatiga. El campo `tipo` admite además estos
valores:

| `tipo` | `detalle` | Al aceptar |
|---|---|---|
| `persona` | `{"accion":"confirmar","nombre","codigo"}` | guarda la `Persona` de esa invitación (`sistemas: []`) y consume la invitación |
| `persona` | `{"accion":"cambiar","id","nombre","sistemas":[…],"horario","maxMinutos"}` | reemplaza esos campos y quita `id` de `cortadas.json` |
| `persona` | `{"accion":"quitar","id","nombre"}` | borra la persona |
| `sistema` | `{"accion":"guardar","sistema":<SistemaGuardado>}` | crea o reemplaza por `id`; exige que `alias` exista y sea `web` |
| `sistema` | `{"accion":"quitar","id","nombre"}` | borra el sistema y lo quita de toda persona |
| `jornada` | `{"sistemas":["<idSistema>",…]}` | la puerta puede pedir la clave de esos sistemas **hasta que la bóveda se bloquee** |
| `ruta-web` | `{"persona","idPersona","sistema","idSistema","metodo","ruta","clase":"sensible"\|"descarga"}` | esa combinación de (persona, sistema, método, ruta, clase) pasa durante **10 minutos**: una aprobación de abrir (`sensible`) no sirve para descargar ni al revés |

- La solicitud `persona`/`confirmar` solo la crea el agente, al recibir un alta válida (§13.4). El `idInv`, el `credId`
  y el `spki` de esa alta **no van en `detalle`**: el agente los guarda como datos internos de la solicitud viva, en
  memoria, y los usa al aceptarla. El teléfono del dueño muestra solo el nombre y el código, que es lo que compara.
- `desbloquear` acepta además `{"jornada":[…]}`: aprobarlo abre la bóveda **y** da la jornada de esos sistemas.
  `agregar` acepta `tipo: "web"`.
- `quien` (§11.5) vale `panel@<nombre del teléfono>` si lo pidió el panel (§13.3) y `puerta@<máquina>` si lo disparó
  la puerta.
- Tras cada cambio de personas o de sistemas, el agente manda `{t:'config'}` por `puerta.escuchar` (§13.7). Si un
  `quitar` o un `cambiar` le quita sistemas a una persona, manda además `{t:'cortar', idPersona, idSistema?}`.
- Bajar privilegios no cuesta huella; subirlos sí. Dar de alta, dar un sistema, cambiar una regla, dar la jornada y
  aprobar una ruta exigen la aserción del dueño de §11.7. Cortar a una persona, bloquear y revocar van firmados con
  la llave de lectura (§13.3, §11.8).

### 13.3 Panel del dueño

El teléfono del dueño administra por su buzón y el del agente, con la llave de lectura de §11.3.

**Teléfono → agente.** Se deja en el buzón del agente `{"t":"panel","enc","ct"}`, con
`enc, ct = HPKE.SealBase(pkR = pkAgente, info = "SyS v1 relevo" ‖ "panel", aad = vacío, pt = JSON)`, como los demás
mensajes de §11.8. El JSON interior es:

```
{"t": "panel", "ts", "cuerpo", "firmaLectura"}
bytesPanel(ts, cuerpo) = "SyS v1 relevo" ‖ uint64_be(ts) ‖ campo("panel") ‖ campo(UTF-8(cuerpo))
firmaLectura           = ECDSA-P256-SHA256(llave de lectura, bytesPanel(ts, cuerpo))      (IEEE P1363, 64 bytes)
```

`cuerpo` es una cadena que contiene un objeto JSON `{"op", …}`. La firma se calcula sobre esa misma cadena, sin
volver a serializarla. `ts` sigue las reglas de los mensajes de control (§11.8): ±120 s respecto del reloj del agente
y mayor que el último `ts` aceptado de ese teléfono. El contador es el mismo de `bloquear` y `revocar`. Los bytes
firmados tienen la forma de los de `bloquear` y `revocar`, con `t = "panel"`, así que no se confunden con ellos.
El agente DEBE descartar, sin responder, un `panel` de un teléfono no emparejado, con la firma mala o con un `ts`
fuera de regla.

**Ante el relevo**, `panel`, `r-panel` y `aviso` van firmados como todo depósito (§11.8): `x-santo-firma` y `x-santo-de`, con
la llave P-256 del teléfono en `panel` y la Ed25519 del agente en los otros dos. Esa firma solo decide si el relevo acepta el
mensaje; no reemplaza a `firmaLectura`, que es la que comprueba el agente.

**Operaciones** (`op`):

| `op` | Campos | Qué hace |
|---|---|---|
| `resumen` | — | el estado (abajo) |
| `registro` | `persona?`, `sistema?`, `limite` (1 a 200) | filas del registro de la puerta (evento `registro`, §13.7) |
| `invitar` | `nombre` | crea una invitación (§13.4); **no** pide huella: no da nada hasta `confirmar` |
| `pedir` | `tipo`, `detalle` | crea una solicitud de §13.2 con `tipo` `persona` (solo `cambiar` y `quitar`), `sistema` o `jornada` |
| `agregar-web` | `alias`, `inicio`, `usuario`, `clave`, `totp?` | dispara un `agregar` con `tipo: "web"` |
| `cortar` | `idPersona` | **no** pide huella: agrega a `cortadas.json` y manda `{t:'cortar', idPersona}` a la puerta |
| `campos` | `inicio` | la puerta lee los campos de la página de inicio (evento `campos`) |
| `probar` | `idSistema` | la puerta prueba la entrada al sistema (evento `probar`) |

`pedir` con `persona`/`confirmar` DEBE rechazarse: esa solicitud solo nace de un alta (§13.4).

**Con la puerta encendida** (hay una conexión `puerta.escuchar`, §13.7) y teléfonos emparejados, el agente escucha su
buzón aunque la bóveda esté bloqueada. Con la bóveda bloqueada solo se contestan `resumen` (con «La bóveda está
bloqueada») y `cortar`; las demás operaciones contestan «La bóveda está bloqueada» y no hacen nada. `cortar` no cuenta
para el tope de operaciones en curso. Como el contador de `ts` vive en memoria, el agente rechaza todo `panel` cuyo `ts`
no sea posterior a su hora de arranque. `campos` y `agregar-web` rechazan («La solicitud no es válida.») un `inicio`
que apunte a este servidor (`localhost`, IP de loopback, privada, de enlace local o CGNAT), en cualquier puerto. Los
puertos 2083, 2087 y 2096 de un servidor ajeno se admiten (para eso existen las plantillas `cpanel` y `whm`); la
puerta, que sí resuelve el nombre, rechaza además al conectar toda IP de este servidor (sus interfaces y la lista
`propias`).

**Prueba de entrada.** El agente emite por sí mismo un evento `probar` en dos casos: la operación `probar` del panel y
su prueba diaria (una vez cada 24 h por sistema, solo con la bóveda abierta y una puerta escuchando; la marca se pone
solo si el evento salió). El resultado llega por `puerta.resultado` y queda como `salud` `{ok, hora, nota}` del sistema
(se muestra en `resumen`); una prueba del reloj que falla, o que la puerta no contesta en 5 minutos, manda además un
`aviso` de clase `salud`.

**Agente → teléfono.** Se deja `{"t":"r-panel","enc","ct"}` en el buzón del teléfono, con
`SealAuth(pkR = pkLecturaX25519, skS = skAgente, info = "SyS v1 relevo" ‖ "r-panel")`. El texto es
`{"t":"r-panel","ts":<el del pedido>,"ok":true,"datos":…}` o `{"t":"r-panel","ts","ok":false,"mensaje"}`. El texto
mide como máximo **48 000 bytes** (sellado y en base64url tiene que caber en el mensaje de 65 536 bytes que acepta el
relevo, §11.8); si `registro` no cabe, se recortan filas hasta que quepa.

- `resumen` devuelve `{puerta: {conectada, dominio|null}, jornada: [idSistema], personas: [Persona sin credId ni
  spki, más cortada: bool], sistemas: [SistemaGuardado más salud: {ok, hora, nota}|null], invitaciones: [{nombre,
  vence}]}`. Con la bóveda bloqueada responde `ok:false` con «La bóveda está bloqueada».
- `invitar` responde `{enlace, vence}`.

**Aviso.** Se deja `{"t":"aviso","enc","ct"}` (`SealAuth`, `info = "SyS v1 relevo" ‖ "aviso"`), con este texto:
`{"t":"aviso","clase":"ritmo"|"clave-cambiada"|"entrada-fallida"|"salud","persona":<nombre|null>,"sistema":<nombre|null>,"hora":<ISO>}`.
El relevo lo trata como una `solicitud` para el aviso push, con la carga `{"t":"aviso"}` y el texto «Hay un aviso de
la puerta»; `r-panel` no avisa. El agente manda como máximo un aviso por (clase, persona, sistema) cada **10 minutos**. La clave es lo que el agente resuelve: un id que no existe en su bóveda cuenta como ninguno.

### 13.4 Alta de un miembro

1. **Invitación.** Con `invitar`, el agente crea `idInv` (16 bytes) y `secreto` (32 bytes) al azar. La invitación
   vive **72 h**, solo en memoria; puede haber hasta **8** a la vez. El enlace es:

   ```
   https://app.santoysena.app/app/#m=<idInv>.<secreto>.<pkAgente>.<dominio de la puerta>
   ```

   `idInv`, `secreto` y `pkAgente` van en base64url (22, 43 y 43 caracteres); `pkAgente` es la X25519 del agente,
   la misma de §11.4. El dominio cumple `[a-z0-9.-]{1,253}`. La lectura es estricta, como la del enlace de §11.4:
   cualquier desviación es «enlace inválido». Si no hay una puerta conectada (`puerta.escuchar`), `invitar` responde
   «La puerta no está encendida».
2. **Teléfono del miembro.** Crea una passkey con los parámetros de §11.3, pero **sin** la extensión PRF: esta passkey
   no abre nada, solo prueba quién es. Después calcula:

   ```
   transcripcion = idInv ‖ spki ‖ credId                                   (16 + 91 + |credId| bytes)
   mac           = HMAC-SHA256(clave = secreto, mensaje = "SyS v1 miembro" ‖ transcripcion)
   codigo        = uint32_be(HKDF-SHA256(ikm = secreto, salt = SHA-256(transcripcion), info = "SyS v1 miembro", L = 4)) mod 1000000
   ```

   El código se muestra con 6 dígitos, como en §11.4. El alta viaja **sellada para el agente**:

   ```
   enc, ct = HPKE.SealBase(pkR = pkAgente, info = "SyS v1 miembro" ‖ idInv, aad = vacío,
                           pt = campo(spki) ‖ campo(credId) ‖ campo(mac) ‖ campo(ASCII(dominio)))
   ```

   El teléfono manda `POST https://<dominio>/__puerta/api/alta` con `{inv, enc, ct}` (`inv = idInv`) y muestra el
   código. **El sello existe porque** quien tiene el enlace y además ve el alta (la red entre el teléfono y la puerta,
   o la puerta misma) podría probar `credId` propios sin conexión hasta que su código de 6 dígitos coincida con el
   del miembro; sellada, nadie salvo el agente conoce la transcripción del miembro (mutante del modelo, §13.9).
3. **Agente.** La puerta pasa `{inv, enc, ct}` tal cual (`puerta.alta`, §13.7). El agente abre el sello con el `info`
   armado con el `idInv` de esa invitación y DEBE comprobar todo esto: que la invitación esté viva, que el sello abra
   y su texto tenga exactamente los cuatro campos (sin bytes de más), los largos (`spki` de 91 bytes y `credId` de
   1 a 1023), que `spki` sea P-256 (el prefijo SPKI fijo de §11.2), que ninguna persona use ya ese `credId`, que el
   `mac` coincida (en tiempo constante) y que `dominio` sea el que la puerta declaró en `puerta.hola`. Si algo falla,
   no crea nada. La **primera** transcripción válida queda fijada para esa invitación; cualquier otra distinta se
   descarta. Con la bóveda abierta crea la solicitud `persona`/`confirmar` (§13.2) con ese `codigo`; con la bóveda
   bloqueada responde `boveda`. La misma transcripción puede volver a pedirla si la solicitud venció.
4. **Dueño.** El miembro le dice su nombre y su código al dueño, de viva voz o por una llamada. El dueño compara ese
   código con el de la solicitud y aprueba con su huella; si no coinciden, rechaza. Mientras tanto, el teléfono del
   miembro pregunta cada 3 s `GET /__puerta/api/alta/<inv>`, que responde `{"ok":true,"estado":"esperando"|"lista"|"vencida"}` (toda respuesta de la API lleva `ok`)
   (`puerta.alta-estado`).

Si la solicitud al dueño termina sin alta (no se pudo levantar, venció sin respuesta, o se aprobó y no se pudo aplicar),
`alta-estado` responde `vencida` y la invitación sigue viva hasta sus 72 h: la misma transcripción puede reenviarse. Si el
dueño rechaza, la invitación muere.

El `mac` impide que alguien **sin** el enlace complete un alta. El código lo impide **aunque** el enlace se haya
filtrado: un alta ajena da otro código, y el dueño rechaza.

### 13.5 Entrada de un miembro

```
entradaCanonica = campo(idEntrada) ‖ campo(credId) ‖ campo(ASCII(idSistema) o vacío) ‖ campo(UTF-8(desde))
                  ‖ campo(elegido: 1 byte, o vacío) ‖ campo(creada) ‖ campo(vence)          vence = creada + 120000
reto            = SHA-256("SyS v1 entrar" ‖ entradaCanonica)
```

- `desde = "<navegador> · <ip>"`, de hasta 255 bytes. `navegador` es una etiqueta fija que la puerta deduce del
  `User-Agent` (`Chrome en Windows`, `Safari en iPhone`, …, `Otro navegador`). La IP es la de §12.2.
- La passkey firma `reto` como `challenge` de `navigator.credentials.get` (§11.6, sin la extensión PRF), con
  `allowCredentials` igual a su `credId`.
- **Modo `qr`** (desde una computadora):
  1. La puerta pide `puerta.entrada.crear {modo:"qr", idSistema|null, ip, navegador}` y muestra el QR de
     `https://app.santoysena.app/app/#e=<idEntrada>`.
  2. El teléfono manda `POST /__puerta/api/entrada/<id>/abrir {credId}`. El agente fija ese `credId` (una sola vez;
     un segundo `abrir` se rechaza), elige `numero` al azar entre 10 y 99 y otros dos números distintos de él, y le
     responde a la puerta `{paraTelefono: {persona, sistema|null, idSistema|null, desde, creada, vence,
     opciones:[a,b,c] en orden al azar}, numero}`.
  3. La puerta le entrega `paraTelefono` al teléfono y muestra `numero` **solo** en la computadora que creó la
     entrada.
  4. El teléfono muestra el sistema y `desde` y pide tocar uno de los tres números. Arma `entradaCanonica` con ese
     `elegido`, firma `reto` con la passkey y manda `POST …/aprobar {asercion, elegido}`. En este flujo el teléfono
     DEBE exigir exactamente tres opciones: si `paraTelefono` llega sin ellas, no firma.
- **Modo `telefono`** (la app es el navegador): la app manda `POST /__puerta/api/entrada {modo:"telefono"}`. No hay
  número: `elegido` va vacío. El agente arma el `reto` de una entrada `telefono` siempre con `elegido` vacío y DEBE
  rechazar con `firma` un `aprobar` cuyo `elegido` no lo sea, igual que una aserción que no verifica (la entrada sigue
  abierta). El resultado vuelve en la respuesta de `aprobar` y nunca llega a otro navegador.
- **El agente acepta** una aprobación solo si se cumple todo esto:
  - la entrada es suya, está abierta y viva;
  - la aserción cumple §11.7 (puntos 2 a 5) con el `spki` y el contador de **esa persona**;
  - el `reto` verifica calculado con **sus** valores (los que él fijó al crear y al abrir) y con el `elegido`
    recibido;
  - en modo `qr`, `elegido = numero`;
  - la persona existe, no está cortada, está dentro de su horario, y la bóveda está abierta.

  **Un solo intento:** el primer `aprobar` con una aserción válida resuelve la entrada, acierte o no el número. Una
  aserción inválida responde `firma` y la entrada sigue abierta.
- **Resultado:** `{idPersona, nombre, tope, sistemas:[{id,nombre}], vf}`.
  - `vf` es el vale de §13.6 para el `host` y la `ip` que mandó la puerta en `aprobar`: en modo `qr`, los de la
    computadora que creó la entrada; en modo `telefono`, los de la petición `aprobar`. Es el vale del sistema si la
    entrada traía uno, o el del portal si no.
  - `tope` es lo primero que ocurra entre `creada + 8 h`, `creada + maxMinutos` y el fin del horario de hoy.
  - La entrada aprobada sirve para pedir vales (`puerta.vale`) hasta `tope`.
- **Motivos de rechazo**, fijos: `desconocida`, `cortada`, `fuera-de-horario`, `boveda`, `sin-acceso`, `vencida`,
  `numero`, `firma` y `resuelta`. Con `boveda`, el agente le pide además un `desbloquear` al dueño, sujeto a la
  antifatiga de §11.7.

### 13.6 Vale firmado y pase

```
valeCanonico = campo(idVale) ‖ campo(ASCII(host)) ‖ campo(ASCII(idPersona)) ‖ campo(ASCII(idSistema) o vacío = portal)
               ‖ campo(ASCII(ip)) ‖ campo(vence) ‖ campo(tope)                               vence = ahora + 60000
firma        = Ed25519(skVales, "SyS v1 vale" ‖ valeCanonico)
vf           = base64url(valeCanonico) ‖ "." ‖ base64url(firma)
```

- `skVales` es una clave Ed25519 propia en `<estado>/firma-puerta.json` (modo `600`), distinta de la del relevo. La
  puerta recibe la pública (`pkVales`) en `puerta.hola`.
- El agente solo firma un vale si la entrada está aprobada, `ahora ≤ tope`, la persona sigue activa y sin cortar, y
  tiene ese sistema (el portal lo tiene toda persona).
- La puerta canjea `GET /__puerta/canjear?vf=…[&volver=…]` solo si se cumple todo esto:
  - la firma verifica con `pkVales`;
  - `ahora ≤ vence`;
  - `host` e `ip` son los de la petición;
  - el `idSistema` es el del host (vacío solo en el dominio raíz);
  - el `idVale` no se usó antes (la puerta lo recuerda en memoria hasta `vence`).

  El pase (§12.2) nace con el `tope` del vale y atado a su IP. El vale local de `salto` (§12.3) no cambia.
- En modo `qr`, la computadora que creó la entrada se identifica con la cookie `__Host-sys-espera`
  (`HttpOnly; Secure; SameSite=Lax; Path=/`, 120 s), que guarda el `idEntrada`. Solo la petición que trae esa cookie
  ve el número y recibe la redirección al canje.

### 13.7 Socket de la puerta

`/run/santo/puerta.sock`, con dueño `santo:santo-puerta` y modo `0660`; `micuenta` no está en ese grupo. Habla NDJSON
como el socket del agente, con una conexión por pedido salvo `puerta.escuchar`. Ninguna operación `puerta.*` se
acepta por `/run/santo/agente.sock`, y ninguna operación de la 1a ni de la 1b se acepta por el socket de la puerta.

| `op` | Pedido | `datos` |
|---|---|---|
| `puerta.hola` | `{dominio}` | `{pkVales, abierta}` |
| `puerta.sistemas` | — | `{sistemas: SistemaGuardado[]}`; con la bóveda bloqueada, `motivo:'boveda'` |
| `puerta.entrada.crear` | `{modo, idSistema, ip, navegador}` | `{id, creada, vence}` |
| `puerta.entrada.abrir` | `{id, credId}` | `{paraTelefono, numero}` |
| `puerta.entrada.aprobar` | `{id, asercion, elegido, host?, ip?}` | el resultado de §13.5 |
| `puerta.vale` | `{idEntrada, idSistema, host, ip}` | `{vf}` |
| `puerta.alta` | `{inv, enc, ct}` | `{}` |
| `puerta.alta-estado` | `{inv}` | `{estado}` |
| `puerta.clave` | `{idSistema, idPersona}` o `{idSistema, n}` | `{usuario, clave, totp?}`; motivos `boveda`, `jornada` y `sin-acceso` |
| `puerta.ruta` | `{idPersona, idSistema, metodo, ruta, clase}` | `{}` tras la aprobación (espera hasta 60 s); motivos `rechazada`, `sin-respuesta` y `boveda` |
| `puerta.aviso` | `{clase, idPersona?, idSistema?}` | `{}` |
| `puerta.resultado` | `{n, datos}` | `{}` (la respuesta a un evento que trae `n`) |
| `puerta.vigentes` | — | `{personas: [{id, sistemas: [idSistema], cortada}] \| null, cortadas: [idPersona], todas}`; solo ids; `personas` es `null` con la bóveda bloqueada (con ella abierta y las personas ilegibles, rechazo `boveda`); `todas` si `cortadas.json` no se pudo leer |
| `puerta.escuchar` | — | flujo de eventos: `{t:'config'}`, `{t:'cortar', idPersona, idSistema?}`, `{t:'bloqueada'}`, `{t:'registro', n, filtro}`, `{t:'campos', n, inicio}`, `{t:'probar', n, idSistema}` |

- `puerta.clave {idSistema, n}` es la clave para una prueba de entrada, sin persona ni jornada: `n` es el de un evento
  `probar` que el agente emitió (16 caracteres al azar), sigue pendiente (sin `puerta.resultado`), es de ese sistema, se usa
  una sola vez y vale 5 minutos, con la bóveda abierta. Un `n` desconocido, usado, vencido, de otro sistema o de otro
  tipo de evento recibe el rechazo fijo `sin-acceso`; con la bóveda bloqueada, `boveda` y el `n` no se gasta. Los `n` de
  una conexión `escuchar` que se cierra o se reemplaza dejan de valer. Anota la misma fila de registro.
- La respuesta a un evento `registro {n, filtro}` va por `puerta.resultado {n, datos}` con `datos = {ok: true, filas}`: las
  últimas filas del registro de la puerta (hasta 50, las más nuevas primero), de la persona o del sistema del `filtro`,
  recortadas por las más viejas hasta que `datos` mida a lo sumo 47 000 bytes. Con el registro ilegible, `{ok: false,
  mensaje, filas: []}`: la puerta siempre contesta. Las filas no llevan secretos (§12).
- Un `puerta.clave` sin jornada crea, una sola vez y sujeta a la antifatiga, una solicitud `jornada` con todos los
  sistemas que tengan alguna persona, y responde `jornada` sin esperar. Cada `puerta.clave` aceptada anota una fila
  en el registro del agente (`uso: 'web'`, `origen: 'puerta'`).
- Un evento que se emite sin una escucha viva se pierde. Por eso la puerta pide `puerta.vigentes` en cada conexión de
  `puerta.escuchar` y cada 30 s, y cierra pases, sesiones, WebSocket y respuestas en vuelo de toda persona cortada, que
  ya no existe o que ya no tiene ese sistema. Las cortadas viven fuera de la bóveda (§13.1) y salen también con ella
  bloqueada: cortar no la necesita (§13.3), y lo demás que quita acceso exige abrirla. Si la puerta lleva más de 90 s
  sin una sincronización buena (`hola`, `sistemas` cuando se puede, y `vigentes`), no sirve ninguna petición con pase
  (503, «No pudimos hablar con la bóveda»), sin cerrar las sesiones, hasta la siguiente sincronización buena.
- Con la bóveda bloqueada nadie entra a un sistema nuevo; las sesiones reales vivas siguen hasta vencer.

### 13.8 Lo que ve la puerta y lo que no cubre

**La puerta ve** las claves de los sistemas con jornada, en cada entrada en la que pone la clave, y las cookies de
sesión de los sistemas reales (§12.5). También ve los nombres de las personas, los `credId`, las aserciones, el
`desde` y las IP. **No ve** la transcripción del alta (va sellada para el agente), el código de alta, la bóveda, `DK`
ni nada del teléfono del dueño.

**El relevo no ve nada de los miembros**: el teléfono del miembro habla solo con la puerta. Del panel del dueño ve lo
mismo que en §11.10: el tipo `t` (`panel`, `r-panel`, `aviso`), los tamaños y las horas; el contenido va sellado.

**Un `credId` conocido no basta para nada** sin la passkey. Sirve, como mucho, para llamar a `abrir` sobre una
entrada ajena antes que su dueño y fijarle ese `credId`. Eso es negación de servicio sobre esa entrada: la
computadora pide otra.

Supuestos del modelo (§13.9):

- la puerta y el agente son honestos;
- el canal de voz entre el miembro y el dueño es auténtico: el dueño sabe con quién habla;
- el enlace de invitación llega intacto al miembro, aunque otros lo hayan leído;
- el atacante no manda peticiones desde la IP de una computadora honesta;
- en modo `telefono`, el TLS entre el teléfono y la puerta es auténtico. La app es el navegador que recibe el pase:
  si esa red fuera del atacante, se llevaría la cookie misma. En modo `qr`, en cambio, el `abrir` y el `aprobar`
  del teléfono pasan por el atacante.

No cubre:

- **Una puerta comprometida**: tiene las claves de los sistemas con jornada y los pases.
- **Un enlace de invitación alterado** (no solo leído) en el camino del dueño al miembro. Quien cambia `pkAgente`
  y el dominio ve la transcripción del miembro y vuelve al caso de la fuerza bruta sobre el código. El dominio dentro
  del sello solo detecta un enlace al que le cambiaron el dominio y nada más.
- **Adivinar**: el código del alta, con el enlace filtrado, 1 en 10⁶ por invitación. El número, si el miembro aprueba
  un QR ajeno teniendo delante su propia computadora (que muestra otro número), 1 en 90. **Un miembro que aprueba un
  QR sin tener una computadora delante** y toca un número cualquiera acierta 1 de cada 3 veces: la guía debe decir
  que solo se aprueba el QR de la pantalla que uno tiene delante.
- **Una IP compartida** (misma red o NAT): ahí la atadura a la IP no separa a nadie, y lo que protege es la cookie
  `__Host-sys-espera` y que el `vf` solo viaja por TLS. Es un argumento en papel; el modelo no le da al atacante
  las IP honestas.
- **Un miembro deshonesto que ve un QR ajeno**: hace `abrir` con su propio `credId`, toca uno de los tres números
  (acierta 1 de cada 3) y esa computadora queda dentro de **su** sesión, con sus sistemas. No gana acceso a nada que
  no tenga; el riesgo es para quien usa esa computadora sin notar con qué nombre entró.
- **Un dueño que aprueba sin comparar el código**, o **el teléfono de un miembro robado y desbloqueado**.
- Lo que ya declara §11.10 para el teléfono del dueño.

### 13.9 Propiedades y modelo formal

`protocolo/proverif/puerta-miembros.pv` toma como atacante al relevo, a la IA y a la red entre el teléfono y la
puerta. Además, el atacante tiene los enlaces de invitación, sus propias computadoras y la passkey de una persona
deshonesta, Eva, que tiene un solo sistema. La puerta es honesta. El código de 6 dígitos se modela con fuerza bruta,
como en `apertura-aprobada-codigo-corto.pv`: quien conoce una transcripción puede buscar un `credId` que dé el código
que quiera. El modelo verifica:

- **(a) Alta**: el agente da de alta `(nombre, spki)` solo si el dueño confirmó el código de esa `spki` para ese
  nombre, y solo si esa passkey la creó el miembro de ese nombre.
- **(b) Entrada, inyectiva**: cada pase de una persona honesta para un sistema y una IP sale de una aprobación
  distinta de esa persona, para ese sistema y con `desde` de esa IP.
- **(c) Número**: el pase llega solo a la IP de la computadora que mostró el número que el miembro tocó al aprobar
  (en modo `telefono`, a la del teléfono).
- **(d) Secreto** de la clave del sistema.
- **(e) Acceso**: el pase de un sistema solo nace para una persona a la que el dueño le dio ese sistema.

Cada mutante (`protocolo/proverif/mutantes/puerta-*.pv`) quita un control y hace caer una de estas propiedades:

| Mutante | Control que quita | Cae |
|---|---|---|
| `puerta-sin-codigo-alta` | la comparación del código del alta | (a) |
| `puerta-alta-sin-sello` | el sello del alta | (a) |
| `puerta-sin-numero` | la comparación del número | (c) |
| `puerta-vale-sin-host` | el host en el vale y su comparación al canjear | (e) |
| `puerta-entrada-sin-un-solo-uso` | el «un solo uso» de la entrada | la inyectiva de (b) |

Los dos mutantes del alta no llevan (b) ni (c): caen como consecuencia de (a), pero ProVerif no reconstruye esa traza.
`puerta-sin-numero` quita el número en un escenario menor, en el que el teléfono sigue exigiendo las tres opciones.
`protocolo/proverif/alcance-puerta.pv` comprueba, sin Eva, que la corrida honesta llega al alta, a la aprobación
tocando el número y al pase de la computadora y del teléfono. Todos se corren con `protocolo/proverif/verificar.sh`, y el detalle de cada uno está en
`protocolo/proverif/LEEME.md`.

## 14. Enlaces: el servicio (fase 2)

Esta sección fija el **transporte** de la apertura aprobada entre E, S y R. La criptografía, los mensajes y las
reglas de E son los de §1 a §10 y no cambian; aquí S sigue siendo el atacante del modelo (§2): nada de lo que
hace S en esta sección es una defensa de la que dependan P1, P2 o P3.

### 14.1 Convenciones

- S responde en el mismo origen que sirve la página de R. Todo cuerpo es JSON UTF-8 con `"version": 1`; los bytes
  van en base64url sin relleno, canónico, con los largos de §3.1. Los mensajes `registro`, `solicitud`, `reto`,
  `revelacion`, `aprobacion`, `acuse` y `rechazo` son los de §6 y se leen de forma estricta; el `id` del cuerpo
  DEBE ser el de la ruta.
- S no ofrece nada bajo `/api/equipos/` salvo que se le enchufe una extensión (el servidor de equipos); sin ella,
  esas rutas responden como cualquier otra que no existe.
- Un error es `{ "error": "<texto>", "codigo": "<clave>" }`:

  | `codigo` | Estado | Cuándo |
  |---|---|---|
  | `vencida` | 404 | la invitación venció, no existe, ya no tiene `c`, o el testigo no sirve; también una ruta de E con `<id>` sin firma válida |
  | `ocupada` | 409 | ya hay una solicitud abierta («posiblemente filtrada») |
  | `orden` | 409 | mensaje fuera de orden (§6): se descarta sin cambiar nada |
  | `existe` | 409 | `registro` de un `id` que ya está |
  | `invalido` | 400 | cuerpo o parámetro mal formado |
  | `firma` | 401 | falta la firma de E o no vale (`registro` y rutas `emisor/<ik_e>`) |
  | `limite` | 429 | un tope de S (14.6) |
  | `grande` | 413 | cuerpo demasiado grande |

- Un `id` que no existe (o que no tiene la forma de un `id`) recibe **la misma respuesta, byte a byte,** que uno
  vencido (§7), también en las rutas de E. En las rutas de E con `<id>`, una petición sin firma válida del `IK_E`
  guardado (ausente, de otra llave, fuera de la ventana o repetida) recibe esa misma respuesta `vencida`, exista
  o no el `id` y esté viva, usada o destruida la invitación: quien no es el dueño no distingue un caso de otro.
  El dueño, con su firma, sí recibe la respuesta propia de cada estado.
- El `existe` del `registro` sí le dice a cualquier llave que ese `id` está ocupado. Se deja así: para preguntarlo
  hay que conocer el `id` (16 bytes al azar que solo viajan en el enlace), y quien lo conoce ya puede pedir
  `GET /api/enlaces/<id>` (14.4), que dice lo mismo. Sin esa respuesta E no sabría que su `registro` repetido ya
  había entrado.

### 14.2 Autenticación de E y testigo de R

- **E** no tiene cuenta: su identidad ante S es `IK_E`. Firma cada petición con el esquema `x-santo-firma` de
  §11.8, con Ed25519: `Sign(IK_E, "SyS v1 relevo" || método || ruta || uint64_be(ms) || SHA-256(cuerpo))`, donde
  `ruta` no incluye la consulta. S acepta una hora a ±120 s de la suya y cada firma una sola vez dentro de esa
  ventana. La firma del `registro` se verifica con el `ik_e` del cuerpo; las de las demás rutas, con el `ik_e`
  guardado de esa invitación (si no vale: `vencida`, 14.1) o con el de la ruta (si no vale: `firma`).
- **R** no se autentica. Al aceptar su `solicitud`, S le da un **testigo** de 16 bytes al azar (22 caracteres) que
  va en la ruta de sus peticiones siguientes. El testigo solo identifica esa solicitud ante S; no entra en
  ningún cálculo de §5. Cuando la solicitud se cierra (rechazo, descarte de E o caducidad) el testigo deja de
  servir: solo puede consultar su estado, que ya es `paso: 9`.

### 14.3 Rutas de E (todas firmadas)

| Método y ruta | Cuerpo | Respuesta |
|---|---|---|
| `POST /api/enlaces` | `registro` | `201 {}` |
| `GET /api/enlaces/emisor/<ik_e>?v=<n>&espera=<s>` | — | `200 {version, v, invitaciones}` |
| `POST /api/enlaces/<id>/reto` | `reto` más `compromiso` | `204` |
| `POST /api/enlaces/<id>/aprobacion` | `aprobacion` | `204` |
| `POST /api/enlaces/<id>/rechazo` | `rechazo` | `200 {version, id, fallos}` |
| `POST /api/enlaces/<id>/liberar` | `{version, id}` | `204` |
| `DELETE /api/enlaces/<id>` | — | `204`; S borra todo lo de esa invitación (salvo el rastro de 19.8, si llevaba archivo y ya se aprobó) |
| `PUT /api/enlaces/emisor/<ik_e>/push` | `{version, suscripcion}` | `204` |

**Estado, no cola.** S no le entrega a E mensajes sueltos que puedan perderse: E pide el estado de todas sus
invitaciones y actúa sobre él. Cada elemento de `invitaciones` es

```
{ id, creada, vence, estado, fallos,
  solicitud?: { compromiso, desde, navegador, pk_r?, n_r?, respaldo? } }
```

con `estado` uno de `abierta`, `pendiente`, `posiblemente-filtrada`, `aprobada` (falta el acuse), `usada` (acuse
recibido; `c` borrado) o `destruida` (5 fallos; `c` borrado). `solicitud` aparece mientras hay una abierta o
aprobada; `pk_r` y `n_r`, desde la revelación. `desde` son segundos Unix del reloj de S. `navegador` es un texto
corto que S saca del `User-Agent` de R («Chrome en Android»): lo dice S y E NO DEBE tratarlo como un hecho.
`respaldo` solo aparece si el reto de esa solicitud lo mandó un aprobador de respaldo, y es su `IK_B` (ver
«Aprobadores de respaldo», Transporte). Las invitaciones vencidas no aparecen.

`v` es un contador por `IK_E` que S cambia con cada cambio de cualquiera de sus invitaciones; para un `IK_E` sin
invitaciones vale `0`. Con `v` igual al actual y `espera` (0 a 25 s), S retiene la respuesta hasta que `v` cambie
o pase el plazo, y responde siempre el estado completo. E DEBE tomar los valores de §7 (`C`, `n_E`, contador de
fallos, una sola solicitud activa) de su propio estado; lo que dice S solo le indica que hay algo que atender.

El `reto` nombra la solicitud que contesta: además de los campos de §6, su cuerpo lleva `compromiso`, el `C` de
la solicitud que E vio en el estado. Si falta o está mal formado, `invalido`; si la solicitud abierta en S es
otra (otro `C`), `orden`, y S no guarda ese `n_e`: el reto de una solicitud nunca se le entrega a otra.

Repetir una petición no rompe nada: el mismo `reto` o la misma `aprobacion` otra vez dan `204`; uno distinto, o un
`rechazo` sin solicitud abierta, dan `orden` y no cuentan. `liberar` descarta la solicitud abierta y el aviso de
«posiblemente filtrada» sin contar fallo. Con ese aviso puesto la solicitud abierta puede seguir hasta la
aprobación: quien la detiene es E (§7), no S.

Un `rechazo` que S contesta con un error no se da por aplicado, pero el fallo ya está contado en E: mientras S
siga mostrando esa misma solicitud (el mismo `C`), E NO DEBE generar otro `n_E` para ella ni aprobarla.

Si E tiene varias ventanas abiertas sobre el mismo estado guardado, DEBE hacer cada leer-modificar-guardar de ese
estado en exclusión entre ellas (en el navegador, Web Locks) o, si no puede, fundir al guardar de modo que el
contador de fallos nunca baje, una invitación cancelada o terminada no reviva, un `k_aprob` borrado no vuelva y
una aprobación ya dada no se olvide. La espera larga del estado no se hace con esa exclusión tomada.

`suscripcion` es una suscripción Web Push o `null` (quitarla). Si la hay, S envía un aviso con la carga fija
`{"t":"enlace"}` cada vez que acepta una solicitud nueva, y nada más. S la guarda solo mientras ese `IK_E` tenga
invitaciones. Repetir la suscripción que ya está da `204` sin escribir nada; los cambios tienen tope (14.6).

### 14.4 Rutas de R (sin firma)

| Método y ruta | Cuerpo | Respuesta |
|---|---|---|
| `GET /api/enlaces/<id>` | — | `200 {version, id, c, nonce, ik_e, vence}`, mientras S tenga `c` |
| `POST /api/enlaces/<id>/solicitud` | `solicitud` | `201 {version, id, solicitud}` (`solicitud` es el testigo) |
| `GET /api/enlaces/<id>/solicitud/<testigo>?paso=<n>&espera=<s>` | — | `200 {version, id, paso, …}` |
| `POST /api/enlaces/<id>/solicitud/<testigo>/revelacion` | `revelacion` | `204`; antes del reto, `orden`; si no corresponde a `C`, `invalido` |
| `POST /api/enlaces/<id>/solicitud/<testigo>/acuse` | `acuse` | `204`; antes de la aprobación, `orden` |
| `POST /api/enlaces/<id>/solicitud/<testigo>/soltar` | `{version, id}` | `204`; ya aprobada o con aviso de «posiblemente filtrada», `orden` |

El registro que recibe R no trae `creada` (§5, paso 6). El estado de la solicitud es: `paso: 0`, esperando el
reto; `paso: 1` con `n_e` (el `reto` de §6); `paso: 2`, revelada; `paso: 3` con `aprobado, firma, enc, ct` (la
`aprobacion` de §6) o, si aprobó un respaldo, con `aprobado, delegacion, firma_delegacion, firma, enc, ct` (la
`aprobacion-respaldo`); `paso: 9` con `motivo`, cerrada. `motivo` es el del `rechazo` de E (`codigo` o
`rechazado-por-emisor`) o `cerrada` si E la descartó, caducó o ya se acusó. Con `paso` y `espera` (0 a 25 s), S
retiene la respuesta hasta que el paso supere al pedido o la solicitud se cierre; a un testigo ya cerrado
(`paso: 9`) le responde de inmediato, pida el `paso` que pida. S puede contestar antes de lo pedido (14.6): si la
respuesta llega sin cambio antes de 1 s, quien pregunta (R aquí, E en 14.3) DEBE dejar pasar al menos 1 s antes de
volver a preguntar. R trata todo lo que llega de S como no confiable: verifica la huella, el `reto` y la
`aprobacion` como manda §5.

S comprueba la `revelacion` contra el compromiso de esa solicitud (`SHA-256("SyS v1 compromiso" || pk_R || n_R)
== C`, §5 paso 3): si no corresponde responde `invalido`, no guarda nada y E no llega a verla. Es defensa contra
abuso, no seguridad: sin ella, quien conociera solo el `id` (sin el fragmento) podría pedir una solicitud, revelar
cualquier cosa y gastarle a E los 5 intentos de un enlace ajeno. E DEBE seguir comprobando la revelación por su
cuenta (§7): un S que miente puede entregarle una que no corresponde, y esa sí cuenta como fallo.

Con el `acuse`, S borra `c`, `nonce` y la entrega (`enc`, `ct`); repetirlo con el mismo testigo da `204`.

**Soltar.** R puede soltar su propia solicitud mientras no esté aprobada: S la cierra (`paso: 9`, motivo
`cerrada`), la invitación queda `abierta` y no cuenta fallo; repetirlo con un testigo ya cerrado da `204` sin
cambiar nada. La página de R lo manda cuando se va (se cierra o se recarga) sin haber mostrado el secreto, con
`navigator.sendBeacon` o `fetch` con `keepalive`, y también antes de empezar otro intento si le quedó una
solicitud abierta; S no mira el `Content-Type` de ese cuerpo. Así, quien recarga la página no choca con su
propia solicitud ni le deja a E un aviso falso de «posiblemente filtrada». Si ese aviso ya está puesto (hubo una
segunda solicitud de verdad), S responde `orden` y no suelta nada: lo quita E con `liberar`. E, cuando ve en el
estado que una invitación `abierta` ya no tiene la solicitud que él guardaba como activa, la descarta
(`liberarSolicitud`, §7) sin contar fallo, salvo que él mismo ya tenga puesto el aviso de «posiblemente
filtrada»: ese solo lo quita la persona. Esto no le da a S nada que no tuviera: S ya podía callarse una segunda
solicitud; el `n_E` de cada solicitud sigue naciendo después de su `C` y no se reutiliza (§5, paso 2).

### 14.5 La página

`GET /i/<id>`, con `id` de 22 caracteres base64url (cualquier otra cosa: 404), devuelve siempre la misma página
estática, exista o no la invitación, con la política de contenido de la aplicación, `Referrer-Policy:
no-referrer` y `Cache-Control: no-store`. El fragmento del enlace (§4, paso 7) no llega a S, y la página NO DEBE
enviarlo a ningún sitio.

### 14.6 Reglas y topes de S

Las de §7 («Defensa adicional en S»), más:

- `registro`: además de §7, S rechaza `vence` ya pasado, `vence <= creada` y `creada` más de 5 minutos adelante
  de su reloj.
- Una solicitud abierta que no fue aprobada ni marcada «posiblemente filtrada» caduca a las 24 h sin contar
  fallo; la siguiente la reemplaza.
- Con una aprobación entregada no se aceptan más solicitudes; `c` sigue disponible hasta el acuse o hasta `vence`.
- Topes por omisión (defensa contra abuso, no seguridad): 20 registros por hora y 10 solicitudes por minuto por
  IP (una IPv6 cuenta por su /64); 50 invitaciones con `c` por `IK_E`; 20 000 invitaciones y 32 MiB de cifrados
  en total, y de esos, 2 MiB de cifrados vivos por `IK_E` y 2 MiB por la IP que los creó (así una sola llave o una
  sola IP no deja a los demás sin crear enlaces); 20 cambios de la suscripción push por hora, por IP y por `IK_E`. Lo vencido se borra del disco cada
  minuto.
- Esperas largas abiertas a la vez: 16 por `IK_E`, 16 por invitación (las de R) y 4096 en total. Pasado el tope S
  responde el estado actual sin esperar.

### 14.7 Lo que S ve

Lo que declara §7, y nada más: `c`, `nonce`, `IK_E`, `creada`, `vence`, el número de fallos, y de cada solicitud
`C`, `n_E`, `pk_R`, `n_R`, la aprobación (`A`, `firma`, `enc`, `ct`), su hora y el navegador que dijo R; las IP
solo en memoria, para los topes. La única huella de una IP que llega al disco es, por cada invitación que aún
tiene `c`, una marca de la IP que la creó (para el tope de bytes por IP): un resumen SHA-256 con una sal al azar
guardada en el mismo archivo, truncado a 22 caracteres. No es anonimato frente a S, que ya ve las IP y con la
sal puede probar direcciones contra la marca; se borra junto con `c`. Con un archivo adjunto S ve y guarda algo más,
entre otras cosas otra marca de red, que no se borra con `c` (§19.9). Con eso S no obtiene `m`, `k_enlace` ni `k_aprob`. Lo que este transporte no
cubre, además de §9: la página de R la sirve S, así que un S malicioso puede servir otra que robe el fragmento o
el secreto.

## 15. Credenciales de programa y la operación `entregar` (fase 4)

Esta sección fija la única vía por la que el agente (§11.1) devuelve el **valor** de una credencial, y el
almacén de esas credenciales. No usa la apertura aprobada (§1 a §10) ni las solicitudes al teléfono para
entregar: la entrega no la aprueba nadie, y ese es su límite declarado (§15.6).

### 15.1 El tipo `programa`

- Una credencial tiene tipo `ssh`, `mysql`, `http`, `web` o `programa`. Solo las de tipo `programa` se entregan
  con su valor. El agente NO DEBE devolver por ninguna operación el valor de una credencial de otro tipo.
- Una credencial `programa` es `{alias, valor}`: no lleva plantilla. `valor` es texto UTF-8 de 1 a 524 288 bytes (512 KiB).
- Su `alias` DEBE cumplir `[a-z0-9][a-z0-9_-]{0,63}` (más estricto que el de las demás credenciales).
- Un alias NO DEBE existir a la vez en la bóveda y en la caja de programas: el agente rechaza el `agregar` que
  lo repetiría, en los dos sentidos.
- Las credenciales `programa` no admiten `usar` ni `permitir` (para esas operaciones el alias no existe), y no
  llevan permiso con tiempo.

### 15.2 La caja de programas

Las credenciales `programa` NO se guardan en la bóveda (§11.9). Viven en la **caja de programas**: dos archivos
en la carpeta de estado del agente, los dos con modo `0600` y del usuario del agente.

- `programas.llave`: 32 bytes al azar, `K_prog`, seguidos de un byte opcional de marca `0x01`. Se crea (de 32
  bytes) la primera vez que el agente arranca sin llave **y sin caja**. Si hay caja y no hay llave, el agente NO
  DEBE crear una llave nueva. La marca dice que la caja ya se escribió alguna vez: el agente la agrega, sin
  cambiar los 32 bytes de `K_prog`, después de escribir `programas.syp` (nunca antes) y al abrir una caja cuya
  llave no la tenga.
- `programas.syp`: `"SYSP1" ‖ nonce(24) ‖ XChaCha20-Poly1305(K_prog, nonce, claro, aad = "SYSP1")`. `claro` es
  el JSON `{"programas":[{"alias","valor","pausada","creada","cambiada"}]}`, con `valor` en base64 estándar y
  `creada` y `cambiada` en ms Unix. El archivo no existe mientras no haya ninguna credencial.

Reglas:

- El agente abre la caja al arrancar, sin frase ni teléfono, y la mantiene abierta aunque la bóveda esté
  bloqueada. `bloquear` no la cierra.
- Cada cambio se escribe entero en un temporal `0600` del mismo directorio, con `fsync`, se pone en su lugar
  con `rename` y se hace `fsync` del directorio. Primero el disco y después la memoria.
- Si la llave no mide 32 bytes (o 33 con la marca `0x01`), falta habiendo caja, o la caja no descifra o no
  cumple el formato, la caja queda **no disponible**: el agente sigue atendiendo todo lo demás, `entregar`
  responde `no-disponible` y ningún cambio se acepta. El agente NO DEBE escribir sobre una caja que no pudo leer.
- Si la llave lleva la marca y `programas.syp` no existe, la caja queda **no disponible**: es una caja perdida,
  no una vacía. (Quitar la última credencial deja el archivo, con la lista vacía.)
- Mientras la caja no esté disponible, el agente NO DEBE agregar credenciales a la bóveda (`agregar`, lo aprobado
  por el teléfono, `generar`): no puede comprobar la regla de §15.1 de que un alias no se repita.
- `K_prog` no deriva de la frase ni de ninguna llave del teléfono. Quien lee los dos archivos lee los valores
  (§15.6).

### 15.3 `entregar`

Por el socket del agente (`/run/santo/agente.sock`, NDJSON, una conexión por pedido). El socket de la puerta
(§13.7) no la acepta.

Pedido: `{"op":"entregar","alias":"<alias>"}`.

Respuesta, una línea, sin campo `t`:

- `{"ok":true,"valor":"<base64 estándar del valor>"}`, o
- `{"ok":false,"error":"<clave>","mensaje":"<texto>"}`.

| `error` | Cuándo |
|---|---|
| `no-disponible` | La caja de programas no está disponible (§15.2). Se comprueba antes que el alias. |
| `no-existe` | No hay credencial `programa` con ese alias. |
| `pausada` | Existe y está en pausa (§15.4). |

Reglas:

- `no-existe` DEBE ser idéntico, byte a byte salvo el alias que mandó quien pide, para un alias que no existe,
  para uno que existe en la bóveda con otro tipo y para uno que no cumple la forma de §15.1. El agente no
  consulta la bóveda para responder, y la respuesta no depende de que esté abierta o bloqueada.
- `entregar` no exige permiso de uso ni aprobación del teléfono, no cuenta como actividad para el bloqueo por
  inactividad y no lleva tachado: el valor es la respuesta.
- Un pedido cuyo `alias` no es un texto de hasta 256 caracteres recibe la respuesta de pedido inválido del
  socket (`{"t":"respuesta","ok":false,"mensaje":…}`).
- Quien pide DEBE tratar como error de protocolo una respuesta sin fin de línea, que no sea un objeto JSON, o
  con `ok:true` y un `valor` que no sea base64 estándar, y PUEDE tratar igual una clave de `error` que no
  conozca. NO DEBE copiar a sus mensajes de error nada de lo recibido.
- Quien pide DEBE leer la respuesta en seguida. El agente espera como mucho 5 s a que el cliente reciba su
  respuesta (la de esta operación y la de las demás de un pedido y una respuesta; no el final de un `usar`);
  pasado ese plazo corta la conexión y descarta lo que faltaba por mandar. El tamaño máximo del valor sigue siendo el de §15.1.

### 15.4 Cambios: quién los aprueba

Un programa no puede crear ni cambiar credenciales: todo cambio, salvo pausar, lo aprueba la persona.

| Operación | Pedido | Aprobación |
|---|---|---|
| Agregar | `{"op":"agregar","entrada":{"alias","tipo":"programa","secreto"},"frase"?}` | La frase; o, sin `frase`, una solicitud `agregar` al teléfono (§11.5) con la bóveda abierta |
| Rotar | `{"op":"rotar","alias","secreto","frase"?}` | Igual que agregar |
| Pausar | `{"op":"pausar","alias"}` | Ninguna |
| Reanudar | `{"op":"reanudar","alias","frase"}` | La frase |
| Quitar | `{"op":"quitar","alias","frase"}` | La frase |

- La solicitud al teléfono es de tipo `agregar` con detalle `{alias, tipo:"programa", destino}`; `destino` es
  `"programas de este usuario"` al agregar y `"valor nuevo: reemplaza al anterior"` al rotar. El valor NO DEBE
  ir en el detalle. Un bloqueo entre la solicitud y la aprobación la cancela, como en §11.7.
- Con la frase, la bóveda no necesita estar abierta: la frase prueba que es la persona; la caja no se cifra
  con ella.
- Rotar cambia el valor y no toca la pausa. La pausa se guarda en la caja: sobrevive a un reinicio.
- `lista` (con la bóveda abierta) incluye las credenciales `programa` como
  `{alias, tipo:"programa", destino:"programas de este usuario", vence:null, pausada}`. Con la bóveda bloqueada
  `lista` no responde nada, tampoco de estas. `estado` da `programas` (cuántas hay) y `programasDisponible`.
- Ninguna operación del socket distinta de `entregar`, ninguna herramienta MCP y ningún subcomando de la línea de
  comandos DEBE devolver o imprimir el valor.

### 15.5 Entregas sin tope, y el registro

- El agente NO pone tope a las entregas hechas. Un cliente que vive lo que dura una petición web (PHP) pide en
  cada petición, así que un tope por alias dejaría sin clave a un sitio con visitas; y no protege el valor: a
  quien puede pedirlo le basta una entrega. (Una versión anterior de esta sección fijaba 600 por minuto y un
  error `demasiadas`; ya no existen.)
- Las entregas hechas se anotan agregadas por alias y por ventana de 60 s, que empieza en la primera entrega
  del alias tras el arranque del agente o tras cerrarse la ventana anterior:
  - la primera entrega de la ventana se anota al momento: `uso:"entregar"`, el alias, su hora,
    `destino:"-"`, `origen:"socket"`, `resultado:"ok"`, sin `veces`;
  - las demás se cuentan en memoria y se anotan en una fila de resumen, igual a la anterior más
    `veces: <cuántas>` y con la hora de la última entrega contada. El resumen se escribe cuando la ventana se
    cierra (como tarde, en la siguiente revisión periódica del agente), cuando alguien pide `registro`, al
    quitar la credencial y al cerrar el agente. Una ventana puede dejar más de una fila de resumen; ninguna
    entrega se cuenta dos veces. Una ventana con una sola entrega no deja resumen.
  - el total de entregas de un alias es la suma de `veces` (1 si falta) de sus filas `entregar` con
    `resultado:"ok"`. Si el agente muere sin cerrar, se pierde lo contado y aún no escrito (nunca la primera
    entrega de la ventana).
- El valor NO DEBE aparecer en el registro, ni entero ni en parte.
- Los rechazos se anotan con `resultado:"rechazado"` y la clave del error en `destino`, con un límite para que
  quien insiste no llene el registro: como mucho 60 rechazos anotados por minuto en total. Un alias que no
  cumple la forma de los alias del agente se anota como `?`.
- El archivo del registro rota por tamaño: antes de anotar, si mide 5 MiB (5 242 880 bytes) o más, se renombra
  a `<registro>.1` (reemplazando la generación anterior; una sola generación, modo `0600`) y la fila va a un
  archivo nuevo. La operación `registro` lee solo la cola: hacia atrás desde el final, como mucho 4 MiB por
  archivo, y completa con `<registro>.1` si el archivo vivo no trae las filas pedidas. El formato de cada fila no
  cambia; `veces` es el único campo nuevo, y es opcional.
- Agregar, rotar, pausar, reanudar y quitar una credencial `programa` se anotan con su nombre en `uso` y
  `destino:"programa"`.
- El registro **no** lleva el PID ni el UID de quien pidió. Una implementación que pueda leerlos del socket
  (`SO_PEERCRED`) PUEDE anotarlos; la de referencia no puede (su plataforma no expone esa opción del socket) y
  no los anota.

### 15.6 Lo que no cubre

- Una credencial `programa` la puede pedir **cualquier proceso que pueda abrir el socket del agente**: todos los
  que corren con el usuario normal del servidor, incluida la IA y un sitio comprometido de esa cuenta. No hay
  forma de distinguir un programa legítimo de código plantado en ese usuario.
- Quien sea el usuario del agente o root, y quien obtenga una copia de los dos archivos de §15.2, lee todos los
  valores sin la frase y sin el teléfono.
- El agente no puede retirar un valor ya entregado: pausar y rotar valen para las peticiones siguientes.
- `pausar` no lleva aprobación (§15.4): cualquier proceso que pueda abrir el socket puede pausar una credencial
  y dejar sin su valor a los programas que la piden, y `reanudar` exige la frase, es decir, una persona
  presente. Es una denegación de servicio al alcance de código plantado en ese usuario; no revela nada. La
  pausa queda en el registro.
- Los alias de las credenciales `programa` no son secretos para quien puede abrir el socket: `registro` (sin
  frase) devuelve los alias entregados, y `entregar` y `pausar` distinguen un alias que existe de uno que no,
  también con la bóveda bloqueada.
- Lo que el programa haga con el valor (registros propios, errores, cachés) queda fuera.

### 15.7 Las librerías

`librerias/php/Secreto.php` y `librerias/node/secreto.mjs` son clientes de §15.3 y no agregan nada al protocolo:
validan el alias con la regla de §15.1 antes de conectar (un alias inválido no se manda), usan
`/run/santo/agente.sock` o la ruta de la variable de entorno `SANTO_SOCKET`, esperan como mucho 3 s por todo el
intercambio, piden una vez por proceso y guardan el valor en memoria (en PHP servido por web un proceso atiende
una petición y su memoria no pasa a la siguiente: es una vez por petición). A las claves de error de §15.3 suman
cinco propias: `alias-invalido`, `sin-agente` (no se pudo conectar: no hay socket o nadie escucha), `sin-permiso`
(el socket existe y el proceso no puede abrirlo: le falta el grupo del socket), `tiempo` y `protocolo`. Una
clave de `error` que no conocen la dan como `protocolo`. La de PHP pide PHP 8.2 o superior y se niega a cargar
con uno anterior (antes de 8.2 la traza de una conexión fallida lleva la contraseña); ofrece además
`Secreto::pdo(dsn, usuario, alias, opciones)`, que abre una conexión PDO sin devolver el valor a quien llama.

## 16. Equipos: nómina y pase de plan (fase 3)

Cinco documentos firmados (la nómina, el alta de un miembro, su baja, el pase de plan y la entrada de la bitácora)
que S guarda y reparte pero no puede fabricar. No cambian nada de §1 a §14. Los formatos
son binarios, con **todos los campos de largo fijo** y las convenciones de §3 (`||`, enteros big-endian, Ed25519
estricto). Etiquetas de dominio nuevas, distintas de las anteriores y sin que una sea prefijo de otra:

| Etiqueta | Uso |
|---|---|
| `SyS v1 nomina` | prefijo de lo que firma un administrador |
| `SyS v1 eslabon` | hash que encadena una nómina con la anterior |
| `SyS v1 nombres` | `info` del HKDF de la llave de los nombres |
| `SyS v1 pase-plan` | prefijo de lo que firma la llave de emisión |
| `SyS v1 alta-equipo` | prefijo de lo que firma quien pide unirse |
| `SyS v1 baja-equipo` | prefijo de lo que firma quien pide salir |
| `SyS v1 bitacora-entrada` | prefijo de lo que firma el aparato que hizo una acción auditada |
| `SyS v1 bitacora-cadena` | hash que encadena la bitácora |

### Nómina

Un equipo es un `equipo` (16 bytes al azar) y una lista firmada de miembros. Quien crea el equipo fija dos cosas
que viajan en la invitación al equipo y que S no conoce o no puede cambiar: su **llave de administración**
(Ed25519, 32 bytes) y la **llave del equipo** `k_equipo` (32 bytes al azar).

```
miembro   = ik(32) || hpke(32) || uint8(rol) || nombre_cifrado(105)                    (170 bytes)
cuerpo    = uint8(version) || equipo(16) || uint64_be(serie) || anterior(32) || firmante(32)
            || uint16_be(n) || miembro_1 || ... || miembro_n                          (91 + 170·n bytes)
firma     = Ed25519.Sign(firmante, "SyS v1 nomina" || cuerpo)
documento = cuerpo || firma                                                           (155 + 170·n bytes)
eslabon   = SHA-256("SyS v1 eslabon" || documento)
```

- `version = 1`. `rol`: `1` = `admin`, `2` = `miembro`. `ik` es la llave Ed25519 del miembro (su `IK_E` cuando
  envía enlaces) y `hpke` su llave pública X25519 de HPKE (§3).
- `serie` empieza en 1 y sube de uno en uno. En la serie 1, `anterior` son 32 bytes en cero; después es el
  `eslabon` del documento de la serie anterior.
- Los miembros van **ordenados por `ik`**, como bytes, en orden ascendente estricto. Así cada contenido tiene una
  sola codificación y un `ik` repetido es un desorden.
- `nombre_cifrado = nonce(24) || XChaCha20-Poly1305.Seal(K_nombres, nonce, uint8(L) || nombre || ceros, aad = equipo || ik)`,
  con `K_nombres = HKDF-SHA256(ikm = k_equipo, salt = equipo, info = "SyS v1 nombres", L = 32)`. El nombre es UTF-8
  de `L` bytes, `1 <= L <= 64`, rellenado con ceros hasta 64: todo nombre cifrado mide 105 bytes y no revela su
  largo. Al abrir, `L` fuera de rango, relleno distinto de cero o UTF-8 inválido se rechazan.

**Lectura.** Quien lee un documento DEBE rechazarlo si: mide distinto de `155 + 170·n`; `version` no es 1;
`serie` es 0 o no cabe en 53 bits; un `rol` no es 1 ni 2; los `ik` no están en orden ascendente estricto (incluye
el duplicado); o no hay ningún `admin` (incluye `n = 0`). Estas reglas valen aunque la firma sea válida.

**Verificación de la cadena.** El cliente parte de lo que fijó al unirse (`equipo` y la llave de administración)
y DEBE comprobar, para cada documento que le da S:

1. Serie 1: `equipo` es el fijado; `firmante` es la llave de administración fijada; la firma verifica;
   `firmante` figura en la lista con rol `admin`; `anterior` es cero.
2. Cada serie siguiente, contra el documento anterior **ya verificado**: mismo `equipo`; `serie` es exactamente la
   anterior más 1; `anterior` es el `eslabon` del documento anterior; `firmante` figura con rol `admin` **en la
   nómina anterior**; la firma verifica.

Los administradores cambian así: una nómina la firma un `admin` de la anterior, que puede nombrar otros, quitarse
o quitar a los demás, siempre que quede al menos uno. El cliente guarda el último documento verificado y solo
avanza: nunca acepta una serie menor o igual a la que ya tiene.

**Lo que no cubre.** S ve quién pertenece al equipo (llaves, no nombres), los roles y cada cambio. La cadena no
impide que S le muestre a un cliente una nómina vieja (no la más reciente), ni detecta dos ramas distintas con
firmas válidas mostradas a clientes distintos: un administrador quitado puede, de acuerdo con S, firmar una rama
propia para quien todavía no vio su salida. Quien deja el equipo conserva `k_equipo`: sigue pudiendo leer los
nombres hasta que el equipo cambie de llave (fuera de esta entrega).

**En el administrador se confía para atar nombre y llaves.** La nómina prueba que un administrador firmó «este
`ik`, con esta llave HPKE, se llama así»; no prueba que sea verdad. Un administrador (o quien tenga su llave)
puede incorporar identidades que nadie pidió, con el nombre que quiera, y puede publicar una nómina que le cambie
a un miembro su llave HPKE: las custodias que después se cifren para ese miembro las abriría quien tenga la llave
nueva. Los demás miembros no tienen cómo notarlo salvo comparando por otro canal la huella corta de la llave (los
8 primeros caracteres hexadecimales de `ik`, que la app muestra junto a cada nombre; es una ayuda contra
confusiones, no una prueba: 32 bits se pueden buscar). Dos miembros con el mismo nombre visible son posibles; el
cliente DEBERÍA avisarlo, comparando los nombres tras normalizarlos (NFKC, sin mayúsculas ni espacios).

### Alta de un miembro

La **invitación al equipo** es el texto

```
sys-equipo.1.<equipo>.<llave de administración>.<k_equipo>
```

con las tres partes en base64url sin relleno, canónico (22, 43 y 43 caracteres). Viaja como el secreto de un enlace
de §4, así que la protege la apertura aprobada: S no la ve. Quien la lee DEBE rechazar otro prefijo, otra versión,
otro número de partes u otros largos. La llave de administración es la que firmó la serie 1; quien se une la **fija**
junto con el `equipo` y verifica toda la cadena desde ella.

Quien recibió la invitación genera en su aparato su identidad Ed25519 `ik` y su llave HPKE, y le manda a S:

```
cuerpo = uint8(version) || equipo(16) || ik(32) || hpke(32) || nombre_cifrado(105)     (186 bytes)
firma  = Ed25519.Sign(ik, "SyS v1 alta-equipo" || cuerpo)
alta   = cuerpo || firma                                                               (250 bytes)
```

`version = 1`. `nombre_cifrado` es el de la nómina, con `aad = equipo || ik`. Quien la lee DEBE rechazarla si no
mide 250 bytes, si `version` no es 1, si `equipo` no es el suyo o si la firma no verifica con el `ik` del cuerpo.
La firma prueba que el candidato tiene la privada de ese `ik`. **No prueba que haya sido invitado**: cualquiera
que conozca el `equipo` puede mandar un alta. El administrador DEBE abrir `nombre_cifrado` con `k_equipo` antes
de incorporarla (solo quien tiene `k_equipo` pudo cifrar un nombre para ese `ik`) y decidir con el nombre a la
vista; el alta entra al equipo solo cuando un administrador firma la nómina siguiente con ese miembro. S no puede
fabricar un alta que abra con `k_equipo`, pero sí callarse una o repetir una vieja. El administrador DEBE ignorar
el alta de un `ik` que ya está en la nómina verificada: incorporarla otra vez le cambiaría a ese miembro el nombre
o la llave HPKE.

**Baja.** Quien quiere salir lo firma con su `ik`, para la nómina vigente:

```
cuerpo = uint8(version) || equipo(16) || ik(32) || eslabon(32)                         (81 bytes)
firma  = Ed25519.Sign(ik, "SyS v1 baja-equipo" || cuerpo)
baja   = cuerpo || firma                                                               (145 bytes)
```

`version = 1`; `eslabon` es el de la última nómina que quien sale verificó. S le entrega la baja al administrador,
que DEBE comprobar el largo, la `version`, el `equipo`, la firma con el `ik` del cuerpo, que ese `ik` está en su
nómina vigente y que `eslabon` es el de esa nómina, antes de firmar una nómina que lo quite «porque pidió salir».
Sin baja válida, S no puede hacer pasar por voluntaria la salida de nadie; una baja vieja no sirve para otra
nómina.

### Pase de plan

Un plan de pago se activa con un pase firmado por la **llave de emisión** del servicio (Ed25519). La privada vive
fuera de S; S y los clientes solo verifican con la pública.

```
cuerpo = uint8(version) || equipo(16) || uint8(plan) || uint32_be(cupo) || uint64_be(desde) || uint64_be(hasta)
         (1 + 16 + 1 + 4 + 8 + 8 = 38 bytes)
firma  = Ed25519.Sign(llave de emisión, "SyS v1 pase-plan" || cuerpo)
pase   = cuerpo || firma                                                               (102 bytes)
```

`version = 1`. `plan`: `1` = `equipo` (el plan gratis no lleva pase). `cupo` es el número de miembros que el plan
permite. `desde` y `hasta` son segundos Unix; el pase vale en `[desde, hasta)`.

Quien verifica DEBE rechazar el pase si: no mide 102 bytes; la firma no verifica con la llave de emisión;
`version` no es 1; `plan` es desconocido; `cupo` es 0; `hasta <= desde` o un tiempo no cabe en 53 bits; `equipo`
no es el del equipo al que se aplica; o la hora actual está fuera de `[desde, hasta)`. Un pase vencido o inválido
equivale a no tener pase (plan gratis). El plan solo limita **crear** cosas nuevas; nunca corta el acceso a lo
que ya existe. El plan no limita enviar enlaces ni archivos pequeños; da capacidad para archivos grandes (§19.7).

### Bitácora (auditoría)

Registro por equipo, solo de añadir. Dice **quién** hizo **qué tipo** de cosa y **cuándo**; nunca el secreto ni una
nota: no hay campo donde ponerlos. Cada **entrada** la firma el aparato que actuó:

```
cuerpo  = uint8(version) || equipo(16) || uint8(tipo) || actor(32) || id(16) || sujeto(32) || uint64_be(ts)   (106 bytes)
firma   = Ed25519.Sign(actor, "SyS v1 bitacora-entrada" || cuerpo)
entrada = cuerpo || firma                                                                                     (170 bytes)
```

`version = 1`. `actor` es la `ik` de quien actuó y firma; `ts`, la hora de su aparato en milisegundos. `id` (un
enlace) y `sujeto` (otra llave o un hash) van en cero si no aplican.

| `tipo` | Nombre | `actor` | `id` | `sujeto` |
|---|---|---|---|---|
| 1 | `enlace-respaldo` | E | el enlace | `IK_B` del respaldo que nombró |
| 2 | `aprobar` | E o B | el enlace | — |
| 3 | `rechazar` | E o B | el enlace | — |
| 4 | `cancelar` | E | el enlace | — |
| 5 | `alta` | un administrador | — | `ik` del miembro nuevo |
| 6 | `baja` | un administrador, o quien sale | — | `ik` de quien sale |
| 7 | `nomina` | un administrador | — | `eslabon` de la nómina nueva |
| 8 | `plan` | un administrador | — | `SHA-256(pase)` |

S **sella** cada entrada que acepta: le pone número (`n`, desde 1), su hora (`sello`, ms) y la encadena:

```
hash_n   = SHA-256("SyS v1 bitacora-cadena" || hash_{n-1} || entrada_n || uint64_be(sello_n))     hash_0 = 32 bytes en cero
registro = { n, anterior, entrada, sello, hash }          (bytes en base64url; `anterior` es hash_{n-1})
```

Quien lee la bitácora DEBE comprobar, de cada tramo que le da S: números seguidos, que cada `anterior` es el `hash`
del registro previo, cada `hash` recalculado, y de cada entrada el largo, la `version`, un `tipo` conocido, que el
`equipo` es el suyo y la firma con el `actor` del cuerpo. Un tramo puede empezar en cualquier número (lo anterior
está oculto o borrado): su primer `anterior` se toma como viene.

El sello no lleva ningún secreto: S puede recalcular la cadena entera sobre las entradas que elija. Por eso quien
lee DEBE además:

1. **Exigir que el `actor` de cada entrada esté en alguna nómina verificada** de la cadena del equipo (la vigente o
   una anterior). Una entrada firmada por una llave que nunca fue del equipo invalida la lectura.
2. **Guardar la cabeza** `(n, hash)` del último registro que verificó, y exigir que lo que S le dé después la
   extienda: si trae el registro `n`, su `hash` es el guardado; si trae el `n + 1`, su `anterior` es el guardado; y
   no puede terminar antes de `n`. Solo se acepta no encontrar la cabeza cuando la retención ya la dejó fuera.

**Lo que cubre y lo que no.** Con esas dos reglas, S **no puede inventar** entradas de un miembro (no tiene su
firma) **ni cambiar, quitar o reordenar lo que un administrador ya vio** (ese administrador lo nota). S **sí puede
omitir** entradas que ningún administrador ha visto todavía, repetirlas o darlas en otro orden, no registrar una
acción que el aparato no anota, y elegir el `sello`. La cabeza la guarda cada aparato: a un administrador que lee
por primera vez, o en un aparato nuevo, S puede mostrarle la historia que arme con entradas auténticas; y dos
administradores no comparan sus cabezas entre sí. Qué entrada acompaña a qué petición, cuánto tiempo se guarda y
quién puede leerla lo decide el servidor de equipos, no este documento.

Vectores de las cinco piezas: `protocolo/vectores-fase-3.json` (mismo azar determinista de §10; el orden de
extracción está en su campo `notas`).

## 17. Aprobadores de respaldo (fase 3)

Extensión **opcional** de la apertura aprobada (§4 a §8): quien envía puede dejar que un compañero de equipo, el
respaldo B, apruebe por él. **Va apagada por omisión y se enciende por enlace**: si E no firma ninguna delegación
para una invitación, nada de esta sección aplica a ella y todo queda como en §1 a §10. El enlace no cambia de
forma.

Actor nuevo: **B**, con una identidad Ed25519 `IK_B` y una llave HPKE X25519 `pk_B`, que E toma de la nómina
verificada de su equipo (nunca de S). Etiquetas nuevas:

| Etiqueta | Uso |
|---|---|
| `SyS v1 delegacion` | prefijo de lo que firma E al delegar |
| `SyS v1 custodia` | prefijo del `info` de HPKE de la custodia (seguido de `id`) |
| `SyS v1 respaldo-aprobacion` | prefijo de lo que firma B al aprobar |
| `SyS v1 respaldo-entrega` | prefijo del `info` de HPKE de la entrega de B a R (seguido de `id`) |

### Delegación y custodia (E)

Al crear la invitación, o después mientras conserve `k_aprob`, E produce para cada respaldo:

```
D        = uint8(version) || id || IK_E || IK_B || SHA-256(nonce || c) || vence
           (1 + 16 + 32 + 32 + 32 + 8 = 121 bytes)
firma_D  = Ed25519.Sign(IK_E, "SyS v1 delegacion" || D)
enc, ct  = HPKE.SealBase(pkR = pk_B,
                         info = "SyS v1 custodia" || id,
                         aad  = D || firma_D,
                         pt   = k_aprob)
```

`D` es la **delegación**: «`IK_B` puede aprobar la invitación `id` de `IK_E`, la de este cifrado y este
vencimiento». `{D, firma_D, enc, ct}` es la **custodia**, que E deja en S para B. Lleva todo lo que §7 exige que
tenga quien aprueba: `id`, `k_aprob`, `vence` y el hash del cifrado (los tres últimos, dentro de `D`). E NO DEBE
delegar en sí mismo (`IK_B = IK_E`), ni una invitación vencida, ni una cuyo `k_aprob` ya borró.

### Apertura con respaldo

B, al recibir una custodia de S:

1. Lee `D` (121 bytes, `version = 1`, `IK_B != IK_E`) y comprueba que nombra el `id` de la custodia, **su** `IK_B`
   y el `IK_E` que él espera (el del compañero, tomado de la nómina verificada). Verifica `firma_D` con ese `IK_E`.
   Comprueba que `vence` no pasó. Si algo falla, descarta la custodia sin abrirla.
2. `k_aprob = HPKE.OpenBase(sk_B, enc, info = "SyS v1 custodia" || id, aad = D || firma_D, ct)`; DEBE medir 32 bytes.
3. Guarda `{id, k_aprob, vence, SHA-256(nonce || c)}` y cumple **todo lo normativo para E de §7** con su propio
   estado: su propio contador de fallos con tope 5, una sola solicitud activa, las 24 horas de la solicitud, una
   sola aprobación, y borra `k_aprob` al 5.º fallo, con el acuse o al pasar `vence`. Ese estado **no depende de que
   S siga listando la custodia**: B guarda por `id`, hasta `vence`, cuántos fallos lleva y si ya aprobó o agotó, y
   si S deja de listarla y la vuelve a listar B retoma la cuenta donde iba; agotada o aprobada, no la vuelve a
   descargar.

Los pasos 1 a 4 de §5 son los mismos, con B en el lugar de E: B recibe `C`, solo entonces genera el reto (el `n_E`
de las fórmulas), verifica la revelación y teclea el código que R le dicta **en una llamada entre R y B**. El
código se calcula igual, con `IK_E` (no con `IK_B`): R no sabe de antemano quién lo va a atender. En el paso 5, B
exige que el registro que le sirve S tenga ese `id`, ese `IK_E`, ese `vence` y ese `SHA-256(nonce || c)`,
construye el mismo `A` de §5 y:

```
firma    = Ed25519.Sign(IK_B, "SyS v1 respaldo-aprobacion" || A || D)
enc, ct  = HPKE.SealBase(pkR = pk_R,
                         info = "SyS v1 respaldo-entrega" || id,
                         aad  = A || D,
                         pt   = k_aprob)
```

R, en el paso 6, acepta una aprobación de respaldo solo si, en este orden:

1. `SHA-256(IK_E)[0..16]` es la huella del enlace (igual que §5).
2. `A`, reconstruido como en §5 con su `pk_R` y el registro recibido, es igual a `aprobado`.
3. `D` mide 121 bytes, `version = 1`, `IK_B != IK_E`, y nombra el `id`, el `IK_E`, el `SHA-256(nonce || c)` y el
   `vence` de ese registro; y `firma_D` verifica con `IK_E` sobre `"SyS v1 delegacion" || D`.
4. `firma` verifica con el `IK_B` de `D` sobre `"SyS v1 respaldo-aprobacion" || A || D`.
5. `vence` no ha pasado, y HPKE abre con `info = "SyS v1 respaldo-entrega" || id` y `aad = A || D`.

Lo demás (derivar `K`, descifrar, acuse) es §5. La aprobación de E se verifica como siempre; las dos no se
confunden, porque cambian la llave que firma, la etiqueta y el `info`. R sabe quién aprobó y DEBE decirlo en
pantalla cuando fue un respaldo («Aprobado por un respaldo de quien te lo envió»).

### Mensajes nuevos

Con las reglas de §6. Los demás mensajes (`solicitud`, `reto`, `revelacion`, `acuse`, `rechazo`) no cambian.

| Mensaje | De → a | Campos |
|---|---|---|
| `custodia` | E → S → B | `version, id, delegacion` (`D`, 121 bytes)`, firma_delegacion, enc, ct` |
| `aprobacion-respaldo` | B → S → R | `version, id, aprobado, delegacion, firma_delegacion, firma, enc, ct` |

### Transporte

El de §14, con estos añadidos. Nada de esto existe en un S sin servidor de equipos: las rutas de B y de la
custodia viven bajo `/api/equipos/` y las pone esa extensión, que además decide quién es miembro de qué equipo.
Las reglas de §7 y §14 (una sola solicitud abierta, el orden de los pasos, el contador de fallos, una sola
aprobación) las aplica el mismo almacén de S para E y para B.

**Saber si S tiene servidor de equipos.** `GET /api/salud` responde `{"ok":true,"equipos":true}` cuando S tiene
cargado un servidor de equipos, y `{"ok":true}` a secas cuando no. La app pregunta ahí una vez al arrancar y, si
`equipos` no es `true`, no muestra nada de equipos ni de respaldos.

**Autenticación de B y de E ante el servidor de equipos.** La firma `x-santo-firma` de 14.2 con la `ik` del
miembro, que va en la cabecera `x-santo-ik` (base64url). Quien no es miembro vigente del equipo de la ruta recibe
la misma respuesta que si el equipo no existiera.

| Método y ruta | Quién | Cuerpo | Respuesta |
|---|---|---|---|
| `PUT /api/equipos/<equipo>/custodias/<id>/<ik_b>` | E | `{version, custodia, auditoria}` | `201 {}`; repetida igual, `204` |
| `GET /api/equipos/<equipo>/custodias/<id>/<ik_b>` | B | — | `200 {version, ik_e, custodia}` |
| `DELETE /api/equipos/<equipo>/custodias/<id>/<ik_b>` | E o B | — | `204` |
| `GET /api/equipos/<equipo>/respaldo?v=<n>&espera=<s>` | B | — | `200 {version, v, invitaciones}` |
| `POST /api/equipos/<equipo>/respaldo/<id>/reto` | B | `reto` más `compromiso` (14.3) | `204` |
| `POST /api/equipos/<equipo>/respaldo/<id>/aprobacion` | B | `aprobacion-respaldo` más `auditoria` | `204` |
| `POST /api/equipos/<equipo>/respaldo/<id>/rechazo` | B | `rechazo` más `auditoria` | `200 {version, id, fallos}` |

`<equipo>` y `<id>` van en base64url (22 caracteres); `<ik_b>`, en base64url (43). `auditoria` es la entrada
firmada de la bitácora (§16) que el servidor de equipos exige con esa acción: `enlace-respaldo` con la custodia,
`aprobar` con la aprobación y `rechazar` con el rechazo.

- **Custodia.** S solo la guarda si la deposita, firmando, el `IK_E` dueño de esa invitación; si E y B figuran en
  la nómina vigente de `<equipo>`; y si `D` nombra ese `id`, ese `IK_E`, ese `IK_B`, el `vence` y el
  `SHA-256(nonce || c)` de la invitación, con `firma_D` válida. Solo la lee ese `IK_B`. S la borra con la
  invitación: acuse, destrucción, cancelación o vencimiento.
- **Estado para B.** `invitaciones` trae, de cada invitación que B custodia en ese equipo, lo mismo que 14.3 le da
  a E, más `ik_e`. `v` y `espera` funcionan igual. B DEBE tomar de su propio estado lo que §7 manda (igual que E)
  y pide el registro por `GET /api/enlaces/<id>` (14.4).
- **Quién atiende una solicitud.** El primer `reto` gana, sea de E o de un respaldo; otro reto para la misma
  solicitud es `orden`. S solo acepta la aprobación de quien mandó el reto: la de E si fue E, la
  `aprobacion-respaldo` de ese `IK_B` si fue un respaldo. E ve en su estado quién la atiende (`respaldo`, 14.3).
- **Aprobación de un respaldo.** S la guarda solo si existe la custodia de ese `(id, IK_B)` y si la `delegacion`
  del mensaje nombra ese `id`, el `IK_E` de la invitación, su `vence` y ese `IK_B`, con `firma_delegacion` válida.
  Es defensa contra abuso: R lo verifica todo por su cuenta. R recibe el mensaje en el `paso: 3` de 14.4 y distingue
  las dos aprobaciones por la presencia de `delegacion`.
- **Fallos y una sola aprobación.** El contador de fallos de S es uno por invitación: un `rechazo` de E o de
  cualquier respaldo lo sube, y al quinto S borra `c`. Un respaldo solo puede rechazar una solicitud que nadie
  atiende todavía o que atiende él; E, cualquiera de las suyas. Hay una sola aprobación por invitación, de quien
  sea. Esto es lo que «con S honesto» quiere decir abajo.

### Qué cambia en las garantías

- **P1** pasa a ser: el atacante que controla S y la red y tiene el enlace no obtiene `m` salvo que apruebe un
  aprobador autorizado, que es E o un B con delegación firmada por `IK_E` para esa invitación.
- **P2** pasa a ser: `R_acepta(id, IK_E, pk_R, H) => E_aprueba(id, IK_E, pk_R, H)`, o bien
  `E_delega(id, IK_E, IK_B, H)` y `B_aprueba(id, IK_E, IK_B, pk_R, H)`. Un miembro sin delegación, o con la
  delegación de otra invitación, no produce una aprobación que R acepte.
- **El tope de 5 intentos entre varios aprobadores lo cuenta S. Es un límite declarado.** Cada aprobador cumple su
  propio tope de 5, pero ninguno ve los fallos de los otros: con S honesto son 5 en total y una sola aprobación;
  con S malicioso son hasta 5 por aprobador, o sea `5 × (1 + número de respaldos)` intentos de 1 entre 10 000, y
  una aprobación por aprobador. Por eso la función va apagada por omisión, el número de respaldos por enlace es
  pequeño y la pantalla de E lo dice al encenderla.
- **Un respaldo es una persona más que puede aprobar**, y su aparato guarda `k_aprob`: lo que §9 dice del
  dispositivo de E vale para el de cada respaldo, y la llamada comprometida vale para la llamada con B. La custodia
  queda en S cifrada para la llave HPKE de larga duración de B: si esa llave se filtra después, quien además tenga
  la custodia, `c` y el enlace abre `m`.
- **E no puede retirar una delegación** una vez entregada: B conserva `k_aprob` hasta el acuse, el vencimiento o su
  5.º fallo. Que S deje de reenviar solicitudes a B es disponibilidad, no una garantía.
- La custodia va en HPKE modo base: cualquiera puede sellarle a B otro `k_aprob` con una delegación verdadera. Con
  eso B aprobaría y R no podría descifrar; es denegación de servicio, que S ya tiene (§9).
- S ve además qué respaldos nombró E para cada invitación (`IK_B`) y quién aprobó.

Modelo formal: `protocolo/proverif/apertura-respaldo.pv` y los archivos `respaldo` de esa carpeta (ver su
`LEEME.md`). Vectores: `protocolo/vectores-fase-3.json`.

## 18. Políticas por credencial

Una credencial de tipo `ssh`, `mysql` o `http` puede llevar hasta tres reglas, que el agente aplica antes de
cada uso: un **horario** (fuera de él no se usa y el teléfono no suena), un **tope de usos por hora** (pasado el
tope, se pregunta al teléfono) y **pedir siempre al teléfono** (cada uso lleva su propia huella). Una credencial
sin política se comporta exactamente como en §11. Todo vive en el agente: el relevo, el formato de los mensajes
de §11.5 a §11.8 y el modelo formal no cambian; solo se agregan valores al `tipo` de la solicitud y a su
`detalle`, que viajan cifrados como siempre, y en el socket local la operación `politica` y un `motivo` de
respuesta (`horario`, §18.7).

### 18.1 La política y dónde vive

```
politica = { horario?: { dias: [0..6, …], desde: "HH:MM", hasta: "HH:MM" },   (el Horario de §13.1)
             tope?: entero de 1 a 1000,                                         (usos por hora)
             siempre?: true }                                                   (pedir siempre al teléfono)
```

- Va dentro del contenido cifrado de la bóveda (§11.9), como campo `politica` de la entrada: el usuario de la
  cuenta no la puede leer del archivo ni escribirla sin la aprobación de la persona (la frase o el teléfono,
  §18.7). No es secreta: `lista` y `estado` la devuelven sin frase, y el rechazo por horario dice la franja,
  también con la bóveda bloqueada (con la copia de §18.4). Las entradas `web` no la llevan, y las credenciales
  `programa` (§15) viven fuera de la bóveda y tampoco.
- `dias` va de 0 (domingo) a 6 (sábado), al menos uno; se guarda ordenado y sin repetir. `desde` y `hasta` van de
  `00:00` a `23:59` y `desde < hasta`: una sola franja dentro del mismo día, que no cruza la medianoche.
- Ningún otro campo. Una política vacía (`{}`) no se guarda: la entrada queda sin el campo. Al leer, una
  política que no cumple esta forma, o una en una entrada `web`, hace la bóveda entera inválida («archivo de
  bóveda inválido»): una regla dañada no se lee como «sin regla».
- **La magia `SYSB3`.** Una bóveda en la que **alguna** entrada lleva política se escribe con la magia `SYSB3`
  en lugar de `SYSB2`; el resto del formato de §11.9 es idéntico (la magia es parte de la cabecera y, por lo
  tanto, del `aad` del contenido). Si ninguna entrada lleva política, se escribe `SYSB2`, como siempre. El
  motivo: un agente anterior a esta sección abre una `SYSB2` sin mirar los campos que no conoce, así que usaría
  las credenciales sin sus reglas y sin avisar. Con `SYSB3` ese agente se niega a abrirla («archivo de bóveda
  inválido») en vez de ignorar las políticas; una bóveda sin políticas sigue abriendo en él. Este agente abre las
  dos magias; agregar o quitar la ranura de un teléfono conserva la magia que tenía el archivo.

### 18.2 Qué cuenta como un uso

Cada pedido `usar` que el agente acepta y pone a correr: una sesión `ssh`, una invocación de `mysql` o de
`mysqldump`, una petición `http`. Los rechazados no cuentan. `santo generar` (§11.7) cuenta como un uso de la
credencial de cPanel que hace de administración, en el momento en que el agente va a hablar con cPanel.

El agente cuenta los usos de **todas** las credenciales, también las que no tienen tope (el tope se puede poner
después).

### 18.3 Orden de las comprobaciones

Antes de cada uso, con la bóveda abierta:

1. La credencial existe y es del tipo pedido (como en §11).
2. **Horario.** Fuera de la franja: se rechaza (§18.4). No se pide nada al teléfono, aunque haya permiso.
3. **Pedir siempre.** Si la tiene: se pide una solicitud `uso` (§18.6), haya o no permiso. El tope no se mira.
4. **Permiso**, como en §11.7: sin permiso y con teléfono, se pide `permiso` (aunque el tope esté alcanzado;
   aprobarlo no da otra tanda: ver §18.5).
5. **Tope.** Con permiso, si los usos contados en los últimos 60 minutos ya llegan al tope: se pide `tope`
   (§18.5).

Con la bóveda bloqueada, el único paso posible es el 2, con la copia de los horarios (§18.4); si no rechaza, se
pide `desbloquear` como en §11.7. Cuando llega la aprobación de cualquiera de estas solicitudes, el agente
vuelve a hacer **todas** las comprobaciones antes de correr nada: si la hora salió de la franja mientras se
esperaba, o la bóveda que se acaba de abrir trae un horario que deja fuera la hora actual, el uso se rechaza
igual.

### 18.4 Horario

- La hora es la **del servidor**: la hora local del proceso del agente. `desde` cuenta, `hasta` no, y se compara
  por minuto entero: con `08:00-18:00`, 07:59:59 está fuera y 17:59:59 dentro. Como `hasta` no pasa de `23:59`,
  el último minuto del día queda siempre fuera de cualquier franja.
- **Es un muro.** Fuera de la franja el uso se rechaza con un texto que dice la franja, que es hora del servidor
  y que no se pidió aprobación al teléfono (si el rechazo llega después de una aprobación, no dice esto último).
  Queda en el registro con `resultado: "horario"`. El permiso no se borra: al volver la franja sigue valiendo si
  no venció.
- **Los usos en curso se cortan** al terminar la franja: el límite de un uso es lo primero que llegue entre el fin
  de su permiso, el bloqueo de las 8 h y el fin de la franja en la que empezó. Un cambio de política que deja
  fuera la hora actual corta en el momento los usos en curso de esa credencial. Un cambio que adelanta el fin de
  la franja, o un salto del reloj, los corta como tarde en la revisión periódica del agente (cada 30 s).
- **La copia de los horarios.** Para que con la bóveda bloqueada tampoco suene el teléfono fuera de la franja, el
  agente guarda aparte `horarios.json` en su carpeta de estado (modo `0600`, del usuario del agente, escrito de
  forma atómica): un objeto `{"<alias>": {"dias", "desde", "hasta"}}` con solo las credenciales que tienen
  horario. Ningún secreto ni el resto de la política. La que manda es la de la bóveda: la copia se reescribe
  desde ella en cada desbloqueo (con la frase o con el teléfono) y en cada cambio de entradas o de políticas.
  El agente la lee al arrancar.
  - Con la bóveda bloqueada, un uso de un alias que está en la copia y cae fuera de su franja se rechaza sin
    pedir nada al teléfono (`resultado: "horario"`).
  - Si la copia falta, no se puede leer, pasa de 1 048 576 caracteres, no es un objeto JSON, o **cualquier**
    entrada no cumple la forma (un horario inválido o un campo de más), se descarta **entera**: el agente se comporta como
    si no hubiera copia, es decir, pide `desbloquear` como en §11.7, y ya abierta la bóveda aplica el horario
    de la bóveda antes de correr nada. Un alias que no está en la copia, igual. Una copia ausente o dañada nunca
    da más acceso: como mucho, hace sonar el teléfono para pedir abrir la bóveda.
  - Si escribir la copia falla, el agente lo anota en su registro de servicio y sigue: en memoria vale la nueva;
    tras un reinicio quedaría la anterior (o ninguna), y al abrir la bóveda manda la de la bóveda.
- **`generar`** respeta el horario de la credencial de cPanel: fuera de la franja se rechaza sin pedir nada al
  teléfono (`uso: "generar"`, `resultado: "horario"`), y se vuelve a mirar al llegar la aprobación, antes de
  crear nada en cPanel. Como `generar` ya se aprueba con la huella, no pide nada más por tope ni por «pedir
  siempre». La credencial que crea nace sin política.

### 18.5 Tope de usos por hora

- **Ventana móvil de 60 minutos**, por credencial, solo en memoria del agente. La cuenta **no** se reinicia al
  bloquear y desbloquear, al aprobar un permiso ni al cambiar la política; la reinician solo una tanda nueva
  aprobada en una solicitud `tope` (abajo) y quitar la credencial. Se pierde si el servicio se reinicia (y
  entonces la bóveda queda bloqueada). La ventana se mide con el reloj de pared del servidor: un salto del reloj
  hacia adelante de una hora o más la deja vacía.
- Con permiso y la cuenta en el tope, el siguiente uso pide `tope`; el teléfono muestra la credencial, el tope y
  cuántos usos lleva en la última hora.
  - **Aprobado**: la cuenta vuelve a cero (una **tanda nueva**, igual al tope) y corre el uso que esperaba, que es
    el primero de la tanda. Exige que la bóveda siga abierta en la misma generación (sin un bloqueo en el medio),
    que la credencial exista y que el permiso siga vigente; si el permiso venció, no se da la tanda.
  - **Rechazado**: el uso no corre (`resultado: "tope"`); el rechazo cuenta para la pausa de §11.7. El permiso
    se conserva: para cortarlo está `santo revocar`.
  - **Sin teléfono emparejado** (o si desapareció entre la comprobación y el pedido): se rechaza
    (`resultado: "tope"`) con un texto que dice cómo subir el tope (`santo politica <alias> --tope N`).
- **Solo el aviso de tope da otra tanda.** La única aprobación que reinicia la cuenta es la de una solicitud
  `tope`, cuya pantalla dice el tope y cuántos usos lleva. Aprobar un `permiso`, o un `desbloquear` con `alias`
  (§11.5), da el permiso pero **no** otra tanda, y tampoco la da un permiso con la frase (`santo permitir`). Así
  quien pide no puede cambiar el aviso del tope por otro que no lo menciona (por ejemplo, revocar o bloquear y
  volver a pedir, para que el teléfono muestre un permiso común).
- **En dos pasos.** Un uso sin permiso (o con la bóveda bloqueada) y con el tope ya alcanzado pide primero
  `permiso` (o `desbloquear`). Al aprobarse, vuelve a comprobar, encuentra el tope alcanzado y termina **sin correr** y sin pedir `tope` en
  esa misma espera (el freno de §11.7, una solicitud por alias cada 20 s, por lo general no lo dejaría):
  `resultado: "tope"`, con un texto que dice el tope y que vuelva a intentar en unos segundos. El permiso recién
  dado queda. El siguiente intento pide `tope` (si llega antes de los 20 s, choca con el freno).
- **Unión.** Las solicitudes `tope` de la misma credencial se unen en una, como las de `permiso`, solo si su
  `detalle` es **idéntico** (`alias`, `tipo`, `destino`, `tope` y `usos`). Si la cuenta está por encima del tope
  (se bajó el tope con usos ya contados) y una marca vence entre dos usos, `usos` cambia: la segunda solicitud no
  se une y choca con el freno de 20 s de §11.7. Es un rechazo de más, nunca un uso de más.
- Si varios usos esperaban la misma solicitud `tope` unida, al aprobarse cada uno vuelve a comprobar: corren mientras
  quepan en la tanda nueva y el resto se rechaza («volvió a llegar a su tope antes de este uso»,
  `resultado: "tope"`).
- **Aprobación tardía.** Si quien pidió ya se fue pero la solicitud sigue viva (5 minutos, §11.5), aprobarla
  igual da la tanda nueva, que aprovecha el siguiente uso de esa credencial; como con un `permiso` tardío, exige
  el permiso vigente y la bóveda abierta en la misma generación.

### 18.6 Pedir siempre al teléfono

- Cada uso espera su **propia** huella: una solicitud `uso` por uso, que no se une con ninguna otra. Su
  aprobación vale para **ese** uso y no escribe nada: ni permiso, ni cuenta de tope, ni crédito para un uso
  futuro (lo podría gastar cualquier cosa que corra con el usuario de la cuenta).
- **Vive 60 s en el agente.** Quien pide espera como mucho 60 s; la solicitud se cancela si se va, y a los 60 s
  el agente la da por vencida y manda `{"t": "resuelta", "id"}` a los teléfonos. En el cable la solicitud dice
  igual `vence = creada + 300000`, porque el formato de §11.5 lo exige: la vida corta se cumple en el agente. Si
  el relevo no está disponible, el aviso `resuelta` no llega y el teléfono puede seguir mostrándola hasta 5
  minutos; aprobarla entonces no hace nada y no deja ningún crédito, porque el agente ya no la tiene (§11.7,
  regla 1).
- El uso aprobado corre hasta que termine, hasta que la bóveda se bloquee o hasta que acabe la franja del
  horario, lo que pase primero.
- **Los límites de §11.7 no cambian**: como mucho 3 solicitudes pendientes y una por credencial cada 20 s. En la
  práctica, una credencial con «pedir siempre» admite **un uso cada 20 segundos**; el que llega antes se rechaza
  con el texto de freno de siempre («Se acaba de pedir «alias» al teléfono; espera 20 s…»). Los 20 s son por
  alias y los comparten las solicitudes `uso`, `permiso`, `tope`, `politica` y `desbloquear` con `alias` de esa
  credencial.
- `permitir` se niega para esa credencial y dice por qué. **Poner la regla borra el permiso** que tuviera la
  credencial, como `revocar`: corta los usos que corrían con él, y al quitar después la regla no revive nada.
  Una solicitud `permiso` anterior a la regla que se apruebe después no da ningún permiso: el agente responde con
  un error. Un uso de una sola huella no lo corta, entonces, el vencimiento de un permiso de antes.
- **Con la bóveda bloqueada**, el uso pide `desbloquear` con `alias`, como siempre. Aprobado, abre la bóveda pero
  **no** da permiso a esa credencial: deja correr exactamente **un** uso de los que esperaban esa aprobación (si
  varios se unieron a la misma, el primero); a los demás se les dice que vuelvan a intentar, y cada uno pedirá su
  propia `uso`. El teléfono muestra el texto de siempre para ese desbloqueo («Abrir la bóveda y permitir usar
  «alias»»), aunque con esta regla la aprobación da un solo uso y ningún permiso: el `detalle` de `desbloquear`
  no lleva la política y la app no la conoce.
- Sin teléfono emparejado el uso se rechaza. No se puede **activar** sin un teléfono emparejado. Si después se
  quita el último teléfono, `santo olvidar` avisa antes qué credenciales con «pedir siempre» quedarán sin poder
  usarse y pide confirmación; con la bóveda bloqueada no puede comprobarlo, lo dice y pregunta igual (no se
  niega: un teléfono perdido se tiene que poder quitar sin abrir antes la bóveda). El aviso y la pregunta los hace
  la línea de comandos; el agente no se niega a olvidar, pero al quitar el último teléfono devuelve la lista de
  esas credenciales (`sinUso`), que la línea de comandos vuelve a mostrar.

### 18.7 Quién cambia una política

Solo la persona **aprueba** un cambio, y vale igual para apretar que para aflojar. **Pedirlo** lo puede cualquier
proceso del usuario de la cuenta, también la IA (el socket no sabe quién llama): la solicitud al teléfono va
siempre rotulada como pedida desde la terminal (`cli@<máquina>`). Lo que protege es que la persona ve en el
teléfono la política de antes y la que queda, y la aprueba. Pedido por el socket del agente:

```
{"op": "politica", "alias", "cambio": {"horario"?: Horario | null, "tope"?: número | null, "siempre"?: bool} | {"quitar": true}, "frase"?}
```

- En `cambio`, un campo ausente deja esa regla como estaba, `null` (o `siempre: false`) la quita, y
  `{"quitar": true}` va solo y las quita todas. La política que resulta se valida como en §18.1.
- La bóveda debe estar **abierta**, también con la frase. Se rechaza si la credencial no existe, si es `web` o
  `programa`, si la política no cambiaría, o si el cambio activa «pedir siempre» sin un teléfono emparejado.
- **Con `frase`**: se comprueba la frase y se guarda (registro: `uso: "politica"`, `resultado: "ok"`).
- **Sin `frase`**: exige un teléfono emparejado. Si la credencial tiene horario y la hora del agente cae fuera
  de la franja, **no se pide nada al teléfono**: el horario es un muro también para cambiarlo. Se responde una
  falla con `motivo: "horario"` y `santo politica` pide entonces la frase en la terminal; con la frase el cambio
  se hace como siempre. Dentro de la franja (o sin horario), manda una solicitud `politica` con el antes y el después
  (§18.8); quien pide espera hasta 5 minutos, y la solicitud se cancela si se va o si la bóveda se bloquea. Al aprobarse, el agente vuelve a leer
  la bóveda del disco y aplica el cambio solo si la política guardada sigue siendo la de «antes»: si otro cambio
  llegó mientras tanto, no la pisa («cambió mientras tanto; vuelve a intentar»). Lo que se aprueba es pasar de
  esa política a esa otra.
- Tras cada cambio se reescribe la copia de los horarios y se cortan los usos en curso que queden fuera de la
  franja nueva. Un cambio que deja puesta «pedir siempre» borra además el permiso de la credencial (§18.6).
- Las herramientas para la IA (MCP) no tienen ninguna operación para cambiar políticas. Sus mensajes de error
  dicen qué regla frenó el uso, y la descripción del servidor MCP le pide a la IA que avise a la persona en vez
  de reintentar.
- `lista` agrega a cada credencial `politica` (el objeto, o `null`), y `estado` la agrega a cada permiso. El
  mensaje `estado` que va al teléfono (§11.8) no cambia: no lleva la política.

### 18.8 Valores nuevos del tipo de solicitud y del registro

El campo `tipo` de §11.5 admite además:

| `tipo` | `detalle` (exactamente estas llaves) | Al aceptar |
|---|---|---|
| `politica` | `{"alias", "antes": <política>, "despues": <política>}` | guarda `despues` si la de la bóveda sigue siendo `antes` (§18.7) |
| `tope` | `{"alias", "tipo", "destino", "tope", "usos"}` | tanda nueva, si el permiso sigue vigente (§18.5) |
| `uso` | `{"alias", "tipo", "destino"}` | nada se guarda; corre el uso que la pidió, si sigue esperando (§18.6) |

`antes` y `despues` son políticas de §18.1 (`{}` es «sin política»); `tipo` y `destino` son los de `permiso`,
salvo que en `tope` y `uso` el agente recorta `destino` a 256 caracteres (largo de JavaScript, terminando en «…»),
que es lo que acepta la app de referencia para esos dos tipos; en `permiso` y los demás lo recorta a 512. `tope`
es el de la credencial y `usos` los contados en la última hora (como mucho 1000). Un teléfono con la app de
esta versión que reciba otras llaves, o valores fuera de rango, la muestra como solicitud que no entiende y no
deja aprobarla. Una app **anterior** a esta sección descarta en silencio estos tres tipos (no los muestra, ni
como «no entendida»): la solicitud vence sin que la persona la vea. Por eso la app se publica antes que el
agente. Las tres usan `pk_efimera` vacía y la misma vigencia de 5 minutos en el cable.

Registro (§11.7, §15.5):

- `resultado: "horario"`: un uso (o un `generar`) rechazado por estar fuera de la franja.
- `resultado: "tope"`: un uso frenado por el tope que no llegó a correr (rechazado en el teléfono, sin teléfono,
  quien pidió se fue o la tanda se llenó antes).
- La respuesta del teléfono queda como en las demás solicitudes, con `uso` igual al `tipo` (`politica`, `tope` o
  `uso`) y `resultado` `aprobada`, `rechazada`, `vencida` o `pausa`. Un cambio con la frase deja
  `uso: "politica"`, `resultado: "ok"`.
- Una solicitud `uso` sin respuesta termina, en el caso común, como fila `uso: "cancelada"`,
  `resultado: "rechazado"`, y no como `vencida`: la espera de 60 s de quien la pidió termina antes que la
  revisión que la da por vencida, y al irse quien pidió la solicitud se cancela.

### 18.9 Lo que no cubre

- **Dentro del horario y por debajo del tope**, cualquier cosa que corra con el usuario de la cuenta (la IA, un
  sitio comprometido, otro programa) sigue pudiendo usar la credencial mientras haya permiso, como en §11. Las
  reglas valen para todo uso de la credencial: el agente no puede saber de verdad quién pide (el origen lo
  declara quien llama).
- **El tope avisa, no impide**: si la persona aprueba la tanda nueva, se usa otra vez hasta el tope. Sirve para
  enterarse de un uso anormal, no para frenarlo sin la persona.
- **La hora la da el reloj del servidor**, y root puede cambiarlo; root (y el usuario del agente) también puede
  escribir la copia de los horarios o reiniciar el servicio, que borra la cuenta del tope.
- «Pedir siempre» muestra en el teléfono la credencial, el tipo y el destino, no el comando ni la consulta que
  va a correr: la persona aprueba **un** uso de esa credencial, no su contenido.
- La copia de los horarios no es secreta para el usuario del agente ni para root: dice qué alias tienen horario
  y cuál.
- **Cualquier proceso de la cuenta puede ocupar los turnos.** Una solicitud por credencial cada 20 s y como
  mucho 3 pendientes (§11.7) valen para todos: un proceso de la cuenta puede pedir a cada rato y dejar sin turno
  a la persona. Con «pedir siempre» eso puede impedir a la persona su propio uso de esa credencial mientras
  dure. Se nota en el teléfono (solicitudes que no pidió) y en `santo registro`.
- **La ventana del tope usa el reloj de pared del servidor** (la hora absoluta; la zona horaria del servicio
  solo cuenta para el horario): un salto del reloj hacia adelante de una hora o más vacía la cuenta, y root puede
  provocarlo. La cuenta vive en memoria: reiniciar el servicio la borra; bloquear y desbloquear no.

## 19. Archivos adjuntos

Un enlace (§4, §14) puede llevar **un** archivo. El secreto `m` pasa a ser un **sobre** pequeño con la llave del
archivo, y el archivo va cifrado aparte, en trozos que S guarda y entrega solo a quien fue aprobado. Un enlace de
solo texto se comporta exactamente como antes.

### 19.1 Alcance

- **§1 a §10 no cambian**, ni los siete mensajes de §6, ni los modelos de ProVerif. Para el protocolo, el sobre es un
  `m` como cualquier otro: cumple el largo de §4, se cifra en `c`, y la aprobación firma `SHA-256(nonce || c)`. La
  llave del archivo (`k_archivo`) y el SHA-256 del archivo van **dentro de `m`**, así que P1 a P3 (§8) los cubren:
  quien no fue aprobado no tiene la llave, y quien fue aprobado sabe exactamente qué archivo mandó E.
- Lo que esos modelos no cubren es el cifrado por trozos (19.4), que se apoya en `k_archivo` y en la AEAD. Es un
  punto señalado para el auditor externo (19.10).
- Etiqueta de dominio nueva, distinta de las anteriores: `SyS v1 archivo` (`ETIQUETA_ARCHIVO`), prefijo del `aad` de
  cada trozo.
- La aprobación por un respaldo (§17) sirve igual: el archivo cuelga del enlace, no de quien aprueba.
- Si S no ofrece archivos, las rutas de esta sección no existen (404 sin `codigo`). Cuando los ofrece,
  `GET /api/salud` trae `"archivos": true`.
- Una página de R anterior a esta sección no entiende el sobre: no es UTF-8 válido, así que falla sin mostrar nada.

### 19.2 El sobre

```
sobre = 0xFF || uint8(version) || k_archivo(32) || hash(32) || uint64_be(tamano)
        || uint8(largo) || nombre || uint8(largo) || tipo || uint16_be(largo) || nota
```

| Campo | Bytes | Regla |
|---|---|---|
| marca | 1 | `0xFF`, que nunca aparece en un UTF-8 válido: un `m` que no empieza así es texto |
| `version` | 1 | `1` |
| `k_archivo` | 32 | al azar, una por archivo |
| `hash` | 32 | SHA-256 del archivo en claro, sin relleno |
| `tamano` | 8 | largo real, de 1 a 2^40 bytes |
| `nombre` | 1 + 1 a 255 | UTF-8, obligatorio (`MAX_NOMBRE`) |
| `tipo` | 1 + 0 a 127 | UTF-8, el que declara E (`MAX_TIPO`) |
| `nota` | 2 + 0 a 4096 | UTF-8 (`MAX_NOTA_SOBRE`) |

Los largos son en bytes. El sobre mide 78 bytes más los tres textos: 4556 como mucho. El transporte admite menos que
2^40: el índice de un trozo tiene hasta 6 cifras (19.5), así que un archivo no pasa de 10^6 trozos (unos 244 GiB).

- **Un archivo vacío no se puede adjuntar.**
- La lectura es estricta: R DEBE rechazar otra `version`, un largo fuera de rango, un texto que no es UTF-8 válido, un
  sobre cortado o con bytes de sobra. Un `m` que empieza por `0xFF` y no es un sobre válido es un fallo, nunca texto.

### 19.3 Escalones

Antes de cifrar, E rellena el archivo con ceros al final hasta su **escalón** (`tamanoRelleno`), para que S no vea el
tamaño exacto:

- hasta 1 MiB (1 048 576 bytes): la menor potencia de dos que lo contiene, desde 1024;
- de ahí en adelante: el siguiente múltiplo de 1 MiB.

El tamaño real solo va en el sobre.

### 19.4 Cifrado por trozos

El archivo relleno se parte en trozos de `TROZO` = 262 144 bytes (256 KiB). Todos miden eso, salvo el único trozo de un
archivo cuyo escalón es menor. Con `total = ceil(relleno / TROZO)` e `indice` de 0 a `total - 1`:

```
nonce = 0x00 * 19 || uint32_be(indice) || uint8(ultimo)                 (24 bytes; ultimo = 1 si indice = total - 1, si no 0)
aad   = "SyS v1 archivo" || id                                         (id: los 16 bytes del enlace)
trozo = XChaCha20-Poly1305.Seal(k_archivo, nonce, claro, aad)          (|claro| + 16 bytes; 262 160 el trozo entero)
```

- **El nonce es determinista.** Es seguro porque `k_archivo` es al azar y sirve para **un solo archivo**: ningún nonce
  se repite con dos contenidos. Volver a cifrar un trozo da los mismos bytes, y por eso una subida se puede retomar.
  E NO DEBE usar la misma `k_archivo` con otro contenido: si el archivo cambió, hace falta otra llave (y otro enlace).
- El índice y la marca de último van en el nonce y el `id` en el `aad`: un trozo alterado, cambiado de sitio,
  repetido en otro lugar, de otro enlace, o un final cortado no descifran.
- R DEBE calcular `total` y el largo de cada trozo a partir del `tamano` del sobre, nunca de lo que diga S; descifrar
  cada trozo con su índice; y comprobar al final que el relleno son ceros y que el SHA-256 del contenido, ya sin
  relleno, es el del sobre. Ante cualquier fallo NO DEBE entregar nada, tampoco lo ya descifrado.

### 19.5 Rutas de E

Todas firmadas con `IK_E` (14.2). Valen las convenciones de 14.1, salvo que el cuerpo de un trozo son sus bytes
cifrados tal cual, no JSON. `<n>` es el índice en decimal, sin ceros a la izquierda y de hasta 6 cifras (con otra
forma, 404).

| Método y ruta | Cuerpo | Respuesta |
|---|---|---|
| `GET /api/enlaces/emisor/<ik_e>/archivos` | — | `200 {version, tope, con_plan}` |
| `POST /api/enlaces/<id>/archivo` | `{version, id, trozos, bytes}` | `201 {version, id}` |
| `PUT /api/enlaces/<id>/archivo/<n>` | el trozo cifrado | `200 {version, id, faltan}` |
| `GET /api/enlaces/<id>/archivo` | — | `200 {version, id, trozos, bytes, completo, tiene}` |

Errores nuevos, además de los de 14.1:

| `codigo` | Estado | Cuándo |
|---|---|---|
| `lleno` | 507 | S no tiene espacio: su tope total de archivos, o el disco al escribir un trozo |
| `vetado` | 403 | el operador vetó a ese emisor, su red o su cuenta (19.8) |

- **Sin firma válida, `vencida`** en las cuatro. En las de `<id>` es la regla de 14.1; en la del tope es una excepción:
  las demás rutas `emisor/<ik_e>` responden `firma` (14.1, 14.2). En esa misma ruta un `<ik_e>` mal formado es
  `invalido`, y S no recuerda la firma (la acepta repetida dentro de la ventana): de un emisor que no conoce no guarda
  nada.
- **Tope.** `tope` son los bytes que puede medir el archivo **con su relleno**; `con_plan` dice si lo concedió una
  extensión (19.7).
- **Declarar.** Solo sobre una invitación viva, sin solicitud abierta y sin archivo ya declarado; si no, `orden`.
  `bytes` son los cifrados: `relleno + 16 * trozos`. Si esas medidas no salen de ningún archivo según 19.3 y 19.4,
  `invalido`. Pasado un tope, `limite` o `lleno` (19.7).
- **Subir.** En cualquier orden. Sin archivo declarado, o si S ya no tiene `c`, `orden`. Un cuerpo de más de 262 160
  bytes es `grande`. Repetir un trozo igual al guardado da `200` sin cambiar nada. Con la subida ya completa, cualquier
  otro es `orden`, también si no mide lo que le toca o su índice no existe; mientras falte alguno, esos dos son
  `invalido`, y uno distinto del guardado lo reemplaza. `faltan` es cuántos quedan: con `0`, el archivo está
  **completo**.
- **Consultar.** `tiene` es la lista de índices guardados. Sin archivo declarado, `vencida`.
- Las firmas de los trozos tienen su propia memoria de repetidas (14.2), de 2048 por `IK_E`
  (`MAX_USADAS_POR_BUZON`), aparte de la de sus demás peticiones: una subida grande no le impide a E aprobar o
  cancelar. Con una memoria llena, S responde como a una firma que no vale, hasta que las recordadas caducan.
- En el estado de E (14.3), el elemento de una invitación con archivo lleva además
  `archivo: { trozos, bytes, completo }`.

**Mientras el archivo no está completo, el enlace no existe para R**: `GET /api/enlaces/<id>` y la `solicitud`
responden `vencida`, igual que a un `id` inexistente.

E DEBE seguir este orden: `registro`, declarar, subir los trozos. NO DEBE mostrar ni compartir el enlace hasta que S
confirme que está completo (`faltan: 0`, o `completo: true`): entre el `registro` y la declaración S lo sirve como uno
de texto. Si la subida no termina, E DEBE cancelar el enlace (`DELETE`, 14.3).

*Decisión de esta app, no del protocolo:* consulta el tope antes de cifrar; si un trozo falla por la red o con un 5xx,
408 o 429, pregunta cuáles llegaron y sigue desde ahí; se rinde tras cinco intentos seguidos de retomarla sin que
llegue ningún trozo nuevo y entonces cancela. No guarda copia del archivo: si se cierra a medias, el enlace queda como
«Subida incompleta» y solo se puede cancelar.

### 19.6 Rutas de R

Sin firma, con el testigo de su solicitud (14.2).

| Método y ruta | Cuerpo | Respuesta |
|---|---|---|
| `GET /api/enlaces/<id>/solicitud/<testigo>/archivo/<n>` | — | `200` con el trozo cifrado |
| `POST /api/enlaces/<id>/solicitud/<testigo>/denuncia` | `{version, id, motivo?}` | `204` (19.8) |

- **Los trozos solo se sirven tras la aprobación.** Con la solicitud abierta y sin aprobar, `orden`; con un testigo
  que no es el de la solicitud abierta, después del acuse, con el enlace vencido o si el trozo no está, `vencida`. Quien
  solo tiene el enlace no baja ningún trozo, ni siquiera cifrado; el sobre cifrado (`c`) sí se puede pedir, como en 14.4.
- El trozo va como `application/octet-stream`, con `Content-Disposition: attachment`, `Cache-Control: no-store` y
  `X-Content-Type-Options: nosniff`.
- **Orden de R**: abrir `m` como en §5, leer el sobre, bajar y verificar todos los trozos (19.4) y **solo entonces**
  mandar el `acuse`. Con el acuse S borra `c`, `nonce`, la entrega y los trozos: uno anterior perdería el archivo.
- **Cada trozo se sirve hasta 8 veces** (`DESCARGAS_POR_TROZO`), hasta el acuse y mientras el enlace no venza; después,
  `vencida`. R puede repetir un trozo que se cortó, pero una implementación conforme NO DEBE necesitar más de 8
  descargas de un mismo trozo. S cuenta cada trozo por separado y cuenta la respuesta aunque no llegue entera. La
  cuenta está solo en memoria: S la olvida al reiniciar, y también cuando borra los trozos (19.7).
- `nombre`, `tipo` y `nota` los escribe E: R DEBE tratarlos como texto no confiable. La página NO DEBE abrir, mostrar ni
  ejecutar el archivo en su origen: lo entrega como descarga, de tipo `application/octet-stream` y con el nombre
  saneado, sin rutas ni caracteres de control o de dirección del texto (en esta app, `nombreSeguro`).

### 19.7 Reglas y topes de S

**Topes por omisión** (`TOPES_ARCHIVOS`; el operador los cambia con un JSON, `RELEVO_TOPES_ARCHIVOS`):

| Clave | Valor | Qué limita | Al pasarlo |
|---|---|---|---|
| `archivo` | 1 048 576 | bytes con relleno de un archivo | `limite` |
| `vivosPorEmisor` | 8 388 608 | bytes cifrados vivos por `IK_E` | `limite` |
| `vivosPorIp` | 8 388 608 | bytes cifrados vivos por la IP que los declaró | `limite` |
| `porIpHora` | 10 | archivos declarados por hora y por IP | `limite` |
| `totalSinCuenta` | 1 073 741 824 | bytes cifrados vivos de todos los que van sin cuenta | `limite` |
| `total` | 5 368 709 120 | bytes cifrados vivos de todos | `lleno` |
| `incompletaMs` | 3 600 000 | plazo de una subida desde que se declara | se borra el enlace |

- Un archivo está vivo mientras S tenga `c` y el enlace no venza, haya terminado de subir o no; cuenta desde que se
  declara, por los bytes declarados. Son bytes **cifrados**: de archivos de 1 MiB exacto caben siete en 8 MiB, no ocho.
- Salvo `total` e `incompletaMs`, los topes son solo para los archivos **sin cuenta**. Los que van a cargo de la cuenta de una
  extensión cuentan contra el cupo de esa cuenta y contra `total`, y nada más.
- Una IPv6 cuenta por su /64 (14.6). Solo gasta el tope por hora una declaración aceptada.
- Con el tope total alcanzado, S rechaza archivos nuevos; los enlaces de texto siguen igual.

**Punto de extensión.** Una extensión del relevo puede ofrecer `planArchivos(ikE, usado)`, que responde en el momento
`{ tope, cuenta, cupo }` o `null`: el tope de un archivo con su relleno, la cuenta a la que se carga y los bytes
cifrados vivos que admite esa cuenta. `usado(cuenta)` dice cuántos lleva. Vale la primera que conceda un plan; si
ninguna lo hace, falla o responde algo sin esa forma, rigen los topes sin cuenta. Los números los pone la extensión;
este documento no fija ninguno.

**Regla dura:** el plan solo decide **al declarar** el archivo (y se consulta para informar el tope, 19.5). Un pase que
vence después nunca impide terminar de subir, servir ni borrar lo que ya se declaró.

**Cuándo se borran los trozos.** Con el enlace: acuse, cancelación de E, quinto fallo, vencimiento, subida incompleta
que pasó su plazo (S borra el enlace entero, en su purga de cada minuto) u orden del operador (19.8). S guarda primero
el cambio en su archivo de enlaces y borra los trozos después: un corte en medio deja trozos huérfanos, nunca un enlace
que promete trozos que S ya borró.

**Al arrancar**, S cuadra los trozos con su archivo de enlaces, por presencia y largo (el contenido lo comprueba R):

- un archivo completo al que le falta un trozo, o que tiene uno de otro largo, ya no se puede entregar: el enlace queda
  `destruida`;
- una subida incompleta que tiene todos sus trozos pasa a completa; uno de otro largo se borra, para que E lo repita;
- los trozos que no son de ningún enlace vivo se borran. **Excepción:** mientras exista, junto al archivo de enlaces,
  uno dañado que S apartó (`<enlaces>.malo-*`), no se borran, para que restaurarlo los recupere. Ocupan disco sin contar
  en `total` hasta que el operador restaure o retire ese archivo y S vuelva a arrancar.

**Disco lleno.** Si un trozo no se puede escribir, `lleno`; el que hubiera antes sigue igual. El archivo de enlaces se
reemplaza entero o no se toca: una escritura a medias nunca lo sustituye. Los enlaces de texto siguen funcionando
mientras ese archivo, que es pequeño, se pueda reescribir; si ni eso cabe, ningún cambio de ningún enlace entra (500) y
lo guardado queda como estaba.

### 19.8 Denuncias y vetos

**Quién denuncia.** Solo quien fue aprobado, con el testigo de esa solicitud, y solo un enlace con archivo; en
cualquier otro caso, `vencida`. Puede hacerlo desde la aprobación y hasta 24 h después del acuse, **aunque E cancele el
enlace o venza entre tanto**: al quitar un enlace aprobado que llevaba archivo, S conserva un **rastro** mínimo (`id`,
testigo de la solicitud aprobada, `IK_E`, cuenta, marca de red, si ya se denunció y hasta cuándo vale). El rastro dura
hasta 24 h después del acuse o, si no hubo acuse, hasta 24 h después de quitarse el enlace. No cuenta en ningún tope ni
se le muestra a nadie.

**Qué pasa.** S anota la denuncia y responde `204`; no borra ni bloquea nada, ni le avisa a E. `motivo` es opcional,
de hasta 500 caracteres (largo de JavaScript); S le quita los de control, los saltos de línea y los que incrustan,
fuerzan o aíslan la dirección del texto (U+202A a U+202E y U+2066 a U+2069), no las marcas sueltas (U+200E, U+200F,
U+061C). Repetirla da `204` sin anotar otra. Tope: 5 por hora y por IP (`limite`).

**Qué se guarda.** `denuncias.json`, junto al archivo de enlaces: número, `id`, `IK_E`, cuenta, marca de red de quien
declaró el archivo, hora y motivo, durante **90 días**. Los números no se repiten. Caben 10 000 (`MAX_DENUNCIAS`): con el
registro lleno, S responde `204` igual y no guarda la nueva. El diario del servicio anota el número y el `id`. Si
`denuncias.json` está dañado al arrancar, S lo aparta como `denuncias.json.malo-*` y empieza otro: el apartado no se
purga, y lo que contiene dura más de 90 días, hasta que el operador lo retire. Si es el disco el que no deja leerlo
(o, dañado, no se puede apartar), S arranca igual y no toca ese archivo: hasta que reinicie y pueda leerlo, responde
`204` a las denuncias y no las guarda, ni purga las que haya.

**Vetos.** Los pone el operador con `relevo/bin/archivos.mjs`, que los escribe en `vetos.json`; el relevo solo lee ese
archivo, y lo relee cuando cambia (al declarar un archivo y en cada purga). Las órdenes son `denuncias`,
`vetar emisor <n>`, `vetar equipo <cuenta>`, `quitar-veto llave|red|equipo <valor>`, `borrar <id>` y `vetos`.

- `vetar emisor` veta la llave de esa denuncia, sin vencimiento, y su red por **30 días**; `vetar equipo`, la cuenta,
  sin vencimiento. Un veto solo impide **declarar** archivos: no toca los enlaces de texto ni lo ya declarado. El de red
  alcanza a todos los que declaren desde ella, tengan plan o no.
- `borrar` destruye el enlace y su archivo en la purga siguiente (hasta un minuto), solo si lleva un archivo que sigue
  vivo (19.7). Con un enlace de texto, uno ya usado o uno que no existe no hace nada.
- Un `vetos.json` dañado se ignora entero: no veta a nadie. Si es el disco el que no deja leerlo, siguen los vetos de
  antes y S reintenta.

### 19.9 Lo que S ve de más

Además de lo de 14.7, de un enlace con archivo S ve:

- que lo lleva, su escalón (y con él, cuántos trozos y bytes cifrados), a qué cuenta se carga, y las horas en que se
  declara, sube y baja cada trozo;
- **la suma de los largos del nombre, el tipo y la nota**: el sobre no se rellena, y el largo de `m` se ve exacto (§9);
- si alguien lo denunció, y el motivo.

No ve el contenido, el nombre, el tipo, la nota ni el tamaño exacto.

**La marca de red.** Es un cambio respecto de 14.7. S guarda con el archivo la marca (el mismo resumen con sal) de la IP
que lo **declaró**, y esa no se borra con `c`: se conserva en la invitación hasta que vence o E la cancela; en el rastro,
si lo hay, hasta 24 h (19.8); y en una denuncia, 90 días. Un veto de red la guarda mientras dura, y hasta la siguiente orden que cambie los vetos.

### 19.10 Lo que no cubre

- **S no revisa el archivo.** No puede: no lo ve. Que sea exactamente el que mandó E no dice que sea seguro abrirlo.
- **Quien lo abre puede guardarlo** y reenviarlo, como cualquier secreto (§9).
- **El testigo aprobado sirve para bajar los trozos a quien lo tenga**, sin más prueba: hasta 8 descargas de cada uno
  (19.6; un reinicio de S pone la cuenta en cero), mientras no haya acuse ni venza el enlace. Quien envía y aprueba su
  propio enlace puede repartir así bytes cualesquiera desde el dominio de S, dentro de esas 8 veces y de los topes de
  19.7.
- **La descarga a medias.** Hay una sola aprobación por enlace y la llave de R vive solo en su página: si la página se
  cierra antes del acuse, ese enlace ya no sirve y E tiene que enviar otro. También la corta el vencimiento, o que E
  cancele.
- **La memoria del navegador.** La página de R arma el archivo entero en memoria antes de ofrecerlo; uno grande puede no
  caber en un teléfono.
- **Cerrar la app de E a media subida.** No se retoma: hay que cancelar y empezar de nuevo.
- **E puede cancelar después de la entrega.** No le quita el archivo a R, y la denuncia sigue valiendo su plazo (19.8).
- **Un enlace aprobado y sin acuse que destruye el operador (`borrar`) o el cuadre del arranque** no deja rastro: R ya
  no puede denunciarlo.
- **Un disco lleno del todo no se libera solo.** Borrar trozos exige antes reescribir el archivo de enlaces; hasta que
  se haga lugar por otro lado, S no borra nada.
- **Si el archivo de enlaces se aparta por dañado, cambia la sal** de las marcas de red: los vetos de red anteriores
  dejan de coincidir. Los de llave y de cuenta siguen valiendo.
- **El veto de una llave se esquiva** creando otra identidad en el navegador, y el de red, cambiando de red. Por eso el
  tope sin cuenta es pequeño.
- **Topes, vetos, denuncias y borrado los cumple S**, que es el atacante del modelo: un S malicioso puede guardar los
  trozos cifrados, no entregarlos o callar una denuncia. No puede leerlos ni cambiarlos sin que R lo note, con la
  salvedad de 14.7 sobre la página que sirve.
- **El cifrado por trozos no está en el modelo formal.** Queda señalado para el auditor externo: el nonce determinista,
  la unión con el `id` y el orden de las comprobaciones de R.

### 19.11 Vectores

`protocolo/vectores-archivo.json` trae tres casos, de 10, 300 000 y 1 048 577 bytes (1, 2 y 8 trozos): el sobre
completo, el escalón y, de cada trozo, `nonce`, `aad` y el SHA-256 del cifrado; el primero trae además el cifrado
entero. Una implementación conforme DEBE reproducirlos byte a byte. El azar es el flujo de §10, con una semilla por
caso y este orden de extracción: `id` (16), `k_archivo` (32) y el contenido (`tamano` bytes).

Los escribe `nucleo/scripts/vectores-archivo.mjs`. `python3 protocolo/verificar-vectores-archivo.py` los rehace con
otra implementación (PyNaCl), sin usar código de este repositorio, y compara campo por campo.
