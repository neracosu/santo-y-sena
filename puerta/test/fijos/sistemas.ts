// Sistemas de mentira para probar la puerta. Escuchan en 127.0.0.1, puerto 0 (al azar).
// Cada fabrica devuelve { url, cerrar(), vistos } (appDeUnaPagina agrega urlApi).
// `vistos` guarda cada peticion tal como llego (metodo, ruta, cabeceras, cuerpo).
//
// === panelClasico(opts?) === un panel tipo cPanel
//   opts: { dosPasos?, totp?, venceMs?, lento?, errorAlRechazar?, ecoAlRechazar?, raro? }
//   `raro` = el `panelRaro`: GET / sirve `<textarea id="xq1">` (usuario), `<textarea id="xq2">` (clave) y un
//   `<a id="ir">` que arma y envia el POST /login por JavaScript; ningun <input>, asi que la deteccion generica
//   no encuentra nada y solo una receta con esos selectores entra. Con `raro: 'cpanel'` los ids son los de la
//   receta incluida de cPanel (`user`, `pass`, `login_submit`).
//   GET /gzipmalo                  HTML con Content-Encoding gzip y un cuerpo que no es gzip (falla al descomprimir)
//   Usuario "admin", clave "secreta" (constantes USUARIO y CLAVE). `totp` = semilla base32 que exige un
//   segundo factor (codigo de 6 digitos; el campo `codigo` lleva inputmode=numeric y autocomplete=one-time-code).
//   `venceMs` = vida de la sesion (por defecto una hora). `errorAlRechazar` = GET / pone la cookie `visita`
//   (legible) y una clave mala en /login da 302 a /error (pagina 200 sin formulario). `ecoAlRechazar` = una clave
//   mala en /login da 200 con el formulario y la clave recibida escrita en el mensaje de error (un sistema que hace
//   eco de lo enviado); gana sobre `errorAlRechazar`. `php` = como un PHP con su configuracion por defecto: GET /
//   pone `PHPSESSID` (legible, sin HttpOnly) y la clave buena en /login autentica ESA cookie sin poner otra (302 a
//   /dentro); GET /dentro con ella da una pagina con un formulario «confirma con tu clave» (POST /dentro/confirmar),
//   sin ella 302 a /. `dentro(id)` dice si ese PHPSESSID sigue autenticado; GET /salir lo desautentica.
//   `cache` = GET / sale con ETag, Last-Modified, Expires y `Cache-Control: max-age=3600`, y contesta 304 a un
//   If-None-Match o If-Modified-Since (como un login.html estatico detras de Apache).
//   Rutas publicas:
//     GET  /                       formulario usuario/clave (con dosPasos, solo usuario)
//     POST /login                  entrada normal (usuario + clave) -> 302 /sess<10 digitos>/inicio
//     POST /login/usuario          (dosPasos) paso 1: devuelve el formulario de la clave
//     POST /login/clave            (dosPasos) paso 2: usuario oculto + clave
//     GET  /totp, POST /totp       (si hay `totp`) pide `codigo`; la sesion solo nace con el codigo bueno
//     GET  /salir                  borra la sesion y la cookie, 302 a /
//     POST /subir                  cuenta los bytes del cuerpo en flujo -> JSON { bytes }
//     GET  /bajar?mb=N             N MiB en flujo (chunked), N entre 0 y 4096
//     GET  /gzip, GET /br          pagina HTML con Content-Encoding gzip / br (por ruta, no por Accept-Encoding)
//     GET  /latin1                 pagina en ISO-8859-1 (cabecera y meta) con tildes
//     GET  /fuera                  302 a https://fuera.ejemplo/
//     GET  /estatico/app.js        el script que la pagina carga con <script integrity=...>
//     GET  /lento                  solo con opts.lento: 'cuelga' no responde nunca; 'corta' manda cabeceras
//                                  y un trozo y destruye el socket
//     GET  /noref                  pagina con `Referrer-Policy: no-referrer` y un formulario POST a /eco de su
//                                  propio origen (el navegador manda `Origin: null`)
//     POST /eco                    200 HTML con el texto `eco-recibido`; es la unica ruta que acepta `Origin: null`
//                                  (un sitio real con no-referrer tambien lo recibe de su propio navegador)
//     POST /cambiar-clave          200 HTML `clave-cambiada` (la puerta nunca deberia dejarlo pasar con un campo de clave)
//     GET  /respaldo               un archivo (`content-disposition: attachment`) con RESPALDO repetido 1000 veces
//     GET  /navega                 pagina cuyo script navega (`location.href`) a /latin1 del origen REAL, con la URL
//                                  armada por partes para que nadie la traduzca antes de tiempo
//   Rutas privadas (cookie `sesion` HttpOnly valida y token del path igual al de la sesion; si no, 302 a /):
//     GET|POST /sess<10 digitos>/<lo que sea>   pagina de inicio con enlaces absolutos a su propio origen
//                                  (tambien escapados `http:\/\/...` dentro de un <script type=application/json>),
//                                  CSP con nonce, script inline con nonce y <script integrity>.
//   Cookies: `sesion` (HttpOnly, Path=/, SameSite=Lax) y `csrftoken` (legible, Path=/). Con totp, entre el
//   paso de la clave y el del codigo hay una cookie `previa` (HttpOnly).
//   Todo POST con cabecera Origin que no sea el origen propio, o con Host que no sea el propio, da 403.
//   (Sin Origin se acepta, como hace un cliente que no es navegador.)
//
// === appDeUnaPagina(opts?) === app de una pagina con API en un segundo origen
//   opts: { conFormulario? }  Con `conFormulario: true`, `GET /entrar` sirve un formulario usuario/clave
//   (`admin` / `secreta`, como el panel; campos `usuario` y `clave`) y `POST /entrar` con credenciales buenas pone
//   la misma cookie y redirige a `/`; con credenciales malas vuelve a mostrar el formulario (200). Sin la opcion,
//   `GET /entrar` pone la cookie sin pedir nada (comportamiento por defecto).
//   url = origen de la pagina, urlApi = segundo servidor http en otro puerto (mismo host 127.0.0.1). El
//   navegador manda las mismas cookies a ambos, pero la puerta ata cada cookie al puerto que la puso: por eso
//   la entrada pasa por `urlApi`/api/marcar, que pone la misma cookie en el segundo origen (como un SSO).
//   En `urlApi`: GET /api/marcar?s=<valor>  pone `sesion=<valor>` (HttpOnly) y 302 a `url`/
//   En `url`:
//     GET /entrar                  pone la cookie `sesion` (HttpOnly) y 302 a /
//     GET /                        HTML minimo que llama a `urlApi`/api/datos con credenciales
//     GET /eventos                 SSE (text/event-stream): sin cookie 401; con cookie manda `data: tic N`
//                                  cada 50 ms hasta que el cliente cierre
//     GET /ws  (upgrade)           WebSocket de eco escrito a mano: sin cookie acepta el handshake y cierra
//                                  con codigo 4401; con cookie devuelve cada mensaje de texto o binario
//   En `urlApi`:
//     GET /api/datos               JSON { ok: true }; sin cookie 401. CORS: Allow-Origin = `url`,
//                                  Allow-Credentials true (responde tambien el OPTIONS de preflight).
//     GET /ws  (upgrade)           el mismo WebSocket de eco, en el origen hermano

