import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, statSync, readFileSync, existsSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { connect } from 'node:net';
import { Agente, type Ejecutores, type FlujoUso } from '../src/agente.js';
import { anotar } from '../src/registro.js';
import { ErrorUso } from '../src/usos/error.js';
import {
  abrirConFrase,
  abrirConTelefono,
  agregarRanuraTel,
  opcionesArgon,
  type Entrada,
  type Contenido,
} from '../src/boveda.js';
import { pedir, abrirUso, lineas, enviar, type Pedido, type Respuesta, type Mensaje, type UsoTipo } from '../src/protocolo.js';

const abrirBoveda = async (ruta: string, frase: string): Promise<Contenido> => (await abrirConFrase(ruta, frase)).contenido;

const FRASE = 'frase de prueba larga';
const SECRETO_HTTP = 'tok-secreto-inventado-98765';
const SECRETO_SQL = 'clave-mysql-inventada-4321';
const SECRETO_SSH = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAinventadaParaPruebas123\n-----END OPENSSH PRIVATE KEY-----\n';
const SECRETOS = [SECRETO_HTTP, SECRETO_SQL, SECRETO_SSH, 'AAAAinventadaParaPruebas123'];
const MIN = 60_000;
const HORA = 60 * MIN;

const ENT_HTTP: Entrada = {
  alias: 'api',
  tipo: 'http',
  secreto: SECRETO_HTTP,
  plantilla: { base: 'https://ejemplo.test/v1', auth: { forma: 'bearer' } },
};
const ENT_SQL: Entrada = {
  alias: 'bd',
  tipo: 'mysql',
  secreto: SECRETO_SQL,
  plantilla: { host: 'localhost', puerto: 3306, usuario: 'lector', bases: ['tienda'], permiteDump: true },
};
const ENT_SQL_SOCK: Entrada = {
  alias: 'bd2',
  tipo: 'mysql',
  secreto: SECRETO_SQL + 'x',
  plantilla: { socket: '/var/lib/mysql/mysql.sock', usuario: 'lector', bases: ['tienda'], permiteDump: false },
};
const ENT_SSH: Entrada = {
  alias: 'prod',
  tipo: 'ssh',
  secreto: SECRETO_SSH,
  plantilla: { host: 'prod.ejemplo.test', puerto: 2222, usuario: 'deploy', huellaHost: 'prod.ejemplo.test ssh-ed25519 AAAAhuella' },
};

const FALTA = (a: string) => `Falta permiso para «${a}». Pídele a la persona que corra en su terminal: santo permitir ${a} 2h`;
const BLOQUEADA = 'La bóveda está bloqueada. Pídele a la persona que corra en su terminal: santo desbloquear';

let dir: string;
let r: import('../src/config.js').Rutas;
let ahora: number;
let agente: Agente | undefined;
let soltar: (() => void) | undefined;
let recibido: { entrada: Entrada; args: string[]; bytes: string } | undefined;
const respuestas: unknown[] = [];

const avanzar = (ms: number) => {
  ahora += ms;
};
const b64 = (s: string) => Buffer.from(s).toString('base64');
const deB64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');

function ejecutores(extra: Partial<Ejecutores> = {}): Ejecutores {
  const noUsado = async () => 99;
  return {
    ssh: noUsado,
    'ssh-envoltura': noUsado,
    mysql: noUsado,
    mysqldump: async (_e, _a, f) => {
      f.salida(new TextEncoder().encode('volcado'));
      return 0;
    },
    http: async (e: Entrada, args: string[], f: FlujoUso) => {
      let bytes = '';
      for await (const t of f.entrada) bytes += Buffer.from(t).toString('utf8');
      recibido = { entrada: e, args, bytes };
      f.salida(new TextEncoder().encode('hola'));
      return 0;
    },
    ...extra,
  };
}

async function arrancar(extra: Partial<Ejecutores> = {}, o: { tachar?: ConstructorParameters<typeof Agente>[0]['tachar'] } = {}) {
  agente = new Agente({ rutas: r, reloj: () => ahora, ejecutores: ejecutores(extra), ...o });
  await agente.escuchar();
}

async function op(p: Pedido | Record<string, unknown>): Promise<Respuesta> {
  const res = await pedir(r.socket, p as Pedido);
  respuestas.push(res);
  return res;
}

type Resultado = { salida: string; error: string; codigo?: number; respuesta?: Respuesta; mensajes: Mensaje[] };

async function usar(
  alias: string,
  o: { uso?: UsoTipo; args?: string[]; entrada?: string; limiteMs?: number } = {},
): Promise<Resultado> {
  const s = await abrirUso(r.socket, {
    op: 'usar',
    alias,
    uso: o.uso ?? 'http',
    args: o.args ?? ['GET', '/x'],
    origen: 'cli',
    ...(o.limiteMs !== undefined ? { limiteMs: o.limiteMs } : {}),
  });
  if (o.entrada !== undefined) enviar(s, { t: 'entrada', d: b64(o.entrada) });
  enviar(s, { t: 'fin-entrada' });
  const res: Resultado = { salida: '', error: '', mensajes: [] };
  try {
    for await (const m of lineas(s)) {
      const msg = m as Mensaje;
      res.mensajes.push(msg);
      respuestas.push(msg);
      if (msg.t === 'salida') res.salida += deB64(msg.d);
      else if (msg.t === 'error') res.error += deB64(msg.d);
      else if (msg.t === 'codigo') {
        res.codigo = msg.n;
        break;
      } else if (msg.t === 'respuesta') {
        res.respuesta = msg;
        break;
      }
    }
  } finally {
    s.destroy();
  }
  return res;
}

async function preparar(entradas: Entrada[] = [ENT_HTTP]) {
  expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
  expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
  for (const entrada of entradas) expect((await op({ op: 'agregar', frase: FRASE, entrada })).ok).toBe(true);
}

function sinSecretos(x: unknown) {
  const texto = JSON.stringify(x);
  for (const s of SECRETOS) {
    expect(texto).not.toContain(s);
    expect(texto).not.toContain(JSON.stringify(s).slice(1, -1));
  }
  expect(texto).not.toContain(FRASE);
}

const pausa = (ms: number) => new Promise((res) => setTimeout(res, ms));

