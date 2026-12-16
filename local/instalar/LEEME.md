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

## Los archivos de esta carpeta

| Archivo | Quién lo corre | Qué hace |
|---|---|---|
| `preparar.sh` | `micuenta` (nunca root) | Compila `nucleo` y `local` y arma una carpeta de preparación (por defecto `~/.cache/santo-staging`) con `dist/`, `bin/` y solo las dependencias de producción (`npm ci --omit=dev`). Al final prueba `santo ayuda` desde esa carpeta. |
| `instalar.sh` | root | Copia la carpeta de preparación a `/opt/santo`, crea el usuario y el grupo, instala el servicio y lo arranca. Se puede repetir sin daño. |
| `santo-agente.service` | (lo instala `instalar.sh`) | La unidad de systemd del agente, endurecida. |
| `desinstalar.sh` | root | Quita el servicio y el programa. Pregunta aparte antes de borrar la bóveda y el usuario. |

## Orden

1. Como `micuenta`, desde el repositorio (un build a la vez: que no haya otro corriendo):

   ```bash
   local/instalar/preparar.sh            # o: local/instalar/preparar.sh ~/otra/carpeta
   ```

   La carpeta no puede estar bajo `/tmp`: en este servidor es `noexec` y la prueba no correría.

2. Como root, primero se pasan los scripts a una carpeta de root. `local/instalar/` es de `micuenta`:
   si algo corriera como `micuenta` (un sitio comprometido, por ejemplo), podría cambiar
   `instalar.sh` o la unidad (`User=root`, otro `ExecStart`) justo antes de que root los use.
   `instalar.sh` y `desinstalar.sh` se niegan a correr si su carpeta, ellos mismos o la unidad no
   son de root o si otros los pueden escribir.

   ```bash
   install -d -m 700 /root/santo-instalar
   cp /home/micuenta/santo-y-sena/local/instalar/{instalar.sh,desinstalar.sh,santo-agente.service} /root/santo-instalar/
   chown -R root:root /root/santo-instalar
   chmod 700 /root/santo-instalar/*.sh
   chmod 644 /root/santo-instalar/santo-agente.service
   less /root/santo-instalar/instalar.sh /root/santo-instalar/santo-agente.service   # leerlos ahí, antes de correr
   /root/santo-instalar/instalar.sh ~micuenta/.cache/santo-staging
   ```

   Muestra cada paso y pide confirmación antes de hacerlo (con `--si` no pregunta; úsalo solo si ya
   leíste los scripts y la unidad en `/root/santo-instalar`). Antes de cambiar nada comprueba que un
   usuario `santo` o un grupo `santo-uso` que ya existan sean los esperados (usuario de sistema, sin
   shell, hogar `/var/lib/santo`; en el grupo solo `micuenta` y `santo`) y que la unidad sea válida.
   Los pasos:

   1. Crea el usuario de sistema `santo`, sin shell de entrada, con hogar `/var/lib/santo` (`700`)
      y sin `~/.ssh`.
   2. Crea el grupo `santo-uso` y mete en él a `micuenta` y a `santo`. Ese grupo es el que deja hablar
      con el socket `/run/santo/agente.sock`.
   3. Copia la carpeta de preparación: la lee `micuenta` (con `tar`, root nunca la recorre), se arma en
      `/opt/santo.nuevo`, se revisa (solo archivos, carpetas y enlaces; enlaces solo dentro de
      `node_modules` y sin salir de la copia), queda de root (carpetas `755`, archivos `644`,
      `local/bin/santo.mjs` `755`) y solo entonces reemplaza `/opt/santo`. Si algo falla, `/opt/santo`
      queda como estaba. Si no hay diferencias, no toca nada.
   4. Crea el enlace `/usr/local/bin/santo` → `/opt/santo/local/bin/santo.mjs`.
   5. Muestra la unidad (o sus diferencias con la instalada), la valida (`User=santo`, `Group=santo`,
      el `ExecStart` exacto, ningún `Exec*` con `+`, `!` o `@`) y la instala; corre
      `systemctl daemon-reload` y `systemctl enable --now`. Si el servicio ya corría y hubo cambios, lo
      reinicia (la bóveda queda bloqueada).
   6. Comprueba como `micuenta` que `santo estado` responde.
   7. Si falla, imprime (sin ejecutarlos) los pasos de CageFS: agregar `/run/santo` a
      `/etc/cagefs/cagefs.mp` y correr `cagefsctl --remount-all`.

   **Una vez instalado**, el programa en `/opt/santo` y `/usr/local/bin/santo` es de root: un sitio
   comprometido ya no puede cambiarlo para robar la frase. **Al instalar**, en cambio, hay que confiar
   en la carpeta de preparación y en los scripts: por eso se pasan a una carpeta de root, se leen, y
   el instalador muestra y valida cada paso.