import { createHash, randomBytes, randomInt } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { Secret, TOTP } from 'otpauth';

export interface PeticionVista {
  metodo: string;
  ruta: string; // path + query tal como llego
  cabeceras: IncomingHttpHeaders;
  cuerpo: Buffer; // vacio en /subir (solo se cuentan los bytes)
}

export interface SistemaDeMentira {
  url: string;
  cerrar(): Promise<void>;
  vistos: PeticionVista[];
  dentro?: (phpsessid: string) => boolean; // solo panelClasico con `php`
}

export interface OpcionesPanel {
  dosPasos?: boolean;
  totp?: string;
  venceMs?: number;
  lento?: 'cuelga' | 'corta';
  errorAlRechazar?: boolean;
  // una clave mala en /login da 302 a la pagina de entrada (true), a /volver, que a su vez redirige a ella ('vuelta'),
  // o a GET /login?error=1, que muestra el formulario en una ruta distinta de la de inicio ('login')
  vuelveAlRechazar?: boolean | 'vuelta' | 'login';
  ecoAlRechazar?: boolean;
  raro?: boolean | 'cpanel'; // `panelRaro`: el formulario no tiene <input> ni campo de clave (textareas y un enlace con JavaScript)
  php?: boolean;
  cache?: boolean;
  // detras de un terminador TLS (e2e/test/equipo.test.ts): el panel se enlaza y se compara (Host, Origin) con este origen
  origenPublico?: string;
}

