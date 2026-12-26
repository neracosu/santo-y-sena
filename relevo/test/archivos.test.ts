// Rutas de los archivos adjuntos: E pregunta su tope, declara y sube; R baja tras la aprobacion y denuncia. Relevo real.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { b64u, firmaNueva, firmar, hpkeNuevo } from '@santo-y-sena/nucleo/primitivas';
import {
  codificarAcuse, codificarAprobacion, codificarRechazo, codificarRegistro, codificarReto, codificarRevelacion, codificarSolicitud,
  codigoReceptor, crearInvitacion, iniciarApertura, leerRegistroServido, recibirSolicitud,
} from '@santo-y-sena/nucleo/enlaces';
import { abrirCustodia, aprobarComoRespaldo, codificarAprobacionRespaldo, crearCustodia } from '@santo-y-sena/nucleo/equipos';
import { Enlaces, type PlanArchivos, type TopesArchivos, type TopesEnlaces } from '../src/enlaces.js';
import type { EnlacesParaExtensiones, Extension } from '../src/extensiones.js';
import { crearRelevo, leerTopesArchivos } from '../src/servidor.js';
import { Trozos } from '../src/trozos.js';
import { MAX_DENUNCIAS, type ArchivoVetos, type Denuncia } from '../src/vetos.js';
import { bytesFirmados, enc } from './ayuda.js';

const T0 = 1_800_000_000_000;
const MIB = 1_048_576;
const T = 262_160;
let cierres: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cierres) await c();
  cierres = [];
});

interface S { base: string; reloj: { t: number }; dir: string }
interface Opciones { topesEnlaces?: Partial<TopesEnlaces>; antes?: (dir: string) => void; sinArchivos?: boolean; sinEnlaces?: boolean; topes?: Partial<TopesArchivos>; extensiones?: Extension[] }

