# Prueba de punta a punta (teléfono simulado)

`test/telefono.test.ts` junta las piezas reales de la fase 1b en una sola prueba:

- el **agente** (`local/src`, en el mismo proceso, con su socket en un directorio temporal);
- el **relevo** (`relevo/src`) en `127.0.0.1` con un puerto al azar, sirviendo la **PWA construida** (`pwa/dist`);
- un **Chromium sin ventana** con un **autenticador WebAuthn virtual** (CDP) que hace de teléfono en
  `https://app.santoysena.app/app/`.

Los ejecutores del agente (ssh, mysql, http) son de mentira: anotan el uso y responden `hecho-<alias>`.
Los avisos push no se prueban (en la conexión se dice «Ahora no»); la PWA sondea su buzón mientras está a la vista.

## Cómo correrla

```
cd pwa && node construir.mjs     # la prueba usa pwa/dist tal cual
cd ../e2e && npm install && npx vitest run
```

Necesita `openssl` y el Chromium de Playwright en
`~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome` (Chrome for Testing 153). Tarda alrededor de un minuto.

## Qué recorre

Las solicitudes se abren desde Inicio: cada una es una tarjeta con «Revisar y aprobar». Aprobar o decir «No fui yo»
termina en una pantalla de resultado que se queda hasta tocar «Listo», que lleva a Inicio.

1. **Conectar**: corre `santo emparejar` (la `principal()` de la CLI con una terminal de mentira),
   abre en Chromium el enlace que imprime, toca «Crear mi llave» (paso 1 de 4), lee el código de 6 dígitos de la
   página (paso 2) y lo escribe en la CLI. En el paso 4 dice «Ahora no» a los avisos y de «Listo. Este teléfono ya
   aprueba.» va al inicio (`terminarConexion`, en `test/comun.ts`). Comprueba la ranura `tel:<id>`, que la passkey
   del agente es la del autenticador virtual (residente, `rpId = app.santoysena.app`) y que el `#p=…` sale de la
   barra. Después, el atrás del navegador desde «Más», también tras recargar.
- **Vencida**: una solicitud que nace con el reloj del agente atrasado (le quedan unos 15 s) solo ofrece «Quitar de
  la lista»; quitada, no reaparece ni al recargar.
2. **Desbloquear**: con la bóveda bloqueada, `santo desbloquear` sin frase; la página aprueba con la huella.
3. **Permiso**: la IA usa `api` por el servidor MCP del agente; la página muestra «Dice ser la IA (…)» y el aviso de que el origen lo declara quien pide, y aprueba.
4. **Rechazo**: la IA usa `web`; la página toca «No fui yo» (sin tocar la passkey: el contador no sube).
5. **Revocar** el permiso de `api` desde «Abierto ahora», en Inicio; un uso nuevo de `api` vuelve a pedir aprobación,
   no corre mientras espera y, rechazado, falla.
6. **Bloquear** la bóveda desde la página; un uso de `web` pide abrir la bóveda, no corre y, rechazado,
   falla con la bóveda todavía bloqueada.

El reloj del agente se adelanta 21 s antes de esos dos usos para no esperar los 20 s de la antifatiga
entre pedidos del mismo alias.
7. **Cambiar una política** (sección 18 de la especificación): el reloj del agente salta los 10 minutos de
   pausa que dejaron los tres rechazos de arriba, se abre la bóveda con la frase y `santo politica web --tope 2`
   sin frase hace aparecer «Cambiar cuándo se pide permiso para «web»» con lo que queda y lo que había; aprobada, la bóveda
   pasa a la magia `SYSB3` y `santo politica web` la muestra.
8. **Tope**: con permiso, dos usos de `web` corren; el tercero hace aparecer ««web» pasó de su tope», no corre
   mientras espera y, aprobado, corre; el cuarto corre sin preguntar (tanda nueva).
9. **Pedir siempre**: `api` con `--siempre-telefono` (aprobado en la página); `santo permitir` se niega; un uso
   hace aparecer «solo este uso», se aprueba y corre, y `santo estado` no lista permiso de `api`; el siguiente,
   antes de 20 s, choca con el freno y no corre; el otro, rechazado, tampoco.
