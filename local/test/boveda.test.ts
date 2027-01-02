import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync, readdirSync, existsSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  crearBoveda,
  abrirConFrase,
  abrirConTelefono,
  guardarConDk,
  abrirConDk,
  agregarRanuraTel,
  quitarRanuraTel,
  ranuras,
  ErrorFrase,
  opcionesArgon,
  type Contenido,
} from '../src/boveda.js';
import { rutas } from '../src/config.js';
import { cifrar, concatenar } from '@santo-y-sena/nucleo/primitivas';
import type { Politica } from '@santo-y-sena/nucleo/politica';

const FRASE = 'frase de prueba larga';
const SECRETO = 'tok-secreto-inventado-98765';
// la boveda v1 fija se hizo con el codigo de la 1a (commit 6960f86), m = 1024
const FIJO_V1 = join(import.meta.dirname, 'fijos', 'boveda-v1.syb');
const FRASE_V1 = 'frase de la boveda v1 fija';
const SECRETO_V1 = 'tok-fijo-v1-inventado-55555';
let dir: string;
let ruta: string;

function contenido(secreto = SECRETO): Contenido {
  return {
    entradas: [
      { alias: 'api', tipo: 'http', secreto, plantilla: { base: 'https://ejemplo.test/v1', auth: { forma: 'bearer' } } },
    ],
    // al abrir, lo ausente queda como lista vacia
    personas: [],
    sistemas: [],
  };
}

const kTel = () => new Uint8Array(randomBytes(32));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'boveda-'));
  ruta = join(dir, 'boveda.syb');
  opcionesArgon.m = 1024;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('personas y sistemas en la boveda', () => {
  const persona = {
    id: 'AAAAAAAAAAA', nombre: 'Ana', credId: 'Y3JlZA', spki: 'c3BraQ', contador: 0,
    sistemas: ['panel'], horario: null, maxMinutos: null, creada: '2026-12-17T00:00:00.000Z',
  };

  it('una boveda sin personas ni sistemas abre con listas vacias', async () => {
    await crearBoveda(ruta, FRASE);
    const a = await abrirConFrase(ruta, FRASE);
    expect(a.contenido.personas).toEqual([]);
    expect(a.contenido.sistemas).toEqual([]);
  });

  it('al guardar una credencial conserva las personas que tenia', async () => {
    await crearBoveda(ruta, FRASE);
    const a = await abrirConFrase(ruta, FRASE);
    await guardarConDk(ruta, a.dk, { entradas: [], personas: [persona] });
    const b = await abrirConFrase(ruta, FRASE);
    b.contenido.entradas.push(contenido().entradas[0]!);
    await guardarConDk(ruta, b.dk, b.contenido);
    const c = await abrirConFrase(ruta, FRASE);
    expect(c.contenido.personas).toEqual([persona]);
    expect(c.contenido.entradas).toHaveLength(1);
  });
});

