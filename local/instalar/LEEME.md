# Instalar santo (nivel Blindado)

Santo guarda tus credenciales en una bóveda cifrada y deja que la IA las **use** (SSH, MySQL, HTTP)
sin ver nunca su valor. La bóveda la guarda un servicio de sistema que corre con su propio usuario,
`santo`; tú y la IA solo hablan con él por un socket.

En esta guía, `micuenta` es el usuario normal del servidor: el que usan la IA y los sitios web (en cPanel, el
de la cuenta). Cámbialo por el tuyo; al instalador se le dice con `SANTO_USUARIO_IA`.

## Qué protege y qué no (aviso de nivel)

- **Protege los valores.** Ni la IA ni un sitio comprometido (todo lo que corre como `micuenta`,
  incluidos los sitios web de esa cuenta) puede leer la bóveda, la memoria del agente ni ninguna clave de tipo `ssh`, `mysql`, `http` o `web`.
- **No protege el uso indebido durante un permiso vigente.** Mientras `ssh-prod` tenga permiso,
  cualquiera que corra como `micuenta` puede pedir `santo ssh ssh-prod "..."`, igual que la IA. Por
  eso los permisos son cortos (2 h por defecto, 12 h como máximo), van por credencial y todo queda en
  el registro (`santo registro`). `santo estado` y la descripción del servidor MCP lo recuerdan.
  Al vencer el permiso, con `santo revocar` o con `santo bloquear`, los usos en curso se cortan.
