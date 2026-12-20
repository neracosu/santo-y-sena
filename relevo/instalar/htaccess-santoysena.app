# santoysena.app (la pagina publica): una sola direccion (https, sin www).
# Va en ~/public_html/santoysena.app/.htaccess, con estas reglas ARRIBA del bloque de cPanel.
# La app del telefono y el relevo YA NO pasan por aqui: viven en https://app.santoysena.app, que Apache publica
# con un include de root (LEEME-apache.md). Esta carpeta la puede escribir cualquier sitio de la cuenta; por eso
# aqui no hay ningun proxy, solo la redireccion de los enlaces viejos.
RewriteEngine On
RewriteCond %{HTTPS} !=on [OR]
RewriteCond %{HTTP_HOST} !^santoysena\.app$ [NC]
RewriteRule ^ https://santoysena.app%{REQUEST_URI} [R=301,L]

# enlaces viejos de la app (el fragmento #... lo conserva el navegador)
RewriteRule ^app(/.*)?$ https://app.santoysena.app/app/ [R=301,L]
