import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ssh2 from 'ssh2';
import type { ParsedKey } from 'ssh2';
import type { Entrada, PlantillaSsh } from '../boveda.js';
import type { FlujoUso } from '../agente.js';
import { ErrorUso } from './mysql.js';

const { AgentProtocol, utils } = ssh2;

type Opciones = { binario?: string };

// limite de sun_path en Linux (108 con el NUL final)
const MAX_SOCKET = 107;
const HOST = /^[A-Za-z0-9._:%-]+$/;
const USUARIO = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
// tipos que ssh2 firma en el formato que espera OpenSSH sin conversion extra
const TIPOS = new Set(['ssh-ed25519', 'ssh-rsa']);

function validarPlantilla(p: PlantillaSsh): void {
  if (!HOST.test(p.host) || p.host.startsWith('-')) throw new ErrorUso('El host de la credencial no es válido.');
  if (!USUARIO.test(p.usuario) || p.usuario.length > 64) throw new ErrorUso('El usuario de la credencial no es válido.');
  if (!(Number.isInteger(p.puerto) && p.puerto >= 1 && p.puerto <= 65535))
    throw new ErrorUso('El puerto debe ser un entero entre 1 y 65535.');
  const h = p.huellaHost.trim();
  // una sola linea, sin marcadores (@cert-authority, @revoked)
  if (h === '' || /[\0\r\n]/.test(h) || h.startsWith('@') || h.startsWith('#'))
    throw new ErrorUso('La huella del servidor no es válida.');
}

function leerLlave(secreto: string): ParsedKey {
  const k = utils.parseKey(secreto);
  if (k instanceof Error || Array.isArray(k) || !k.isPrivateKey())
    throw new ErrorUso('La llave SSH de la credencial no se puede leer.');
  if (!TIPOS.has(k.type)) throw new ErrorUso(`Tipo de llave no soportado (${k.type}); usa Ed25519 o RSA.`);
  return k;
}

function entornoMinimo(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', HOME: home };
  if (process.env.LANG !== undefined) env.LANG = process.env.LANG;
  if (process.env.LC_ALL !== undefined) env.LC_ALL = process.env.LC_ALL;
  return env;
}

const AGENTC_REQUEST_IDENTITIES = 11;
const AGENTC_SIGN_REQUEST = 13;
const MAX_MENSAJE_AGENTE = 256 * 1024;

// AgentProtocol responde FAILURE a los mensajes que no conoce pero no salta su cuerpo, y el resto
// del mensaje se lee como uno nuevo (ssh 8.9 manda session-bind@openssh.com antes de listar).
// Este filtro arma los mensajes completos y a los que no son listar o firmar les quita el cuerpo:
// AgentProtocol los rechaza en orden con las demas respuestas.
function filtrarMensajes(c: Socket, destino: (b: Buffer) => void): void {
  let buf: Buffer = Buffer.alloc(0);
  c.on('data', (d: Buffer) => {
    buf = buf.length === 0 ? d : Buffer.concat([buf, d]);
    while (buf.length >= 4) {
      const n = buf.readUInt32BE(0);
      if (n === 0 || n > MAX_MENSAJE_AGENTE) {
        c.destroy();
        return;
      }
      if (buf.length < 4 + n) break;
      const tipo = buf[4]!;
      if (tipo === AGENTC_REQUEST_IDENTITIES || tipo === AGENTC_SIGN_REQUEST) destino(buf.subarray(0, 4 + n));
      else destino(Buffer.from([0, 0, 0, 1, tipo]));
      buf = buf.subarray(4 + n);
    }
  });
}

// Agente SSH minimo: solo lista la llave de la entrada y firma con ella. Todo lo demas
// (agregar, quitar, bloquear, extensiones) se responde con SSH_AGENT_FAILURE.
function servirAgente(llave: ParsedKey, conexiones: Set<Socket>): Server {
  const pub = llave.getPublicSSH();
  return createServer((c) => {
    conexiones.add(c);
    const proto = new AgentProtocol(false);
    proto.on('identities', (req) => proto.getIdentitiesReply(req, [llave]));
    proto.on('sign', (req, clave, datos, opc) => {
      if (!clave.getPublicSSH().equals(pub)) return proto.failureReply(req);
      const firma = llave.sign(datos, opc.hash);
      if (firma instanceof Error) return proto.failureReply(req);
      proto.signReply(req, firma);
    });
    const cerrar = () => {
      conexiones.delete(c);
      c.destroy();
      proto.destroy();
    };
    c.on('error', cerrar);
    c.on('close', cerrar);
    proto.on('error', cerrar);
    proto.pipe(c);
    filtrarMensajes(c, (b) => proto.write(b));
  });
}

function escuchar(s: Server, ruta: string): Promise<void> {
  return new Promise<void>((res, rej) => {
    s.once('error', rej);
    s.listen(ruta, () => {
      s.off('error', rej);
      res();
    });
  });
}

