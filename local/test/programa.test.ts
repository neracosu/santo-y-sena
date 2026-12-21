// Fase 4: credenciales de tipo `programa` y la operacion `entregar` del socket del agente.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { Agente, PLAZO_RESPUESTA_MS, type Ejecutores } from '../src/agente.js';
import { abrirConFrase, opcionesArgon, type Entrada } from '../src/boveda.js';
import { pedir, type Pedido, type Respuesta } from '../src/protocolo.js';
import { leerRegistro } from '../src/registro.js';
import type { Rutas } from '../src/config.js';

const FRASE = 'frase de prueba larga';
const VALOR = 'clave-de-programa-inventada-123';
const VALOR_2 = 'clave-rotada-inventada-456';
const SECRETO_HTTP = 'tok-secreto-inventado-98765';
const ENT_HTTP: Entrada = { alias: 'api', tipo: 'http', secreto: SECRETO_HTTP, plantilla: { base: 'https://ejemplo.test/v1', auth: { forma: 'bearer' } } };
const ENT_SQL: Entrada = { alias: 'bd', tipo: 'mysql', secreto: 'clave-mysql-inventada-4321', plantilla: { host: 'localhost', usuario: 'lector', bases: ['tienda'], permiteDump: false } };
const ENT_SSH: Entrada = {
  alias: 'prod', tipo: 'ssh', secreto: '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAinventada\n-----END OPENSSH PRIVATE KEY-----\n',
  plantilla: { host: 'prod.ejemplo.test', puerto: 22, usuario: 'deploy', huellaHost: 'prod.ejemplo.test ssh-ed25519 AAAAhuella' },
};
const programa = (alias: string, secreto = VALOR) => ({ alias, tipo: 'programa', secreto });

let dir: string;
let r: Rutas;
let ahora: number;
let agente: Agente | undefined;

const noUsado = async () => 99;
const ejecutores: Ejecutores = { ssh: noUsado, 'ssh-envoltura': noUsado, mysql: noUsado, mysqldump: noUsado, http: noUsado };

async function arrancar() {
  agente = new Agente({ rutas: r, reloj: () => ahora, ejecutores });
  await agente.escuchar();
}

async function reiniciar() {
  await agente?.cerrar();
  await arrancar();
}

const op = (p: Pedido | Record<string, unknown>): Promise<Respuesta> => pedir(r.socket, p as Pedido);

type Entrega = { ok: true; valor: string } | { ok: false; error: string; mensaje: string };

/** Manda una linea al socket y devuelve la unica linea de la respuesta, tal cual llego. */
function crudo(linea: string): Promise<string> {
  return new Promise((res, rej) => {
    const s = connect(r.socket);
    let t = '';
    s.on('data', (b) => (t += b.toString('utf8')));
    s.once('error', rej);
    s.once('close', () => res(t));
    s.once('connect', () => s.write(linea + '\n'));
  });
}

const entregar = async (alias: unknown): Promise<Entrega> => JSON.parse(await crudo(JSON.stringify({ op: 'entregar', alias }))) as Entrega;
const valorDe = (e: Entrega) => (e.ok ? Buffer.from(e.valor, 'base64').toString('utf8') : undefined);
const registro = () => leerRegistro(r.registro, 100_000);

async function preparar(entradas: Entrada[] = [ENT_HTTP]) {
  expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
  expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
  for (const entrada of entradas) expect((await op({ op: 'agregar', frase: FRASE, entrada })).ok).toBe(true);
}

beforeEach(async () => {
  opcionesArgon.m = 1024;
  dir = mkdtempSync(join(tmpdir(), 'santo-programa-'));
  r = { estado: dir, boveda: join(dir, 'boveda.syb'), registro: join(dir, 'registro.jsonl'), socket: join(dir, 'a.sock'), dispositivo: join(dir, 'dispositivo.json'), telefonos: join(dir, 'telefonos.json'), relevo: 'http://127.0.0.1:9' };
  ahora = Date.parse('2026-12-20T12:00:00.000Z');
  await arrancar();
});