describe('boveda v2', () => {
  it('crea en v2, abre con la frase y guarda con DK', async () => {
    await crearBoveda(ruta, FRASE);
    expect(readFileSync(ruta).subarray(0, 5).toString()).toBe('SYSB2');
    const a = await abrirConFrase(ruta, FRASE);
    expect(a.contenido.entradas).toEqual([]);
    expect(a.migrada).toBe(false);
    expect(a.dk.length).toBe(32);
    await guardarConDk(ruta, a.dk, contenido());
    const b = await abrirConFrase(ruta, FRASE);
    expect(b.contenido).toEqual(contenido());
    expect(Buffer.from(b.dk).equals(Buffer.from(a.dk))).toBe(true);
    expect(await ranuras(ruta)).toEqual([{ tipo: 'frase' }]);
  });

  it('formato: cabecera, ranura frase de 72 bytes y contenido', async () => {
    await crearBoveda(ruta, FRASE);
    const b = readFileSync(ruta);
    expect(b[5]).toBe(1); // una ranura
    expect(b[6]).toBe(1); // tipo frase
    expect(b.readUInt32BE(7)).toBe(1024);
    expect(b.readUInt32BE(11)).toBe(3);
    expect(b[15]).toBe(1);
    // cabecera 5+1+1+4+4+1+16 = 32; ranura 24+48; nonce 24; contenido {"entradas":[]} 15 + 16
    expect(b.length).toBe(32 + 72 + 24 + 15 + 16);
  });

  it('crear falla si existe', async () => {
    await crearBoveda(ruta, FRASE);
    await expect(crearBoveda(ruta, FRASE)).rejects.toThrow();
  });

  it('frase mala lanza ErrorFrase', async () => {
    await crearBoveda(ruta, FRASE);
    await expect(abrirConFrase(ruta, 'otra frase distinta')).rejects.toBeInstanceOf(ErrorFrase);
  });

  it('archivo con permisos 600', async () => {
    await crearBoveda(ruta, FRASE);
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await guardarConDk(ruta, dk, contenido());
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
  });

  it('guardar deja .bak con la version anterior y sin temporales', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await guardarConDk(ruta, dk, contenido('primero-1234'));
    await guardarConDk(ruta, dk, contenido('segundo-5678'));
    expect(statSync(ruta + '.bak').mode & 0o777).toBe(0o600);
    expect((await abrirConFrase(ruta + '.bak', FRASE)).contenido.entradas[0]?.secreto).toBe('primero-1234');
    expect((await abrirConFrase(ruta, FRASE)).contenido.entradas[0]?.secreto).toBe('segundo-5678');
    expect(readdirSync(dir).sort()).toEqual(['boveda.syb', 'boveda.syb.bak']);
  });

  it('guardar con una DK que no es la de la boveda falla y no toca el archivo', async () => {
    await crearBoveda(ruta, FRASE);
    const antes = readFileSync(ruta);
    await expect(guardarConDk(ruta, kTel(), contenido())).rejects.toBeInstanceOf(ErrorFrase);
    expect(readFileSync(ruta).equals(antes)).toBe(true);
  });

  it('migra una v1 de la 1a: abre con la frase, queda en SYSB2 y deja el v1 como .bak', async () => {
    copyFileSync(FIJO_V1, ruta);
    const v1 = readFileSync(ruta);
    expect(v1.subarray(0, 5).toString()).toBe('SYSB1');
    const a = await abrirConFrase(ruta, FRASE_V1);
    expect(a.migrada).toBe(true);
    expect(a.contenido.entradas[0]?.secreto).toBe(SECRETO_V1);
    expect(readFileSync(ruta).subarray(0, 5).toString()).toBe('SYSB2');
    expect(readFileSync(ruta + '.bak').equals(v1)).toBe(true);
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    expect(statSync(ruta + '.bak').mode & 0o777).toBe(0o600);
    const b = await abrirConFrase(ruta, FRASE_V1);
    expect(b.migrada).toBe(false);
    expect(b.contenido).toEqual(a.contenido);
    expect(Buffer.from(b.dk).equals(Buffer.from(a.dk))).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(['boveda.syb', 'boveda.syb.bak']);
  });

  it('una v1 con frase mala no se migra ni se toca', async () => {
    copyFileSync(FIJO_V1, ruta);
    await expect(abrirConFrase(ruta, 'otra frase distinta')).rejects.toBeInstanceOf(ErrorFrase);
    expect(readFileSync(ruta).equals(readFileSync(FIJO_V1))).toBe(true);
    expect(existsSync(ruta + '.bak')).toBe(false);
  });

  it('ranura tel: agregar y abrir con K_tel; K_tel mala o id ajeno lanza ErrorFrase', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await guardarConDk(ruta, dk, contenido());
    const k = kTel();
    await agregarRanuraTel(ruta, dk, 'a', k);
    expect(await ranuras(ruta)).toEqual([{ tipo: 'frase' }, { tipo: 'tel', id: 'a' }]);
    const t = await abrirConTelefono(ruta, 'a', k);
    expect(t.contenido).toEqual(contenido());
    expect(Buffer.from(t.dk).equals(Buffer.from(dk))).toBe(true);
    await expect(abrirConTelefono(ruta, 'a', kTel())).rejects.toBeInstanceOf(ErrorFrase);
    await expect(abrirConTelefono(ruta, 'b', k)).rejects.toBeInstanceOf(ErrorFrase);
    expect((await abrirConFrase(ruta, FRASE)).contenido).toEqual(contenido());
  });

  it('agregar una ranura no cambia los bytes de las demas', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await agregarRanuraTel(ruta, dk, 'a', kTel());
    const antes = readFileSync(ruta);
    await agregarRanuraTel(ruta, dk, 'b-2', kTel());
    const despues = readFileSync(ruta);
    // cabecera antes: 32 + (1+1+1) = 35; ranuras en 35..35+144; despues la cabecera crece 1+1+3
    const ranurasAntes = antes.subarray(35, 35 + 144);
    const ranurasDespues = despues.subarray(40, 40 + 144);
    expect(ranurasDespues.equals(ranurasAntes)).toBe(true);
  });

  it('quitar la ranura tel deja abrir con la frase y no con K_tel', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await guardarConDk(ruta, dk, contenido());
    const ka = kTel();
    const kb = kTel();
    await agregarRanuraTel(ruta, dk, 'a', ka);
    await agregarRanuraTel(ruta, dk, 'b', kb);
    await quitarRanuraTel(ruta, dk, 'a');
    expect(await ranuras(ruta)).toEqual([{ tipo: 'frase' }, { tipo: 'tel', id: 'b' }]);
    await expect(abrirConTelefono(ruta, 'a', ka)).rejects.toBeInstanceOf(ErrorFrase);
    expect((await abrirConTelefono(ruta, 'b', kb)).contenido).toEqual(contenido());
    expect((await abrirConFrase(ruta, FRASE)).contenido).toEqual(contenido());
    await expect(quitarRanuraTel(ruta, dk, 'a')).rejects.toThrow();
  });

  it('rechaza id repetido, id invalido y mas de 8 ranuras', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await agregarRanuraTel(ruta, dk, 'a', kTel());
    await expect(agregarRanuraTel(ruta, dk, 'a', kTel())).rejects.toThrow();
    await expect(agregarRanuraTel(ruta, dk, 'con espacio', kTel())).rejects.toThrow();
    await expect(agregarRanuraTel(ruta, dk, '', kTel())).rejects.toThrow();
    await expect(agregarRanuraTel(ruta, dk, 'x'.repeat(33), kTel())).rejects.toThrow();
    await expect(agregarRanuraTel(ruta, dk, 'corta', new Uint8Array(16))).rejects.toThrow();
    for (let i = 0; i < 6; i++) await agregarRanuraTel(ruta, dk, `t${i}`, kTel());
    expect((await ranuras(ruta)).length).toBe(8);
    await expect(agregarRanuraTel(ruta, dk, 'nueve', kTel())).rejects.toThrow();
  });

  it('agregar o quitar ranura con una DK ajena falla y no toca el archivo', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await agregarRanuraTel(ruta, dk, 'a', kTel());
    const antes = readFileSync(ruta);
    await expect(agregarRanuraTel(ruta, kTel(), 'b', kTel())).rejects.toBeInstanceOf(ErrorFrase);
    await expect(quitarRanuraTel(ruta, kTel(), 'a')).rejects.toBeInstanceOf(ErrorFrase);
    expect(readFileSync(ruta).equals(antes)).toBe(true);
  });

  it('cambiar un byte de la lista de ranuras impide abrir', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    const k = kTel();
    await agregarRanuraTel(ruta, dk, 'ab', k);
    const bueno = readFileSync(ruta);
    // cabecera: SYSB2(5) n(1) frase(1+4+4+1+16) tel(1+1+2) -> el id empieza en 34
    for (const pos of [5, 6, 7, 15, 16, 31, 32, 33, 34, 35]) {
      const b = Buffer.from(bueno);
      b[pos] = (b[pos] ?? 0) ^ 1;
      writeFileSync(ruta, b);
      await expect(abrirConFrase(ruta, FRASE), `byte ${pos}`).rejects.toBeInstanceOf(ErrorFrase);
      await expect(abrirConTelefono(ruta, 'ab', k), `byte ${pos}`).rejects.toBeInstanceOf(ErrorFrase);
    }
    // un byte de mas o de menos tampoco
    writeFileSync(ruta, Buffer.concat([bueno, Buffer.from([0])]));
    await expect(abrirConFrase(ruta, FRASE)).rejects.toBeInstanceOf(ErrorFrase);
    writeFileSync(ruta, bueno.subarray(0, 60));
    await expect(abrirConFrase(ruta, FRASE)).rejects.toBeInstanceOf(ErrorFrase);
  });

  it('rechaza archivos con dos ranuras frase o tipo desconocido', async () => {
    await crearBoveda(ruta, FRASE);
    const b = readFileSync(ruta);
    const t = Buffer.from(b);
    t[6] = 3; // tipo desconocido
    writeFileSync(ruta, t);
    await expect(abrirConFrase(ruta, FRASE)).rejects.toBeInstanceOf(ErrorFrase);
    await expect(ranuras(ruta)).rejects.toBeInstanceOf(ErrorFrase);
    // sin ranura frase: una sola ranura tel
    const s = Buffer.concat([Buffer.from('SYSB2'), Buffer.from([1, 2, 1, 0x61]), Buffer.alloc(72 + 24 + 30)]);
    writeFileSync(ruta, s);
    await expect(ranuras(ruta)).rejects.toBeInstanceOf(ErrorFrase);
    // dos ranuras frase
    const cab = b.subarray(6, 32);
    const d = Buffer.concat([Buffer.from('SYSB2'), Buffer.from([2]), cab, cab, Buffer.alloc(144 + 24 + 30)]);
    writeFileSync(ruta, d);
    await expect(ranuras(ruta)).rejects.toBeInstanceOf(ErrorFrase);
  });

  it('ningun secreto, DK ni K_tel en claro en los bytes', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await guardarConDk(ruta, dk, contenido());
    const k = kTel();
    await agregarRanuraTel(ruta, dk, 'a', k);
    for (const f of [ruta, ruta + '.bak']) {
      const b = readFileSync(f);
      expect(b.includes(Buffer.from(SECRETO))).toBe(false);
      expect(b.includes(Buffer.from(dk))).toBe(false);
      expect(b.includes(Buffer.from(k))).toBe(false);
      expect(b.includes(Buffer.from(FRASE))).toBe(false);
    }
  });

  it('guardar con DK conserva las ranuras', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    const k = kTel();
    await agregarRanuraTel(ruta, dk, 'a', k);
    await guardarConDk(ruta, dk, contenido());
    expect(await ranuras(ruta)).toEqual([{ tipo: 'frase' }, { tipo: 'tel', id: 'a' }]);
    expect((await abrirConTelefono(ruta, 'a', k)).contenido).toEqual(contenido());
  });
});

