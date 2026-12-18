// Lo que la puerta ya sabe de los sistemas con plantilla (13.1): rutas sensibles y de descarga, la receta de la
// entrada con Chromium y la ruta de salida. Las palabras se buscan en la ruta normalizada, en minusculas y sin la
// consulta (reglas.ts); se suman a las genericas y a `reglas.sensibles` del sistema.
import type { RecetaEnsenada } from '@santo-y-sena/nucleo/puerta';

export interface Incluida {
  sensibles: string[];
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
    ],
    // copia de seguridad y descargas del administrador de archivos
    descargas: ['backup', 'download', 'getbackup', 'fullbackup'],
    receta: { usuario: '#user', clave: '#pass', boton: '#login_submit', totp: '#tfaToken' },
    salir: '/logout/?locale=es',
  },
  whm: {
    sensibles: [
      'passwd', 'chpass', 'change_root', 'contact', 'two_factor', 'twofactor', 'tfa', 'api_tokens', 'apitokens', 'tokens',
      'ssh', 'createacct', 'killacct', 'modifyacct', 'resellers', 'edit_reseller_nameservers', 'tweaksettings', 'security',
    ],
    descargas: ['backup', 'download', 'transfer'],
    receta: { usuario: '#user', clave: '#pass', boton: '#login_submit', totp: '#tfaToken' },
    salir: '/logout/?locale=es',
  },
  wordpress: {
    // perfiles y usuarios (clave y correo), claves de aplicacion, instalar o editar codigo
    sensibles: [
      'profile.php', 'user-edit.php', 'user-new.php', 'users.php', 'wp/v2/users', 'application-passwords',
      'plugin-install.php', 'plugin-editor.php', 'theme-editor.php', 'theme-install.php', 'options-general.php',
    ],
    descargas: ['export.php', 'export-personal-data', 'wp-admin/export'],
    receta: { usuario: '#user_login', clave: '#user_pass', boton: '#wp-submit', totp: null },
    salir: '/wp-login.php?action=logout',
  },
};