/** Contenido de GET /respaldo (repetido 1000 veces): ni un trozo debe llegar si las descargas estan bloqueadas. */
export const RESPALDO = 'CONTENIDO-DEL-RESPALDO;';

export const USUARIO = 'admin';
export const CLAVE = 'secreta';

function escuchar(servidor: Server): Promise<number> {
  return new Promise((res, rej) => {
    servidor.once('error', rej);
    servidor.listen(0, '127.0.0.1', () => res((servidor.address() as AddressInfo).port));
  });
}

function cerrarServidor(servidor: Server): Promise<void> {
  return new Promise((res) => {
    servidor.close(() => res());
    servidor.closeAllConnections();
  });
}

function leerCuerpo(req: IncomingMessage): Promise<Buffer> {
  return new Promise((res, rej) => {
    const trozos: Buffer[] = [];
    req.on('data', (t: Buffer) => trozos.push(t));
    req.on('end', () => res(Buffer.concat(trozos)));
    req.on('error', rej);
  });
}

function contarCuerpo(req: IncomingMessage): Promise<number> {
  return new Promise((res, rej) => {
    let n = 0;
    req.on('data', (t: Buffer) => {
      n += t.length;
    });
    req.on('end', () => res(n));
    req.on('error', rej);
  });
}

function cookiesDe(cabeceras: IncomingHttpHeaders): Record<string, string> {
  const salida: Record<string, string> = {};
  for (const par of (cabeceras.cookie ?? '').split(';')) {
    const i = par.indexOf('=');
    if (i > 0) salida[par.slice(0, i).trim()] = par.slice(i + 1).trim();
  }
  return salida;
}

function html(res: ServerResponse, estado: number, cuerpo: string, extra: Record<string, string | string[]> = {}): void {
  res.writeHead(estado, { 'content-type': 'text/html; charset=utf-8', ...extra });
  res.end(cuerpo);
}

function redirigir(res: ServerResponse, destino: string, cookies: string[] = []): void {
  res.writeHead(302, { location: destino, ...(cookies.length ? { 'set-cookie': cookies } : {}) });
  res.end();
}

const APP_JS = 'document.documentElement.dataset.cargado = "si";\n';
const APP_JS_INTEGRIDAD = `sha256-${createHash('sha256').update(APP_JS).digest('base64')}`;

// ---------------------------------------------------------------------------------------------
// panelClasico

interface Sesion {
  vence: number;
  token: string; // el sess<10 digitos> de la ruta
}