beforeEach(async () => {
  opcionesArgon.m = 1024;
  dir = mkdtempSync(join(tmpdir(), 'santo-agente-'));
  r = { estado: dir, boveda: join(dir, 'boveda.syb'), registro: join(dir, 'registro.jsonl'), socket: join(dir, 'a.sock'), dispositivo: join(dir, 'dispositivo.json'), telefonos: join(dir, 'telefonos.json'), relevo: 'http://127.0.0.1:9' };
  ahora = Date.parse('2026-12-16T12:00:00.000Z');
  recibido = undefined;
  soltar = undefined;
  respuestas.length = 0;
});

afterEach(async () => {
  soltar?.();
  // Ninguna respuesta del agente lleva secretos ni la frase
  sinSecretos(respuestas);
  if (agente) await agente.cerrar();
  agente = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe('socket', () => {
  it('se crea con permisos 0660', async () => {
    await arrancar();
    expect(statSync(r.socket).mode & 0o777).toBe(0o660);
  });

  it('una linea que no es JSON recibe Pedido invalido y el agente sigue vivo', async () => {
    await arrancar();
    const s = connect(r.socket);
    await new Promise((res) => s.once('connect', res));
    s.on('error', () => {});
    s.write('esto no es json\n');
    const it = lineas(s)[Symbol.asyncIterator]();
    expect((await it.next()).value).toEqual({ t: 'respuesta', ok: false, mensaje: 'Pedido inválido' });
    s.destroy();
    expect((await op({ op: 'estado' })).ok).toBe(true);
  });

  it('un pedido con forma rara se rechaza', async () => {
    await arrancar();
    expect(await op({ op: 'volar' })).toEqual({ t: 'respuesta', ok: false, mensaje: 'Pedido inválido' });
    expect(await op({ op: 'permitir', alias: 'api', minutos: 10 })).toEqual({ t: 'respuesta', ok: false, mensaje: 'Pedido inválido' });
  });

  it('un cliente que se cae a mitad no tumba el agente', async () => {
    await arrancar();
    const s = connect(r.socket);
    await new Promise((res) => s.once('connect', res));
    s.write('{"op":"esta');
    s.destroy();
    await pausa(30);
    const s2 = connect(r.socket);
    await new Promise((res) => s2.once('connect', res));
    s2.write('{"op":"estado"}\n');
    s2.destroy();
    await pausa(30);
    expect((await op({ op: 'estado' })).ok).toBe(true);
  });
});

describe('iniciar y desbloquear', () => {
  it('iniciar, desbloquear con frase buena y con frase mala', async () => {
    await arrancar();
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ ok: true, datos: { hayBoveda: false, desbloqueada: false } });
    expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
    expect(existsSync(r.boveda)).toBe(true);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ ok: true, datos: { hayBoveda: true, desbloqueada: false } });

    const mala = await op({ op: 'desbloquear', frase: 'otra frase' });
    expect(mala.ok).toBe(false);
    avanzar(1000); // pasa la demora tras el fallo
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: false } });

    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: true } });
  });

  it('estado dice cuando se creo la boveda (M3) y el registro anota iniciar', async () => {
    await arrancar();
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { creada: null } });
    expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { creada: new Date(ahora).toISOString() } });
    expect(readFileSync(r.registro, 'utf8')).toContain('"uso":"iniciar"');
    // un segundo iniciar no cambia la fecha
    avanzar(HORA);
    expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(false);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { creada: new Date(ahora - HORA).toISOString() } });
  });

  it('iniciar falla si la boveda ya existe', async () => {
    await arrancar();
    expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
    const otra = await op({ op: 'iniciar', frase: 'otra frase bastante larga' });
    expect(otra.ok).toBe(false);
    // la boveda original sigue abriendo con su frase
    await expect(abrirBoveda(r.boveda, FRASE)).resolves.toEqual({ entradas: [], personas: [], sistemas: [] });
  });

  it('iniciar exige una frase de al menos 12 caracteres', async () => {
    await arrancar();
    expect(await op({ op: 'iniciar', frase: 'once-chars!' })).toEqual({
      t: 'respuesta',
      ok: false,
      mensaje: 'La frase debe tener al menos 12 caracteres.',
    });
    expect(existsSync(r.boveda)).toBe(false);
    expect((await op({ op: 'iniciar', frase: 'doce-chars!!' })).ok).toBe(true);
  });

  it('frases malas seguidas frenan con demora creciente; una buena reinicia el contador', async () => {
    await arrancar();
    await preparar();
    const espera = (n: number) => `Demasiados intentos con la frase. Espera ${n} s y vuelve a intentarlo.`;
    expect(await op({ op: 'desbloquear', frase: 'mala uno' })).toMatchObject({ ok: false, mensaje: 'La frase no abre la bóveda.' });
    // dentro del primer segundo: frenado, aunque la frase sea buena y la operacion otra
    expect(await op({ op: 'permitir', frase: FRASE, alias: 'api' })).toEqual({ t: 'respuesta', ok: false, mensaje: espera(1) });
    avanzar(1000);
    expect(await op({ op: 'agregar', frase: 'mala dos', entrada: ENT_SQL })).toMatchObject({ ok: false, mensaje: 'La frase no abre la bóveda.' });
    avanzar(500);
    // tercer intento antes de 2 s
    expect(await op({ op: 'quitar', frase: 'mala tres', alias: 'api' })).toEqual({ t: 'respuesta', ok: false, mensaje: espera(2) });
    avanzar(1500);
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    // contador reiniciado: un fallo nuevo vuelve a 1 s
    expect((await op({ op: 'desbloquear', frase: 'mala cuatro' })).ok).toBe(false);
    expect(await op({ op: 'desbloquear', frase: FRASE })).toEqual({ t: 'respuesta', ok: false, mensaje: espera(1) });
    avanzar(1000);
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    const filas = readFileSync(r.registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(filas).toEqual([
      expect.objectContaining({ alias: '-', uso: 'iniciar', destino: '-', resultado: 'ok', codigo: null }),
      expect.objectContaining({ alias: '-', uso: 'permitir', destino: '-', resultado: 'rechazado', codigo: null }),
      expect.objectContaining({ alias: '-', uso: 'quitar', destino: '-', resultado: 'rechazado', codigo: null }),
      expect.objectContaining({ alias: '-', uso: 'desbloquear', destino: '-', resultado: 'rechazado', codigo: null }),
    ]);
  });

  it('la demora llega como maximo a 300 s', async () => {
    await arrancar();
    await preparar();
    // como tras 12 fallos seguidos: sin el maximo, el que sigue pediria mas de una hora
    await agente!.cerrar();
    writeFileSync(join(dirname(r.boveda), 'intentos-frase.json'), JSON.stringify({ fallos: 12, hasta: ahora - 1 }), { mode: 0o600 });
    await arrancar();
    expect(await op({ op: 'desbloquear', frase: 'mala' })).toMatchObject({ mensaje: 'La frase no abre la bóveda.' });
    expect(await op({ op: 'desbloquear', frase: FRASE })).toMatchObject({
      mensaje: 'Demasiados intentos con la frase. Espera 300 s y vuelve a intentarlo.',
    });
  });

  it('los intentos fallidos se guardan con escritura atomica (600, sin temporales) y sobreviven a un reinicio', async () => {
    await arrancar();
    await preparar();
    expect((await op({ op: 'desbloquear', frase: 'mala uno' })).ok).toBe(false);
    const ruta = join(dirname(r.boveda), 'intentos-frase.json');
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(ruta, 'utf8'))).toEqual({ fallos: 1, hasta: ahora + 1000 });
    expect(readdirSync(dirname(r.boveda)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    // un reinicio del agente no borra el freno
    await agente!.cerrar();
    await arrancar();
    expect(await op({ op: 'desbloquear', frase: FRASE })).toMatchObject({ ok: false, mensaje: expect.stringContaining('Demasiados intentos') });
    avanzar(1000);
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    expect(existsSync(ruta)).toBe(false);
  });

  it('bloquear no pide frase y deja la boveda bloqueada', async () => {
    await arrancar();
    await preparar();
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: false } });
    expect((await op({ op: 'lista' })) as unknown).toEqual({ t: 'respuesta', ok: false, mensaje: BLOQUEADA });
  });
});

