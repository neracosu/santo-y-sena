// Cliente HTTPS de la puerta (puerta/src/api.ts, spec 13.4 y 13.5). La app habla DIRECTO con `https://<dominio>/__puerta/api/...`:
// sin cookies ni credenciales, y nunca por el relevo. Todo lo que vuelve de la puerta es dato, no codigo.
import { textoMotivo } from './logica.js';

/** Un fallo del modo miembro; `message` es siempre un texto propio (nunca un texto de la puerta ni un motivo crudo). */
export class ErrorMiembro extends Error {
  readonly motivo: string;
  constructor(motivo: string, mensaje?: string) {
    super(mensaje ?? textoMotivo(motivo));
    this.name = 'ErrorMiembro';
    this.motivo = motivo;
  }
}

/** Lo que la puerta le entrega al telefono para una entrada (13.5). `opciones` es null en modo telefono. */
export type ParaTelefono = {
  persona: string;
  sistema: string | null;
  idSistema: string | null;
  desde: string;
  creada: number;
  vence: number;
  opciones: number[] | null;
};

export const RE_DOMINIO = /^[a-z0-9.-]{1,253}$/;
const RE_ID_SISTEMA = /^[a-z0-9-]{1,32}$/;
const PLAZO_MS = 20_000;

const esObjeto = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const entero = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;

/** La url solo vale si es https del dominio guardado o de un subdominio suyo (sin usuario, sin puerto). Si no, null. */
export function urlDelDominio(url: unknown, dominio: string): string | null {
  if (typeof url !== 'string') return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '') return null;
  const h = u.hostname;
  if (h !== dominio && !h.endsWith(`.${dominio}`)) return null;
  return u.href;
}

/** Valida la forma de `paraTelefono`; cualquier desviacion es un fallo (no se firma lo que no se entiende). */
export function leerParaTelefono(x: unknown): ParaTelefono {
  if (!esObjeto(x)) throw new ErrorMiembro('invalido');
  const { persona, sistema, idSistema, desde, creada, vence, opciones } = x;
  const textoOpc = (v: unknown): v is string | null => v === null || typeof v === 'string';
  if (typeof persona !== 'string' || !textoOpc(sistema) || !textoOpc(idSistema) || typeof desde !== 'string') throw new ErrorMiembro('invalido');
  if (idSistema !== null && !RE_ID_SISTEMA.test(idSistema)) throw new ErrorMiembro('invalido');
  if (!entero(creada) || !entero(vence)) throw new ErrorMiembro('invalido');
  let ops: number[] | null = null;
  if (opciones !== null) {
    if (!Array.isArray(opciones) || opciones.length !== 3) throw new ErrorMiembro('invalido');
    if (!opciones.every((n) => Number.isInteger(n) && n >= 10 && n <= 99) || new Set(opciones).size !== 3) throw new ErrorMiembro('invalido');
    ops = opciones as number[];
  }
  return { persona, sistema, idSistema, desde, creada, vence, opciones: ops };
}

type Respuesta = Record<string, unknown> & { ok: true };

export class ClientePuerta {
  private readonly f: typeof fetch;
  constructor(private readonly dominio: string, f?: typeof fetch) {
    this.f = f ?? ((...a) => fetch(...a));
  }

  private async pedir(metodo: 'GET' | 'POST', ruta: string, cuerpo?: unknown): Promise<Respuesta> {
    let r: Response;
    try {
      r = await this.f(`https://${this.dominio}/__puerta/api/${ruta}`, {
        method: metodo,
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(PLAZO_MS),
        ...(cuerpo !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(cuerpo) } : {}),
      });
    } catch {
      throw new ErrorMiembro('red');
    }
    let j: unknown;
    try {
      j = await r.json();
    } catch {
      throw new ErrorMiembro('red');
    }
    if (!esObjeto(j) || typeof j.ok !== 'boolean') throw new ErrorMiembro('red');
    if (j.ok !== true) throw new ErrorMiembro(typeof j.motivo === 'string' ? j.motivo : 'invalido');
    return j as Respuesta;
  }

  async alta(a: { inv: string; enc: string; ct: string }): Promise<void> {
    await this.pedir('POST', 'alta', a);
  }

  /** `GET alta/<inv>`: la puerta lo limita; la app lo sondea cada 3 s o mas lento. */
  async altaEstado(inv: string): Promise<'esperando' | 'lista' | 'vencida'> {
    const e = (await this.pedir('GET', `alta/${inv}`)).estado;
    if (e !== 'esperando' && e !== 'lista' && e !== 'vencida') throw new ErrorMiembro('invalido');
    return e;
  }

  async crearEntradaTelefono(): Promise<string> {
    const id = (await this.pedir('POST', 'entrada', { modo: 'telefono' })).id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(id)) throw new ErrorMiembro('invalido');
    return id;
  }

  async abrir(id: string, credId: string): Promise<ParaTelefono> {
    return leerParaTelefono((await this.pedir('POST', `entrada/${id}/abrir`, { credId })).paraTelefono);
  }

  /** Devuelve la `url` cruda si la puerta mando una (modo telefono); quien llama la valida. */
  async aprobar(id: string, cuerpo: { asercion: object; elegido?: number }): Promise<{ url?: unknown }> {
    const r = await this.pedir('POST', `entrada/${id}/aprobar`, cuerpo);
    return 'url' in r ? { url: r.url } : {};
  }
}
