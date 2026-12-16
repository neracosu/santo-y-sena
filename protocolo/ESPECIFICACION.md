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
| Firma | Ed25519 (RFC 8032) |
| Hash | SHA-256 |
| Derivación | HKDF-SHA256 (RFC 5869) |
| AEAD del secreto | XChaCha20-Poly1305, nonce de 24 bytes |
| Entrega de `k_aprob` | HPKE (RFC 9180), modo base, DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20-Poly1305 |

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
| `huella` | 8 | primeros 8 bytes de `SHA-256(IK_E)`; en texto: 11 caracteres |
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

1. E elige `id` (16 bytes) y `k_enlace`, `k_aprob` (32 bytes cada uno), todos al azar e independientes.
2. `K = HKDF-SHA256(ikm = k_enlace || k_aprob, salt = id, info = "SyS v1 secreto", L = 32)`.
   `ikm` mide 64 bytes: primero `k_enlace`, después `k_aprob`.
3. `nonce` = 24 bytes al azar.
   `c = XChaCha20-Poly1305.Seal(K, nonce, m, aad = cabecera)` con `cabecera` de 3.2 (`version = 1`).
   `c` incluye la etiqueta de autenticación de 16 bytes al final.
4. E fija `creada` y `vence` (ver §7).
5. E sube a S el registro `{version, id, c, nonce, IK_E, creada, vence}`.
   `k_enlace` y `k_aprob` NO se suben nunca.
6. E conserva localmente `{id, k_aprob}`. `k_enlace` solo viaja en el enlace.
7. Enlace:

```
<base>/i/<id>#<b64url(k_enlace)>.<b64url(huella)>
```

con `id` en base64url (22 caracteres), `k_enlace` en base64url (43 caracteres) y `huella` en base64url
(11 caracteres). Todo lo que sigue a `#` es el fragmento: el navegador no lo envía al servidor. La página
servida NO DEBE enviar el fragmento a ningún origen (sin analíticas ni «referrer» con fragmento).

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

R revela `pk_R` y `n_R`. E recalcula `C` y verifica igualdad en tiempo constante. Si no coincide, E aborta
y cuenta un fallo (§7).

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

R y E se dictan el código por la llamada de voz. E teclea el código que le dice R. Si coincide con el suyo,
E continúa; si no, E rechaza (cuenta un fallo).

### Paso 5: aprobación de E

Solo si E escribió correctamente el código:

```
A      = cabecera || id || pk_R || SHA-256(c) || vence
         (49 + 16 + 32 + 32 + 8 = 137 bytes)
firma  = Ed25519.Sign(IK_E, "SyS v1 aprobacion" || A)
enc, ct = HPKE.SealBase(pkR = pk_R,
                        info = "SyS v1 entrega" || id,
                        aad  = A,
                        pt   = k_aprob)
```

`id` aparece dos veces en `A` (dentro de `cabecera` y suelto) a propósito: el formato es fijo y no hay
ambigüedad. `info` usa `id` crudo (16 bytes). E envía `{firma, enc, ct}` y `vence` a S, que los retransmite a R.
`enc` mide 32 bytes; `ct` mide 32 + 16 = 48 bytes.

### Paso 6: verificación y apertura de R

R, con el registro de S (`version, id, c, nonce, IK_E, vence`) y `{firma, enc, ct}`:

1. Comprueba `SHA-256(IK_E)[0..8] == huella` del enlace. Si falla, aborta.
2. Reconstruye `A` con SU `pk_R`, `SHA-256(c)` recibido y `vence`; verifica `firma` con `IK_E`
   sobre `"SyS v1 aprobacion" || A`. Si falla, aborta.
3. Comprueba que `vence` no ha pasado.
4. `k_aprob = HPKE.OpenBase(sk_R, enc, info = "SyS v1 entrega" || id, aad = A, ct)`. Si falla, aborta.
5. `K = HKDF-SHA256(ikm = k_enlace || k_aprob, salt = id, info = "SyS v1 secreto", L = 32)`.
6. `m = XChaCha20-Poly1305.Open(K, nonce, c, aad = cabecera)`. Si falla, aborta.
7. Envía un **acuse** a S, que lo reenvía a E y borra `c` (§7).

