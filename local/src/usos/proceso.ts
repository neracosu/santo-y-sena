import { spawn, type ChildProcess } from 'node:child_process';
import type { Writable } from 'node:stream';
import type { FlujoUso } from '../agente.js';

export type OpcionesProceso = {
  env: NodeJS.ProcessEnv;
  // nombre del cliente en el mensaje de error («No se pudo ejecutar el cliente <nombre>.»)
  nombre: string;
  // descriptores extra a partir de fd 3
  fdsExtra?: number[];
};

// Espera a que stdin pueda recibir mas o a que se cierre.
function esperarDrenaje(stdin: Writable): Promise<void> {
  return new Promise<void>((r) => {
    const hecho = () => {
      stdin.off('drain', hecho);
      stdin.off('close', hecho);
      r();
    };
    stdin.on('drain', hecho);
    stdin.on('close', hecho);
  });
}

// Retransmite flujo.entrada al stdin del hijo con contrapresion. Se detiene cuando el hijo
// termina, aunque la entrada siga abierta (no queda esperando el siguiente trozo).
function retransmitirEntrada(hijo: ChildProcess, flujo: FlujoUso, salio: Promise<void>): void {
  const stdin = hijo.stdin!;
  stdin.on('error', () => {});
  const it = flujo.entrada[Symbol.asyncIterator]();
  const fin = salio.then(() => null);
  void (async () => {
    try {
      for (;;) {
        const r = await Promise.race([it.next(), fin]);
        if (r === null) {
          // avisa al iterador sin esperarlo: puede estar bloqueado en su siguiente trozo
          void Promise.resolve(it.return?.()).catch(() => {});
          return;
        }
        if (r.done) break;
        if (!stdin.write(r.value)) await Promise.race([esperarDrenaje(stdin), fin]);
      }
    } catch {
      // la entrada fallo: se cierra igual
    }
    stdin.end();
  })();
}

/**
 * Lanza el cliente, retransmite stdin/stdout/stderr con el flujo y devuelve su codigo:
 * 127 si no se pudo lanzar, 143 si se aborto con SIGTERM. El spawn ocurre de forma sincrona
 * dentro de la llamada, asi que el llamador puede cerrar sus fds extra al volver.
 */
export function correrProceso(binario: string, argv: string[], flujo: FlujoUso, o: OpcionesProceso): Promise<number> {
  const enc = new TextEncoder();
  const fallo = () => flujo.error(enc.encode(`No se pudo ejecutar el cliente ${o.nombre}.\n`));
  return new Promise<number>((resolver) => {
    let hijo: ChildProcess;
    try {
      hijo = spawn(binario, argv, { stdio: ['pipe', 'pipe', 'pipe', ...(o.fdsExtra ?? [])], env: o.env });
    } catch {
      fallo();
      resolver(127);
      return;
    }
    let avisarSalida!: () => void;
    const salio = new Promise<void>((r) => (avisarSalida = r));
    let listo = false;
    const matar = () => hijo.kill('SIGTERM');
    const fin = (c: number) => {
      if (listo) return;
      listo = true;
      flujo.senal.removeEventListener('abort', matar);
      avisarSalida();
      resolver(c);
    };
    hijo.on('error', () => {
      fallo();
      fin(127);
    });
    hijo.on('close', (code, sig) => fin(code ?? (sig === 'SIGTERM' ? 143 : 1)));
    hijo.stdout!.on('data', (b: Buffer) => flujo.salida(b));
    hijo.stderr!.on('data', (b: Buffer) => flujo.error(b));
    if (flujo.senal.aborted) matar();
    else flujo.senal.addEventListener('abort', matar, { once: true });
    retransmitirEntrada(hijo, flujo, salio);
  });
}