async function levantar(o: Opciones = {}): Promise<S> {
  const dir = mkdtempSync(join(tmpdir(), 'ra-'));
  const dirPwa = join(dir, 'dist');
  mkdirSync(dirPwa);
  writeFileSync(join(dirPwa, 'index.html'), '<html></html>');
  o.antes?.(dir);
  const reloj = { t: T0 };
  for (let intento = 0; ; intento++) {
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const r = crearRelevo({
      datos: join(dir, 'b.json'), puerto, dirPwa, reloj: () => reloj.t,
      ...(o.sinEnlaces ? {} : { enlaces: join(dir, 'enlaces.json') }),
      ...(o.sinArchivos ? {} : { archivos: join(dir, 'archivos') }),
      ...(o.topes ? { topesArchivos: o.topes } : {}),
      ...(o.topesEnlaces ? { topesEnlaces: o.topesEnlaces } : {}),
      ...(o.extensiones ? { extensiones: o.extensiones } : {}),
    });
    try {
      await r.escuchar();
    } catch (e) {
      if (intento >= 5 || (e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
      continue;
    }
    cierres.push(() => r.cerrar());
    return { base: `http://127.0.0.1:${puerto}`, reloj, dir };
  }
}

interface Emisor { publica: Uint8Array; privada: Uint8Array; ik: string }
const emisorNuevo = (): Emisor => {
  const k = firmaNueva();
  return { ...k, ik: b64u(k.publica) };
};

let cuenta = 0;
/** Peticion firmada por `e` (o sin firma). Un Buffer va crudo; lo demas, como JSON. */
async function pedir(s: S, e: Emisor | null, metodo: string, ruta: string, cuerpo?: unknown, cab: Record<string, string> = {}): Promise<Response> {
  const datos = cuerpo === undefined ? new Uint8Array(0) : Buffer.isBuffer(cuerpo) ? new Uint8Array(cuerpo) : enc.encode(JSON.stringify(cuerpo));
  const ts = s.reloj.t + ++cuenta;
  return fetch(`${s.base}${ruta}`, {
    method: metodo,
    ...(cuerpo === undefined ? {} : { body: datos }),
    headers: { ...(e ? { 'x-santo-firma': `${ts}.${b64u(firmar(e.privada, bytesFirmados(metodo, ruta, ts, datos)))}` } : {}), ...cab },
  });
}

async function registrar(s: S, e: Emisor = emisorNuevo(), cab: Record<string, string> = {}): Promise<{ e: Emisor; id: string }> {
  const r = codificarRegistro(crearInvitacion('x', e, s.reloj.t).registro);
  return registrarEste(s, e, r, cab);
}
async function registrarEste(s: S, e: Emisor, r: ReturnType<typeof codificarRegistro>, cab: Record<string, string> = {}): Promise<{ e: Emisor; id: string }> {
  expect((await pedir(s, e, 'POST', '/api/enlaces', r, cab)).status).toBe(201);
  return { e, id: r.id };
}

/** Lo que declara un archivo cuyo escalon es `relleno`. */
const medidas = (relleno: number) => {
  const trozos = Math.ceil(relleno / 262_144);
  return { trozos, bytes: relleno + 16 * trozos };
};
const CHICO = medidas(1024); // un trozo de 1040
const DOS = medidas(524_288); // dos trozos de T
const trozo = (largo: number, relleno = 7): Buffer => Buffer.alloc(largo, relleno);
const declarar = (s: S, e: Emisor | null, id: string, m = CHICO, cab: Record<string, string> = {}) =>
  pedir(s, e, 'POST', `/api/enlaces/${id}/archivo`, { version: 1, id, ...m }, cab);
const subir = (s: S, e: Emisor | null, id: string, n: number | string, datos: Buffer) => pedir(s, e, 'PUT', `/api/enlaces/${id}/archivo/${n}`, datos);
const ver = async (r: Response): Promise<{ status: number; j: unknown }> => ({ status: r.status, j: await r.json() });
const codigoDe = async (r: Response): Promise<string> => `${r.status} ${((await r.json()) as { codigo?: string }).codigo}`;
const INEXISTENTE = 'A'.repeat(22);
const VENCIDA = '{"error":"Este enlace ya no está disponible.","codigo":"vencida"}';
const LIMITE = '429 limite';

describe('archivos: subir', () => {
  it('recorrido feliz: el enlace no existe para R hasta el ultimo trozo', async () => {
    const s = await levantar();
    const { e, id } = await registrar(s);
    const publico = () => pedir(s, null, 'GET', `/api/enlaces/${id}`);
    const estado = async () => ver(await pedir(s, e, 'GET', `/api/enlaces/${id}/archivo`));
    expect((await publico()).status).toBe(200);
    expect(await ver(await declarar(s, e, id, DOS))).toEqual({ status: 201, j: { version: 1, id } });
    expect(await codigoDe(await publico())).toBe('404 vencida');
    expect(await estado()).toEqual({ status: 200, j: { version: 1, id, ...DOS, completo: false, tiene: [] } });
    // en cualquier orden, y con bytes que no son texto
    expect(await ver(await subir(s, e, id, 1, trozo(T, 0xff)))).toEqual({ status: 200, j: { version: 1, id, faltan: 1 } });
    expect(await codigoDe(await publico())).toBe('404 vencida');
    expect((await estado()).j).toMatchObject({ completo: false, tiene: [1] });
    expect(await ver(await subir(s, e, id, 0, trozo(T)))).toEqual({ status: 200, j: { version: 1, id, faltan: 0 } });
    expect((await estado()).j).toEqual({ version: 1, id, ...DOS, completo: true, tiene: [0, 1] });
    expect((await publico()).status).toBe(200);
    // repetir el ultimo (E no vio la respuesta) no rompe nada; cambiarlo si
    expect((await subir(s, e, id, 0, trozo(T))).status).toBe(200);
    expect(await codigoDe(await subir(s, e, id, 0, trozo(T, 8)))).toBe('409 orden');
  });

  it('sin firma, con la de otra llave o sobre otros bytes: lo mismo que un id que no existe, byte a byte', async () => {
    const s = await levantar();
    const { e, id } = await registrar(s);
    const otra = emisorNuevo();
    const vistas = async (rs: Response[]) => {
      for (const r of rs) expect([r.status, await r.text()]).toEqual([404, VENCIDA]);
    };
    await vistas([await declarar(s, null, id), await declarar(s, otra, id), await declarar(s, e, INEXISTENTE), await declarar(s, e, 'corto')]);
    expect((await declarar(s, e, id)).status).toBe(201);
    await vistas([await declarar(s, otra, id)]);
    for (const quien of [null, otra]) {
      await vistas([
        await pedir(s, quien, 'GET', `/api/enlaces/${id}/archivo`),
        await subir(s, quien, id, 0, trozo(1040)),
        await subir(s, quien, id, 9, trozo(3)),
      ]);
    }
    await vistas([await pedir(s, e, 'GET', `/api/enlaces/${INEXISTENTE}/archivo`), await subir(s, e, INEXISTENTE, 0, trozo(1040))]);
    // la firma cubre los bytes crudos del trozo, y vale una sola vez
    const ruta = `/api/enlaces/${id}/archivo/0`;
    const ts = s.reloj.t + ++cuenta;
    const firma = `${ts}.${b64u(firmar(e.privada, bytesFirmados('PUT', ruta, ts, trozo(1040))))}`;
    const mandar = (datos: Buffer) => fetch(`${s.base}${ruta}`, { method: 'PUT', body: new Uint8Array(datos), headers: { 'x-santo-firma': firma } });
    await vistas([await mandar(trozo(1040, 8))]);
    expect((await mandar(trozo(1040))).status).toBe(200);
    await vistas([await mandar(trozo(1040))]);
  });

  it('un trozo de mas de 262160 bytes es 413, y uno de largo equivocado o fuera de rango 400', async () => {
    const s = await levantar();
    const { e, id } = await registrar(s);
    expect(await codigoDe(await subir(s, e, id, 0, trozo(T)))).toBe('409 orden'); // sin declarar
    await declarar(s, e, id, DOS);
    expect(await codigoDe(await subir(s, e, id, 0, trozo(T + 1)))).toBe('413 grande');
    expect(await codigoDe(await subir(s, e, id, 0, trozo(T - 1)))).toBe('400 invalido');
    expect(await codigoDe(await subir(s, e, id, 0, Buffer.alloc(0)))).toBe('400 invalido');
    expect(await codigoDe(await subir(s, e, id, 2, trozo(T)))).toBe('400 invalido');
    expect(await codigoDe(await subir(s, e, id, 999_999, trozo(T)))).toBe('400 invalido');
  });

  it('el numero de trozo es decimal, sin ceros a la izquierda y de hasta 6 digitos; otra forma u otra ruta es 404', async () => {
    const s = await levantar();
    const { e, id } = await registrar(s);
    await declarar(s, e, id);
    for (const n of ['00', '01', '1000000', '-1', '+0', '0x0', '1e0', 'a', '', '0/0', '%30']) {
      const r = await subir(s, e, id, n, trozo(1040));
      expect([n, r.status, await r.text()]).toEqual([n, 404, '{"error":"No encontrado."}']);
    }
    for (const [metodo, cola] of [['PUT', ''], ['DELETE', ''], ['GET', '/0'], ['POST', '/0']] as const) {
      expect((await pedir(s, e, metodo, `/api/enlaces/${id}/archivo${cola}`)).status).toBe(405);
    }
  });

  it('declarar: mal formado es 400, dos veces 409, y con una solicitud abierta tambien 409', async () => {
    const s = await levantar();
    const { e, id } = await registrar(s);
    const otro = await registrar(s, e);
    const con = (cuerpo: unknown) => pedir(s, e, 'POST', `/api/enlaces/${id}/archivo`, cuerpo);
    const bueno = { version: 1, id, ...CHICO };
    for (const malo of [
      { ...bueno, version: 2 }, { ...bueno, id: otro.id }, { ...bueno, trozos: '1' }, { ...bueno, bytes: '1040' }, { ...bueno, bytes: 1041 },
      { ...bueno, trozos: 1.5 }, { ...bueno, trozos: 2 }, { version: 1, id }, [], null, Buffer.from('no es json'),
    ]) expect(await codigoDe(await con(malo))).toBe('400 invalido');
    expect(await codigoDe(await con({ ...bueno, relleno: 'x'.repeat(2048) }))).toBe('413 grande');
    expect((await con(bueno)).status).toBe(201);
    expect(await codigoDe(await con(bueno))).toBe('409 orden');
    const ap = await iniciarApertura();
    expect((await pedir(s, null, 'POST', `/api/enlaces/${otro.id}/solicitud`, codificarSolicitud(otro.id, ap.compromiso))).status).toBe(201);
    expect(await codigoDe(await declarar(s, e, otro.id))).toBe('409 orden');
  });

  it('sin archivo declarado, preguntar por el es 404', async () => {
    const s = await levantar();
    const { e, id } = await registrar(s);
    expect(await codigoDe(await pedir(s, e, 'GET', `/api/enlaces/${id}/archivo`))).toBe('404 vencida');
  });
});

describe('archivos: memoria de firmas', () => {
  it('muchos trozos no le quitan a E aprobar, consultar ni cancelar, y un trozo repetido sigue siendo 404', async () => {
    const s = await levantar({ topesEnlaces: { firmasPorLlave: 8 } });
    const { e, id } = await registrar(s);
    await declarar(s, e, id);
    const ruta = `/api/enlaces/${id}/archivo/0`;
    const ts = s.reloj.t + ++cuenta;
    const cab = { 'x-santo-firma': `${ts}.${b64u(firmar(e.privada, bytesFirmados('PUT', ruta, ts, trozo(1040))))}` };
    const mandar = () => fetch(`${s.base}${ruta}`, { method: 'PUT', body: new Uint8Array(trozo(1040)), headers: cab });
    expect((await mandar()).status).toBe(200);
    expect([(await mandar()).status, await (await mandar()).text()]).toEqual([404, VENCIDA]);
    // con la subida ya completa responden 409 sin escribir en disco, pero gastan su firma; pasado el tope, ni eso
    const vistos: number[] = [];
    for (let i = 0; i < 9; i++) vistos.push((await subir(s, e, id, 0, trozo(3))).status);
    expect(vistos).toEqual([409, 409, 409, 409, 409, 409, 409, 404, 404]);
    expect((await mandar()).status).toBe(404);
    expect((await pedir(s, e, 'GET', `/api/enlaces/emisor/${e.ik}`)).status).toBe(200);
    expect((await pedir(s, e, 'GET', `/api/enlaces/${id}/archivo`)).status).toBe(200);
    expect(await codigoDe(await pedir(s, e, 'POST', `/api/enlaces/${id}/aprobacion`, {}))).toBe('400 invalido');
    expect((await pedir(s, e, 'DELETE', `/api/enlaces/${id}`)).status).toBe(204);
  });
});

describe('archivos: topes', () => {
  it('el undecimo archivo de una hora desde la misma conexion es 429; otra conexion u otra hora, no', async () => {
    const s = await levantar();
    const desde = (ip: string) => ({ 'x-forwarded-for': ip });
    // las declaraciones que no entran no gastan el cupo
    const a = await registrar(s, undefined, desde('9.9.9.9'));
    expect((await declarar(s, a.e, a.id, medidas(2 * MIB), desde('1.1.1.1'))).status).toBe(429);
    for (let i = 0; i < 10; i++) {
      const { e, id } = await registrar(s, undefined, desde('1.1.1.1'));
      expect((await declarar(s, e, id, CHICO, desde('1.1.1.1'))).status).toBe(201);
    }
    const once = await declarar(s, a.e, a.id, CHICO, desde('1.1.1.1'));
    expect([once.status, await once.json()]).toEqual([429, { error: 'Demasiados archivos desde tu conexión; espera una hora.', codigo: 'limite' }]);
    expect((await declarar(s, a.e, a.id, CHICO, desde('2.2.2.2'))).status).toBe(201);
    s.reloj.t += 3_600_001;
    const b = await registrar(s, undefined, desde('1.1.1.1'));
    expect((await declarar(s, b.e, b.id, CHICO, desde('1.1.1.1'))).status).toBe(201);
  });

  it('tras un 429 al declarar, E cancela la invitacion y el id deja de existir', async () => {
    const s = await levantar();
    const { e, id } = await registrar(s);
    expect(await codigoDe(await declarar(s, e, id, medidas(2 * MIB)))).toBe(LIMITE);
    expect((await pedir(s, e, 'DELETE', `/api/enlaces/${id}`)).status).toBe(204);
    expect(await codigoDe(await pedir(s, null, 'GET', `/api/enlaces/${id}`))).toBe('404 vencida');
    expect(await codigoDe(await pedir(s, e, 'DELETE', `/api/enlaces/${id}`))).toBe('404 vencida');
  });

  it('topesArchivos cambia los topes, y sin espacio en total es 507', async () => {
    const s = await levantar({ topes: { archivo: 2048, porIpHora: 2, total: 2100 } });
    const a = await registrar(s);
    expect(await codigoDe(await declarar(s, a.e, a.id, medidas(4096)))).toBe(LIMITE);
    expect((await declarar(s, a.e, a.id, medidas(2048))).status).toBe(201);
    const b = await registrar(s);
    expect(await codigoDe(await declarar(s, b.e, b.id))).toBe('507 lleno');
    expect((await pedir(s, a.e, 'DELETE', `/api/enlaces/${a.id}`)).status).toBe(204);
    expect((await declarar(s, b.e, b.id)).status).toBe(201);
    const c = await registrar(s);
    expect(await codigoDe(await declarar(s, c.e, c.id))).toBe(LIMITE);
  });

  it('el tope vigente: tambien para un emisor que el relevo no conoce, y solo a quien firma', async () => {
    const s = await levantar();
    const e = emisorNuevo();
    const ruta = `/api/enlaces/emisor/${e.ik}/archivos`;
    expect(await ver(await pedir(s, e, 'GET', ruta))).toEqual({ status: 200, j: { version: 1, tope: MIB, con_plan: false } });
    // la firma no se recuerda: la misma peticion vale otra vez
    const ts = s.reloj.t + ++cuenta;
    const cab = { 'x-santo-firma': `${ts}.${b64u(firmar(e.privada, bytesFirmados('GET', ruta, ts, new Uint8Array(0))))}` };
    for (let i = 0; i < 2; i++) expect((await fetch(`${s.base}${ruta}`, { headers: cab })).status).toBe(200);
    for (const quien of [null, emisorNuevo()]) {
      const r = await pedir(s, quien, 'GET', ruta);
      expect([r.status, await r.text()]).toEqual([404, VENCIDA]);
    }
    expect(await codigoDe(await pedir(s, e, 'GET', '/api/enlaces/emisor/corta/archivos'))).toBe('400 invalido');
    expect((await pedir(s, e, 'POST', ruta)).status).toBe(405);
  });
});

describe('archivos: plan de una extension', () => {
  const PLAN: PlanArchivos = { tope: 4 * MIB, cuenta: 'equipo:x', cupo: 6 * MIB };
  const extension = (planArchivos?: Extension['planArchivos']): Extension => ({ manejar: async () => false, ...(planArchivos ? { planArchivos } : {}) });

  it('concede un tope mayor con su cupo, y no gasta el ritmo por conexion', async () => {
    const socio = emisorNuevo();
    const usos: number[] = [];
    const s = await levantar({
      topes: { porIpHora: 0 },
      extensiones: [extension((ikE, usado) => {
        if (ikE !== socio.ik) return null;
        usos.push(usado('equipo:x'));
        return PLAN;
      })],
    });
    expect((await ver(await pedir(s, socio, 'GET', `/api/enlaces/emisor/${socio.ik}/archivos`))).j).toEqual({ version: 1, tope: 4_194_304, con_plan: true });
    const a = await registrar(s, socio);
    const b = await registrar(s, socio);
    expect((await declarar(s, socio, a.id, medidas(3 * MIB))).status).toBe(201);
    expect(await codigoDe(await declarar(s, socio, b.id, medidas(4 * MIB)))).toBe(LIMITE);
    expect(usos).toEqual([0, 0, medidas(3 * MIB).bytes]);
    // quien no tiene plan sigue con los topes de todos
    const c = await registrar(s);
    expect(await codigoDe(await declarar(s, c.e, c.id))).toBe(LIMITE);
  });

  it('gana la primera respuesta no nula; la que lanza, no opina o responde algo sin forma de plan cuenta como nula', async () => {
    const e = emisorNuevo();
    const tope = async (extensiones: Extension[]) =>
      (await ver(await pedir(await levantar({ extensiones }), e, 'GET', `/api/enlaces/emisor/${e.ik}/archivos`))).j;
    const lanza = extension(() => { throw new Error('x'); });
    const segunda = extension(() => ({ ...PLAN, tope: 2 * MIB }));
    expect(await tope([lanza, extension(), extension(() => null), segunda, extension(() => PLAN)])).toEqual({ version: 1, tope: 2 * MIB, con_plan: true });
    const deforme = (x: unknown) => extension(() => x as PlanArchivos);
    expect(await tope([
      deforme(undefined), deforme(Promise.resolve(PLAN)), deforme({ ...PLAN, tope: NaN }), deforme({ ...PLAN, cupo: undefined }), deforme({ ...PLAN, cuenta: undefined }), lanza,
    ])).toEqual({ version: 1, tope: MIB, con_plan: false });
  });

  it('una promesa no es un plan aunque lo parezca, y si se rechaza no queda sin atender', async () => {
    const sueltas: unknown[] = [];
    const anotar = (e: unknown) => sueltas.push(e);
    process.on('unhandledRejection', anotar);
    try {
      const e = emisorNuevo();
      const s = await levantar({
        extensiones: [
          extension((() => Promise.reject(new Error('tarde'))) as unknown as Extension['planArchivos']),
          extension(() => Object.assign(Promise.resolve(), PLAN)),
        ],
      });
      const visto = await ver(await pedir(s, e, 'GET', `/api/enlaces/emisor/${e.ik}/archivos`));
      await new Promise((ok) => setTimeout(ok, 20));
      expect(sueltas).toEqual([]);
      expect(visto.j).toEqual({ version: 1, tope: MIB, con_plan: false });
    } finally {
      process.off('unhandledRejection', anotar);
    }
  });
});

// ---------- R: descarga y denuncia ----------

const DIA = 86_400_000;

/** Un enlace con su archivo de un trozo ya subido. */
async function conArchivo(s: S, e: Emisor = emisorNuevo(), cab: Record<string, string> = {}): Promise<{ e: Emisor; id: string }> {
  const { id } = await registrar(s, e, cab);
  expect((await declarar(s, e, id, CHICO, cab)).status).toBe(201);
  expect((await subir(s, e, id, 0, trozo(1040))).status).toBe(200);
  return { e, id };
}

const deR = (s: S, id: string, testigo: string, metodo: string, cola: string, cuerpo?: unknown, cab: Record<string, string> = {}) =>
  pedir(s, null, metodo, `/api/enlaces/${id}/solicitud/${testigo}/${cola}`, cuerpo, cab);
const bajar = (s: S, id: string, testigo: string, n: number | string = 0) => deR(s, id, testigo, 'GET', `archivo/${n}`);
const denunciar = (s: S, id: string, testigo: string, motivo?: unknown, cab: Record<string, string> = {}) =>
  deR(s, id, testigo, 'POST', 'denuncia', { version: 1, id, ...(motivo === undefined ? {} : { motivo }) }, cab);

async function solicitar(s: S, id: string) {
  const ap = await iniciarApertura();
  // cada solicitud desde su conexion: el tope por minuto no es de estas pruebas
  const r = await pedir(s, null, 'POST', `/api/enlaces/${id}/solicitud`, codificarSolicitud(id, ap.compromiso), { 'x-forwarded-for': `10.1.${++cuenta >> 8 & 255}.${cuenta & 255}` });
  expect(r.status).toBe(201);
  return { ap, testigo: ((await r.json()) as { solicitud: string }).solicitud };
}
/** E hace el reto y R se revela: solo falta aprobar. */
async function hastaRevelar(s: S, e: Emisor, id: string) {
  const { ap, testigo } = await solicitar(s, id);
  const reto = { ...codificarReto(id, new Uint8Array(32).fill(5)), compromiso: b64u(ap.compromiso) };
  expect((await pedir(s, e, 'POST', `/api/enlaces/${id}/reto`, reto)).status).toBe(204);
  expect((await deR(s, id, testigo, 'POST', 'revelacion', codificarRevelacion(id, ap.estado.publica, ap.estado.nR))).status).toBe(204);
  return testigo;
}
// S no mira lo que aprueba E: bastan los largos
const ENTREGA = { version: 1 as const, aprobado: new Uint8Array(137).fill(1), firma: new Uint8Array(64).fill(2), enc: new Uint8Array(32).fill(3), ct: new Uint8Array(48).fill(4) };
const aprobarE = async (s: S, e: Emisor, id: string) =>
  expect((await pedir(s, e, 'POST', `/api/enlaces/${id}/aprobacion`, codificarAprobacion(id, ENTREGA))).status).toBe(204);
/** Un enlace con archivo ya aprobado. */
async function aprobado(s: S, e?: Emisor) {
  const x = await conArchivo(s, e);
  const testigo = await hastaRevelar(s, x.e, x.id);
  await aprobarE(s, x.e, x.id);
  return { ...x, testigo };
}
const acusar = async (s: S, id: string, testigo: string) => expect((await deR(s, id, testigo, 'POST', 'acuse', codificarAcuse(id))).status).toBe(204);
const enDisco = (s: S, id: string) => existsSync(join(s.dir, 'archivos', id));
const denuncias = (s: S): Denuncia[] => {
  const ruta = join(s.dir, 'denuncias.json');
  return existsSync(ruta) ? (JSON.parse(readFileSync(ruta, 'utf8')) as { denuncias: Denuncia[] }).denuncias : [];
};
const vetar = (s: S, v: Partial<ArchivoVetos>) =>
  writeFileSync(join(s.dir, 'vetos.json'), JSON.stringify({ version: 1, llaves: {}, redes: {}, cuentas: {}, borrar: {}, ...v }));
const redDe = (s: S, id: string): string =>
  (JSON.parse(readFileSync(join(s.dir, 'enlaces.json'), 'utf8')) as { invitaciones: Record<string, { archivo: { red: string } }> }).invitaciones[id]!.archivo.red;

describe('archivos: descarga', () => {
  it('sin la aprobacion no se baja nada, ni cifrado', async () => {
    const s = await levantar();
    const { e, id } = await conArchivo(s);
    expect(await codigoDe(await bajar(s, id, INEXISTENTE))).toBe('404 vencida');
    const { ap, testigo } = await solicitar(s, id);
    expect(await codigoDe(await bajar(s, id, testigo))).toBe('409 orden');
    await pedir(s, e, 'POST', `/api/enlaces/${id}/reto`, { ...codificarReto(id, new Uint8Array(32).fill(5)), compromiso: b64u(ap.compromiso) });
    expect(await codigoDe(await bajar(s, id, testigo))).toBe('409 orden');
    await deR(s, id, testigo, 'POST', 'revelacion', codificarRevelacion(id, ap.estado.publica, ap.estado.nR));
    expect(await codigoDe(await bajar(s, id, testigo))).toBe('409 orden');
    await aprobarE(s, e, id);
    expect((await bajar(s, id, testigo)).status).toBe(200);
    // ni con otro testigo, ni con otro id, ni con la firma de E
    for (const [i, t] of [[id, INEXISTENTE], [INEXISTENTE, testigo], [id, 'corto'], ['corto', testigo]] as const) {
      const r = await bajar(s, i, t);
      expect([r.status, await r.text()]).toEqual([404, VENCIDA]);
    }
    expect((await pedir(s, e, 'GET', `/api/enlaces/${id}/archivo/0`)).status).toBe(405);
  });

  it('aprobado, cada trozo baja identico al subido, con cabeceras de descarga', async () => {
    const s = await levantar();
    const { e, id } = await registrar(s);
    await declarar(s, e, id, DOS);
    const subidos = [0, 1].map((n) => Buffer.from(Array.from({ length: T }, (_, i) => (i * 31 + n) & 255)));
    for (const n of [0, 1]) await subir(s, e, id, n, subidos[n]!);
    const testigo = await hastaRevelar(s, e, id);
    await aprobarE(s, e, id);
    for (const n of [0, 1, 0]) {
      const r = await deR(s, id, testigo, 'GET', `archivo/${n}`, undefined, { 'accept-encoding': 'gzip, br' });
      expect(r.status).toBe(200);
      const c = (x: string) => r.headers.get(x);
      expect([c('content-type'), c('cache-control'), c('x-content-type-options'), c('content-disposition'), c('content-length'), c('content-encoding')])
        .toEqual(['application/octet-stream', 'no-store', 'nosniff', 'attachment', String(T), null]);
      expect(Buffer.from(await r.arrayBuffer()).equals(subidos[n]!)).toBe(true);
    }
    expect(await codigoDe(await bajar(s, id, testigo, 2))).toBe('404 vencida');
    for (const n of ['00', '-1', 'a', '', '0/0', '1000000']) {
      const r = await bajar(s, id, testigo, n);
      expect([n, r.status, await r.text()]).toEqual([n, 404, '{"error":"No encontrado."}']);
    }
    expect((await deR(s, id, testigo, 'POST', 'archivo/0', {})).status).toBe(405);
    expect((await deR(s, id, testigo, 'GET', 'denuncia')).status).toBe(405);
  });

  it('un trozo se baja hasta 8 veces; la novena es 404 vencida, y la denuncia y el acuse siguen valiendo', async () => {
    const s = await levantar();
    const { id, testigo } = await aprobado(s);
    for (let k = 1; k <= 8; k++) expect([k, (await bajar(s, id, testigo)).status]).toEqual([k, 200]);
    const r = await bajar(s, id, testigo);
    expect([r.status, await r.text()]).toEqual([404, VENCIDA]);
    expect((await denunciar(s, id, testigo)).status).toBe(204);
    await acusar(s, id, testigo);
  });

  it('un enlace de solo texto aprobado no tiene trozos ni se denuncia', async () => {
    const s = await levantar();
    const { e, id } = await registrar(s);
    const testigo = await hastaRevelar(s, e, id);
    await aprobarE(s, e, id);
    expect(await codigoDe(await bajar(s, id, testigo))).toBe('404 vencida');
    expect(await codigoDe(await denunciar(s, id, testigo))).toBe('404 vencida');
    await acusar(s, id, testigo);
    expect(readFileSync(join(s.dir, 'enlaces.json'), 'utf8')).not.toContain('acusadaEn');
  });

  it('el acuse, cancelar ya aprobado y el quinto rechazo borran los trozos', async () => {
    const s = await levantar();
    const a = await aprobado(s);
    expect(enDisco(s, a.id)).toBe(true);
    await acusar(s, a.id, a.testigo);
    expect(enDisco(s, a.id)).toBe(false);
    expect(await codigoDe(await bajar(s, a.id, a.testigo))).toBe('404 vencida');

    const b = await aprobado(s);
    expect((await pedir(s, b.e, 'DELETE', `/api/enlaces/${b.id}`)).status).toBe(204);
    expect(enDisco(s, b.id)).toBe(false);
    expect(await codigoDe(await bajar(s, b.id, b.testigo))).toBe('404 vencida');

    const c = await conArchivo(s);
    for (let i = 1; i <= 5; i++) {
      expect(enDisco(s, c.id)).toBe(true);
      const { testigo } = await solicitar(s, c.id);
      expect((await pedir(s, c.e, 'POST', `/api/enlaces/${c.id}/rechazo`, codificarRechazo(c.id, 'codigo'))).status).toBe(200);
      expect(await codigoDe(await bajar(s, c.id, testigo))).toBe('404 vencida');
    }
    expect(enDisco(s, c.id)).toBe(false);
  });

  it('aprobado por un respaldo, R baja los trozos igual', async () => {
    let enlaces!: EnlacesParaExtensiones;
    const s = await levantar({ extensiones: [{ manejar: async () => false, iniciar: (sv) => { enlaces = sv.enlaces!; } }] });
    const e = emisorNuevo();
    const b = { ...emisorNuevo(), hpke: await hpkeNuevo() };
    const inv = crearInvitacion('x', e, s.reloj.t);
    const id = inv.registro.id;
    await pedir(s, e, 'POST', '/api/enlaces', codificarRegistro(inv.registro));
    await declarar(s, e, id);
    await subir(s, e, id, 0, trozo(1040));
    const custodia = await crearCustodia({ emisor: e, guardado: inv.guardado, registro: inv.registro, respaldo: { ik: b.publica, hpke: b.hpke.publica }, ahora: s.reloj.t });
    const abierta = await abrirCustodia({ custodia, respaldo: { publica: b.publica, par: b.hpke.par }, emisorPublica: e.publica, ahora: s.reloj.t });
    const { ap, testigo } = await solicitar(s, id);
    const nE = recibirSolicitud(abierta.guardado, ap.compromiso, s.reloj.t);
    enlaces.reto(id, b.ik, { ...codificarReto(id, nE), compromiso: b64u(ap.compromiso) });
    const registro = leerRegistroServido(await (await pedir(s, null, 'GET', `/api/enlaces/${id}`)).json());
    await deR(s, id, testigo, 'POST', 'revelacion', codificarRevelacion(id, ap.estado.publica, ap.estado.nR));
    const entrega = await aprobarComoRespaldo({
      respaldo: b, custodia: abierta, registro, publicaR: ap.estado.publica, nR: ap.estado.nR,
      codigoEscrito: codigoReceptor(registro, inv.fragmento, ap.estado, nE), ahora: s.reloj.t,
    });
    expect(await codigoDe(await bajar(s, id, testigo))).toBe('409 orden');
    enlaces.aprobacion(id, b.ik, codificarAprobacionRespaldo(id, entrega) as unknown as Record<string, unknown>);
    const r = await bajar(s, id, testigo);
    expect(r.status).toBe(200);
    expect(Buffer.from(await r.arrayBuffer()).equals(trozo(1040))).toBe(true);
  });
});

describe('archivos: denuncia', () => {
  it('solo de quien fue aprobado; queda anotada una vez, y no borra ni bloquea nada', async () => {
    const diario = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const s = await levantar();
      const { e, id } = await conArchivo(s);
      expect(await codigoDe(await denunciar(s, id, INEXISTENTE))).toBe('404 vencida');
      const testigo = await hastaRevelar(s, e, id);
      expect(await codigoDe(await denunciar(s, id, testigo))).toBe('404 vencida');
      await aprobarE(s, e, id);
      expect(denuncias(s)).toEqual([]);
      const estadoE = async () => (await ver(await pedir(s, e, 'GET', `/api/enlaces/emisor/${e.ik}`))).j;
      const antes = await estadoE();
      const r = await denunciar(s, id, testigo, 'Es una\u001b[31m estafa\n\u0000\u009b');
      expect([r.status, await r.text()]).toEqual([204, '']);
      const fila = { n: 1, id, ik_e: e.ik, cuenta: null, red: redDe(s, id), hora: T0, motivo: 'Es una[31m estafa' };
      expect(denuncias(s)).toEqual([fila]);
      expect(statSync(join(s.dir, 'denuncias.json')).mode & 0o777).toBe(0o600);
      expect((await denunciar(s, id, testigo, 'otra vez')).status).toBe(204);
      expect(denuncias(s)).toEqual([fila]);
      // al diario, sin el motivo
      expect(diario.mock.calls).toEqual([['relevo: denuncia', 1, id]]);
      // E no se entera: ni el contador de cambios se mueve
      expect(await estadoE()).toEqual(antes);
      expect((await bajar(s, id, testigo)).status).toBe(200);
      expect((await declarar(s, e, (await registrar(s, e)).id)).status).toBe(201);
      await acusar(s, id, testigo);
      expect((await denunciar(s, id, testigo)).status).toBe(204);
      expect(denuncias(s)).toHaveLength(1);
    } finally {
      diario.mockRestore();
    }
  });

  it('lleva la cuenta del plan; el motivo es opcional, texto y de hasta 500 caracteres', async () => {
    const s = await levantar({ extensiones: [{ manejar: async () => false, planArchivos: () => ({ tope: MIB, cuenta: 'equipo:x', cupo: 8 * MIB }) }] });
    const { id, testigo } = await aprobado(s);
    for (const malo of [
      { version: 2, id }, { version: 1, id: INEXISTENTE }, { version: 1 }, { version: 1, id, motivo: 3 }, { version: 1, id, motivo: null },
      { version: 1, id, motivo: 'x'.repeat(501) }, [], Buffer.from('no'),
    ]) expect(await codigoDe(await deR(s, id, testigo, 'POST', 'denuncia', malo))).toBe('400 invalido');
    expect(await codigoDe(await denunciar(s, id, testigo, 'x'.repeat(2048)))).toBe('413 grande');
    expect(denuncias(s)).toEqual([]);
    expect((await denunciar(s, id, testigo)).status).toBe(204);
    const otro = await aprobado(s);
    expect((await denunciar(s, otro.id, otro.testigo, 'ñ'.repeat(500))).status).toBe(204);
    expect(denuncias(s)).toMatchObject([{ n: 1, cuenta: 'equipo:x', motivo: '' }, { n: 2, cuenta: 'equipo:x', motivo: 'ñ'.repeat(500) }]);
  });

  it('vale hasta 24 h despues del acuse', async () => {
    const s = await levantar();
    const [a, b] = [await aprobado(s), await aprobado(s)];
    await acusar(s, a.id, a.testigo);
    await acusar(s, b.id, b.testigo);
    s.reloj.t += DIA - 60_000;
    await acusar(s, b.id, b.testigo); // repetir el acuse no alarga el plazo
    expect(await codigoDe(await denunciar(s, a.id, INEXISTENTE))).toBe('404 vencida');
    expect((await denunciar(s, a.id, a.testigo)).status).toBe(204);
    expect(denuncias(s)).toMatchObject([{ id: a.id, ik_e: a.e.ik, red: redDe(s, a.id) }]);
    s.reloj.t += 3_660_000;
    expect(await codigoDe(await denunciar(s, b.id, b.testigo))).toBe('404 vencida');
    expect(denuncias(s)).toHaveLength(1);
  });

  it('la sexta de una hora desde una conexion es 429; repetir una ya anotada no', async () => {
    const s = await levantar();
    const xs = [];
    for (let i = 0; i < 6; i++) xs.push(await aprobado(s));
    for (const x of xs.slice(0, 5)) expect((await denunciar(s, x.id, x.testigo)).status).toBe(204);
    const x = xs[5]!;
    expect(await codigoDe(await denunciar(s, x.id, x.testigo))).toBe(LIMITE);
    expect((await denunciar(s, xs[0]!.id, xs[0]!.testigo)).status).toBe(204);
    expect(denuncias(s)).toHaveLength(5);
    // la que no entro no quedo marcada: vale despues, o desde otra conexion
    expect((await denunciar(s, x.id, x.testigo, 'x', { 'x-forwarded-for': '7.7.7.7' })).status).toBe(204);
    expect(denuncias(s)).toHaveLength(6);
    s.reloj.t += 3_600_001;
    const y = await aprobado(s);
    expect((await denunciar(s, y.id, y.testigo)).status).toBe(204);
  });

  it('en el almacen: sobrevive a un reinicio, y si no se pudo anotar se puede repetir', async () => {
    const s = await levantar();
    const { e, id, testigo } = await aprobado(s);
    await acusar(s, id, testigo);
    const abrir = () => new Enlaces(join(s.dir, 'enlaces.json'), () => s.reloj.t + 1000, {}, undefined, { trozos: new Trozos(join(s.dir, 'archivos')) });
    const datos = { ikE: e.ik, cuenta: null, red: redDe(s, id) };
    expect(() => abrir().denunciar(id, testigo, () => { throw new Error('disco'); })).toThrow('disco');
    const anotadas: unknown[] = [];
    expect(abrir().denunciar(id, testigo, (d) => anotadas.push(d))).toEqual(datos);
    expect(abrir().denunciar(id, testigo, (d) => anotadas.push(d))).toEqual(datos);
    expect(anotadas).toEqual([datos]);
    // una invitacion acusada antes de que existiera `acusadaEn` no se puede denunciar
    const ruta = join(s.dir, 'enlaces.json');
    writeFileSync(ruta, readFileSync(ruta, 'utf8').replace(/"acusadaEn":\d+,?/, ''));
    expect(() => abrir().denunciar(id, testigo)).toThrow('vencida');
  });
});

describe('archivos: denuncia de un enlace que ya no esta', () => {
  const HORA = 3_600_000;
  const cancelar = async (s: S, e: Emisor, id: string) => expect((await pedir(s, e, 'DELETE', `/api/enlaces/${id}`)).status).toBe(204);
  const enJson = (s: S) => (JSON.parse(readFileSync(join(s.dir, 'enlaces.json'), 'utf8')) as { rastros?: unknown[] }).rastros;
  const purgar = async (s: S) => {
    s.reloj.t += 60_000;
    await pedir(s, null, 'GET', `/api/enlaces/${INEXISTENTE}`);
  };
  /** Un enlace aprobado que vence `ms` despues de T0. */
  const queVence = async (s: S, ms: number) => {
    const e = emisorNuevo();
    const r = codificarRegistro(crearInvitacion('x', e, s.reloj.t).registro);
    const { id } = await registrarEste(s, e, { ...r, vence: Math.floor((T0 + ms) / 1000) });
    await declarar(s, e, id);
    await subir(s, e, id, 0, trozo(1040));
    const testigo = await hastaRevelar(s, e, id);
    await aprobarE(s, e, id);
    return { e, id, testigo };
  };

  it('que E cancele, usado o solo aprobado, no le quita a R la denuncia; lo demas si desaparece', async () => {
    const s = await levantar();
    for (const usado of [true, false]) {
      const { e, id, testigo } = await aprobado(s);
      const red = redDe(s, id);
      if (usado) await acusar(s, id, testigo);
      await cancelar(s, e, id);
      expect(enDisco(s, id)).toBe(false);
      expect(await codigoDe(await denunciar(s, id, INEXISTENTE))).toBe('404 vencida');
      expect(await codigoDe(await denunciar(s, INEXISTENTE, testigo))).toBe('404 vencida');
      const n = denuncias(s).length;
      for (let i = 0; i < 2; i++) expect((await denunciar(s, id, testigo, 'malo')).status).toBe(204);
      expect(denuncias(s).slice(n)).toMatchObject([{ id, ik_e: e.ik, cuenta: null, red, motivo: 'malo' }]);
      expect(await codigoDe(await pedir(s, null, 'GET', `/api/enlaces/${id}`))).toBe('404 vencida');
      expect((await deR(s, id, testigo, 'GET', 'archivo/0')).status).toBe(404);
      expect((await ver(await pedir(s, e, 'GET', `/api/enlaces/emisor/${e.ik}`))).j).toMatchObject({ invitaciones: [] });
    }
  });

  it('lo ya denunciado no se anota otra vez al cancelar', async () => {
    const s = await levantar();
    const { e, id, testigo } = await aprobado(s);
    await denunciar(s, id, testigo);
    await cancelar(s, e, id);
    expect((await denunciar(s, id, testigo)).status).toBe(204);
    expect(denuncias(s)).toHaveLength(1);
  });

  it('tras el acuse, 24 h aunque el enlace venza antes; despues no queda nada', async () => {
    const s = await levantar();
    const [a, b] = [await queVence(s, HORA), await queVence(s, HORA)];
    await acusar(s, a.id, a.testigo);
    await acusar(s, b.id, b.testigo);
    s.reloj.t = T0 + 23 * HORA;
    await purgar(s);
    expect(enJson(s)).toHaveLength(2);
    expect((await denunciar(s, a.id, a.testigo)).status).toBe(204);
    expect(denuncias(s)).toHaveLength(1);
    s.reloj.t = T0 + 25 * HORA;
    expect(await codigoDe(await denunciar(s, b.id, b.testigo))).toBe('404 vencida');
    expect(enJson(s)).toBeUndefined();
  });

  it('aprobado sin acuse, 24 h desde que se quito; tambien en el rato entre vencer y la purga', async () => {
    const s = await levantar();
    const [a, b] = [await queVence(s, HORA), await queVence(s, HORA)];
    s.reloj.t = T0 + HORA - 30_000;
    await pedir(s, null, 'GET', `/api/enlaces/${INEXISTENTE}`); // purga: la siguiente no toca hasta dentro de 60 s
    s.reloj.t += 31_000;
    expect((await denunciar(s, a.id, a.testigo)).status).toBe(204);
    await purgar(s);
    s.reloj.t += DIA - 120_000;
    expect((await denunciar(s, a.id, a.testigo)).status).toBe(204);
    expect((await denunciar(s, b.id, b.testigo)).status).toBe(204);
    expect(denuncias(s).map((d) => d.id)).toEqual([a.id, b.id]);
    await purgar(s);
    await purgar(s);
    expect(enJson(s)).toBeUndefined();
  });

  it('sin aprobar, o sin archivo, cancelar no deja rastro', async () => {
    const s = await levantar();
    const a = await conArchivo(s);
    const testigo = await hastaRevelar(s, a.e, a.id);
    await cancelar(s, a.e, a.id);
    expect(await codigoDe(await denunciar(s, a.id, testigo))).toBe('404 vencida');
    const b = await registrar(s);
    await hastaRevelar(s, b.e, b.id);
    await aprobarE(s, b.e, b.id);
    await cancelar(s, b.e, b.id);
    expect(enJson(s)).toBeUndefined();
  });

  it('registrar otra vez el mismo id no borra el rastro, ni el rastro sirve para el enlace nuevo', async () => {
    const s = await levantar();
    const e = emisorNuevo();
    const r = codificarRegistro(crearInvitacion('x', e, T0).registro);
    const testigos: string[] = [];
    for (let i = 0; i < 2; i++) {
      await registrarEste(s, e, r);
      await declarar(s, e, r.id);
      await subir(s, e, r.id, 0, trozo(1040));
      testigos.push(await hastaRevelar(s, e, r.id));
      if (i === 1) {
        expect((await denunciar(s, r.id, testigos[0]!)).status).toBe(204);
        expect(await codigoDe(await denunciar(s, r.id, testigos[1]!))).toBe('404 vencida');
        expect(await codigoDe(await bajar(s, r.id, testigos[0]!))).toBe('404 vencida');
      }
      await aprobarE(s, e, r.id);
      await cancelar(s, e, r.id);
    }
    expect((await denunciar(s, r.id, testigos[1]!)).status).toBe(204);
    expect(denuncias(s)).toHaveLength(2);
  });

  it('en el almacen: el rastro se guarda, no ocupa cupo ni hace conocido al emisor, y uno sin forma se descarta', async () => {
    const s = await levantar();
    const { e, id, testigo } = await aprobado(s);
    await cancelar(s, e, id);
    const ruta = join(s.dir, 'enlaces.json');
    let ahora = s.reloj.t;
    const abrir = () => new Enlaces(ruta, () => ahora, {}, undefined, { trozos: new Trozos(join(s.dir, 'archivos')) });
    const a = abrir();
    expect([a.conoce(e.ik), a.item(id), a.emisorDe(id), a.usoDeCuenta('x')]).toEqual([false, undefined, undefined, 0]);
    expect(() => a.denunciar(id, testigo, () => { throw new Error('disco'); })).toThrow('disco');
    const filas: unknown[] = [];
    a.denunciar(id, testigo, (d) => filas.push(d));
    abrir().denunciar(id, testigo, (d) => filas.push(d));
    expect(filas).toEqual([{ ikE: e.ik, cuenta: null, red: expect.any(String) }]);
    const j = JSON.parse(readFileSync(ruta, 'utf8')) as { rastros: Array<Record<string, unknown>> };
    expect(j.rastros).toEqual([{ id, testigo, ikE: e.ik, cuenta: null, red: expect.any(String), denunciada: true, hasta: T0 + DIA }]);
    const diario = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const rastros of [[{ ...j.rastros[0], hasta: 'x' }, null, j.rastros[0]], {}]) {
        writeFileSync(ruta, JSON.stringify({ ...j, rastros }));
        const x = abrir();
        if (Array.isArray(rastros)) x.denunciar(id, testigo);
        else expect(() => x.denunciar(id, testigo)).toThrow('vencida');
      }
      expect(diario).toHaveBeenCalledTimes(2);
    } finally {
      diario.mockRestore();
    }
    writeFileSync(ruta, JSON.stringify(j));
    ahora = T0 + DIA;
    expect(() => abrir().denunciar(id, testigo)).toThrow('vencida');
    expect(readFileSync(ruta, 'utf8')).not.toContain('rastros');
  });

  it('si el disco no deja leer el registro de denuncias, el relevo arranca y responde 204 sin anotarla', async () => {
    const errores = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const s = await levantar({ antes: (dir) => mkdirSync(join(dir, 'denuncias.json')) });
      const { id, testigo } = await aprobado(s);
      expect((await denunciar(s, id, testigo)).status).toBe(204);
      expect(statSync(join(s.dir, 'denuncias.json')).isDirectory()).toBe(true);
      expect(errores).toHaveBeenCalledTimes(1);
    } finally {
      errores.mockRestore();
    }
  });

  it('con el registro de denuncias lleno responde 204 igual, sin anotarla', async () => {
    const diario = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fila = { id: INEXISTENTE, ik_e: 'k', cuenta: null, red: 'r', hora: T0, motivo: '' };
      const s = await levantar({
        antes: (dir) => writeFileSync(join(dir, 'denuncias.json'), JSON.stringify({
          version: 1, siguiente: MAX_DENUNCIAS + 1, denuncias: Array.from({ length: MAX_DENUNCIAS }, (_, i) => ({ n: i + 1, ...fila })),
        })),
      });
      const { id, testigo } = await aprobado(s);
      expect((await denunciar(s, id, testigo)).status).toBe(204);
      expect(denuncias(s)).toHaveLength(10_000);
      expect(diario).toHaveBeenCalledTimes(1);
      expect(diario.mock.calls[0]![0]).toContain('lleno');
    } finally {
      diario.mockRestore();
    }
  });
});

