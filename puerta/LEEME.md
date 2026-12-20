# La puerta (`@santo-y-sena/puerta`)

Proxy inverso que deja usar un sistema web sin que la contraseña ni la cookie de sesión real lleguen al
navegador de la persona. Licencia AGPL-3.0-only.

Estado: entregas 1 y 2 construidas y probadas de punta a punta (rama `puerta-entrega-2`, 18/12/2026). **No está
instalada ni unida a `main`.** Reglas y valores del pase, el vale y los subdominios en
`../protocolo/ESPECIFICACION.md` (sección 12); personas, sistemas, entradas y el socket del agente, en la sección 13.

## De punta a punta, en palabras simples

Lo recorre `../e2e/test/equipo.test.ts` con el agente, el relevo, la app y la puerta reales:

1. **El dueño** empareja su teléfono (`santo emparejar`) y abre la bóveda con la huella.
2. **Agrega un sistema** desde la app («Sistemas» → «Agregar un sistema»): nombre, dirección `https://`, usuario y
   clave. Son dos huellas: una guarda la clave en la bóveda (credencial `web`) y otra crea el sistema que la usa. La
   clave viaja sellada al agente y no se queda en el teléfono. El agente avisa a la puerta y el sistema queda
   atendido en un subdominio opaco (`p-` y 10 cifras hex) sin reiniciar nada.
3. **Invita a una persona** («Equipo» → «Invitar a alguien»): sale un enlace `…/app/#m=…` que la persona abre en su
   teléfono. Ahí crea su propia llave (una passkey sin PRF, que solo prueba quién es) y ve un código de 6 dígitos.
   Al dueño le llega «Dar de alta a …» con el mismo código: lo aprueba solo si coinciden.
4. **Le da un sistema** (la persona → marcar el sistema → «Guardar los cambios», con huella).
5. **La persona entra desde una computadora:** abre el dominio de la puerta y ve un QR. Lo escanea con su teléfono,
   la computadora pasa a mostrar un número de dos cifras y el teléfono tres botones: toca el que coincide y pone su
   huella. La computadora ve «Tus sistemas» y elige uno. La primera entrada del día le pide al dueño el «Permiso de
   hoy para la puerta»; con eso la puerta saca la clave de la bóveda, entra al sistema y la persona queda adentro.
   Su navegador solo tiene el pase de la puerta: ni la clave ni la cookie de sesión real.
6. **Adentro**, la puerta aplica las reglas: por ejemplo, un formulario con un campo de clave da «…: cambiar la clave
   o el correo no se puede desde la puerta» y no llega al sistema.
7. **El dueño corta** («Cortar ahora» → «¿Cortar a … ahora?» → «Cortar», sin huella: quitar no la pide). La
   siguiente petición de la computadora vuelve al portal, y si la persona intenta entrar otra vez su teléfono dice
   «Tu acceso fue cortado. Habla con quien administra tu equipo.» Devolver el acceso sí pide huella.

## Qué puede y qué no puede sacar la persona (diseño 5.8)

- **Nunca:** la contraseña ni la cookie de sesión real. Las tiene la puerta, no su navegador.
  **Con una excepción de fondo:** quien dentro del sistema puede **ejecutar código o crear otra forma de entrar**
  (instalar un plugin en WordPress, la Terminal o el administrador de archivos de cPanel, un token de API, una llave
  SSH) puede capturar la clave en la siguiente entrada automática o dejarse un acceso que sobrevive al corte. Las
  reglas piden permiso para las rutas conocidas, pero no hay lista que lo cierre: a una persona con ese nivel dentro
  del sistema no la contiene la puerta. Dale un usuario del sistema con menos permisos.
- **Sí, pero vale poco:** el pase de la puerta (dura minutos, va atado a su IP y se revoca al cortar) y los datos que
  el propio sistema deja en el navegador, como en el sitio real. Si el sistema solo acepta la IP de la puerta, esos
  datos sacados de ahí no sirven.
- **Siempre:** lo que ve en la pantalla. Copiarlo a mano es lento y queda en el registro, pero no es imposible.

## Huecos y límites vigentes (resumen)

El detalle está en cada sección de abajo; aquí, todos juntos:

- **Revisión de código del 20/12/2026 (hallazgos abiertos):** una cookie con `Domain=`
  viaja a cualquier host hermano del dominio que una página haga registrar (si la persona controla un subdominio
  hermano, recibe la cookie real); un solo miembro puede ocupar los 16 MiB de cuerpos retenidos, o agotar los vales y
  los pases, y dejar a los demás sin servicio; los límites por IP cuentan cada dirección
  IPv6 por separado; una respuesta larga (descarga, flujo de eventos) no se corta al vencer el pase; un WebSocket
  activo sin otro tráfico pierde la sesión a los 15 minutos; el pulso y la receta HTTP no usan la salida configurada
  (`PUERTA_PROPIAS`); los 64 hosts por sistema se agotan y no se liberan; la puerta añade `'self'` al `script-src`
  de la CSP del sistema; un cuerpo con `Content-Type` binario no se inspecciona aunque lleve JSON.
- **Inspección de cuerpos:** las reglas leen a lo sumo los primeros **256 KiB** de un cuerpo; lo que venga después
  no se mira (ver «Reglas dentro del sistema» para lo que se rechaza por eso).
- **Tachado de la clave en las respuestas:** no cubre cuerpos binarios, mensajes de WebSocket, la clave escrita como
  entidades HTML o `\uXXXX`, ni claves de **menos de 6 caracteres** (con menos daría falsos positivos en todo texto).
- **Escalón 4 (la persona pasa el CAPTCHA):** antes de entrar, la persona puede mandar la ficha a cualquier ruta del
  origen exacto en un campo con nombre de clave; un CAPTCHA mal escrito cuenta como entrada fallida (espera
  creciente y aviso `entrada-fallida`), porque la puerta no sabe si falló la clave o el CAPTCHA.
- **Prueba diaria de salud:** la ordena el agente (no la puerta por su cuenta); los sistemas con entrada de la
  persona no se prueban solos.
- **Firefox:** sin Navigation API, las navegaciones por script hacia el origen real no se traducen en el calce.
- **Revinculación de DNS en el Chromium de la entrada (heredado de la entrega 1):** cada pedido se revisa con una
  resolución de DNS propia antes de que Playwright lo haga con la suya: un dominio de sistema (o de sus
  `permitidos`) que cambie su DNS entre las dos podría llevar ese pedido a otra dirección. (El sandbox de Chromium:
  el servicio lo deja puesto, `PUERTA_SANDBOX=1`; las pruebas lo quitan.)
- Los demás huecos de la entrega 1 (cookies con `Domain=<dominio de la puerta>`, el primer WebSocket a un origen
  hermano) siguen como se describen abajo.

- `npm test` corre las pruebas; `npm run tipos` revisa los tipos; `npm run construir` compila a `dist/`.
- `test/fijos/sistemas.ts` trae los «sistemas de mentira» contra los que se prueba todo. Las pruebas nunca
  apuntan a servicios reales.
- Las claves de prueba viven fuera del repo, con modo 600 (`src/claves.ts`). Solo cuentas desechables.