export async function panelClasico(opts: OpcionesPanel = {}): Promise<SistemaDeMentira> {
  const vistos: PeticionVista[] = [];
  const sesiones = new Map<string, Sesion>();
  const previas = new Set<string>(); // usuario y clave bien, falta el codigo
  const phpDentro = new Set<string>(); // `php`: los PHPSESSID autenticados
  const venceMs = opts.venceMs ?? 3_600_000;
  let origen = '';
  let host = '';

  const formulario = (error = '', paso: 'todo' | 'usuario' | 'clave' = opts.dosPasos ? 'usuario' : 'todo', usuario = ''): string => {
    if (opts.raro) {
      const ids = opts.raro === 'cpanel' ? ['user', 'pass', 'login_submit'] : ['xq1', 'xq2', 'ir'];
      return `<!doctype html><html><head><meta charset="utf-8"><title>Panel raro</title></head><body>
<h1>Panel raro</h1>${error ? `<p class="error">${error}</p>` : ''}
<div><textarea id="${ids[0]}" aria-label="Identidad"></textarea><textarea id="${ids[1]}" aria-label="Santo"></textarea>
<a id="${ids[2]}" href="#" role="button">Pasar</a></div>
<script>document.getElementById('${ids[2]}').addEventListener('click', function (ev) {
  ev.preventDefault();
  var f = document.createElement('form'); f.method = 'post'; f.action = '/login';
  [['usuario', '${ids[0]}'], ['clave', '${ids[1]}']].forEach(function (p) {
    var i = document.createElement('input'); i.type = 'hidden'; i.name = p[0]; i.value = document.getElementById(p[1]).value; f.appendChild(i);
  });
  document.body.appendChild(f); f.submit();
});</script></body></html>`;
    }
    const accion = paso === 'todo' ? '/login' : paso === 'usuario' ? '/login/usuario' : '/login/clave';
    const campoUsuario =
      paso === 'clave'
        ? `<input type="hidden" name="usuario" value="${usuario}">`
        : '<label>Usuario <input name="usuario" type="text"></label>';
    const campoClave = paso === 'usuario' ? '' : '<label>Clave <input name="clave" type="password"></label>';
    return `<!doctype html><html><head><meta charset="utf-8"><title>Panel de pruebas</title></head><body>
<h1>Panel de pruebas</h1>${error ? `<p class="error">${error}</p>` : ''}
<form method="post" action="${accion}">${campoUsuario}${campoClave}<button type="submit">Entrar</button></form>
</body></html>`;
  };

  const formularioCodigo = (error = ''): string => `<!doctype html><html><head><meta charset="utf-8"><title>Verificación</title></head><body>
<h1>Verificación en dos pasos</h1>${error ? `<p class="error">${error}</p>` : ''}
<form method="post" action="/totp"><label>Código <input name="codigo" type="text" inputmode="numeric" autocomplete="one-time-code"></label><button type="submit">Verificar</button></form>
</body></html>`;

  const abrirSesion = (res: ServerResponse): void => {
    const idSesion = randomBytes(24).toString('hex');
    const token = `sess${String(randomInt(0, 1e10)).padStart(10, '0')}`;
    sesiones.set(idSesion, { vence: Date.now() + venceMs, token });
    redirigir(res, `/${token}/inicio`, [
      `sesion=${idSesion}; HttpOnly; Path=/; SameSite=Lax`,
      `csrftoken=${randomBytes(16).toString('hex')}; Path=/`,
      'previa=; Path=/; HttpOnly; Max-Age=0',
    ]);
  };

  const credencialesBuenas = (u: string | null, c: string | null): boolean => u === USUARIO && c === CLAVE;

  const pasarPorCredenciales = (res: ServerResponse): void => {
    if (opts.totp) {
      const previa = randomBytes(16).toString('hex');
      previas.add(previa);
      redirigir(res, '/totp', [`previa=${previa}; HttpOnly; Path=/; SameSite=Lax`]);
    } else abrirSesion(res);
  };

  const paginaPrivada = (res: ServerResponse, token: string): void => {
    const nonce = randomBytes(12).toString('base64');
    const enlace = `${origen}/${token}/otra`;
    const cuerpo = `<!doctype html><html><head><meta charset="utf-8"><title>Inicio del panel</title></head><body>
<h1>Inicio del panel</h1>
<a id="otra" href="${enlace}">Otra página</a>
<a href="${origen}/salir">Salir</a>
<a href="/fuera">Sitio externo</a>
<form method="post" action="${origen}/${token}/accion"><input name="dato" value="x"><button>Enviar</button></form>
<script type="application/json" id="datos">${JSON.stringify({ enlace }).replace(/\//g, '\\/')}</script>
<script nonce="${nonce}">window.__panel = { base: "${origen}/${token}/" };</script>
<script src="${origen}/estatico/app.js" integrity="${APP_JS_INTEGRIDAD}" crossorigin="anonymous"></script>
</body></html>`;
    html(res, 200, cuerpo, {
      'content-security-policy': `default-src 'self'; script-src 'self' 'nonce-${nonce}'; object-src 'none'`,
    });
  };

  const atender = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://x');
    const ruta = url.pathname;
    const metodo = req.method ?? 'GET';
    const cabeceras = req.headers;

    if (metodo === 'POST') {
      const o = cabeceras.origin;
      if ((o !== undefined && o !== origen && !(o === 'null' && ruta === '/eco')) || cabeceras.host !== host) {
        vistos.push({ metodo, ruta: req.url ?? '/', cabeceras, cuerpo: Buffer.alloc(0) });
        req.resume();
        html(res, 403, '<h1>403</h1><p>Origen no permitido</p>');
        return;
      }
    }

    if (metodo === 'POST' && ruta === '/subir') {
      const bytes = await contarCuerpo(req);
      vistos.push({ metodo, ruta: req.url ?? '/', cabeceras, cuerpo: Buffer.alloc(0) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ bytes }));
      return;
    }

    const cuerpo = await leerCuerpo(req);
    vistos.push({ metodo, ruta: req.url ?? '/', cabeceras, cuerpo });

    const form = new URLSearchParams(cuerpo.toString('utf8'));
    const cookies = cookiesDe(cabeceras);

    if (opts.php && metodo === 'GET' && ruta === '/') {
      return html(res, 200, formulario(), cookies.PHPSESSID ? {} : { 'set-cookie': `PHPSESSID=${randomBytes(16).toString('hex')}; Path=/` });
    }
    if (opts.php && ruta === '/dentro') {
      if (!cookies.PHPSESSID || !phpDentro.has(cookies.PHPSESSID)) return redirigir(res, '/');
      return html(res, 200, '<!doctype html><html><head><meta charset="utf-8"><title>Dentro</title></head><body><h1>Dentro del panel php</h1>'
        + '<form method="post" action="/dentro/confirmar"><label>Confirma con tu clave <input name="clave" type="password"></label><button>Borrar la cuenta</button></form></body></html>');
    }
    if (opts.php && metodo === 'POST' && ruta === '/login' && credencialesBuenas(form.get('usuario'), form.get('clave'))) {
      if (cookies.PHPSESSID) phpDentro.add(cookies.PHPSESSID);
      return redirigir(res, '/dentro');
    }
    if (opts.cache && metodo === 'GET' && ruta === '/') {
      const val = { etag: '"v1"', 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT', expires: 'Thu, 01 Jan 2099 00:00:00 GMT', 'cache-control': 'max-age=3600' };
      if (cabeceras['if-none-match'] !== undefined || cabeceras['if-modified-since'] !== undefined) {
        res.writeHead(304, val);
        res.end();
        return;
      }
      return html(res, 200, formulario(), val);
    }
    if (metodo === 'GET' && ruta === '/') return html(res, 200, formulario(), opts.errorAlRechazar ? { 'set-cookie': 'visita=1; Path=/' } : {});
    if (metodo === 'GET' && ruta === '/volver' && opts.vuelveAlRechazar) return redirigir(res, '/');
    if (metodo === 'GET' && ruta === '/login' && opts.vuelveAlRechazar === 'login') return html(res, 200, formulario('Usuario o clave incorrectos.'));
    if (metodo === 'GET' && ruta === '/error') return html(res, 200, '<!doctype html><h1>Error</h1><p>No se pudo entrar.</p>');
    if (metodo === 'POST' && ruta === '/login' && !opts.dosPasos) {
      if (credencialesBuenas(form.get('usuario'), form.get('clave'))) return pasarPorCredenciales(res);
      if (opts.ecoAlRechazar) return html(res, 200, formulario(`La clave «${form.get('clave') ?? ''}» no es correcta.`));
      if (opts.vuelveAlRechazar) return redirigir(res, opts.vuelveAlRechazar === 'vuelta' ? '/volver' : opts.vuelveAlRechazar === 'login' ? '/login?error=1' : '/?error=1');
      if (opts.errorAlRechazar) return redirigir(res, '/error');
      return html(res, 200, formulario('Usuario o clave incorrectos.'));
    }
    if (metodo === 'POST' && ruta === '/login/usuario' && opts.dosPasos) {
      const u = form.get('usuario') ?? '';
      if (u !== USUARIO) return html(res, 200, formulario('Usuario desconocido.'));
      return html(res, 200, formulario('', 'clave', u));
    }
    if (metodo === 'POST' && ruta === '/login/clave' && opts.dosPasos) {
      if (credencialesBuenas(form.get('usuario'), form.get('clave'))) return pasarPorCredenciales(res);
      return html(res, 200, formulario('Clave incorrecta.', 'clave', form.get('usuario') ?? ''));
    }
    if (ruta === '/totp' && opts.totp) {
      if (!cookies.previa || !previas.has(cookies.previa)) return redirigir(res, '/');
      if (metodo === 'GET') return html(res, 200, formularioCodigo());
      if (metodo === 'POST') {
        const totp = new TOTP({ secret: Secret.fromBase32(opts.totp) });
        const bueno = totp.validate({ token: (form.get('codigo') ?? '').trim(), window: 1 }) !== null;
        if (!bueno) return html(res, 200, formularioCodigo('Código incorrecto.'));
        previas.delete(cookies.previa);
        return abrirSesion(res);
      }
    }
    if (metodo === 'GET' && ruta === '/salir') {
      if (cookies.sesion) sesiones.delete(cookies.sesion);
      if (cookies.PHPSESSID) phpDentro.delete(cookies.PHPSESSID);
      return redirigir(res, '/', ['sesion=; Path=/; HttpOnly; Max-Age=0']);
    }
    if (metodo === 'GET' && ruta === '/bajar') {
      const mb = Math.min(4096, Math.max(0, Number(url.searchParams.get('mb') ?? '1') || 0));
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      const trozo = Buffer.alloc(65_536, 0x61);
      for (let resto = mb * 1_048_576; resto > 0; ) {
        const parte = resto >= trozo.length ? trozo : trozo.subarray(0, resto);
        resto -= parte.length;
        if (!res.write(parte)) await new Promise<void>((r) => {
          const listo = (): void => {
            res.off('drain', listo);
            res.off('close', listo);
            r();
          };
          res.on('drain', listo);
          res.on('close', listo); // el cliente aborto: 'drain' ya no llegara
        });
        if (res.destroyed) return;
      }
      res.end();
      return;
    }
    if (metodo === 'GET' && (ruta === '/gzip' || ruta === '/br')) {
      const crudo = Buffer.from(`<!doctype html><html><body><p>comprimido ${ruta.slice(1)} ${origen}/x</p></body></html>`);
      const codificado = ruta === '/gzip' ? gzipSync(crudo) : brotliCompressSync(crudo);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-encoding': ruta.slice(1),
        'content-length': codificado.length,
      });
      res.end(codificado);
      return;
    }
    if (metodo === 'GET' && ruta === '/gzipmalo') {
      const basura = Buffer.from('esto no es gzip, ni de lejos');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip', 'content-length': basura.length });
      res.end(basura);
      return;
    }
    if (metodo === 'GET' && ruta === '/latin1') {
      const texto =
        '<!doctype html><html><head><meta http-equiv="Content-Type" content="text/html; charset=ISO-8859-1"></head>' +
        `<body><p>Canción, año y niño</p><a href="${origen}/latin1">aquí</a></body></html>`;
      res.writeHead(200, { 'content-type': 'text/html; charset=ISO-8859-1' });
      res.end(Buffer.from(texto, 'latin1'));
      return;
    }
    if (metodo === 'GET' && ruta === '/noref') {
      return html(res, 200, `<!doctype html><html><head><meta charset="utf-8"><title>Sin referrer</title></head><body>
<form method="post" action="${origen}/eco"><input name="dato" value="y"><button id="enviar">Enviar sin referrer</button></form>
</body></html>`, { 'referrer-policy': 'no-referrer' });
    }
    if (metodo === 'POST' && ruta === '/eco') return html(res, 200, '<!doctype html><p>eco-recibido</p>');
    if (metodo === 'POST' && ruta === '/cambiar-clave') return html(res, 200, '<!doctype html><p>clave-cambiada</p>');
    if (metodo === 'GET' && ruta === '/respaldo') {
      res.writeHead(200, { 'content-type': 'application/gzip', 'content-disposition': 'attachment; filename="respaldo.tar.gz"' });
      res.end(RESPALDO.repeat(1000));
      return;
    }
    if (metodo === 'GET' && ruta === '/navega') {
      const [, ip, pto] = /^http:\/\/([^:]+):(\d+)$/.exec(origen)!;
      return html(res, 200, `<!doctype html><html><body><p>navegando</p>
<script>setTimeout(function () { location.href = 'http:' + '//' + '${ip}' + ':' + '${pto}' + '/latin1'; }, 100);</script>
</body></html>`);
    }
    if (metodo === 'GET' && ruta === '/fuera') return redirigir(res, 'https://fuera.ejemplo/');
    if (metodo === 'GET' && ruta === '/estatico/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'access-control-allow-origin': '*' });
      res.end(APP_JS);
      return;
    }
    if (ruta === '/lento' && opts.lento) {
      if (opts.lento === 'cuelga') return; // nunca responde; cerrar() corta el socket
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.write(Buffer.alloc(1024, 0x62));
      setTimeout(() => res.destroy(), 20);
      return;
    }

    const privada = /^\/(sess\d{10})(\/|$)/.exec(ruta);
    if (privada) {
      const sesion = cookies.sesion ? sesiones.get(cookies.sesion) : undefined;
      if (!sesion || sesion.vence <= Date.now() || sesion.token !== privada[1]) {
        if (cookies.sesion) sesiones.delete(cookies.sesion);
        return redirigir(res, '/');
      }
      return paginaPrivada(res, sesion.token);
    }

    html(res, 404, '<h1>404</h1>');
  };

  const servidor = createServer((req, res) => {
    // si el cliente aborta a medio cuerpo, cerrar sin ruido y sin promesa rechazada
    atender(req, res).catch(() => res.destroy());
  });

  const puerto = await escuchar(servidor);
  host = opts.origenPublico ? new URL(opts.origenPublico).host : `127.0.0.1:${puerto}`;
  origen = opts.origenPublico ? new URL(opts.origenPublico).origin : `http://${host}`;
  return { url: `http://127.0.0.1:${puerto}`, vistos, cerrar: () => cerrarServidor(servidor), dentro: (id) => phpDentro.has(id) };
}