describe('estado y la boveda de la puerta', () => {
  it('estado con la boveda abierta no trae personas ni abre la boveda', async () => {
    await arrancar();
    await preparar();
    const personas = vi.spyOn(agente!.autoridadPuerta, 'personas');
    const registros = vi.spyOn(agente!.autoridadPuerta, 'registros');
    const jornada = vi.spyOn(agente!.autoridadPuerta, 'jornada');
    const e = (await op({ op: 'estado' })) as unknown as { datos: { desbloqueada: boolean; puerta: Record<string, unknown> } };
    expect(e.datos.desbloqueada).toBe(true);
    expect(Object.keys(e.datos.puerta).sort()).toEqual(['conectada', 'dominio', 'jornada']);
    expect(personas).not.toHaveBeenCalled();
    expect(registros).not.toHaveBeenCalled();
    expect(jornada).toHaveBeenCalled();
  });
});

describe('permisos y usar', () => {
  it('permitir sin frase o con frase mala se rechaza y no crea permiso', async () => {
    await arrancar();
    await preparar();
    expect((await op({ op: 'permitir', alias: 'api', minutos: 60 })).ok).toBe(false);
    expect((await op({ op: 'permitir', alias: 'api', minutos: 60, frase: '' })).ok).toBe(false);
    expect((await op({ op: 'permitir', alias: 'api', minutos: 60, frase: 'mala' })).ok).toBe(false);
    const l = (await op({ op: 'lista' })) as { datos: { alias: string; vence: string | null }[] };
    expect(l.datos).toEqual([expect.objectContaining({ alias: 'api', vence: null })]);
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: FALTA('api') });
  });

  it('usar sin permiso da el mensaje exacto; con permiso recibe la salida y el codigo', async () => {
    await arrancar();
    await preparar();
    const sin = await usar('api');
    expect(sin.respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: FALTA('api') });
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 60 })).ok).toBe(true);
    const con = await usar('api', { args: ['POST', '/y'], entrada: 'cuerpo de prueba' });
    expect(con.salida).toBe('hola');
    expect(con.codigo).toBe(0);
    expect(recibido?.args).toEqual(['POST', '/y']);
    expect(recibido?.bytes).toBe('cuerpo de prueba');
    // el ejecutor si recibe la entrada completa con su secreto
    expect(recibido?.entrada).toEqual(ENT_HTTP);
  });

  it('usar con la boveda bloqueada da el mensaje exacto', async () => {
    await arrancar();
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: BLOQUEADA });
  });

  it('usar un alias que no existe se rechaza', async () => {
    await arrancar();
    await preparar();
    const res = await usar('nada');
    expect(res.respuesta?.ok).toBe(false);
  });

  it('permitir 720 minutos acepta, 721 rechaza y sin minutos usa 120', async () => {
    await arrancar();
    await preparar([ENT_HTTP, ENT_SQL]);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 721 })).ok).toBe(false);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 0 })).ok).toBe(false);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 1.5 })).ok).toBe(false);
    const doce = await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 720 });
    expect(doce).toMatchObject({ ok: true, datos: { alias: 'api', vence: new Date(ahora + 720 * MIN).toISOString() } });
    const def = await op({ op: 'permitir', frase: FRASE, alias: 'bd' });
    expect(def).toMatchObject({ ok: true, datos: { alias: 'bd', vence: new Date(ahora + 120 * MIN).toISOString() } });
  });

  it('permitir un alias que no existe se rechaza', async () => {
    await arrancar();
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'nada', minutos: 10 })).ok).toBe(false);
  });

  it('el permiso vence a los 120 minutos', async () => {
    await arrancar();
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api' })).ok).toBe(true);
    avanzar(60 * MIN);
    expect((await usar('api')).codigo).toBe(0);
    avanzar(61 * MIN);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: true } });
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: FALTA('api') });
  });

  it('2 h sin uso bloquean la boveda', async () => {
    await arrancar();
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 720 })).ok).toBe(true);
    avanzar(2 * HORA);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: false, permisos: [] } });
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: BLOQUEADA });
  });

  it('8 h desde el desbloqueo bloquean aunque haya uso continuo', async () => {
    await arrancar();
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 720 })).ok).toBe(true);
    for (let i = 0; i < 7; i++) {
      avanzar(HORA);
      expect((await usar('api')).codigo).toBe(0);
    }
    avanzar(HORA);
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: BLOQUEADA });
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: false } });
  });

  // Ruling 14: el permiso es el limite del uso. Un ejecutor que espera hasta que lo aborten.
  function esperarAborto(empezo: () => void, alias: string[] = []) {
    return (e: Entrada, _a: string[], f: FlujoUso) =>
      new Promise<number>((res) => {
        alias.push(e.alias);
        empezo();
        f.senal.addEventListener('abort', () => res(143), { once: true });
      });
  }

  it('al vencer el permiso se aborta el uso en curso; el siguiente se rechaza', async () => {
    let empezo!: () => void;
    const empezado = new Promise<void>((res) => (empezo = res));
    await arrancar({ http: esperarAborto(() => empezo()) });
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 30 })).ok).toBe(true);
    const largo = usar('api');
    await empezado;
    avanzar(29 * MIN);
    expect((await op({ op: 'estado' })).ok).toBe(true);
    avanzar(2 * MIN);
    // cualquier pedido revisa los permisos (tambien el reloj de 30 s y el temporizador del uso)
    expect((await op({ op: 'estado' })).ok).toBe(true);
    expect((await largo).codigo).toBe(143);
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: FALTA('api') });
  });

  it('el temporizador del uso lo aborta al vencer el permiso aunque nadie pida nada', async () => {
    let empezo!: () => void;
    const empezado = new Promise<void>((res) => (empezo = res));
    // reloj que avanza con el tiempo real; se adelanta hasta 200 ms antes del vencimiento
    let desfase = 0;
    agente = new Agente({ rutas: r, reloj: () => Date.now() + desfase, ejecutores: ejecutores({ http: esperarAborto(() => empezo()) }) });
    await agente.escuchar();
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 1 })).ok).toBe(true);
    desfase = MIN - 200;
    const t0 = Date.now();
    const largo = usar('api');
    await empezado;
    expect((await largo).codigo).toBe(143);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('el bloqueo automatico (8 h) aborta los usos en curso', async () => {
    let empezo!: () => void;
    const empezado = new Promise<void>((res) => (empezo = res));
    await arrancar({ http: esperarAborto(() => empezo()) });
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 720 })).ok).toBe(true);
    const largo = usar('api');
    await empezado;
    avanzar(9 * HORA);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: false } });
    expect((await largo).codigo).toBe(143);
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: BLOQUEADA });
  });

  it('revocar aborta de inmediato los usos de ese alias y no los de otros', async () => {
    let n = 0;
    let dos!: () => void;
    const empezados = new Promise<void>((res) => (dos = res));
    const vistos: string[] = [];
    const ej = esperarAborto(() => ++n === 2 && dos(), vistos);
    await arrancar({ http: ej, mysql: ej });
    await preparar([ENT_HTTP, ENT_SQL]);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 30 })).ok).toBe(true);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'bd', minutos: 30 })).ok).toBe(true);
    let bdTermino = false;
    const api = usar('api');
    const bd = usar('bd', { uso: 'mysql', args: [] }).then((x) => {
      bdTermino = true;
      return x;
    });
    await empezados;
    expect((await op({ op: 'revocar', alias: 'api' })).ok).toBe(true);
    expect((await api).codigo).toBe(143);
    await pausa(50);
    expect(bdTermino).toBe(false);
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    expect((await bd).codigo).toBe(143);
  });

  it('bloquear aborta todos los usos en curso', async () => {
    let n = 0;
    let dos!: () => void;
    const empezados = new Promise<void>((res) => (dos = res));
    const ej = esperarAborto(() => ++n === 2 && dos());
    await arrancar({ http: ej, mysql: ej });
    await preparar([ENT_HTTP, ENT_SQL]);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 30 })).ok).toBe(true);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'bd', minutos: 30 })).ok).toBe(true);
    const api = usar('api');
    const bd = usar('bd', { uso: 'mysql', args: [] });
    await empezados;
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    expect((await api).codigo).toBe(143);
    expect((await bd).codigo).toBe(143);
  });

  it('quitar aborta los usos en curso de ese alias', async () => {
    let empezo!: () => void;
    const empezado = new Promise<void>((res) => (empezo = res));
    await arrancar({ http: esperarAborto(() => empezo()) });
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 30 })).ok).toBe(true);
    const largo = usar('api');
    await empezado;
    expect((await op({ op: 'quitar', frase: FRASE, alias: 'api' })).ok).toBe(true);
    expect((await largo).codigo).toBe(143);
  });

  it('un ErrorUso del ejecutor sale por errores con codigo 2 (mal escrito)', async () => {
    await arrancar({
      http: async () => {
        throw new ErrorUso('El argumento «--host=x» no está permitido.');
      },
    });
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 10 })).ok).toBe(true);
    const res = await usar('api');
    expect(res.codigo).toBe(2);
    expect(res.error).toBe('El argumento «--host=x» no está permitido.\n');
    const reg = readFileSync(r.registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { codigo: number | null; resultado: string });
    expect(reg.at(-1)).toMatchObject({ codigo: 2, resultado: 'rechazado' });
  });

  it('un uso en curso cuenta como actividad: no se bloquea a las 2 h mientras corre', async () => {
    let empezo!: () => void;
    const empezado = new Promise<void>((res) => (empezo = res));
    const fin = new Promise<void>((res) => (soltar = res));
    await arrancar({
      http: async () => {
        empezo();
        await fin;
        return 0;
      },
    });
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 720 })).ok).toBe(true);
    const largo = usar('api');
    await empezado;
    avanzar(3 * HORA);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: true } });
    soltar!();
    expect((await largo).codigo).toBe(0);
    // al terminar cuenta como uso: sigue desbloqueada hasta 2 h despues
    avanzar(HORA);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: true } });
    avanzar(HORA);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: false } });
  });

  it('permitir y agregar con la frase cuentan como actividad', async () => {
    await arrancar();
    await preparar();
    avanzar(HORA + 30 * MIN);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api' })).ok).toBe(true);
    avanzar(HORA + 30 * MIN);
    expect((await op({ op: 'agregar', frase: FRASE, entrada: ENT_SQL })).ok).toBe(true);
    avanzar(HORA + 30 * MIN);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: true } });
  });

  it('limiteMs aborta el uso por la senal', async () => {
    await arrancar({
      http: (_e, _a, f) =>
        new Promise<number>((res) => {
          f.senal.addEventListener('abort', () => res(124));
        }),
    });
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 10 })).ok).toBe(true);
    expect((await usar('api', { limiteMs: 50 })).codigo).toBe(124);
  });

  it('si el cliente se va, el uso se aborta', async () => {
    let abortado = false;
    let empezo!: () => void;
    const empezado = new Promise<void>((res) => (empezo = res));
    await arrancar({
      http: (_e, _a, f) =>
        new Promise<number>((res) => {
          empezo();
          f.senal.addEventListener('abort', () => {
            abortado = true;
            res(130);
          });
        }),
    });
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 10 })).ok).toBe(true);
    const s = await abrirUso(r.socket, { op: 'usar', alias: 'api', uso: 'http', args: [], origen: 'cli' });
    await empezado;
    s.destroy();
    for (let i = 0; i < 50 && !abortado; i++) await pausa(10);
    expect(abortado).toBe(true);
  });

  it('un ejecutor que lanza responde ok:false sin tumbar el agente', async () => {
    await arrancar({
      http: async () => {
        throw new Error('Opción no permitida: -x');
      },
    });
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 10 })).ok).toBe(true);
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: 'Opción no permitida: -x' });
    expect((await op({ op: 'estado' })).ok).toBe(true);
  });
});

