// Fase 4 en la linea de comandos y en el MCP: agregar programa, rotar, pausar, reanudar, lista. Nada imprime el valor.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Agente, type Ejecutores } from '../src/agente.js';
import { opcionesArgon } from '../src/boveda.js';
import { principal, type Io } from '../src/cli.js';
import { AYUDA } from '../src/cli/ayuda.js';
import { AVISO_PROGRAMA } from '../src/cli/programa.js';
import { crearServidorMcp } from '../src/mcp.js';

const FRASE = 'frase de prueba larga';
const VALOR = 'clave-de-programa-inventada-123';
const VALOR_2 = 'clave-rotada-inventada-456';

let dir: string;
let agente: Agente | undefined;
const impreso: string[] = [];

const noUsado = async () => 99;
const ejecutores: Ejecutores = { ssh: noUsado, 'ssh-envoltura': noUsado, mysql: noUsado, mysqldump: noUsado, http: noUsado };

class Recolector extends Writable {
  trozos: Buffer[] = [];
  override _write(c: Buffer, _e: BufferEncoding, cb: () => void) {
    this.trozos.push(Buffer.from(c));
    cb();
  }
  texto(): string {
    return Buffer.concat(this.trozos).toString('utf8');
  }
}

async function correr(argv: string[], o: { ocultos?: string[]; preguntas?: string[] } = {}) {
  const ocultos = [...(o.ocultos ?? [])];
  const preguntas = [...(o.preguntas ?? [])];
  const hechas: string[] = [];
  const salida = new Recolector();
  const error = new Recolector();
  const io: Io = {
    entrada: Readable.from([]),
    salida,
    error,
    leerOculto: async (p) => {
      hechas.push(`oculto:${p}`);
      const r = ocultos.shift();
      if (r === undefined) throw new Error(`sin respuesta oculta para: ${p}`);
      return r;
    },
    preguntar: async (p) => {
      // lo que ya se imprimio cuando llega la pregunta: para comprobar el orden
      hechas.push(`pregunta:${p}`);
      hechas.push(`visto:${salida.texto()}`);
      const r = preguntas.shift();
      if (r === undefined) throw new Error(`sin respuesta para: ${p}`);
      return r;
    },
    escanear: async () => {
      throw new Error('no se esperaba ssh-keyscan');
    },
  };
  const codigo = await principal(argv, io);
  impreso.push(salida.texto(), error.texto(), ...hechas);
  return { codigo, salida: salida.texto(), error: error.texto(), hechas, ocultos, preguntas };
}

function entregar(alias: string): Promise<{ ok: boolean; valor?: string; error?: string }> {
  return new Promise((res, rej) => {
    const s = connect(join(dir, 'a.sock'));
    let t = '';
    s.on('data', (b) => (t += b.toString('utf8')));
    s.once('error', rej);
    s.once('close', () => res(JSON.parse(t)));
    s.once('connect', () => s.write(JSON.stringify({ op: 'entregar', alias }) + '\n'));
  });
}
const valor = async (alias: string) => {
  const e = await entregar(alias);
  return e.valor === undefined ? e.error : Buffer.from(e.valor, 'base64').toString('utf8');
};

async function preparar(): Promise<void> {
  expect((await correr(['iniciar'], { ocultos: [FRASE, FRASE] })).codigo).toBe(0);
  expect((await correr(['desbloquear'], { ocultos: [FRASE] })).codigo).toBe(0);
}

async function agregarPrograma(alias = 'tienda-db') {
  const r = await correr(['agregar', 'programa', alias], { preguntas: ['s'], ocultos: [VALOR, FRASE] });
  expect(r.error).toBe('');
  expect(r.codigo).toBe(0);
  return r;
}

beforeEach(async () => {
  opcionesArgon.m = 1024;
  dir = mkdtempSync(join(tmpdir(), 'santo-cli-prog-'));
  process.env.SANTO_ESTADO = dir;
  process.env.SANTO_SOCKET = join(dir, 'a.sock');
  agente = new Agente({
    rutas: { estado: dir, boveda: join(dir, 'boveda.syb'), registro: join(dir, 'registro.jsonl'), socket: join(dir, 'a.sock'), dispositivo: join(dir, 'dispositivo.json'), telefonos: join(dir, 'telefonos.json'), relevo: 'http://127.0.0.1:9' },
    ejecutores,
  });
  await agente.escuchar();
});

