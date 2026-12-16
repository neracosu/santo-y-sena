# Modelo formal en ProVerif: «apertura aprobada» v1

Modelos del protocolo de `protocolo/ESPECIFICACION.md` (§4–§8) para el verificador
[ProVerif](https://bblanche.gitlabpages.inria.fr/proverif/) 2.05.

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
| `verificar.sh` | Corre todo y compara cada `RESULT` con lo esperado. | | |

## Cómo correrlo

```sh
protocolo/proverif/verificar.sh
```

Imprime `OK` o `FALLA` por archivo (con el `diff` de las líneas `RESULT`) y sale con `1` si algo difiere.
Todo junto tarda menos de 2 segundos. Un archivo suelto:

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
