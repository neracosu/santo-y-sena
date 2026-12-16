import { openSync, closeSync } from 'node:fs';
import { ReadStream, WriteStream } from 'node:tty';
import { StringDecoder } from 'node:string_decoder';
import { ErrorCancelado, ErrorSinTerminal } from './comun.js';

/**
 * Edicion minima de una linea en modo crudo: Enter termina, borrar quita el ultimo caracter,
 * Ctrl+U limpia, Ctrl+C cancela y Ctrl+D en una linea vacia cancela. Los demas controles se
 * ignoran. `eco` recibe lo que hay que mostrar (nada en las lecturas ocultas).
 */
export class EditorLinea {
  private parcial: string[] = [];
  constructor(private readonly eco: (t: string) => void = () => {}) {}

  // Devuelve la linea si se completo y lo que sobra de los datos; undefined si falta.
  alimentar(datos: string): { linea: string; resto: string } | undefined {
    const cs = [...datos];
    for (let i = 0; i < cs.length; i++) {
      const c = cs[i]!;
      if (c === '\r' || c === '\n') {
        let j = i + 1;
        if (c === '\r' && cs[j] === '\n') j++;
        const linea = this.parcial.join('');
        this.parcial = [];
        return { linea, resto: cs.slice(j).join('') };
      }
      if (c === '\u0003') throw new ErrorCancelado();
      if (c === '\u0004') {
        if (this.parcial.length === 0) throw new ErrorCancelado();
        continue;
      }
      if (c === '\u007f' || c === '\b') {
        if (this.parcial.pop() !== undefined) this.eco('\b \b');
        continue;
      }
      if (c === '\u0015') {
        this.eco('\b \b'.repeat(this.parcial.length));
        this.parcial = [];
        continue;
      }
      if (c < ' ') continue;
      this.parcial.push(c);
      this.eco(c);
    }
    return undefined;
  }
}

export type Terminal = {
  leerOculto: (pregunta: string) => Promise<string>;
  preguntar: (pregunta: string) => Promise<string>;
  cerrar: () => void;
};

/**
 * Terminal real: abre /dev/tty (no la entrada estandar, que puede venir de una tuberia).
 * Si el proceso no tiene terminal (la IA, cron), lanza ErrorSinTerminal. Lo que sobra de un
 * pegado de varias lineas queda pendiente para la siguiente lectura.
 */
export function crearTerminal(): Terminal {
  let ent: ReadStream | undefined;
  let sal: WriteStream | undefined;
  let pendiente = '';
  const dec = new StringDecoder('utf8');

  function abrir(): { ent: ReadStream; sal: WriteStream } {
    if (ent && sal) return { ent, sal };
    let fdL: number;
    let fdE: number;
    try {
      fdL = openSync('/dev/tty', 'r');
    } catch {
      throw new ErrorSinTerminal();
    }
    try {
      fdE = openSync('/dev/tty', 'w');
    } catch {
      closeSync(fdL);
      throw new ErrorSinTerminal();
    }
    ent = new ReadStream(fdL);
    sal = new WriteStream(fdE);
    ent.pause();
    return { ent, sal };
  }

  async function leer(pregunta: string, oculto: boolean): Promise<string> {
    const t = abrir();
    t.sal.write(pregunta);
    const ed = new EditorLinea(oculto ? () => {} : (x) => t.sal.write(x));
    t.ent.setRawMode(true);
    try {
      const previo = pendiente;
      pendiente = '';
      const r = ed.alimentar(previo);
      if (r) {
        pendiente = r.resto;
        return r.linea;
      }
      return await new Promise<string>((res, rej) => {
        const limpiar = () => {
          t.ent.off('data', alDato);
          t.ent.off('end', alFin);
          t.ent.off('error', alFin);
          t.ent.pause();
        };
        const alDato = (b: Buffer) => {
          try {
            const r2 = ed.alimentar(dec.write(b));
            if (!r2) return;
            limpiar();
            pendiente = r2.resto;
            res(r2.linea);
          } catch (e) {
            limpiar();
            rej(e);
          }
        };
        const alFin = () => {
          limpiar();
          rej(new ErrorCancelado());
        };
        t.ent.on('data', alDato);
        t.ent.once('end', alFin);
        t.ent.once('error', alFin);
        t.ent.resume();
      });
    } finally {
      t.ent.setRawMode(false);
      t.sal.write('\n');
    }
  }

  return {
    leerOculto: (p) => leer(p, true),
    preguntar: (p) => leer(p, false),
    cerrar: () => {
      ent?.destroy();
      sal?.destroy();
      ent = sal = undefined;
    },
  };
}