afterEach(async () => {
  await agente?.cerrar();
  agente = undefined;
  rmSync(dir, { recursive: true, force: true });
  // ningun subcomando imprime el valor (ni en base64) ni la frase, tampoco en las preguntas
  for (const t of impreso) {
    for (const s of [VALOR, VALOR_2, FRASE, Buffer.from(VALOR).toString('base64'), Buffer.from(VALOR_2).toString('base64')]) expect(t).not.toContain(s);
  }
  impreso.length = 0;
});

describe('santo estado sin credenciales de programa', () => {
  it('no dice nada de programas', async () => {
    await preparar();
    expect((await correr(['estado'])).salida).not.toContain('Credenciales de programa');
  });
});

describe('santo agregar programa', () => {
  it('muestra el aviso y pide confirmarlo antes de pedir el valor; con «s» guarda', async () => {
    await preparar();
    const r = await agregarPrograma();
    expect(r.hechas.filter((h) => !h.startsWith('visto:'))).toEqual([
      'pregunta:¿Lo entiendes y quieres seguir? (s/n): ',
      'oculto:Valor de la clave (no se mostrará): ',
      'oculto:Frase de la bóveda: ',
    ]);
    // el aviso ya estaba en pantalla cuando se pregunto
    expect(r.hechas.find((h) => h.startsWith('visto:'))).toContain(AVISO_PROGRAMA);
    expect(r.salida).toContain("Credencial de programa «tienda-db» agregada. Tus programas la piden con Secreto::get('tienda-db')");
    expect(await valor('tienda-db')).toBe(VALOR);
  });

  it('el aviso dice quien puede pedirla y contra que no protege (D2)', () => {
    expect(AVISO_PROGRAMA).toContain('cualquier programa que corra con tu usuario');
    expect(AVISO_PROGRAMA).toContain('la IA');
    expect(AVISO_PROGRAMA).toContain('un sitio comprometido');
    expect(AVISO_PROGRAMA).toContain('no contra código plantado en tu mismo usuario');
    expect(AVISO_PROGRAMA).toContain('ssh, mysql o http');
  });

  it('sin confirmar no pide el valor ni guarda nada', async () => {
    await preparar();
    const r = await correr(['agregar', 'programa', 'tienda-db'], { preguntas: ['n'] });
    expect(r.codigo).toBe(1);
    expect(r.error).toContain('No se agregó nada.');
    expect(r.hechas.some((h) => h.startsWith('oculto:'))).toBe(false);
    expect(await valor('tienda-db')).toBe('no-existe');
  });

  it('--archivo lee el valor del archivo (sin el salto final) y ofrece borrarlo', async () => {
    await preparar();
    const archivo = join(dir, 'clave.txt');
    writeFileSync(archivo, VALOR + '\n');
    const r = await correr(['agregar', 'programa', 'tienda-db', '--archivo', archivo], { preguntas: ['s', 's'], ocultos: [FRASE] });
    expect(r.codigo).toBe(0);
    expect(r.hechas.filter((h) => h.startsWith('oculto:'))).toEqual(['oculto:Frase de la bóveda: ']);
    expect(await valor('tienda-db')).toBe(VALOR);
    expect(existsSync(archivo)).toBe(false);
  });

  it('--archivo con bytes que no son UTF-8 valido: no guarda nada, no borra el archivo y lo dice claro', async () => {
    await preparar();
    const archivo = join(dir, 'clave.bin');
    writeFileSync(archivo, Buffer.from([0x63, 0x6c, 0xff, 0xfe, 0x80, 0x61]));
    const r = await correr(['agregar', 'programa', 'tienda-db', '--archivo', archivo], { preguntas: ['s'] });
    expect(r.codigo).toBe(1);
    expect(r.error).toContain(`El archivo ${archivo} no es texto UTF-8 válido (¿es binario?). Una credencial de programa es texto; si necesitas guardar bytes, conviértelos antes (por ejemplo a base64). No se guardó nada.`);
    expect(r.hechas.some((h) => h.startsWith('oculto:'))).toBe(false);
    expect(await valor('tienda-db')).toBe('no-existe');
    expect(existsSync(archivo)).toBe(true);
    // un UTF-8 valido con caracteres de varios bytes si entra, tal cual
    writeFileSync(archivo, 'cláve-ñ-€\n');
    const b = await correr(['agregar', 'programa', 'tienda-db', '--archivo', archivo], { preguntas: ['s', 'n'], ocultos: [FRASE] });
    expect(b.codigo).toBe(0);
    expect(await valor('tienda-db')).toBe('cláve-ñ-€');
  });

  it('el alias de programa: solo minusculas, numeros, guion y guion bajo', async () => {
    await preparar();
    for (const alias of ['Tienda', 'a.b', '-x']) {
      const r = await correr(['agregar', 'programa', alias]);
      expect(r.codigo).toBe(2);
      expect(r.hechas).toEqual([]);
    }
    expect((await correr(['agregar', 'programa'])).codigo).toBe(2);
    expect((await correr(['agregar', 'programa', 'a', 'b'])).codigo).toBe(2);
  });

  it('un valor vacio no se guarda', async () => {
    await preparar();
    const r = await correr(['agregar', 'programa', 'tienda-db'], { preguntas: ['s'], ocultos: [''] });
    expect(r.codigo).toBe(1);
    expect(await valor('tienda-db')).toBe('no-existe');
  });
});

