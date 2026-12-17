# La puerta (`@santo-y-sena/puerta`)

Proxy inverso que deja usar un sistema web sin que la contraseña ni la cookie de sesión real lleguen al
navegador de la persona. Licencia AGPL-3.0-only.

Estado: entrega 1 en construcción. Reglas y valores del pase, el vale y los subdominios en
`../protocolo/ESPECIFICACION.md` (sección 12).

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
- Límite conocido: una racha de más de ~1 KB de caracteres de URL sin ningún separador no es texto
  normal; ahí se corta por ventana y un origen que justo la cruce podría quedar sin traducir.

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
  `salud` (solo en `salud.<dominio>`). Cualquier otra ruta bajo el prefijo da 404 de la puerta.
- La IP del pase sale de `ipDe`: la última de `X-Forwarded-For` solo si el par del socket es local.
- Los cuerpos van en flujo (`pipeline`), en los dos sentidos. Si la persona se va, se aborta la petición al
  sistema real; si el sistema se corta a medio cuerpo, se corta también la conexión con la persona.
- Con una sesión viva, la página de entrada del sistema no se muestra: un GET a ella lleva a la página de
  llegada.
- Sesión vencida: un GET se repite una vez tras volver a entrar; si la ruta llevaba un segmento que cambió
  entre la llegada vieja y la nueva (un token de sesión, como el `cpsess` de cPanel), se redirige a la misma
  ruta con el segmento nuevo en vez de repetirla. Lo que no es GET/HEAD sin cuerpo no se repite: 409. A lo
  sumo 3 reentradas por minuto por persona y sistema; después, la página de entrada fallida.
- Una ruta o consulta de salida (`logout`, `salir`, …) no se reenvía: cierra la sesión y el pase de la
  persona en ese sistema (la sesión del sistema real no se cierra: vence sola).
- **Límite conocido:** la configuración del calce sale antes de leer el cuerpo, así que un hermano que se
  descubre por primera vez en una página entra en `hermanosSinPase` desde la página siguiente.
- `bin/puerta-prueba.mjs` carga `dist/` (`npm run construir`) y el calce construido.
