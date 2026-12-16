# Modelo formal en ProVerif: «apertura aprobada» v1

Modelo del protocolo de `protocolo/ESPECIFICACION.md` (§4–§8) para el verificador
[ProVerif](https://bblanche.gitlabpages.inria.fr/proverif/) 2.05.

| Archivo | Qué es |
|---|---|
| `apertura-aprobada.pv` | El protocolo. Comprueba P1/P3 (secreto de `m`) y P2 (aprobación exacta). |
| `apertura-aprobada-sin-codigo.pv` | Control de sanidad: el mismo modelo, pero E aprueba **sin** la llamada de voz. El atacante debe ganar. |

## Cómo correrlo

```sh
proverif protocolo/proverif/apertura-aprobada.pv | grep RESULT
proverif protocolo/proverif/apertura-aprobada-sin-codigo.pv | grep RESULT
```

Resultado esperado del modelo principal (todas las líneas terminan en `is true.`):

```
RESULT not attacker(m_secreto[]) is true.
RESULT event(ReceptorAcepta(x)) ==> event(EmisorAprueba(x)) is true.
RESULT event(ReceptorAceptaCompleto(i,k,x,hc_2)) ==> event(EmisorApruebaCompleto(i,k,x,hc_2)) is true.
RESULT inj-event(ReceptorAcepta(x)) ==> inj-event(EmisorAprueba(x)) is true.
```

Resultado esperado de la variante sin código: `RESULT not attacker(m_secreto[]) is false.` Si diera `true`,
el modelo principal no estaría probando nada. La traza que imprime ProVerif es el ataque esperado: el
atacante toma `k_enlace` del enlace filtrado, manda su propio compromiso y su propio `pk_R`, E lo aprueba
y le cifra `k_aprob`; con las dos mitades deriva `K` y abre `c`.

Control de alcance (que una corrida honesta llega al final y las consultas no son vacías):

```sh
sed 's/^query attacker(m_secreto)\./query x:pkey; event(ReceptorAcepta(x)).\nquery x:pkey; event(EmisorAprueba(x))./' \
  protocolo/proverif/apertura-aprobada.pv > /tmp/alcance.pv && proverif /tmp/alcance.pv | grep RESULT
```

Debe dar `RESULT not event(ReceptorAcepta(x)) is false.` y `RESULT not event(EmisorAprueba(x)) is false.`
(con «A trace has been found»): R sí puede abrir cuando E lo aprueba.

### Instalación (sin root)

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

## Qué modela

- **Atacante**: el canal público `c` es la red y el servidor S. Recibe el `registro`, retransmite, altera,
  repite o inventa cualquier mensaje. Además recibe el **enlace completo** (`id`, `k_enlace`, `huella`):
  el grupo donde se mandó el enlace se filtró.
- **Llamada de voz**: canal privado `voz` de R hacia E, que el atacante no lee ni escribe (§2). Lleva el
  código, modelado como el hash completo `h_codigo(id, IK_E, pk_R, n_E, n_R)`.
- **Enlace para el R honesto**: canal privado `enlace_r`. R recibe el enlace auténtico (§9: la confianza
  inicial en el enlace queda fuera).
- **E**: una identidad `IK_E`, un número ilimitado de invitaciones (todas con el mismo `m_secreto`) y, por
  invitación, un número ilimitado de solicitudes. Por cada una: recibe `C`, recién entonces elige `n_E`,
  verifica `C` contra `pk_R, n_R`, recibe el código por `voz`, lo compara y solo entonces firma `A` y cifra
  `k_aprob` con HPKE bajo `pk_R`.
- **R**: un número ilimitado de sesiones. Verifica la huella antes de mostrar el código, hace el compromiso,
  dicta el código, verifica la firma sobre `A` (que reconstruye con su `pk_R` y `H(nonce || c)` del registro
  recibido), abre `k_aprob`, deriva `K` y descifra con la cabecera como `aad`.
- **Consultas**: P1 y P3 con `query attacker(m_secreto)`. P3 (S sin el enlace) queda cubierta porque el
  atacante del modelo es más fuerte: tiene el enlace. P2 en tres formas: la del plan (`pk_R`), la de la
  especificación con todos los valores (`id`, `IK_E`, `pk_R`, `H(nonce || c)`) y una inyectiva.

## Qué abstrae

- **El código de 4 dígitos se modela como canal perfecto.** En el modelo, el código es el hash entero y
  no hay colisiones: el atacante no puede acertarlo. La probabilidad real de 1/10 000 por intento la
  cubren el compromiso previo (el atacante no puede elegir `pk_R` después de ver `n_E`) y el tope de 5
  intentos de E, no ProVerif. Por eso el compromiso no es lo que sostiene el resultado del modelo:
  con el código perfecto, el resultado se mantendría aun sin él.
- **Tope de 5 fallos, una solicitud activa, vencimientos y borrado de `k_aprob`**: no se modelan. E acepta
  solicitudes sin límite, lo que le da más poder al atacante; el resultado vale igual con el tope.
  `vence` es un valor público por invitación, sin reloj.
- **Primitivas ideales** (modelo simbólico de Dolev-Yao): hashes sin colisiones ni preimágenes, AEAD,
  HPKE y firma perfectos. Cada etiqueta de dominio de los hashes es una función distinta
  (`h_compromiso`, `h_codigo`, `huella`, `h_cifrado`); `HKDF` es la función `hkdf_secreto`. La firma no
  oculta el mensaje. HPKE junta `enc` y `ct` en un solo término. La huella truncada a 16 bytes se modela
  como un hash de `IK_E`.
- **Codificación**: los mensajes llevan una constante de tipo (`t_solicitud`, `t_reto`, ...) que representa
  los nombres de campo del JSON de §6. Los tamaños, base64url y la verificación estricta de Ed25519 quedan
  fuera del modelo.
- **Longitud de `m`**: el modelo simbólico no ve longitudes (§9 ya declara que se revela).
- **Dispositivos tomados y llamada comprometida** (§9): fuera del modelo, por supuesto.
