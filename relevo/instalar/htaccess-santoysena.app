# santoysena.app: una sola direccion (https, sin www) y el relevo de Santo y Sena detras de Apache.
# Va en ~/public_html/santoysena.app/.htaccess, con estas reglas ARRIBA del bloque de cPanel.
# Nunca se agrega una condicion sobre el nombre de archivo pedido: /api y /app no son archivos del sitio.
RewriteEngine On
RewriteCond %{HTTPS} !=on [OR]
RewriteCond %{HTTP_HOST} !^santoysena\.app$ [NC]
RewriteRule ^ https://santoysena.app%{REQUEST_URI} [R=301,L]

# la PWA registra su service worker relativo a /app/: /app sin barra se lleva a /app/
RewriteRule ^app$ https://santoysena.app/app/ [R=301,L]
RewriteRule ^api/(.*)$ http://127.0.0.1:3050/api/$1 [P,L]
RewriteRule ^app/(.*)$ http://127.0.0.1:3050/app/$1 [P,L]

# php -- BEGIN cPanel-generated handler, do not edit
# Set the “ea-php82” package as the default “PHP” programming language.
<IfModule mime_module>
  AddHandler application/x-httpd-ea-php82 .php .php8 .phtml
</IfModule>
# php -- END cPanel-generated handler, do not edit
