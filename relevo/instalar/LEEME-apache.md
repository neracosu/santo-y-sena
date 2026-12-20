# Publicar el relevo y la app del teléfono en `https://app.santoysena.app`

La app del teléfono guarda en el navegador las llaves con las que se aprueba y se abre la bóveda. El navegador se
las deja usar a **cualquier página del mismo origen**. Por eso la app no puede compartir origen con nada que
escriba la cuenta normal del servidor (sus sitios, la IA): vive en un subdominio propio que responde entero el
relevo, y el `rp.id` de las llaves de acceso es ese subdominio, no `santoysena.app`.

Ningún script hace estos pasos. Todos son de root, salvo el primero.

1. **Subdominio** (la cuenta, sin root): crear `app.santoysena.app` en cPanel, con su carpeta propia (por ejemplo
   `~/public_html/app.santoysena.app`, vacía). El DNS debe apuntar a este servidor y el certificado lo pone AutoSSL.
2. **Instalar o actualizar** (`local/instalar/LEEME.md`): `instalar.sh` crea `/var/lib/santo-relevo/proxy.secreto`
   y arranca el relevo con él.
3. **Copiar las plantillas a una carpeta de root y leerlas ahí** (la carpeta del repositorio es de la cuenta):

   ```bash
   cp /home/micuenta/santo-y-sena/relevo/instalar/{apache-app-ssl.conf.plantilla,apache-app-std.conf} /root/santo-instalar/
   chown root:root /root/santo-instalar/apache-app-*; chmod 600 /root/santo-instalar/apache-app-*
   less /root/santo-instalar/apache-app-ssl.conf.plantilla /root/santo-instalar/apache-app-std.conf
   ```

4. **Poner los include** (el secreto no pasa por la línea de comandos ni se muestra):

   ```bash
   umask 077
   D=/etc/apache2/conf.d/userdata
   install -d -m 755 $D/ssl/2_4/micuenta/app.santoysena.app $D/std/2_4/micuenta/app.santoysena.app
   S="$(tr -d '\n' < /var/lib/santo-relevo/proxy.secreto)"
   case "$S" in *[!A-Za-z0-9_-]* | '') echo "secreto inesperado"; exit 1 ;; esac
   sed "s/SECRETO_DEL_PROXY/$S/" /root/santo-instalar/apache-app-ssl.conf.plantilla > $D/ssl/2_4/micuenta/app.santoysena.app/santo.conf
   unset S
   chmod 600 $D/ssl/2_4/micuenta/app.santoysena.app/santo.conf
   install -m 644 /root/santo-instalar/apache-app-std.conf $D/std/2_4/micuenta/app.santoysena.app/santo.conf
   ```

5. **Módulos:** `httpd -M` debe listar `headers_module`, `proxy_module`, `proxy_http_module` y `rewrite_module`.
6. **Reconstruir, comprobar y recargar**, en ese orden, y nunca un `restart` a ciegas (si el servidor tiene otras
   cuentas con sitios en vivo, un error en Apache los tumba a todos):

   ```bash
   /usr/local/cpanel/scripts/rebuildhttpdconf
   apachectl configtest
   apachectl -S | grep app.santoysena.app
   /usr/local/cpanel/scripts/restartsrv_httpd --graceful
   ```

7. **Comprobar:**
   - `curl -s https://app.santoysena.app/api/salud` responde `{"ok":true}`;
   - `curl -sI https://app.santoysena.app/app/` trae `content-security-policy` y `strict-transport-security`;
   - un archivo cualquiera puesto en la carpeta web del subdominio **no** sale por `https` (da 404 del relevo);
   - los demás sitios del servidor siguen respondiendo 200.
8. **La página pública** (`santoysena.app`, la cuenta, sin root): poner `htaccess-santoysena.app` en su carpeta web.
   Ya no lleva proxy; solo manda los enlaces viejos de `/app/` al subdominio.

## Lo que esto no cubre

- Quien sea root en el servidor puede cambiar la app. La app publica su `HASH` para que se pueda comparar, pero hoy
  esa comparación es a mano.
- Un teléfono emparejado con el origen anterior (`santoysena.app`) tiene que emparejarse de nuevo: su llave de
  acceso pertenece a ese origen y el agente ya no la acepta.
- Si el certificado del subdominio se renueva con comprobación por `http`, esas rutas (`/.well-known/...`) salen
  de la carpeta web, pero por `http`: es otro origen.