describe('tachado inyectable', () => {
  const tachar = (secretos: Uint8Array[]) => {
    const claves = secretos.map((s) => Buffer.from(s).toString('utf8'));
    return {
      pasar: (b: Uint8Array) => {
        let t = Buffer.from(b).toString('utf8');
        for (const c of claves) t = t.split(c).join('****');
        return new TextEncoder().encode(t);
      },
      terminar: () => new Uint8Array(0),
    };
  };

  it('pasa salida, errores y mensajes de error por el tachador', async () => {
    await arrancar(
      {
        http: async (e, _a, f) => {
          f.salida(new TextEncoder().encode('token=' + e.secreto));
          f.error(new TextEncoder().encode('err ' + e.secreto));
          return 0;
        },
        mysql: async (e) => {
          throw new Error('fallo con ' + e.secreto);
        },
      },
      { tachar },
    );
    await preparar([ENT_HTTP, ENT_SQL]);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 10 })).ok).toBe(true);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'bd', minutos: 10 })).ok).toBe(true);
    const res = await usar('api');
    expect(res.salida).toBe('token=****');
    expect(res.error).toBe('err ****');
    const m = await usar('bd', { uso: 'mysql', args: [] });
    expect(m.respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: 'fallo con ****' });
  });

  it('mysqldump y --salida no se tachan en la salida; los errores si', async () => {
    const sec = (e: Entrada) => e.secreto.slice(0, 12);
    await arrancar(
      {
        mysqldump: async (e, _a, f) => {
          f.salida(new TextEncoder().encode('dump ' + sec(e)));
          f.error(new TextEncoder().encode('err ' + e.secreto));
          return 0;
        },
        http: async (e, _a, f) => {
          f.salida(new TextEncoder().encode('cuerpo ' + sec(e)));
          return 0;
        },
      },
      { tachar: (s) => tachar(s.map((x) => x.slice(0, 12))) },
    );
    await preparar([ENT_HTTP, ENT_SQL]);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 10 })).ok).toBe(true);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'bd', minutos: 10 })).ok).toBe(true);
    const d = await usar('bd', { uso: 'mysqldump', args: [] });
    expect(d.salida).toBe('dump ' + SECRETO_SQL.slice(0, 12));
    expect(d.error).toBe('err ****' + SECRETO_SQL.slice(12));
    expect((await usar('api', { args: ['GET', '/x', '--salida'] })).salida).toBe('cuerpo ' + SECRETO_HTTP.slice(0, 12));
    expect((await usar('api')).salida).toBe('cuerpo ****');
    // estas salidas llevan a proposito un trozo de 12 caracteres; no es un secreto completo
    respuestas.length = 0;
  });
});