describe('config', () => {
  it('rutas por defecto y por entorno', () => {
    const e = { ...process.env };
    delete process.env.SANTO_ESTADO;
    delete process.env.SANTO_SOCKET;
    delete process.env.SANTO_RELEVO;
    delete process.env.SANTO_SOCKET_PUERTA;
    expect(rutas()).toEqual({
      estado: '/var/lib/santo',
      boveda: '/var/lib/santo/boveda.syb',
      registro: '/var/lib/santo/registro.jsonl',
      socket: '/run/santo/agente.sock',
      dispositivo: '/var/lib/santo/dispositivo.json',
      telefonos: '/var/lib/santo/telefonos.json',
      relevo: 'http://127.0.0.1:3050',
      socketPuerta: '/run/santo/puerta.sock',
      firmaPuerta: '/var/lib/santo/firma-puerta.json',
      cortadas: '/var/lib/santo/cortadas.json',
      programas: '/var/lib/santo/programas.syp',
      llaveProgramas: '/var/lib/santo/programas.llave',
      horarios: '/var/lib/santo/horarios.json',
      alta: '/var/lib/santo/alta.codigo',
    });
    process.env.SANTO_ESTADO = '/x';
    process.env.SANTO_SOCKET = '/y/s.sock';
    expect(rutas()).toMatchObject({ estado: '/x', boveda: '/x/boveda.syb', socket: '/y/s.sock', socketPuerta: '/y/puerta.sock', cortadas: '/x/cortadas.json' });
    process.env = e;
  });
});

