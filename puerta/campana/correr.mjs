#!/usr/bin/node
// Campana de medicion de la puerta: por cada sistema de campana.json corre los cinco controles (pasos.mjs) y mide
// cinco cosas. NO se corre contra nada real en este plan: se prueba contra sistemas de mentira. Ver LEEME.md.
// Uso: node campana/correr.mjs <campana.json>     (la puerta se carga de dist/: npm run construir)
//
// Mide, por sistema: (1) segundos de la entrada con Chromium y memoria pico del navegador; (2) segundos de la
// reentrada por receta; (3) mediana de milisegundos que la puerta agrega por peticion; (4) rss de la puerta en
// reposo, con 1 y con 10 sesiones navegando. El rss es el rss ABSOLUTO del proceso de esta campana (la puerta va
// dentro, con los modulos de Node y de Playwright cargados): es lo que se compara con el umbral de reposo.
//
// Cada sistema corre aislado: si uno no deja entrar o lanza en cualquier paso, su fila sale marcada como fallida con
// una nota fija, los demas se miden igual, la tabla siempre se escribe y el codigo de salida es distinto de 0.
// La campana NUNCA acepta `permitirInternos` del archivo de configuracion (ver LEEME.md): solo el argumento
// `opciones` de correrCampana, que usan las pruebas contra sistemas de mentira en 127.0.0.1.
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as pedirHttp } from 'node:http';
import { createServer as crearHttps } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { request } from 'undici';
import { CONTROLES } from './pasos.mjs';

const PERSONA = 'prueba';
const NOTA_FALLO = 'Falló: no se pudo medir este sistema.';
const NOTA_PERMITIR_INTERNOS = 'La campaña no acepta «permitirInternos» en su archivo de configuración: es solo para un servidor aparte y nunca puede apuntar al servidor donde corre Santo y Seña.';
const COLUMNAS = ['Sistema', 'Entró', '10 pantallas', 'Guardó', 'Archivos', 'En vivo', 'Entrada (s)', 'Chromium pico (MB)', 'Reentrada (s)', '+ms/petición', 'RSS reposo (MB)', 'RSS 1 ses. (MB)', 'RSS 10 ses. (MB)', 'Nota'];

const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const mediana = (xs) => {
  if (xs.length === 0) return null;
  const o = [...xs].sort((a, b) => a - b);
  const m = Math.floor(o.length / 2);
  return o.length % 2 ? o[m] : (o[m - 1] + o[m]) / 2;
};
const redondo = (x, d = 1) => (x === null || x === undefined ? null : Math.round(x * 10 ** d) / 10 ** d);
const mb = (bytes) => bytes / (1024 * 1024);

// ---- memoria de un arbol de procesos (Linux): suma del VmRSS del proceso y sus descendientes ----

function leerEstado(pid) {
  try {
    const estado = readFileSync(`/proc/${pid}/status`, 'utf8');
    const rss = /VmRSS:\s+(\d+) kB/.exec(estado);
    const pp = /PPid:\s+(\d+)/.exec(estado);
    return { rss: rss ? Number(rss[1]) * 1024 : 0, ppid: pp ? Number(pp[1]) : 0 };
  } catch {
    return null;
  }
}

export function rssDeArboles(raices) {
  const todos = new Map();
  try {
    for (const nombre of readdirSync('/proc')) if (/^\d+$/.test(nombre)) todos.set(Number(nombre), leerEstado(nombre));
  } catch {
    return 0;
  }
  let total = 0;
  const pendientes = [...raices];
  const vistos = new Set();
  while (pendientes.length > 0) {
    const p = pendientes.pop();
    if (vistos.has(p)) continue;
    vistos.add(p);
    const e = todos.get(p);
    if (e) total += e.rss;
    for (const [hijo, x] of todos) if (x && x.ppid === p) pendientes.push(hijo);
  }
  return total;
}

// Vigila los Chromium que lanza la puerta (`vigilar` de Entradas) y guarda el pico de memoria de todos ellos juntos.
function vigilarNavegadores() {
  const pids = new Set();
  let pico = 0;
  const reloj = setInterval(() => {
    if (pids.size === 0) return;
    const suma = rssDeArboles(pids);
    if (suma > pico) pico = suma;
  }, 100);
  reloj.unref();
  return {
    gancho: { lanzado: (pid) => pids.add(pid), cerrado: (pid) => pids.delete(pid) },
    reiniciar: () => {
      pico = 0;
    },
    pico: () => pico,
    parar: () => clearInterval(reloj),
  };
}

// ---- terminador TLS minimo (como Apache) para que Chromium hable https con los subdominios opacos ----