afterEach(async () => {
  await agente?.cerrar();
  agente = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe('agregar una credencial de programa', () => {
  it('con la frase: queda en la caja de programas (no en la boveda) y se entrega en base64', async () => {
    await preparar();
    expect(await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).toEqual({ t: 'respuesta', ok: true });
    const e = await entregar('tienda-db');
    expect(e).toEqual({ ok: true, valor: Buffer.from(VALOR).toString('base64') });
    const { contenido } = await abrirConFrase(r.boveda, FRASE);
    expect(contenido.entradas.map((x) => x.alias)).toEqual(['api']);
    expect(readFileSync(r.boveda).includes(Buffer.from(VALOR))).toBe(false);
    const caja = join(dir, 'programas.syp');
    expect(statSync(caja).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'programas.llave')).mode & 0o777).toBe(0o600);
    expect(readFileSync(caja).includes(Buffer.from(VALOR))).toBe(false);
  });

  it('pide a la persona: sin frase y sin telefono no guarda; con la frase mala tampoco', async () => {
    await preparar();
    const sin = await op({ op: 'agregar', entrada: programa('tienda-db') });
    expect(sin).toMatchObject({ ok: false, motivo: 'sin-telefono' });
    const mala = await op({ op: 'agregar', frase: 'otra frase distinta', entrada: programa('tienda-db') });
    expect(mala).toMatchObject({ ok: false, mensaje: 'La frase no abre la bóveda.' });
    expect(await entregar('tienda-db')).toMatchObject({ ok: false, error: 'no-existe' });
    expect(existsSync(join(dir, 'programas.syp'))).toBe(false);
  });

  it('la frase basta aunque la boveda este bloqueada', async () => {
    await preparar();
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
    expect(valorDe(await entregar('tienda-db'))).toBe(VALOR);
  });

  it('el alias es mas estricto que el de la boveda y no lleva plantilla', async () => {
    await preparar();
    for (const alias of ['Tienda', 'a.b', '-a', 'a'.repeat(65)]) {
      expect(await op({ op: 'agregar', frase: FRASE, entrada: programa(alias) })).toEqual({ t: 'respuesta', ok: false, mensaje: 'Pedido inválido' });
    }
    expect(await op({ op: 'agregar', frase: FRASE, entrada: { ...programa('x'), plantilla: { base: 'https://x.test' } } })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
    expect(await op({ op: 'agregar', frase: FRASE, entrada: programa('x', '') })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
    // el valor: hasta 512 KiB, medidos en bytes (no en caracteres)
    expect(await op({ op: 'agregar', frase: FRASE, entrada: programa('x', 'ñ'.repeat(256 * 1024 + 1)) })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
    expect(await op({ op: 'agregar', frase: FRASE, entrada: programa('x', 'ñ'.repeat(256 * 1024)) })).toEqual({ t: 'respuesta', ok: true });
    expect(await op({ op: 'rotar', frase: FRASE, alias: 'x', secreto: 'a'.repeat(512 * 1024 + 1) })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
    const e = await entregar('x');
    expect(e.ok && Buffer.from(e.valor, 'base64').length).toBe(512 * 1024);
  });

  it('un alias no se repite entre la boveda y la caja de programas, en ningun sentido', async () => {
    await preparar();
    expect(await op({ op: 'agregar', frase: FRASE, entrada: programa('api') })).toMatchObject({ ok: false, mensaje: 'Ya existe una credencial con el alias «api». Quítala primero con: santo quitar api' });
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
    expect(await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db', 'otro-valor') })).toMatchObject({ ok: false, mensaje: 'Ya existe una credencial con el alias «tienda-db». Quítala primero con: santo quitar tienda-db' });
    expect(await op({ op: 'agregar', frase: FRASE, entrada: { ...ENT_HTTP, alias: 'tienda-db' } })).toMatchObject({ ok: false, mensaje: 'Ya existe una credencial con el alias «tienda-db». Quítala primero con: santo quitar tienda-db' });
    expect(valorDe(await entregar('tienda-db'))).toBe(VALOR);
  });
});

describe('entregar', () => {
  it('no-existe es identico para un alias que no existe y para uno de otro tipo (ssh, mysql, http), abierta o bloqueada', async () => {
    await preparar([ENT_HTTP, ENT_SQL, ENT_SSH]);
    const forma = (alias: string) => ({ ok: false, error: 'no-existe', mensaje: `No hay ninguna credencial de programa con el alias «${alias}».` });
    for (const alias of ['api', 'bd', 'prod', 'nadie']) expect(await entregar(alias)).toEqual(forma(alias));
    // lo unico que cambia entre uno que no existe y uno de otro tipo es el alias que mando quien pide
    const linea = async (alias: string) => (await crudo(JSON.stringify({ op: 'entregar', alias }))).replaceAll(alias, '<alias>');
    expect(await linea('api')).toBe(await linea('nadie'));
    expect(await linea('prod')).toBe(await linea('nadie'));
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    for (const alias of ['api', 'bd', 'prod', 'nadie']) expect(await entregar(alias)).toEqual(forma(alias));
  });

  it('los tipos de siempre no se revelan por entregar: ninguna respuesta lleva sus secretos', async () => {
    await preparar([ENT_HTTP, ENT_SQL, ENT_SSH]);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api' })).ok).toBe(true);
    const todo: string[] = [];
    for (const alias of ['api', 'bd', 'prod']) todo.push(await crudo(JSON.stringify({ op: 'entregar', alias })));
    // ni con campos de mas, ni pidiendo otro tipo
    todo.push(await crudo(JSON.stringify({ op: 'entregar', alias: 'api', tipo: 'http', uso: 'http' })));
    const junto = todo.join('\n');
    for (const e of [ENT_HTTP, ENT_SQL, ENT_SSH]) {
      expect(junto).not.toContain(e.secreto);
      expect(junto).not.toContain(Buffer.from(e.secreto).toString('base64'));
      expect(junto).not.toContain(Buffer.from(e.secreto).toString('base64').slice(0, 16));
    }
    expect(junto).not.toContain('"valor"');
  });

  it('una credencial de programa no sirve para usar ni para permitir', async () => {
    await preparar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
    expect(await op({ op: 'permitir', frase: FRASE, alias: 'tienda-db' })).toMatchObject({ ok: false });
    const u = await op({ op: 'usar', alias: 'tienda-db', uso: 'http', args: ['GET', '/'], origen: 'cli' });
    expect(u).toMatchObject({ ok: false });
    expect(JSON.stringify(u)).not.toContain(VALOR);
  });

  it('un alias con forma invalida responde no-existe; un pedido mal formado, Pedido invalido', async () => {
    await preparar();
    expect(await entregar('Con Mayusculas')).toMatchObject({ ok: false, error: 'no-existe' });
    expect(await entregar('../x')).toMatchObject({ ok: false, error: 'no-existe' });
    expect(JSON.parse(await crudo(JSON.stringify({ op: 'entregar', alias: 7 })))).toEqual({ t: 'respuesta', ok: false, mensaje: 'Pedido inválido' });
    expect(JSON.parse(await crudo(JSON.stringify({ op: 'entregar' })))).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
  });

  it('se entrega sin persona delante: tras reiniciar, con la boveda bloqueada', async () => {
    await preparar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
    await reiniciar();
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: false } });
    expect(valorDe(await entregar('tienda-db'))).toBe(VALOR);
    // y entregar no abre ni mantiene abierta la boveda
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: false } });
  });

  it('sin boveda creada y sin caja: no-existe', async () => {
    expect(await entregar('tienda-db')).toMatchObject({ ok: false, error: 'no-existe' });
  });

  it('archivo de la caja danado: no-disponible, el agente sigue vivo y no deja agregar encima', async () => {
    await preparar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
    const caja = join(dir, 'programas.syp');
    const b = readFileSync(caja);
    b[b.length - 1] = b[b.length - 1]! ^ 1;
    writeFileSync(caja, b);
    await reiniciar();
    expect(await entregar('tienda-db')).toEqual({ ok: false, error: 'no-disponible', mensaje: 'La caja de programas no se pudo abrir.' });
    expect(await entregar('nadie')).toMatchObject({ ok: false, error: 'no-disponible' });
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ ok: true, datos: { programasDisponible: false } });
    const r2 = await op({ op: 'agregar', frase: FRASE, entrada: programa('otra') });
    expect(r2).toMatchObject({ ok: false });
    expect((r2 as { mensaje: string }).mensaje).toContain('caja de programas');
    expect(readFileSync(caja).equals(b)).toBe(true);
    // lo demas sigue funcionando
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    expect((await op({ op: 'lista' })).ok).toBe(true);
  });

  it('con la caja no disponible no se agrega nada a la boveda: no se puede comprobar que el alias no sea de programa', async () => {
    await preparar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
    const caja = join(dir, 'programas.syp');
    const b = readFileSync(caja);
    b[b.length - 1] = b[b.length - 1]! ^ 1;
    writeFileSync(caja, b);
    await reiniciar();
    const mensaje = 'La caja de programas no está disponible; no se puede comprobar el alias. No se guardó nada; revisa los archivos programas.syp y programas.llave en la carpeta de estado del agente.';
    // el mismo alias que ya es de programa (antes entraba a la boveda) y uno cualquiera
    expect(await op({ op: 'agregar', frase: FRASE, entrada: { ...ENT_HTTP, alias: 'tienda-db' } })).toEqual({ t: 'respuesta', ok: false, mensaje });
    expect(await op({ op: 'agregar', frase: FRASE, entrada: ENT_SQL })).toEqual({ t: 'respuesta', ok: false, mensaje });
    const { contenido } = await abrirConFrase(r.boveda, FRASE);
    expect(contenido.entradas.map((x) => x.alias)).toEqual(['api']);
    // con la caja arreglada, vuelve a dejar
    b[b.length - 1] = b[b.length - 1]! ^ 1;
    writeFileSync(caja, b);
    await reiniciar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: ENT_SQL })).ok).toBe(true);
    expect(await op({ op: 'agregar', frase: FRASE, entrada: { ...ENT_HTTP, alias: 'tienda-db' } })).toMatchObject({ ok: false, mensaje: 'Ya existe una credencial con el alias «tienda-db». Quítala primero con: santo quitar tienda-db' });
  });

  it('un cliente que pide y no lee no retiene la respuesta: a los 5 s el agente corta la conexion', async () => {
    expect(PLAZO_RESPUESTA_MS).toBe(5000);
    await preparar();
    const grande = 'x'.repeat(512 * 1024);
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('grande', grande) })).ok).toBe(true);
    const completa = JSON.stringify({ ok: true, valor: Buffer.from(grande).toString('base64') }) + '\n';
    const s = connect(r.socket);
    s.on('error', () => {});
    s.pause();
    await new Promise<void>((res) => s.once('connect', () => res()));
    s.write(JSON.stringify({ op: 'entregar', alias: 'grande' }) + '\n');
    // no lee nada durante mas que el plazo
    await new Promise((res) => setTimeout(res, PLAZO_RESPUESTA_MS + 1500));
    let recibido = 0;
    const cerrado = new Promise<void>((res) => s.once('close', () => res()));
    s.on('data', (d: Buffer) => (recibido += d.length));
    s.resume();
    await cerrado;
    // solo llego lo que cabia en el bufer del sistema: la respuesta quedo cortada
    expect(recibido).toBeLessThan(completa.length);
    // y un cliente que si lee recibe el valor entero
    const e = await entregar('grande');
    expect(e.ok && Buffer.from(e.valor, 'base64').length).toBe(512 * 1024);
  }, 30_000);

  it('no hay tope de entregas: un sitio PHP pide en cada peticion web y no se queda sin clave', async () => {
    await preparar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
    for (let i = 0; i < 700; i++) {
      const e = await entregar('tienda-db');
      if (!e.ok) throw new Error(`fallo la entrega ${i + 1}: ${e.error}`);
    }
    expect(valorDe(await entregar('tienda-db'))).toBe(VALOR);
  }, 60_000);

  it('las entregas se agregan en el registro: la primera de cada alias y minuto al momento, y un resumen con las demas', async () => {
    await preparar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('otra') })).ok).toBe(true);
    const t0 = ahora;
    const deEntregas = () => registro().filter((f) => f.uso === 'entregar');
    const base = { uso: 'entregar', destino: '-', codigo: null, origen: 'socket', resultado: 'ok' };
    await entregar('tienda-db');
    // la primera queda anotada al momento, con la forma de siempre (sin `veces`)
    expect(deEntregas()).toEqual([{ hora: new Date(t0).toISOString(), alias: 'tienda-db', ...base }]);
    for (let i = 0; i < 40; i++) {
      ahora += 1000;
      await entregar('tienda-db');
    }
    await entregar('otra');
    // mientras dura el minuto no se escribe una linea por entrega
    expect(deEntregas().map((f) => f.alias)).toEqual(['tienda-db', 'otra']);
    // al cerrar el minuto, la entrega siguiente abre otro y deja el resumen del anterior, con la hora de su ultima entrega
    ahora = t0 + 60_000;
    await entregar('tienda-db');
    expect(deEntregas()).toEqual([
      { hora: new Date(t0).toISOString(), alias: 'tienda-db', ...base },
      { hora: new Date(t0 + 40_000).toISOString(), alias: 'otra', ...base },
      { hora: new Date(t0 + 40_000).toISOString(), alias: 'tienda-db', ...base, veces: 40 },
      { hora: new Date(t0 + 60_000).toISOString(), alias: 'tienda-db', ...base },
    ]);
    // un alias con una sola entrega en su minuto no deja resumen
    ahora = t0 + 200_000;
    await entregar('otra');
    expect(deEntregas().filter((f) => f.alias === 'otra').length).toBe(2);
    expect(deEntregas().some((f) => f.alias === 'otra' && f.veces !== undefined)).toBe(false);
  });

  it('`registro` y el cierre del agente escriben lo que este contado, para que no se pierda', async () => {
    await preparar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
    for (let i = 0; i < 5; i++) await entregar('tienda-db');
    const veces = () => registro().filter((f) => f.uso === 'entregar' && f.alias === 'tienda-db').map((f) => f.veces ?? 1);
    expect(veces()).toEqual([1]);
    // quien mira el registro ve la cuenta al dia
    const rr = (await op({ op: 'registro', ultimos: 2 })) as { datos: Array<{ uso: string; veces?: number }> };
    expect(rr.datos.map((f) => [f.uso, f.veces])).toEqual([['entregar', undefined], ['entregar', 4]]);
    // las del mismo minuto que siguen se cuentan aparte: nada se cuenta dos veces
    for (let i = 0; i < 3; i++) await entregar('tienda-db');
    await reiniciar();
    expect(veces()).toEqual([1, 4, 3]);
    // tras un arranque, la primera entrega vuelve a anotarse al momento
    await entregar('tienda-db');
    expect(veces()).toEqual([1, 4, 3, 1]);
  });

  it('quitar una credencial deja anotado lo que tenia contado', async () => {
    await preparar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
    for (let i = 0; i < 3; i++) await entregar('tienda-db');
    expect((await op({ op: 'quitar', frase: FRASE, alias: 'tienda-db' })).ok).toBe(true);
    const filas = registro().filter((f) => f.alias === 'tienda-db' && (f.uso === 'entregar' || f.uso === 'quitar'));
    expect(filas.map((f) => [f.uso, f.veces])).toEqual([['entregar', undefined], ['entregar', 2], ['quitar', undefined]]);
  });

  it('cada entrega queda en el registro, sin el valor', async () => {
    await preparar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
    await entregar('tienda-db');
    await entregar('nadie');
    const filas = registro().filter((f) => f.uso === 'entregar');
    expect(filas).toEqual([
      { hora: new Date(ahora).toISOString(), alias: 'tienda-db', uso: 'entregar', destino: '-', codigo: null, origen: 'socket', resultado: 'ok' },
      { hora: new Date(ahora).toISOString(), alias: 'nadie', uso: 'entregar', destino: 'no-existe', codigo: null, origen: 'socket', resultado: 'rechazado' },
    ]);
    const texto = readFileSync(r.registro, 'utf8');
    expect(texto).not.toContain(VALOR);
    expect(texto).not.toContain(Buffer.from(VALOR).toString('base64'));
    // y `registro` (lo que muestra santo registro) las trae
    const rr = (await op({ op: 'registro', ultimos: 2 })) as { datos: Array<{ uso: string }> };
    expect(rr.datos.map((f) => f.uso)).toEqual(['entregar', 'entregar']);
  });

  it('los rechazos anotados tienen tope: un programa que insiste no llena el registro', async () => {
    await preparar();
    for (let i = 0; i < 80; i++) await entregar('nadie');
    expect(registro().filter((f) => f.uso === 'entregar').length).toBe(60);
    ahora += 60_000;
    await entregar('nadie');
    expect(registro().filter((f) => f.uso === 'entregar').length).toBe(61);
  });
});

