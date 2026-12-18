# Instalar la puerta de Santo y Sena

La puerta (`puerta/`) es el proxy que deja usar un sistema web sin que la clave ni la cookie de sesión real
lleguen al navegador. **Todavía no está instalada.** Esta carpeta trae lo necesario, escrito y probado solo como
texto (ningún script se ha ejecutado):

| Archivo | Qué es |
|---|---|
| `santo-puerta.service` | La unidad de systemd (referencia). `instalar.sh` lleva el mismo texto fijo dentro (`UNIDAD_PUERTA`) y una prueba exige que sean idénticos. El dominio no va en este archivo: lo agrega `instalar.sh` ya validado. |
| `apache-puerta.conf.plantilla` | El host virtual de Apache. **No lo instala ningún script.** |
| `LEEME.md` | Esta guía. |

## Quién hace qué

- **`instalar.sh --puerta <dominio>`** (root, desde `/root/santo-instalar`, ver `local/instalar/LEEME.md`): usuario y
  grupo `santo-puerta`, Chromium, la unidad, `RELEVO_PUERTA` en el relevo y las comprobaciones de abajo.
  No toca Apache, DNS ni certificados.
- **Cada paso con root de esta guía espera el OK de Neri**: el dominio, el DNS comodín, el certificado comodín por
  DNS-01, el `include` de Apache y su reinicio. Este VPS tiene otras cuentas cPanel con sitios de clientes en
  vivo: un error en Apache los tumba. Antes de cada paso se explica la causa y se espera el OK; nada de
  `restart` a ciegas.
- **El dominio de la puerta aún no está decidido** (el recomendado era `puertasantoysena.com`). Mientras tanto,
  `<dominio>` en esta guía es un marcador. Tiene que ser un dominio propio, en minúsculas; la puerta usa
  `<dominio>` y todos sus subdominios (`p-xxxxxxxxxx.<dominio>` por cada sistema y `salud.<dominio>`).

## 1. Preparar (como `micuenta`, sin root)

```bash
local/instalar/preparar.sh
```

Construye `nucleo`, `local`, `relevo`, la PWA y `puerta/` (con su calce: falla si no queda `puerta/dist-calce/HASH`),
instala las dependencias de producción y deja `puerta/chromium.sha256` (la suma del Chromium de Playwright
`~/.cache/ms-playwright/chromium-1243`). Chromium no se copia aquí. Un build a la vez.

## 2. Instalar (root, con el OK de Neri)

```bash
/root/santo-instalar/instalar.sh --puerta <dominio> ~micuenta/.cache/santo-staging
# si el servidor esta tras NAT (ver mas abajo):
/root/santo-instalar/instalar.sh --puerta <dominio> --propias <ip1>,<ip2> ~micuenta/.cache/santo-staging
```

Qué hace de más (cada uno es un paso con su confirmación): crea el usuario y grupo `santo-puerta` (el agente deja
`/run/santo/puerta.sock` en `santo:santo-puerta` modo `0660`; `micuenta` no está en ese grupo), cambia la unidad del
agente (`SupplementaryGroups=santo-uso santo-puerta`: **el agente se reinicia y la bóveda queda bloqueada**), copia
Chromium a `/opt/santo/chromium` comprobando su suma, instala `santo-puerta.service`, pone
`RELEVO_PUERTA=https://<dominio>` en la unidad del relevo (el relevo se reinicia) y comprueba:

1. `curl -H "Host: salud.<dominio>" http://127.0.0.1:3060/__puerta/salud` responde 200;
2. que `micuenta` **no** puede abrir `/run/santo/puerta.sock` (debe dar `EACCES`).

La app solo habla con la puerta si el relevo arranca con `RELEVO_PUERTA=https://<dominio>`: origen `https` exacto,
sin `:443`, sin ruta y en minúsculas. El script lo escribe así a partir del dominio validado.

### Cuándo hace falta `--propias` (NAT)