describe('archivos: vetos', () => {
  it('una llave vetada no declara archivos, y sus enlaces de texto siguen igual', async () => {
    const s = await levantar();
    const { e, id } = await conArchivo(s);
    vetar(s, { llaves: { [e.ik]: T0 } });
    const otro = await registrar(s, e); // da 201
    const r = await declarar(s, e, otro.id);
    expect([r.status, await r.json()]).toEqual([403, { error: 'Desde esta cuenta no se pueden adjuntar archivos.', codigo: 'vetado' }]);
    expect((await pedir(s, null, 'GET', `/api/enlaces/${otro.id}`)).status).toBe(200);
    expect((await pedir(s, null, 'GET', `/api/enlaces/${id}`)).status).toBe(200); // lo que ya estaba subido no se toca
    // el relevo no escribe el archivo de vetos, y quitar el veto vale enseguida
    expect(readFileSync(join(s.dir, 'vetos.json'), 'utf8')).toContain(e.ik);
    vetar(s, {});
    expect((await declarar(s, e, otro.id)).status).toBe(201);
  });

  it('una red vetada tampoco, con cualquier llave, hasta su fecha', async () => {
    const s = await levantar();
    const desde = { 'x-forwarded-for': '1.1.1.1' };
    const { id } = await conArchivo(s, undefined, desde);
    vetar(s, { redes: { [redDe(s, id)]: T0 + DIA } });
    const otra = await registrar(s);
    expect(await codigoDe(await declarar(s, otra.e, otra.id, CHICO, desde))).toBe('403 vetado');
    expect((await declarar(s, otra.e, otra.id, CHICO, { 'x-forwarded-for': '2.2.2.2' })).status).toBe(201);
    s.reloj.t += DIA;
    const luego = await registrar(s);
    expect((await declarar(s, luego.e, luego.id, CHICO, desde)).status).toBe(201);
  });

  it('un equipo vetado no declara con su plan', async () => {
    const socio = emisorNuevo();
    const s = await levantar({
      extensiones: [{ manejar: async () => false, planArchivos: (ikE) => (ikE === socio.ik ? { tope: MIB, cuenta: 'equipo:x', cupo: 8 * MIB } : null) }],
    });
    vetar(s, { cuentas: { 'equipo:x': T0 } });
    expect(await codigoDe(await declarar(s, socio, (await registrar(s, socio)).id))).toBe('403 vetado');
    const { e, id } = await registrar(s);
    expect((await declarar(s, e, id)).status).toBe(201);
  });

  it('`borrar` destruye el enlace y sus trozos en la siguiente purga', async () => {
    const s = await levantar();
    const { e, id, testigo } = await aprobado(s);
    vetar(s, { borrar: { [INEXISTENTE]: T0, [id]: T0 } });
    expect((await bajar(s, id, testigo)).status).toBe(200);
    s.reloj.t += 60_000;
    expect(await codigoDe(await bajar(s, id, testigo))).toBe('404 vencida');
    expect(enDisco(s, id)).toBe(false);
    expect((await ver(await pedir(s, e, 'GET', `/api/enlaces/emisor/${e.ik}`))).j).toMatchObject({ invitaciones: [{ id, estado: 'destruida' }] });
  });
});

