import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Vale as ValeFirmado } from '@santo-y-sena/nucleo/puerta';

// Pases y vales de la puerta: todo el estado de autenticacion del proxy, solo en memoria.
// El navegador nunca recibe la sesion del sistema real; recibe un pase corto y revocable
// atado a un subdominio opaco y a una IP.

export const COOKIE_PASE = '__Host-sys-pase';

const DURA_PASE_MS = 15 * 60_000;
const JORNADA_MS = 8 * 60 * 60_000;
const VIDA_VALE_MS = 60_000;
const TOPE_VALES = 10_000;
const TOPE_PASES = 100_000;
const BARRIDO_CADA_MS = 30_000;

// 32 bytes en base64url sin relleno = 43 caracteres.
const FORMA = /^[A-Za-z0-9_-]{43}$/;

interface Vale {
  hash: Buffer;
  persona: string;
  idSistema: string;
  host: string;
  vence: number;
  ip?: string; // vale de salto: solo lo canjea la IP del pase que lo pidio
  tope?: number; // vale de salto: el pase nuevo hereda el tope de jornada del que lo pidio
}
interface Pase {
  hash: Buffer;
  persona: string;
  idSistema: string;
  host: string;
  ip: string;
  vence: number;
  tope: number; // creacion + jornada: la renovacion nunca lo pasa
  entrada?: string; // pase de portal: la entrada aprobada con la que se piden vales (13.6)
}

// Las tablas se indexan por SHA-256 del valor (longitud constante, irreversible): una busqueda
// por clave no filtra por tiempo ningun prefijo del secreto, porque el atacante no controla el
// hash. Ademas se confirma con timingSafeEqual sobre los hashes.
const huella = (v: string): Buffer => createHash('sha256').update(v, 'utf8').digest();
const clave = (h: Buffer): string => h.toString('hex');
const aleatorio = (): string => randomBytes(32).toString('base64url');

export class Pases {
  private readonly reloj: () => number;
  private readonly duraMs: number;
  private readonly jornadaMs: number;
  private readonly vales = new Map<string, Vale>();
  private readonly pases = new Map<string, Pase>();
  // idVale (hex) de los vales firmados ya presentados -> su vence: un solo uso (13.6)
  private readonly firmados = new Map<string, number>();
  private ultimoBarrido: number;

  constructor(o: { reloj?: () => number; duraMs?: number; jornadaMs?: number } = {}) {
    this.reloj = o.reloj ?? Date.now;
    this.duraMs = o.duraMs ?? DURA_PASE_MS;
    this.jornadaMs = o.jornadaMs ?? JORNADA_MS;
    this.ultimoBarrido = this.reloj();
  }

  crearVale(persona: string, idSistema: string, host: string): string {
    if (!/^[A-Za-z0-9._@-]{1,64}$/.test(persona)) throw new Error('Persona inválida'); // las llaves la unen con \0
    return this.nuevoVale({ persona, idSistema, host });
  }

  // Vale para saltar a un host hermano con el pase vigente de `host`: hereda su IP y su tope de jornada,
  // asi que saltar de un origen a otro no reinicia las 8 h ni suelta la atadura a la IP. null si el pase
  // no vale (otra IP, otro host, vencido). Lanza si hay demasiados vales pendientes.
  valeDeSalto(pase: string, host: string, ip: string, destino: string): string | null {
    const p = this.buscar(pase, host, ip);
    if (!p) return null;
    return this.nuevoVale({ persona: p.persona, idSistema: p.idSistema, host: destino, ip: p.ip, tope: p.tope });
  }

  private nuevoVale(v: Omit<Vale, 'hash' | 'vence'>): string {
    this.barridoPerezoso();
    if (this.vales.size >= TOPE_VALES) {
      this.barrer();
      if (this.vales.size >= TOPE_VALES) throw new Error('Demasiados vales pendientes');
    }
    const valor = aleatorio();
    const hash = huella(valor);
    this.vales.set(clave(hash), { ...v, hash, vence: this.reloj() + VIDA_VALE_MS });
    return valor;
  }

  // Devuelve el valor del pase, o null. El vale se borra en todo intento que lo encuentre.
  canjear(vale: string, host: string, ip: string): string | null {
    this.barridoPerezoso();
    if (typeof vale !== 'string' || !FORMA.test(vale)) return null;
    const hash = huella(vale);
    const k = clave(hash);
    const v = this.vales.get(k);
    if (!v) return null;
    this.vales.delete(k);
    const ahora = this.reloj();
    if (!timingSafeEqual(v.hash, hash)) return null;
    if (ahora > v.vence || v.host !== host) return null;
    if (v.ip !== undefined && v.ip !== ip) return null;
    const tope = Math.min(ahora + this.jornadaMs, v.tope ?? Infinity);
    if (ahora > tope) return null;
    if (this.pases.size >= TOPE_PASES) {
      this.barrer();
      if (this.pases.size >= TOPE_PASES) return null; // falla cerrado
    }
    const valor = aleatorio();
    const ph = huella(valor);
    this.pases.set(clave(ph), {
      hash: ph,
      persona: v.persona,
      idSistema: v.idSistema,
      host,
      ip,
      vence: Math.min(ahora + this.duraMs, tope),
      tope,
    });
    return valor;
  }