// ---------------------------------------------------------------------------------------------
// appDeUnaPagina

export interface AppDeUnaPagina extends SistemaDeMentira {
  urlApi: string;
}

const GUID_WS = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function marco(opcode: number, carga: Buffer): Buffer {
  const n = carga.length;
  const cab = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65_536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | opcode, 127]), Buffer.alloc(8)]);
  if (n >= 65_536) cab.writeBigUInt64BE(BigInt(n), 2);
  return Buffer.concat([cab, carga]);
}

// Eco WebSocket minimo (RFC 6455): marcos enmascarados del cliente, sin fragmentacion ni extensiones.
function ecoWebSocket(socket: Socket, cabeceras: IncomingHttpHeaders, conCookie: boolean): void {
  const clave = String(cabeceras['sec-websocket-key'] ?? '');
  const acepta = createHash('sha1').update(clave + GUID_WS).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acepta}\r\n\r\n`);
  if (!conCookie) {
    const carga = Buffer.alloc(2 + 12);
    carga.writeUInt16BE(4401, 0);
    carga.write('sin sesion', 2);
    socket.end(marco(0x8, carga.subarray(0, 12)));
    return;
  }
  let pendiente = Buffer.alloc(0);
  socket.on('data', (t: Buffer) => {
    pendiente = Buffer.concat([pendiente, t]);
    for (;;) {
      if (pendiente.length < 2) return;
      const opcode = pendiente[0]! & 0x0f;
      let largo = pendiente[1]! & 0x7f;
      let pos = 2;
      if (largo === 126) {
        if (pendiente.length < 4) return;
        largo = pendiente.readUInt16BE(2);
        pos = 4;
      } else if (largo === 127) {
        if (pendiente.length < 10) return;
        largo = Number(pendiente.readBigUInt64BE(2));
        pos = 10;
      }
      const enmascarado = (pendiente[1]! & 0x80) !== 0;
      const mascara = enmascarado ? pendiente.subarray(pos, pos + 4) : null;
      if (enmascarado) pos += 4;
      if (pendiente.length < pos + largo) return;
      const carga = Buffer.from(pendiente.subarray(pos, pos + largo));
      if (mascara) for (let i = 0; i < carga.length; i++) carga[i]! ^= mascara[i % 4]!;
      pendiente = pendiente.subarray(pos + largo);
      if (opcode === 0x8) {
        socket.end(marco(0x8, carga.subarray(0, 2)));
        return;
      }
      if (opcode === 0x9) socket.write(marco(0xa, carga));
      else if (opcode === 0x1 || opcode === 0x2) socket.write(marco(opcode, carga));
    }
  });
  socket.on('error', () => socket.destroy());
}

export async function appDeUnaPagina(opts: { conFormulario?: boolean } = {}): Promise<AppDeUnaPagina> {
  const vistos: PeticionVista[] = [];
  let url = '';
  let urlApi = '';
  const sockets = new Set<Socket>();

  const registrar = (req: IncomingMessage): void => {
    vistos.push({ metodo: req.method ?? 'GET', ruta: req.url ?? '/', cabeceras: req.headers, cuerpo: Buffer.alloc(0) });
  };
  const conSesion = (req: IncomingMessage): boolean => (cookiesDe(req.headers).sesion ?? '').startsWith('ok-');

  const valorNuevo = (): string => `ok-${randomBytes(12).toString('hex')}`;
  const cookieDe = (v: string): string[] => [`sesion=${v}; HttpOnly; Path=/; SameSite=Lax`];
  // entra en `url` y pasa por la API para que el segundo origen ponga la misma cookie
  const entrarYMarcar = (res: ServerResponse): void => {
    const v = valorNuevo();
    redirigir(res, `${urlApi}/api/marcar?s=${v}`, cookieDe(v));
  };
  const formularioApp = (error = ''): string => `<!doctype html><html><head><meta charset="utf-8"><title>Entrar a la app</title></head><body>