describe('tachado por defecto', () => {
  it('el agente sin opcion tachar tacha el secreto que imprime un ejecutor', async () => {
    await arrancar({
      http: async (e, _a, f) => {
        f.salida(new TextEncoder().encode('token=' + e.secreto));
        f.error(new TextEncoder().encode('b64=' + Buffer.from('u:' + e.secreto).toString('base64')));
        return 0;
      },
    });
    await preparar([ENT_HTTP]);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 10 })).ok).toBe(true);
    const res = await usar('api');
    expect(res.salida).toBe('token=****');
    expect(res.error).toContain('****');
    expect(res.error).not.toContain(SECRETO_HTTP);
  });
});

describe('credencial web y el tachado', () => {
  const CLAVE_WEB = 'clave-web-inventada-8080';
  const SEMILLA = 'JBSWY3DPEHPK3PXP';
  const WEB: Entrada = {
    alias: 'panel',
    tipo: 'web',
    secreto: JSON.stringify({ clave: CLAVE_WEB, totp: SEMILLA }),
    plantilla: { inicio: 'https://panel.ejemplo.test/entrar', usuario: 'ana' },
  };

  it('la salida de otro alias no deja ver la clave ni la semilla de una web', async () => {
    await arrancar({
      http: async (_e, _a, f) => {
        f.salida(new TextEncoder().encode(`a=${CLAVE_WEB} b=${SEMILLA}`));
        f.error(new TextEncoder().encode(`c=${CLAVE_WEB}`));
        return 0;
      },
    });
    await preparar([ENT_HTTP, WEB]);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 10 })).ok).toBe(true);
    const res = await usar('api');
    expect(res.salida).toBe('a=**** b=****');
    expect(res.error).not.toContain(CLAVE_WEB);
  });

  it('secretosCortos mira la clave de la web, no el largo del JSON', async () => {
    await arrancar();
    await preparar([{ ...WEB, secreto: JSON.stringify({ clave: 'corta' }) }]);
    const e = (await op({ op: 'estado' })) as { datos: { secretosCortos: string[] } };
    expect(e.datos.secretosCortos).toEqual(['panel']);
    await op({ op: 'quitar', frase: FRASE, alias: 'panel' });
    await op({ op: 'agregar', frase: FRASE, entrada: WEB });
    expect(((await op({ op: 'estado' })) as { datos: { secretosCortos: string[] } }).datos.secretosCortos).toEqual([]);
  });

  it('el socket rechaza un inicio con usuario o con espacios', async () => {
    await arrancar();
    await preparar([]);
    for (const inicio of ['https://u:p@panel.ejemplo.test/', 'https://panel.ejemplo.test/a b', 'http://panel.ejemplo.test/']) {
      const x = await op({ op: 'agregar', frase: FRASE, entrada: { ...WEB, plantilla: { inicio, usuario: 'ana' } } });
      expect(x.ok).toBe(false);
    }
    expect((await op({ op: 'agregar', frase: FRASE, entrada: WEB })).ok).toBe(true);
  });
});

