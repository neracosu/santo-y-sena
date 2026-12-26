// Rutas de quien envia un archivo adjunto: tope vigente, declarar, subir por trozos y consultar. Relevo real.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { b64u, firmaNueva, firmar } from '@santo-y-sena/nucleo/primitivas';
import { codificarRegistro, codificarSolicitud, crearInvitacion, iniciarApertura } from '@santo-y-sena/nucleo/enlaces';
import type { PlanArchivos, TopesArchivos } from '../src/enlaces.js';
import type { Extension } from '../src/extensiones.js';
import { crearRelevo, leerTopesArchivos } from '../src/servidor.js';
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
interface Opciones { sinArchivos?: boolean; sinEnlaces?: boolean; topes?: Partial<TopesArchivos>; extensiones?: Extension[] }

async function levantar(o: Opciones = {}): Promise<S> {
  const dir = mkdtempSync(join(tmpdir(), 'ra-'));
  const dirPwa = join(dir, 'dist');
  mkdirSync(dirPwa);
  writeFileSync(join(dirPwa, 'index.html'), '<html></html>');
  const reloj = { t: T0 };
  for (let intento = 0; ; intento++) {
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const r = crearRelevo({
      datos: join(dir, 'b.json'), puerto, dirPwa, reloj: () => reloj.t,
      ...(o.sinEnlaces ? {} : { enlaces: join(dir, 'enlaces.json') }),
      ...(o.sinArchivos ? {} : { archivos: join(dir, 'archivos') }),
      ...(o.topes ? { topesArchivos: o.topes } : {}),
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
    const s = await levantar();
    const { e, id } = await registrar(s);
    await declarar(s, e, id);
    const ruta = `/api/enlaces/${id}/archivo/0`;
    const ts = s.reloj.t + ++cuenta;
    const cab = { 'x-santo-firma': `${ts}.${b64u(firmar(e.privada, bytesFirmados('PUT', ruta, ts, trozo(1040))))}` };
    const mandar = () => fetch(`${s.base}${ruta}`, { method: 'PUT', body: new Uint8Array(trozo(1040)), headers: cab });
    expect((await mandar()).status).toBe(200);
    expect([(await mandar()).status, await (await mandar()).text()]).toEqual([404, VENCIDA]);
    // con la subida ya completa responden 409 sin escribir en disco, pero gastan su firma y llenan la memoria (2048)
    const vistos = new Set<number>();
    for (let i = 0; i < 66; i++) {
      for (const r of await Promise.all(Array.from({ length: 32 }, () => subir(s, e, id, 0, trozo(3))))) {
        vistos.add(r.status);
        await r.arrayBuffer();
      }
    }
    expect([...vistos].sort()).toEqual([404, 409]); // hay tope: pasado el, un trozo mas no entra
    const repetido = await mandar();
    expect([repetido.status, await repetido.text()]).toEqual([404, VENCIDA]);
    expect((await pedir(s, e, 'GET', `/api/enlaces/emisor/${e.ik}`)).status).toBe(200);
    expect((await pedir(s, e, 'GET', `/api/enlaces/${id}/archivo`)).status).toBe(200);
    expect(await codigoDe(await pedir(s, e, 'POST', `/api/enlaces/${id}/aprobacion`, {}))).toBe('400 invalido');
    expect((await pedir(s, e, 'DELETE', `/api/enlaces/${id}`)).status).toBe(204);
  }, 120_000);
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

describe('archivos: encendido', () => {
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