10. **Horario**: una franja que deja fuera hoy y mañana (así vale a cualquier hora, también cerca de medianoche);
    el uso se rechaza sin solicitud en la página, también con la bóveda bloqueada (decide `horarios.json`).
11. **Pantalla de resultado** (con `api`, que ahora pide siempre): aprobar termina en «Aprobado» y «Listo» lleva a
    Inicio; el atrás del navegador desde el resultado no vuelve al detalle; «No fui yo» con la bóveda abierta ofrece
    «Cerrar la bóveda», que pide confirmación antes de cerrar.
12. **Cancelar la conexión**: un segundo teléfono (otro contexto, con su autenticador) cancela en el paso 2, queda en
    la portada sin conectar, también al recargar y aunque después se escriba el código en el servidor.
13. La página no tuvo errores de consola ni violaciones de la CSP.

El relevo solo admite a un agente nuevo con un código de alta: la prueba lo crea con la orden del operador y lo deja en
`alta.codigo`, como hace `instalar.sh`. El proxy presenta al teléfono ante el relevo con la IP `192.0.2.7` en
`X-Forwarded-For`, como haría Apache.

## Origen y certificado

WebAuthn exige `rp.id = app.santoysena.app` y un contexto seguro. La prueba:

- genera un certificado propio de un día para `app.santoysena.app` (`openssl req -x509 … -days 1`);
- levanta un proxy https mínimo en `127.0.0.1:<puerto>` hacia el relevo http;
- arranca Chromium con
  - `--host-resolver-rules=MAP app.santoysena.app 127.0.0.1:<puerto>`
  - `--ignore-certificate-errors-spki-list=<sha256 base64 de la llave pública del certificado>`

Con la huella de la llave, Chromium da el certificado por bueno (no queda «sitio con error de
certificado»). También se probó `--ignore-certificate-errors` a secas y en Chromium 1243 WebAuthn y PRF
funcionan igual; se prefiere la huella porque no relaja nada más.

## PRF

El autenticador virtual de Chromium 1243 (`ctap2_1`, `hasPrf: true`) **sí da PRF**: en `create` trae
`prf.enabled` y `prf.results`, y en `get` trae los 32 bytes. Por eso la página pasa directo a
el paso 4 (sin el paso 3, «Confirma con tu huella») y el desbloqueo abre la ranura del teléfono con
la K_tel guardada bajo el PRF. No hizo falta el autenticador de software de la Task 2.

# El relevo se corta, se reinicia y se actualiza

`test/relevo-base.test.ts` usa las mismas piezas reales que `telefono.test.ts` (agente, relevo, PWA construida y Chromium
con un autenticador virtual) y les hace lo que puede pasar en un servidor de verdad. Tarda alrededor de un minuto.

```
cd pwa && node construir.mjs          # la prueba usa pwa/dist tal cual
cd ../e2e && npx vitest run test/relevo-base.test.ts
```

## Qué recorre (en orden)

1. **Cancelar en el paso 2:** aunque después se escriba el código en el servidor, `santo dispositivos` sale vacío y el
   relevo no tiene ningún teléfono.
2. **Reiniciar el relevo con el código en pantalla:** la conexión termina igual.
3. **Una lectura cortada:** el proxy destruye la primera respuesta que trae una solicitud. Sale una sola tarjeta, se
   aprueba y no vuelve al recargar. Chromium repite solo ese GET, con la misma firma, y el relevo le contesta 401: es
   lo esperado, y la app lee otra vez.
4. **Un teléfono quitado con `santo olvidar`:** «Cerrar la bóveda» dice primero que espere y, dos minutos después, cómo
   conectarlo; se conecta otra vez siguiendo ese texto. Los dos minutos son de mentira: se adelantan a la vez el reloj
   de la página y el del relevo.