- **La excepción son las credenciales de tipo `programa` (fase 4).** Son las únicas cuyo valor el agente
  **entrega**: a cualquier programa que corra como `micuenta`, sin permiso ni aprobación cada vez. Existen
  para que un sitio o un servicio tuyo pida su clave al arrancar en vez de tenerla en un `.env`. Ver
  [Claves para tus programas](#claves-para-tus-programas-fase-4).
- Lo que queda sin cubrir está en [Riesgos que quedan](#riesgos-que-quedan).

## Los archivos de esta carpeta

| Archivo | Quién lo corre | Qué hace |
|---|---|---|
| `preparar.sh` | `micuenta` (nunca root) | Compila `nucleo`, `local` y `relevo`, construye la PWA (`pwa/dist`; se detiene si el build no da el `pwa/HASH` del repositorio) y arma una carpeta de preparación (por defecto `~/.cache/santo-staging`) con `dist/`, `bin/`, solo las dependencias de producción (`npm ci --omit=dev`) y las librerías para tus programas (`librerias/`, tal cual están en el repositorio). Al final prueba `santo ayuda` y que cargue el relevo desde esa carpeta. |
| `instalar.sh` | root | Copia la carpeta de preparación a `/opt/santo` (las librerías quedan en `/opt/santo/librerias`, de root y de solo lectura), crea los usuarios y el grupo, instala y arranca primero el relevo y después el agente, y da de alta al agente en el relevo. Se puede repetir sin daño. |
| `santo-agente.service` | (referencia) | La unidad de systemd del agente, endurecida. `instalar.sh` lleva una copia fija dentro y nunca lee este archivo; una prueba exige que las dos sean idénticas. |
| `../../relevo/instalar/santo-relevo.service` | (referencia) | La unidad del relevo (teléfono aprobador), con el mismo endurecimiento y usuario propio `santo-relevo`. Igual que la otra: va fija dentro de `instalar.sh` y una prueba exige que sean idénticas. |
| `../../relevo/instalar/apache-app-ssl.conf.plantilla` y `apache-app-std.conf` | root | Los `include` de Apache que publican el relevo y la app del teléfono en `https://app.santoysena.app`. `instalar.sh` no los toca: los pone root a mano ([`LEEME-apache.md`](../../relevo/instalar/LEEME-apache.md)). |
| `../../relevo/instalar/htaccess-santoysena.app` | `micuenta` (sin root) | El `.htaccess` de la página pública (`~/public_html/santoysena.app/`): la redirección a https sin `www` y los enlaces viejos de `/app/` hacia el subdominio. **No lleva proxy.** |
| `lanzador-santo.sh` | (referencia) | El lanzador `/usr/local/bin/santo`. Igual que la unidad: va fijo dentro de `instalar.sh` y una prueba exige que sean idénticos. |
| `desinstalar.sh` | root | Quita el servicio (y la puerta, si está) y el programa. Pregunta aparte antes de borrar la bóveda y el usuario. |

## Orden

1. Como `micuenta`, desde el repositorio (un build a la vez: que no haya otro corriendo):

   ```bash
   local/instalar/preparar.sh            # o: local/instalar/preparar.sh ~/otra/carpeta
   ```

   La carpeta no puede estar bajo `/tmp` si está montado `noexec`: la prueba no correría.

2. Como root, primero se pasan los scripts a una carpeta de root. `local/instalar/` es de `micuenta`:
   si algo corriera como `micuenta` (un sitio comprometido, por ejemplo), podría cambiar
   `instalar.sh` (y con él la unidad, que va fija dentro del script) justo antes de que root lo use.
   `instalar.sh` y `desinstalar.sh` se niegan a correr si no están en una carpeta bajo `/root`, o si
   ellos mismos o alguna carpeta desde la suya hasta `/` no son de root o los pueden escribir otros.

   ```bash
   install -d -m 700 /root/santo-instalar
   cp /home/micuenta/santo-y-sena/local/instalar/{instalar.sh,desinstalar.sh} /root/santo-instalar/
   chown -R root:root /root/santo-instalar
   chmod 700 /root/santo-instalar/*.sh
   ```

   Léelos ahí (la unidad va dentro de `instalar.sh`). Se sale con la tecla `q`:

   ```bash
   less /root/santo-instalar/instalar.sh /root/santo-instalar/desinstalar.sh
   ```

   Y después:

   ```bash
   SANTO_USUARIO_IA=micuenta /root/santo-instalar/instalar.sh ~micuenta/.cache/santo-staging
   ```

   Muestra cada paso y pide confirmación antes de hacerlo (con `--si` no pregunta; úsalo solo si ya
   leíste los scripts en `/root/santo-instalar`). Antes de cambiar nada comprueba que un usuario
   `santo` o un grupo `santo-uso` que ya existan sean los esperados (usuario de sistema, sin shell,
   hogar `/var/lib/santo`; en el grupo solo `micuenta` y `santo`) y, leyendo como `micuenta`, que la
   carpeta de preparación esté completa.
   Los pasos:

   1. Crea el usuario de sistema `santo`, sin shell de entrada, con hogar `/var/lib/santo` (`700`)
      y sin `~/.ssh`.
   2. Crea el grupo `santo-uso` y mete en él a `micuenta` y a `santo`. Ese grupo es el que deja hablar
      con el socket `/run/santo/agente.sock`.
   3. Copia la carpeta de preparación: la lee `micuenta` (con `tar`, root nunca la recorre), se arma en
      `/opt/santo.nuevo`, se revisa (solo archivos, carpetas y enlaces; enlaces solo dentro de
      `node_modules`, relativos y sin salir de la copia), queda de root (carpetas `755`, archivos `644`,
      `local/bin/santo.mjs` `755`) y solo entonces reemplaza `/opt/santo`. Si algo falla, `/opt/santo`
      queda como estaba. Si no hay diferencias, no toca nada. La versión de antes queda en `/opt/santo.anterior`. Si el
      relevo ya corría, lo reinicia ahí mismo, sin preguntar nada en el medio. **Desde aquí hay que llegar al final**: si
      hubo cambios, el agente también se reinicia en el paso 11 y la bóveda queda bloqueada.
   4. Instala el lanzador `/usr/local/bin/santo` (de root, `755`; reemplaza el enlace de versiones
      anteriores). Es un script de una línea que limpia el entorno (`env -i`, `PATH=/usr/bin:/bin`) y
      corre `/usr/bin/node /opt/santo/local/bin/santo.mjs`: ni un `node` puesto antes en el `PATH`, ni
      `NODE_OPTIONS`, ni `SANTO_SOCKET` en el perfil de `micuenta` llegan al programa. Además, desde
      `/opt/santo` el programa ignora `SANTO_SOCKET` y `SANTO_ESTADO`.
   5. (El relevo, pasos 5 a 9) Crea el usuario de sistema `santo-relevo` (hogar `/var/lib/santo-relevo`, `700`; no
      está en `santo-uso`).
   6. Genera las llaves VAPID (las de los avisos al teléfono) en `/var/lib/santo-relevo/vapid.json` (`600`, dueño
      `santo-relevo`) solo si no existen. Si ya existen, root solo verifica dueño y modo, y se detiene si no son esos
      (nunca lo corrige él).
   7. Crea, igual, el secreto del proxy (`/var/lib/santo-relevo/proxy.secreto`).
   8. Instala `santo-relevo.service` y arranca el relevo, que escucha solo en `127.0.0.1:3050`.
   9. Comprueba `/api/salud`, `/api/vapid` y que `/api/relevo` diga `"v":2` (es la versión nueva). **Si algo de esto
      falla, se detiene ahí**: el agente no se toca y la bóveda sigue como estaba.
   10. Da de alta al agente: crea un [código de alta](#códigos-de-alta) y lo deja en `/var/lib/santo/alta.codigo`
       (`600`, dueño `santo`), sin mostrarlo. Va después de arrancar el relevo nuevo porque un código creado antes de
       su primer arranque no sirve.
   11. Muestra la unidad del agente, que va fija en `instalar.sh` (o sus diferencias con la instalada), la instala y
       arranca o reinicia el agente. Después espera hasta 20 segundos a que el relevo lo admita: el agente borra
       entonces `alta.codigo`. Si el agente entró sin gastar el código, porque el relevo ya lo conocía, el instalador lo
       anula. Si tienes teléfonos, espera otros 20 segundos a que el relevo reciba la lista. Si algo de esto no llega, lo avisa
       y termina con error.
   12. Comprueba como `micuenta` que `santo estado` responde. Si todavía no hay bóveda, termina
       pidiéndote que la crees **ya** (ver el paso 4 de abajo).

   **Qué se reinicia al actualizar.** El relevo, la app y el agente van juntos: si cambió `nucleo/`, `local/`, `relevo/`
   o la app, se reinician los dos servicios y **la bóveda queda bloqueada**. El relevo se reinicia en el paso 3, en
   seguida de cambiar `/opt/santo`. Si cortas la instalación a la mitad, vuelve a correrla: el archivo
   `/opt/santo.reiniciar-agente` le recuerda que faltan los reinicios. Si no hubo cambios, no se reinicia nada, salvo que
   el relevo no conozca a este agente: en ese caso crea otro código y lo reinicia.

   Para ver la app desde internet faltan los `include` de Apache (ver abajo).

   **Si hay jaula (CageFS).** Si la comprobación final falla, el instalador imprime (sin ejecutarlos) los pasos:
   agregar `/run/santo` a `/etc/cagefs/cagefs.mp` y correr `cagefsctl --remount-all`. Si vas a usar las librerías para tus
   programas (fase 4) desde dentro de la jaula, también tiene que verse `/opt/santo/librerias`: comprueba como
   `micuenta` que `ls /opt/santo/librerias` funcione y, si no, agrega la línea `!/opt/santo/librerias` (el `!` la monta
   de solo lectura) al mismo archivo antes del `--remount-all`.

   **Una vez instalado**, el programa en `/opt/santo` y `/usr/local/bin/santo` es de root: un sitio
   comprometido ya no puede cambiarlo para robar la frase. **Al instalar y en cada actualización**, en
   cambio, el código que root copia lo compiló y lo armó `micuenta` (`preparar.sh`, en carpetas de
   `micuenta`). El instalador revisa la *forma* de la copia (tipos de archivo, enlaces, dueños), no su
   *contenido*: si algo ya controlaba `micuenta` en ese momento, pudo cambiar el programa y el agente
   instalado quedaría comprometido. Ver [Riesgos que quedan](#riesgos-que-quedan).

3. Sal de la sesión SSH y entra de nuevo: las sesiones abiertas antes del paso 2 no tienen el grupo
   `santo-uso` y no llegan al socket. Lo mismo para Claude Code: ábrelo desde una sesión nueva.

   **Lo mismo vale para todo proceso que ya estaba corriendo**, y esto importa si vas a usar las
   [claves para tus programas](#claves-para-tus-programas-fase-4): un proceso solo adquiere el grupo
   cuando arranca desde una sesión nueva, y sus hijos heredan los grupos que él tenga. Un gestor de
   procesos de Node (PM2 y parecidos) que ya corría, PHP-FPM, lsphp, un `cron` o un `tmux` de antes
   **no** pueden hablar con el socket, ni lo que ellos lancen, hasta reiniciarse **enteros**: recargar
   solo una aplicación dentro del gestor no cambia los grupos del gestor. Mientras tanto la librería
   responde `sin-permiso`.

   - Compruébalo con el PID del proceso: `getent group santo-uso` da el número del grupo, y
     `grep Groups /proc/<pid>/status` tiene que listarlo.
   - **Reiniciar un gestor de procesos compartido tumba todo lo que maneja**, no solo el sitio que te
     interesa. Hazlo planificado: una hora de poco uso, sabiendo qué servicios se van a caer unos
     segundos, y comprobando después que todos volvieron. El PHP del servidor (PHP-FPM, lsphp) lo
     reinicia quien administra el servidor.
   - Con jaula (CageFS), además, `/run/santo` y `/opt/santo/librerias` tienen que verse desde dentro
     (ver «Si hay jaula» en el paso 2).

4. **En seguida**, desde esa sesión nueva, crea la bóveda: `/usr/local/bin/santo iniciar`. Mientras
   no exista, cualquier programa de `micuenta` (la IA o un sitio) podría crearla antes con su propia
   frase. No vería tus claves (no hay ninguna), pero te dejaría fuera hasta que root la borre.
   `santo estado` muestra cuándo se creó la bóveda: si esa hora no es la tuya, bórrala como root
   (`/var/lib/santo/boveda.syb` y `boveda.syb.creada`) antes de guardar credenciales.

Para actualizar: primero lo de [Antes de actualizar](#antes-de-actualizar); después, repetir 1 y 2 (copiando de nuevo
los scripts a `/root/santo-instalar`) y seguir con [Después de instalar](#después-de-instalar). Si hubo
cambios, después hay que desbloquear de nuevo. **Si la puerta ya está instalada, hay que repetir también
`--puerta <dominio>`** (y `--propias <ips>` si se usó): sin `--puerta`, `instalar.sh` se niega y sale con error
antes de cambiar nada (ver [La puerta](#la-puerta-opcional---puerta-dominio)).

## Antes de actualizar

**1. Haz una copia** (como root). Es lo que te deja [volver a la versión anterior](#volver-a-la-versión-anterior):
`/opt/santo.anterior` también guarda el programa de antes, pero la siguiente instalación con cambios la reemplaza.

```bash
[ ! -e /root/santo-antes ] &&
install -d -m 700 /root/santo-antes &&
cp -a /opt/santo /root/santo-antes/opt-santo &&
cp -a /var/lib/santo-relevo /root/santo-antes/santo-relevo &&
cp -a /var/lib/santo /root/santo-antes/santo &&
find /var/lib/santo-relevo -maxdepth 1 -name 'buzones.json.v1-*' -exec mv -t /root/santo-antes {} + &&
echo "Copia lista" || echo "NO SE HIZO LA COPIA: no instales todavía"
```

La orden `find` aparta las copias `buzones.json.v1-…` que queden de otra actualización, para que después solo haya
una que restaurar. Si no se hizo la copia porque `/root/santo-antes` ya existe de otra vez, cámbiale el nombre
(`mv /root/santo-antes "/root/santo-antes-$(date +%F)"`) y repite. **Si una instalación quedó a medias, no repitas esta
copia**: guardaría el programa nuevo como si fuera el de antes. Termina la instalación.

Ahí queda también una copia de la bóveda: no la saques de `/root`, y bórrala cuando ya no te haga falta.

**2. Mira qué servidores conoce el relevo.** Un servidor que ya tiene su buzón en el relevo entra sin código en cuanto
demuestra que es él. Por eso conviene saber, **antes de instalar**, que no hay ninguno de más. Esta orden no cambia nada:

```bash
cd /
runuser -u santo -- /usr/bin/node -p 'JSON.parse(require("fs").readFileSync("/var/lib/santo/dispositivo.json", "utf8")).buzon'
runuser -u santo-relevo -- /usr/bin/node -e '
const j = JSON.parse(require("fs").readFileSync(process.argv[1] + "/buzones.json", "utf8"));
const todos = Object.entries(j.buzones);
const servidores = todos.filter(([, b]) => b.tipo !== "p256").map(([id]) => id);
console.log("Servidores: " + servidores.length);
for (const id of servidores) console.log("  " + id);
console.log("Teléfonos: " + (todos.length - servidores.length));
' /var/lib/santo-relevo
```

La primera línea es el identificador de tu servidor. Para seguir, tiene que decir **«Servidores: 1»** y debajo ese mismo
identificador. Los teléfonos tienen que ser los tuyos (puede haber alguno viejo que ya no usas).

Importa por dos motivos: si falta el tuyo, una app que siga abierta desde antes no puede aprobar; y si hay muchos ajenos,
ocupan los lugares del relevo y tu servidor puede quedar fuera 14 días.

- **Dice «Servidores: 0»**: abre la bóveda una vez, todavía con la versión de hoy (`santo desbloquear --frase`), espera un
  minuto y repite la cuenta. Sigue solo cuando salga el tuyo. Si todavía no conectaste ningún teléfono, es normal que
  diga 0: sigue.
- **Sale uno y no es el tuyo**: abre la bóveda igual, repite la cuenta y sigue con el punto de abajo.
- **Sale más de uno**: averigua de quién es cada uno. Si todos son servidores tuyos que usan este relevo, puedes seguir. Si
  no, no hagas la actualización completa. Actualiza primero solo el relevo, quita los que sobran y después termina:

  1. Corre `instalar.sh` **sin** `--si` y responde que **no** en el paso «Dar de alta al agente en el relevo». El relevo
     queda en la versión nueva y el agente sigue como estaba, con la bóveda abierta si lo estaba.
  2. Quita los que sobran con las órdenes de aquí abajo, y comprueba que ya no salen.
  3. Corre `instalar.sh` otra vez, hasta el final.

### Quitar un servidor del relevo

Estas órdenes vienen con la versión nueva del relevo, y la lista se llena cuando arranca. Como root, mira primero los servidores admitidos:

```bash
cd /
runuser -u santo-relevo -- /usr/bin/node /opt/santo/relevo/bin/altas.mjs agentes
```

Cada línea empieza con el `id` corto de un servidor y termina con el completo, que es el que sale en la cuenta de arriba.
Para quitar uno:

```bash
cd /
runuser -u santo-relevo -- /usr/bin/node /opt/santo/relevo/bin/altas.mjs quitar-agente <id>
```

No hace falta detener nada. El relevo lo saca en un minuto como mucho: hasta entonces la lista dice «por quitar», y después
ya no sale. Los teléfonos de ese servidor salen del relevo en 24 horas; si ese servidor nunca llegó a hablar con la
versión nueva, salen cuando pasen 30 días sin usarse. Para volver a entrar necesita un
[código de alta](#códigos-de-alta) nuevo.

**No quites el tuyo.** Si lo hiciste por error, espera a que ya no salga en la lista y vuelve a correr `instalar.sh`: crea
otro código y lo deja entrar. Después abre la app en cada teléfono.

## Después de instalar

1. Los dos servicios están activos y sin errores:

   ```bash
   systemctl is-active santo-relevo santo-agente
   journalctl -u santo-relevo -u santo-agente --since -10min --no-pager
   ```

2. El relevo es la versión nueva, también desde internet. Tiene que decir `"v":2`:

   ```bash
   curl -fsS https://app.santoysena.app/api/relevo
   ```

3. Apache deja pasar las órdenes nuevas del relevo:

   ```bash
   curl -s -w ' %{http_code}\n' -X POST -d '{}' https://app.santoysena.app/api/buzon/prueba/acuse
   curl -s -w ' %{http_code}\n' -X PUT -d '{}' https://app.santoysena.app/api/buzon/prueba/telefonos
   ```

   Las dos tienen que terminar en **401** y decir `"codigo":"firma"`: el relevo las recibió y las rechazó porque no van
   firmadas. Con 403, 405 o una página en HTML, es Apache (u otro filtro delante) quien las frena: hay que permitir `POST`
   y `PUT` en ese dominio. Con 404, sigue corriendo el relevo de antes.
4. Repite la cuenta de servidores y teléfonos de arriba: los mismos servidores que antes. Los teléfonos pueden ser menos
   si uno estaba repetido.
5. `ls -l /var/lib/santo-relevo/` muestra `agentes.json` y, la primera vez que actualizas a esta versión, una copia
   `buzones.json.v1-…` (las dos en `600`). `/var/lib/santo/alta.codigo` ya no está.
6. Abre la bóveda (`santo desbloquear --frase`) y pide algo que necesite permiso: el aviso llega al teléfono y se aprueba
   **sin emparejar de nuevo**.
7. **En cada teléfono, cierra la app del todo y vuelve a abrirla.** No basta con volver a ella: quítala de la lista de
   aplicaciones abiertas (o cierra su pestaña) y ábrela otra vez. Si queda abierta la de antes, en unos días deja de
   funcionar y solo dice «Revisa tu internet». Hazlo en todos: así también se cierra antes el plazo que se explica en
   [Riesgos que quedan](#riesgos-que-quedan), «Disponibilidad».

**La copia `buzones.json.v1-…`** la hace el relevo una sola vez, al pasar sus datos al formato nuevo. Sirve para volver
atrás y no se borra sola. Bórrala, junto con `/root/santo-antes`, cuando hayan pasado **14 días** y
todos tus teléfonos funcionen. La copia se hace con enlaces duros, que ext4 y xfs permiten; en un disco sin ellos el
relevo la hace de otra manera.

**Lo que puede quedar en `/opt`:**

- `/opt/santo.anterior` es el programa de antes. La próxima instalación con cambios la reemplaza. Puedes borrarla cuando
  todo funcione y ya no pienses volver atrás.
- `/opt/santo.reiniciar-agente` es un archivo que existe solo mientras falta reiniciar los servicios. Si sigue ahí,
  la instalación no terminó: no lo borres, vuelve a correr `instalar.sh`, que lo quita él mismo.

`desinstalar.sh` borra los dos.

## Códigos de alta

El relevo solo admite a un servidor nuevo si trae un código de alta. Sirve una sola vez y vence. **Para el agente de este
mismo servidor no tienes que hacer nada**: `instalar.sh` crea el código, se lo pasa al agente sin mostrarlo y comprueba que
entró. Si alguna vez el relevo deja de conocerlo, vuelve a correr `instalar.sh`.

Las órdenes se corren como root, con el usuario del relevo (con otro se niegan):

```bash
cd /
runuser -u santo-relevo -- /usr/bin/node /opt/santo/relevo/bin/altas.mjs crear --horas 24 --nota "para qué es"
runuser -u santo-relevo -- /usr/bin/node /opt/santo/relevo/bin/altas.mjs lista
```

Para anular uno, con el `id` que sale en la lista:

```bash
cd /
runuser -u santo-relevo -- /usr/bin/node /opt/santo/relevo/bin/altas.mjs anular <id>
```

- `crear` muestra el código **una sola vez**. Vale 24 horas si no dices otra cosa (de 1 a 168). Lo que sale en la pantalla
  puede quedar guardado en el historial de la terminal, en `tmux` o en la conversación con la IA: créalo en tu propia
  terminal y, si crees que alguien lo vio, anúlalo.
- `lista` muestra los códigos sin vencer, con su `id` y su nota, nunca el código.
- `anular` deja sin efecto un código. Si ya se usó, el servidor que entró con él sigue dentro; para sacarlo, mira
  [Quitar un servidor del relevo](#quitar-un-servidor-del-relevo).
- Un código creado antes del primer arranque del relevo nuevo no sirve.

Los archivos, todos en `600`: `/var/lib/santo-relevo/altas.json` (los códigos, solo su huella),
`/var/lib/santo-relevo/agentes.json` (los servidores admitidos), `/var/lib/santo-relevo/quitados.json` (los que se mandaron
quitar; existe desde la primera vez) y, mientras el agente no lo usa,
`/var/lib/santo/alta.codigo`.

## Volver a la versión anterior

Como root, todo en la misma terminal. Hace falta la copia de [Antes de actualizar](#antes-de-actualizar). No basta con
cambiar el programa: el relevo de antes arranca con los datos nuevos, pero no encuentra los teléfonos y al guardar pierde
cómo encontrarlos. Por eso se restaura también su archivo, con los servicios detenidos.

**1. Detén los servicios y busca la copia de los datos.** Si tienes la puerta, detén también `santo-puerta`.

```bash
cd / && systemctl stop santo-agente santo-relevo
V1="$(ls -1 /var/lib/santo-relevo/ | grep '^buzones.json.v1-' | head -n 1)"
echo "Copia: ${V1:-NO HAY}"
```

**Si dice «NO HAY»**, usa la que guardaste antes de actualizar: corre esta línea y repite el bloque de arriba.

```bash
install -o santo-relevo -g santo-relevo -m 600 /root/santo-antes/santo-relevo/buzones.json /var/lib/santo-relevo/buzones.json.v1-respaldo
```

**2. Restaura.** Cada orden corre solo si la anterior salió bien:

```bash
[ -n "$V1" ] && [ -f "/var/lib/santo-relevo/$V1" ] && [ -d /root/santo-antes/opt-santo ] &&
[ ! -e /opt/santo.v2 ] && rm -rf /opt/santo.vuelta &&
cp -a /root/santo-antes/opt-santo /opt/santo.vuelta &&
runuser -u santo-relevo -- cp "/var/lib/santo-relevo/$V1" /var/lib/santo-relevo/buzones.json.vuelta &&
{ [ ! -e /var/lib/santo-relevo/buzones.json ] || runuser -u santo-relevo -- mv /var/lib/santo-relevo/buzones.json /var/lib/santo-relevo/buzones.json.v2; } &&
runuser -u santo-relevo -- mv /var/lib/santo-relevo/buzones.json.vuelta /var/lib/santo-relevo/buzones.json &&
mv -T /opt/santo /opt/santo.v2 &&
mv -T /opt/santo.vuelta /opt/santo &&
rm -f /opt/santo.reiniciar-agente &&
systemctl start santo-relevo && sleep 2 &&
curl -fsS http://127.0.0.1:3050/api/salud && echo " RELEVO BIEN" || echo "SE DETUVO: no arranques el agente"
```

**3. Solo si terminó en «RELEVO BIEN»**, arranca el agente (y `santo-puerta`, si la tienes):

```bash
systemctl start santo-agente
```

Si se detuvo:

- **Existe `/opt/santo.v2` de otra vez** (`ls -d /opt/santo*`), y no de este intento: bórrala (`rm -rf /opt/santo.v2`) y
  repite el paso 2.
- **Falló una copia** (por ejemplo, por falta de espacio; míralo con `df -h`): corrige la causa y repite el paso 2 tal cual.
- **Prefieres dejarlo para después** y no existe `/opt/santo.v2`: el programa no llegó a cambiar. Si tampoco existe
  `/var/lib/santo-relevo/buzones.json.v2`, los datos tampoco, y puedes volver a arrancar la versión nueva con
  `systemctl start santo-relevo santo-agente` (y `santo-puerta`, si la tienes). Si existe, repite el paso 2.
- **Falló solo el `curl`**: el relevo puede estar arrancando. Repite `curl -fsS http://127.0.0.1:3050/api/salud`: si dice
  `"ok":true`, sigue en el paso 3; si no, el motivo está en `journalctl -u santo-relevo -n 50 --no-pager`. No repitas el paso 2: los archivos ya están en
  su sitio.
- **No tienes `/root/santo-antes`**: si desde entonces corriste una sola instalación con cambios, el programa de antes
  está en `/opt/santo.anterior`. Corre esto y repite el paso 2:

  ```bash
  install -d -m 700 /root/santo-antes && cp -a /opt/santo.anterior /root/santo-antes/opt-santo
  ```

Ten en cuenta:

- **Si el relevo de antes ya corrió sin restaurar el archivo**, puede haber varias copias. La más nueva no sirve; el paso 1
  toma la primera, que es la buena.
- **Qué se pierde:** los mensajes pendientes de ese rato (una solicitud sin responder, por ejemplo); vuelve a pedirla.
- **Los teléfonos** de antes siguen conectados. Los que emparejaste después de actualizar tienen que abrir la app una
  vez. Quien tenga la app abierta, que la cierre y la abra.
- **La bóveda no se restaura**: su formato no cambió, y una copia vieja perdería lo que guardaste después. Queda
  bloqueada; desbloquéala como siempre.

Cuando todo funcione, borra `/opt/santo.v2` y `/var/lib/santo-relevo/buzones.json.v2`. Para actualizar otra vez, empieza de nuevo por
[Antes de actualizar](#antes-de-actualizar).

## La puerta (opcional: `--puerta <dominio>`)

La puerta (`puerta/`) es un servicio nuevo que **todavía no está instalado**. Sin `--puerta`, `instalar.sh` hace
exactamente lo de siempre y nada más (ni siquiera copia `puerta/` a `/opt/santo`). Con
`instalar.sh [--si] --puerta <dominio> [--propias <ips>] <carpeta>` agrega, además: el usuario y el grupo
`santo-puerta` (miembros: solo `santo` y `santo-puerta`; `micuenta` nunca), Chromium en `/opt/santo/chromium`
(copiado del caché de Playwright y comprobado contra la suma que deja `preparar.sh`), la unidad
`santo-puerta.service` (puerto `3060`, solo `127.0.0.1`) y `RELEVO_PUERTA=https://<dominio>` en la unidad del
relevo. **Cambia la unidad del agente** (`SupplementaryGroups=santo-uso santo-puerta`), así que el agente se
reinicia y la bóveda queda bloqueada: hay que desbloquearla de nuevo.

**Actualizar con la puerta instalada exige repetir `--puerta <dominio>`** (y `--propias` si se usó): sin ella
el script se niega antes de cambiar nada, porque dejaría al agente sin el grupo de su socket, borraría
`/opt/santo/puerta` y `/opt/santo/chromium` y quitaría `RELEVO_PUERTA`. No hay forma de quitar solo la puerta:
`desinstalar.sh` quita todo Santo y Seña (agente, relevo, puerta y `/opt/santo`). Si allí se respondió que no a borrar
el usuario y el grupo `santo-puerta`, queda el grupo sin la unidad y el script sin `--puerta` se niega; hay dos
salidas: repetir con `--puerta <dominio>`, o borrar ese usuario y ese grupo (`userdel santo-puerta` y
`groupdel santo-puerta`, con el OK de quien administra el servidor) y repetir sin `--puerta`.

Todo lo de Apache, el DNS y el certificado de la puerta es aparte, lo hace con root quien administra el servidor y se explica en
[`puerta/instalar/LEEME.md`](../../puerta/instalar/LEEME.md) (`puerta/instalar/LEEME.md`). El dominio de la
puerta lo elige quien instala. `desinstalar.sh` (que quita todo, no solo la puerta) quita la puerta primero, y pregunta aparte antes de borrar
`/var/lib/santo-puerta` (ahí vive el secreto que fija los subdominios).

## Apache: la app en su propio origen (relevo)

El relevo y la app del teléfono se publican en `https://app.santoysena.app`, un subdominio que responde **entero**
el relevo por un `include` de Apache de root. No van en un `.htaccess` ni comparten origen con la página pública:
la carpeta web de `micuenta` la puede escribir cualquier sitio de esa cuenta (o la IA), y una página puesta ahí en
el mismo origen podría usar las llaves que la app guarda en el teléfono. Los pasos, todos de root salvo crear el
subdominio, están en [`relevo/instalar/LEEME-apache.md`](../../relevo/instalar/LEEME-apache.md).

El `include` lleva además un secreto (`X-Santo-Proxy`) que el relevo exige para creerle a Apache la IP del
cliente: otro proceso del servidor que hable directo con `127.0.0.1:3050` no puede elegir su IP para saltarse los
límites.

Se comprueba con `https://app.santoysena.app/api/salud` (200), `https://app.santoysena.app/app/` (200) y que la
página pública siga en 200. El `.htaccess` de la página pública (`relevo/instalar/htaccess-santoysena.app`, lo
aplica `micuenta`) ya no lleva proxy: solo manda los enlaces viejos de `/app/` al subdominio.

### Comprobar que la PWA servida es la publicada

`pwa/HASH` (en el repositorio) tiene el SHA-256 de `app.js`, `sw.js` y `recibir.js` (la página de quien recibe un
enlace) tal como los construye el commit.
`preparar.sh` se detiene si al construir la PWA ese archivo cambia: lo que se instala es lo publicado. Para
comparar con lo que sirve app.santoysena.app (desde cualquier máquina, por ejemplo después de instalar o si algo
te parece raro):

```bash
curl -fsS https://app.santoysena.app/app/app.js | sha256sum
curl -fsS https://app.santoysena.app/app/sw.js | sha256sum
curl -fsS https://app.santoysena.app/app/recibir.js | sha256sum
cat pwa/HASH                     # en el commit que instalaste: los tres números deben coincidir
```

Si no coinciden, no apruebes nada en el teléfono hasta saber por qué (ver
[Riesgos que quedan](#riesgos-que-quedan)).

## Desinstalar

Como root, desde la copia de root (ver el paso 2):

```bash
/root/santo-instalar/desinstalar.sh
```

Detiene y deshabilita el agente y el relevo y borra `/opt/santo`, `/usr/local/bin/santo` y las dos
unidades. Luego pregunta **aparte** si borra `/var/lib/santo` (la bóveda: se pierden las credenciales),
si borra `/var/lib/santo-relevo` (buzones, enlaces con sus archivos adjuntos, agentes admitidos y llaves VAPID) y
si borra el usuario `santo` y el grupo `santo-uso` (el usuario solo se borra si es el que creó `instalar.sh`:
de sistema, sin shell y con hogar `/var/lib/santo`). El usuario `santo-relevo` se pregunta aparte. Si agregaste `/run/santo` a CageFS, quítalo a mano, y
quita, con root, los `include` de Apache de `app.santoysena.app` (`relevo/instalar/LEEME-apache.md`).

**Si borras los datos del relevo**, los teléfonos quedan sin conexión. Al reinstalar, `instalar.sh` da de alta otra vez al
agente, y cada teléfono que siga en su lista vuelve al abrir la app, sin emparejar. Los avisos no vuelven solos, porque
cambian las llaves VAPID: en cada teléfono, quítale a la app el permiso de notificaciones y dáselo de nuevo. Si piensas
reinstalar, responde que no.

**Si borras `/var/lib/santo` pero conservas los datos del relevo**, al reinstalar el agente nace con otra identidad. Para
el relevo es un servidor nuevo: entra con otro código (lo crea `instalar.sh`) y tienes que emparejar de nuevo los
teléfonos. El de antes sigue ocupando uno de los 32 lugares del relevo hasta
que [lo quites](#quitar-un-servidor-del-relevo).

### Reinstalar con un respaldo de `/var/lib/santo`

Los archivos del respaldo tienen que estar en su sitio **antes de que arranque el agente**. Si arranca sin `telefonos.json`,
le dice al relevo que no tienes teléfonos, y el relevo los da de baja a las 24 horas.

1. Corre `instalar.sh` sin `--si` y responde que **no** en el paso «Dar de alta al agente en el relevo». Para entonces
   ya existe el usuario `santo`, y el agente todavía no ha arrancado.
2. Copia el respaldo entero, con su dueño:

   ```bash
   cp -a <respaldo>/. /var/lib/santo/
   chown -R -h santo:santo /var/lib/santo
   ```

3. Corre `instalar.sh` otra vez, hasta el final.

Si el agente ya arrancó sin ese archivo, detenlo (`systemctl stop santo-agente`), copia el respaldo y arráncalo. Si no han
pasado 24 horas, los teléfonos siguen como estaban. Si ya pasaron, abre la app en cada uno.

Tampoco quita lo que hayas creado a mano para los [archivos adjuntos](#archivos-adjuntos-en-los-enlaces):
`/etc/systemd/system/santo-relevo.service.d/archivos.conf` y `/etc/santo-relevo`. Borra los dos juntos, y corre
`systemctl daemon-reload`. Si queda el primero apuntando a un JSON que ya no está, al reinstalar el relevo **no arranca**.

## Uso diario

**La frase de la bóveda solo se escribe en tu propia terminal SSH, y solo con
`/usr/local/bin/santo` (la ruta completa), desde una sesión SSH nueva.** Nunca corras `santo iniciar`,
`santo desbloquear`, `santo agregar`, `santo permitir` ni `santo quitar` con `!` dentro de Claude Code:
lo que escribes ahí lo ve la IA.

Por qué la ruta completa y la sesión nueva: si algo llegó a correr como `micuenta` (un sitio
comprometido, por ejemplo), pudo dejar en tu perfil (`~/.bashrc`, `~/.profile`) un alias `santo`, una
función o un `santo` falso antes en el `PATH`. Ese falso te pediría la frase, se la quedaría y la
pasaría al agente de verdad para que todo pareciera normal; con la frase puede darse permisos. La ruta
completa salta el `PATH` y los alias. No es a prueba de todo: un perfil comprometido también puede
definir una función con ese mismo nombre o registrar lo que tecleas. Si algo te parece raro, mira
`type /usr/local/bin/santo` (debe decir que es un archivo) y revisa el perfil antes de escribir la
frase. Una sesión nueva carga el perfil que puedes revisar ahora, no el que tenía una sesión vieja.

```bash
santo iniciar                  # una sola vez: crea la bóveda (frase de 12 caracteres o más)
santo desbloquear              # al empezar el día; se bloquea sola a las 8 h o tras 2 h sin uso
santo agregar ssh ssh-prod     # agrega una credencial (el secreto se escribe sin eco)
santo agregar mysql bd-prod --archivo ~/clave.txt   # o la lee de un archivo (luego ofrece borrarlo)
santo permitir ssh-prod 2h     # da permiso de uso (2 h si no dices; máximo 12 h)
santo revocar ssh-prod         # quita el permiso antes de tiempo y corta sus usos en curso
santo bloquear                 # cierra la bóveda, borra los permisos y corta todos los usos en curso
santo estado                   # estado de la bóveda y de los permisos
santo registro                 # los últimos usos
santo agregar programa tienda-db   # una clave que pide un programa tuyo con la librería (ver más abajo)
```

### El teléfono aprobador

Con un teléfono emparejado ya no hace falta escribir la frase para el día a día: el teléfono aprueba
con tu huella. Sirve Chrome en Android o Safari en iOS 18 o superior (en el iPhone, la app instalada en la
pantalla de inicio para recibir avisos). La frase sigue siendo el respaldo de todo.

```bash
/usr/local/bin/santo emparejar "Mi teléfono"   # frase; muestra un QR: lo abres con el teléfono,
                                                     # pones la huella y escribes aquí los 6 dígitos que ves
santo desbloquear              # sin --frase: llega una solicitud al teléfono y la apruebas con la huella
santo desbloquear --frase      # el respaldo de siempre, con la frase
santo dispositivos             # frase; los teléfonos emparejados y su identificador
santo olvidar <id>             # frase; ese teléfono ya no abre la bóveda
```

- **Emparejar** exige la frase y el código que **escribes** tú (no basta un «sí»). Se pueden emparejar
  varios teléfonos (cada uno tiene su ranura en la bóveda). Volver a emparejar un teléfono no borra su
  emparejamiento anterior hasta que el nuevo termina; si el nuevo no termina en 10 minutos, vuelve el anterior.
- **Desbloquear**: un uso de la IA con la bóveda bloqueada pide al teléfono abrirla y, con el mismo aviso,
  el permiso de esa credencial.
- **Permisos**: un uso sin permiso (de la IA o tuyo) pide la aprobación al teléfono y espera hasta 60 s.
  Aprobado, el permiso vale **hasta que la bóveda se bloquee** (8 h desde que se abrió o 2 h sin uso). Si
  no llega a tiempo: «Pedí aprobación en tu teléfono; vuelve a intentar». `santo permitir` sigue
  funcionando con la frase. Desde el teléfono puedes revocar un permiso o bloquear la bóveda sin huella.
- **Antifatiga**: como mucho 3 solicitudes pendientes, 20 s entre dos del mismo alias y, tras 3 rechazos
  seguidos, 10 minutos sin pedir nada (se avisa en la terminal y queda en el registro).
- **Guardar**: con la bóveda abierta, `santo agregar` se aprueba en el teléfono, sin frase.
- **Generar**: `santo generar mysql <alias-cpanel> [<alias-nuevo>] --usuario <n> --base <b> [--solo-lectura]`
  crea el usuario MySQL por cPanel tras tu aprobación; la clave la ves **una sola vez** en el teléfono
  que aprobó (con tu huella) y queda guardada en la bóveda.
- **Mira quién dice ser.** Cada solicitud muestra «Dice ser tu servidor (…)» o «Dice ser la IA
  (…)»: lo declara quien pide y la IA puede decir que es tu servidor. Si no esperabas esa
  solicitud, recházala.
- Abre la app del teléfono al menos una vez al mes: el relevo borra los buzones que nadie lee en 30 días, y
  mientras falte el buzón no llegan avisos. Al abrirla se recupera sola: el agente le dice al relevo cuáles son
  tus teléfonos, y el relevo le vuelve a dar su buzón sin emparejar otra vez. Si el teléfono no recibe nada, ábrela.
- Sin relevo o sin teléfono, todo sigue con la frase: `santo desbloquear --frase` y `santo permitir`.

### Conectar la IA (Claude Code)

Una sola vez, como `micuenta`:

```bash
claude mcp add santo -- /usr/local/bin/santo mcp
```

La IA ve las herramientas de santo y usa las credenciales que tengan permiso vigente. Las claves
nunca le llegan: el agente las pone en la conexión (SSH, MySQL, HTTP) sin pasarlas por el usuario
`micuenta`. Además, la salida de los usos se tacha (se reemplazan por `****` las claves que aparezcan),
pero eso es solo una capa extra: `mysqldump` y `http --salida` no se tachan, y un secreto de menos de
8 caracteres tampoco. Lo que protege es que la clave no sale del agente, no el tachado.

### MySQL

`santo mysql` no usa el cliente `mysql`: el agente se conecta con el driver `mysql2` al host o socket
de la plantilla (nunca a otro) y manda el SQL tal cual. Por eso los comandos propios del cliente
(`connect`, `source`, `\r`, `\e`, `\!`...) no existen: llegan al servidor como SQL y fallan con un
error de sintaxis. `LOAD DATA LOCAL` tampoco funciona. Un script por la entrada va completo en una
sola petición (hasta 64 MiB y lo que permita `max_allowed_packet` del servidor); para restaurar un
respaldo grande usa el cliente `mysql` con tu propia sesión.

Las «bases» de la plantilla son la base por defecto y la lista para elegir, **no un control de
acceso**: con `USE otra` o `otra.tabla` el SQL llega a cualquier base que permitan los `GRANT` del
usuario MySQL. Usa un usuario MySQL por credencial, con `GRANT` solo sobre lo que haga falta (por
ejemplo, solo `SELECT` para consultas).

### Archivos por SSH: rsync, scp y git

La envoltura usa la credencial del alias e ignora el host que le pasen:

```bash
rsync -e "santo ssh-envoltura ssh-prod" -av carpeta/ servidor:/destino/
GIT_SSH_COMMAND="santo ssh-envoltura ssh-prod" GIT_SSH_VARIANT=ssh git pull
```

`GIT_SSH_VARIANT=ssh` hace falta para que git pase el puerto con `-p` y no con otras opciones.

`santo ayuda` muestra todos los comandos.

### Claves para tus programas (fase 4)

Un sitio PHP o un servicio Node tuyo necesita una clave para trabajar (la de su base de datos, la de una
pasarela, un token). En vez de dejarla en un `.env`, se guarda como credencial de tipo `programa` y el
programa la pide al agente con la librería: en el código queda solo el alias.

```bash
santo agregar programa tienda-db     # muestra el aviso, lo confirmas y escribes el valor sin eco
santo agregar programa tienda-db --archivo ~/clave.txt   # o lo lee de un archivo (luego ofrece borrarlo)
santo lista                          # las muestra como «programa», activas o pausadas (nunca el valor)
santo pausar tienda-db               # deja de entregarla ya (sin frase: cerrar siempre es fácil)
santo reanudar tienda-db             # vuelve a entregarla (pide la frase)
santo rotar tienda-db                # valor nuevo, sin eco (frase, o teléfono con la bóveda abierta)
santo quitar tienda-db               # la borra (pide la frase)
santo registro                       # las entregas quedan anotadas: alias y hora, nunca el valor
```

```php
require '/opt/santo/librerias/php/Secreto.php';          // PHP 8.2 o superior
$pdo = SantoYSena\Secreto::pdo($dsn, $usuario, 'tienda-db');   // la clave no pasa por tu código
$token = SantoYSena\Secreto::get('pasarela');                  // o el valor, para lo que no sea PDO
```

```js
import { secreto } from '/opt/santo/librerias/node/secreto.mjs';
const clave = await secreto('tienda-db');
```

La guía completa de las dos librerías (errores, ejemplos, qué protege y qué no) queda instalada en
`/opt/santo/librerias/LEEME.md` (en el repositorio, [`librerias/LEEME.md`](../../librerias/LEEME.md)).

Cómo funciona por dentro, en corto:

- Es **el único tipo que se entrega con su valor**. `ssh`, `mysql`, `http` y `web` siguen sin revelarse por
  ninguna vía: pedir uno de esos alias responde lo mismo que pedir uno que no existe.
- Viven en una **caja de programas** aparte de la bóveda: `/var/lib/santo/programas.syp`, cifrada con una
  llave que está al lado (`/var/lib/santo/programas.llave`, usuario `santo`, modo 600). El agente la abre
  solo al arrancar, aunque la bóveda esté bloqueada: un sitio tiene que poder arrancar tras un reinicio sin
  que nadie apruebe nada. **Respalda los dos archivos juntos**: la caja sin su llave no se puede leer.
- **Agregar, rotar, reanudar y quitar piden a la persona.** Agregar y rotar: la frase o, con la bóveda
  abierta y un teléfono emparejado, la aprobación en el teléfono (que muestra el alias y el tipo
  «programa», nunca el valor). Reanudar y quitar: la frase. Pausar no pide nada.
- **No hay tope de entregas.** Las librerías guardan el valor en la memoria del proceso, pero en un sitio
  PHP eso dura una petición web: cada petición que use la clave la pide una vez, y un tope por minuto
  tumbaría el sitio justo cuando tiene visitas (a quien quiere robar la clave le basta pedirla una vez).
  Un servicio de larga vida (Node, un `cron`) la pide una vez por proceso.
- **El registro agrupa las entregas** por alias y por minuto, para no crecer una línea por visita: la
  primera de cada minuto (y la primera tras un arranque del agente) se anota al momento; las demás salen
  en una línea de resumen, «N entregas más hasta esa hora». El archivo (`/var/lib/santo/registro.jsonl`)
  rota solo al llegar a 5 MiB: pasa a `registro.jsonl.1` y se conserva esa única generación. `santo
  registro [n]` lee solo el final (como mucho 4 MiB de cada uno de los dos archivos).
- No hay comando ni herramienta MCP que muestre el valor.
- `santo lista` necesita la bóveda abierta también para estas. **Eso no esconde los alias** de un programa
  de tu usuario: con la bóveda bloqueada, `santo registro` (que no pide frase) muestra los alias que se
  han entregado, y `entregar` y `pausar` responden distinto para un alias de programa que existe y para
  uno que no. Los nombres de las credenciales de programa no son un secreto frente a tu propio usuario.
  `santo estado` dice cuántas hay.
- Si el archivo de la caja o su llave se dañan, el agente sigue funcionando y a los programas les responde
  `no-disponible`; `santo estado` lo avisa. No se escribe nada encima: restaura los dos archivos de un
  respaldo o, si no lo hay, bórralos como root y vuelve a agregar las credenciales. Lo mismo pasa si
  **falta `programas.syp` y la llave dice que la caja ya tuvo contenido** (la llave mide 33 bytes en vez
  de 32 desde la primera vez que se guarda algo): el agente no la toma por una caja vacía.
- Mientras la caja no esté disponible **tampoco se puede agregar nada a la bóveda** (`santo agregar`,
  `santo generar`): el agente no puede comprobar que el alias nuevo no sea ya el de una credencial de
  programa. Usar las credenciales que ya están sigue funcionando.
- El valor es texto. `--archivo` rechaza un archivo que no sea UTF-8 válido (un binario) en vez de
  guardarlo cambiado: conviértelo antes a texto (por ejemplo base64).

### Políticas por credencial

Cada credencial `ssh`, `mysql` o `http` puede llevar hasta tres reglas, que el agente aplica antes de cada uso,
sea de la IA o tuyo:

- **Horario**: fuera de la franja la credencial no se usa, aunque haya permiso, y el teléfono **no suena**. La
  hora es la del servidor. Lo que esté corriendo se corta al terminar la franja.
- **Tope de usos por hora**: pasado el tope, el siguiente uso te pregunta en el teléfono. Si apruebas, corre y
  empieza otra tanda igual al tope; si rechazas, no corre (el permiso sigue: para cortarlo, `santo revocar`).
  Sin teléfono emparejado, se rechaza.
- **Pedir siempre al teléfono**: cada uso pide tu huella («solo este uso»). La aprobación no deja permiso ni
  sirve para otro uso. `santo permitir` no funciona para esa credencial, y ponerle la regla le borra el permiso
  que tuviera (como `santo revocar`). Sin teléfono emparejado, el uso se rechaza.

```bash
santo politica bd-prod                                   # muestra la política
santo politica bd-prod --horario "lun-vie 08:00-18:00"   # también "lun,mie,vie 09:00-13:00" o "todos 07:00-22:00"
santo politica bd-prod --tope 30                         # usos por hora, de 1 a 1000
santo politica ssh-prod --siempre-telefono               # cada uso con tu huella
santo politica bd-prod --sin-horario                     # quita esa regla; también --sin-tope y --sin-siempre
santo politica bd-prod --quitar                          # quita las tres
santo politica bd-prod --horario "todos 07:00-22:00" --tope 30   # se pueden combinar; lo que no nombras queda igual
```

- **Todo cambio lo apruebas tú**, apriete o afloje: con un teléfono emparejado y la bóveda abierta, en el
  teléfono (que te muestra la política que va a quedar y la que había); si no, con la frase. La bóveda tiene
  que estar abierta. La IA no tiene ninguna herramienta para cambiar políticas; cuando una regla frena un uso,
  el mensaje le dice cuál, para que te avise en vez de reintentar.
- **Pedir un cambio lo puede cualquier programa** que corra como `micuenta`, también la IA, y en el teléfono
  aparece siempre como pedido desde la terminal. Lo que te protege es leer «Antes» y «Queda» antes de aprobar:
  si no lo pediste tú, rechaza.
- **Fuera del horario de una credencial, cambiar su política no hace sonar el teléfono**: `santo politica` te
  pide la frase. Así nadie puede pedirte en el teléfono, a deshoras, que quites el muro.
- `santo lista` y `santo estado` muestran la política en corto (`lun-vie 08:00-18:00 · 30 usos/h · siempre teléfono`).
- **Pedir siempre admite un uso cada 20 segundos.** Siguen valiendo los límites contra el cansancio de
  siempre: una solicitud por credencial cada 20 s y como mucho 3 esperando. Un uso que llega antes de los 20 s
  se rechaza con «espera 20 s y vuelve a intentar». Úsalo en credenciales delicadas que se usan poco, no en
  las que la IA usa a cada rato.
- Una solicitud de «solo este uso» espera tu respuesta 60 s; después ya no vale aunque el teléfono la siga
  mostrando un rato (si el relevo no está, hasta 5 minutos): aprobarla tarde no corre nada.
- La cuenta de usos de la última hora no se pierde al bloquear y desbloquear ni al cambiar la política; sí si el
  servicio se reinicia. **Solo aprobar el aviso de tope** (el que dice el tope y cuántos usos lleva) empieza otra
  tanda. Si la credencial ya está en su tope y el teléfono te pide un permiso o abrir la bóveda para ella,
  aprobarlo da el permiso pero ese uso no corre; el siguiente intento (pasados unos 20 segundos) te muestra el
  aviso de tope.
- Con la bóveda bloqueada el horario sigue valiendo: el agente guarda aparte una copia solo de los horarios
  (`horarios.json` en su carpeta de estado, sin ninguna clave). Si esa copia falta o está dañada, el teléfono te
  pedirá abrir la bóveda y, ya abierta, el horario se aplica igual antes de correr nada.
- `santo generar` respeta el horario de la credencial de cPanel y cuenta como un uso suyo para el tope.
- Si quitas tu último teléfono con `santo olvidar`, antes te dice qué credenciales con «pedir siempre» quedarían
  sin poder usarse y te pregunta (con la bóveda bloqueada no puede comprobarlo: lo dice y pregunta igual).
- **Lo que no hace**: dentro del horario y por debajo del tope, cualquier programa que corra como `micuenta`
  sigue pudiendo usar la credencial mientras haya permiso. El tope avisa, no impide: si apruebas, sigue. La hora
  la da el reloj del servidor, que root puede cambiar: un salto del reloj hacia adelante también vacía la cuenta
  del tope. Y cualquier programa de `micuenta` puede gastar los turnos para pedir al teléfono (uno por
  credencial cada 20 s, como mucho 3 esperando): con «pedir siempre», eso puede dejarte sin poder usar tú esa
  credencial mientras dure (lo verías en el teléfono y en `santo registro`). El detalle está en la sección 18 de
  `protocolo/ESPECIFICACION.md`.

### Archivos adjuntos en los enlaces

Un enlace de persona a persona puede llevar un archivo. El teléfono lo cifra antes de subirlo; el relevo guarda los
trozos cifrados en `/var/lib/santo-relevo/archivos` (la carpeta la crea él mismo) y los borra con el enlace. No hay
nada que activar: el relevo instalado ya usa esa carpeta. El detalle está en la sección 19 de
`protocolo/ESPECIFICACION.md`.

**Topes.** Los que trae el relevo son pequeños a propósito. Para cambiarlos, como root, crea un JSON que el usuario
`santo-relevo` pueda leer, por ejemplo `/etc/santo-relevo/topes-archivos.json` (carpeta `755`, archivo `644`), solo con
las claves que cambian (enteros de 0 en adelante; los tamaños, en bytes). Este ejemplo trae todas, con su valor por
omisión:

```json
{
  "archivo": 1048576,
  "vivosPorEmisor": 8388608,
  "vivosPorIp": 8388608,
  "porIpHora": 10,
  "total": 5368709120,
  "totalSinCuenta": 1073741824,
  "incompletaMs": 3600000
}
```

`total` es el espacio para los archivos de todos. `archivo` (lo que puede medir uno solo, con su relleno), los
`vivosPor…`, `porIpHora` y `totalSinCuenta` son solo para los que no van a cargo de la cuenta de una extensión.
`incompletaMs` es cuánto espera a una subida que no termina.

Después dile al relevo dónde está, con un archivo aparte que `instalar.sh` no pisa
(`/etc/systemd/system/santo-relevo.service.d/archivos.conf`):

```ini
[Service]
Environment=RELEVO_TOPES_ARCHIVOS=/etc/santo-relevo/topes-archivos.json
```

y corre `systemctl daemon-reload` y `systemctl restart santo-relevo`. Con una clave desconocida o un valor que no
vale, el relevo **no arranca** y dice cuál en `journalctl -u santo-relevo`: un tope mal escrito no se ignora en
silencio. Lo mismo si el archivo falta o no se puede leer.

**Para no aceptar archivos**, pon `"total": 0` en ese JSON: se rechaza cada archivo nuevo, y lo ya declarado termina de
subir y se entrega como siempre. No hay un interruptor: la app sigue ofreciendo adjuntar y falla al intentarlo, y
`/api/salud` sigue diciendo `"archivos":true`. Dejar `RELEVO_ARCHIVOS` vacía no los apaga: vuelve a la carpeta de siempre.

**Denuncias y vetos.** Quien recibió un archivo puede denunciar el enlace. No hay aviso: hay que mirar la lista. La
orden se corre con el usuario del servicio (con otro se niega):

```bash
cd /
sudo -u santo-relevo /usr/bin/node /opt/santo/relevo/bin/archivos.mjs denuncias
```

| Orden | Qué hace |
|---|---|
| `denuncias` | lista las denuncias, la más nueva primero |
| `vetar emisor <n>` | quien envió lo de la denuncia `<n>` no puede adjuntar más archivos: su llave, sin vencimiento, y su red por 30 días |
| `vetar equipo <cuenta>` | nadie puede adjuntar más archivos a cargo de esa cuenta de una extensión (escríbela como sale en la lista); sin vencimiento. No veta las llaves ni la red de sus miembros |
| `quitar-veto llave\|red\|equipo <valor>` | quita un veto |
| `borrar <id>` | destruye ese enlace y su archivo; tarda hasta un minuto. Solo sirve con un enlace que todavía tiene su archivo: con uno de solo texto, o ya usado, la orden muestra el mismo mensaje y no pasa nada |
| `vetos` | lista los vetos y los borrados pedidos |

Un veto no toca los enlaces de solo texto ni lo que ya estaba subido, y no hace falta reiniciar el relevo. **El
veto de red alcanza a todos los que declaren un archivo desde esa red**, no solo a quien se denunció (una oficina entera,
por ejemplo); si estorba, quita solo ese con `quitar-veto red <valor>`. El motivo de una denuncia lo escribe quien
denuncia: léelo como texto de un desconocido.

Las denuncias se borran solas a los 90 días. La excepción es un `denuncias.json.malo-…`: es un registro que el relevo
encontró dañado y apartó, y no se borra nunca solo. Bórralo tú cuando ya no te haga falta.
Si lo que falla es la lectura (permisos o disco), el relevo arranca igual y no toca el archivo, pero **no guarda denuncias
nuevas** hasta que lo arregles y lo reinicies. Lo dice una vez en `journalctl -u santo-relevo`; `denuncias` también
avisa si sigue sin poder leerse.

**Si aparece `enlaces.json.malo-…`** en `/var/lib/santo-relevo`, el relevo encontró dañado su archivo de enlaces, lo
apartó y empezó vacío. Mientras ese archivo siga ahí no borra los trozos que quedaron sueltos, para que restaurarlo los
recupere. Ocupan disco sin contar en el tope: restáuralo, o retíralo de esa carpeta, y reinicia el relevo.

**Al actualizar**, si usas el servidor de equipos (una extensión aparte del relevo), repite su instalación después de
cada reinstalación de este programa: se compila contra el núcleo instalado en `/opt/santo/nucleo`.

## Riesgos que quedan

Lo que santo **no** cubre en este nivel, dicho sin rodeos:

- **La ventana del permiso.** Mientras un permiso esté vigente, cualquier programa que corra como
  `micuenta` (la IA o un sitio comprometido) puede usar esa credencial, no solo la IA. Lo que hace
  queda en el registro, y al vencer, revocar o bloquear se corta. Da permisos cortos y solo a lo que
  haga falta.
- **Que te roben la frase si `micuenta` está comprometido.** La frase se escribe en una terminal de
  `micuenta`. Un sitio comprometido que cambie tu perfil puede ponerte un `santo` falso o un alias
  que la capture (ver [Uso diario](#uso-diario)), o registrar lo que tecleas. Con la frase puede abrir
  la bóveda y darse permisos; los valores siguen sin salir del agente, pero los permisos sí. Escribe
  la frase solo con `/usr/local/bin/santo` desde una sesión SSH nueva y revisa tu perfil si algo
  te parece raro.
- **La confianza al instalar.** `preparar.sh` compila y arma el programa como `micuenta`, y root lo
  copia a `/opt/santo` revisando su forma, no su contenido. Si `micuenta` ya estaba comprometido al
  preparar o al actualizar, el agente instalado también lo está. Es un riesgo aceptado para esta fase:
  prepara e instala solo cuando confíes en el estado del usuario. Este riesgo desaparece cuando el
  servicio pase a su propio servidor dedicado.
- **El freno de la frase es uno solo.** Tras una frase mala el agente espera (1 s, 2 s, 4 s... hasta
  5 min) antes de aceptar otra, sin importar quién la mande. Un programa de `micuenta` puede mandar
  una frase mala cada pocos minutos y tenerte esperando. Se nota en `santo registro` (filas con
  alias `-` rechazadas); si pasa, `micuenta` está comprometido.
- **Las «bases permitidas» de MySQL no son control de acceso.** Lo que el SQL puede leer o cambiar
  lo deciden los `GRANT` del usuario MySQL (ver [MySQL](#mysql)). Un usuario MySQL por credencial.

Con el teléfono aprobador (fase 1b):

- **Una PWA alterada.** La app del teléfono la sirve el relevo en su propio origen
  (`https://app.santoysena.app`), que Apache publica con un `include` de root: `micuenta` (un sitio comprometido,
  la IA) no puede cambiarla ni poner otra página en ese origen. Quien sí puede es quien tome root o el servicio del
  relevo: al aprobar algo legítimo podría quedarse con la llave del teléfono y abrir la bóveda. El HASH publicado
  permite compararla con lo servido, a mano (ver
  [Comprobar que la PWA servida es la publicada](#comprobar-que-la-pwa-servida-es-la-publicada)); hoy cubre
  `app.js`, `sw.js` y `recibir.js`, no el HTML ni el CSS. Lo cierra una app instalada (fase 2).
- **La passkey se sincroniza con tu cuenta de Google.** Proteger esa cuenta es parte de proteger la bóveda:
  usa la verificación en dos pasos. La passkey sola, en otro aparato, no abre la bóveda (las llaves del
  teléfono no salen de él), pero la cuenta de Google tomada junto con un teléfono emparejado sí.
- **Guarda la frase fuera del servidor** (en papel o en tu gestor de contraseñas). Si pierdes los
  teléfonos y la frase, pierdes la bóveda.
- **Olvidar un teléfono no cambia la llave de la bóveda.** `santo olvidar` quita su ranura de la bóveda y
  del `.bak`, pero tus respaldos anteriores la conservan: si perdiste el teléfono, bórralos.
- **El origen de una solicitud lo declara quien pide.** «Dice ser tu servidor» puede ser la IA.
  Rechaza lo que no esperabas.
- **El relevo ve metadatos.** No ve qué se pide, las claves ni el código de emparejar, pero sí cuándo llega
  cada mensaje y a qué buzón, de qué tipo es (solicitud, respuesta, estado...), desde qué IP, cuándo lee
  cada dueño y las suscripciones de avisos. También ve qué teléfonos son de qué servidor, cuántos hay, y cuándo
  emparejas o quitas uno. Los avisos que leen Google o Apple solo dicen «Hay algo que
  aprobar» o «Llegó una clave nueva».
- **Disponibilidad.** El relevo es público, pero un desconocido no puede ocupar buzones: un servidor nuevo entra
  solo con un código de alta de un solo uso, y un teléfono, solo si su servidor lo respalda. Los mensajes van
  firmados. Cada servidor tiene su propio cupo (12 buzones y 512 KiB de mensajes; 50 mensajes por buzón y 60 por
  minuto), y el relevo entero, 32 servidores y 384 buzones. Si actualizas desde una versión anterior, hasta 14 días
  después quien conozca el buzón de **tu servidor** todavía puede dejarle mensajes sin firma y llenarlo (bastan unos
  cuatro mensajes grandes, de 64 KiB). Mientras está lleno, las respuestas de tus teléfonos se rechazan; se vacía en cuanto
  tu servidor lo lee, y lo lee apenas está escuchando. Ese plazo termina antes, un día después de que abras la app
  nueva en todos tus teléfonos. El buzón de cada teléfono deja de aceptar mensajes sin firma mucho antes: en cuanto tu
  servidor nuevo le manda al relevo su lista de teléfonos. Quien controle
  el relevo, o lo tumbe, puede dejarte sin avisos. La frase sigue funcionando siempre.

Con las credenciales de programa (fase 4):

- **Cualquier programa que corra como `micuenta` puede pedirlas.** Una credencial `programa` la puede pedir
  cualquier programa que corra con tu usuario, incluida la IA y un sitio comprometido de esa cuenta, y sin
  permiso ni aprobación cada vez (quien controle el usuario puede hablar con el socket directamente). La
  librería protege contra el repositorio publicado, el respaldo de la carpeta, el archivo leído por error y
  el historial; **no** contra código plantado en el mismo usuario. Por eso lo que solo usa una persona o la IA
  se guarda con los otros tipos (`ssh`, `mysql`, `http`), que nunca se revelan. Si sospechas, `santo pausar`
  corta las entregas al instante; después cambia la clave en el sistema de destino y usa `santo rotar`.
- **`santo` y root pueden leerlas sin la frase.** La caja de programas se cifra con una llave que está en el
  mismo servidor, en la carpeta de estado del agente (modo 600): la frase de la bóveda y el teléfono **no**
  la protegen. Quien sea `santo` o root, o quien se lleve un respaldo de `/var/lib/santo` con los dos
  archivos, las lee. `micuenta` no puede leer esos archivos; solo pedir por el socket.
- **El registro no dice qué proceso pidió.** Cada entrega queda en `santo registro` con el alias y la hora,
  nunca con el valor, pero **sin** el PID ni el usuario de quien pidió: Node no da acceso a esos datos del
  socket (`SO_PEERCRED`) sin un módulo nativo, y no se agregó ninguno. El usuario se sabe de todos modos (al
  socket solo entran los miembros de `santo-uso`, es decir `micuenta`); el proceso, no.
- **No hay tope de entregas y la librería guarda el valor en memoria.** Quien pueda pedir la clave puede
  pedirla cuantas veces quiera (con una le basta). Un programa que ya la recibió la conserva hasta que
  termina: pausar o rotar no se la quitan. Tras `santo rotar`, reinicia los servicios de larga vida.
- **Pausar no pide frase: cualquier programa de tu usuario puede parar un sitio.** `santo pausar <alias>`
  (o el pedido `pausar` por el socket) lo acepta el agente de cualquier cliente, sin frase ni teléfono,
  porque cortar tiene que ser fácil. La otra cara: código plantado en `micuenta` puede pausar las
  credenciales de tus sitios y dejarlos sin clave, y **reanudar exige una persona con la frase**. No roba
  nada, pero es una forma de tumbar un sitio hasta que alguien llegue. La pausa queda en `santo registro`.
- **El registro guarda dos archivos de 5 MiB como mucho.** Al rotar se pierde lo más viejo; y las entregas
  contadas en el minuto en curso (no la primera, que ya está escrita) se pierden si el agente muere de
  golpe (`kill -9`, un corte de luz).
- **Antes de PHP 8.2 una conexión que falla puede dejar la clave en el `error_log`** (la traza de la
  excepción lleva la contraseña). Por eso la librería PHP no carga con un PHP anterior a 8.2.
- **Lo que haga tu programa con la clave.** Si la escribe en un registro propio, la muestra en un error o la
  deja en una caché, la caja no puede evitarlo.

## Si algo falla

- `systemctl status santo-agente` y `journalctl -u santo-agente -n 50 --no-pager` (como root).
- «No se pudo conectar con el agente»: revisa que el servicio esté activo, que `id` muestre
  `santo-uso` (si no, entra de nuevo por SSH) y que `ls -l /run/santo` funcione como `micuenta`
  (si no, es CageFS: ver «Si hay jaula» en el paso 2 de [Orden](#orden)).
- Tu sitio o servicio recibe `sin-permiso` de la librería aunque en tu terminal `santo estado` funciona:
  el proceso que lo atiende arrancó antes de que tu usuario tuviera el grupo `santo-uso` (o lo lanzó uno
  que arrancó antes). Mira `grep Groups /proc/<pid>/status` y compáralo con `getent group santo-uso`. Se
  arregla reiniciando **entero** el proceso de larga vida desde una sesión nueva: el gestor de procesos
  de Node (no solo la aplicación), PHP-FPM o lsphp. Reiniciar un gestor compartido tumba unos segundos
  todo lo que maneja: planifícalo (ver el paso 3).
- La librería da `sin-agente` con el servicio activo, o PHP no encuentra
  `/opt/santo/librerias/php/Secreto.php`: el programa corre en una jaula (CageFS) que no ve `/run/santo`
  o `/opt/santo/librerias`. Ver «Si hay jaula» en el paso 2 de [Orden](#orden).
- `Secreto.php` lanza «necesita PHP 8.2 o superior»: el sitio corre con un PHP anterior; cámbiale la
  versión de PHP.
- `santo agregar` responde «La caja de programas no está disponible; no se puede comprobar el alias»: la
  caja de programas o su llave están dañadas o falta `programas.syp` (ver
  [Claves para tus programas](#claves-para-tus-programas-fase-4)).
- El relevo: `systemctl status santo-relevo` y `journalctl -u santo-relevo -n 50 --no-pager` (como root);
  `curl -fsS http://127.0.0.1:3050/api/salud` debe dar `"ok":true` (y `"archivos":true`, que dice que acepta archivos adjuntos).
- `curl -fsS http://127.0.0.1:3050/api/relevo` debe decir `"v":2`. Si da 404, corre el relevo de antes: vuelve a correr
  `instalar.sh`.
- «Falta dar de alta este servidor», o `alta-cerrada` en `journalctl -u santo-agente`: el relevo no conoce a este agente, o
  su código venció antes de usarse. Vuelve a correr `instalar.sh` con la misma carpeta de preparación: crea un
  código nuevo y reinicia el agente (la bóveda queda bloqueada). Mientras tanto, todo sigue con la frase.
- El relevo no arranca y su diario dice «No se pudo leer el archivo de buzones», «No se pudo hacer la copia del archivo de
  buzones» o «No se pudo guardar el archivo de buzones en su formato nuevo»: se detuvo para no perder tus teléfonos, y `buzones.json` quedó intacto. Revisa que
  `/var/lib/santo-relevo` y sus archivos sean de `santo-relevo` y que quede espacio en el disco (`df -h`); después,
  `systemctl restart santo-relevo` y vuelve a correr `instalar.sh`.
- Aparece `buzones.json.malo-…` en `/var/lib/santo-relevo`: el archivo estaba dañado; el relevo lo apartó y empezó vacío.
  Corre `systemctl restart santo-agente` (la bóveda queda bloqueada), y después cierra y abre la app en cada teléfono: no
  hay que emparejarlos de nuevo. Los mensajes pendientes se perdieron. Si pasó al instalar, `instalar.sh` ya reinició el
  agente: te lo avisa y termina con error para que no olvides abrir la app en los teléfonos.
- Aparece `agentes.json.malo-…` en la misma carpeta: pasó lo mismo con la lista de servidores admitidos. Vuelve a correr
  `instalar.sh`. Los códigos de alta que no se habían usado ya no sirven: crea otros.
- Esos archivos `.malo-…` no se borran solos. Bórralos cuando todo funcione.
- El relevo no arranca y su diario dice «topes de archivos»: el JSON de `RELEVO_TOPES_ARCHIVOS` tiene una clave o
  un valor que no vale, o no se puede leer (ver [Archivos adjuntos en los enlaces](#archivos-adjuntos-en-los-enlaces)).