La puerta se niega a conectarse a destinos que sean este mismo servidor (no debe poder apuntar a cPanel, WHM ni a sus
sitios). Conoce las direcciones de las interfaces de red, pero si el servidor está **detrás de un NAT** su IP pública
no aparece en ninguna interfaz, y la puerta no la reconocería como propia. En ese caso se pasa `--propias <ips>` (las
IP públicas de este servidor, separadas por comas), que queda como `PUERTA_PROPIAS` en la unidad. **Hay que
comprobarlo**: mirar `ip -brief addr` y compararla con la IP que ve el mundo (`curl -fsS https://ifconfig.me` desde
el servidor, o la que da el DNS del dominio de un sitio de este VPS). Si no coinciden, es NAT y `--propias` es
obligatorio. Después, con la puerta andando, probar que un sistema de prueba que apunte a esa IP pública sea
rechazado.

## 3. Pasos con root fuera del script (esperan el OK de Neri)

Ninguno lo hace `instalar.sh`. Se hacen en este orden, uno por uno, con la causa explicada antes y el OK de Neri.

1. **Dominio.** Registrar o decidir el dominio de la puerta (recomendado: `puertasantoysena.com`) y dónde vive su DNS.
2. **DNS comodín.** Registros `A` (y `AAAA` si hay) para `<dominio>` **y** `*.<dominio>` apuntando a este servidor.
   Hace falta el comodín: cada sistema tiene su subdominio opaco.
3. **Certificado comodín por DNS-01.** Un certificado para `<dominio>` y `*.<dominio>`. El comodín solo se puede
   emitir con el desafío DNS-01 (un registro `TXT` en `_acme-challenge.<dominio>`); el HTTP-01 de cPanel/AutoSSL no
   sirve para comodines. Guardar la clave privada con modo `600`, solo de root. Anotar la renovación (dura 90 días).
4. **Host virtual de Apache.** Copiar `apache-puerta.conf.plantilla`, reemplazar `__DOMINIO__` y las dos rutas del
   certificado, y ponerlo como `include` del host virtual de la cuenta que corresponda (en cPanel, los `include`
   por usuario van en el árbol `userdata` de Apache y se aplican reconstruyendo la configuración de Apache con las
   herramientas de cPanel; no se edita el `httpd.conf` generado). **No es un `.htaccess`**: este Apache
   (EA4, 2.4.x) prohíbe el `[P]` en `.htaccess`. El `ProxyPass` del host virtual necesita que siga vigente
   `RewriteOptions AllowPerDirProxy` de los dos archivos `zz-ea4-418-allowperdirproxy.conf` solo para los demás
   sitios: no se tocan.
5. **Comprobar la sintaxis antes de recargar** y recargar con el método de cPanel, nunca `restart` de todo Apache a
   ciegas. Después comprobar que los otros sitios del VPS siguen respondiendo 200.
6. **Probar de punta a punta:** `https://salud.<dominio>/__puerta/salud` debe responder 200 desde fuera.

### X-Forwarded-For (importante para el pase)

La puerta ata el pase a la IP de la persona. Detrás de Apache, el par del socket es `127.0.0.1` y la IP real es la
**última** dirección de `X-Forwarded-For` (`ipDe` en `puerta/src/servidor.ts`). La plantilla borra la cabecera que
mande el cliente y fija la que Apache vio (`RequestHeader unset` y luego `set X-Forwarded-For "%{REMOTE_ADDR}s"`),
así la última es siempre la verdadera y el cliente no puede falsearla. Si algún día hay otro proxy delante, hay que
revisarlo: la IP vista sería la suya.

## 4. Si algo falla

- `systemctl status santo-puerta` y `journalctl -u santo-puerta -n 50 --no-pager` (como root).
- «Falta construir la puerta»: correr de nuevo `preparar.sh` como `micuenta`.
- Chromium no arranca bajo la unidad (el filtro de llamadas al sistema o `PrivateDevices` pueden ser demasiado
  estrictos para su sandbox, que no se probó en este servidor): leer el `journalctl` y relajar **solo** lo que
  indique, con el OK de Neri. No quitar el sandbox (`PUERTA_SANDBOX=0`) sin decirlo.
- Un 403 en todos los sitios Node tras tocar Apache: `grep EA4 /etc/apache2/logs/error_log` (ver las notas de la
  cuenta sobre EA4-418).

## Quitar la puerta

`/root/santo-instalar/desinstalar.sh` la quita primero y pregunta aparte antes de borrar `/var/lib/santo-puerta`
(ahí está el secreto que fija los subdominios: borrarlo los cambia todos). El host virtual de Apache, el DNS y el
certificado los quita Neri con root.