<h1>Entrar a la app</h1>${error ? `<p class="error">${error}</p>` : ''}
<form method="post" action="/entrar"><label>Usuario <input name="usuario" type="text"></label><label>Clave <input name="clave" type="password"></label><button type="submit">Entrar</button></form>
</body></html>`;

  const principal = createServer((req, res) => {
    registrar(req);
    const ruta = new URL(req.url ?? '/', 'http://x').pathname;
    if (ruta === '/entrar' && opts.conFormulario) {
      if (req.method !== 'POST') return html(res, 200, formularioApp());
      void leerCuerpo(req).then((c) => {
        const f = new URLSearchParams(c.toString('utf8'));
        if (f.get('usuario') === USUARIO && f.get('clave') === CLAVE) entrarYMarcar(res);
        else html(res, 200, formularioApp('Usuario o clave incorrectos.'));
      }, () => res.destroy());
      return;
    }
    if (ruta === '/entrar') return entrarYMarcar(res);
    if (ruta === '/eventos') {
      if (!conSesion(req)) {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('sin sesion');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      let n = 0;
      const reloj = setInterval(() => res.write(`data: tic ${++n}\n\n`), 50);
      res.on('close', () => clearInterval(reloj));
      return;
    }
    if (ruta === '/') {
      html(
        res,
        200,
        `<!doctype html><html><head><meta charset="utf-8"><title>App de una página</title></head><body>