3. Sal de la sesión SSH y entra de nuevo: las sesiones abiertas antes del paso 2 no tienen el grupo
   `santo-uso` y no llegan al socket. Lo mismo para Claude Code: ábrelo desde una sesión nueva.

Para actualizar: repetir 1 y 2 (copiando de nuevo los scripts a `/root/santo-instalar`). Si hubo
cambios, después hay que desbloquear de nuevo.

## Desinstalar

Como root, desde la copia de root (ver el paso 2):

```bash
/root/santo-instalar/desinstalar.sh
```

Detiene y deshabilita el servicio y borra `/opt/santo`, `/usr/local/bin/santo` y la unidad. Luego
pregunta **aparte** si borra `/var/lib/santo` (la bóveda: se pierden las credenciales) y si borra el
usuario `santo` y el grupo `santo-uso` (el usuario solo se borra si es el que creó `instalar.sh`:
de sistema, sin shell y con hogar `/var/lib/santo`). Si agregaste `/run/santo` a CageFS, quítalo a mano.

## Uso diario

**La frase de la bóveda solo se escribe en tu propia terminal SSH.** Nunca corras `santo iniciar`,
`santo desbloquear`, `santo agregar`, `santo permitir` ni `santo quitar` con `!` dentro de Claude Code:
lo que escribes ahí lo ve la IA.

```bash
santo iniciar                  # una sola vez: crea la bóveda (frase de 12 caracteres o más)
santo desbloquear              # al empezar el día; se bloquea sola a las 8 h o tras 2 h sin uso
santo agregar ssh ssh-prod     # agrega una credencial (el secreto se escribe sin eco)
santo agregar mysql bd-prod --archivo ~/clave.txt   # o la lee de un archivo (luego ofrece borrarlo)
santo permitir ssh-prod 2h     # da permiso de uso (2 h si no dices; máximo 12 h)
santo revocar ssh-prod         # quita el permiso antes de tiempo
santo bloquear                 # cierra la bóveda y borra los permisos
santo estado                   # estado de la bóveda y de los permisos
santo registro                 # los últimos usos
```

### Conectar la IA (Claude Code)

Una sola vez, como `micuenta`:

```bash
claude mcp add santo -- santo mcp
```

La IA ve las herramientas de santo, usa las credenciales que tengan permiso vigente y nunca recibe
su valor: la salida llega tachada.

### Archivos por SSH: rsync, scp y git

La envoltura usa la credencial del alias e ignora el host que le pasen:

```bash
rsync -e "santo ssh-envoltura ssh-prod" -av carpeta/ servidor:/destino/
GIT_SSH_COMMAND="santo ssh-envoltura ssh-prod" GIT_SSH_VARIANT=ssh git pull
```

`GIT_SSH_VARIANT=ssh` hace falta para que git pase el puerto con `-p` y no con otras opciones.

`santo ayuda` muestra todos los comandos.

## Si algo falla

- `systemctl status santo-agente` y `journalctl -u santo-agente -n 50 --no-pager` (como root).
- «No se pudo conectar con el agente»: revisa que el servicio esté activo, que `id` muestre
  `santo-uso` (si no, entra de nuevo por SSH) y que `ls -l /run/santo` funcione como `micuenta`
  (si no, es CageFS: ver el paso 7).