describe('vectores de la boveda v2 (protocolo/vectores-v1.json)', () => {
  const v = (
    JSON.parse(readFileSync(new URL('../../protocolo/vectores-v1.json', import.meta.url), 'utf8')) as {
      aprobacion_local: { boveda_v2: Record<string, unknown> };
    }
  ).aprobacion_local.boveda_v2;
  const deHex = (h: unknown) => Uint8Array.from(Buffer.from(h as string, 'hex'));

  it('el archivo del vector abre con la frase y con K_tel, y da la DK y el contenido', async () => {
    const d = mkdtempSync(join(tmpdir(), 'santo-vec-'));
    const ruta = join(d, 'boveda.syb');
    writeFileSync(ruta, deHex(v.archivo), { mode: 0o600 });
    const conFrase = await abrirConFrase(ruta, v.frase as string);
    expect(conFrase.migrada).toBe(false);
    expect(Buffer.from(conFrase.dk).toString('hex')).toBe(v.dk);
    expect(conFrase.contenido).toEqual({ personas: [], sistemas: [], ...JSON.parse(v.contenido as string) });
    const conTel = await abrirConTelefono(ruta, v.idTel as string, deHex(v.k_tel));
    expect(Buffer.from(conTel.dk).toString('hex')).toBe(v.dk);
    expect(await ranuras(ruta)).toEqual([{ tipo: 'frase' }, { tipo: 'tel', id: v.idTel }]);
    rmSync(d, { recursive: true, force: true });
  });
});