<div id="salida">cargando</div>
<script>fetch("${urlApi}/api/datos", { credentials: "include" }).then(r => r.json()).then(d => { document.getElementById("salida").textContent = JSON.stringify(d); });</script>
</body></html>`,
      );
      return;
    }
    html(res, 404, '<h1>404</h1>');
  });
  principal.on('upgrade', (req, socket) => {
    registrar(req);
    const ruta = new URL(req.url ?? '/', 'http://x').pathname;
    if (ruta !== '/ws' || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    sockets.add(socket as Socket);
    socket.on('close', () => sockets.delete(socket as Socket));
    ecoWebSocket(socket as Socket, req.headers, conSesion(req));
  });

  const api = createServer((req, res) => {
    registrar(req);
    const cors = {
      'access-control-allow-origin': url,
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'content-type',
      vary: 'Origin',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const u = new URL(req.url ?? '/', 'http://x');
    const ruta = u.pathname;
    if (ruta === '/api/marcar') {
      const v = u.searchParams.get('s') ?? '';
      return redirigir(res, `${url}/`, /^ok-[0-9a-f]{24}$/.test(v) ? cookieDe(v) : []);
    }
    if (ruta === '/api/datos') {
      if (!conSesion(req)) {
        res.writeHead(401, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404, cors);
    res.end();
  });

  api.on('upgrade', (req, socket) => {
    registrar(req);
    const ruta = new URL(req.url ?? '/', 'http://x').pathname;
    if (ruta !== '/ws' || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    sockets.add(socket as Socket);
    socket.on('close', () => sockets.delete(socket as Socket));
    ecoWebSocket(socket as Socket, req.headers, conSesion(req));
  });

  const [puerto, puertoApi] = await Promise.all([escuchar(principal), escuchar(api)]);
  url = `http://127.0.0.1:${puerto}`;
  urlApi = `http://127.0.0.1:${puertoApi}`;
  return {
    url,
    urlApi,
    vistos,
    async cerrar() {
      for (const s of sockets) s.destroy();
      await Promise.all([cerrarServidor(principal), cerrarServidor(api)]);
    },
  };
}