function levantarTerminador(llave, cert, puertoPuerta) {
  const srv = crearHttps({ key: llave, cert }, (req, res) => {
    const previo = req.headers['x-forwarded-for'];
    const xff = previo ? `${previo}, ${req.socket.remoteAddress ?? ''}` : (req.socket.remoteAddress ?? '');
    const salida = pedirHttp(
      { host: '127.0.0.1', port: puertoPuerta, method: req.method, path: req.url, headers: { ...req.headers, 'x-forwarded-for': xff } },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
        r.on('error', () => res.destroy());
      },
    );
    salida.on('error', () => (res.headersSent ? res.destroy() : (res.writeHead(502), res.end())));
    res.on('close', () => salida.destroy());
    req.pipe(salida);
  });
  srv.on('upgrade', (req, socket, cabeza) => {
    const lineas = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() !== 'x-forwarded-for') lineas.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    lineas.push(`X-Forwarded-For: ${req.socket.remoteAddress ?? ''}`);
    const dest = connect(puertoPuerta, '127.0.0.1');
    dest.on('error', () => socket.destroy());
    socket.on('error', () => dest.destroy());
    dest.write(lineas.join('\r\n') + '\r\n\r\n');
    if (cabeza.length > 0) dest.write(cabeza);
    dest.pipe(socket);
    socket.pipe(dest);
  });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(srv)));
}

// ---- la tabla ----

function celda(x) {
  return x === null || x === undefined ? '-' : String(x);
}

function estadoDe(r) {
  if (!r) return '-';
  if (!r.ok) return 'FALLA';
  if (/^No aplica/.test(r.nota)) return 'n/a';
  const parcial = /^Navegó (\d+) de (\d+) pantallas/.exec(r.nota);
  return parcial ? `ok (${parcial[1]} de ${parcial[2]})` : 'ok';
}

export function tablaDe(filas) {
  const lineas = filas.map((f) => [
    f.nombre, estadoDe(f.controles.entro), estadoDe(f.controles.navego), estadoDe(f.controles.guardo), estadoDe(f.controles.archivos), estadoDe(f.controles.vivo),
    f.entradaSeg, f.chromiumPicoMB, f.reentradaSeg, f.medianaMs, f.rssReposoMB, f.rss1MB, f.rss10MB, f.nota,
  ].map(celda));
  const anchos = COLUMNAS.map((c, i) => Math.max(c.length, ...lineas.map((l) => l[i].length)));
  const fila = (xs) => '| ' + xs.map((x, i) => x.padEnd(anchos[i])).join(' | ') + ' |';
  const sep = '|' + anchos.map((a) => '-'.repeat(a + 2)).join('|') + '|';
  return [fila(COLUMNAS), sep, ...lineas.map(fila)].join('\n');
}

// ---- la campana ----

/**
 * @param cfg  { dominio?, chromium, claves, sistemas: [{ id, nombre, inicio, alias, permitirInternos?, huellaCert?, selectores? }],
 *               peticiones? (30), sesiones? (10), dirCalce?, salida? }
 * @param deps { crearPuerta, enlaceDeEntrada, fuenteDeArchivo, Entradas, chromium (playwright) }  (por defecto, dist/)
 * @param opciones { permitirInternos? }  SOLO PROGRAMATICO (las pruebas contra 127.0.0.1); nunca viene del archivo ni de la linea de comandos
 * @returns { filas, tabla, fallos }  fallos = cuantos sistemas no se pudieron medir
 */
