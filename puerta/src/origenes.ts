import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { getPublicSuffix } from 'tough-cookie';
import type { Sistema } from './tipos.js';

// Dominio "registrable" de un host. Hosts IP y de una sola etiqueta (127.0.0.1, localhost)
// son su propio dominio: solo se permite exactamente ese host.
function dominioDe(host: string): string {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(h) !== 0) return h;
  // tough-cookie usa la PSL con sufijos privados (herokuapp.com, github.io): devuelve el dominio registrable
  return getPublicSuffix(h, { allowSpecialUseDomain: true, ignoreError: true }) ?? h;
}

function hostDeOrigen(origen: string): { origen: string; host: string } | null {
  let u: URL;
  try {
    u = new URL(origen);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return { origen: u.origin, host: u.hostname };
}

// Dominios registrables que un sistema permite: el de `inicio` y los `permitidos`.
function dominiosDe(s: Sistema): Set<string> {
  const dominios = new Set<string>();
  const inicio = hostDeOrigen(s.inicio);
  if (inicio) dominios.add(dominioDe(inicio.host));
  for (const p of s.permitidos ?? []) dominios.add(dominioDe(p));
  return dominios;
}

// true si el host cae en un dominio registrable permitido del sistema (misma regla que `hostDe`).
export function hostPermitido(s: Sistema, host: string): boolean {
  return dominiosDe(s).has(dominioDe(host));
}

// Donde puede ir la clave (receta ensenada o de plantilla en Chromium, y la ficha del escalon 4): el ORIGEN EXACTO de
// `inicio`, o el origen https (puerto por defecto) de un host listado tal cual en `permitidos`. Un subdominio cualquiera
// u otro puerto no.
export function origenConClave(s: Sistema, u: URL): boolean {
  if (u.origin === 'null') return false;
  let inicio: URL;
  try {
    inicio = new URL(s.inicio);
  } catch {
    return false;
  }
  if (u.origin === inicio.origin) return true;
  if (u.protocol !== 'https:' || u.port !== '') return false;
  const host = u.hostname.toLowerCase();
  return (s.permitidos ?? []).some((p) => p.toLowerCase() === host);
}

interface Entrada {
  sistema: Sistema;
  origenReal: string;
}

const TOPE_POR_SISTEMA = 64;

export class Origenes {
  private readonly porId = new Map<string, Sistema>();
  private readonly porHost = new Map<string, Entrada>();
  private readonly permitidos = new Map<string, Set<string>>();

  private readonly dominio: string;

  constructor(
    dominio: string,
    private readonly secreto: Uint8Array,
    sistemas: Sistema[],
  ) {
    this.dominio = dominio.toLowerCase();
    this.reemplazar(sistemas);
  }

  /**
   * Cambia la lista de sistemas (la manda el agente con cada `config`). Los hosts de los sistemas que siguen se
   * conservan (los marcadores y los pases siguen valiendo) salvo los de un dominio que el sistema ya no permite;
   * los de los sistemas quitados desaparecen. Lanza, sin cambiar nada, con un id invalido o repetido.
   */
  reemplazar(sistemas: Sistema[]): void {
    const nuevos = new Map<string, Sistema>();
    for (const s of sistemas) {
      if (!/^[a-z0-9-]{1,32}$/.test(s.id)) throw new Error(`Identificador de sistema inválido: «${s.id}»`);
      if (nuevos.has(s.id)) throw new Error(`Identificador de sistema repetido: «${s.id}»`);
      nuevos.set(s.id, s);
    }
    this.porId.clear();
    this.permitidos.clear();
    for (const s of nuevos.values()) {
      this.porId.set(s.id, s);
      this.permitidos.set(s.id, dominiosDe(s));
    }
    for (const [host, e] of [...this.porHost]) {
      const s = nuevos.get(e.sistema.id);
      const o = hostDeOrigen(e.origenReal);
      if (!s || !o || !this.permitidos.get(s.id)!.has(dominioDe(o.host))) this.porHost.delete(host);
      else e.sistema = s;
    }
    // el origen de inicio queda registrado de entrada: un marcador sobrevive a un reinicio
    for (const s of this.porId.values()) {
      const inicio = hostDeOrigen(s.inicio);
      if (inicio) this.hostDe(s.id, inicio.origen);
    }
  }

  ids(): string[] {
    return [...this.porId.keys()];
  }

  hostDe(idSistema: string, origenReal: string): string | null {
    const sistema = this.porId.get(idSistema);
    if (!sistema) return null;
    const o = hostDeOrigen(origenReal);
    if (!o) return null;
    if (!this.permitidos.get(idSistema)!.has(dominioDe(o.host))) return null;
    const hmac = createHmac('sha256', this.secreto).update(`${idSistema}\n${o.origen}`).digest('hex').slice(0, 10);
    const host = `p-${hmac}.${this.dominio}`;
    const previo = this.porHost.get(host);
    if (previo && (previo.sistema.id !== idSistema || previo.origenReal !== o.origen)) return null; // colision
    if (!previo) {
      if (this.hermanos(idSistema).length >= TOPE_POR_SISTEMA) return null;
      this.porHost.set(host, { sistema, origenReal: o.origen });
    }
    return host;
  }

  resolver(host: string): { sistema: Sistema; origenReal: string } | null {
    const e = this.porHost.get(host.toLowerCase());
    return e ? { sistema: e.sistema, origenReal: e.origenReal } : null;
  }

  hermanos(idSistema: string): Array<{ host: string; origenReal: string }> {
    const salida: Array<{ host: string; origenReal: string }> = [];
    for (const [host, e] of this.porHost) if (e.sistema.id === idSistema) salida.push({ host, origenReal: e.origenReal });
    return salida;
  }

  sistema(id: string): Sistema | undefined {
    return this.porId.get(id);
  }
}