## Reescritura de cuerpos (`src/reescribir.ts`)

- Los cuerpos de texto (HTML, CSS, JS, JSON, XML y `*+json`/`*+xml`) se reescriben en flujo, sin acumular
  el cuerpo entero: se cambian los orígenes reales por los hosts opacos de la puerta y se descubren, al
  verlos, los orígenes hermanos permitidos del mismo sistema. La salida va sin comprimir.
- La sustitución trabaja en `latin1` (un caracter por byte), así que los bytes fuera de ASCII pasan
  idénticos sea cual sea la codificación de la página.
- **SRI:** el atributo `integrity` se quita (no se recalcula) de los `<script>` y `<link>` cuya URL es de
  un origen que la puerta sirve, incluidas las URL relativas, porque su contenido puede ser reescrito.
  Recalcularlo obligaría a acumular el recurso completo. Se conserva en los de orígenes que la puerta no
  sirve (por ejemplo, un CDN no permitido).
- **Tachado:** en los cuerpos de texto se cambian por `[oculto]` los valores de las cookies `HttpOnly` del
  frasco (de 16 o más caracteres; literal, en forma `encodeURIComponent` y decodificado, que es como lo imprime
  el sistema al leerlo), aunque lleguen partidos entre
  trozos, para que una página del sistema que repita la petición (un `phpinfo()`, una página de depuración)
  no muestre la sesión real. Lo mismo, durante toda la sesión, con cada forma de la clave del sistema y de la
  semilla TOTP (de 6 o más caracteres; ver «huella» más abajo), en los cuerpos de texto y en las cabeceras que
  salen (`Location`, `Refresh`, un eco en cualquier cabecera). Los `text/*` que no se reescriben (`text/plain`,
  un flujo de eventos), los 206 y las respuestas sin `Content-Type` pasan solo por el tachado; un SSE no se
  demora: sale todo lo de antes del último salto de línea de cada trozo. Con algo que tachar, una
  `Content-Encoding` que la puerta no sabe abrir da su 502 fijo y el cuerpo no se reenvía (al sistema se le
  pide solo `gzip, br`). Con cookies `HttpOnly` en el frasco no se reenvían `Range` ni `If-Range`: el sistema
  responde el 200 entero, que se tacha. Límites: no se tachan los cuerpos binarios (imágenes, `octet-stream`),
  los mensajes de WebSocket ni otras codificaciones del valor (base64 de la cookie, entidades HTML, `\uXXXX`).
- Límite conocido: una racha de más de ~1 KB de caracteres de URL sin ningún separador no es texto
  normal; ahí se corta por ventana y un origen que justo la cruce podría quedar sin traducir.

## El frasco (`src/frasco.ts`)

- Un almacén de cookies por puerto: una cookie queda atada al puerto del origen que la puso y nunca viaja a
  otro puerto del mismo host (la `cpsession` de `host:2083` no va a `host:443`). Un sistema cuya API viva en
  otro puerto necesita que ese origen ponga su propia cookie (en las pruebas, `appDeUnaPagina` pasa por
  `/api/marcar`).
- `importar` acepta comas y espacios en el valor de una cookie; solo rechaza `;` y controles.

## El calce (`calce/calce.ts`)

Script sin dependencias que la puerta inyecta al inicio de cada página HTML. `node calce/construir.mjs` lo
deja en `dist-calce/calce.js` (menos de 8 KB) con su `HASH`.

- **Hueco conocido:** `location.assign`, `location.replace` y `location.href = …` no se pueden redefinir. Se
  atrapan con la Navigation API (`navigation.addEventListener('navigate', …)`); en navegadores sin ella
  (por ejemplo Firefox) esas navegaciones hacia el origen real no se traducen.
- Un envío de formulario con cuerpo (`formData`) que llegue por la Navigation API no se redirige; los
  formularios se traducen antes, por su `action` y por el `formaction` del botón.

## Entrada con Chromium (`src/entrada/`, `src/sesiones.ts`)

- Con `permitirInternos` falso, el Chromium de la entrada solo puede pedir hosts del dominio registrable
  del sistema y de su lista `permitidos` (y que además no resuelvan a direcciones internas). Los recursos
  de terceros (fuentes, analítica, CDN ajenos) no se cargan. **Un sistema cuyo login dependa de un dominio
  ajeno necesita ese dominio en `permitidos`.**
- Sin `permitirInternos`, la entrada solo usa `https`: la puerta no arranca con un `inicio` que no lo sea, y
  el Chromium aborta toda petición `http` (página inicial, salto o `action` de un formulario), así que la
  clave nunca viaja en claro. Las pruebas usan `httpSinInternos` (los sistemas de mentira no tienen TLS).
- La clave no sale por la llegada ni por una cookie legible (`src/entrada/fuga.ts`): si la dirección de
  llegada la lleva (literal, codificada o en base64, sola o como `usuario:clave`) en la consulta o el
  fragmento, se quitan; si la lleva la ruta, la entrada es `rechazada`. Una cookie legible que la lleve queda
  en el frasco como `HttpOnly` (el sistema la recibe, el navegador no); lo mismo si el sistema la pone después
  de la entrada. La sesión no guarda la clave: guarda su «huella» (`huellaDeClave`): por cada forma, un hash
  rodante con base al azar (filtro) y un HMAC con una llave al azar de la sesión (confirmación). Con eso se
  reconoce y se tacha la clave en cookies, cabeceras (antes de derivar nada de ellas, como la página de «quiere
  llevarte») y cuerpos en flujo. Después de la entrada la puerta no guarda ninguna copia de la clave, solo esa huella
  con llave para reconocerla; quien obtenga un volcado de su memoria (huella y llave) podría probar contra ella
  claves adivinadas.
  La receta no guarda un formulario cuya dirección la lleve.
- Las redirecciones del navegador se siguen a mano: 301/302/303 pasan a GET sin cuerpo; 307/308 solo
  conservan el cuerpo dentro del mismo origen.
- Tras una entrada `rechazada`, `Sesiones` no vuelve a intentar por 60 s (se duplica con cada rechazo
  seguido, tope de 15 min) para no bloquear la cuenta real.
- **Al apagarse**, quien arme la puerta debe llamar a `Entradas.cerrar()` y a `Sesiones.detener()`:
  Chromium se lanza sin manejar señales, así que un proceso que muere sin cerrarlo puede dejar navegadores
  huérfanos.

## Servidor y reenvío (`src/servidor.ts`, `src/reenvio.ts`)

- Rutas propias bajo `/__puerta/`: `canjear` (sin `volver` responde 204; con `volver`, que debe ser una ruta
  local, 302), `salto?a=<host hermano>`, `calce.<hash>.js`, `reporte` (POST, hasta 4 KiB, solo cuenta) y
  `salud` (solo en `salud.<dominio>`: `{ok, chromium, sesiones, rss}`; 200 solo si `chromium` es `true`, si no 503
  con `ok: false`). Cualquier otra ruta bajo el prefijo da 404 de la puerta.
