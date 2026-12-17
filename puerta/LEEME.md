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