describe('santo rotar, pausar y reanudar', () => {
  beforeEach(async () => {
    await preparar();
    await agregarPrograma();
  });

  it('rotar pide el valor nuevo sin eco y la frase; los programas reciben el nuevo', async () => {
    const r = await correr(['rotar', 'tienda-db'], { ocultos: [VALOR_2, FRASE] });
    expect(r.error).toBe('');
    expect(r.codigo).toBe(0);
    expect(r.hechas).toEqual(['oculto:Valor nuevo de «tienda-db» (no se mostrará): ', 'oculto:Frase de la bóveda: ']);
    expect(r.salida).toContain('Credencial de programa «tienda-db» rotada. Los programas reciben el valor nuevo en su siguiente petición');
    expect(await valor('tienda-db')).toBe(VALOR_2);
  });

  it('rotar --archivo; rotar un alias que no es de programa falla sin cambiar nada', async () => {
    const archivo = join(dir, 'nueva.txt');
    writeFileSync(archivo, VALOR_2 + '\n');
    const r = await correr(['rotar', 'tienda-db', '--archivo', archivo], { ocultos: [FRASE], preguntas: ['n'] });
    expect(r.codigo).toBe(0);
    expect(await valor('tienda-db')).toBe(VALOR_2);
    expect(existsSync(archivo)).toBe(true);
    // un archivo binario no se guarda corrompido: se rechaza y el valor anterior sigue
    writeFileSync(archivo, Buffer.from([0xc3, 0x28, 0xa0, 0xa1]));
    const bin = await correr(['rotar', 'tienda-db', '--archivo', archivo]);
    expect(bin.codigo).toBe(1);
    expect(bin.error).toContain('no es texto UTF-8 válido');
    expect(bin.hechas).toEqual([]);
    expect(await valor('tienda-db')).toBe(VALOR_2);
    const m = await correr(['rotar', 'no-esta'], { ocultos: ['x', FRASE] });
    expect(m.codigo).toBe(1);
    expect(m.error).toContain('No hay ninguna credencial de programa con el alias «no-esta».');
    expect((await correr(['rotar'])).codigo).toBe(2);
  });

  it('pausar no pide nada; reanudar pide la frase', async () => {
    const p = await correr(['pausar', 'tienda-db']);
    expect(p.codigo).toBe(0);
    expect(p.hechas).toEqual([]);
    expect(p.salida).toContain('Credencial «tienda-db» pausada: ningún programa la recibe hasta que corras: santo reanudar tienda-db');
    expect(await valor('tienda-db')).toBe('pausada');
    const l = await correr(['lista']);
    expect(l.salida).toContain('tienda-db  programa  pausada');
    const re = await correr(['reanudar', 'tienda-db'], { ocultos: [FRASE] });
    expect(re.codigo).toBe(0);
    expect(re.hechas).toEqual(['oculto:Frase de la bóveda: ']);
    expect(re.salida).toContain('Credencial «tienda-db» reanudada.');
    expect(await valor('tienda-db')).toBe(VALOR);
    expect((await correr(['pausar'])).codigo).toBe(2);
    expect((await correr(['reanudar'])).codigo).toBe(2);
    expect((await correr(['pausar', 'no-esta'])).codigo).toBe(1);
  });

  it('lista la muestra como programa, activa, sin valor; quitar la borra; registro muestra las entregas', async () => {
    const l = await correr(['lista']);
    expect(l.salida).toContain('tienda-db  programa  activa');
    expect(l.salida).not.toContain('sin permiso');
    await valor('tienda-db');
    const reg = await correr(['registro']);
    expect(reg.salida).toMatch(/tienda-db {2}entregar {2}-/);
    expect(reg.salida).not.toContain('entregas más');
    // las entregas del mismo minuto salen en una linea de resumen, con su cuenta
    for (let i = 0; i < 4; i++) await valor('tienda-db');
    const reg2 = await correr(['registro']);
    expect(reg2.salida).toMatch(/tienda-db {2}entregar {2}- {2}código - {2}socket {2}ok {2}\(4 entregas más hasta esa hora\)\n/);
    await valor('tienda-db');
    expect((await correr(['registro'])).salida).toContain('(1 entrega más hasta esa hora)');
    const q = await correr(['quitar', 'tienda-db'], { ocultos: [FRASE] });
    expect(q.codigo).toBe(0);
    expect(await valor('tienda-db')).toBe('no-existe');
  });

  it('estado avisa si la caja de programas no se pudo abrir', async () => {
    const e = await correr(['estado']);
    expect(e.salida).not.toContain('caja de programas');
    // el aviso de nivel dice que las claves nunca llegan a este usuario: con credenciales de programa hay que decir la excepcion
    expect(e.salida).toContain('Credenciales de programa: 1. Su valor SÍ se entrega a cualquier programa que corra como este usuario (santo lista las muestra).');
    expect((await correr(['pausar', 'tienda-db'])).codigo).toBe(0);
    expect((await correr(['estado'])).salida).toContain('Credenciales de programa: 1.');
    await agente!.cerrar();
    const caja = join(dir, 'programas.syp');
    const b = readFileSync(caja);
    b[b.length - 1] = b[b.length - 1]! ^ 1;
    writeFileSync(caja, b);
    agente = new Agente({
      rutas: { estado: dir, boveda: join(dir, 'boveda.syb'), registro: join(dir, 'registro.jsonl'), socket: join(dir, 'a.sock'), dispositivo: join(dir, 'dispositivo.json'), telefonos: join(dir, 'telefonos.json'), relevo: 'http://127.0.0.1:9' },
      ejecutores,
    });
    await agente.escuchar();
    expect((await correr(['estado'])).salida).toContain('Aviso: la caja de programas no se pudo abrir; ningún programa recibe su clave.');
  });
});

