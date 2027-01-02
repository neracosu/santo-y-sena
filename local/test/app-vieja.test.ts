// La actualizacion del servidor con un telefono que ya estaba conectado, sin navegador: agente real y relevo real. El telefono
// se conecta con la app de verdad (pwa/src/telefono.ts), los archivos se dejan como los habria dejado el relevo de antes y
// se arranca todo lo nuevo encima. Con Chromium, en e2e/test/relevo-base.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodificarSolicitud, retoDeCanonica } from '@santo-y-sena/nucleo/aprobacion-local';
import { idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u, hpkeAbrirAuth, hpkeSellar } from '@santo-y-sena/nucleo/primitivas';
import { aV1 } from '../../e2e/test/comun.js';
import { AlmacenMemoria } from '../../pwa/src/almacen.js';
import { descifrarAes, parX25519 } from '../../pwa/src/cripto.js';
import { armarRespuestaAprobar, buzonDelAgente, infoRelevo, leerEnlace, leerMensajeEntrante } from '../../pwa/src/logica.js';
import { afirmar } from '../../pwa/src/passkey.js';
import { Telefono, type DatosTel } from '../../pwa/src/telefono.js';
import { crearRelevo } from '../../relevo/src/servidor.js';
import { ClienteViejo, duenoP256, horaQueCrece } from '../../relevo/test/ayuda.js';
import { Agente, type Ejecutores } from '../src/agente.js';
import { opcionesArgon } from '../src/boveda.js';
import { enviar, lineas, pedir, type Pedido, type Respuesta } from '../src/protocolo.js';
import { credencialesFalsas, darDeAlta } from './fijos/telefono.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const FRASE = 'frase de prueba larga';
const SUSCRIPCION = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' } };
const vacio = new Uint8Array(0);
const utf8 = (s: string) => new TextEncoder().encode(s);

let tmp = '';
let dirRelevo = '';
let puerto = 0;
let base = '';
let cerrarRelevo: (() => Promise<void>) | undefined;
let agente: Agente | undefined;
let r: ConstructorParameters<typeof Agente>[0]['rutas'];
let usos: string[] = [];
/** los avisos que el relevo habria mandado: a que suscripcion y con que carga */
let avisos: Array<{ endpoint: string; carga: string }> = [];
/** lo que la app le pidio al relevo */
let pedidas: Array<{ metodo: string; ruta: string; estado: number }> = [];
let almacen: AlmacenMemoria;
let cred: ReturnType<typeof credencialesFalsas>;

const ejecutor: Ejecutores['http'] = async (e, _args, f) => {
  usos.push(e.alias);
  f.salida(utf8('hecho'));
  return 0;
};
const ejecutores: Ejecutores = { ssh: ejecutor, 'ssh-envoltura': ejecutor, mysql: ejecutor, mysqldump: ejecutor, http: ejecutor };
const op = (p: Pedido | Record<string, unknown>): Promise<Respuesta> => pedir(r.socket, p as Pedido);
const leerJson = <T>(ruta: string) => JSON.parse(readFileSync(ruta, 'utf8')) as T;
const telefonoGuardado = () => leerJson<Array<{ buzonTel: string; credId: string }>>(r.telefonos)[0]!;
const buzones = () => leerJson<{ buzones: Record<string, { agente?: string }> }>(join(dirRelevo, 'buzones.json')).buzones;

/** El relevo de verdad; solo el envio del aviso es de mentira. Sin `puerto`, uno al azar. */
async function levantarRelevo(): Promise<void> {
  for (let intento = 0; ; intento++) {
    const p = puerto || 20000 + Math.floor(Math.random() * 20000);
    const x = crearRelevo({
      datos: join(dirRelevo, 'buzones.json'), puerto: p, dirPwa: dirRelevo,
      push: async (s, carga) => void avisos.push({ endpoint: s.endpoint, carga }),
    });
    try {
      await x.escuchar();
    } catch (e) {
      if (intento >= 5) throw e;
      continue;
    }
    puerto = p;
    base = `http://127.0.0.1:${p}`;
    cerrarRelevo = x.cerrar;
    return;
  }
}

async function levantarAgente(): Promise<void> {
  agente = new Agente({ rutas: r, ejecutores, esperaAprobacionMs: 30_000 });
  await agente.escuchar();
}