describe('lista, agregar, revocar y quitar', () => {
  it('lista devuelve alias, tipo, destino y vencimiento, sin secretos', async () => {
    await arrancar();
    await preparar([ENT_HTTP, ENT_SQL, ENT_SQL_SOCK, ENT_SSH]);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'prod', minutos: 30 })).ok).toBe(true);
    const l = await op({ op: 'lista' });
    expect(l).toEqual({
      t: 'respuesta',
      ok: true,
      datos: [
        { alias: 'api', tipo: 'http', destino: 'https://ejemplo.test/v1', vence: null, politica: null },
        { alias: 'bd', tipo: 'mysql', destino: 'localhost:3306/tienda', vence: null, politica: null },
        { alias: 'bd2', tipo: 'mysql', destino: '/var/lib/mysql/mysql.sock', vence: null, politica: null },
        { alias: 'prod', tipo: 'ssh', destino: 'deploy@prod.ejemplo.test:2222', vence: new Date(ahora + 30 * MIN).toISOString(), politica: null },
      ],
    });
    sinSecretos(l);
    sinSecretos(await op({ op: 'estado' }));
  });

  it('agregar valida la entrada y rechaza alias repetido', async () => {
    await arrancar();
    await preparar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: ENT_HTTP })).ok).toBe(false);
    expect((await op({ op: 'agregar', frase: 'mala', entrada: ENT_SQL })).ok).toBe(false);
    expect((await op({ op: 'agregar', frase: FRASE, entrada: { alias: 'x', tipo: 'ftp', secreto: 'abcdefgh' } })).ok).toBe(false);
    expect((await op({ op: 'agregar', frase: FRASE, entrada: { ...ENT_HTTP, alias: 'mal alias;rm' } })).ok).toBe(false);
    expect((await abrirBoveda(r.boveda, FRASE)).entradas.map((e) => e.alias)).toEqual(['api']);
  });

  it('agregar guarda la boveda con la misma frase', async () => {
    await arrancar();
    await preparar([ENT_HTTP, ENT_SSH]);
    expect(await abrirBoveda(r.boveda, FRASE)).toEqual({ entradas: [ENT_HTTP, ENT_SSH], personas: [], sistemas: [] });
  });

  it('revocar no pide frase', async () => {
    await arrancar();
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 60 })).ok).toBe(true);
    expect((await op({ op: 'revocar', alias: 'api' })).ok).toBe(true);
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: FALTA('api') });
  });

  it('quitar con frase borra la entrada y su permiso y guarda la boveda', async () => {
    await arrancar();
    await preparar([ENT_HTTP, ENT_SQL]);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 60 })).ok).toBe(true);
    expect((await op({ op: 'quitar', frase: 'mala', alias: 'api' })).ok).toBe(false);
    avanzar(1000); // pasa la demora tras el fallo
    expect((await op({ op: 'quitar', alias: 'api' })).ok).toBe(false);
    expect((await op({ op: 'quitar', frase: FRASE, alias: 'api' })).ok).toBe(true);
    expect(await abrirBoveda(r.boveda, FRASE)).toEqual({ entradas: [ENT_SQL], personas: [], sistemas: [] });
    const l = (await op({ op: 'lista' })) as { datos: { alias: string }[] };
    expect(l.datos.map((e) => e.alias)).toEqual(['bd']);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { permisos: [] } });
    // si se vuelve a agregar, no hereda el permiso
    expect((await op({ op: 'agregar', frase: FRASE, entrada: ENT_HTTP })).ok).toBe(true);
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: FALTA('api') });
  });

  it('estado avisa de secretos de menos de 8 caracteres', async () => {
    await arrancar();
    await preparar([{ ...ENT_HTTP, alias: 'corta', secreto: 'abc1234' }, ENT_SQL]);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { secretosCortos: ['corta'] } });
  });
});

describe('registro', () => {
  it('un uso permitido y uno rechazado dejan dos lineas sin secretos', async () => {
    await arrancar();
    await preparar();
    expect((await usar('api')).respuesta?.ok).toBe(false);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 60 })).ok).toBe(true);
    avanzar(MIN);
    expect((await usar('api')).codigo).toBe(0);
    const texto = readFileSync(r.registro, 'utf8');
    for (const s of [...SECRETOS, FRASE]) expect(texto).not.toContain(s);
    // la primera fila es la creacion de la boveda (M3)
    const filas = texto.trim().split('\n').map((l) => JSON.parse(l)).filter((f) => f.uso !== 'iniciar');
    expect(filas).toEqual([
      {
        hora: '2026-12-16T12:00:00.000Z',
        alias: 'api',
        uso: 'http',
        destino: 'https://ejemplo.test/v1',
        codigo: null,
        origen: 'cli',
        resultado: 'rechazado',
      },
      {
        hora: '2026-12-16T12:01:00.000Z',
        alias: 'api',
        uso: 'http',
        destino: 'https://ejemplo.test/v1',
        codigo: 0,
        origen: 'cli',
        resultado: 'ok',
      },
    ]);
    expect(statSync(r.registro).mode & 0o777).toBe(0o600);
    const reg = await op({ op: 'registro', ultimos: 1 });
    expect(reg).toEqual({ t: 'respuesta', ok: true, datos: [filas[1]] });
  });

  it('registro sin archivo devuelve lista vacia', async () => {
    await arrancar();
    expect(await op({ op: 'registro', ultimos: 10 })).toEqual({ t: 'respuesta', ok: true, datos: [] });
  });

  it('anotar crea el archivo con 600', () => {
    const ruta = join(dir, 'otro.jsonl');
    anotar(ruta, { hora: 'h', alias: 'a', uso: 'ssh', destino: 'd', codigo: 0, origen: 'mcp', resultado: 'ok' });
    anotar(ruta, { hora: 'h2', alias: 'a', uso: 'ssh', destino: 'd', codigo: 1, origen: 'mcp', resultado: 'ok' });
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    expect(readFileSync(ruta, 'utf8').trim().split('\n')).toHaveLength(2);
  });
});