describe('pausar, reanudar, rotar y quitar', () => {
  beforeEach(async () => {
    await preparar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
  });

  it('pausar no pide frase y corta las entregas; reanudar pide la frase', async () => {
    expect(await op({ op: 'pausar', alias: 'tienda-db' })).toEqual({ t: 'respuesta', ok: true });
    expect(await entregar('tienda-db')).toEqual({ ok: false, error: 'pausada', mensaje: 'La credencial «tienda-db» está pausada.' });
    // la pausa sobrevive a un reinicio
    await reiniciar();
    expect(await entregar('tienda-db')).toMatchObject({ ok: false, error: 'pausada' });
    expect(await op({ op: 'reanudar', alias: 'tienda-db' })).toEqual({ t: 'respuesta', ok: false, mensaje: 'Pedido inválido' });
    expect(await op({ op: 'reanudar', frase: 'otra frase distinta', alias: 'tienda-db' })).toMatchObject({ ok: false, mensaje: 'La frase no abre la bóveda.' });
    expect(await entregar('tienda-db')).toMatchObject({ ok: false, error: 'pausada' });
    ahora += 1000;
    expect(await op({ op: 'reanudar', frase: FRASE, alias: 'tienda-db' })).toEqual({ t: 'respuesta', ok: true });
    expect(valorDe(await entregar('tienda-db'))).toBe(VALOR);
    expect(registro().filter((f) => f.uso === 'pausar' || f.uso === 'reanudar').map((f) => [f.uso, f.alias, f.resultado])).toEqual([
      ['pausar', 'tienda-db', 'ok'],
      ['reanudar', 'tienda-db', 'ok'],
    ]);
  });

  it('pausar y reanudar un alias que no es de programa: no existe', async () => {
    const m = 'No hay ninguna credencial de programa con el alias «api».';
    expect(await op({ op: 'pausar', alias: 'api' })).toEqual({ t: 'respuesta', ok: false, mensaje: m });
    expect(await op({ op: 'reanudar', frase: FRASE, alias: 'api' })).toEqual({ t: 'respuesta', ok: false, mensaje: m });
    expect(await op({ op: 'rotar', frase: FRASE, alias: 'api', secreto: 'x' })).toEqual({ t: 'respuesta', ok: false, mensaje: m });
    // y la credencial http sigue intacta
    const { contenido } = await abrirConFrase(r.boveda, FRASE);
    expect(contenido.entradas).toEqual([ENT_HTTP]);
  });

  it('rotar pide a la persona y los programas reciben el valor nuevo en su siguiente peticion', async () => {
    expect(await op({ op: 'rotar', alias: 'tienda-db', secreto: VALOR_2 })).toMatchObject({ ok: false, motivo: 'sin-telefono' });
    expect(await op({ op: 'rotar', frase: 'otra frase distinta', alias: 'tienda-db', secreto: VALOR_2 })).toMatchObject({ ok: false });
    expect(valorDe(await entregar('tienda-db'))).toBe(VALOR);
    ahora += 1000;
    expect(await op({ op: 'rotar', frase: FRASE, alias: 'tienda-db', secreto: VALOR_2 })).toEqual({ t: 'respuesta', ok: true });
    expect(valorDe(await entregar('tienda-db'))).toBe(VALOR_2);
    await reiniciar();
    expect(valorDe(await entregar('tienda-db'))).toBe(VALOR_2);
    expect(readFileSync(r.registro, 'utf8')).not.toContain(VALOR_2);
  });

  it('rotar no quita la pausa', async () => {
    expect((await op({ op: 'pausar', alias: 'tienda-db' })).ok).toBe(true);
    expect((await op({ op: 'rotar', frase: FRASE, alias: 'tienda-db', secreto: VALOR_2 })).ok).toBe(true);
    expect(await entregar('tienda-db')).toMatchObject({ ok: false, error: 'pausada' });
  });

  it('quitar (con la frase, como siempre) la borra de la caja', async () => {
    expect(await op({ op: 'quitar', frase: 'otra frase distinta', alias: 'tienda-db' })).toMatchObject({ ok: false });
    expect(valorDe(await entregar('tienda-db'))).toBe(VALOR);
    ahora += 1000;
    expect(await op({ op: 'quitar', frase: FRASE, alias: 'tienda-db' })).toEqual({ t: 'respuesta', ok: true });
    expect(await entregar('tienda-db')).toMatchObject({ ok: false, error: 'no-existe' });
    await reiniciar();
    expect(await entregar('tienda-db')).toMatchObject({ ok: false, error: 'no-existe' });
    // quitar una de la boveda sigue igual
    expect((await op({ op: 'quitar', frase: FRASE, alias: 'api' })).ok).toBe(true);
  });
});