/** La app, abierta otra vez: lo unico que conserva es su almacen y su passkey. */
const abrirApp = () =>
  new Telefono({
    almacen,
    credenciales: cred.c,
    base,
    fetch: async (u, init) => {
      const res = await fetch(u, init);
      pedidas.push({ metodo: init?.method ?? 'GET', ruta: new URL(String(u)).pathname, estado: res.status });
      return res;
    },
  });

/** Una conexion al agente, y lo que dice. */
async function conexion(p: Record<string, unknown>) {
  const s = connect(r.socket);
  await new Promise<void>((ok, mal) => s.once('connect', () => ok()).once('error', mal));
  enviar(s, p);
  const it = lineas(s)[Symbol.asyncIterator]();
  return { s, siguiente: async () => (await it.next()).value as { t: string; [k: string]: unknown } };
}

/** La IA usa `alias`; termina cuando el uso corrio o se nego, y da el mensaje final. */
async function usar(alias: string) {
  const { s, siguiente } = await conexion({ op: 'usar', alias, uso: 'http', args: ['GET', '/x'], origen: 'mcp' });
  enviar(s, { t: 'fin-entrada' });
  for (;;) {
    const m = await siguiente();
    if (m.t !== 'respuesta' && m.t !== 'codigo') continue;
    s.destroy();
    return m;
  }
}

async function emparejar(): Promise<void> {
  almacen = new AlmacenMemoria();
  cred = credencialesFalsas();
  const tel = abrirApp();
  const d = await conexion({ op: 'emparejar', frase: FRASE, nombre: 'Teléfono de prueba' });
  const { codigo } = await tel.emparejar(leerEnlace((await d.siguiente()).enlace as string), 'x');
  expect(await d.siguiente()).toEqual({ t: 'codigo-pedido' });
  enviar(d.s, { t: 'codigo', codigo });
  expect(await d.siguiente()).toMatchObject({ t: 'respuesta', ok: true });
  while ((await tel.fase()) !== 'listo') await tel.recibir(1);
  await tel.activarAvisos(SUSCRIPCION);
}

/**
 * Apaga todo, deja los archivos del relevo, del agente y de la app como los de antes y arranca lo nuevo: primero el relevo,
 * despues el agente. No hay codigo de alta. Devuelve el id de buzon que el telefono eligio al conectarse.
 */
async function actualizar(): Promise<string> {
  await agente!.cerrar();
  await cerrarRelevo!();
  const idViejo = b64u(azar(16));
  aV1(dirRelevo, idViejo);
  writeFileSync(r.telefonos, JSON.stringify([{ ...telefonoGuardado(), buzonTel: idViejo }]), { mode: 0o600 });
  await almacen.guardar('tel', { ...(await almacen.leer<DatosTel>('tel'))!, buzonTel: idViejo });
  await almacen.borrar('leidoBuzon');
  avisos = [];
  pedidas = [];
  await levantarRelevo();
  await levantarAgente();
  expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
  return idViejo;
}

/** La app de antes de ese telefono: su id, su llave de lectura y nada mas. */
async function appVieja(idViejo: string) {
  const t = (await almacen.leer<DatosTel>('tel'))!;
  const cliente = new ClienteViejo({ base, ts: horaQueCrece(), id: idViejo, dueno: await duenoP256(t.lecturaP256) });
  return {
    cliente,
    /** Lee hasta que llega una solicitud y la abre. */
    async solicitud() {
      const ikm = await descifrarAes((await almacen.leer<CryptoKey>('aparato'))!, t.lecturaX25519);
      for (let i = 0; i < 20; i++) {
        const res = await cliente.leer(2);
        expect(res.status).toBe(200);
        for (const { cuerpo } of ((await res.json()) as { mensajes: Array<{ cuerpo: unknown }> }).mensajes) {
          const m = leerMensajeEntrante(cuerpo);
          if (m?.t === 'solicitud') return hpkeAbrirAuth(await parX25519(ikm), t.pkAgente, m.enc, infoRelevo('solicitud'), vacio, m.ct);
        }
      }
      throw new Error('no llego la solicitud');
    },
    /** Aprueba con la huella y deja la respuesta como antes: sin firma. */
    async aprobar(canonica: Uint8Array): Promise<number> {
      const { asercion } = await afirmar(cred.c, t.credId, retoDeCanonica(canonica));
      const json = armarRespuestaAprobar({ id: decodificarSolicitud(canonica).id, asercion });
      const x = await hpkeSellar(t.pkAgente, infoRelevo('respuesta'), vacio, utf8(json));
      return (await cliente.dejar(buzonDelAgente(t.pkAgente), { t: 'respuesta', enc: b64u(x.enc), ct: b64u(x.ct) })).status;
    },
  };
}