describe('boveda v2 y DK en memoria', () => {
  const dkDe = (a: Agente) => (a as unknown as { dk: Uint8Array | null }).dk;

  it('agregar con frase sigue funcionando y agregarAprobado guarda sin frase', async () => {
    await arrancar();
    await preparar([ENT_HTTP]);
    const res = await agente!.agregarAprobado(ENT_SQL);
    respuestas.push(res);
    expect(res.ok).toBe(true);
    expect(await abrirBoveda(r.boveda, FRASE)).toEqual({ entradas: [ENT_HTTP, ENT_SQL], personas: [], sistemas: [] });
    const l = (await op({ op: 'lista' })) as { datos: { alias: string }[] };
    expect(l.datos.map((e) => e.alias)).toEqual(['api', 'bd']);
    // el alias repetido se rechaza
    const otra = await agente!.agregarAprobado(ENT_SQL);
    respuestas.push(otra);
    expect(otra.ok).toBe(false);
    // y la entrada se valida igual que por el socket
    const mala = await agente!.agregarAprobado({ ...ENT_HTTP, alias: 'mal alias;rm' });
    respuestas.push(mala);
    expect(mala.ok).toBe(false);
    expect((await abrirBoveda(r.boveda, FRASE)).entradas.map((e) => e.alias)).toEqual(['api', 'bd']);
  });

  it('agregarAprobado conserva las ranuras de telefono', async () => {
    await arrancar();
    await preparar([ENT_HTTP]);
    const k = new Uint8Array(32).fill(7);
    await agregarRanuraTel(r.boveda, dkDe(agente!)!, 'tel1', k);
    expect((await agente!.agregarAprobado(ENT_SQL)).ok).toBe(true);
    expect((await abrirConTelefono(r.boveda, 'tel1', k)).contenido).toEqual({ entradas: [ENT_HTTP, ENT_SQL], personas: [], sistemas: [] });
  });

  it('bloquear pone DK en cero y despues agregarAprobado falla con el mensaje de bloqueada', async () => {
    await arrancar();
    await preparar([ENT_HTTP]);
    const dk = dkDe(agente!);
    expect(dk).not.toBeNull();
    expect(dk!.length).toBe(32);
    expect(dk!.some((x) => x !== 0)).toBe(true);
    // DK nunca queda en claro en disco
    expect(readFileSync(r.boveda).includes(Buffer.from(dk!))).toBe(false);
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    expect(dk!.every((x) => x === 0)).toBe(true);
    expect(dkDe(agente!)).toBeNull();
    expect(await agente!.agregarAprobado(ENT_SQL)).toEqual({ t: 'respuesta', ok: false, mensaje: BLOQUEADA });
    expect(await abrirBoveda(r.boveda, FRASE)).toEqual({ entradas: [ENT_HTTP], personas: [], sistemas: [] });
  });

  it('el bloqueo por tiempo tambien pone DK en cero', async () => {
    await arrancar();
    await preparar([ENT_HTTP]);
    const dk = dkDe(agente!)!;
    avanzar(2 * HORA);
    expect((await op({ op: 'estado' })) as unknown).toMatchObject({ datos: { desbloqueada: false } });
    expect(dk.every((x) => x === 0)).toBe(true);
    expect(await agente!.agregarAprobado(ENT_SQL)).toEqual({ t: 'respuesta', ok: false, mensaje: BLOQUEADA });
  });

  it('desbloquear una boveda v1 de la 1a la migra a v2 y deja el .bak', async () => {
    await arrancar();
    copyFileSync(join(import.meta.dirname, 'fijos', 'boveda-v1.syb'), r.boveda);
    expect((await op({ op: 'desbloquear', frase: 'frase de la boveda v1 fija' })).ok).toBe(true);
    expect(readFileSync(r.boveda).subarray(0, 5).toString()).toBe('SYSB2');
    expect(readFileSync(r.boveda + '.bak').subarray(0, 5).toString()).toBe('SYSB1');
    const l = (await op({ op: 'lista' })) as { datos: { alias: string }[] };
    expect(l.datos.map((e) => e.alias)).toEqual(['api']);
    expect((await agente!.agregarAprobado(ENT_SQL)).ok).toBe(true);
    expect((await abrirBoveda(r.boveda, 'frase de la boveda v1 fija')).entradas.map((e) => e.alias)).toEqual(['api', 'bd']);
  });
});

