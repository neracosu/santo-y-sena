# Librerías para tus programas (fase 4)

Un programa tuyo (un sitio PHP, un servicio Node) necesita una clave para trabajar: la de su base de datos, la de
una pasarela, un token. Con estas librerías, en tu código y en tu repositorio queda solo un **nombre** (el alias);
el valor lo pide el programa a la caja y lo recibe en memoria.

```php
$pdo = Secreto::pdo($dsn, $usuario, 'tienda-db');   // la clave ni siquiera pasa por tu código
$token = Secreto::get('pasarela');                  // o el valor, para lo que no sea PDO
```

Instaladas quedan en `/opt/santo/librerias` (de root, solo lectura):

- `php/Secreto.php`: un archivo, sin dependencias, PHP 8.2 o superior (con uno anterior se niega a cargar: ver
  [PHP](#php)).
- `node/secreto.mjs`: un módulo ESM, sin dependencias (con sus tipos en `secreto.d.mts`).

## Antes de usarla: qué protege y qué no

Léelo completo. Una credencial de tipo `programa` es distinta de las demás (`ssh`, `mysql`, `http`): es el único
tipo cuyo valor **la caja entrega**.

**Protege contra:**

- el repositorio publicado (en el código solo está el alias);
- el respaldo de la carpeta del sitio (no hay `.env` con la clave);
- el archivo leído por error (un `cat`, una captura, un zip que alguien manda);
- el historial (de git, de la terminal, de la conversación con la IA).

**No protege contra:**

- **Código plantado en tu mismo usuario.** Una credencial `programa` la puede pedir **cualquier programa que corra
  con tu usuario**, incluida la IA y un sitio comprometido de esa cuenta. Nadie la aprueba cada vez: un sitio tiene
  que poder arrancar después de un reinicio sin una persona delante. Por eso, lo que solo usas tú o la IA (un
  servidor por SSH, una base que consultas a mano, una API) se guarda con los otros tipos, que nunca se revelan.
- **Quien sea `santo` o root en el servidor.** Las credenciales `programa` viven en una «caja de programas» aparte
  de la bóveda: un archivo cifrado (XChaCha20-Poly1305) cuya llave está en la carpeta de estado del agente
  (`/var/lib/santo`, usuario `santo`, modo 600), porque el agente tiene que abrirla solo al arrancar. Tu usuario
  normal no puede leer ese archivo, solo pedir por el socket; `santo` y root sí pueden leerlo. La frase de la
  bóveda y el teléfono no cifran esta caja.
- **Lo que tu programa haga con la clave.** Si la escribe en un registro, la manda en un error o la deja en un
  volcado de memoria, la librería no puede evitarlo.

Lo que sí tienes para acotar el daño: las entregas quedan en `santo registro` (alias y hora, nunca el valor);
`santo pausar <alias>` corta las entregas al instante y sin frase; y `santo rotar <alias>` cambia el valor.

**No hay tope de entregas.** Un sitio PHP pide la clave en cada petición web, así que un tope por minuto solo
serviría para tumbar el sitio cuando tiene visitas (o cuando un bot insiste), y a quien quiere robar la clave le
basta con pedirla una vez. En el registro, para que no crezca una línea por visita, las entregas se agrupan por
alias y por minuto: la primera de cada minuto se anota al momento y las demás salen en una línea de resumen
(«N entregas más hasta esa hora»).

**Pausar no pide frase, y eso tiene un costo.** Cualquier programa de tu usuario (también código plantado) puede
pausar una credencial y dejar a tu sitio sin su clave, y para reanudarla hace falta una persona con la frase. Se
eligió así porque cortar tiene que ser fácil; si un sitio amanece con `pausada`, mira `santo registro` (la pausa
queda anotada) antes de reanudar.

## Crear la credencial

En tu terminal (nunca dentro de la IA):

```
santo agregar programa tienda-db            # muestra el aviso, lo confirmas y escribes el valor sin eco
santo agregar programa tienda-db --archivo ~/clave.txt    # o lo lee de un archivo y ofrece borrarlo
```

El alias de una credencial de programa lleva solo minúsculas, números, guion y guion bajo (hasta 64, y empieza por
letra o número). Agregar pide a la persona: la frase de la bóveda o, con la bóveda abierta y un teléfono
emparejado, la aprobación en el teléfono. Un programa no puede crear ni cambiar credenciales: solo leer las que tú
pusiste.

```
santo lista                  # las muestra como «programa», activas o pausadas (nunca el valor)
santo pausar tienda-db       # deja de entregarla (sin frase: cerrar siempre es fácil)
santo reanudar tienda-db     # vuelve a entregarla (pide la frase)
santo rotar tienda-db        # valor nuevo, sin eco (frase o teléfono)
santo quitar tienda-db       # la borra (pide la frase)
santo registro               # las entregas, con su hora
```

No hay ningún comando ni herramienta de la IA (MCP) que muestre el valor.

## El proceso tiene que tener el grupo `santo-uso`

El usuario con el que corre tu programa tiene que poder abrir el socket del agente (`/run/santo/agente.sock`), es
decir, estar en el grupo `santo-uso`: es el usuario normal que se indicó al instalar. Pero no basta con que el
usuario esté en el grupo: **lo tiene que tener el proceso**, y un proceso solo adquiere sus grupos cuando arranca
desde una sesión nueva.

- **Un proceso que ya estaba corriendo cuando se instaló santo no tiene el grupo**, y tampoco lo tienen los
  procesos que él lance. Pasa con todo lo que vive mucho: un gestor de procesos de Node (PM2 y parecidos) y todos
  los servicios que maneja, PHP-FPM, lsphp, un `cron` o un `screen`/`tmux` abierto de antes. Hasta que ese
  proceso se reinicie **entero** desde una sesión nueva, la librería dará `sin-permiso`. Recargar o reiniciar
  solo tu aplicación dentro del gestor no sirve: el que tiene que arrancar de nuevo es el gestor (el demonio),
  porque de él heredan los grupos sus hijos.
- **Cómo comprobarlo.** Busca el PID del proceso que atiende tu programa y mira sus grupos:

  ```bash
  getent group santo-uso               # el número del grupo (el tercer campo)
  grep Groups /proc/<pid>/status       # ese número tiene que estar en la lista
  ```

  Si el número no está, ese proceso no puede hablar con el agente aunque `id` en tu terminal sí muestre el grupo.
- **Reiniciar un gestor de procesos compartido tumba todo lo que maneja**, no solo tu sitio: por unos segundos se
  caen todos los servicios de ese gestor. Planifícalo (una hora de poco uso, avisar a quien dependa de ellos) y
  comprueba después que todos volvieron. Lo mismo vale para el PHP del servidor (PHP-FPM, lsphp): lo reinicia
  quien administra el servidor.
- **Hosting con jaula (CageFS y parecidos).** Desde dentro de la jaula tienen que verse dos cosas: la carpeta del
  socket (`/run/santo`) y la de las librerías (`/opt/santo/librerias`). Si no se ven, PHP no puede hacer el
  `require` o la librería da `sin-agente` aunque el servicio esté corriendo. En `local/instalar/LEEME.md` está
  cómo agregarlas a la jaula (lo hace root).

## PHP

```php
<?php
require '/opt/santo/librerias/php/Secreto.php';

use SantoYSena\Secreto;
use SantoYSena\ErrorSecreto;

// la conexión, con la clave de la credencial «tienda-db»; el valor no pasa por tu código
// lanza SantoYSena\ErrorSecreto si no se puede obtener la clave, y PDOException si la conexión falla
$pdo = Secreto::pdo('mysql:host=localhost;dbname=tienda;charset=utf8mb4', 'tienda_app', 'tienda-db');
```

- `Secreto::pdo(string $dsn, string $usuario, string $alias, array $opciones = []): PDO` abre la conexión con la
  clave de `$alias`. Es la forma recomendada para una base de datos: tu código nunca tiene el valor en una
  variable, así que no puede acabar en un `var_dump` ni en un registro. Los errores de PDO salen como excepciones
  (`PDO::ERRMODE_EXCEPTION`) salvo que `$opciones` diga otra cosa. Si la conexión falla, lanza una `PDOException`
  nueva con el mismo mensaje y código, sin la excepción original ni su traza.
- `Secreto::get(string $alias): string` devuelve el valor, para lo que no sea PDO (un token, la clave de una
  pasarela).
- `Secreto::intentar(string $alias): ?string` devuelve `null` en vez de lanzar.
- `Secreto::olvidar(): void` borra lo guardado en la memoria del proceso.

**En PHP es una vez por petición, no por proceso.** En un sitio web PHP empieza de cero en cada petición: lo que
la librería guarda en memoria dura esa petición y nada más. Cada petición que use la clave la pide al agente una
vez (un intercambio corto por un socket local), y eso es lo esperado: el agente no pone tope.
Dentro de una misma petición, o en un script de larga vida (un `cron`, un trabajador de cola), sí se pide una
sola vez.

**PHP 8.2 o superior.** Con un PHP anterior, `require` lanza un `RuntimeException` que lo dice y la librería no
funciona. El motivo: antes de 8.2, cuando una conexión falla (PDO, mysqli), la traza de la excepción lleva la
contraseña entre sus argumentos, y una excepción sin capturar la escribe en el `error_log` del sitio. Desde 8.2
PHP marca ese argumento como sensible y lo tacha. Las versiones anteriores a 8.2 ya no reciben parches de
seguridad.

Si algo falla, `ErrorSecreto` trae un mensaje en español, que nunca lleva el valor, y en `$e->clave` qué pasó:

| `clave` | Qué pasó |
|---|---|
| `alias-invalido` | El alias no tiene la forma permitida (no se manda nada al agente). |
| `sin-agente` | No se pudo conectar con el socket: el servicio no corre, o el socket no se ve desde donde corre el programa (una jaula). |
| `sin-permiso` | El socket está, pero este proceso no puede abrirlo: le falta el grupo `santo-uso` (ver [arriba](#el-proceso-tiene-que-tener-el-grupo-santo-uso)). |
| `tiempo` | El agente no respondió en 3 s. |
| `protocolo` | La respuesta no se entiende (cortada o con otra forma). |
| `no-existe` | No hay una credencial de programa con ese alias (o existe, pero es de otro tipo: no se distingue). |
| `pausada` | Está pausada (`santo reanudar <alias>`). |
| `no-disponible` | El agente no pudo abrir su caja de programas. |

```php
try {
    $clave = Secreto::get('pasarela');
} catch (ErrorSecreto $e) {
    error_log('Sin la clave de la pasarela: ' . $e->clave);   // nunca el valor
    http_response_code(503);
    exit;
}
```

No guardes el valor en la sesión, en un archivo ni en una caché compartida, y no lo pases a `var_dump`, a un
registro ni a un mensaje de error: ahí deja de estar protegido. En producción, `display_errors=Off`: los errores
van al registro, no al visitante. Si pasas el valor a una función tuya, márcalo con `#[\SensitiveParameter]` para
que tampoco salga en las trazas:

```php
function cobrar(#[\SensitiveParameter] string $claveDeLaPasarela, int $monto): void { /* ... */ }
```

## Node

```js
import { secreto, intentar, olvidar, ErrorSecreto } from '/opt/santo/librerias/node/secreto.mjs';
import mysql from 'mysql2/promise';

const conexion = await mysql.createConnection({
  host: 'localhost',
  user: 'tienda_app',
  database: 'tienda',
  password: await secreto('tienda-db'),   // rechaza con ErrorSecreto si no se puede obtener
});
```

- `secreto(alias)` resuelve con el valor (texto). Lo pide una vez por proceso; varios pedidos a la vez del mismo
  alias comparten una sola petición.
- `intentar(alias)` resuelve con `null` en vez de rechazar.
- `olvidar()` borra lo guardado en la memoria del proceso.
- `ErrorSecreto` trae `clave` con los mismos valores de la tabla de arriba.

Un proceso que vive mucho (un servicio) conserva el valor que pidió al arrancar: después de `santo rotar`, reinícialo
o llama a `olvidar()` para que pida el nuevo. Y recuerda lo del grupo: un servicio de Node que maneja un gestor de
procesos arrancado antes de instalar santo dará `sin-permiso` hasta que el gestor se reinicie entero.

## Detalles

- Las dos librerías hablan con `/run/santo/agente.sock`. La variable de entorno `SANTO_SOCKET` cambia la ruta (para
  pruebas).
- El valor es texto (UTF-8). Hasta 512 KiB. `--archivo` rechaza un archivo que no sea UTF-8 válido (un binario):
  si necesitas guardar bytes, conviértelos antes a texto (por ejemplo base64) y decodifícalos en tu programa.
- El programa tiene que leer la respuesta: a un cliente que pide y no la recibe en 5 s, el agente le corta la
  conexión. Las librerías ya leen en seguida (y esperan como mucho 3 s).
- El protocolo es una línea JSON de ida y una de vuelta: está en `protocolo/ESPECIFICACION.md` del repositorio
  (sección 15), por si quieres pedirla desde otro lenguaje.
