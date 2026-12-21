import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Agente, type Ejecutores, type FlujoUso } from '../src/agente.js';
import { opcionesArgon, type Entrada } from '../src/boveda.js';
import { pedir } from '../src/protocolo.js';
import { PassThrough } from 'node:stream';
import { crearServidorMcp, rutaPaquete } from '../src/mcp.js';
import { fileURLToPath } from 'node:url';
import { principal } from '../src/cli.js';

const FRASE = 'frase de prueba larga';
const SEC_HTTP = 'tok-secreto-mcp-inventado-111';
const SEC_SQL = 'clave-sql-mcp-inventada-222';
const SEC_SSH = 'clave-ssh-mcp-inventada-333';
const DESCRIPCION =
  'Usa credenciales por alias sin ver su valor. Si falta permiso, pídeselo a la persona con el comando que indica la respuesta. Nivel Blindado: las claves viven en otro usuario del sistema. Mientras un permiso esté vigente, cualquier programa que corra como este usuario puede usarlo. Las credenciales pueden tener un horario y un tope de usos por hora; si un uso se rechaza por eso, avisa a la persona y no lo reintentes.';

const ENTRADAS: Entrada[] = [
  { alias: 'api', tipo: 'http', secreto: SEC_HTTP, plantilla: { base: 'https://ejemplo.test/v1', auth: { forma: 'bearer' } } },
  { alias: 'bd', tipo: 'mysql', secreto: SEC_SQL, plantilla: { host: 'localhost', puerto: 3306, usuario: 'lector', bases: ['tienda'], permiteDump: false } },
  {
    alias: 'prod',
    tipo: 'ssh',
    secreto: SEC_SSH,
    plantilla: { host: 'prod.ejemplo.test', puerto: 22, usuario: 'deploy', huellaHost: 'prod.ejemplo.test ssh-ed25519 AAAAhuella' },
  },
];

const dec = new TextDecoder();
const enc = new TextEncoder();
let dir: string;
let agente: Agente | undefined;
// reloj del agente: el de verdad, salvo que una prueba lo fije
let relojFijo: number | undefined;
let cliente: Client | undefined;
let llamadas: { uso: string; args: string[]; entrada: string }[] = [];
let ejecutorHttp: (e: Entrada, a: string[], f: FlujoUso) => Promise<number>;
let ejecutorSsh: (e: Entrada, a: string[], f: FlujoUso) => Promise<number>;
const todo: string[] = [];

async function leerEntrada(f: FlujoUso): Promise<string> {
  const p: Uint8Array[] = [];
  for await (const t of f.entrada) p.push(t);
  return dec.decode(Buffer.concat(p));
}

function ejecutores(): Ejecutores {
  const grabar = (uso: string) => async (_e: Entrada, a: string[], f: FlujoUso) => {
    const entrada = await leerEntrada(f);
    llamadas.push({ uso, args: a, entrada });
    f.salida(enc.encode(`${uso}-ok`));
    return 0;
  };
  return {
    http: (e, a, f) => ejecutorHttp(e, a, f),
    ssh: (e, a, f) => ejecutorSsh(e, a, f),
    mysql: grabar('mysql'),
    mysqldump: grabar('mysqldump'),
    'ssh-envoltura': grabar('ssh-envoltura'),
  };
}

const abrir = (): Promise<Client> => conectar();
async function conectar(): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const servidor = crearServidorMcp(join(dir, 'a.sock'));
  await servidor.connect(a);
  const c = new Client({ name: 'prueba', version: '1.0.0' });
  await c.connect(b);
  cliente = c;
  return c;
}

type Res = { content: { type: string; text: string }[]; isError?: boolean };
async function llamar(nombre: string, args: Record<string, unknown>): Promise<{ texto: string; error: boolean }> {
  const r = (await cliente!.callTool({ name: nombre, arguments: args })) as Res;
  const texto = r.content.map((c) => c.text).join('\n');
  todo.push(texto);
  return { texto, error: r.isError === true };
}

async function permitir(alias: string) {
  expect((await pedir(join(dir, 'a.sock'), { op: 'permitir', frase: FRASE, alias })).ok).toBe(true);
}

