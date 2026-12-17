# Instalar santo (nivel Blindado)

Santo guarda tus credenciales en una bóveda cifrada y deja que la IA las **use** (SSH, MySQL, HTTP)
sin ver nunca su valor. La bóveda la guarda un servicio de sistema que corre con su propio usuario,
`santo`; tú y la IA (usuario `micuenta`) solo hablan con él por un socket.

## Qué protege y qué no (aviso de nivel)

- **Protege los valores.** Ni la IA ni un sitio comprometido (todo lo que corre como `micuenta`,
  incluidos los sitios de PM2) puede leer la bóveda, la memoria del agente ni ninguna clave.
- **No protege el uso indebido durante un permiso vigente.** Mientras `ssh-prod` tenga permiso,
  cualquiera que corra como `micuenta` puede pedir `santo ssh ssh-prod "..."`, igual que la IA. Por
  eso los permisos son cortos (2 h por defecto, 12 h como máximo), van por credencial y todo queda en
  el registro (`santo registro`). `santo estado` y la descripción del servidor MCP lo recuerdan.
  Al vencer el permiso, con `santo revocar` o con `santo bloquear`, los usos en curso se cortan.
- Lo que queda sin cubrir está en [Riesgos que quedan](#riesgos-que-quedan).

## Los archivos de esta carpeta

| Archivo | Quién lo corre | Qué hace |
|---|---|---|
| `preparar.sh` | `micuenta` (nunca root) | Compila `nucleo`, `local` y `relevo`, construye la PWA (`pwa/dist`) y arma una carpeta de preparación (por defecto `~/.cache/santo-staging`) con `dist/`, `bin/` y solo las dependencias de producción (`npm ci --omit=dev`). Al final prueba `santo ayuda` y que cargue el relevo desde esa carpeta. |
| `instalar.sh` | root | Copia la carpeta de preparación a `/opt/santo`, crea el usuario y el grupo, instala el servicio y lo arranca. Se puede repetir sin daño. |
| `santo-agente.service` | (referencia) | La unidad de systemd del agente, endurecida. `instalar.sh` lleva una copia fija dentro y nunca lee este archivo; una prueba exige que las dos sean idénticas. |
| `../../relevo/instalar/santo-relevo.service` | (referencia) | La unidad del relevo (teléfono aprobador), con el mismo endurecimiento y usuario propio `santo-relevo`. Igual que la otra: va fija dentro de `instalar.sh` y una prueba exige que sean idénticas. |
| `../../relevo/instalar/htaccess-santoysena.app` | `micuenta` (sin root) | El `.htaccess` de `~/public_html/santoysena.app/`: la redirección a https sin `www` de hoy más `/api/` y `/app/` hacia el relevo (`127.0.0.1:3050`), arriba del bloque de cPanel. `instalar.sh` no lo toca: se copia a mano. |
| `lanzador-santo.sh` | (referencia) | El lanzador `/usr/local/bin/santo`. Igual que la unidad: va fijo dentro de `instalar.sh` y una prueba exige que sean idénticos. |
| `desinstalar.sh` | root | Quita el servicio y el programa. Pregunta aparte antes de borrar la bóveda y el usuario. |

## Orden

1. Como `micuenta`, desde el repositorio (un build a la vez: que no haya otro corriendo):

   ```bash
   local/instalar/preparar.sh            # o: local/instalar/preparar.sh ~/otra/carpeta
   ```

   La carpeta no puede estar bajo `/tmp`: en este servidor es `noexec` y la prueba no correría.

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
   less /root/santo-instalar/instalar.sh /root/santo-instalar/desinstalar.sh   # leerlos ahí (la unidad va dentro de instalar.sh)
   /root/santo-instalar/instalar.sh ~micuenta/.cache/santo-staging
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
      queda como estaba. Si no hay diferencias, no toca nada.
   4. Instala el lanzador `/usr/local/bin/santo` (de root, `755`; reemplaza el enlace de versiones
      anteriores). Es un script de una línea que limpia el entorno (`env -i`, `PATH=/usr/bin:/bin`) y
      corre `/usr/bin/node /opt/santo/local/bin/santo.mjs`: ni un `node` puesto antes en el `PATH`, ni
      `NODE_OPTIONS`, ni `SANTO_SOCKET` en el perfil de `micuenta` llegan al programa. Además, desde
      `/opt/santo` el programa ignora `SANTO_SOCKET` y `SANTO_ESTADO`.
   5. Muestra la unidad que va fija en `instalar.sh` (o sus diferencias con la instalada) y la
      instala; corre `systemctl daemon-reload` y `systemctl enable --now`. Si el servicio ya corría y hubo cambios, lo
      reinicia (la bóveda queda bloqueada).
   6. Comprueba como `micuenta` que `santo estado` responde. Si todavía no hay bóveda, termina
      pidiéndote que la crees **ya** (ver el paso 4 de abajo).
   7. (Fase 1b, el relevo) Crea el usuario de sistema `santo-relevo` (hogar `/var/lib/santo-relevo`,
      `700`; no está en `santo-uso`), genera las llaves VAPID en `/var/lib/santo-relevo/vapid.json`
      (`600`, dueño `santo-relevo`) solo si no existen, instala `santo-relevo.service`, la arranca y
      comprueba `http://127.0.0.1:3050/api/salud` y `/api/vapid`. Esos pasos van antes de la
      comprobación de `santo estado` del punto anterior, que es lo último que corre. Escucha solo en
      `127.0.0.1:3050`. El agente solo se reinicia (y la bóveda se bloquea) si cambió `nucleo/`,
      `local/` o su unidad; una actualización solo del relevo o de la PWA reinicia el relevo y no
      toca la bóveda. Si el relevo no responde, el instalador igual comprueba el agente y termina con
      error mostrando los dos resultados. Si ya existe `vapid.json`, root solo verifica que sea de
      `santo-relevo` con modo `600` y se detiene si no (nunca lo corrige él). Para verlo desde internet falta el `.htaccess` (ver abajo).
   8. Si falla, imprime (sin ejecutarlos) los pasos de CageFS: agregar `/run/santo` a
      `/etc/cagefs/cagefs.mp` y correr `cagefsctl --remount-all`.

   **Una vez instalado**, el programa en `/opt/santo` y `/usr/local/bin/santo` es de root: un sitio
   comprometido ya no puede cambiarlo para robar la frase. **Al instalar y en cada actualización**, en
   cambio, el código que root copia lo compiló y lo armó `micuenta` (`preparar.sh`, en carpetas de
   `micuenta`). El instalador revisa la *forma* de la copia (tipos de archivo, enlaces, dueños), no su
   *contenido*: si algo ya controlaba `micuenta` en ese momento, pudo cambiar el programa y el agente
   instalado quedaría comprometido. Ver [Riesgos que quedan](#riesgos-que-quedan).

3. Sal de la sesión SSH y entra de nuevo: las sesiones abiertas antes del paso 2 no tienen el grupo
   `santo-uso` y no llegan al socket. Lo mismo para Claude Code: ábrelo desde una sesión nueva.

4. **En seguida**, desde esa sesión nueva, crea la bóveda: `/usr/local/bin/santo iniciar`. Mientras
   no exista, cualquier programa de `micuenta` (la IA o un sitio) podría crearla antes con su propia
   frase. No vería tus claves (no hay ninguna), pero te dejaría fuera hasta que root la borre.
   `santo estado` muestra cuándo se creó la bóveda: si esa hora no es la tuya, bórrala como root
   (`/var/lib/santo/boveda.syb` y `boveda.syb.creada`) antes de guardar credenciales.

Para actualizar: repetir 1 y 2 (copiando de nuevo los scripts a `/root/santo-instalar`). Si hubo
cambios, después hay que desbloquear de nuevo.

## El `.htaccess` de santoysena.app (relevo)

Lo aplica `micuenta`, sin root: copiar `relevo/instalar/htaccess-santoysena.app` a
`~/public_html/santoysena.app/.htaccess` (guardando antes una copia del actual). Las reglas del
relevo van arriba del bloque de cPanel y la redirección a https sin `www` queda igual. Nunca se
agrega `RewriteCond %{REQUEST_FILENAME} !-f`. Se comprueba con `https://santoysena.app/api/salud` (200),
`https://santoysena.app/app/` (200) y que la landing siga en 200.

## Desinstalar

Como root, desde la copia de root (ver el paso 2):

```bash
/root/santo-instalar/desinstalar.sh
```

Detiene y deshabilita el agente y el relevo y borra `/opt/santo`, `/usr/local/bin/santo` y las dos
unidades. Luego pregunta **aparte** si borra `/var/lib/santo` (la bóveda: se pierden las credenciales),
si borra `/var/lib/santo-relevo` (buzones y llaves VAPID: los teléfonos emparejados dejan de servir) y
si borra el usuario `santo` y el grupo `santo-uso` (el usuario solo se borra si es el que creó `instalar.sh`:
de sistema, sin shell y con hogar `/var/lib/santo`). El usuario `santo-relevo` se pregunta aparte. Si agregaste `/run/santo` a CageFS, quítalo a mano, y
quita las reglas `/api` y `/app` del `.htaccess` de santoysena.app.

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
```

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
  preparar o al actualizar, el agente instalado también lo está. Neri lo aceptó así para esta fase:
  prepara e instala solo cuando confíes en el estado del usuario. Este riesgo desaparece cuando el
  servicio pase a su propio servidor dedicado.
- **El freno de la frase es uno solo.** Tras una frase mala el agente espera (1 s, 2 s, 4 s... hasta
  5 min) antes de aceptar otra, sin importar quién la mande. Un programa de `micuenta` puede mandar
  una frase mala cada pocos minutos y tenerte esperando. Se nota en `santo registro` (filas con
  alias `-` rechazadas); si pasa, `micuenta` está comprometido.
- **Las «bases permitidas» de MySQL no son control de acceso.** Lo que el SQL puede leer o cambiar
  lo deciden los `GRANT` del usuario MySQL (ver [MySQL](#mysql)). Un usuario MySQL por credencial.

## Si algo falla

- `systemctl status santo-agente` y `journalctl -u santo-agente -n 50 --no-pager` (como root).
- «No se pudo conectar con el agente»: revisa que el servicio esté activo, que `id` muestre
  `santo-uso` (si no, entra de nuevo por SSH) y que `ls -l /run/santo` funcione como `micuenta`
  (si no, es CageFS: ver el paso 8).
- El relevo: `systemctl status santo-relevo` y `journalctl -u santo-relevo -n 50 --no-pager` (como root);
  `curl -fsS http://127.0.0.1:3050/api/salud` debe dar `{"ok":true}`.