- La IP del pase sale de `ipDe`: la última de `X-Forwarded-For` solo si el par del socket es local **y** la
  petición trae `X-Santo-Proxy` con el secreto que solo conocen Apache y la puerta (`proxy.secreto` en su carpeta
  de estado): otro proceso del servidor que hable directo con el puerto local no elige su IP. Esa cabecera nunca
  se reenvía al sistema real.
- Los cuerpos van en flujo (`pipeline`), en los dos sentidos. Si la persona se va, se aborta la petición al
  sistema real; si el sistema se corta a medio cuerpo, se corta también la conexión con la persona.
- Con una sesión viva, la página de entrada del sistema no se muestra: un GET a ella lleva a la página de
  llegada.
- Sesión vencida: un GET se repite una vez tras volver a entrar; si la ruta llevaba, en la misma posición,
  un segmento que cambió entre la llegada vieja y la nueva (un token de sesión, como el `cpsess` de cPanel),
  se redirige a la misma ruta con el segmento nuevo en vez de repetirla. Lo que no es GET/HEAD sin cuerpo no
  se repite: 409. Solo la primera petición que ve caer una sesión lanza la entrada; las demás esperan esa.
- Si la página de llegada comparte ruta con la de entrada (Roundcube, phpMyAdmin, paneles `index.php`), esa
  ruta es toda la aplicación: se apagan las señales de caída por ruta (`Location` hacia la entrada, el atajo
  entrada→llegada, el campo de clave y la página 503 de la espera); quedan el 401, el borrado de la cookie
  de sesión y el pulso. Toda reentrada provocada por una señal (también la del pulso o la del campo de clave)
  pasa por el techo de 3 por minuto.
- Si tras volver a entrar la repetición sigue pareciendo caída (un 401 legítimo), no era pérdida de sesión: se
  entrega tal cual y se abre una espera de 60 s (se duplica hasta 15 min) en la que las señales de caída no
  provocan otra entrada. Techo: 3 entradas por minuto por persona y sistema. Durante la espera, un GET a la
  página de entrada (y lo que no es GET/HEAD y vuelve con señal de caída) recibe una página 503 propia con
  `Retry-After`, en vez de atajar hacia la llegada (evita el bucle de redirecciones).
- CSRF entre sistemas: todos los subdominios de la puerta son el mismo «site». Lo que no es GET/HEAD/OPTIONS,
  las salidas y `reporte` exigen un `Origin` del mismo sistema o, sin `Origin`, `Sec-Fetch-Site`
  `same-origin`/`none` (o ausente); `Origin: null` (páginas con `no-referrer`) solo pasa con
  `Sec-Fetch-Site: same-origin`. Si no, 403. `salto` rechaza `Sec-Fetch-Site: cross-site`.
- Entre sistemas, también los GET: con `Sec-Fetch-Site` `same-site` o `cross-site`, una petición solo pasa si su
  `Origin` (si viene, decide él) o su `Referer` es de un host del mismo sistema, o si es una navegación de primer
  nivel (`GET`, `navigate`, `document`). Si no, 403, sin excepción por tipo de recurso: una página con
  `Referrer-Policy: no-referrer` que cargue imágenes o estilos de su propio hermano los verá rechazados. Un
  `Origin` ajeno no se traduce al origen real: se quita. Tampoco un `Referer` que no sea de un host del mismo
  sistema: no se manda ninguno.