beforeEach(async () => {
  opcionesArgon.m = 1024;
  dir = mkdtempSync(join(tmpdir(), 'santo-mcp-'));
  llamadas = [];
  relojFijo = undefined;
  ejecutorHttp = async (_e, _a, f) => {
    f.salida(enc.encode('HTTP 200\ncuerpo-http'));
    return 0;
  };
  ejecutorSsh = async (_e, a, f) => {
    const entrada = await leerEntrada(f);
    llamadas.push({ uso: 'ssh', args: a, entrada });
    f.salida(enc.encode('ssh-ok'));
    return 0;
  };
  agente = new Agente({
    rutas: { estado: dir, boveda: join(dir, 'boveda.syb'), registro: join(dir, 'registro.jsonl'), socket: join(dir, 'a.sock'), dispositivo: join(dir, 'dispositivo.json'), telefonos: join(dir, 'telefonos.json'), relevo: 'http://127.0.0.1:9' },
    ejecutores: ejecutores(),
    reloj: () => relojFijo ?? Date.now(),
  });
  await agente.escuchar();
  const s = join(dir, 'a.sock');
  expect((await pedir(s, { op: 'iniciar', frase: FRASE })).ok).toBe(true);
  expect((await pedir(s, { op: 'desbloquear', frase: FRASE })).ok).toBe(true);
  for (const entrada of ENTRADAS) expect((await pedir(s, { op: 'agregar', frase: FRASE, entrada })).ok).toBe(true);
  await abrir();
});

afterEach(async () => {
  await cliente?.close();
  cliente = undefined;
  await agente?.cerrar();
  agente = undefined;
  rmSync(dir, { recursive: true, force: true });
  for (const t of todo) for (const s of [SEC_HTTP, SEC_SQL, SEC_SSH, FRASE]) expect(t).not.toContain(s);
  todo.length = 0;
});