5. **Un teléfono migrado:** con una solicitud esperando, se apaga el relevo, `aV1` (`test/comun.ts`) deja sus archivos
   como los habría dejado el de antes y el teléfono queda con el id de buzón viejo en los dos lados. Arranca el relevo
   nuevo, sin código de alta. La solicitud se aprueba **antes** de que el agente mande su primera lista (la prueba la
   retiene, no la cambia) y otra llega y se aprueba **después**. La passkey es la misma, `buzonTel` no cambia y el
   relevo no rechaza ningún pedido del teléfono. El agente es ya el nuevo y no se reinicia en este paso: las combinaciones
   con el agente de antes no están en estas pruebas.
6. **El relevo pierde el buzón del teléfono:** la app lo vuelve a crear y el agente le entrega. Nunca le dicen que se
   actualice (426); a una app de antes que se conecta de cero, sí.
7. Ninguna página tuvo errores de consola, de página ni de CSP. Se admiten solo los del buzón que cada paso provoca
   (respuestas cortadas, 401, 403 y 502).

La app de antes con el agente nuevo, y el aviso que le sigue llegando a un teléfono migrado sin activarlo otra vez, se
prueban sin navegador en `local/test/app-vieja.test.ts`. El envío del aviso es de mentira en todas.

# Prueba de la puerta con un navegador real

`test/puerta.test.ts` levanta `crearPuerta` (desde `puerta/src`, sin build) delante de tres sistemas de mentira
(`puerta/test/fijos/sistemas.ts`: dos paneles clásicos y una app de una página con API en un origen hermano) y
la maneja con un Chromium de Playwright como lo haría una persona.

```
cd puerta && node calce/construir.mjs      # el calce construido (dist-calce/)
cd ../e2e && npm ci && npm run test:puerta
```

Necesita `openssl` y el Chromium de Playwright (`chromium-1243`). Tarda de 30 a 50 s (el límite forzado por la prueba es 90 s desde `beforeAll`), casi todo en las dos
entradas reales con Chromium (el de la puerta; se limita a una a la vez, así que hay a lo sumo dos Chromium vivos).

- **TLS:** un terminador `https` mínimo (certificado propio de un día para `*.puerta.test`, en un directorio
  temporal que se borra al final) reenvía en crudo al `http` de la puerta, añade la IP del cliente al final de
  `X-Forwarded-For` como Apache y también pasa el `upgrade` (WebSocket). Chromium arranca con
  `--host-resolver-rules=MAP *.puerta.test 127.0.0.1:<puerto>` y `--ignore-certificate-errors-spki-list`.
- **Entradas:** el panel A (dos personas, `ana` y `beto`) y la app de una página (fixture con `conFormulario: true`,
  formulario usuario/clave en `/entrar`) entran con el Chromium real de la puerta, uno a la vez. Solo el panel B usa
  cookies sintéticas (POST directo al sistema de mentira): solo tiene que existir para el escenario de CSRF entre
  sistemas y cada entrada real puede costar 10 s o más si el equipo está muy cargado.
- **Qué recorre:** panel sin la cookie de sesión en el navegador (`document.cookie` y `context.cookies()`) y con
  `csrftoken`; enlace absoluto, formulario, subida y bajada de 5 MB; aviso «quiere llevarte a …»; formulario de una
  página con `Referrer-Policy: no-referrer` (`Origin: null`); navegación por script hacia el origen real (acaba en
  el host de la puerta); CSRF entre sistemas (403 y el sistema A no ve el POST); app de una página con salto
  silencioso (el primer `fetch` al hermano responde sin recargar), WebSocket de eco en el origen propio y en el
  hermano, y `serviceWorker.register` rechazado; «Salir» cierra solo a quien sale (otro contexto sigue dentro).
- **Al final:** el barrido busca los valores reales de sesión de los tres sistemas y la clave en TODAS las cabeceras
  y cuerpos de texto de todas las respuestas, en las tramas de WebSocket, en `context.cookies()` de los dos contextos
  y en `document.cookie` de las páginas abiertas; exige cero lecturas fallidas, cero `pageerror` y cero violaciones
  de CSP (texto de consola y evento `securitypolicyviolation`). «Salir» baja `sesiones.activas()` en uno (la
  puerta suelta su lado; el sistema real no se avisa y su sesión vence sola).

# El equipo entra por la puerta (de punta a punta)