- `req.url` que empieza por `//` o lleva `\`: 400. `CONNECT` no se atiende (Node cierra la conexión).
- Un 206 se entrega sin reescribir (su `content-range` debe seguir valiendo).
- Una salida (`logout`, `salir`, … en la ruta, o en los parámetros `action`, `_task` o `route`, como
  `?_task=logout` de Roundcube) no se reenvía: cierra la sesión y el pase de la persona en ese sistema (la
  sesión del sistema real no se cierra: vence sola). Solo cuenta en navegaciones o envíos
  (`Sec-Fetch-Dest` `document` o `empty`, o sin la cabecera): un icono `logout.svg` o un `logout.js` se
  reenvían como cualquier recurso.
- Hermanos: antes de la primera petición (fetch o XHR asíncrono) a otro subdominio de la puerta, el calce
  pide `/__puerta/salto?a=<host>` y espera a que termine (una vez por host y página; se recuerda 5 minutos en
  `sessionStorage`; la página de salida manda `Clear-Site-Data: "storage"`). Un salto que no responde se corta
  a los 5 s. Un `abort()` u `open()` antes del `send` diferido lo cancela. WebSocket y EventSource no esperan:
  lanzan el salto (una vez por host) y siguen. **Hueco conocido:** el primer WebSocket (o EventSource) a un
  hermano que aún no tiene pase falla una vez; la reconexión de la app ya lo encuentra con pase.
- WebSocket (`src/ws.ts`): el `upgrade` pide pase (host + IP) y un `Origin` de un host de la puerta del MISMO
  sistema (si no, 403; sin excepciones para `null`); `/__puerta/…` no sube (404); sin pase 401; tope de 32
  conexiones vivas por persona (la 33 recibe 429). Hacia el sistema real va por la misma salida (SSRF y
  certificado), con `Host`, `Origin` y cookies del frasco; de vuelta solo pasan `sec-websocket-accept`,
  `-protocol` y `-extensions` (las cookies del 101 van al frasco). Si el sistema no da 101 se relaya su
  estado sin cuerpo. Los bytes van y vienen sin interpretar marcos y con contrapresion; si un lado se
  cierra, se destruye el otro. Cada 60 s (`reverificarMs`) se revisa el pase (`Pases.vigente`, sin efectos)
  y la sesion; el pase se renueva SOLO si en el intervalo anterior llegaron bytes de la persona por ese
  socket. Un WebSocket ocioso deja vencer el pase a los 15 min y se cierra en la revision siguiente. Limite
  conocido: los latidos que manda la propia pagina cuentan como actividad (igual que un XHR de sondeo) y
  el tope de 8 h sigue valiendo. Cerrar la puerta destruye todos los sockets. Sin tope de inactividad
  propio hacia el sistema (un WebSocket callado es legitimo mientras el pase viva).
- SSE (`text/event-stream`): nunca se reescribe; se pide sin compresion (`accept-encoding: identity`), sale
  trozo a trozo (un flujo SSE callado mas de 120 s se corta: es el tiempo de inactividad hacia el sistema
  real; el sistema debe mandar comentarios `:` de latido), con `x-accel-buffering: no` y `cache-control: no-cache` si el sistema no puso otro.
- Registro (`src/registro.ts`, JSONL con modo 600): una línea por petición reenviada y, con su `evento`, una
  por cada WebSocket al abrirse (o al rechazarse ya autenticado, con su estado) y al cerrarse (duración y bytes
  de los dos sentidos), por cada canje de vale (`ok` o `vale-invalido`), por cada entrada al sistema real
  (`ok` o el motivo fijo del fallo) y por cada salida. Nunca la consulta, cabeceras, cuerpos, la clave ni una
  cookie.
- `bin/puerta-prueba.mjs` carga `dist/` (`npm run construir`) y el calce construido.

## Con el agente (entrega 2, `src/agente.ts`)

- Con `autoridad` en las opciones (`autoridadPorSocket(ruta)`, el socket de la puerta del agente, spec 13.7), los
  sistemas, las claves y los vales firmados salen del agente; sin ella todo sigue como en la entrega 1. Al
  arrancar, en cada reconexión de `puerta.escuchar` (1 s, doblando hasta 30 s) y cada 30 s, la puerta pide
  `puerta.hola` (la `pkVales`), `puerta.sistemas` y `puerta.vigentes`. `{t:'config'}` vuelve a pedir todo: los
  sistemas nuevos se atienden sin reiniciar y los quitados cierran sus pases, sesiones, WebSocket y respuestas en
  vuelo (SSE, long-poll, descargas). `{t:'cortar'}` hace lo mismo con una persona (en un sistema o en todos), y un
  vale firmado de esa persona ya no se canjea; `{t:'bloqueada'}` no cierra nada. Un corte que se emitió con la
  escucha caída lo trae `puerta.vigentes` (solo ids: quién existe, qué sistemas tiene y quién está cortado) y se
  aplica igual. Con la bóveda bloqueada, la puerta se queda con la lista que tenía.
- Falla cerrada: si pasan más de 90 s sin una sincronización buena (agente caído, o `vigentes` da `boveda`), toda
  petición con pase y todo WebSocket nuevo dan 503 («No pudimos hablar con la bóveda» o «bóveda cerrada»), sin
  llegar al sistema real; las sesiones se guardan y se vuelve a servir tras la siguiente sincronización buena.
- Un `SistemaGuardado` malformado se salta solo (con un mensaje fijo en el error estándar, sin su contenido).
- La clave se pide por persona y sistema (`puerta.clave`); su motivo de rechazo elige la página: bóveda cerrada,
  falta el permiso de hoy o «No pudimos hablar con la bóveda» (503). Con el agente caído, las sesiones vivas siguen
  hasta los 90 s de la falla cerrada.
- `test/contrato.test.ts` valida cada pedido que puede mandar el cliente contra el esquema real del agente
  (`zPedidoPuerta` de `local/src/puerta/socket.ts`).
- `/__puerta/canjear?vf=…` acepta el vale firmado (13.6): firma con `pkVales`, sin vencer, del host, de la IP y del
  sistema de ese host, un solo uso (se recuerda hasta que vence; un intento con firma buena lo gasta). El pase nace
  con el tope del vale.
- Un sistema del agente pasa por el mismo control que uno fijo (`inicioInadmisible`): `https`, sin usuario y sin
  apuntar a este servidor (localhost, IP interna o una de sus direcciones, tomadas de sus interfaces al arrancar, o
  la lista `propias`), **en cualquier puerto**. Al conectar se vuelve a revisar con la IP ya resuelta. Un cPanel,
  WHM o webmail **ajeno** en 2083, 2087 o 2096 se admite (para eso están las plantillas `cpanel` y `whm`, Ruling
  28): lo que se rechaza es que el destino sea esta máquina. Con NAT, la IP pública no aparece en las interfaces:
  hay que ponerla en `propias`. Con `permitirInternos` (el destino puede ser esta máquina) los puertos 2083, 2087 y
  2096 se rechazan siempre, porque ahí están el cPanel, el WHM y el webmail reales de este servidor.
  `permitirInternos` nunca viene del agente: solo la opción `soloPruebas` lo pone.

## Reglas dentro del sistema (entrega 2, `src/reglas.ts`, `src/cuerpo.ts`, `src/incluidas.ts`)

Solo para los sistemas que vienen del agente (`Sistema.guardado`); los fijos de la entrega 1 no tienen reglas. Se
aplican después del control de CSRF y antes de `sesiones.de`, en HTTP y en el `upgrade` de WebSocket.

- **Segmentos de punto (Ruling 47):** la puerta no reescribe la ruta. Toda petición (HTTP y WebSocket, en todo
  sistema) cuyo camino crudo tenga un segmento `.` o `..`, o uno que empiece por `.;` o `..;` (parámetros de matriz
  sobre un segmento de punto), también codificados (`%2e`, en cualquier capitalización, una o dos veces), da 400
  (regla `ruta`) y no llega al sistema real (`caminoConPuntos`). Así lo que se decide es siempre lo que se reenvía:
  `/wp-admin/profile.php/..;/x` no puede esconder `profile.php` de las reglas y llegar igual a PHP como `PATH_INFO`.
  Un navegador resuelve `.`, `..` y `%2e` antes de mandar la ruta; `.;x` y `..;x` solo llegan si alguien los escribe.
- **Ruta canónica** (`rutaCanonica` y `analizar`): la única forma de leer una ruta para decidir, pedir la aprobación,
  llevar la cuenta de lo aprobado y mostrarle al dueño. Es el camino normalizado (cada segmento sin
  `;parámetros`, con `//` resueltos y el `%XX` normalizado; los segmentos de punto ya se rechazaron) **más** `?k=v` por
  cada parámetro de enrutamiento de la plantilla presente (`INCLUIDAS[plantilla].parametrosDeRuta`: en WordPress
  `rest_route`, `action` y `page`; en cPanel y WHM `cpanel_jsonapi_module`, `cpanel_jsonapi_func`,
  `cpanel_jsonapi_apiversion` y `api.version`) y, si cambia el método, `_method=` con el método efectivo (ver
  «Método efectivo»), ordenados por nombre, decodificados y normalizados. Los parámetros de enrutamiento se toman de
  la consulta y, en un formulario (urlencoded o multipart), del cuerpo inspeccionado; **nunca de las claves de un
  cuerpo JSON**, porque PHP no enruta por ellas (`rest_route` sale de `$_GET`, `action` de `$_REQUEST`,
  `cpanel_jsonapi_*` de la consulta o del formulario): un JSON con `"page": 2` o un `"action"` objeto o null pasa
  como cualquier otro. Una API que enrutara por una clave de JSON no tendría su ruta canónica completa; ninguna
  plantilla incluida lo hace. Ningún otro parámetro de la consulta entra. Da 400 (regla `ruta`), y no se reenvía
  nada, un parámetro de enrutamiento repetido con valores distintos (en la consulta, en el cuerpo o uno en cada uno:
  PHP toma el último y el dueño no debe aprobar una ruta ambigua), uno en forma de arreglo (`action[]=`) o uno cuyo
  valor pase de 200 bytes (no se recorta: lo que siga al byte 200 no se vería). UAPI (`/execute/Modulo/funcion`) y
  la API 1 de WHM (`/json-api/funcion`) llevan el módulo y la función en el camino, que ya se mira. Una ruta con
  `%2F`, `%5C`, `%00`, un `%` mal formado o controles da 400 (Apache, delante, también rechaza `%2F`). Las palabras
  se buscan en minúsculas en el camino decodificado, con sus `;parámetros` y decodificado dos veces, y en cada `k=v`
  de enrutamiento (también con el valor decodificado y, si es una ruta, resuelto). Lo que pasa sin preguntar se
  reenvía tal como llegó; lo aprobado, con el camino normalizado (el que vio el dueño) y la consulta original. Como no
  hay segmentos de punto, los dos se leen igual para las reglas.