function retransmitirEntrada(hijo: ChildProcess, flujo: FlujoUso, terminado: () => boolean): void {
  const stdin = hijo.stdin!;
  stdin.on('error', () => {});
  void (async () => {
    try {
      for await (const b of flujo.entrada) {
        if (terminado()) return;
        if (!stdin.write(b)) {
          await new Promise<void>((r) => {
            const hecho = () => {
              stdin.off('drain', hecho);
              stdin.off('close', hecho);
              r();
            };
            stdin.on('drain', hecho);
            stdin.on('close', hecho);
          });
        }
      }
    } catch {
      // la entrada fallo: se cierra igual
    }
    stdin.end();
  })();
}

function correr(binario: string, argv: string[], env: NodeJS.ProcessEnv, flujo: FlujoUso): Promise<number> {
  const enc = new TextEncoder();
  return new Promise<number>((resolver) => {
    let hijo: ChildProcess;
    try {
      hijo = spawn(binario, argv, { stdio: ['pipe', 'pipe', 'pipe'], env });
    } catch {
      flujo.error(enc.encode('No se pudo ejecutar el cliente ssh.\n'));
      resolver(127);
      return;
    }
    let listo = false;
    const matar = () => hijo.kill('SIGTERM');
    const fin = (c: number) => {
      if (listo) return;
      listo = true;
      flujo.senal.removeEventListener('abort', matar);
      resolver(c);
    };
    hijo.on('error', () => {
      flujo.error(enc.encode('No se pudo ejecutar el cliente ssh.\n'));
      fin(127);
    });
    hijo.on('close', (code, sig) => fin(code ?? (sig === 'SIGTERM' ? 143 : 1)));
    hijo.stdout!.on('data', (b: Buffer) => flujo.salida(b));
    hijo.stderr!.on('data', (b: Buffer) => flujo.error(b));
    if (flujo.senal.aborted) matar();
    else flujo.senal.addEventListener('abort', matar, { once: true });
    retransmitirEntrada(hijo, flujo, () => listo);
  });
}

export async function ejecutarSsh(e: Entrada, args: string[], flujo: FlujoUso, o: Opciones = {}): Promise<number> {
  if (e.tipo !== 'ssh') throw new ErrorUso('La credencial no es de tipo ssh.');
  const p = e.plantilla;
  validarPlantilla(p);
  const llave = leerLlave(e.secreto);
  const binario = o.binario ?? '/usr/bin/ssh';

  // mkdtemp crea el directorio con modo 700; se fija igual por si la umask fuera rara
  const dir = await mkdtemp(join(tmpdir(), 'santo-ssh-'));
  const conexiones = new Set<Socket>();
  let servidor: Server | undefined;
  try {
    await chmod(dir, 0o700);
    const sock = join(dir, 'agente.sock');
    const kh = join(dir, 'known_hosts');
    const idf = join(dir, 'llave.pub');
    if (Buffer.byteLength(sock) > MAX_SOCKET) throw new ErrorUso('La ruta temporal es demasiado larga para el socket del agente.');
    await writeFile(kh, `${p.huellaHost.trim()}\n`, { mode: 0o600, flag: 'wx' });
    // solo la parte publica: con IdentitiesOnly ssh usa del agente solo las llaves con IdentityFile
    await writeFile(idf, `${llave.type} ${llave.getPublicSSH().toString('base64')}\n`, { mode: 0o600, flag: 'wx' });

    servidor = servirAgente(llave, conexiones);
    await escuchar(servidor, sock);

    const argv = [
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
      '-p', String(p.puerto),
      '-l', p.usuario,
      '--', p.host,
    ];
    const comando = args.join(' ');
    if (comando !== '') argv.push(comando);
    return await correr(binario, argv, entornoMinimo(dir), flujo);
  } finally {
    if (servidor) {
      const s = servidor;
      await new Promise<void>((r) => {
        s.close(() => r());
        for (const c of conexiones) c.destroy();
      });
    }
    await rm(dir, { recursive: true, force: true });
  }
}

// opciones de ssh que rsync y git pueden pasar
const SIN_VALOR = new Set(['4', '6', 'x', 'T', 's']);
const CON_VALOR = new Set(['l', 'p', 'o', 'e']);

/** Descarta las opciones y el host que pasan rsync o git; devuelve el comando remoto. */
export function analizarEnvoltura(args: string[]): string[] {
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      i++;
      break;
    }
    if (!a.startsWith('-') || a === '-') break;
    for (let j = 1; j < a.length; j++) {
      const c = a[j]!;
      if (SIN_VALOR.has(c)) continue;
      if (CON_VALOR.has(c)) {
        if (j === a.length - 1) {
          if (i + 1 >= args.length) throw new ErrorUso(`La opción -${c} necesita un valor.`);
          i++;
        }
        break;
      }
      throw new ErrorUso(`La opción -${c} no está permitida en la envoltura ssh.`);
    }
  }
  if (i >= args.length) throw new ErrorUso('Falta el host (se ignora, pero rsync y git lo pasan siempre).');
  return args.slice(i + 1);
}

export async function ejecutarSshEnvoltura(e: Entrada, args: string[], flujo: FlujoUso, o: Opciones = {}): Promise<number> {
  return ejecutarSsh(e, analizarEnvoltura(args), flujo, o);
}