export async function correrCampana(cfg, deps, opciones = {}) {
  if (cfg.sistemas?.some((x) => x && 'permitirInternos' in x) || 'permitirInternos' in cfg) throw new Error(NOTA_PERMITIR_INTERNOS);
  const internos = opciones.permitirInternos === true;
  const { crearPuerta, fuenteDeArchivo, Entradas, chromium } = deps;
  const dominio = cfg.dominio ?? 'puerta.test';
  const peticiones = cfg.peticiones ?? 30;
  const sesiones = cfg.sesiones ?? 10;
  const tmp = mkdtempSync(join(tmpdir(), 'puerta-campana-'));
  const vig = vigilarNavegadores();
  let navegador = null;
  let terminador = null;
  let puerta = null;
  const filas = [];
  try {
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', `/CN=*.${dominio}`, '-addext', `subjectAltName=DNS:*.${dominio}`, '-days', '1', '-keyout', join(tmp, 'llave.pem'), '-out', join(tmp, 'cert.pem')],
      { stdio: 'ignore' },
    );
    const cert = readFileSync(join(tmp, 'cert.pem'));
    const huella = createHash('sha256').update(createPublicKey(cert).export({ type: 'spki', format: 'der' })).digest('base64');
    const sistemas = cfg.sistemas.map(({ selectores: _s, ...resto }) => (internos ? { ...resto, permitirInternos: true } : resto));
    const entradas = new Entradas({ chromium: cfg.chromium, vigilar: vig.gancho });
        puerta = await crearPuerta({
      dominio,
      puerto: 0,
      secreto: new Uint8Array(randomBytes(32)),
      sistemas,
      fuente: fuenteDeArchivo(cfg.claves),
      chromium: cfg.chromium,
      dirCalce: cfg.dirCalce ?? new URL('../dist-calce', import.meta.url).pathname,
      registro: join(tmp, 'registro.jsonl'),
      esquema: 'https',
      entradas,
    });
    terminador = await levantarTerminador(readFileSync(join(tmp, 'llave.pem')), cert, puerta.puerto);
    const puertoHttps = terminador.address().port;
    navegador = await chromium.launch({
      executablePath: cfg.chromium,
      headless: true,
      args: [`--host-resolver-rules=MAP *.${dominio} 127.0.0.1:${puertoHttps}`, `--ignore-certificate-errors-spki-list=${huella}`],
    });
    await espera(500);
    const rssReposoMB = redondo(mb(process.memoryUsage().rss));

    for (const cs of cfg.sistemas) {
      const fila = { id: cs.id, nombre: cs.nombre, controles: {}, rssReposoMB };
      filas.push(fila);
      try {
        const host = puerta.origenes.hostDe(cs.id, new URL(cs.inicio).origin);
        const s = puerta.origenes.sistema(cs.id);
        const urlPuerta = `https://${host}/`;
        const sistema = { ...cs, urlPuerta, hostReal: new URL(cs.inicio).host };

        // (1) entrada con Chromium: el vale canjeado en un contexto nuevo hace que la puerta entre al sistema real
        const ctx = await navegador.newContext();
        const page = await ctx.newPage();
        try {
          vig.reiniciar();
          const t0 = Date.now();
          const vale = puerta.pases.crearVale(PERSONA, cs.id, host);
          await page.goto(`https://${host}/__puerta/canjear?vale=${vale}&volver=%2F`, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => undefined);
          fila.entradaSeg = redondo((Date.now() - t0) / 1000);
          fila.chromiumPicoMB = redondo(mb(vig.pico()));
          for (const [nombre, control] of CONTROLES) {
            try {
              fila.controles[nombre] = await control(page, sistema);
            } catch {
              fila.controles[nombre] = { ok: false, nota: 'Falló: error inesperado del control.' };
            }
          }
        } finally {
          await ctx.close().catch(() => undefined);
        }
        if (!fila.controles.entro?.ok) {
          fila.fallo = true;
          fila.nota = 'No entró: el sistema no dejó entrar.';
        }

        // un pase propio para las peticiones directas a la puerta (sin navegador): mide lo que la puerta agrega
        const ip = '203.0.113.9';
        const pase = puerta.pases.canjear(puerta.pases.crearVale(PERSONA, cs.id, host), host, ip);
        const get = (url, cabeceras, ruta) =>
          request(url, { method: 'GET', headers: cabeceras }).then(async (r) => {
            await r.body.dump();
            return r.statusCode;
          }).catch(() => 0).then((estado) => ({ estado, ruta }));
        const viaPuerta = async (ruta) => {
          const t = process.hrtime.bigint();
          const { estado } = await get(`http://127.0.0.1:${puerta.puerto}${ruta}`, { host, cookie: `__Host-sys-pase=${pase}`, 'x-forwarded-for': ip }, ruta);
          return { ms: Number(process.hrtime.bigint() - t) / 1e6, estado };
        };

        // (2) reentrada por receta: la sesion se marca caida y la proxima peticion vuelve a entrar sola
        const sesion = await puerta.sesiones.de(PERSONA, s);
        const llegada = new URL(sesion.llegada);
        const ruta = cs.rutaMedida ?? llegada.pathname + llegada.search;
        puerta.sesiones.marcarCaida(PERSONA, cs.id);
        const re = await viaPuerta(ruta);
        fila.reentradaSeg = re.estado >= 200 && re.estado < 400 ? redondo(re.ms / 1000, 2) : null;

        // (3) milisegundos que la puerta agrega: la misma peticion directa al sistema real (con su cookie) y por la puerta
        const viva = await puerta.sesiones.de(PERSONA, s);
        const real = new URL(ruta, cs.inicio).href;
        const conPuerta = [];
        const directo = [];
        for (let i = 0; i < peticiones; i++) {
          const a = await viaPuerta(ruta);
          if (a.estado >= 200 && a.estado < 400) conPuerta.push(a.ms);
          const t = process.hrtime.bigint();
          const d = await get(real, { cookie: viva.frasco.cabecera(real), 'user-agent': viva.ua || 'Mozilla/5.0' }, ruta);
          if (d.estado >= 200 && d.estado < 400) directo.push(Number(process.hrtime.bigint() - t) / 1e6);
        }
        const mp = mediana(conPuerta);
        const md = mediana(directo);
        fila.medianaMs = mp !== null && md !== null ? redondo(Math.max(0, mp - md)) : null;

        // (4) rss con 1 sesion (la de arriba) y con `sesiones` navegando (personas simuladas, cada una con su entrada)
        await espera(300);
        fila.rss1MB = redondo(mb(process.memoryUsage().rss));
        const extra = [];
        for (let i = 1; i < sesiones; i++) extra.push(`sim-${i}`);
        await Promise.all(
          extra.map(async (persona) => {
            const p = puerta.pases.canjear(puerta.pases.crearVale(persona, cs.id, host), host, ip);
            for (let k = 0; k < 3; k++) {
              const r = await request(`http://127.0.0.1:${puerta.puerto}${ruta}`, { headers: { host, cookie: `__Host-sys-pase=${p}`, 'x-forwarded-for': ip } }).catch(() => null);
              await r?.body.dump();
            }
          }),
        );
        await espera(300);
        fila.rss10MB = redondo(mb(process.memoryUsage().rss));
      } catch {
        // este sistema no se pudo medir: sus medidas quedan marcadas como fallidas y el siguiente se mide igual
        for (const [nombre] of CONTROLES) fila.controles[nombre] = { ok: false, nota: NOTA_FALLO };
        for (const k of ['entradaSeg', 'chromiumPicoMB', 'reentradaSeg', 'medianaMs', 'rssReposoMB', 'rss1MB', 'rss10MB']) fila[k] = null;
        fila.fallo = true;
        fila.nota = NOTA_FALLO;
      } finally {
        for (const persona of [PERSONA, ...Array.from({ length: Math.max(0, sesiones - 1) }, (_, i) => `sim-${i + 1}`)]) {
          try {
            puerta.sesiones.cerrar(persona, cs.id);
          } catch {
            // ya no estaba
          }
        }
      }
    }
  } finally {
    vig.parar();
    await navegador?.close().catch(() => undefined);
    await new Promise((r) => (terminador ? terminador.close(() => r()) : r()));
    await puerta?.cerrar().catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true });
  }
  const tabla = tablaDe(filas);
  if (cfg.salida) {
    writeFileSync(cfg.salida, tabla + '\n', { mode: 0o644 });
    // si la tabla ya termina en .json, el JSON de filas va a otro archivo para no pisarla
    const rutaJson = /\.json$/i.test(cfg.salida) ? cfg.salida.replace(/\.json$/i, '.filas.json') : cfg.salida.replace(/(\.[a-z]+)?$/, '.json');
    writeFileSync(rutaJson, JSON.stringify(filas, null, 2) + '\n', { mode: 0o644 });
  }
  return { filas, tabla, fallos: filas.filter((f) => f.fallo).length };
}