- **Nombres de parámetro** (`nombrePhp`): todo nombre que se compara (`_method`, los de enrutamiento y los de clave)
  se lee, ya decodificado, como lo registra PHP 8 (`php_register_variable_ex`): se corta en el primer NUL, se quitan
  los espacios iniciales y ` ` y `.` pasan a `_` hasta el primer `[`; con un `]` después es un arreglo y cuenta el
  nombre base (lo anterior al `[`); sin `]`, el `[` pasa a `_` y, en el resto, ` `, `.` y `[` también. Así
  `+_method`, `%20_method`, `rest[route` y `+action` son `_method`, `rest_route` y `action`. `_method` se compara
  con su capitalización exacta, como PHP: `_METHOD` o `_Method` son otro parámetro y no cambian el método efectivo.
  Los de enrutamiento se comparan en minúsculas: la ruta canónica lleva también un `REST_ROUTE` que PHP no enruta
  (una aprobación de más), pero nunca pierde uno que sí. Los nombres de clave se prueban crudos y así.
- **Método efectivo:** es el valor de `_method` (en la consulta, o en un campo de formulario o JSON dentro de lo
  inspeccionado) si viene, o el método real. La puerta no sabe si el sistema real le hace caso a `_method`, así que
  cada regla se decide con **lo más restrictivo de los dos**: se dispara si la dispara cualquiera de ellos, y una
  exención por método vale solo si los dos la cumplen (`HEAD` en descargas, `OPTIONS` en todo). Así,
  `GET …/export.php?download=true&_method=HEAD` con las descargas bloqueadas no pasa, y un `_method` en el cuerpo de
  un POST no cambia que es un POST para las reglas. Cuando los dos difieren, la llave de la aprobación y lo que ve el
  dueño los llevan a los dos: el método real y `_method=efectivo` en la ruta canónica
  (`POST /wp-json/wp/v2/users/me?_method=GET`); una aprobación dada para GET no sirve para un POST disfrazado de
  GET, ni al revés. El costo: alguna aprobación de más en los sistemas que sí usan `_method`. Un `_method` que no
  sea GET, HEAD, POST, PUT, PATCH o DELETE, varios distintos o `_method[...]` dan 400 (regla `metodo`). En un
  sistema con reglas se quitan siempre `X-HTTP-Method-Override`, `X-HTTP-Method` y `X-Method-Override` antes de
  reenviar (HTTP y WebSocket): el sistema real nunca las ve, así que no cambian el método. El WebSocket no tiene
  método efectivo: es un GET.
- **Ritmo:** `reglas.ritmoPorMin` peticiones (y aperturas de WebSocket) por persona y sistema en el último minuto,
  ventana deslizante; las rechazadas no cuentan. La siguiente da 429 («Vas demasiado rápido…») y un
  `aviso('ritmo')` al agente, a lo sumo uno cada 10 minutos por persona y sistema.
- **Campo de clave:** se bloquea (403, «… cambiar la clave o el correo no se puede desde la puerta») todo envío cuyo
  cuerpo lleve un campo con nombre de clave (`NOMBRE_DE_CLAVE = /pass|pwd|clave|contrase/i`, sobre nombres, nunca
  valores), con cualquier método, y toda petición (también GET y HEAD) con un parámetro así en la consulta. Nombres
  decodificados como los leería el sistema: urlencoded (`+`, `%XX`, separadores `&` y `;`), multipart (`name=` con o sin
  comillas, escapes, `name*=` de RFC 5987, cabeceras plegadas, en cualquier capitalización, y además toda cabecera
  `Content-Disposition` suelta) y JSON (claves a cualquier profundidad, con `\uXXXX`, también un JSON cortado). Cada
  nombre se prueba crudo, decodificado y decodificado dos veces, y cada forma también como la registra PHP. El
  `Content-Type` se corta como lo corta PHP: sin importar mayúsculas, en `;`, `,` o espacio; con varias cabeceras
  `Content-Type` o un valor unido con comas, se inspecciona bajo cada candidato. La frontera multipart se toma de
  **cada** aparición de `boundary` (también dentro de otra palabra, como `xboundary=`, porque PHP toma la primera
  subcadena), hasta `,`/`;` y también hasta `;` solo. Para que la inspección (síncrona) tenga un costo acotado, un
  `Content-Type` que sume más de 1 KiB o dé más de 8 fronteras distintas recibe 400 (regla `clave`) y no se reenvía
  nada. Un tipo que no se reconoce (XML, GraphQL, `text/plain`, sin tipo, uno inventado) se lee con las tres sintaxis
  (en urlencoded solo cuentan los pares con `=`); solo los binarios conocidos (`application/octet-stream`, `zip`,
  `gzip`, `pdf`, `image/*`, `audio/*`, `video/*`, `font/*`…) pasan sin mirar. Se eligió leer en vez de rechazar con 415
  porque rompe menos sistemas reales: un 415 tumbaría todo XML-RPC, SOAP o GraphQL, y la lectura solo bloquea si aparece
  un nombre de clave. Los cuerpos en trozos (`chunked`) se leen igual. La inspección retiene hasta **256 KiB** antes de
  abrir la conexión al sistema real; después, lo leído vuelve al flujo y el resto sigue con contrapresión. Un cuerpo con
  `Content-Encoding` (comprimido) de un tipo inspeccionable no se puede revisar: 415. Más de 60 s sin recibir bytes
  mientras se leen esos 256 KiB: 408.
- **Rutas sensibles** (salvo un `OPTIONS` sin otro `_method`, la consulta previa de CORS): las palabras genéricas
  (`password`, `passwd`, `security`, `2fa`, `twofactor`, `email`, `api-token`, `api_token`, `users/new`, `user-new`),
  las de `INCLUIDAS[plantilla]` y `reglas.sensibles`, sobre la ruta canónica. La petición espera abierta (hasta 60 s) a
  `Autoridad.ruta(persona, sistema, método real, ruta canónica, clase)`; aprobada, se reenvía **exactamente ese camino**
  (más la consulta original), y esa misma combinación (con la clase) pasa sin preguntar durante 10 minutos. Rechazada o
  sin respuesta: 403 «Quien administra … no aprobó esta acción.»; con la bóveda cerrada, su página. Mientras espera, el
  cuerpo no va al sistema real: en memoria queda a lo sumo lo leído para la inspección (256 KiB) y el resto se queda en
  el socket de la persona por contrapresión. Dos peticiones iguales a la vez comparten un solo pedido al agente, pero
  **cada petición cuenta**: una persona puede tener hasta 8 peticiones esperando (la novena, 429) y la puerta entera
  hasta 64 (la siguiente, 503 «La puerta está ocupada»). Los cuerpos retenidos para la inspección suman a lo sumo **16
  MiB** en toda la puerta; lo que no cabe recibe ese 503 (regla `clave` en el registro). Una página propia de la puerta
  nunca retiene el cuerpo: lo leído se suelta al responderla. Un `cortar` o la persona que se va abortan la espera al
  instante; la suspensión (90 s sin sincronizar) la aborta a lo sumo en un segundo con la página de la suspensión.
  Después no se reenvía nada; un corte borra además las aprobaciones vigentes de esa persona, y un cambio del sistema
  las de ese sistema. HTTP y WebSocket usan la misma espera (`aprobarRuta`).
