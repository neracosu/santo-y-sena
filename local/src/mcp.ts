import { readFileSync } from 'node:fs';
import type { Duplex } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { abrirUso, ESPERANDO_TELEFONO, lineas, pedir, type Mensaje, type UsoTipo } from './protocolo.js';
import { mandar, mandarBytes } from './cli/uso.js';
import { textoLista, type FilaLista } from './cli/operaciones.js';
import { noConecta } from './cli/comun.js';

const DESCRIPCION =
  'Usa credenciales por alias sin ver su valor. Si falta permiso, pídeselo a la persona con el comando que indica la respuesta. Nivel Blindado: las claves viven en otro usuario del sistema. Mientras un permiso esté vigente, cualquier programa que corra como este usuario puede usarlo. Las credenciales pueden tener un horario y un tope de usos por hora; si un uso se rechaza por eso, avisa a la persona y no lo reintentes.';

export const TOPE_SALIDA = 100 * 1024;
const TIEMPO_DEFECTO_S = 120;
const TIEMPO_MAX_S = 600;
const CODIGO_TIEMPO = 124;

/** Ruta del package.json de local: tanto desde src/ como desde dist/ queda en ../package.json. */
export function rutaPaquete(base: string | URL = import.meta.url): URL {
  return new URL('../package.json', base);
}

function version(): string {
  try {
    const v = (JSON.parse(readFileSync(rutaPaquete(), 'utf8')) as { version?: unknown }).version;
    if (typeof v === 'string') return v;
  } catch {
    // sin package.json legible se informa 0.0.0
  }
  return '0.0.0';
}

type Resultado = { content: { type: 'text'; text: string }[]; isError?: boolean };
const texto = (t: string, error = false): Resultado => ({ content: [{ type: 'text', text: t }], ...(error ? { isError: true } : {}) });

const tiempo_s = z
  .number()
  .int()
  .min(1)
  .max(TIEMPO_MAX_S)
  .optional()
  .describe(`Tiempo máximo en segundos (por defecto ${TIEMPO_DEFECTO_S}, máximo ${TIEMPO_MAX_S}).`);

type Uso = { alias: string; uso: UsoTipo; args: string[]; entrada: string; tiempoS: number | undefined };

// Corre un uso por el agente y arma el texto de respuesta. Nunca cierra el socket por su cuenta
// (el agente toma el cierre como abandono): manda fin-entrada y lo destruye al terminar.
async function usar(ruta: string, u: Uso): Promise<Resultado> {
  const segundos = u.tiempoS ?? TIEMPO_DEFECTO_S;
  let s: Duplex;
  try {
    s = await abrirUso(ruta, { op: 'usar', alias: u.alias, uso: u.uso, args: u.args, origen: 'mcp', limiteMs: segundos * 1000 });
  } catch {
    return texto(noConecta(ruta).message, true);
  }
  s.on('error', () => {});
  let agotado = false;
  const reloj = setTimeout(() => {
    agotado = true;
    s.destroy();
  }, segundos * 1000);

  mandarBytes(s, Buffer.from(u.entrada));
  mandar(s, { t: 'fin-entrada' });

  const salida: Buffer[] = [];
  const errores: Buffer[] = [];
  let usados = 0;
  let cortado = false;
  let codigo: number | undefined;
  let rechazo: string | undefined;
  // el agente espero la aprobacion del telefono: como la llamada es bloqueante, se dice al final
  let esperando = false;
  const guardar = (a: Buffer[], b: Buffer) => {
    if (cortado) return; // se sigue leyendo hasta el final, sin guardar
    const queda = TOPE_SALIDA - usados;
    if (b.length > queda) {
      if (queda > 0) a.push(b.subarray(0, queda));
      usados = TOPE_SALIDA;
      cortado = true;
    } else {
      a.push(b);
      usados += b.length;
    }
  };
  try {
    for await (const m of lineas(s)) {
      const msg = m as Mensaje;
      if (msg.t === 'salida') guardar(salida, Buffer.from(msg.d, 'base64'));
      else if (msg.t === 'error') guardar(errores, Buffer.from(msg.d, 'base64'));
      else if (msg.t === 'esperando') esperando = true;
      else if (msg.t === 'codigo') {
        codigo = msg.n;
        break;
      } else if (msg.t === 'respuesta') {
        if (msg.ok) codigo = 0;
        else rechazo = msg.mensaje;
        break;
      }
    }
  } catch {
    // el socket se corto: por el tope de tiempo o porque el agente se fue
  } finally {
    clearTimeout(reloj);
    s.destroy();
  }

  if (rechazo !== undefined) return texto(esperando ? `${ESPERANDO_TELEFONO}\n${rechazo}` : rechazo, true);
  if (agotado) codigo = CODIGO_TIEMPO;
  else if (codigo === undefined) return texto('Se perdió la conexión con el agente.', true);

  const partes = esperando ? [ESPERANDO_TELEFONO, `código: ${codigo}`] : [`código: ${codigo}`];
  if (agotado) partes.push(`[tiempo agotado tras ${segundos} s]`);
  partes.push('--- salida ---', Buffer.concat(salida).toString('utf8'));
  if (errores.length > 0) partes.push('--- errores ---', Buffer.concat(errores).toString('utf8'));
  if (cortado) partes.push('[salida cortada en 100 KB]');
  return texto(partes.join('\n'), codigo !== 0);
}

