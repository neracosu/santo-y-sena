# Instalar la puerta de Santo y Sena

La puerta (`puerta/`) es el proxy que deja usar un sistema web sin que la clave ni la cookie de sesión real
lleguen al navegador. **Todavía no está instalada.** Esta carpeta trae lo necesario, escrito y probado solo como
texto (ningún script se ha ejecutado):

| Archivo | Qué es |
|---|---|
| `santo-puerta.service` | La unidad de systemd (referencia). `instalar.sh` lleva el mismo texto fijo dentro (`UNIDAD_PUERTA`) y una prueba exige que sean idénticos. El dominio no va en este archivo: lo agrega `instalar.sh` ya validado. |
| `apache-puerta.conf.plantilla` | El contenido del `include` de Apache (sin `<VirtualHost>`). **No lo instala ningún script.** |
| `LEEME.md` | Esta guía. |

## Quién hace qué

- **`instalar.sh --puerta <dominio>`** (root, desde `/root/santo-instalar`, ver `local/instalar/LEEME.md`): usuario y
  grupo `santo-puerta`, Chromium, la unidad, `RELEVO_PUERTA` en el relevo y las comprobaciones de abajo.
  No toca Apache, DNS ni certificados.
- **Cada paso con root de esta guía espera el OK de quien administra el servidor**: el dominio, el DNS comodín, el certificado comodín por
  DNS-01, el `include` de Apache y su reinicio. Si el servidor tiene otras cuentas cPanel con sitios en
  vivo, un error en Apache los tumba a todos. Antes de cada paso se explica la causa y se espera el OK; nada de
  `restart` a ciegas.
- **El dominio de la puerta lo eliges tú.** `<dominio>` en esta guía es un marcador. Tiene que ser un dominio propio, en minúsculas; la puerta usa
  `<dominio>` y todos sus subdominios (`p-xxxxxxxxxx.<dominio>` por cada sistema y `salud.<dominio>`).

## 1. Preparar (como `micuenta`, sin root)

```bash
local/instalar/preparar.sh
```

Construye `nucleo`, `local`, `relevo`, la PWA y `puerta/` (con su calce: falla si no queda `puerta/dist-calce/HASH`),
instala las dependencias de producción y deja `puerta/chromium.sha256` (la suma del Chromium de Playwright
`~/.cache/ms-playwright/chromium-1243`). Chromium no se copia aquí. Un build a la vez.

## 2. Instalar (root, con el OK de quien administra el servidor)

```bash
SANTO_USUARIO_IA=micuenta /root/santo-instalar/instalar.sh --puerta <dominio> ~micuenta/.cache/santo-staging
# si el servidor esta tras NAT (ver mas abajo):
SANTO_USUARIO_IA=micuenta /root/santo-instalar/instalar.sh --puerta <dominio> --propias <ip1>,<ip2> ~micuenta/.cache/santo-staging
```

Qué hace de más (cada uno es un paso con su confirmación): crea el usuario y grupo `santo-puerta` (el agente deja
`/run/santo/puerta.sock` en `santo:santo-puerta` modo `0660`; `micuenta` no está en ese grupo), cambia la unidad del
agente (`SupplementaryGroups=santo-uso santo-puerta`: **el agente se reinicia y la bóveda queda bloqueada**), copia
Chromium a `/opt/santo/chromium` comprobando su suma, instala `santo-puerta.service`, pone
`RELEVO_PUERTA=https://<dominio>` en la unidad del relevo (el relevo se reinicia) y comprueba:

1. que el **proceso** del agente tiene el grupo `santo-puerta` (lo lee de `/proc/<pid>/status`) y que el socket es
   `santo:santo-puerta 660`;
2. `curl -H "Host: salud.<dominio>" http://127.0.0.1:3060/__puerta/salud` responde 200 con `"chromium":true`: la
   puerta lanza Chromium una vez al arrancar, antes de escuchar, y la salud dice si pudo;
3. que `micuenta` **no** puede abrir `/run/santo/puerta.sock` (debe dar `EACCES`).

Si cualquiera de estas falla (el grupo, el socket mal o ausente, la salud sin `"chromium":true`, o un resultado que no
se entiende al probar el socket), el script **detiene y deshabilita** `santo-puerta.service` (también el de una
instalación anterior que estuviera corriendo) y sale con error en ese punto, diciendo qué mirar.

**Sin probar (no se ha probado en ningún servidor):** el sandbox de Chromium bajo la unidad. La
unidad deja pasar, además de `@system-service`, solo `chroot` y `seccomp` por nombre (según
`systemd-analyze syscall-filter`, `chroot` solo está en `@mount` y `@privileged`, y `seccomp` solo en `@known`), que
es lo que el sandbox pide. Si aun así Chromium no arranca, el paso de la salud lo detecta y para: ver «Si algo falla».