`test/equipo.test.ts` junta todo: el **agente** (`local/src`, con sus dos sockets en un directorio temporal: el suyo y
el de la puerta), el **relevo** (`relevo/src`, con `origenPuerta` para que la CSP de la app deje hablar con la
puerta), la **PWA construida**, la **puerta** (`puerta/src`, con `autoridadPorSocket` sobre el socket de la puerta del
agente) y un **panel de mentira** (`panelClasico`) como sistema real. Un solo Chromium con tres contextos: el
teléfono del dueño (autenticador virtual con PRF), el teléfono de Ana (autenticador virtual sin PRF) y una
computadora sin autenticador.

```
cd pwa && node construir.mjs              # la app construida (pwa/dist)
cd ../puerta && node calce/construir.mjs  # el calce construido (dist-calce/)
cd ../e2e && npm ci && npm run test:equipo
```

Tarda de 60 a 150 s según la carga del servidor (el límite que la prueba se pone es 180 s desde `beforeAll`).

## Qué recorre (un solo `describe`, en orden)

1. El dueño empareja su teléfono (como `telefono.test.ts`) y abre la bóveda: `santo desbloquear` sin frase, aprobado
   con la huella.
2. Desde el panel (pestaña «Mi negocio»; la primera vez, «Más» → «Mi negocio») agrega el sistema («Sistemas» → «Agregar un sistema») y aprueba las dos solicitudes: «Guardar
   «web-panel-de-pruebas»» (la credencial `web`) y «Guardar el sistema «Panel de pruebas»». El sistema llega a la
   puerta por el socket.
3. Invita a «Ana»: el teléfono de Ana abre el enlace `#m=…`, crea su llave y muestra el código; el dueño ve «Dar de
   alta a Ana» con el mismo código y aprueba; el teléfono de Ana queda como miembro.
4. El dueño le da el sistema a Ana («Cambiar el acceso de Ana») y aprueba.
5. La computadora abre `https://puerta.test/` y ve el QR. Ana «escanea»: la prueba lee el `idEntrada` de la cookie
   `__Host-sys-espera` de la computadora (el mismo que va en el QR) y abre `…/app/#e=<id>` en el teléfono de Ana.
   La computadora pasa a mostrar el número; Ana toca el que coincide de sus tres botones. La computadora ve «Tus
   sistemas», entra a «Panel de pruebas», recibe «Falta el permiso de hoy…» y al dueño le llega «Abrir por hoy tu
   negocio»; lo aprueba y la computadora queda dentro del panel. La puerta entró con la clave que el dueño guardó,
   sacada de la bóveda por el socket de la puerta.
6. Barrido de fugas sobre lo que vio la computadora: la clave (con todas las formas de `puerta/src/entrada/fuga.ts`)
   y los valores de la cookie de sesión real, en todas las cabeceras y cuerpos de texto, en las tramas de WebSocket,
   en las cookies del contexto y en `document.cookie`.
7. `POST /cambiar-clave` con un campo de clave desde la computadora → 403 «Panel de pruebas: cambiar la clave o el
   correo no se puede desde la puerta.»; el panel no ve la petición.
8. El dueño toca «Cortar ahora» y confirma «Cortar»: la siguiente petición de la computadora vuelve al portal (y no
   llega al panel).
9. Ana intenta entrar otra vez: su teléfono dice «Tu acceso fue cortado. Habla con quien administra tu equipo.»
10. Sin errores de consola, de página ni violaciones de CSP en los tres contextos (el barrido se repite al final).

## Lo que la prueba arma a propósito

- **Nombres y certificado:** `test/tls-global.ts` (la preparación global de vitest) genera un certificado propio de un
  día para `app.santoysena.app`, `puerta.test`, `*.puerta.test` y `panel.sistema.test`, y lo deja como raíz de confianza
  de los procesos de prueba (`NODE_EXTRA_CA_CERTS`, que Node solo lee al arrancar). Chromium arranca con
  `--host-resolver-rules` hacia tres terminadores TLS (`test/comun.ts`) y `--ignore-certificate-errors-spki-list`.
  La app corre en su origen de verdad (`https://app.santoysena.app`), así que el CORS de la puerta y el enlace del QR
  quedan como en producción.