- **Descargas** (`reglas.descargas`): una respuesta con `Content-Disposition: attachment`, o una ruta de descarga de la
  plantilla (`backup`, `download`, …). `permitir` pasa; `bloquear` da 403 «Las descargas de … están bloqueadas.» y no
  sale ni un byte del archivo (la respuesta del sistema se descarta sin leer); `pedir` espera la aprobación (clase
  `descarga`) con la respuesta del sistema retenida sin leer. Un `HEAD` queda exento solo si no trae otro `_method` (ver
  «Método efectivo»).
- **Registro:** la línea de una petición en la que intervino una regla lleva `regla` (`clave`, `sensible`,
  `descarga`, `ritmo`, `ruta` o `metodo`), también si la aprobación llegó. Nunca el cuerpo, los valores de la
  consulta ni las cabeceras.
- **Calce:** deshabilita los `input[autocomplete~="new-password" i]` al cargar y cada vez que cambia el documento.
  Probado solo con un DOM de mentira, no en un navegador.
- **No cubre (límites declarados):** un campo de clave, un `_method` o un parámetro de enrutamiento después de los
  primeros 256 KiB del cuerpo; la sintaxis propia de XML, GraphQL, XML-RPC, SOAP y otras (se leen con las tres
  sintaxis conocidas: un `<password>` de XML o un argumento de GraphQL no se ven) y los mensajes de WebSocket;
  nombres de campo que el sistema derive de otra forma (desde el valor de otro campo, o en otra codificación); las
  palabras sensibles en parámetros de la consulta que no son de enrutamiento; una descarga servida con
  `Content-Disposition: inline; filename=…` o como `application/octet-stream` sin `Content-Disposition` fuera de
  las rutas de la plantilla (cuenta como no descarga). Las listas de `INCLUIDAS` (palabras sensibles, de descarga
  y parámetros de enrutamiento) **no están verificadas** contra cPanel, WHM ni WordPress reales hasta la campaña de
  medición. Los nombres de clave también bloquean campos legítimos que se llamen así (`bypass`, `passport`).

## Escalones de la entrada, `campos`, ajustes y salir (entrega 2, `src/entrada/`, `src/ajustes.ts`, `src/sesiones.ts`)

- **Orden de la entrada con Chromium:** 1) la receta enseñada por el dueño (`guardado.receta`: tres selectores CSS y
  uno opcional para el código de un solo uso), 2) la receta de la plantilla (`INCLUIDAS[plantilla].receta`), 3) la
  detección genérica de la entrega 1. La enseñada que no encuentra un selector da `sin-campos`: no se adivina. La de
  la plantilla, si la página ya no es como se esperaba, sigue con la genérica.
- **Los selectores se usan solo como CSS** (`document.querySelector` dentro de la página): ni XPath ni los otros
  motores de Playwright ni nada que se evalúe como código; largo de 1 a 200. Solo la página principal.
- **La clave nunca se escribe** (receta enseñada o de plantilla) en una página que no sea del ORIGEN EXACTO de `inicio`
  (o del origen https, puerto por defecto, de un host listado en `permitidos`), ni en un formulario cuyo destino
  (`getAttribute('action')`, el `formaction` del botón, con la base del documento) caiga fuera de eso: un subdominio
  cualquiera u otro puerto da `sin-campos`. Un código de un solo uso exigido sin semilla también da `sin-campos`
  (comprobado antes de escribir; no activa la espera por rechazos ni el aviso de clave cambiada). Una receta enseñada no aprende ni devuelve receta HTTP.
- **`campos`:** el evento `{t:'campos', n, inicio}` abre `inicio` con `Entradas.sondear` y contesta con
  `puerta.resultado(n, …)`: `{ok:true, campos:[{selector, clase, etiqueta}]}` (hasta 24, etiqueta de hasta 64
  caracteres en texto plano, el conjunto bajo 16 KiB) o `{ok:false, mensaje}` con un texto fijo. Nunca un valor, el HTML
  ni el texto de un error. El `inicio` pasa por la misma guarda que el de un sistema (`inicioInadmisible` y la red
  vigilada del navegador): nunca este servidor, en ningún puerto; plazo total de 30 s contando la espera en la cola de
  Chromium, y el plazo es estricto (se contesta al cumplirse; la limpieza del navegador sigue aparte); hasta 4 revisiones
  a la vez (la quinta contesta «ocupada»), pero solo la mitad de los cupos de Chromium (mínimo 1) trabaja en revisiones:
  las entradas de personas no esperan por ellas.
- **Ajustes (`Ajustes`):** dos respuestas seguidas que no se pudieron descomprimir dejan al sistema 1 h con
  `accept-encoding: identity`; una buena corta la racha. Solo en memoria; `resumen(idSistema)` da líneas de texto fijo
  para el panel. La clase `csp` se anota y se muestra, sin efecto: la puerta nunca relaja la CSP de un sistema.
- **Avisos:** una entrada que el sistema rechaza con la misma clave que antes sirvió manda `clave-cambiada`; cualquier
  otro fallo de la entrada con Chromium (`rechazada` sin éxito previo, `sin-campos`, `tiempo`, `navegador`) manda
  `entrada-fallida`. Un aviso por intento (los intentos ya van espaciados por la espera de la entrada); el agente
  deduplica. La puerta guarda, por sistema, solo un HMAC con llave al azar de la clave que sirvió.
- **Salir del sistema real:** al cerrarse una sesión (la persona pulsa «Salir», un `cortar`, el sistema quitado o
  cambiado por `config`/`vigentes`, vencimiento o apagado) la puerta hace un `GET` a `reglas.salir` o, si no hay, al
  `salir` de la plantilla, con las cookies del frasco (que se vacía después). Primero muere el pase y la sesión de la
  puerta; la salida corre aparte y nunca frena el cierre. Va por la guarda de destinos (`salidaPara` con las
  direcciones propias), sin seguir redirecciones, con 5 s como máximo y 8 a la vez; solo a una ruta del mismo origen
  que `inicio`. Un fallo deja el mensaje fijo «puerta: no se pudo cerrar la sesión en el sistema real». Una sesión que
  nace mientras la cierran también sale.
- **Vencimiento:** una sesión real sin uso por 15 min, o con más de 8 h, se cierra (y sale) en el pulso de 5 min.
- **Al apagar** (`cerrar()`): se sale de todos los sistemas esperando como máximo **6 s en total**; lo que no
  alcanzó se corta y las que seguían en cola no se piden.

## Escalón 4: la persona entra y la puerta pone la clave (entrega 2, `src/ficha.ts`, `calce/calce.ts`)

Para sistemas con CAPTCHA o código por SMS (`guardado.entrada === 'persona'`).

**Qué cubre:**

- **Sin Chromium:** la sesión nace vacía (`porEntrar`). Para crearla se pide la clave al agente solo para saber que la
  persona puede entrar hoy (sin jornada: `faltaJornada`, sin tocar el sistema), el usuario que escribe el calce y la
  huella con que se tacha; la clave no se guarda. La página de entrada real pasa por la puerta como cualquier otra.