describe('servidor mcp', () => {
  it('se llama santo, trae la version del paquete y la descripcion exacta', () => {
    const v = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
    expect(cliente!.getServerVersion()).toMatchObject({ name: 'santo', version: v });
    expect(cliente!.getInstructions()).toBe(DESCRIPCION);
  });

  it('politica: la descripcion avisa del horario y el tope, y ninguna herramienta cambia politicas', async () => {
    const d = cliente!.getInstructions()!;
    expect(d).toContain('Las credenciales pueden tener un horario y un tope de usos por hora');
    expect(d).toContain('avisa a la persona y no lo reintentes');
    for (const t of (await cliente!.listTools()).tools) expect(t.name).not.toMatch(/politica|horario|tope/);
  });

  it('politica: un uso fuera de horario le devuelve a la IA el texto del agente, con la hora del servidor, y no corre nada', async () => {
    // domingo 20-dic-2026 a mediodia (hora local): fuera de lunes a viernes sea cual sea la zona
    relojFijo = new Date(2026, 11, 20, 12, 0, 0).getTime();
    const s = join(dir, 'a.sock');
    const horario = { dias: [1, 2, 3, 4, 5], desde: '08:00', hasta: '18:00' };
    expect((await pedir(s, { op: 'politica', alias: 'api', cambio: { horario }, frase: FRASE })).ok).toBe(true);
    await permitir('api');
    let corrio = false;
    ejecutorHttp = async () => {
      corrio = true;
      return 0;
    };
    const r = await llamar('http', { alias: 'api', metodo: 'GET', ruta: '/v1/x' });
    expect(r.error).toBe(true);
    expect(r.texto).toContain('hora del servidor');
    expect(corrio).toBe(false);
  });

  it('ofrece las cuatro herramientas', async () => {
    const l = await cliente!.listTools();
    expect(l.tools.map((t) => t.name).sort()).toEqual(['generar_mysql', 'http', 'lista', 'mysql', 'ssh']);
    const http = l.tools.find((t) => t.name === 'http')!;
    expect(http.description).toContain('ruta completa');
    expect(http.description).toContain('prefijo base');
  });

  it('no ofrece agregar, emparejar, desbloquear ni nada de la boveda o los telefonos', async () => {
    const nombres = (await cliente!.listTools()).tools.map((t) => t.name);
    for (const n of nombres) expect(n).not.toMatch(/agregar|emparejar|desbloquear|permitir|dispositivos|olvidar|quitar/);
  });

  it('lista no contiene secretos y muestra alias y destino', async () => {
    const r = await llamar('lista', {});
    expect(r.error).toBe(false);
    for (const a of ['api', 'bd', 'prod']) expect(r.texto).toContain(a);
    expect(r.texto).toContain('ejemplo.test');
  });

  it('http devuelve codigo y cuerpo, con origen mcp en el registro', async () => {
    await permitir('api');
    const r = await llamar('http', { alias: 'api', metodo: 'GET', ruta: '/v1/x' });
    expect(r.error).toBe(false);
    expect(r.texto).toContain('código: 0');
    expect(r.texto).toContain('--- salida ---');
    expect(r.texto).toContain('HTTP 200');
    expect(r.texto).toContain('cuerpo-http');
    expect(readFileSync(join(dir, 'registro.jsonl'), 'utf8')).toContain('"origen":"mcp"');
  });

  it('http arma los argumentos: metodo, ruta, cuerpo por entrada y cabeceras', async () => {
    await permitir('api');
    let visto: { a: string[]; entrada: string } | undefined;
    ejecutorHttp = async (_e, a, f) => {
      visto = { a, entrada: await leerEntrada(f) };
      return 0;
    };
    const r = await llamar('http', { alias: 'api', metodo: 'POST', ruta: '/v1/y', cuerpo: '{"a":1}', cabeceras: { 'X-A': '1', 'X-B': '2' } });
    expect(r.error).toBe(false);
    expect(visto).toEqual({ a: ['POST', '/v1/y', '--cuerpo', '-', '--cabecera', 'X-A:1', '--cabecera', 'X-B:2'], entrada: '{"a":1}' });
  });

  it('ssh manda el comando como un solo argumento y entrada vacia', async () => {
    await permitir('prod');
    const r = await llamar('ssh', { alias: 'prod', comando: 'ls -la /tmp' });
    expect(r.texto).toContain('ssh-ok');
    expect(llamadas).toEqual([{ uso: 'ssh', args: ['ls -la /tmp'], entrada: '' }]);
  });

  it('mysql manda opciones y base como argumentos y el sql como entrada', async () => {
    await permitir('bd');
    const r = await llamar('mysql', { alias: 'bd', sql: 'select 1', base: 'tienda', opciones: ['--batch'] });
    expect(r.texto).toContain('mysql-ok');
    expect(llamadas).toEqual([{ uso: 'mysql', args: ['--batch', 'tienda'], entrada: 'select 1' }]);
    await llamar('mysql', { alias: 'bd', sql: 'select 2' });
    expect(llamadas[1]).toEqual({ uso: 'mysql', args: [], entrada: 'select 2' });
  });

  it('salida de 200 KB llega cortada en 100 KB con el aviso', async () => {
    await permitir('api');
    ejecutorHttp = async (_e, _a, f) => {
      for (let i = 0; i < 200; i++) f.salida(enc.encode('x'.repeat(1024)));
      return 0;
    };
    const r = await llamar('http', { alias: 'api', metodo: 'GET', ruta: '/grande' });
    expect(r.texto).toContain('[salida cortada en 100 KB]');
    expect(r.texto).toContain('código: 0');
    expect(r.texto.length).toBeLessThan(102_400 + 500);
    expect(r.texto.length).toBeGreaterThan(100_000);
  });

  it('el tope cuenta salida y errores juntos', async () => {
    await permitir('api');
    ejecutorHttp = async (_e, _a, f) => {
      for (let i = 0; i < 60; i++) f.salida(enc.encode('o'.repeat(1024)));
      for (let i = 0; i < 60; i++) f.error(enc.encode('e'.repeat(1024)));
      return 0;
    };
    const r = await llamar('http', { alias: 'api', metodo: 'GET', ruta: '/g' });
    expect(r.texto).toContain('[salida cortada en 100 KB]');
    expect(r.texto.length).toBeLessThan(102_400 + 500);
  });

  it('tiempo_s: 1 sobre un ejecutor de 3 s corta, avisa y devuelve codigo distinto de 0', async () => {
    await permitir('api');
    let abortado = false;
    ejecutorHttp = (_e, _a, f) =>
      new Promise<number>((res) => {
        f.senal.addEventListener('abort', () => {
          abortado = true;
          res(143);
        });
        setTimeout(() => res(0), 3000);
      });
    const t0 = Date.now();
    const r = await llamar('http', { alias: 'api', metodo: 'GET', ruta: '/lento', tiempo_s: 1 });
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(r.texto).toContain('[tiempo agotado tras 1 s]');
    expect(r.texto).toContain('código: 124');
    expect(r.error).toBe(true);
    await new Promise((r2) => setTimeout(r2, 100));
    expect(abortado).toBe(true);
  });

  it('tiempo_s: 601 es un error de validacion', async () => {
    await permitir('api');
    const r = await llamar('http', { alias: 'api', metodo: 'GET', ruta: '/x', tiempo_s: 601 });
    expect(r.error).toBe(true);
    expect(r.texto.toLowerCase()).toMatch(/tiempo_s|too big|600/);
  });

  it('sin permiso devuelve el mensaje exacto del agente como error', async () => {
    const r = await llamar('http', { alias: 'api', metodo: 'GET', ruta: '/x' });
    expect(r.error).toBe(true);
    expect(r.texto).toContain('Falta permiso para «api». Pídele a la persona que corra en su terminal: santo permitir api 2h');
  });

  it('un codigo distinto de 0 se informa y marca error', async () => {
    await permitir('api');
    ejecutorHttp = async (_e, _a, f) => {
      f.error(enc.encode('mal'));
      return 3;
    };
    const r = await llamar('http', { alias: 'api', metodo: 'GET', ruta: '/x' });
    expect(r.texto).toContain('código: 3');
    expect(r.texto).toContain('--- errores ---');
    expect(r.texto).toContain('mal');
    expect(r.error).toBe(true);
  });

  it('el agente tacha el secreto que devuelva el servidor', async () => {
    await permitir('api');
    ejecutorHttp = async (_e, _a, f) => {
      f.salida(enc.encode(`eco ${SEC_HTTP}`));
      return 0;
    };
    const r = await llamar('http', { alias: 'api', metodo: 'GET', ruta: '/x' });
    expect(r.texto).toContain('****');
  });

  it('sin agente avisa con un error legible', async () => {
    await agente!.cerrar();
    agente = undefined;
    const r = await llamar('lista', {});
    expect(r.error).toBe(true);
    expect(r.texto).toContain('santo');
  });

  it('santo mcp habla MCP por la entrada y salida estandar y termina al cerrar la entrada', async () => {
    process.env.SANTO_SOCKET = join(dir, 'a.sock');
    const entrada = new PassThrough();
    const salida = new PassThrough();
    const error = new PassThrough();
    const fin = principal(['mcp'], { entrada, salida, error } as never);
    const recibido = new Promise<string>((res) => salida.once('data', (d: Buffer) => res(d.toString('utf8'))));
    entrada.write(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n',
    );
    const r = JSON.parse(await recibido) as { result: { serverInfo: { name: string } } };
    expect(r.result.serverInfo.name).toBe('santo');
    entrada.end();
    expect(await fin).toBe(0);
  });
});

describe('version del paquete', () => {
  const paquete = fileURLToPath(new URL('../package.json', import.meta.url));
  it('desde dist/mcp.js (compilado) apunta a local/package.json', () => {
    expect(fileURLToPath(rutaPaquete(new URL('../dist/mcp.js', import.meta.url)))).toBe(paquete);
  });
  it('desde src/mcp.ts (fuente) apunta al mismo archivo', () => {
    expect(fileURLToPath(rutaPaquete(new URL('../src/mcp.ts', import.meta.url)))).toBe(paquete);
    expect(fileURLToPath(rutaPaquete())).toBe(paquete);
  });
});