La app solo habla con la puerta si el relevo arranca con `RELEVO_PUERTA=https://<dominio>`: origen `https` exacto,
sin `:443`, sin ruta y en minúsculas. El script lo escribe así a partir del dominio validado.

### Cuándo hace falta `--propias` (NAT)

La puerta se niega a conectarse a destinos que sean este mismo servidor (no debe poder apuntar a cPanel, WHM ni a sus
sitios). Conoce las direcciones de las interfaces de red, pero si el servidor está **detrás de un NAT** su IP pública
no aparece en ninguna interfaz, y la puerta no la reconocería como propia. En ese caso se pasa `--propias <ips>` (las
IP públicas de este servidor, separadas por comas), que queda como `PUERTA_PROPIAS` en la unidad. **Hay que
comprobarlo**: mirar `ip -brief addr` y compararla con la IP que ve el mundo (`curl -fsS https://ifconfig.me` desde
el servidor, o la que da el DNS del dominio de un sitio de tu servidor). Si no coinciden, es NAT y `--propias` es
obligatorio. Después, con la puerta andando, probar que un sistema de prueba que apunte a esa IP pública sea
rechazado.

### Actualizar con la puerta ya instalada

Para actualizar hay que **repetir `--puerta <dominio>`** (y `--propias <ips>` si se usó la primera vez). Si la
puerta ya está instalada (existe `santo-puerta.service` o el grupo `santo-puerta`) y se corre `instalar.sh` sin
`--puerta`, el script **se niega** y sale con error antes de cambiar nada: de lo contrario dejaría al agente sin el
grupo de su socket (no arrancaría), borraría `/opt/santo/puerta` y `/opt/santo/chromium` y quitaría
`RELEVO_PUERTA` en silencio. No hay forma de quitar solo la puerta: `desinstalar.sh` quita todo Santo y Seña (agente,
relevo, puerta y `/opt/santo`). Si en `desinstalar.sh` se respondió que no a borrar el usuario y el grupo
`santo-puerta`, queda el grupo sin la unidad y `instalar.sh` sin `--puerta` se niega; hay dos salidas: repetir con
`--puerta <dominio>`, o borrar ese usuario y ese grupo (`userdel santo-puerta` y `groupdel santo-puerta`, con root y el
OK de quien administra el servidor) y repetir sin `--puerta`.

## 3. Pasos con root fuera del script (esperan el OK de quien administra el servidor)

Ninguno lo hace `instalar.sh`. Se hacen en este orden, uno por uno, con la causa explicada antes y el OK de quien administra el servidor.

1. **Dominio.** Registrar o elegir el dominio de la puerta y decidir dónde vive su DNS.
2. **DNS comodín.** Registros `A` (y `AAAA` si hay) para `<dominio>` **y** `*.<dominio>` apuntando a este servidor.
   Hace falta el comodín: cada sistema tiene su subdominio opaco.
3. **Certificado comodín por DNS-01.** Un certificado para `<dominio>` y `*.<dominio>`. El comodín solo se puede
   emitir con el desafío DNS-01 (un registro `TXT` en `_acme-challenge.<dominio>`); el HTTP-01 de cPanel/AutoSSL no
   sirve para comodines. Guardar la clave privada con modo `600`, solo de root. Anotar la renovación (dura 90 días).
