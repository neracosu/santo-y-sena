// La caja de programas (fase 4): archivo cifrado aparte de la boveda, con su llave en la carpeta de estado.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CajaProgramas, ALIAS_PROGRAMA } from '../src/programas.js';

const VALOR = 'clave-de-programa-inventada-123';
const cod = new TextEncoder();
const dec = new TextDecoder();

let dir: string;
let rutaCaja: string;
let rutaLlave: string;

async function abrir(): Promise<CajaProgramas> {
  const c = new CajaProgramas(rutaCaja, rutaLlave);
  await c.abrir();
  return c;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'santo-programas-'));
  rutaCaja = join(dir, 'programas.syp');
  rutaLlave = join(dir, 'programas.llave');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('caja de programas', () => {
  it('nace vacia, crea su llave de 32 bytes con modo 600 y no escribe la caja hasta que haya algo', async () => {
    const c = await abrir();
    expect(c.disponible).toBe(true);
    expect(c.lista()).toEqual([]);
    expect(statSync(rutaLlave).mode & 0o777).toBe(0o600);
    expect(readFileSync(rutaLlave).length).toBe(32);
    expect(existsSync(rutaCaja)).toBe(false);
  });

  it('agregar guarda cifrado (el valor no aparece en el disco), modo 600 y sin temporales', async () => {
    const c = await abrir();
    expect(await c.agregar('tienda-db', cod.encode(VALOR), 1000)).toBe(true);
    expect(statSync(rutaCaja).mode & 0o777).toBe(0o600);
    const disco = readFileSync(rutaCaja);
    expect(disco.subarray(0, 5).toString()).toBe('SYSP1');
    expect(disco.includes(Buffer.from(VALOR))).toBe(false);
    expect(disco.includes(Buffer.from(Buffer.from(VALOR).toString('base64')))).toBe(false);
    expect(disco.includes(Buffer.from('tienda-db'))).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(['programas.llave', 'programas.syp']);
    expect(dec.decode(c.obtener('tienda-db')!.valor)).toBe(VALOR);
    expect(c.lista()).toEqual([{ alias: 'tienda-db', pausada: false }]);
  });

  it('se vuelve a abrir sola con la llave del disco y conserva valor y pausa', async () => {
    const c = await abrir();
    await c.agregar('tienda-db', cod.encode(VALOR), 1000);
    await c.agregar('otra', cod.encode('x'), 1000);
    expect(await c.pausar('otra', true)).toBe(true);
    const d = await abrir();
    expect(d.disponible).toBe(true);
    expect(dec.decode(d.obtener('tienda-db')!.valor)).toBe(VALOR);
    expect(d.lista()).toEqual([
      { alias: 'tienda-db', pausada: false },
      { alias: 'otra', pausada: true },
    ]);
  });

  it('agregar no pisa un alias que ya existe; rotar cambia el valor; quitar lo borra', async () => {
    const c = await abrir();
    await c.agregar('a', cod.encode('uno'), 1);
    expect(await c.agregar('a', cod.encode('dos'), 2)).toBe(false);
    expect(dec.decode(c.obtener('a')!.valor)).toBe('uno');
    expect(await c.rotar('a', cod.encode('tres'), 3)).toBe(true);
    expect(await c.rotar('no-esta', cod.encode('x'), 3)).toBe(false);
    expect(dec.decode((await abrir()).obtener('a')!.valor)).toBe('tres');
    expect(await c.quitar('a')).toBe(true);
    expect(await c.quitar('a')).toBe(false);
    expect((await abrir()).lista()).toEqual([]);
    expect(await c.pausar('a', true)).toBe(false);
  });

  it('archivo danado: no disponible, no lanza, no se pisa y no deja cambiar nada', async () => {
    const c = await abrir();
    await c.agregar('a', cod.encode('uno'), 1);
    const bueno = readFileSync(rutaCaja);
    const malo = Buffer.from(bueno);
    malo[malo.length - 1] = malo[malo.length - 1]! ^ 1;
    writeFileSync(rutaCaja, malo);
    const d = await abrir();
    expect(d.disponible).toBe(false);
    expect(d.obtener('a')).toBeUndefined();
    expect(d.lista()).toEqual([]);
    await expect(d.agregar('b', cod.encode('x'), 2)).rejects.toThrow();
    expect(readFileSync(rutaCaja).equals(malo)).toBe(true);
    // un archivo que no es una caja
    writeFileSync(rutaCaja, 'basura');
    expect((await abrir()).disponible).toBe(false);
  });

  it('caja sin su llave, o llave de otro largo: no disponible y no se crea una llave nueva encima', async () => {
    const c = await abrir();
    await c.agregar('a', cod.encode('uno'), 1);
    rmSync(rutaLlave);
    const d = await abrir();
    expect(d.disponible).toBe(false);
    expect(existsSync(rutaLlave)).toBe(false);
    writeFileSync(rutaLlave, Buffer.alloc(31), { mode: 0o600 });
    expect((await abrir()).disponible).toBe(false);
  });

  it('la llave recuerda que la caja ya tuvo contenido: si despues falta programas.syp, no disponible en vez de vacia', async () => {
    const c = await abrir();
    // recien creada: 32 bytes, sin marca; sin caja es una caja vacia de verdad
    expect(readFileSync(rutaLlave).length).toBe(32);
    expect((await abrir()).disponible).toBe(true);
    await c.agregar('a', cod.encode('uno'), 1);
    // al guardar por primera vez la llave gana un byte de marca (0x01); los 32 primeros no cambian
    const llave = readFileSync(rutaLlave);
    expect(llave.length).toBe(33);
    expect(llave[32]).toBe(1);
    expect(statSync(rutaLlave).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).sort()).toEqual(['programas.llave', 'programas.syp']);
    const d = await abrir();
    expect(d.disponible).toBe(true);
    expect(dec.decode(d.obtener('a')!.valor)).toBe('uno');
    // quitar la ultima deja el archivo (vacio por dentro): sigue disponible
    await d.quitar('a');
    expect(existsSync(rutaCaja)).toBe(true);
    expect((await abrir()).disponible).toBe(true);
    // se pierde el archivo de la caja (un respaldo a medias, un borrado): no es «vacia»
    rmSync(rutaCaja);
    const e = await abrir();
    expect(e.disponible).toBe(false);
    await expect(e.agregar('b', cod.encode('x'), 2)).rejects.toThrow();
    expect(existsSync(rutaCaja)).toBe(false);
    expect(readFileSync(rutaLlave).equals(llave)).toBe(true);
  });

  it('una llave de 32 bytes de antes (sin marca) con su caja: abre, y queda marcada', async () => {
    const c = await abrir();
    await c.agregar('a', cod.encode('uno'), 1);
    const llave = readFileSync(rutaLlave);
    writeFileSync(rutaLlave, llave.subarray(0, 32), { mode: 0o600 });
    const d = await abrir();
    expect(d.disponible).toBe(true);
    expect(dec.decode(d.obtener('a')!.valor)).toBe('uno');
    expect(readFileSync(rutaLlave).equals(llave)).toBe(true);
    // una marca que no es 0x01, u otro largo: no disponible
    writeFileSync(rutaLlave, Buffer.concat([llave.subarray(0, 32), Buffer.from([2])]), { mode: 0o600 });
    expect((await abrir()).disponible).toBe(false);
    writeFileSync(rutaLlave, Buffer.concat([llave, Buffer.from([1])]), { mode: 0o600 });
    expect((await abrir()).disponible).toBe(false);
  });

  it('el alias de programa: minusculas, digitos, guion y guion bajo; hasta 64', () => {
    for (const a of ['a', 'tienda-db', 'x_1', '0a', 'a'.repeat(64)]) expect(ALIAS_PROGRAMA.test(a)).toBe(true);
    for (const a of ['', 'A', 'a.b', '-a', '_a', 'a b', 'a'.repeat(65), 'ñ', 'a\n']) expect(ALIAS_PROGRAMA.test(a)).toBe(false);
  });
});
