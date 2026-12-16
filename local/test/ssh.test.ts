import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import ssh2 from 'ssh2';
import type { AddressInfo } from 'node:net';
import { ejecutarSsh, ejecutarSshEnvoltura, analizarEnvoltura } from '../src/usos/ssh.js';
import { ErrorUso } from '../src/usos/mysql.js';
import type { Entrada, PlantillaSsh } from '../src/boveda.js';
import type { FlujoUso } from '../src/agente.js';

const { Server, utils } = ssh2;
const SCRIPT_FALSO = fileURLToPath(new URL('./fijos/ssh-falso.mjs', import.meta.url));
// envoltura en /bin/sh que lanza el falso con este mismo node (no depende de node en PATH).
// Va junto a los fijos y no en tmpdir: /tmp puede estar montado noexec.
const dirFalso = mkdtempSync(fileURLToPath(new URL('./fijos/.envoltura-', import.meta.url)));
const FALSO = join(dirFalso, 'ssh-falso.sh');
const comillas = (t: string) => `'${t.replace(/'/g, `'\\''`)}'`;
writeFileSync(FALSO, `#!/bin/sh\n# sh exporta PWD; el falso debe ver el entorno tal cual lo armo ssh.ts\nunset PWD\nexec ${comillas(process.execPath)} ${comillas(SCRIPT_FALSO)} "$@"\n`, { mode: 0o700 });

function temporalesSsh(): string[] {
  return readdirSync(tmpdir()).filter((n) => n.startsWith('santo-ssh-'));
}

const llaveHost = utils.generateKeyPairSync('ed25519');
const llaveCliente = utils.generateKeyPairSync('ed25519');
const otraLlave = utils.generateKeyPairSync('ed25519');
const llaveRsa = utils.generateKeyPairSync('rsa', { bits: 2048 });
const llaveEcdsa = utils.generateKeyPairSync('ecdsa', { bits: 256 });
function publica(s: string): ssh2.ParsedKey {
  const k = utils.parseKey(s);
  if (k instanceof Error || Array.isArray(k)) throw new Error('llave de prueba invalida');
  return k;
}
const aceptadas = [publica(llaveCliente.public), publica(llaveRsa.public)];

type Evento = { tipo: string; cmd?: string };
let eventos: Evento[] = [];
let servidor: InstanceType<typeof Server>;
let puerto = 0;

function base64Pub(pub: string): string {
  return pub.trim().split(/\s+/).slice(0, 2).join(' ');
}

beforeAll(async () => {
  servidor = new Server({ hostKeys: [llaveHost.private] }, (cliente) => {
    cliente.on('error', () => {});
    cliente.on('authentication', (ctx) => {
      if (ctx.method !== 'publickey' || ctx.username !== 'despliegue') return ctx.reject(['publickey']);
      const k = aceptadas.find((a) => ctx.method === 'publickey' && a.getPublicSSH().equals(ctx.key.data));
      if (k === undefined) return ctx.reject(['publickey']);
      if (!ctx.signature) return ctx.accept();
      if (k.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true) return ctx.accept();
      ctx.reject(['publickey']);
    });
    cliente.on('ready', () => {
      cliente.on('session', (aceptar) => {
        const s = aceptar();
        s.on('pty', (ok) => {
          eventos.push({ tipo: 'pty' });
          ok?.();
        });
        s.on('env', (ok) => ok?.());
        s.on('shell', (ok) => {
          eventos.push({ tipo: 'shell' });
          const st = ok();
          const trozos: Buffer[] = [];
          st.on('data', (d: Buffer) => trozos.push(d));
          st.on('end', () => {
            st.write(`shell:${Buffer.concat(trozos).toString('utf8')}`);
            st.exit(0);
            st.end();
          });
        });
        s.on('exec', (ok, _no, info) => {
          eventos.push({ tipo: 'exec', cmd: info.command });
          const st = ok();
          if (info.command === 'cat') {
            st.on('data', (d: Buffer) => st.write(d));
            st.on('end', () => {
              st.exit(0);
              st.end();
            });
            return;
          }
          st.write(`recibido:${info.command}\n`);
          st.exit(info.command === 'falla' ? 7 : 0);
          st.end();
        });
      });
    });
  });
  await new Promise<void>((r) => servidor.listen(0, '127.0.0.1', r));
  puerto = (servidor.address() as AddressInfo).port;
});