beforeEach(async () => {
  opcionesArgon.m = 1024;
  usos = [];
  avisos = [];
  puerto = 0;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  tmp = mkdtempSync(join(tmpdir(), 'santo-vieja-'));
  dirRelevo = mkdtempSync(join(tmp, 'relevo-'));
  const estado = mkdtempSync(join(tmp, 'estado-'));
  await levantarRelevo();
  r = {
    estado,
    boveda: join(estado, 'boveda.syb'),
    registro: join(estado, 'registro.jsonl'),
    socket: join(estado, 'agente.sock'),
    dispositivo: join(estado, 'dispositivo.json'),
    telefonos: join(estado, 'telefonos.json'),
    relevo: base,
  };
  darDeAlta(estado, dirRelevo);
  await levantarAgente();
  expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
  for (const alias of ['api', 'web']) {
    const entrada = { alias, tipo: 'http', secreto: `secreto-${alias}-inventado`, plantilla: { base: `https://${alias}.ejemplo.test/v1`, auth: { forma: 'bearer' } } };
    expect((await op({ op: 'agregar', frase: FRASE, entrada })).ok).toBe(true);
  }
  await emparejar();
});

afterEach(async () => {
  await agente?.cerrar();
  await cerrarRelevo?.();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

describe('actualizar el servidor con un telefono ya conectado', () => {
  it('la app vieja lee y aprueba con el agente nuevo', async () => {
    const idViejo = await actualizar();
    const vieja = await appVieja(idViejo);
    expect((await vieja.cliente.registrar()).status).toBe(201);
    const uso = usar('api');
    const canonica = await vieja.solicitud();
    expect(usos).toEqual([]);
    expect(await vieja.aprobar(canonica)).toBe(202);
    expect(await uso).toMatchObject({ t: 'codigo' });
    expect(usos).toEqual(['api']);
    // le llego un aviso, al mismo sitio que antes
    expect(avisos).toEqual([{ endpoint: SUSCRIPCION.endpoint, carga: '{"t":"hay-algo"}' }]);
    // lo que no puede es conectarse de cero: le toca actualizarse
    expect((await new ClienteViejo({ base, ts: horaQueCrece() }).registrar()).status).toBe(426);
  });

  it('la app nueva de ese telefono aprueba sin conectarse ni activar los avisos otra vez, y la vieja que quedo abierta sigue leyendo', async () => {
    const idViejo = await actualizar();
    const antes = { tel: await almacen.leer<DatosTel>('tel'), guardado: telefonoGuardado() };
    const app = abrirApp();
    for (const alias of ['api', 'web']) {
      const uso = usar(alias);
      let id: string | undefined;
      while (!id) id = (await app.recibir(2)).flatMap((e) => (e.t === 'solicitud' ? [e.id] : []))[0];
      expect(await app.aprobar(id)).toBe('ok');
      expect(await uso).toMatchObject({ t: 'codigo' });
    }
    expect(usos).toEqual(['api', 'web']);
    expect(avisos.map((a) => a.endpoint)).toEqual([SUSCRIPCION.endpoint, SUSCRIPCION.endpoint]);

    // su conexion es la misma, con el id de antes guardado; en el relevo usa el que sale de su llave y es de su agente
    expect(await app.fase()).toBe('listo');
    expect(await almacen.leer('tel')).toEqual(antes.tel);
    expect(telefonoGuardado()).toMatchObject({ buzonTel: idViejo, credId: antes.guardado.credId });
    const derivado = idBuzonTelefono(antes.tel!.pkLecturaP256);
    expect(buzones()[derivado]!.agente).toBe(buzonDelAgente(antes.tel!.pkAgente));
    expect(buzones()).not.toHaveProperty(idViejo);
    // ningun rechazo por el camino: ni `sin-respaldo` ni «actualiza»
    expect(pedidas.filter((p) => p.estado >= 400)).toEqual([]);
    expect(pedidas.some((p) => p.ruta.endsWith('/push') || p.ruta.includes(idViejo))).toBe(false);
    expect((await (await appVieja(idViejo)).cliente.leer()).status).toBe(200);
  });
});
