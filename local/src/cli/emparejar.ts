import QRCode from 'qrcode';
import { tieneEnganosos } from '@santo-y-sena/nucleo/aprobacion-local';
import { abrirDialogo, enviar, lineas, type Respuesta } from '../protocolo.js';
import type { FilaLista } from './operaciones.js';
import { ErrorCli, esSi, horaFinal, hora, linea, noConecta, pedirAgente, rutaSocket, pedirOk, type IoCompleta } from './comun.js';

// santo emparejar, santo dispositivos y santo olvidar (11.4). Los tres piden la frase en la terminal
// de la persona; emparejar ademas pide el codigo que muestra el telefono, por la misma conexion.

const PREGUNTA_CODIGO = 'Escribe el código de 6 dígitos que ves en el teléfono: ';

function nombreValido(n: string): boolean {
  return n.length >= 1 && [...n].length <= 64 && n.trim() !== '' && !tieneEnganosos(n);
}

export async function emparejar(args: string[], io: IoCompleta): Promise<number> {
  if (args.length > 1) throw new ErrorCli('Sobran argumentos. Uso: santo emparejar [nombre del teléfono]', 2);
  let nombre = args[0];
  if (nombre === undefined) {
    nombre = (await io.preguntar('Nombre para este teléfono (por ejemplo «Teléfono de Neri»): ')).trim() || 'Teléfono';
  }
  if (!nombreValido(nombre)) throw new ErrorCli('El nombre del teléfono debe tener de 1 a 64 caracteres, sin caracteres de control ni invisibles.', 2);
  const frase = await io.leerOculto('Frase de la bóveda: ');

  const socket = rutaSocket();
  let s;
  try {
    s = await abrirDialogo(socket, { op: 'emparejar', frase, nombre });
  } catch {
    throw noConecta(socket);
  }
  try {
    for await (const m of lineas(s)) {
      const msg = m as { t?: unknown; [k: string]: unknown };
      if (msg.t === 'enlace' && typeof msg.enlace === 'string') {
        const qr = await QRCode.toString(msg.enlace, { type: 'terminal', small: true });
        linea(io.salida, 'Escanea este código con la cámara del teléfono (o abre el enlace en él):');
        io.salida.write(qr);
        linea(io.salida, msg.enlace);
        const vence = typeof msg.vence === 'string' ? ` El enlace vence a las ${horaFinal(msg.vence)}` : '';
        linea(io.salida, `Esperando al teléfono…${vence}`);
      } else if (msg.t === 'aviso' && typeof msg.d === 'string') {
        linea(io.error, `Aviso: ${msg.d}`);
      } else if (msg.t === 'codigo-pedido') {
        if (typeof msg.d === 'string') linea(io.error, msg.d);
        // se quitan espacios y guiones; si no quedan 6 digitos se vuelve a pedir sin gastar el intento
        let codigo = '';
        for (;;) {
          codigo = (await io.preguntar(PREGUNTA_CODIGO)).replace(/[\s-]/g, '');
          if (/^[0-9]{6}$/.test(codigo)) break;
          linea(io.error, 'Escribe exactamente 6 dígitos.');
        }
        enviar(s, { t: 'codigo', codigo });
      } else if (msg.t === 'respuesta') {
        const r = msg as unknown as Respuesta;
        if (!r.ok) throw new ErrorCli(r.mensaje);
        const d = r.datos as { id: string; nombre: string };
        linea(io.salida, `Teléfono emparejado: «${d.nombre}» (identificador ${d.id}).`);
        linea(io.salida, 'Desde ahora puedes aprobar en el teléfono. Míralos con: santo dispositivos');
        return 0;
      }
    }
    throw new ErrorCli('El agente cerró la conexión sin terminar de emparejar; no se emparejó nada.');
  } finally {
    s.destroy();
  }
}

type FilaDispositivo = { id: string; nombre: string; creado: string };

export async function dispositivos(io: IoCompleta): Promise<number> {
  const frase = await io.leerOculto('Frase de la bóveda: ');
  const filas = (await pedirOk({ op: 'dispositivos', frase })) as FilaDispositivo[];
  if (filas.length === 0) {
    linea(io.salida, 'No hay teléfonos emparejados. Empareja uno con: santo emparejar');
    return 0;
  }
  for (const f of filas) linea(io.salida, `${f.id}  ${f.nombre}  emparejado el ${hora(f.creado)}`);
  return 0;
}

const textoSinUso = (alias: string[]): string =>
  `Sin teléfonos, no se podrán usar las credenciales que piden siempre al teléfono: ${alias.map((a) => `«${a}»`).join(', ')}. Quítales la regla con: santo politica <alias> --sin-siempre`;

// Si es el ultimo telefono, avisa y pide confirmar antes de olvidarlo: lista las credenciales que piden siempre al
// telefono, o, si no se pudo leer la lista (boveda bloqueada), dice que no se pudo comprobar. Si dispositivos falla
// (la misma frase fallaria en olvidar), termina con el error del agente sin mandar olvidar.
async function avisarSinUso(id: string, frase: string, io: IoCompleta): Promise<void> {
  const tels = await pedirAgente({ op: 'dispositivos', frase });
  if (!tels.ok) throw new ErrorCli(tels.mensaje);
  const filas = tels.datos as Array<{ id: string }>;
  if (filas.length !== 1 || filas[0]!.id !== id) return;
  const l = await pedirAgente({ op: 'lista' });
  if (l.ok) {
    const sinUso = (l.datos as FilaLista[]).filter((f) => f.politica?.siempre).map((f) => f.alias);
    if (sinUso.length === 0) return;
    linea(io.salida, `Es tu último teléfono. ${textoSinUso(sinUso)}`);
  } else {
    linea(
      io.salida,
      'Es tu último teléfono. Con la bóveda bloqueada no se puede comprobar si alguna credencial pide siempre al teléfono; si la hay, quedaría sin poder usarse. Para verlo antes, abre la bóveda con: santo desbloquear',
    );
  }
  if (!esSi(await io.preguntar('¿Continuar? (s/N) '))) throw new ErrorCli('No se olvidó ningún teléfono.');
}

export async function olvidar(args: string[], io: IoCompleta): Promise<number> {
  const uso = 'santo olvidar <id>';
  const id = args[0];
  if (id === undefined) throw new ErrorCli(`Falta el identificador del teléfono. Uso: ${uso} (míralos con: santo dispositivos)`, 2);
  if (args.length > 1) throw new ErrorCli(`Sobran argumentos. Uso: ${uso}`, 2);
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new ErrorCli(`Identificador no válido: «${id}». Míralos con: santo dispositivos`, 2);
  const frase = await io.leerOculto('Frase de la bóveda: ');
  await avisarSinUso(id, frase, io);
  const d = (await pedirOk({ op: 'olvidar', frase, id })) as { id: string; nombre: string; sinUso?: string[] };
  linea(io.salida, `Teléfono ${d.nombre ? `«${d.nombre}» ` : ''}olvidado: ya no abre la bóveda.`);
  if (d.sinUso && d.sinUso.length > 0) linea(io.salida, textoSinUso(d.sinUso));
  linea(
    io.salida,
    'Tus respaldos de la bóveda anteriores a hoy todavía tienen su ranura: si perdiste el teléfono, bórralos.',
  );
  return 0;
}