- **El sistema real tiene un nombre, no una IP:** el agente (y la app) solo admiten sistemas `https://` que no
  apunten a este servidor, así que el panel de mentira va detrás de un terminador TLS en
  `https://panel.sistema.test:<puerto>/` (opción `origenPublico` del panel). La puerta lo resuelve a `127.0.0.1` con
  su opción `resolver` y lo deja conectar con `soloPruebas.permitirInternos`.
- **La entrada al panel no usa el Chromium de la puerta:** ese Chromium no puede resolver `panel.sistema.test` ni
  confiar en su certificado. La prueba le pasa a la puerta una entrada (`entradas`) que hace lo mismo que el
  formulario del panel (`POST /login` por https) con la clave que la puerta recibió del agente, y devuelve sus
  cookies; la prueba diaria de salud que ordena el agente entra igual y se anota aparte. La entrada con Chromium
  real ya la recorre `puerta.test.ts`.
- **Consola:** Chromium anota en la consola «Failed to load resource» por cada respuesta 4xx/5xx; la prueba los separa
  y solo admite los que provoca a propósito: el 403 de la API al abrir la entrada de Ana cortada, el 503 de «Falta el
  permiso de hoy», el 403 del cambio de clave y el 404 del `favicon.ico` que Chromium pide solo y el panel no tiene.
- **Ruido conocido:** Node avisa `MaxListenersExceededWarning` (11 oyentes de `close` en una respuesta) desde el
  `pipeline` de `puerta/src/reenvio.ts`: son los oyentes fijos de una respuesta reescrita, no crecen con el uso.

# Enlaces persona a persona (fase 2)

`test/enlaces.test.ts` recorre los enlaces con las piezas reales: el **relevo** (`relevo/src`) con los enlaces
encendidos (opción `enlaces`, un archivo en un directorio temporal) sirve la **PWA construida** (`pwa/dist`: la app
y la página `recibir.html` con `recibir.js`) y un solo Chromium hace de las dos personas en contextos separados:
quien envía (la app, `https://app.santoysena.app/app/`, sin emparejar nada) y quien recibe (un contexto nuevo por
cada apertura, en `https://app.santoysena.app/i/<id>#…`).

```
cd pwa && node construir.mjs          # la prueba usa pwa/dist tal cual
cd ../e2e && npm ci && npm run test:enlaces
```

Tarda de 40 a 70 s. Usa el certificado de `test/tls-global.ts` y el terminador TLS de `test/comun.ts`, como
`equipo.test.ts`. No hay agente ni autenticador virtual: los enlaces no usan passkey.

## Qué recorre

1. Sin conectar nada, Inicio ofrece «Enviar una clave», explica cómo conectar tras «Conectar este teléfono» y, sin
   servidor de equipos, no muestra la pestaña «Más» ni nada de compañeros de respaldo.
2. **Recorrido feliz:** quien envía crea el enlace (el nombre va en «Más opciones»; la dirección sale recortada hasta
   «Ver completo»); quien recibe lo abre y ve el código; quien envía ve «Ya abrieron tu enlace», teclea el código y toca
   «Aprobar y entregar»; queda en «Aprobado» hasta «Listo» y el «atrás» del navegador no vuelve al código. Quien recibe
   destapa el secreto con «Ver» (dos líneas, con acentos) y lee «Ya no queda copia en ningún otro lado». El archivo del
   relevo queda con `c` y `nonce` en `null` y `GET /api/enlaces/<id>` da 404. El fragmento salió de la barra, no aparece
   en ninguna petición de quien recibe (URL, cuerpo ni cabeceras) y su página no guardó nada (`localStorage`,
   `sessionStorage`, cookies, IndexedDB, service worker).
3. **Código equivocado:** cuenta un fallo en la app («Quedan 4 intentos») y en el relevo; quien recibe ve «No te lo
   entregaron», toca «Intentar de nuevo», sale otro código y esta vez abre.
