# Librerías para tus programas (fase 4)

Un programa tuyo (un sitio PHP, un servicio Node) necesita una clave para trabajar: la de su base de datos, la de
una pasarela, un token. Con estas librerías, en tu código y en tu repositorio queda solo un **nombre** (el alias);
el valor lo pide el programa a la caja al arrancar y lo recibe en memoria.

```php
$pdo = new PDO($dsn, $usuario, Secreto::get('tienda-db'));
```

Instaladas quedan en `/opt/santo/librerias` (de root, solo lectura):

- `php/Secreto.php`: un archivo, sin dependencias, PHP 8.0 o superior.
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

Lo que sí tienes para acotar el daño: cada entrega queda en `santo registro` (alias y hora, nunca el valor);
`santo pausar <alias>` corta las entregas al instante y sin frase; `santo rotar <alias>` cambia el valor; y hay un
tope de 600 entregas por minuto por alias.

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

El usuario con el que corre tu programa tiene que poder abrir el socket del agente (`/run/santo/agente.sock`), es
decir, estar en el grupo `santo-uso`: es el usuario normal que se indicó al instalar. Si tu PHP corre dentro de
CageFS, mira en `local/instalar/LEEME.md` cómo dejarle ver `/run/santo`; `/opt/santo/librerias` también tiene que
verse desde dentro de la jaula.

## PHP

```php
<?php
require '/opt/santo/librerias/php/Secreto.php';

use SantoYSena\Secreto;
use SantoYSena\ErrorSecreto;

// lanza SantoYSena\ErrorSecreto si no se puede obtener
$pdo = new PDO(
    'mysql:host=localhost;dbname=tienda;charset=utf8mb4',
    'tienda_app',
    Secreto::get('tienda-db'),
    [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]
);
```

- `Secreto::get(string $alias): string` devuelve el valor. Lo pide al agente la primera vez y después lo sirve de
  la memoria del proceso (en PHP-FPM, de la petición).
- `Secreto::intentar(string $alias): ?string` devuelve `null` en vez de lanzar.
- `Secreto::olvidar(): void` borra lo guardado en la memoria del proceso.

Si algo falla, `ErrorSecreto` trae un mensaje en español, que nunca lleva el valor, y en `$e->clave` qué pasó:

| `clave` | Qué pasó |
|---|---|
| `alias-invalido` | El alias no tiene la forma permitida (no se manda nada al agente). |
| `sin-agente` | No se pudo conectar con el socket: el servicio no corre o el usuario no está en `santo-uso`. |
| `tiempo` | El agente no respondió en 3 s. |
| `protocolo` | La respuesta no se entiende (cortada o con otra forma). |
| `no-existe` | No hay una credencial de programa con ese alias (o existe, pero es de otro tipo: no se distingue). |
| `pausada` | Está pausada (`santo reanudar <alias>`). |
| `demasiadas` | Más de 600 entregas de ese alias en un minuto. |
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
registro ni a un mensaje de error: ahí deja de estar protegido. Cuando PDO falla al conectar, su traza puede traer
la contraseña entre los argumentos: no la muestres al visitante (`display_errors=Off` en producción).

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
o llama a `olvidar()` para que pida el nuevo.

## Detalles

- Las dos librerías hablan con `/run/santo/agente.sock`. La variable de entorno `SANTO_SOCKET` cambia la ruta (para
  pruebas).
- El valor es texto (UTF-8). Hasta 512 KiB.
- El protocolo es una línea JSON de ida y una de vuelta: está en `protocolo/ESPECIFICACION.md` del repositorio
  (sección 15), por si quieres pedirla desde otro lenguaje.