describe('politica por credencial dentro de la boveda (SYSB3)', () => {
  const magia = () => readFileSync(ruta).subarray(0, 5).toString('latin1');
  const conPolitica = (politica?: Politica): Contenido => ({
    entradas: [
      { alias: 'db', tipo: 'mysql', secreto: SECRETO, plantilla: { socket: '/x', usuario: 'u', bases: ['b'], permiteDump: false }, ...(politica ? { politica } : {}) },
    ],
    personas: [],
    sistemas: [],
  });
  // cifra a mano un contenido arbitrario con la DK, conservando la cabecera de una boveda de una sola ranura
  function sellarAMano(dk: Uint8Array, plano: unknown): void {
    const b = new Uint8Array(readFileSync(ruta));
    const cab = b.slice(0, 6 + 26);
    const sellos = b.slice(cab.length, cab.length + 72);
    const { nonce, cifrado } = cifrar(dk, new TextEncoder().encode(JSON.stringify(plano)), cab);
    writeFileSync(ruta, concatenar(cab, sellos, nonce, cifrado));
  }

  it('con politica escribe SYSB3 y la devuelve igual con la frase y con la DK', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    const c = conPolitica({ tope: 30 });
    await guardarConDk(ruta, dk, c);
    expect(magia()).toBe('SYSB3');
    expect((await abrirConFrase(ruta, FRASE)).contenido).toEqual(c);
    expect(await abrirConDk(ruta, dk)).toEqual(c);
  });

  it('quitar la politica vuelve a SYSB2', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await guardarConDk(ruta, dk, conPolitica({ siempre: true }));
    expect(magia()).toBe('SYSB3');
    await guardarConDk(ruta, dk, conPolitica());
    expect(magia()).toBe('SYSB2');
  });

  it('una politica vacia se guarda como ausente (SYSB2)', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await guardarConDk(ruta, dk, conPolitica({}));
    expect(magia()).toBe('SYSB2');
    expect((await abrirConDk(ruta, dk)).entradas[0]).not.toHaveProperty('politica');
  });

  it('una boveda sin politicas se escribe y abre como siempre (SYSB2)', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await guardarConDk(ruta, dk, contenido());
    expect(magia()).toBe('SYSB2');
    expect((await abrirConFrase(ruta, FRASE)).contenido).toEqual(contenido());
  });

  it('una politica invalida cifrada a mano hace invalida la boveda entera', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await guardarConDk(ruta, dk, conPolitica({ tope: 30 }));
    sellarAMano(dk, conPolitica({ tope: 0 }));
    await expect(abrirConFrase(ruta, FRASE)).rejects.toThrow(/inv/i);
    await expect(abrirConDk(ruta, dk)).rejects.toThrow(/inv/i);
  });

  it('una politica en una entrada web hace invalida la boveda', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await guardarConDk(ruta, dk, conPolitica({ tope: 30 }));
    sellarAMano(dk, {
      entradas: [{ alias: 'w', tipo: 'web', secreto: '{}', plantilla: { inicio: 'https://x.test', usuario: 'u' }, politica: { tope: 5 } }],
      personas: [],
      sistemas: [],
    });
    await expect(abrirConFrase(ruta, FRASE)).rejects.toThrow(/inv/i);
  });

  it('la magia va autenticada: cambiar SYSB3 por SYSB2 (o al reves) en una boveda sellada impide abrirla', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    const k = kTel();
    await agregarRanuraTel(ruta, dk, 'tel1', k);
    for (const [politica, de, a] of [[{ tope: 30 }, 'SYSB3', 'SYSB2'], [undefined, 'SYSB2', 'SYSB3']] as const) {
      await guardarConDk(ruta, dk, conPolitica(politica));
      expect(magia()).toBe(de);
      const original = readFileSync(ruta);
      const cambiado = Buffer.from(original);
      cambiado.write(a, 0, 'latin1');
      writeFileSync(ruta, cambiado);
      expect(magia()).toBe(a);
      await expect(abrirConFrase(ruta, FRASE)).rejects.toThrow();
      await expect(abrirConDk(ruta, dk)).rejects.toThrow();
      await expect(abrirConTelefono(ruta, 'tel1', k)).rejects.toThrow();
      // con los bytes de antes vuelve a abrir: lo que falla es la magia cambiada
      writeFileSync(ruta, original);
      expect((await abrirConDk(ruta, dk)).entradas).toHaveLength(1);
    }
  });

  it('el .bak y las ranuras de telefono se conservan al pasar de v2 a v3', async () => {
    await crearBoveda(ruta, FRASE);
    const { dk } = await abrirConFrase(ruta, FRASE);
    await guardarConDk(ruta, dk, conPolitica());
    const k = kTel();
    await agregarRanuraTel(ruta, dk, 'tel1', k);
    await guardarConDk(ruta, dk, conPolitica({ horario: { dias: [1, 2], desde: '08:00', hasta: '18:00' } }));
    expect(magia()).toBe('SYSB3');
    expect(existsSync(ruta + '.bak')).toBe(true);
    expect(readFileSync(ruta + '.bak').subarray(0, 5).toString('latin1')).toBe('SYSB2');
    expect(await ranuras(ruta)).toEqual([{ tipo: 'frase' }, { tipo: 'tel', id: 'tel1' }]);
    const t = await abrirConTelefono(ruta, 'tel1', k);
    expect(t.contenido.entradas[0]).toHaveProperty('politica');
    // agregar otra ranura sobre v3 conserva la magia
    await agregarRanuraTel(ruta, dk, 'tel2', kTel());
    expect(magia()).toBe('SYSB3');
    await abrirConTelefono(ruta, 'tel1', k);
  });
});