  /**
   * Canje de un vale firmado por el agente (13.6), ya verificado con pkVales por quien llama. El pase nace con el
   * tope del vale y atado a su IP. El vale queda gastado en todo intento sin vencer, valga o no: otro host, otra IP
   * u otro sistema lo consumen igual. `idSistema` es el sistema del host donde se canjea. `admitida` dice si la
   * puerta sabe que esa persona sigue adentro en ese sistema (no cortada, existe, lo tiene).
   */
  canjearFirmado(v: ValeFirmado, host: string, ip: string, idSistema: string, admitida: (idPersona: string, idSistema: string) => boolean = () => true, entrada?: string): string | null {
    this.barridoPerezoso();
    const ahora = this.reloj();
    if (ahora > v.vence) return null;
    const id = Buffer.from(v.id).toString('hex');
    if (this.firmados.has(id)) return null;
    if (this.firmados.size >= TOPE_VALES) {
      this.barrer();
      if (this.firmados.size >= TOPE_VALES) return null; // falla cerrado
    }
    this.firmados.set(id, v.vence);
    if (v.host !== host || v.ip !== ip || v.idSistema !== idSistema) return null;
    if (!/^[A-Za-z0-9_-]{11}$/.test(v.idPersona) || !admitida(v.idPersona, idSistema)) return null;
    const tope = Math.min(v.tope, ahora + this.jornadaMs);
    if (ahora > tope) return null;
    if (this.pases.size >= TOPE_PASES) {
      this.barrer();
      if (this.pases.size >= TOPE_PASES) return null;
    }
    const valor = aleatorio();
    const ph = huella(valor);
    this.pases.set(clave(ph), {
      hash: ph, persona: v.idPersona, idSistema, host, ip, vence: Math.min(ahora + this.duraMs, tope), tope,
      ...(entrada !== undefined ? { entrada } : {}),
    });
    return valor;
  }

  // Valida y renueva. Otra IP o otro host dan null sin renovar ni revocar.
  verificar(
    pase: string | undefined,
    host: string,
    ip: string,
  ): { persona: string; idSistema: string } | null {
    if (typeof pase !== 'string' || !FORMA.test(pase)) return null;
    const hash = huella(pase);
    const k = clave(hash);
    const p = this.pases.get(k);
    if (!p) return null;
    const ahora = this.reloj();
    if (ahora > p.vence || ahora > p.tope) {
      this.pases.delete(k);
      return null;
    }
    if (!timingSafeEqual(p.hash, hash)) return null;
    if (p.host !== host || p.ip !== ip) return null;
    p.vence = Math.min(ahora + this.duraMs, p.tope);
    return { persona: p.persona, idSistema: p.idSistema };
  }

  // Lo mismo que `verificar`, pero sin efectos: no renueva ni borra nada. Para revisar un pase sin darle vida.
  vigente(pase: string | undefined, host: string, ip: string): boolean {
    return this.buscar(pase, host, ip) !== null;
  }

  private buscar(pase: string | undefined, host: string, ip: string): Pase | null {
    if (typeof pase !== 'string' || !FORMA.test(pase)) return null;
    const hash = huella(pase);
    const p = this.pases.get(clave(hash));
    if (!p) return null;
    const ahora = this.reloj();
    if (ahora > p.vence || ahora > p.tope) return null;
    return timingSafeEqual(p.hash, hash) && p.host === host && p.ip === ip ? p : null;
  }

  // La entrada aprobada de un pase de portal (sin renovarlo), o null si el pase no vale.
  entradaDe(pase: string | undefined, host: string, ip: string): string | null {
    return this.buscar(pase, host, ip)?.entrada ?? null;
  }

  // Cierra un solo pase (el que presenta quien sale).
  cerrar(pase: string | undefined): void {
    if (typeof pase === 'string' && FORMA.test(pase)) this.pases.delete(clave(huella(pase)));
  }

  // Cierra los pases de la persona (todos, o solo los de un sistema) y sus vales pendientes.
  revocar(persona: string, idSistema?: string): number {
    let cerrados = 0;
    for (const [k, p] of this.pases) {
      if (p.persona === persona && (idSistema === undefined || p.idSistema === idSistema)) {
        this.pases.delete(k);
        cerrados++;
      }
    }
    for (const [k, v] of this.vales) {
      if (v.persona === persona && (idSistema === undefined || v.idSistema === idSistema)) {
        this.vales.delete(k);
      }
    }
    return cerrados;
  }

  // (persona, sistema) de cada pase vivo
  pares(): Array<[string, string]> {
    const ahora = this.reloj();
    return [...this.pases.values()].filter((p) => ahora <= p.vence && ahora <= p.tope).map((p) => [p.persona, p.idSistema] as [string, string]);
  }

  // Cierra los pases y vales de todas las personas en un sistema (el sistema se quito).
  revocarSistema(idSistema: string): number {
    let cerrados = 0;
    for (const [k, p] of this.pases) {
      if (p.idSistema === idSistema) {
        this.pases.delete(k);
        cerrados++;
      }
    }
    for (const [k, v] of this.vales) if (v.idSistema === idSistema) this.vales.delete(k);
    return cerrados;
  }

  cabeceraSetCookie(pase: string): string {
    const seg = Math.floor(this.duraMs / 1000);
    return `${COOKIE_PASE}=${pase}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${seg}`;
  }

  cabeceraBorrar(): string {
    return `${COOKIE_PASE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
  }

  // Purga vales y pases vencidos.
  barrer(): void {
    const ahora = this.reloj();
    this.ultimoBarrido = ahora;
    for (const [k, v] of this.vales) if (ahora > v.vence) this.vales.delete(k);
    for (const [k, p] of this.pases) if (ahora > p.vence || ahora > p.tope) this.pases.delete(k);
    for (const [k, vence] of this.firmados) if (ahora > vence) this.firmados.delete(k);
  }

  tamano(): { pases: number; vales: number } {
    return { pases: this.pases.size, vales: this.vales.size };
  }

  // Sin temporizadores: el barrido corre de paso cuando hay trafico.
  private barridoPerezoso(): void {
    if (this.reloj() - this.ultimoBarrido >= BARRIDO_CADA_MS) this.barrer();
  }
}