- **La ficha:** `sys-ficha-` y 22 caracteres base64url (16 bytes al azar), de un solo uso, 10 minutos, atada a la
  persona y al sistema. Cada página HTML que se sirve mientras la persona no entró trae una ficha nueva y el usuario en
  la configuración del calce (hasta 16 vivas por persona y sistema, 4096 en total; se olvidan las más viejas). Nunca la
  clave. El calce escribe el usuario (si el campo está vacío) y la ficha: en los campos de la receta (enseñada o de la
  plantilla) o, si no hay, en el primer `password` que no es de clave nueva y el campo de usuario de su formulario. El
  de clave queda de solo lectura, sin autocompletar, y antes de cada envío la ficha vuelve a su lugar; también en
  formularios que aparecen después (vigila el documento).
- **El envío:** con un cuerpo completo de hasta 256 KiB (lo inspeccionado), `Content-Type` único y de un solo formato
  (urlencoded, multipart con una sola frontera posible o JSON que se puede leer entero), la ficha como valor completo de
  UN solo campo, con nombre de clave (`NOMBRE_DE_CLAVE`), que no se repite (ni como lo registra PHP), en un método que no
  es GET/HEAD/OPTIONS y hacia el ORIGEN EXACTO de `inicio` o el origen https de un host de `permitidos` (Ruling 36).
  Entonces la puerta pide la clave al agente (con su permiso de ahora: sin jornada, `faltaJornada`), la pone en el
  lugar de la ficha codificada como pide el formato, y comprueba que el cuerpo se lee igual (los mismos nombres y
  valores salvo ese). `Content-Length` se rehace. Solo ese campo queda exento de la regla del campo de clave; las rutas
  sensibles, el ritmo, las descargas y todo lo demás siguen aplicando.
- **Falla cerrada (403, `fichaInvalida`, regla `ficha` en el registro):** una ficha usada, vencida, ajena (de otra
  persona u otro sistema), metida dentro de un valor más largo, escrita de otra forma (%XX, `\uXXXX`), en dos campos, en
  un campo repetido o que no es de clave, en un cuerpo de más de 256 KiB, en un sistema sin entrada de la persona, con la
  sesión ya adentro, hacia otro origen, en la consulta o en una cabecera (también al abrir un WebSocket). Toda ficha que
  aparece queda gastada, sirva o no. Lo que pasa en flujo (cuerpos que no se inspeccionan y lo que sigue a los primeros
  256 KiB, en todo sistema) va por un vigía que retiene 31 bytes: si aparece una ficha, no sale ni a medias, la
  petición al sistema real se corta y la persona recibe el 403. La ficha nunca queda en el registro.
- **Una sola ficha por sesión (Ruling 48):** desde que un envío con ficha sale hacia el sistema real, esa sesión no
  recibe más fichas (ni el calce escribe ninguna) y ningún otro envío con ficha sale, sea cual sea la respuesta. La
  exención de la regla del campo de clave vale solo para ese envío. Para otro intento (CAPTCHA mal escrito, clave
  rechazada) la persona vuelve a entrar desde el portal: al canjear un vale firmado nuevo, la sesión que ya gastó su
  ficha se suelta (con su intento de salida real) y la siguiente página trae una sesión nueva con ficha.
- **Redirección tras el envío (Ruling 54):** si el sistema contesta el envío con una redirección a un origen suyo, no
  se concluye nada todavía (se aplaza al ver las cabeceras). Decide la primera página HTML que el navegador pida
  después (las redirecciones propias intermedias no cuentan, ni una respuesta que ya venía en camino antes del envío):
  si es una página de entrada (la de `inicio`, una que entregó ficha a esa sesión o la del envío) y trae un campo de
  clave, es un rechazo; otra página con respuesta 2xx (también una de dentro con un «confirma con tu clave») es la
  entrada, con esa página como llegada; una página de error sin campo de clave no decide. Si nada decide en 30 s,
  queda como entrada, pero sin borrar los rechazos acumulados y con la espera base (60 s) antes de otra entrada. Soltar
  la sesión con la conclusión aún aplazada (volver a entrar desde el portal, salir, un corte) cuenta como un rechazo,
  sin aviso. La espera por rechazos sobrevive a la salida de la propia persona (un corte del dueño sí la reinicia). Límites conocidos: un sistema que rechaza
  llevando a otra página sin campo de clave no se distingue de una entrada; y donde la entrada y la llegada comparten
  ruta, cualquier campo de clave en la página de llegada se toma por rechazo.
- **Tras el envío:** solo es un rechazo si la respuesta vuelve a mostrar un campo de clave: espera creciente (60 s,
  doblando hasta 15 min; durante ella la sesión nueva no se arma y la persona ve «No pudimos entrar») y aviso
  `entrada-fallida`. Nunca `clave-cambiada`: la puerta no sabe si falló la clave o el CAPTCHA. En cualquier otro caso,
  o si no se puede saber, la persona entró: la sesión queda como cualquier otra (cookies en el frasco, llegada = la
  `Location` del mismo origen o la página del envío, sin la clave; el agente de usuario es el del navegador de la
  persona; vale la regla del campo de clave), **haya o no** una cookie HttpOnly nueva: un PHP con su configuración por
  defecto (`PHPSESSID` legible y sin regenerar) o una entrada en dos pasos no la ponen. Sin aviso.
- **Posiblemente dentro:** desde que el envío con ficha salió, al cerrar o cortar esa sesión (también si se rechazó, o
  si se suelta al volver a entrar desde el portal) **siempre** se intenta la salida real del sistema con todas las
  cookies que la puerta conoce de ella (`reglas.salir` o la de la plantilla; sin ruta de salida no hay intento).
- **Sin caché:** mientras la sesión está por entrar, la puerta quita `If-None-Match` e `If-Modified-Since` hacia el
  sistema real (un 304 dejaría en el navegador una página con una ficha vieja), y la página en la que escribe una ficha
  sale con `Cache-Control: no-store` y sin `ETag`, `Last-Modified` ni `Expires`.
- **Tachado:** la clave se tacha en los cuerpos de texto de las respuestas de ese sistema mientras dura la sesión
  (también la página de entrada), con el tachador en flujo de la entrega 1 y la huella de la clave; con algo que tachar,
  un `Content-Encoding` que la puerta no sabe abrir da 502.

**Qué no cubre:**

- reCAPTCHA y Turnstile de sistemas ajenos (validan el dominio) y los sitios que cifran o resumen la clave en el
  navegador antes de enviarla: son del escalón 5 o quedan fuera.
- Un formulario cuyo campo de clave no tiene nombre de clave (`p`, `secreto`, nombres al azar), o un login que envía a
  otro origen no declarado en `permitidos`, da 403: no se adivina.
- Antes de entrar, la persona puede mandar la ficha a cualquier ruta del origen exacto en un campo con nombre de clave:
  un sistema que deja cambiar la clave sin sesión (formularios de «clave vencida») o que reenvía lo recibido por correo
  la recibiría ahí. Las rutas sensibles (`password`, `security`, ...) siguen pidiendo la aprobación del dueño.