afterAll(async () => {
  rmSync(dirFalso, { recursive: true, force: true });
  await new Promise<void>((r) => servidor.close(() => r()));
});

const plantilla = (o: Partial<PlantillaSsh> = {}): PlantillaSsh => ({
  host: '127.0.0.1',
  puerto,
  usuario: 'despliegue',
  huellaHost: `[127.0.0.1]:${puerto} ${base64Pub(llaveHost.public)}`,
  ...o,
});
const ent = (p: Partial<PlantillaSsh> = {}, secreto = llaveCliente.private): Entrada => ({
  alias: 'prod',
  tipo: 'ssh',
  secreto,
  plantilla: plantilla(p),
});

function flujo(entrada: Uint8Array[] = [], senal: AbortSignal = new AbortController().signal) {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const f: FlujoUso = {
    entrada: (async function* () {
      for (const b of entrada) yield b;
    })(),
    salida: (b) => out.push(Buffer.from(b)),
    error: (b) => err.push(Buffer.from(b)),
    senal,
  };
  return { f, out: () => Buffer.concat(out).toString('utf8'), err: () => Buffer.concat(err).toString('utf8') };
}

describe('ejecutarSsh contra un servidor ssh2 con el cliente real', () => {
  it('santo ssh prod uptime: el servidor recibe uptime', async () => {
    eventos = [];
    const { f, out, err } = flujo();
    const code = await ejecutarSsh(ent(), ['uptime'], f);
    expect(code, err()).toBe(0);
    expect(eventos).toEqual([{ tipo: 'exec', cmd: 'uptime' }]);
    expect(out()).toBe('recibido:uptime\n');
  });

  it('une el comando remoto con espacios y devuelve su codigo de salida', async () => {
    eventos = [];
    const { f } = flujo();
    expect(await ejecutarSsh(ent(), ['ls', '-la', '/srv'], f)).toBe(0);
    expect(eventos).toEqual([{ tipo: 'exec', cmd: 'ls -la /srv' }]);
    const g = flujo();
    expect(await ejecutarSsh(ent(), ['falla'], g.f)).toBe(7);
  });

  it('-oProxyCommand llega como comando remoto y no se ejecuta localmente', async () => {
    eventos = [];
    const tmp = mkdtempSync(join(tmpdir(), 'santo-prueba-'));
    try {
      const marca = join(tmp, 'x');
      const { f, err } = flujo();
      const code = await ejecutarSsh(ent(), [`-oProxyCommand=touch ${marca}`], f);
      expect(code, err()).toBe(0);
      expect(eventos).toEqual([{ tipo: 'exec', cmd: `-oProxyCommand=touch ${marca}` }]);
      expect(existsSync(marca)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('retransmite stdin al comando remoto', async () => {
    eventos = [];
    const { f, out } = flujo([Buffer.from('hola '), Buffer.from('mundo\n')]);
    expect(await ejecutarSsh(ent(), ['cat'], f)).toBe(0);
    expect(out()).toBe('hola mundo\n');
  });

  it('sin comando no pide tty y retransmite stdin', async () => {
    eventos = [];
    const { f, out, err } = flujo([Buffer.from('echo 1\n')]);
    expect(await ejecutarSsh(ent(), [], f), err()).toBe(0);
    expect(eventos).toEqual([{ tipo: 'shell' }]);
    expect(out()).toBe('shell:echo 1\n');
  });

  it('huella equivocada: codigo distinto de 0 y el servidor no ejecuta nada', async () => {
    eventos = [];
    const { f } = flujo();
    const code = await ejecutarSsh(ent({ huellaHost: `[127.0.0.1]:${puerto} ${base64Pub(otraLlave.public)}` }), ['uptime'], f);
    expect(code).not.toBe(0);
    expect(eventos).toEqual([]);
  });

  it('tambien firma con una llave RSA', async () => {
    eventos = [];
    const { f, err } = flujo();
    expect(await ejecutarSsh(ent({}, llaveRsa.private), ['uptime'], f), err()).toBe(0);
    expect(eventos).toEqual([{ tipo: 'exec', cmd: 'uptime' }]);
  });

  it('llave equivocada: codigo distinto de 0', async () => {
    eventos = [];
    const { f } = flujo();
    expect(await ejecutarSsh(ent({}, otraLlave.private), ['uptime'], f)).not.toBe(0);
    expect(eventos).toEqual([]);
  });

  it('borra el directorio temporal al terminar', async () => {
    const { f, out } = flujo();
    expect(await ejecutarSsh(ent(), ['informe'], f, { binario: FALSO })).toBe(0);
    const r = JSON.parse(out());
    expect(existsSync(r.dir)).toBe(false);
  });
});

describe('ejecutarSsh con un cliente falso', () => {
  it('argv exacto, directorio 700, entorno minimo y la llave en ningun archivo ni en argv', async () => {
    const { f, out } = flujo();
    expect(await ejecutarSsh(ent(), ['informe'], f, { binario: FALSO })).toBe(0);
    const r = JSON.parse(out());
    const dir: string = r.dir;
    expect(dir.startsWith(tmpdir())).toBe(true);
    expect(r.modo).toBe('700');
    const sock = join(dir, 'agente.sock');
    const kh = join(dir, 'known_hosts');
    const idf = join(dir, 'llave.pub');
    expect(r.argv).toEqual([
      '-F', '/dev/null',
      '-o', 'IdentitiesOnly=yes',
      '-o', `IdentityAgent=${sock}`,
      '-o', `IdentityFile=${idf}`,
      '-o', 'StrictHostKeyChecking=yes',
      '-o', `UserKnownHostsFile=${kh}`,
      '-o', 'GlobalKnownHostsFile=/dev/null',
      '-o', 'UpdateHostKeys=no',
      '-o', 'BatchMode=yes',
      '-o', 'ForwardAgent=no',
      '-o', 'ClearAllForwardings=yes',
      '-o', 'PermitLocalCommand=no',
      '-o', 'ControlMaster=no',
      '-T',
      '-p', String(puerto),
      '-l', 'despliegue',
      '--', '127.0.0.1',
      'informe',
    ]);
    expect(r.archivos['known_hosts']).toBe(`${plantilla().huellaHost}\n`);
    expect(r.archivos['agente.sock']).toBe('<socket>');
    expect(r.archivos['llave.pub']).toBe(`${base64Pub(llaveCliente.public)}\n`);
    expect(Object.keys(r.archivos).sort()).toEqual(['agente.sock', 'known_hosts', 'llave.pub']);
    // la llave privada no esta en ningun archivo ni en argv
    const cuerpo = llaveCliente.private.split('\n').filter((l) => l && !l.startsWith('-----')).join('');
    const todo = JSON.stringify(r.archivos) + JSON.stringify(r.argv) + JSON.stringify(r.env);
    expect(todo).not.toContain(cuerpo.slice(0, 40));
    expect(todo).not.toContain('PRIVATE KEY');
    expect(r.env).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: dir,
      ...(process.env.LANG !== undefined ? { LANG: process.env.LANG } : {}),
      ...(process.env.LC_ALL !== undefined ? { LC_ALL: process.env.LC_ALL } : {}),
    });
  });

  it('el agente solo lista y firma: agregar, quitar, bloquear y extensiones fallan', async () => {
    const { f, out, err } = flujo();
    expect(await ejecutarSsh(ent(), ['agente'], f, { binario: FALSO }), err() + out()).toBe(0);
    // 12 = IDENTITIES_ANSWER, 5 = FAILURE
    expect(JSON.parse(out()).tipos).toEqual([12, 5, 5, 5, 5, 5]);
  });

  it('al abortar mata el proceso (143) y borra el directorio', async () => {
    const ac = new AbortController();
    const { f, out } = flujo([], ac.signal);
    const p = ejecutarSsh(ent(), ['dormir'], f, { binario: FALSO });
    // abortar cuando el proceso ya arranco y escribio su directorio
    await vi.waitFor(() => expect(out()).not.toBe(''), { timeout: 4000 });
    ac.abort();
    expect(await p).toBe(143);
    expect(existsSync(JSON.parse(out()).dir)).toBe(false);
  });

  it('binario inexistente: 127 y borra el directorio', async () => {
    const antes = temporalesSsh();
    const { f, err } = flujo();
    expect(await ejecutarSsh(ent(), ['x'], f, { binario: '/no/existe/ssh' })).toBe(127);
    expect(err()).toBe('No se pudo ejecutar el cliente ssh.\n');
    expect(temporalesSsh()).toEqual(antes);
  });
});

describe('validaciones', () => {
  it('rechaza otro tipo de credencial', async () => {
    const e = { alias: 'bd', tipo: 'mysql', secreto: 'x', plantilla: { usuario: 'u', bases: [], permiteDump: false } } as Entrada;
    await expect(ejecutarSsh(e, [], flujo().f)).rejects.toThrow(ErrorUso);
  });
  it('rechaza una llave que no se puede leer, una publica y una ECDSA', async () => {
    await expect(ejecutarSsh(ent({}, 'no es una llave'), [], flujo().f)).rejects.toThrow(ErrorUso);
    await expect(ejecutarSsh(ent({}, llaveCliente.public), [], flujo().f)).rejects.toThrow(ErrorUso);
    await expect(ejecutarSsh(ent({}, llaveEcdsa.private), [], flujo().f)).rejects.toThrow(/no soportado/);
  });
  it.each([
    [{ host: '-oProxyCommand=x' }],
    [{ host: 'a b' }],
    [{ host: 'u@h' }],
    [{ usuario: '-x' }],
    [{ usuario: 'a b' }],
    [{ puerto: 0 }],
    [{ puerto: 70000 }],
    [{ huellaHost: 'h ssh-ed25519 AAAA\n* ssh-ed25519 BBBB' }],
    [{ huellaHost: '@cert-authority * ssh-ed25519 AAAA' }],
  ])('rechaza plantilla insegura %j', async (p) => {
    await expect(ejecutarSsh(ent(p as Partial<PlantillaSsh>), ['uptime'], flujo().f)).rejects.toThrow(ErrorUso);
  });
});

describe('envoltura', () => {
  it.each([
    [['-l', 'otro', 'otro-host', 'git-upload-pack', "'repo'"], ['git-upload-pack', "'repo'"]],
    [['-o', 'SendEnv=GIT_PROTOCOL', 'h', "git-receive-pack 'r.git'"], ["git-receive-pack 'r.git'"]],
    [['-oSendEnv=GIT_PROTOCOL', '-p', '2222', '-4', 'h', 'x'], ['x']],
    [['-p2222', '-luser', '-6', '-x', '-T', '-e', 'none', 'h', 'sftp'], ['sftp']],
    [['-x4T', 'h', 'rsync', '--server', '-vlogDtpre.iLsfxCIvu', '.', '/srv/'], ['rsync', '--server', '-vlogDtpre.iLsfxCIvu', '.', '/srv/']],
    [['-l', 'u', '--', 'h', '-oProxyCommand=x'], ['-oProxyCommand=x']],
    [['h'], []],
  ])('analiza %j', (args, cmd) => {
    expect(analizarEnvoltura(args)).toEqual(cmd);
  });
  it.each([[['-G', 'h']], [['-s', 'h', 'sftp']], [['-xs', 'h', 'sftp']], [['-i', 'llave', 'h', 'x']], [['-F', 'cfg', 'h']], [['-l']], [[]], [['-xJ', 'h']], [['-p', '22']]])(
    'rechaza %j',
    (args) => {
      expect(() => analizarEnvoltura(args)).toThrow(ErrorUso);
    },
  );

  it('conecta al host de la plantilla y ejecuta git-upload-pack', async () => {
    eventos = [];
    const { f, out, err } = flujo();
    const code = await ejecutarSshEnvoltura(ent(), ['-l', 'otro', 'otro-host', 'git-upload-pack', "'repo'"], f);
    expect(code, err()).toBe(0);
    expect(eventos).toEqual([{ tipo: 'exec', cmd: "git-upload-pack 'repo'" }]);
    expect(out()).toBe("recibido:git-upload-pack 'repo'\n");
  });
});