// ---- linea de comandos ----

async function principal() {
  const ruta = process.argv[2];
  const salir = (m) => {
    process.stderr.write(m + '\n');
    process.exit(2);
  };
  if (!ruta) salir('Uso: node campana/correr.mjs <campana.json>');
  if ((statSync(ruta).mode & 0o777) !== 0o600) salir('El archivo de la campaña debe tener permisos 600.');
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(ruta, 'utf8'));
  } catch {
    salir('El archivo de la campaña no es JSON válido.');
  }
  if ('permitirInternos' in cfg || (Array.isArray(cfg.sistemas) && cfg.sistemas.some((x) => x && typeof x === 'object' && 'permitirInternos' in x))) salir(NOTA_PERMITIR_INTERNOS);
  for (const k of ['chromium', 'claves']) if (typeof cfg[k] !== 'string') salir(`Falta «${k}» en la campaña.`);
  if (!Array.isArray(cfg.sistemas) || cfg.sistemas.length === 0) salir('La campaña no trae sistemas.');
  if ((statSync(cfg.claves).mode & 0o777) !== 0o600) salir('El archivo de claves de prueba debe tener permisos 600.');
  const { chromium } = await import('playwright-core');
  const dist = (f) => import(new URL(`../dist/${f}`, import.meta.url).href);
  const { crearPuerta, enlaceDeEntrada } = await dist('servidor.js');
  const { fuenteDeArchivo } = await dist('claves.js');
  const { Entradas } = await dist('entrada/navegador.js');
  const { tabla, fallos } = await correrCampana(cfg, { crearPuerta, enlaceDeEntrada, fuenteDeArchivo, Entradas, chromium });
  process.stdout.write(tabla + '\n');
  return fallos;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  principal().then(
    (fallos) => {
      if (fallos > 0) process.stderr.write(`La campaña terminó, pero ${fallos} sistema(s) no se pudieron medir.\n`);
      process.exit(fallos > 0 ? 1 : 0);
    },
    () => {
      process.stderr.write('La campaña falló.\n');
      process.exit(1);
    },
  );
}