4. **Dos aparatos:** con una solicitud esperando, un segundo navegador ve «ya se está abriendo en otro lado»; quien
   envía ve la pantalla «Dos aparatos intentaron abrir este enlace», sola y sin código; con «Seguir» y «Pedirle que lo
   abra de nuevo» (sin contar fallo) el siguiente intento entra por la pantalla normal. Después anula el enlace: el
   relevo lo borra entero y el segundo navegador ve «Este enlace ya no sirve».
5. **Enlace incompleto o con otra huella:** la página no muestra código, y con el enlace incompleto no pide nada. En
   las pantallas de error, «Copiar mensaje para pedir otro enlace» es el único botón destacado y copia ese mensaje.
6. **Lo que sale al mandarlo**, con hoja de compartir y sin ella (las dos puestas por la prueba): el mensaje con el
   enlace al final, sin el nombre que se le dio; cambiado por la persona, sale lo cambiado; «Copiar solo el enlace»
   copia solo la dirección.
7. **Antes del código**, quien recibe lee la presentación y los tres pasos, también con `recibir.js` retenido.
8. Sin errores de página ni violaciones de CSP en ningún contexto. Los únicos errores de consola admitidos son los
   que Chromium anota por el 409 y el 404 que el escenario de los dos aparatos provoca a propósito.

Los avisos push no se prueban aquí (los cubren `relevo/test/enlaces.test.ts` y `pwa/test/enlaces.test.ts`): la app
ve las solicitudes con su espera larga mientras está a la vista.

# Equipos y aprobadores de respaldo (fase 3)

`test/respaldo.test.ts` recorre la fase 3 con tres navegadores (tres contextos de un Chromium sin ventana): la
administradora, su compañero y quien recibe. Usa el **relevo** real (`relevo/src`) sirviendo la **app construida**
(`pwa/dist`) en `https://app.santoysena.app`, con el **servidor de equipos** cargado como extensión.

**El servidor de equipos es de código cerrado y no está en este repositorio.** Por eso la prueba solo corre si la
variable `SANTO_EQUIPOS` apunta a la carpeta de ese servidor (se importa su `src/extension.ts` y se llama a su
`crearExtension`); sin la variable, la prueba se salta y el resto de la carpeta corre igual:

```
cd pwa && node construir.mjs
cd ../e2e && SANTO_EQUIPOS=<carpeta del servidor de equipos> npx vitest run test/respaldo.test.ts
```

Lo que no necesita ese servidor se prueba sin él en `pwa/test/equipos.test.ts` y `pwa/test/pantallas-equipos.test.ts`
(la app no le cree al servidor una lista manipulada ni una que retrocede; sin servidor de equipos no muestra nada de
equipos; quien recibe acepta la aprobación de un respaldo y rechaza una delegación ajena). El recorrido completo de
la lógica de la app contra el servidor de verdad (planes, topes y pases incluidos) vive en el repositorio de ese
servidor.

## Qué recorre

Lo de compañeros de respaldo está en la pestaña «Más»; «Mis enlaces», en la pestaña «Enviar».

1. La administradora crea el equipo e invita: la invitación viaja por un enlace de la fase 2, que su compañero abre
   y ella aprueba con el código. El compañero pega la invitación en su app y queda esperando.
2. La administradora ve la solicitud con el nombre y lo incorpora. El compañero ve la lista del equipo, verificada.
3. La administradora crea un enlace con «Un compañero puede aprobar por mí» (que llega apagado) y elige a su
   compañero. Cierra la app. Al compañero le aparece el enlace en «Enlaces de mis compañeros».
4. Quien recibe abre el enlace. El compañero toca «Atender», ve «Vas a aprobar por Ana», teclea el código que
   aparece en la página de quien recibe y aprueba. Quien recibe ve el secreto y «Lo aprobó un compañero de quien te lo
   mandó».
5. La administradora vuelve a abrir la app: su lista dice que lo aprobó un respaldo, y la auditoría dice quién.
6. Ni el secreto, ni la nota, ni los nombres salieron por la red; ninguna página tuvo errores de consola ni
   violaciones de la CSP. (Se admite una sola cosa: mientras el compañero espera a que lo incorporen, el servidor le
   contesta 404 a propósito, y Chromium lo anota en la consola.)