describe('archivos: encendido', () => {
  it('sin carpeta de archivos tampoco hay descarga ni denuncia', async () => {
    const s = await levantar({ sinArchivos: true });
    const { id } = await registrar(s);
    const { testigo } = await solicitar(s, id);
    for (const [metodo, cola, cuerpo] of [['GET', 'archivo/0', undefined], ['POST', 'denuncia', { version: 1, id }]] as const) {
      const r = await pedir(s, null, metodo, `/api/enlaces/${id}/solicitud/${testigo}/${cola}`, cuerpo);
      expect([r.status, await r.text()]).toEqual([404, '{"error":"No encontrado."}']);
    }
    s.reloj.t += 61_000;
    await pedir(s, null, 'GET', `/api/enlaces/${id}`); // con una purga de por medio
    expect(existsSync(join(s.dir, 'denuncias.json'))).toBe(false);
  });

  it('sin carpeta de archivos sus rutas no existen y /api/salud no los nombra', async () => {
    const s = await levantar({ sinArchivos: true });
    const { e, id } = await registrar(s);
    for (const [metodo, ruta, cuerpo] of [
      ['GET', `/api/enlaces/emisor/${e.ik}/archivos`, undefined], ['POST', `/api/enlaces/${id}/archivo`, { version: 1, id, ...CHICO }],
      ['GET', `/api/enlaces/${id}/archivo`, undefined], ['PUT', `/api/enlaces/${id}/archivo/0`, trozo(1040)], ['DELETE', `/api/enlaces/${id}/archivo`, undefined],
    ] as const) {
      const r = await pedir(s, e, metodo, ruta, cuerpo);
      expect([r.status, await r.text()]).toEqual([404, '{"error":"No encontrado."}']);
    }
    expect(await (await pedir(s, null, 'GET', '/api/salud')).text()).toBe('{"ok":true}');
  });

  it('con ella /api/salud dice `archivos: true`; sin enlaces no hay archivos aunque se de', async () => {
    const con = await levantar();
    expect(await (await pedir(con, null, 'GET', '/api/salud')).json()).toEqual({ ok: true, archivos: true });
    const sin = await levantar({ sinEnlaces: true });
    expect(await (await pedir(sin, null, 'GET', '/api/salud')).text()).toBe('{"ok":true}');
    expect(existsSync(join(sin.dir, 'archivos'))).toBe(false);
  });
});

