// Lo que la puerta ya sabe de los sistemas con plantilla (13.1): rutas sensibles y de descarga, la receta de la
// entrada con Chromium y la ruta de salida. Las palabras se buscan en la ruta normalizada, en minusculas y sin la
// consulta (reglas.ts); se suman a las genericas y a `reglas.sensibles` del sistema.
import type { RecetaEnsenada } from '@santo-y-sena/nucleo/puerta';

export interface Incluida {
  sensibles: string[];
  // parametros de la consulta (o del formulario) que eligen la accion: entran en la ruta canonica (reglas.ts)
  parametrosDeRuta: string[];
  descargas: string[];
  receta: RecetaEnsenada;
  salir: string;
}

export const INCLUIDAS: Record<'cpanel' | 'whm' | 'wordpress', Incluida> = {
  cpanel: {
    // clave, correo de contacto, dos pasos, tokens de API, SSH, FTP, cuentas de usuario y la clave de MySQL
    sensibles: [
      'passwd', 'change_password', 'contact', 'two_factor', 'twofactor', 'tfa', 'api_tokens', 'apitokens', 'tokens',
      'ssh', 'ftp', 'user_manager', 'usermanager', 'subaccount', 'webdisk', 'mysql/change',
      // nombres de modulo y funcion de la API 2 (por la consulta) y de UAPI (en la ruta, /execute/Modulo/funcion)
      'passwdpop', 'contactinformation', 'twofactorauth', 'change_password',
    ],
    // API 2 y API 1 por /json-api/...: el modulo y la funcion van en la consulta. UAPI los lleva en la ruta.
    parametrosDeRuta: ['cpanel_jsonapi_module', 'cpanel_jsonapi_func', 'cpanel_jsonapi_apiversion', 'api.version'],
    // copia de seguridad y descargas del administrador de archivos
    descargas: ['backup', 'download', 'getbackup', 'fullbackup'],
    receta: { usuario: '#user', clave: '#pass', boton: '#login_submit', totp: '#tfaToken' },
    salir: '/logout/?locale=es',
  },
  whm: {
    sensibles: [
      'passwd', 'chpass', 'change_root', 'contact', 'two_factor', 'twofactor', 'tfa', 'api_tokens', 'apitokens', 'tokens',
      'ssh', 'createacct', 'killacct', 'modifyacct', 'resellers', 'edit_reseller_nameservers', 'tweaksettings', 'security',
      'twofactorauth', 'api_token',
    ],
    // la API 1 de WHM lleva la funcion en la ruta (/json-api/<funcion>); por /json-api/cpanel, la de cPanel
    parametrosDeRuta: ['cpanel_jsonapi_module', 'cpanel_jsonapi_func', 'cpanel_jsonapi_apiversion', 'api.version'],
    descargas: ['backup', 'download', 'transfer'],
    receta: { usuario: '#user', clave: '#pass', boton: '#login_submit', totp: '#tfaToken' },
    salir: '/logout/?locale=es',
  },
  wordpress: {
    // perfiles y usuarios (clave y correo), claves de aplicacion, instalar o editar codigo
    sensibles: [
      'profile.php', 'user-edit.php', 'user-new.php', 'users.php', 'wp/v2/users', 'application-passwords',
      'plugin-install.php', 'plugin-editor.php', 'theme-editor.php', 'theme-install.php', 'options-general.php',
      // la API REST (tambien por ?rest_route=) y las acciones de admin-ajax.php (?action= o en el formulario)
      'wp/v2/plugins', 'wp/v2/themes', 'wp/v2/settings', 'install-plugin', 'update-plugin', 'delete-plugin',
      'install-theme', 'delete-theme', 'edit-theme-plugin-file',
      // subir o activar codigo, todas las opciones y el lote de la API (lleva otras rutas dentro del cuerpo)
      'update.php', 'plugins.php', 'themes.php', 'options.php', 'upload-plugin', 'upload-theme', 'batch/v1',
    ],
    parametrosDeRuta: ['rest_route', 'action', 'page'],
    descargas: ['export.php', 'export-personal-data', 'wp-admin/export'],
    receta: { usuario: '#user_login', clave: '#user_pass', boton: '#wp-submit', totp: null },
    salir: '/wp-login.php?action=logout',
  },
};