- El vigía en flujo busca la ficha cruda: escrita con %XX después de los primeros 256 KiB, en un cuerpo comprimido de
  un sistema sin reglas (con reglas, un cuerpo comprimido da 415) o en un mensaje de WebSocket no se ve.
- **Límite que queda (decisión abierta con Neri):** si el sistema entrega su sesión en una cookie legible (el caso
  PHP) o en un token del cuerpo, esa sesión vive también en el navegador de la persona, que puede copiarla y usarla
  directo contra el sistema real, sin reglas ni registro; un corte no la saca del sistema real más allá del intento de
  salida (y sin ruta de salida, ni eso). Un error sin campo de clave cuenta como entrada (la sesión se cae después o la
  persona vuelve a entrar desde el portal). **El escalón 4 no debe usarse con sistemas reales hasta decidirlo con
  Neri.**
- El JavaScript de la página real puede leer la ficha (no la clave): no le sirve a nadie más que a esa persona, una vez.

## Prueba diaria de salud y campaña de medición (entrega 2, `src/salud.ts`, `campana/`)

- **`probar`:** el evento `{t:'probar', n, idSistema}` lo emite el agente (orden firmada del dueño o su reloj
  diario). La clave de la prueba sale solo con ese `n` (`claveDePrueba`, un solo uso, 5 minutos): la puerta nunca la
  pide por su cuenta. La puerta entra sola con Chromium (`Entradas.entrarDePrueba`: toma antes un cupo de sondeo, así
  que las entradas de personas no esperan), abre hasta 3 pantallas con GET por enlaces del mismo origen (sin salir,
  borrar ni archivos) y sale del sistema real como cualquier sesión. Contesta `puerta.resultado(n, {ok, nota})` con
  notas fijas (nunca la clave, el usuario, una dirección ni el texto de un error). Un sistema de entrada `persona`
  (escalón 4) no tiene entrada sola: contesta `ok` con «No se prueba sola».
- **`Vigia`:** guarda la última salud por sistema. `alTenerJornada(sistemas)` (la puerta lo llama tras cada lista de
  sistemas buena, es decir con la bóveda abierta) prueba una vez cada 24 h por sistema, pero solo puede correr con un
  `n` pendiente: sin evento del agente no hay clave y la prueba «no pudo correr» (no cambia la salud ni cuenta como
  hecha). El cambio de resultado (y el primero de cada sistema) llama a `alCambiar`; la puerta manda `aviso('salud')`
  solo cuando el resultado es malo, así que de bien a mal avisa una vez y de mal a mal no repite. El agente manda
  además su propio aviso por la prueba del reloj (13.3): puede llegar doble, el agente limita uno cada 10 minutos.
- **Campaña (`campana/`):** `node campana/correr.mjs campana.json` mide por sistema los cinco controles y cinco
  medidas. Se escribe y se prueba contra sistemas de mentira (`test/campana.test.ts`); **no se corre contra nada
  real** en este plan. Ver `campana/LEEME.md`.

## Huecos conocidos de la entrega 1

- **Cookies con `Domain=<dominio de la puerta>`:** una cookie que el JavaScript de un sistema ponga con el
  dominio de la puerta llega a los hosts de los demás sistemas, y `sincronizar` la acepta como valor nuevo de
  una cookie legible homónima; también permite llenar de cookies a los demás («bomba de cookies»). Es la
  consecuencia aceptada de dejar fuera la Public Suffix List para el dominio de la puerta.

## Lo que falta (con Neri)

- Comprar el dominio de la puerta y apuntar el DNS comodín.
- Instalar con root (`instalar.sh --puerta <dominio>`), el host virtual de Apache y el certificado comodín
  (`instalar/`; nada de eso se ha corrido).
- Emparejar el teléfono real, dar de alta a una persona real y entrar desde un iPhone y un Android.
- La campaña con sistemas reales en un servidor de pruebas aparte (`campana/`), y su informe de medidas.

## El servicio (`bin/puerta.mjs`, `src/arranque.ts`)

`node bin/puerta.mjs` (o `npm run servir`) arranca la puerta con el agente como autoridad. Lee **solo variables de
entorno**; no acepta argumentos (un secreto en la línea de comandos lo ve `ps`).

| Variable | Por defecto | Qué es |
|---|---|---|
| `PUERTA_DOMINIO` | (obligatoria) | el dominio de la puerta: minúsculas, sin esquema, sin ruta ni puerto |
| `PUERTA_PUERTO` | `3060` | entero de 1 a 65535; escucha solo en `127.0.0.1` |
| `PUERTA_SOCKET` | `/run/santo/puerta.sock` | el socket de la puerta del agente (§13.7) |
| `PUERTA_ESTADO` | `/var/lib/santo-puerta` | carpeta del secreto y del registro (modo 700) |
| `PUERTA_CHROMIUM` | `/usr/bin/chromium` | ejecutable de Chromium para las entradas |
| `PUERTA_SANDBOX` | `1` | `1` deja el sandbox de Chromium; `0` lo quita (`--no-sandbox`). Las pruebas usan `0` |
| `PUERTA_PROPIAS` | (vacía) | opcional: IP públicas de este servidor, separadas por comas. Con NAT la interfaz de red no las muestra y la puerta rechaza todo destino que sea este servidor; estas se suman a las de sus interfaces |

- `<estado>/secreto`: 32 bytes al azar, modo `600`, creado la primera vez y reutilizado después (de él salen los
  subdominios opacos: si cambia, cambian todos). Si existe con otro modo, no mide 32 bytes o es un enlace, el
  arranque falla; nunca se regenera solo.
- `<estado>`: si no existe se crea con modo `700`; si existe y tiene acceso de grupo u otros, el arranque falla.
- `<estado>/registro.jsonl`: modo `600`. No lleva secretos. El panel del dueño lee de ahí sus últimas 50 filas
  (evento `registro` del socket, §13.7), filtradas por persona o por sistema.
- Al arrancar, antes de escuchar, la puerta lanza Chromium una vez con su configuración real (`PUERTA_CHROMIUM`,
  `PUERTA_SANDBOX`) y abre una página en blanco, sin red (`comprobarChromium`, plazo de 30 s). El resultado es el campo
  `chromium` de `/__puerta/salud`: si no se pudo lanzar (por ejemplo, el sandbox bloqueado por el filtro de llamadas de
  la unidad), la salud da 503 y `ok: false`, y las entradas con Chromium, `campos` y `probar` no van a funcionar. Sin
  esa opción (las pruebas) la salud tampoco dice que está bien.
- SIGTERM y SIGINT cierran limpio: las sesiones salen de los sistemas reales (6 s como máximo), se cierra Chromium
  y se suelta el socket; si todo eso pasa de 20 s, el proceso sale igual con código 1. Un fallo de arranque sale
  con código 2 y un mensaje en español.
- Necesita lo construido: `npm run construir` (`dist/`), `node calce/construir.mjs` (`dist-calce/`) y `npm run construir`
  en `nucleo/`. Si falta algo, el ejecutable lo dice y sale con 2.