describe('leerTopesArchivos', () => {
  const leer = (texto: string) => {
    const ruta = join(mkdtempSync(join(tmpdir(), 'ta-')), 't.json');
    writeFileSync(ruta, texto);
    return () => leerTopesArchivos(ruta);
  };

  it('lee solo las claves que trae', () => {
    expect(leer('{"archivo":2097152,"porIpHora":0}')()).toEqual({ archivo: 2_097_152, porIpHora: 0 });
    expect(leer('{}')()).toEqual({});
  });

  it('una clave desconocida o un valor que no es un entero de 0 en adelante lanza y la nombra', () => {
    expect(leer('{"archivo":1,"porIpDia":3}')).toThrow(/porIpDia/);
    expect(leer('{"__proto__":3}')).toThrow(/__proto__/);
    expect(leer('{"toString":3}')).toThrow(/toString/);
    for (const v of ['1.5', '-1', '"10"', 'null', 'true', '1e400']) expect(leer(`{"total":${v}}`)).toThrow(/total/);
  });

  it('lo que no es un objeto JSON, o no se puede leer, lanza', () => {
    for (const t of ['no', '[]', 'null', '3']) expect(leer(t)).toThrow(/topes/);
    expect(() => leerTopesArchivos('/no/existe.json')).toThrow();
  });
});