# Archivos adjuntos en los enlaces

`test/archivos.test.ts` recorre los archivos adjuntos con el **relevo** real (`relevo/src`, con `enlaces` y `archivos`
en un directorio temporal) sirviendo la **PWA construida**. Un Chromium sin ventana hace de quien envía (una página
nueva por caso, con la misma identidad) y de quien recibe (un contexto nuevo por enlace). Los topes de tamaño son los
de siempre; solo se suben los de ritmo por IP, porque todas las personas salen de `127.0.0.1`.

```
cd pwa && node construir.mjs          # la prueba usa pwa/dist tal cual
cd ../e2e && npm ci && npm run test:archivos
```

El caso 2 necesita el servidor de equipos, que es de código cerrado: solo corre si `SANTO_EQUIPOS` apunta a su
carpeta (como en `respaldo.test.ts`); sin la variable se salta ese caso y los demás corren igual. Tarda unos 4
minutos en un equipo muy cargado. Los contenidos son bytes al azar: no hay archivos de muestra en el repositorio.

## Qué recorre

1. **1 MiB sin cuenta:** se adjunta, sube en 4 trozos, se aprueba con el código y «Guardar archivo» descarga el mismo
   SHA-256 con su nombre (con espacios y acentos). La nota llega, nada se descarga sin el toque y el relevo queda sin
   cifrado ni trozos.
2. **12 MiB con pase:** se crea un equipo, se registra un pase emitido en la prueba, la pantalla dice «plan de tu
   equipo», el archivo queda a cargo del equipo en el relevo y llega igual.
3. **Subida cortada:** el `PUT` del trozo 2 falla dos veces; la subida se retoma en ese trozo, sin repetir los que ya
   habían llegado, y el archivo llega igual.
4. **Archivo alterado en el servidor:** se cambia un byte de un trozo en disco; quien recibe ve «El archivo no
   coincide…», no hay descarga ni acuse, y quien envía ve «todavía lo están bajando» y con «Anular y enviar de nuevo»
   borra el enlace y vuelve al formulario.
5. **Un HTML adjunto** se descarga como archivo: no se ejecuta, la página no navega y no se abre ninguna otra.
6. (Al final, sobre todos los casos.) Nada de lo que mandó el navegador de quien recibe (URL, cuerpo y cabeceras)
   trae el fragmento de un enlace ni el nombre de un archivo, tampoco codificado.
7. (Al final.) Ninguna página tuvo errores de consola, de página ni violaciones de la CSP. Solo se admiten, en su
   caso, los que la prueba provoca: el `PUT` abortado del 3 y los 500 del d.

Los casos 6 y 7 resumen la corrida del archivo entero: solos, con `-t`, fallan porque no hay nada que mirar.

Y además:

- a. «Detener la subida» a media subida: vuelve el formulario con el archivo y las notas, el relevo queda como antes, y desde
  ahí mismo se envía.
- b. Salir de la pantalla de avance (abrir un enlace `#…` de la app): corta la subida y no deja nada en el relevo.
- b2. «Atrás» del navegador a media subida: la app pregunta «¿Detener la subida?»; con «No, seguir» la subida termina y
  el archivo llega igual.
- b3. «Atrás» y «Sí, detener»: vuelve el formulario y no queda nada en el relevo.
- b4. La página muere a media subida (se cierra la pestaña): no llega a avisar, así que el relevo conserva la subida a
  medias (la borra a la hora), pero responde 404 a quien pida ese enlace. Al volver, la app la muestra como «La subida
  no terminó» y «Anular el enlace» la borra.
- c. Un archivo que pasa el tope por poco: «Crear enlace» deshabilitado y un mensaje que dice el máximo.
- d. Todos los trozos responden 500: tras los reintentos vuelve el formulario con el motivo y no queda nada en el relevo.
- e. «Reportar este enlace» con un motivo: se confirma en la página y sale en la lista del operador.

La descarga por `blob:` no choca con la CSP de la página (`default-src 'self'`, sin `sandbox`): guardar con
`<a download>` no carga ningún recurso, así que no hizo falta cambiarla.