4. **Dominio en cPanel y `include` de Apache.** La plantilla `apache-puerta.conf.plantilla` no es un host virtual
   completo: es el **contenido** del archivo `include` que cPanel mete *dentro* del `VirtualHost` que él mismo
   genera. Por eso primero cPanel tiene que conocer el dominio:
   1. Crear en cPanel el dominio de la puerta (cuenta que corresponda) y el subdominio comodín `*`. **En cPanel el
      comodín tiene su propio `VirtualHost`** (no queda como alias del dominio): `salud.<dominio>` y los subdominios
      opacos de los sistemas los sirve ese host, no el del dominio. Esas líneas (`ServerName`, `ServerAlias`) las
      crea cPanel; no van en la plantilla. Instalar también el certificado comodín del paso 3 (cPanel lo pone en
      los `VirtualHost` del 443; no va en la plantilla).
   2. **Comprobar el nombre real de la carpeta del comodín**: `ls /var/cpanel/userdata/<usuario>/` (cPanel la
      nombra con su versión «segura» del `*`, normalmente `_wildcard_.<dominio>`; si es otra, usar esa en las rutas
      de abajo) y, en el `httpd.conf` generado, el `ServerName`/`ServerAlias` de ese host.
   3. Poner el contenido de la plantilla (no lleva el dominio; solo se cambia `SECRETO_DEL_PROXY` por el contenido
      de `/var/lib/santo-puerta/proxy.secreto`, con `sed` como en `relevo/instalar/LEEME-apache.md`, sin mostrarlo ni
      pasarlo por la línea de comandos) en el `include` del host con TLS **del
      comodín** y, si se quiere servir también `<dominio>` sin subdominio, en el del dominio:
      `/etc/apache2/conf.d/userdata/ssl/2_4/<usuario>/_wildcard_.<dominio>/puerta.conf` y
      `/etc/apache2/conf.d/userdata/ssl/2_4/<usuario>/<dominio>/puerta.conf`
      (crear las carpetas si faltan, dueño root; los archivos con modo `600`, porque llevan el secreto).
   4. El puerto 80 (`/etc/apache2/conf.d/userdata/std/2_4/<usuario>/_wildcard_.<dominio>/` y
      `/etc/apache2/conf.d/userdata/std/2_4/<usuario>/<dominio>/`) **no lleva el proxy**: la puerta solo sirve por
      `https` (su cookie es `Secure`). Basta dejarlo vacío, o poner ahí una redirección a `https` si se quiere
      (`RewriteEngine On` y `RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]`). **Aviso:** según cPanel,
      un `include` propio en `userdata` desactiva la opción «Force HTTPS Redirect» de ese dominio; la redirección
      a `https` queda a cargo de este `include`.
   5. **Módulos de Apache:** `httpd -M` (o `apachectl -M`) debe listar `headers_module` (las `RequestHeader`),
      `proxy_module` y `proxy_http_module` (el `ProxyPass`; desde Apache 2.4.47 `proxy_http_module` también hace el
      `upgrade=websocket` de la plantilla, sin `proxy_wstunnel_module`). Si falta alguno, no seguir: se instala con
      EasyApache y el OK de quien administra el servidor.
   6. Reconstruir la configuración de Apache con las herramientas de cPanel (`/usr/local/cpanel/scripts/rebuildhttpdconf`)
      y, **antes de recargar**, comprobar con `apachectl -S` qué `VirtualHost` sirve `salud.<dominio>` (debe ser el
      del comodín, con el `include`). No se edita el `httpd.conf` generado.

   Todo esto, como cada paso con root, con el OK de quien administra el servidor. **No es un `.htaccess`**: si tu Apache
   (2.4.71 de cPanel, EA4, por ejemplo) prohíbe el proxy `[P]` en `.htaccess`, este `include` de root no se ve
   afectado. Si otros sitios de tu servidor lo tienen permitido con `RewriteOptions AllowPerDirProxy`, esa
   configuración no se toca: la puerta no depende de ella.
5. **Comprobar la sintaxis antes de recargar** (`apachectl configtest`) y recargar con el método de cPanel, nunca `restart` de todo Apache a
   ciegas. Después comprobar que los otros sitios del servidor siguen respondiendo 200.
6. **Probar de punta a punta:** `https://salud.<dominio>/__puerta/salud` debe responder 200 con `"chromium":true`
   desde fuera.

### X-Forwarded-For (importante para el pase)

La puerta ata el pase a la IP de la persona. Detrás de Apache, el par del socket es `127.0.0.1` y la IP real es la
**última** dirección de `X-Forwarded-For` (`ipDe` en `puerta/src/servidor.ts`). La plantilla borra la cabecera que
mande el cliente y fija la que Apache vio (`RequestHeader unset` y luego `set X-Forwarded-For "expr=%{REMOTE_ADDR}"`),
así la última es siempre la verdadera y el cliente no puede falsearla (mod_proxy puede agregar otra vez esa misma
dirección al final: no importa, la puerta toma la última). Si algún día hay otro proxy delante, hay que
revisarlo: la IP vista sería la suya.

## 4. Si algo falla

- `systemctl status santo-puerta` y `journalctl -u santo-puerta -n 50 --no-pager` (como root).
- «Falta construir la puerta»: correr de nuevo `preparar.sh` como `micuenta`.
- La salud no dice `"chromium":true` (`instalar.sh` ya detuvo la puerta): Chromium no arranca bajo la unidad. El
  filtro de llamadas al sistema (que ya deja pasar `chroot` y `seccomp`) o `PrivateDevices` pueden seguir siendo
  demasiado estrictos para su sandbox, que todavía no se ha probado en ningún servidor: leer el `journalctl` y relajar
  **solo** lo que indique, con el OK de quien administra el servidor. No quitar el sandbox (`PUERTA_SANDBOX=0`) sin decirlo.
- Un 403 en los sitios que usan proxy desde `.htaccess` tras tocar o actualizar Apache: en cPanel (EA4),
  `grep EA4 /etc/apache2/logs/error_log` dice si es el cambio EA4-418, que prohíbe ese proxy.

## Quitar la puerta

No hay forma de quitar solo la puerta: `/root/santo-instalar/desinstalar.sh` quita todo Santo y Seña (agente, relevo,
puerta y `/opt/santo`). Quita la puerta primero y pregunta aparte antes de borrar `/var/lib/santo-puerta`
(ahí está el secreto que fija los subdominios: borrarlo los cambia todos). El host virtual de Apache, el DNS y el
certificado los quita con root quien administra el servidor.