describe('horario por credencial', () => {
  // 2026-12-16 es miercoles; la hora es la local del proceso, como la del agente
  const local = (h: number, m = 0) => new Date(2026, 11, 16, h, m).getTime();
  const H = { dias: [1, 2, 3, 4, 5], desde: '08:00', hasta: '11:00' };
  const FUERA = (a: string) => `«${a}» solo se puede usar lunes a viernes, de 08:00 a 11:00, hora del servidor. Ahora está fuera de ese horario; no se pidió aprobación al teléfono.`;
  const rutaHorarios = () => join(dir, 'horarios.json');
  const filas = () => readFileSync(r.registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { alias: string; uso: string; resultado: string });
  const ponerHorario = async (h: object | null, alias = 'api') =>
    expect((await op({ op: 'politica', alias, cambio: { horario: h }, frase: FRASE })).ok).toBe(true);

  function esperarAborto(empezo: () => void) {
    return (_e: Entrada, _a: string[], f: FlujoUso) =>
      new Promise<number>((res) => {
        empezo();
        f.senal.addEventListener('abort', () => res(143), { once: true });
      });
  }

  it('horario: fuera de la franja se rechaza con la franja y fila horario; al entrar, el mismo permiso sirve', async () => {
    ahora = local(7, 30);
    await arrancar();
    await preparar([ENT_HTTP, ENT_SQL]);
    await ponerHorario(H);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 120 })).ok).toBe(true);
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: FUERA('api') });
    expect(filas().at(-1)).toMatchObject({ alias: 'api', uso: 'http', resultado: 'horario' });
    // una credencial sin politica no cambia
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'bd', minutos: 120 })).ok).toBe(true);
    expect((await usar('bd', { uso: 'mysqldump', args: [] })).codigo).toBe(0);
    avanzar(35 * MIN); // 08:05
    const u = await usar('api');
    expect(u.codigo).toBe(0);
    expect(u.salida).toBe('hola');
    expect(filas().at(-1)).toMatchObject({ alias: 'api', resultado: 'ok' });
    avanzar(3 * HORA); // 11:05; tambien vencio el permiso, pero el horario va primero
    expect((await usar('api')).respuesta).toMatchObject({ ok: false, mensaje: FUERA('api') });
  });

  it('horario: un uso largo se corta al llegar el fin de la franja aunque nadie pida nada', async () => {
    let empezo!: () => void;
    const empezado = new Promise<void>((res) => (empezo = res));
    // reloj que avanza con el tiempo real, puesto a las 10:00 locales
    let desfase = local(10) - Date.now();
    agente = new Agente({ rutas: r, reloj: () => Date.now() + desfase, ejecutores: ejecutores({ http: esperarAborto(() => empezo()) }) });
    await agente.escuchar();
    await preparar();
    await ponerHorario(H);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 720 })).ok).toBe(true);
    desfase = local(11) - 200 - Date.now();
    const t0 = Date.now();
    const largo = usar('api');
    await empezado;
    expect((await largo).codigo).toBe(143);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('horario: revisar corta un uso en curso cuando el reloj sale de la franja (Review Focus 1)', async () => {
    let empezo!: () => void;
    const empezado = new Promise<void>((res) => (empezo = res));
    ahora = local(10, 50);
    await arrancar({ http: esperarAborto(() => empezo()) });
    await preparar();
    await ponerHorario(H);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 120 })).ok).toBe(true);
    const largo = usar('api');
    await empezado;
    avanzar(5 * MIN);
    expect((await op({ op: 'estado' })).ok).toBe(true);
    avanzar(6 * MIN); // 11:01
    expect((await op({ op: 'estado' })).ok).toBe(true);
    expect((await largo).codigo).toBe(143);
  });

  it('horario: guardar una politica cuyo horario excluye la hora actual corta el uso en curso (Review Focus 4)', async () => {
    let empezo!: () => void;
    const empezado = new Promise<void>((res) => (empezo = res));
    ahora = local(10);
    await arrancar({ http: esperarAborto(() => empezo()) });
    await preparar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 120 })).ok).toBe(true);
    const largo = usar('api');
    await empezado;
    await ponerHorario({ dias: [3], desde: '12:00', hasta: '13:00' });
    expect((await largo).codigo).toBe(143);
  });

  it('horario: con la boveda bloqueada la copia rechaza fuera de franja; dentro pide desbloquear como hoy; vale tras reiniciar', async () => {
    ahora = local(7, 30);
    await arrancar();
    await preparar();
    await ponerHorario(H);
    expect(JSON.parse(readFileSync(rutaHorarios(), 'utf8'))).toEqual({ api: H });
    expect(statSync(rutaHorarios()).mode & 0o777).toBe(0o600);
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: FUERA('api') });
    expect(filas().at(-1)).toMatchObject({ alias: 'api', resultado: 'horario' });
    // un alias que la copia no trae: como hoy
    expect((await usar('otro')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: BLOQUEADA });
    await agente!.cerrar();
    await arrancar();
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: FUERA('api') });
    avanzar(35 * MIN);
    expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: BLOQUEADA });
    expect(filas().at(-1)).toMatchObject({ alias: 'api', resultado: 'rechazado' });
  });

  it('horario: arranca con la copia rota, ausente o con un alias que no existe; bloqueada pide desbloquear y al abrir queda reescrita (Review Focus 3)', async () => {
    ahora = local(7, 30);
    await arrancar();
    await preparar();
    await ponerHorario(H);
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    for (const copia of ['{roto', null, JSON.stringify({ fantasma: H })]) {
      await agente!.cerrar();
      if (copia === null) rmSync(rutaHorarios(), { force: true });
      else writeFileSync(rutaHorarios(), copia, { mode: 0o600 });
      await arrancar();
      expect((await usar('api')).respuesta).toEqual({ t: 'respuesta', ok: false, mensaje: BLOQUEADA });
      expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
      expect(JSON.parse(readFileSync(rutaHorarios(), 'utf8'))).toEqual({ api: H });
      // abierta, manda el horario de la boveda
      expect((await usar('api')).respuesta).toMatchObject({ ok: false, mensaje: FUERA('api') });
      expect((await op({ op: 'bloquear' })).ok).toBe(true);
      expect((await usar('api')).respuesta).toMatchObject({ ok: false, mensaje: FUERA('api') });
    }
  });

  it('horario: desbloquear, cambiar la politica y quitar reescriben la copia', async () => {
    ahora = local(7, 30);
    await arrancar();
    await preparar();
    expect(JSON.parse(readFileSync(rutaHorarios(), 'utf8'))).toEqual({});
    expect((await op({ op: 'agregar', frase: FRASE, entrada: ENT_SQL })).ok).toBe(true);
    await ponerHorario(H, 'bd');
    expect(JSON.parse(readFileSync(rutaHorarios(), 'utf8'))).toEqual({ bd: H });
    await ponerHorario(H);
    expect(JSON.parse(readFileSync(rutaHorarios(), 'utf8'))).toEqual({ api: H, bd: H });
    await ponerHorario(null);
    expect(JSON.parse(readFileSync(rutaHorarios(), 'utf8'))).toEqual({ bd: H });
    expect((await op({ op: 'quitar', frase: FRASE, alias: 'bd' })).ok).toBe(true);
    expect(JSON.parse(readFileSync(rutaHorarios(), 'utf8'))).toEqual({});
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    expect((await usar('bd', { uso: 'mysql', args: [] })).respuesta).toMatchObject({ mensaje: BLOQUEADA });
  });
});