Ante cualquier aborto R NO DEBE mostrar contenido parcial.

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
| `aprobacion` | E → S → R | `version, id, firma, enc, ct` |
| `acuse` | R → S → E | `version, id` |

`creada` y `vence` van como enteros JSON (segundos Unix). S enlaza cada mensaje con su solicitud por `id`
y por el orden de los pasos; un mensaje fuera de orden se descarta.

## 7. Reglas del servidor y vencimientos

- **Una solicitud pendiente** por invitación. Una segunda solicitud mientras hay una pendiente se rechaza
  y a E se le avisa «posiblemente filtrada»: alguien más tiene el enlace.
- **5 fallos por invitación** (código mal tecleado, compromiso que no coincide, solicitud abandonada o
  rechazada) destruyen `c`: S borra el cifrado y la invitación queda inservible.
- **Vencimiento de la invitación**: 72 horas por defecto, máximo 7 días desde `creada`. `vence` es parte de
  `A`: S no puede alargarlo sin que la firma falle en R.
- **Vencimiento de la solicitud**: 24 horas desde el paso 1.
- **Al entregar** (recibir el `acuse`), S borra `c` y `nonce`. Pasado `vence`, también.
- S NO DEBE aceptar `registro` con `vence - creada` mayor a 7 días.

### Lo que el servidor ve (se declara)

IP y navegador de E y de R, las horas de cada paso, el número de intentos y fallos, y quién fue aprobado
(la identidad `IK_E` y el `pk_R` aprobado). No ve `m`, ni `k_enlace`, ni `k_aprob`, ni el código.
Ver DISENO §9.

## 8. Propiedades buscadas

- **P1 (secreto frente a S y a un enlace filtrado).** Un atacante que controla S y conoce el enlace
  completo, pero al que E no aprobó, no obtiene información sobre `m` más allá de su longitud
  aproximada. Razón: `K` exige `k_aprob`, que solo viaja cifrada bajo `pk_R` tras la aprobación de E.
- **P2 (aprobación exacta).** Si R acepta `m`, entonces E aprobó exactamente ese `pk_R` para ese `id`,
  ese `c` y ese `vence`. Razón: `firma` cubre `A` (con `pk_R`, `SHA-256(c)` y `vence`), HPKE liga `A`
  como `aad` y `id` en `info`, y la huella del enlace ancla `IK_E`. El compromiso `C` impide que un
  atacante en medio elija `pk_R` después de ver `n_E` para forzar un código que coincida.
- **P3 (S solo no obtiene `m`).** El servidor, sin el enlace ni la aprobación, no puede obtener `m`,
  ni siquiera ofreciendo versiones alteradas de `c`, `IK_E` o `pk_R`.

El compromiso hace que adivinar el código sea un intento de 1 entre 10 000 por solicitud, y las reglas de
§7 limitan los intentos a 5 por invitación.

## 9. Lo que NO cubre

- **Copia por el receptor legítimo.** Una vez R abre `m`, puede copiarlo, fotografiarlo o reenviarlo.
- **Dispositivo tomado.** Si el dispositivo de E (con `IK_E` y `k_aprob`) o el de R (en sesión) queda en
  manos del atacante, el protocolo no protege.
- **Metadatos.** S ve quién, cuándo, desde dónde y cuántas veces (§7). No hay anonimato.
- **Llamada de voz comprometida.** Si el atacante suplanta la voz de R ante E, E puede aprobar a un
  impostor. El protocolo supone que E reconoce a R.
- **Disponibilidad.** S puede negarse a servir, borrar o retrasar mensajes (denegación de servicio).
- **Longitud de `m`.** `c` revela aproximadamente cuánto mide `m`.
- **Confianza inicial en el enlace.** Si el enlace llega por un canal que el atacante reemplazó entero
  (enlace y huella), R verifica contra la huella equivocada. La huella protege contra un `IK_E`
  falso con enlace verdadero, no contra un enlace falso.
- **Colisión del código.** 4 dígitos dan 1/10 000 por intento; el `mod 10000` tiene un sesgo despreciable
  (menor a 0,0003 %) que se acepta.

## 10. Vectores de prueba

Las tareas posteriores (modelo y código) generan vectores deterministas a partir de entradas fijas y los
publican en `protocolo/vectores/`. Una implementación v1 conforme DEBE reproducirlos byte a byte.