describe('ayuda', () => {
  it('trae los comandos nuevos y dice quien puede pedir una credencial de programa', () => {
    for (const t of ['santo agregar programa <alias> [--archivo ruta]', 'santo rotar <alias>', 'santo pausar <alias>', 'santo reanudar <alias>']) expect(AYUDA).toContain(t);
    expect(AYUDA).toContain('cualquier programa que corra con tu usuario');
    // ningun comando para ver el valor
    expect(AYUDA).not.toMatch(/santo (entregar|ver|mostrar|revelar)/);
  });

  it('no existe un subcomando que entregue el valor', async () => {
    await preparar();
    await agregarPrograma();
    for (const cmd of ['entregar', 'ver', 'mostrar', 'secreto', 'programa']) {
      const r = await correr([cmd, 'tienda-db']);
      expect(r.codigo).toBe(2);
      expect(r.error).toContain('Comando desconocido');
    }
  });
});

describe('MCP', () => {
  it('no hay herramienta que entregue valores: las de siempre, y con un alias de programa fallan sin el valor', async () => {
    await preparar();
    await agregarPrograma();
    const servidor = crearServidorMcp(join(dir, 'a.sock'));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const cliente = new Client({ name: 'prueba', version: '0' });
    await Promise.all([servidor.connect(a), cliente.connect(b)]);
    try {
      const herramientas = (await cliente.listTools()).tools;
      expect(herramientas.map((t) => t.name).sort()).toEqual(['generar_mysql', 'http', 'lista', 'mysql', 'ssh']);
      for (const t of herramientas) expect(`${t.name} ${t.description ?? ''}`).not.toMatch(/entregar|rotar|reanudar|pausar/);
      const textos: string[] = [];
      const llamar = async (name: string, args: Record<string, unknown>) => {
        const r = (await cliente.callTool({ name, arguments: args })) as { content: Array<{ text?: string }>; isError?: boolean };
        textos.push(JSON.stringify(r));
        return r;
      };
      const l = await llamar('lista', {});
      expect(l.content[0]!.text).toContain('tienda-db  programa  activa');
      expect((await llamar('http', { alias: 'tienda-db', metodo: 'GET', ruta: '/' })).isError).toBe(true);
      expect((await llamar('mysql', { alias: 'tienda-db', sql: 'select 1' })).isError).toBe(true);
      expect((await llamar('ssh', { alias: 'tienda-db', comando: 'true' })).isError).toBe(true);
      impreso.push(...textos);
    } finally {
      await cliente.close();
      await servidor.close();
    }
  });
});