describe('lista y estado', () => {
  it('lista las muestra como programa y dice si estan pausadas; nunca el valor', async () => {
    await preparar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('otra') })).ok).toBe(true);
    expect((await op({ op: 'pausar', alias: 'otra' })).ok).toBe(true);
    const l = await op({ op: 'lista' });
    expect(l).toEqual({
      t: 'respuesta',
      ok: true,
      datos: [
        { alias: 'api', tipo: 'http', destino: 'https://ejemplo.test/v1', vence: null, politica: null },
        { alias: 'tienda-db', tipo: 'programa', destino: 'programas de este usuario', vence: null, pausada: false, politica: null },
        { alias: 'otra', tipo: 'programa', destino: 'programas de este usuario', vence: null, pausada: true, politica: null },
      ],
    });
    expect(JSON.stringify(l)).not.toContain(VALOR);
    // con la boveda bloqueada lista sigue sin decir nada (tampoco los alias de programa)
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    expect((await op({ op: 'lista' })).ok).toBe(false);
  });

  it('estado dice si la caja de programas esta disponible, sin nombrar alias', async () => {
    await preparar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa('tienda-db') })).ok).toBe(true);
    const e = await op({ op: 'estado' });
    expect(e as unknown).toMatchObject({ ok: true, datos: { programasDisponible: true, programas: 1 } });
    expect(JSON.stringify(e)).not.toContain('tienda-db');
    expect((await op({ op: 'quitar', frase: FRASE, alias: 'tienda-db' })).ok).toBe(true);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { programas: 0 } });
  });
});
