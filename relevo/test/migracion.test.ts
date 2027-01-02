// El archivo v1 pasa a v2 una sola vez, con copia; los telefonos ya conectados siguen entrando por su id de antes.
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { b64u, deB64u } from '@santo-y-sena/nucleo/primitivas';
import { Buzones, ErrorArchivoBuzones, GRACIA_MS, TOPES_BUZONES, type Buzon } from '../src/buzones.js';
import { crearRelevo } from '../src/servidor.js';
import { duenoEd, duenoP256, type Dueno } from './ayuda.js';

// un corte en la operacion de archivo numero `en`: la escritura queda a medias y nada de lo que sigue llega al disco
const corte = vi.hoisted(() => ({ en: 0, van: 0 }));
// el codigo con que falla linkSync, si tiene que fallar
const enlace = vi.hoisted(() => ({ falla: '' }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const o: Record<string, unknown> = { ...fs };
  for (const k of ['openSync', 'writeFileSync', 'fsyncSync', 'fchmodSync', 'chmodSync', 'linkSync', 'renameSync', 'rmSync'] as const) {
    const real = fs[k] as (...a: unknown[]) => unknown;
    o[k] = (...a: unknown[]) => {
      if (k === 'linkSync' && enlace.falla) throw Object.assign(new Error('enlace'), { code: enlace.falla });
      if (corte.en === 0 || ++corte.van < corte.en) return real(...a);
      if (k === 'writeFileSync' && corte.van === corte.en) {
        const b = Buffer.from(a[1] as string);
        real(a[0], b.subarray(0, b.length >> 1));
      }
      throw Object.assign(new Error('corte'), { code: 'EIO' });
    };
  }
  return o;
});

const T0 = Date.UTC(2027, 0, 2, 3, 4, 5, 678);
const COPIA = 'b.json.v1-20270102T030405Z';
const DIA = 86_400_000;
const AGENTE = 'A'.repeat(43);
const VIEJO1 = 'telefonoUnoDe22caracte';
const VIEJO2 = 'telefonoDosDe22caracte';
const suscripcion = (x: string) => ({ endpoint: `https://fcm.googleapis.com/${x}`, keys: { p256dh: 'k', auth: 'a' } });
const derivado = (d: Dueno) => idBuzonTelefono(deB64u(d.publica));

type Crudo = Record<string, unknown>;
// como lo escribe el relevo de antes: sin epoca ni fechas de gracia
function buzonV1(d: Dueno, mas: Crudo = {}): Crudo {
  return { tipo: d.tipo, publica: d.publica, push: null, siguiente: 1, mensajes: [], leido: T0 - DIA, ...mas };
}
const mensaje = (n: number, creado: number, t = `m${n}`) => ({ n, cuerpo: { t }, creado, bytes: Buffer.byteLength(JSON.stringify({ t })) });
function escribir(buzones: Record<string, unknown>, mas: Crudo = { version: 1 }): string {
  const ruta = join(mkdtempSync(join(tmpdir(), 'mg-')), 'b.json');
  // con espacios: la copia tiene que ser de los bytes, no del contenido
  writeFileSync(ruta, JSON.stringify({ ...mas, buzones }, null, 1) + '\n', { mode: 0o600 });
  return ruta;
}
const leerArchivo = (ruta: string) =>
  JSON.parse(readFileSync(ruta, 'utf8')) as { version: number; buzones: Record<string, Buzon>; alias: Record<string, string> };
const copias = (ruta: string) => readdirSync(dirname(ruta)).filter((n) => n.includes('.v1-')).sort();

it('un mensaje v1 sin cuerpo se descarta: el relevo arranca, el resto sigue y queda una sola copia', async () => {
  const t = await duenoP256();
  const ruta = escribir({ [VIEJO1]: buzonV1(t, { siguiente: 3, mensajes: [{ n: 1, creado: T0 - 10 }, mensaje(2, T0 - 5)] }) });
  const b = new Buzones(ruta, () => T0);
  expect(b.pendientes(derivado(t)).mensajes.map((m) => m.cuerpo)).toEqual([{ t: 'm2' }]);
  expect(copias(ruta)).toEqual([COPIA]);
});

async function tres() {
  const ag = duenoEd();
  const t1 = await duenoP256();
  const t2 = await duenoP256();
  const ruta = escribir({
    [AGENTE]: buzonV1(ag, { siguiente: 3, mensajes: [mensaje(2, T0 - 500)] }),
    [VIEJO1]: buzonV1(t1, { siguiente: 9, mensajes: [mensaje(7, T0 - 2000), mensaje(8, T0 - 1000)], push: suscripcion('uno') }),
    [VIEJO2]: buzonV1(t2),
  });
  return { ag, t1, t2, ruta };
}