export function crearServidorMcp(rutaSocket: string): McpServer {
  const server = new McpServer({ name: 'santo', version: version() }, { instructions: DESCRIPCION });

  server.registerTool(
    'lista',
    { description: 'Lista las credenciales (alias, tipo, destino y si hay permiso vigente). Nunca muestra valores.' },
    async () => {
      try {
        const r = await pedir(rutaSocket, { op: 'lista' });
        if (!r.ok) return texto(r.mensaje, true);
        return texto(textoLista(r.datos as FilaLista[]));
      } catch {
        return texto(noConecta(rutaSocket).message, true);
      }
    },
  );

  server.registerTool(
    'ssh',
    {
      description: 'Corre un comando en el servidor de un alias ssh. La clave la pone el agente; no la ves.',
      inputSchema: { alias: z.string(), comando: z.string().describe('Comando remoto, como una sola cadena.'), tiempo_s },
    },
    ({ alias, comando, tiempo_s: t }) => usar(rutaSocket, { alias, uso: 'ssh', args: [comando], entrada: '', tiempoS: t }),
  );

  server.registerTool(
    'mysql',
    {
      description:
        'Ejecuta SQL con un alias mysql. El sql va tal cual al servidor (una o varias sentencias); no hay comandos del cliente mysql (connect, source, \\r...). Salida por lotes con tabuladores, como mysql -B.',
      inputSchema: {
        alias: z.string(),
        sql: z.string(),
        base: z.string().optional().describe('Base de datos por defecto (una de las de la credencial).'),
        opciones: z.array(z.string()).optional().describe('Opciones: -N (sin cabecera), -t (tabla), -v (Query OK).'),
        tiempo_s,
      },
    },
    ({ alias, sql, base, opciones, tiempo_s: t }) =>
      usar(rutaSocket, { alias, uso: 'mysql', args: [...(opciones ?? []), ...(base !== undefined ? [base] : [])], entrada: sql, tiempoS: t }),
  );

  server.registerTool(
    'http',
    {
      description:
        'Hace una petición http con un alias http; el agente pone la autenticación. La ruta es la ruta completa en el host, incluido el prefijo base (por ejemplo /v1/clientes si la base termina en /v1).',
      inputSchema: {
        alias: z.string(),
        metodo: z.string().describe('GET, POST, PUT, PATCH, DELETE...'),
        ruta: z.string().describe('Ruta completa en el host, incluido el prefijo base.'),
        cuerpo: z.string().optional(),
        cabeceras: z.record(z.string(), z.string()).optional(),
        tiempo_s,
      },
    },
    ({ alias, metodo, ruta, cuerpo, cabeceras, tiempo_s: t }) => {
      const args = [metodo, ruta];
      if (cuerpo !== undefined) args.push('--cuerpo', '-');
      for (const [k, v] of Object.entries(cabeceras ?? {})) args.push('--cabecera', `${k}:${v}`);
      return usar(rutaSocket, { alias, uso: 'http', args, entrada: cuerpo ?? '', tiempoS: t });
    },
  );

  server.registerTool(
    'generar_mysql',
    {
      description:
        'Pide crear un usuario MySQL por cPanel con una credencial http cpanel. La persona lo aprueba en su teléfono y ahí ve la clave una sola vez; tú recibes solo el alias nuevo. Nunca da todos los permisos.',
      inputSchema: {
        admin: z.string().describe('Alias de la credencial http con la forma cpanel.'),
        nuevo: z.string().optional().describe('Alias de la credencial nueva (por defecto, el valor de `usuario` tal como lo escribiste).'),
        usuario: z.string().describe('Nombre del usuario MySQL; el prefijo de la cuenta se agrega si falta.'),
        base: z.string().describe('Nombre de la base de datos existente; el prefijo se agrega si falta.'),
        solo_lectura: z.boolean().optional().describe('Solo SELECT (por defecto, SELECT, INSERT, UPDATE y DELETE).'),
      },
    },
    async ({ admin, nuevo, usuario, base, solo_lectura }) => {
      let esperando = false;
      try {
        const r = await pedir(
          rutaSocket,
          { op: 'generar', tipo: 'mysql', admin, ...(nuevo !== undefined ? { nuevo } : {}), usuario, base, soloLectura: solo_lectura ?? false, origen: 'mcp' },
          (m) => {
            if (m.t === 'esperando') esperando = true;
          },
        );
        if (!r.ok) return texto(esperando ? `${ESPERANDO_TELEFONO}\n${r.mensaje}` : r.mensaje, true);
        const alias = (r.datos as { alias: string }).alias;
        return texto(`Listo: credencial «${alias}» creada. La clave la ves una sola vez en tu teléfono.`);
      } catch {
        return texto(noConecta(rutaSocket).message, true);
      }
    },
  );

  return server;
}