let cierres: Array<() => Promise<void>> = [];
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(async () => {
  corte.en = 0;
  enlace.falla = '';
  for (const c of cierres) await c();
  cierres = [];
  vi.restoreAllMocks();
});

describe('migracion del archivo v1', () => {
  it('migra cada buzon P-256 a su id derivado, con mensajes, push y siguiente, y deja alias', async () => {
    const { ag, t1, t2, ruta } = await tres();
    const b = new Buzones(ruta, () => T0);
    expect(b.migrado).toBe(true);
    const j = leerArchivo(ruta);
    expect(j.version).toBe(2);
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    expect(Object.keys(j.buzones).sort()).toEqual([AGENTE, derivado(t1), derivado(t2)].sort());
    expect(j.alias).toEqual({ [VIEJO1]: derivado(t1), [VIEJO2]: derivado(t2) });
    expect(j.buzones[AGENTE]!.publica).toBe(ag.publica);
    expect(j.buzones[AGENTE]!.mensajes.map((m) => m.n)).toEqual([2]);
    const uno = j.buzones[derivado(t1)]!;
    expect(uno).toMatchObject({ tipo: 'p256', publica: t1.publica, push: suscripcion('uno'), leido: T0 - DIA });
    expect(uno.mensajes).toEqual([mensaje(7, T0 - 2000), mensaje(8, T0 - 1000)]);
    // la numeracion nunca baja, y al cargar salta a la hora
    expect(uno.siguiente).toBe(T0);
    expect(uno.epoca).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(b.resolver(VIEJO1)).toBe(derivado(t1));
    expect(b.resolver(derivado(t1))).toBe(derivado(t1));
    expect(b.resolver(AGENTE)).toBe(AGENTE);
    expect(b.resolver('nadie')).toBe('nadie');
  });

  it('con un reloj atrasado, siguiente se conserva', async () => {
    const t1 = await duenoP256();
    const ruta = escribir({ [VIEJO1]: buzonV1(t1, { siguiente: 9, leido: 1 }) });
    new Buzones(ruta, () => 5);
    expect(leerArchivo(ruta).buzones[derivado(t1)]!.siguiente).toBe(9);
  });

  it('la copia v1 es identica byte a byte, en 600, y no pisa otra', async () => {
    const { ruta } = await tres();
    chmodSync(ruta, 0o644);
    const original = readFileSync(ruta);
    const dir = dirname(ruta);
    writeFileSync(join(dir, COPIA), 'otra');
    new Buzones(ruta, () => T0);
    expect(copias(ruta)).toEqual([COPIA, `${COPIA}-2`]);
    expect(readFileSync(join(dir, COPIA), 'utf8')).toBe('otra');
    expect(readFileSync(join(dir, `${COPIA}-2`)).equals(original)).toBe(true);
    expect(statSync(join(dir, `${COPIA}-2`)).mode & 0o777).toBe(0o600);
  });

  it('la gracia va a todos los migrados, tambien al del agente', async () => {
    const { ruta } = await tres();
    new Buzones(ruta, () => T0);
    expect(GRACIA_MS).toBe(14 * DIA);
    const todos = Object.values(leerArchivo(ruta).buzones);
    expect(todos.length).toBe(3);
    for (const x of todos) expect([x.lecturaViejaHasta, x.sinFirmaHasta]).toEqual([T0 + 14 * DIA, T0 + 14 * DIA]);
  });

  it('reiniciar no vuelve a contar los 14 dias', async () => {
    const { t1, ruta } = await tres();
    new Buzones(ruta, () => T0);
    const antes = leerArchivo(ruta);
    const b = new Buzones(ruta, () => T0 + 3 * DIA);
    expect(b.migrado).toBe(false);
    expect(copias(ruta)).toEqual([COPIA]);
    expect(b.resolver(VIEJO1)).toBe(derivado(t1));
    b.fijarPush(derivado(t1), null); // obliga a guardar
    const despues = leerArchivo(ruta);
    expect(despues.alias).toEqual(antes.alias);
    for (const [id, x] of Object.entries(despues.buzones)) {
      expect([x.lecturaViejaHasta, x.sinFirmaHasta, x.epoca]).toEqual([T0 + 14 * DIA, T0 + 14 * DIA, antes.buzones[id]!.epoca]);
    }
  });

  it('restaurar la copia y volver a migrar da lo mismo', async () => {
    const { t1, ruta } = await tres();
    const original = readFileSync(ruta);
    // la epoca nace al azar en cada migracion de un archivo que no la tiene
    const sinEpoca = () => {
      const j = leerArchivo(ruta);
      for (const b of Object.values(j.buzones)) delete (b as Partial<Buzon>).epoca;
      return j;
    };
    new Buzones(ruta, () => T0).dejar(derivado(t1), { t: 'de despues' });
    expect(leerArchivo(ruta).buzones[derivado(t1)]!.mensajes.length).toBe(3);
    // lo que dice la guia: se aparta el nuevo y se copia el primero de los v1
    writeFileSync(ruta, readFileSync(join(dirname(ruta), copias(ruta)[0]!)));
    expect(readFileSync(ruta).equals(original)).toBe(true);
    const b = new Buzones(ruta, () => T0);
    expect(b.migrado).toBe(true);
    const otra = sinEpoca();
    expect(copias(ruta)).toEqual([COPIA, `${COPIA}-2`]);
    writeFileSync(ruta, original);
    new Buzones(ruta, () => T0);
    expect(sinEpoca()).toEqual(otra);
    expect(otra.buzones[derivado(t1)]!.mensajes.map((m) => m.n)).toEqual([7, 8]);
    expect(b.resolver(VIEJO1)).toBe(derivado(t1));
  });

  it.skipIf(process.getuid?.() === 0)('si no se puede hacer la copia, lanza y el archivo queda intacto', async () => {
    const { ruta } = await tres();
    const original = readFileSync(ruta);
    chmodSync(dirname(ruta), 0o500);
    try {
      expect(() => new Buzones(ruta, () => T0)).toThrow(/EACCES/);
    } finally {
      chmodSync(dirname(ruta), 0o700);
    }
    expect(readFileSync(ruta).equals(original)).toBe(true);
    expect(readdirSync(dirname(ruta))).toEqual(['b.json']);
  });

  it('si no se puede guardar el v2, lanza, el archivo queda intacto y no se acumulan copias', async () => {
    const { ruta } = await tres();
    const original = readFileSync(ruta);
    const tmp = join(dirname(ruta), '.b.json.tmp');
    mkdirSync(tmp);
    for (let i = 0; i < 3; i++) expect(() => new Buzones(ruta, () => T0)).toThrow(/EISDIR/);
    expect(readFileSync(ruta).equals(original)).toBe(true);
    expect(copias(ruta)).toEqual([]);
    rmdirSync(tmp);
    expect(new Buzones(ruta, () => T0).migrado).toBe(true);
  });

  it('un corte entre la copia y el guardado se repite entero: otra copia y el mismo resultado', async () => {
    const { t1, ruta } = await tres();
    const original = readFileSync(ruta);
    const dir = dirname(ruta);
    // lo que deja el corte: la copia, un temporal a medias y el v1 en su sitio
    writeFileSync(join(dir, COPIA), original);
    writeFileSync(join(dir, '.b.json.tmp'), '{"version":2,"buzo');
    const b = new Buzones(ruta, () => T0);
    expect(b.migrado).toBe(true);
    expect(b.pendientes(derivado(t1)).mensajes.map((m) => m.n)).toEqual([7, 8]);
    for (const c of copias(ruta)) expect(readFileSync(join(dir, c)).equals(original)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(['b.json', COPIA, `${COPIA}-2`]);
  });

  it('un corte en cualquier operacion de archivo: el archivo es el v1 o el v2 entero, y ninguna copia queda a medias', async () => {
    const { t1, ruta } = await tres();
    const original = readFileSync(ruta);
    let cortes = 0;
    for (let en = 1; ; en++) {
      const dir = mkdtempSync(join(tmpdir(), 'mg-'));
      const r = join(dir, 'b.json');
      writeFileSync(r, original, { mode: 0o600 });
      Object.assign(corte, { en, van: 0 });
      try {
        new Buzones(r, () => T0);
      } catch {
        // como si el proceso hubiera muerto ahi
      }
      const llego = corte.van >= en;
      corte.en = 0;
      if (!llego) break;
      cortes++;
      for (const c of copias(r)) expect(readFileSync(join(dir, c)).equals(original), `corte ${en}`).toBe(true);
      if (!readFileSync(r).equals(original)) {
        expect(leerArchivo(r).version).toBe(2);
        expect(copias(r).length).toBe(1);
      }
      const b = new Buzones(r, () => T0 + 1000);
      expect(b.pendientes(b.resolver(VIEJO1)).mensajes.map((m) => m.n)).toEqual([7, 8]);
      expect(b.resolver(VIEJO1)).toBe(derivado(t1));
      for (const c of copias(r)) expect(readFileSync(join(dir, c)).equals(original), `tras el corte ${en}`).toBe(true);
    }
    expect(cortes).toBeGreaterThan(10);
  });

  it('el temporal que dejo un corte no se reescribe: puede ser el mismo archivo que una copia terminada', async () => {
    const { ruta } = await tres();
    const dir = dirname(ruta);
    const original = readFileSync(ruta);
    writeFileSync(join(dir, '.b.json.v1.tmp'), 'copia de otro arranque');
    linkSync(join(dir, '.b.json.v1.tmp'), join(dir, COPIA));
    new Buzones(ruta, () => T0);
    expect(readFileSync(join(dir, COPIA), 'utf8')).toBe('copia de otro arranque');
    expect(readFileSync(join(dir, `${COPIA}-2`)).equals(original)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(['b.json', COPIA, `${COPIA}-2`]);
  });

  it('en un disco sin enlaces duros la copia toma su nombre igual, sin pisar otra', async () => {
    const { ruta } = await tres();
    const original = readFileSync(ruta);
    for (const falla of ['EPERM', 'ENOTSUP', 'EXDEV']) {
      const dir = mkdtempSync(join(tmpdir(), 'mg-'));
      const r = join(dir, 'b.json');
      writeFileSync(r, original, { mode: 0o600 });
      writeFileSync(join(dir, COPIA), 'otra');
      enlace.falla = falla;
      expect(new Buzones(r, () => T0).migrado).toBe(true);
      expect(readFileSync(join(dir, COPIA), 'utf8')).toBe('otra');
      expect(readFileSync(join(dir, `${COPIA}-2`)).equals(original)).toBe(true);
      expect(readdirSync(dir).sort()).toEqual(['b.json', COPIA, `${COPIA}-2`]);
    }
    enlace.falla = 'EIO';
    expect(() => new Buzones(ruta, () => T0)).toThrow(/EIO/);
    expect(readFileSync(ruta).equals(original)).toBe(true);
  });

  it('una segunda migracion no hereda leyoConAcuse, sesion ni vence', async () => {
    const t1 = await duenoP256();
    const restos = { leyoConAcuse: true, sesion: 's', vence: T0 - 1, agente: AGENTE };
    const ruta = escribir({ [AGENTE]: buzonV1(duenoEd(), restos), [derivado(t1)]: buzonV1(t1, restos) });
    new Buzones(ruta, () => T0);
    const { buzones } = leerArchivo(ruta);
    for (const id of [AGENTE, derivado(t1)]) {
      for (const k of ['leyoConAcuse', 'sesion', 'vence']) expect(buzones[id]).not.toHaveProperty(k);
      expect(buzones[id]!.agente).toBe(AGENTE);
    }
    // con v2 si se conservan
    const j = leerArchivo(ruta);
    j.buzones[derivado(t1)]!.leyoConAcuse = true;
    writeFileSync(ruta, JSON.stringify(j));
    expect(new Buzones(ruta, () => T0).obtener(derivado(t1))!.leyoConAcuse).toBe(true);
  });

  it('solo un id de 22 caracteres deja alias: el de un agente o el derivado de otro, no', async () => {
    const t1 = await duenoP256();
    const ausente = await duenoP256();
    const ruta = escribir({ [AGENTE]: buzonV1(t1), [derivado(ausente)]: buzonV1(t1), [VIEJO1]: buzonV1(t1) });
    const b = new Buzones(ruta, () => T0);
    expect(leerArchivo(ruta).alias).toEqual({ [VIEJO1]: derivado(t1) });
    expect(b.crear(b.resolver(derivado(ausente)), 'p256', ausente.publica)).toBe('creado');
  });

  it('el error de arranque es una linea en español: que archivo, que revisar y que quedo intacto', async () => {
    const { ruta } = await tres();
    mkdirSync(join(dirname(ruta), '.b.json.tmp'));
    let e: unknown;
    try {
      new Buzones(ruta, () => T0);
    } catch (x) {
      e = x;
    }
    expect(e).toBeInstanceOf(ErrorArchivoBuzones);
    const { message, code } = e as ErrorArchivoBuzones;
    expect(code).toBe('EISDIR');
    for (const t of ['No se pudo guardar', ruta, 'quedó intacto', 'permiso', 'espacio en el disco']) expect(message).toContain(t);
    expect(message).not.toMatch(/\n|illegal operation/);
  });

  it.skipIf(process.getuid?.() === 0)('un archivo que no se puede leer no se aparta ni se empieza vacio: lanza', async () => {
    const { ruta } = await tres();
    chmodSync(ruta, 0o000);
    expect(() => new Buzones(ruta, () => T0)).toThrow(/EACCES/);
    expect(readdirSync(dirname(ruta))).toEqual(['b.json']);
  });

  it.skipIf(process.getuid?.() === 0)('sin permiso en la carpeta no se toma por vacio: lanza con la linea en español', async () => {
    const { ruta } = await tres();
    chmodSync(dirname(ruta), 0o000);
    try {
      expect(() => new Buzones(ruta, () => T0)).toThrow(/No se pudo leer el archivo de buzones.*EACCES/);
    } finally {
      chmodSync(dirname(ruta), 0o700);
    }
  });

  it('un archivo dañado se aparta y se empieza vacio, sin copia v1', () => {
    const ruta = escribir({});
    writeFileSync(ruta, '{"version":1,"buzones":{');
    const b = new Buzones(ruta, () => T0);
    expect(b.migrado).toBe(false);
    expect(readdirSync(dirname(ruta))).toEqual([`b.json.malo-${T0}`]);
  });

  it('dos buzones con la misma llave se juntan', async () => {
    const t = await duenoP256();
    const nuevo = derivado(t);
    const ruta = escribir({
      [VIEJO1]: buzonV1(t, { siguiente: 6, mensajes: [mensaje(4, T0 - 3000, 'a'), mensaje(5, T0 - 1000, 'c')], push: suscripcion('viejo'), leido: T0 - DIA, epoca: 'AAAAAAAAAAA' }),
      [nuevo]: buzonV1(t, { siguiente: 2, mensajes: [mensaje(1, T0 - 2000, 'b')], push: suscripcion('nuevo'), leido: T0 - 1000, epoca: 'BBBBBBBBBBA' }),
    });
    const b = new Buzones(ruta, () => T0);
    const j = leerArchivo(ruta);
    expect(Object.keys(j.buzones)).toEqual([nuevo]);
    expect(j.alias).toEqual({ [VIEJO1]: nuevo });
    const x = j.buzones[nuevo]!;
    expect(x.mensajes.map((m) => [m.n, (m.cuerpo as { t: string }).t])).toEqual([[1, 'a'], [2, 'b'], [3, 'c']]);
    expect(x.push).toEqual(suscripcion('nuevo'));
    expect(x.leido).toBe(T0 - 1000);
    expect(x.siguiente).toBe(T0);
    // numeracion nueva, epoca nueva: un acuse de antes no borra nada
    expect(['AAAAAAAAAAA', 'BBBBBBBBBBA']).not.toContain(x.epoca);
    expect(b.acusar(nuevo, 'AAAAAAAAAAA', 5)).toBe('epoca');
    expect(b.acusar(nuevo, x.epoca, 3)).toBe('ok');
  });

  it('al juntar, siguiente queda tras el ultimo mensaje si el reloj va por debajo, y sirve el push que haya', async () => {
    const t = await duenoP256();
    const nuevo = derivado(t);
    const ruta = escribir({
      [nuevo]: buzonV1(t, { siguiente: 2, mensajes: [mensaje(1, 2, 'b')], leido: 3 }),
      [VIEJO1]: buzonV1(t, { siguiente: 3, mensajes: [mensaje(1, 1, 'a'), mensaje(2, 2, 'c')], push: suscripcion('viejo'), leido: 1 }),
    });
    new Buzones(ruta, () => 3);
    const x = leerArchivo(ruta).buzones[nuevo]!;
    expect(x.mensajes.map((m) => m.n)).toEqual([1, 2, 3]);
    expect(x.siguiente).toBe(4);
    expect(x.push).toEqual(suscripcion('viejo'));
  });

  it('un buzon P-256 con una llave que no vale se descarta y los demas siguen', async () => {
    const { t1, ruta } = await tres();
    const fuera = new Uint8Array(65).fill(7);
    fuera[0] = 4; // 65 bytes con la forma SEC1, fuera de la curva
    const j = JSON.parse(readFileSync(ruta, 'utf8')) as { buzones: Record<string, unknown> };
    j.buzones.malo1 = buzonV1({ ...t1, publica: b64u(fuera) });
    j.buzones.malo2 = buzonV1({ ...t1, publica: 'x' });
    writeFileSync(ruta, JSON.stringify(j));
    const b = new Buzones(ruta, () => T0);
    expect(Object.keys(leerArchivo(ruta).buzones).length).toBe(3);
    expect(b.resolver('malo1')).toBe('malo1');
    expect(vi.mocked(console.error).mock.calls.flat().join()).toContain('2 buzon(es) con forma invalida');
  });

  it('quien ocupaba el id derivado de otro no se queda con el ni desvia su alias', async () => {
    const t1 = await duenoP256();
    const intruso = await duenoP256();
    const t2 = await duenoP256();
    const ruta = escribir({
      [VIEJO1]: buzonV1(t1), [derivado(t1)]: buzonV1(intruso),
      [VIEJO2]: buzonV1(t2), [derivado(t2)]: buzonV1(duenoEd()),
    });
    const b = new Buzones(ruta, () => T0);
    for (const [viejo, t] of [[VIEJO1, t1], [VIEJO2, t2]] as const) {
      expect(b.resolver(viejo)).toBe(derivado(t));
      expect(b.resolver(derivado(t))).toBe(derivado(t));
      expect(b.obtener(derivado(t))!.publica).toBe(t.publica);
    }
    expect(b.obtener(derivado(intruso))!.publica).toBe(intruso.publica);
  });

  it('un buzon nuevo no tiene gracia', async () => {
    const { ruta } = await tres();
    const b = new Buzones(ruta, () => T0);
    b.crear('nuevo', 'ed25519', 'K');
    const x = leerArchivo(ruta).buzones.nuevo!;
    expect(x.lecturaViejaHasta).toBeUndefined();
    expect(x.sinFirmaHasta).toBeUndefined();
  });

  it('un relevo que empieza sin archivo no migra nada', () => {
    const ruta = join(mkdtempSync(join(tmpdir(), 'mg-')), 'b.json');
    const b = new Buzones(ruta, () => T0);
    b.crear('nuevo', 'ed25519', 'K');
    expect(b.migrado).toBe(false);
    expect(leerArchivo(ruta)).toMatchObject({ version: 2, alias: {} });
    expect(new Buzones(ruta, () => T0).migrado).toBe(false);
    expect(copias(ruta)).toEqual([]);
  });

  it('Borrar un buzon borra sus alias', async () => {
    const { t1, t2, ruta } = await tres();
    let t = T0;
    const b = new Buzones(ruta, () => t);
    vi.spyOn(b, 'guardar').mockImplementationOnce(() => {
      throw new Error('ENOSPC');
    });
    expect(() => b.borrar(derivado(t1))).toThrow();
    expect(b.resolver(VIEJO1)).toBe(derivado(t1));
    b.borrar(derivado(t1));
    expect(b.resolver(VIEJO1)).toBe(VIEJO1);
    expect(leerArchivo(ruta).alias).toEqual({ [VIEJO2]: derivado(t2) });
    // tambien si vence por falta de lectura
    t += 31 * DIA;
    expect(b.purgar()).toContain(derivado(t2));
    expect(leerArchivo(ruta).alias).toEqual({});
  });
});

describe('numeracion y epoca al cargar', () => {
  it('una copia vieja restaurada no reutiliza numeros', () => {
    let t = T0;
    const ruta = join(mkdtempSync(join(tmpdir(), 'mg-')), 'b.json');
    let b = new Buzones(ruta, () => t);
    b.crear('a', 'ed25519', 'K');
    b.dejar('a', { t: 'x' });
    const copia = readFileSync(ruta);
    const e = b.pendientes('a').epoca;
    // se reinicia y sigue entregando: numeros ya altos
    b = new Buzones(ruta, () => (t += 1000));
    for (let i = 0; i < 20; i++) b.dejar('a', { t: 'y' });
    const mayor = Math.max(...b.pendientes('a').mensajes.map((m) => m.n));
    writeFileSync(ruta, copia);
    t += 60_000;
    b = new Buzones(ruta, () => t);
    b.dejar('a', { t: 'z' });
    const { epoca, mensajes } = b.pendientes('a');
    const n = mensajes.at(-1)!.n;
    expect(epoca).toBe(e);
    expect(n).toBeGreaterThan(mayor);
    expect(Number.isSafeInteger(n)).toBe(true);
    expect(b.acusar('a', e, n + 1)).toBe('invalido');
    expect(b.pendientes('a').mensajes.length).toBe(2);
    expect(b.acusar('a', e, n)).toBe('ok');
    expect(b.pendientes('a').mensajes).toEqual([]);
  });

  it('una epoca sin la forma de 11 caracteres se cambia por una nueva, y queda guardada', () => {
    const base = { tipo: 'ed25519', publica: 'K', push: null, siguiente: 1, mensajes: [], leido: T0 };
    const ruta = escribir(
      { corta: { ...base, epoca: 'abc' }, rara: { ...base, epoca: 'AAAAAAAAAA+' }, vacia: { ...base, epoca: '' }, buena: { ...base, epoca: 'AAAAAAAAAAA' } },
      { version: 2, alias: {} },
    );
    const b = new Buzones(ruta, () => T0);
    const j = leerArchivo(ruta);
    for (const id of ['corta', 'rara', 'vacia']) {
      expect(b.pendientes(id).epoca).toMatch(/^[A-Za-z0-9_-]{11}$/);
      expect(j.buzones[id]!.epoca).toBe(b.pendientes(id).epoca);
    }
    expect(b.pendientes('buena').epoca).toBe('AAAAAAAAAAA');
  });

  it('sin acusar, los topes cuentan lo entregado y a las 24 h vence', () => {
    let t = T0;
    const b = new Buzones(join(mkdtempSync(join(tmpdir(), 'mg-')), 'b.json'), () => t, { bytesTotal: 100_000 });
    b.crear('a', 'ed25519', 'K');
    b.crear('c', 'ed25519', 'K');
    for (let i = 0; i < TOPES_BUZONES.mensajes; i++) expect(b.dejar('a', 'x'.repeat(1500))).toBe('ok');
    expect(b.pendientes('a').mensajes.length).toBe(TOPES_BUZONES.mensajes);
    // leerlo no hace lugar, ni en el buzon ni en el total
    expect(b.dejar('a', 'x')).toBe('lleno');
    expect(b.dejar('c', 'x'.repeat(60_000))).toBe('lleno-total');
    t += DIA;
    expect(b.pendientes('a').mensajes.length).toBe(TOPES_BUZONES.mensajes);
    t += 1;
    expect(b.pendientes('a').mensajes).toEqual([]);
    expect(b.dejar('c', 'x'.repeat(60_000))).toBe('ok');
    expect(b.dejar('a', 'x')).toBe('ok');
  });
});

describe('el id de antes por HTTP', () => {
  async function levantar(ruta: string) {
    const reloj = { t: T0 };
    for (let intento = 0; ; intento++) {
      const puerto = 20000 + Math.floor(Math.random() * 20000);
      const r = crearRelevo({ datos: ruta, puerto, dirPwa: dirname(ruta), reloj: () => reloj.t });
      try {
        await r.escuchar();
      } catch (e) {
        if (intento >= 5 || (e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
        continue;
      }
      cierres.push(() => r.cerrar());
      // firma sobre la ruta y el cuerpo que se envian, tal cual
      const pedir = async (d: Dueno | null, metodo: string, camino: string, cuerpo = '', query = '', firmaDe = camino) =>
        fetch(`http://127.0.0.1:${puerto}${camino}${query}`, {
          method: metodo,
          ...(cuerpo ? { body: cuerpo } : {}),
          headers: d ? { 'x-santo-firma': await d.firmar(metodo, firmaDe, ++reloj.t, cuerpo) } : {},
        });
      return { pedir, reloj, puerto };
    }
  }

  it('leer, registrar, push y borrar por el id viejo llegan al derivado, con la firma sobre lo que se envio', async () => {
    const { t1, t2, ruta } = await tres();
    const { pedir } = await levantar(ruta);
    const viejo = `/api/buzon/${VIEJO1}`;
    const nuevo = `/api/buzon/${derivado(t1)}`;
    type Lectura = { epoca: string; mensajes: Array<{ n: number }> };

    // registrar: el id viejo en el cuerpo confirma el buzon que ya tiene, no crea otro
    const alta = JSON.stringify({ id: VIEJO1, tipo: 'p256', publica: t1.publica });
    expect((await pedir(t1, 'POST', '/api/buzon', alta)).status).toBe(201);
    expect(Object.keys(leerArchivo(ruta).buzones).length).toBe(3);
    const ajena = JSON.stringify({ id: VIEJO1, tipo: 'p256', publica: t2.publica });
    expect((await pedir(t2, 'POST', '/api/buzon', ajena)).status).toBe(409);

    // leer: lo mismo por los dos ids
    const a = (await (await pedir(t1, 'GET', `${viejo}/mensajes`, '', '?acuse=1')).json()) as Lectura;
    expect(a.mensajes.map((m) => m.n)).toEqual([7, 8]);
    expect(await (await pedir(t1, 'GET', `${nuevo}/mensajes`, '', '?acuse=1')).json()).toEqual(a);
    // la firma es de la ruta enviada: una hecha para el otro id no vale, ni la de otro telefono
    expect((await pedir(t1, 'GET', `${viejo}/mensajes`, '', '?acuse=1', `${nuevo}/mensajes`)).status).toBe(401);
    expect((await pedir(t2, 'GET', `${viejo}/mensajes`, '', '?acuse=1')).status).toBe(401);
    expect((await pedir(t1, 'POST', `${viejo}/acuse`, JSON.stringify({ epoca: a.epoca, hasta: 7 }))).status).toBe(204);

    // dejar por el id viejo despierta a quien espera por el derivado
    await pedir(t1, 'POST', `${nuevo}/acuse`, JSON.stringify({ epoca: a.epoca, hasta: 8 }));
    const espera = pedir(t1, 'GET', `${nuevo}/mensajes`, '', '?espera=10&acuse=1');
    // si algo falla antes de esperarla, el relevo se cierra con ella abierta: que no quede un rechazo sin manejar
    espera.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    expect((await pedir(null, 'POST', `${viejo}/mensajes`, '{"cuerpo":{"t":"x"}}')).status).toBe(202);
    expect(((await (await espera).json()) as Lectura).mensajes.length).toBe(1);
    // una app de antes lee y borra como siempre
    expect(((await (await pedir(t1, 'GET', `${viejo}/mensajes`)).json()) as Lectura).mensajes.length).toBe(1);
    expect(((await (await pedir(t1, 'GET', `${viejo}/mensajes`)).json()) as Lectura).mensajes).toEqual([]);

    expect((await pedir(t1, 'PUT', `${viejo}/push`, JSON.stringify({ suscripcion: suscripcion('otra') }))).status).toBe(204);
    expect(leerArchivo(ruta).buzones[derivado(t1)]!.push).toEqual(suscripcion('otra'));

    expect((await pedir(t1, 'DELETE', viejo)).status).toBe(204);
    const j = leerArchivo(ruta);
    expect(j.buzones[derivado(t1)]).toBeUndefined();
    expect(j.alias).toEqual({ [VIEJO2]: derivado(t2) });
    expect((await pedir(null, 'POST', `${viejo}/mensajes`, '{"cuerpo":{"t":"x"}}')).status).toBe(404);
  });

  it('borrado el buzon, el id viejo ya no lo registra (426), y una firma usada no vale otra vez al registrarlo por el derivado', async () => {
    const { ag, t1, ruta } = await tres();
    const { reloj, puerto, pedir } = await levantar(ruta);
    const firmada = async (metodo: string, camino: string, cuerpo = '') => {
      const firma = await t1.firmar(metodo, camino, ++reloj.t, cuerpo);
      return async () =>
        (await fetch(`http://127.0.0.1:${puerto}${camino}`, { method: metodo, ...(cuerpo ? { body: cuerpo } : {}), headers: { 'x-santo-firma': firma } })).status;
    };
    expect((await pedir(ag, 'PUT', `/api/buzon/${AGENTE}/telefonos`, JSON.stringify({ telefonos: [t1.publica], sesiones: [] }))).status).toBe(204);
    const alta = (id: string) => firmada('POST', '/api/buzon', JSON.stringify({ id, tipo: 'p256', publica: t1.publica, agente: AGENTE }));
    for (const id of [VIEJO1, derivado(t1)]) {
      const camino = `/api/buzon/${id}`;
      const { epoca } = leerArchivo(ruta).buzones[derivado(t1)]!;
      const leer = await firmada('GET', `${camino}/mensajes`);
      const acusar = await firmada('POST', `${camino}/acuse`, JSON.stringify({ epoca, hasta: 0 }));
      const push = await firmada('PUT', `${camino}/push`, JSON.stringify({ suscripcion: suscripcion('otra') }));
      const borrar = await firmada('DELETE', camino);
      // `leer` va sin acuse: el segundo buzon es nuevo y no la acepta, pero su firma queda usada igual
      expect([await acusar(), await leer(), await push(), await borrar()]).toEqual([204, id === VIEJO1 ? 200 : 426, 204, 204]);
      // su agente lo tiene en la lista, y aun asi un buzon nuevo solo nace con el id de su llave
      expect(await (await alta(VIEJO1))()).toBe(426);
      expect(await (await alta(derivado(t1)))()).toBe(201);
      expect([await acusar(), await leer(), await push(), await borrar()]).toEqual([401, 401, 401, 401]);
    }
    expect(Object.keys(leerArchivo(ruta).buzones)).toContain(derivado(t1));
    expect(leerArchivo(ruta).buzones[VIEJO1]).toBeUndefined();
  });

  it('la firma del registro por el id viejo no sirve para recrear el buzon despues de borrarlo', async () => {
    const { t1, ruta } = await tres();
    const { pedir, reloj, puerto } = await levantar(ruta);
    const cuerpo = JSON.stringify({ id: VIEJO1, tipo: 'p256', publica: t1.publica });
    const firma = await t1.firmar('POST', '/api/buzon', ++reloj.t, cuerpo);
    const registrar = () => fetch(`http://127.0.0.1:${puerto}/api/buzon`, { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': firma } });
    expect((await registrar()).status).toBe(201);
    expect((await pedir(t1, 'DELETE', `/api/buzon/${VIEJO1}`)).status).toBe(204);
    expect((await registrar()).status).toBe(426);
    expect(Object.keys(leerArchivo(ruta).buzones).length).toBe(2);
  });
});
