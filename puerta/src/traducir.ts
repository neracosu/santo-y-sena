import type { Origenes } from './origenes.js';

// Traduccion de direcciones entre el sistema real y los subdominios opacos de la puerta.

export interface Mapa {
  aPuerta(urlReal: string): string | null; // null si el origen no esta permitido
  aReal(urlPuerta: string): string | null;
  pares(): Array<{ real: string; puerta: string }>; // origenes ya asignados, el mas largo primero
}

function parsear(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

export function mapaDe(origenes: Origenes, idSistema: string, esquemaPuerta: 'https' | 'http' = 'https'): Mapa {
  const wsPuerta = esquemaPuerta === 'https' ? 'wss' : 'ws';
  return {
    aPuerta(urlReal) {
      const u = parsear(urlReal);
      if (!u) return null;
      let esquemaReal = u.protocol;
      let esquema: string = esquemaPuerta;
      if (u.protocol === 'ws:' || u.protocol === 'wss:') {
        esquemaReal = u.protocol === 'wss:' ? 'https:' : 'http:';
        esquema = wsPuerta;
      }
      if (esquemaReal !== 'http:' && esquemaReal !== 'https:') return null;
      const host = origenes.hostDe(idSistema, `${esquemaReal}//${u.host}`);
      if (!host) return null;
      return `${esquema}://${host}${u.pathname}${u.search}${u.hash}`;
    },
    aReal(urlPuerta) {
      const u = parsear(urlPuerta);
      if (!u) return null;
      const r = origenes.resolver(u.hostname);
      if (!r || r.sistema.id !== idSistema) return null;
      let origen = r.origenReal;
      if (u.protocol === 'ws:' || u.protocol === 'wss:') origen = origen.replace(/^http/, 'ws');
      return `${origen}${u.pathname}${u.search}${u.hash}`;
    },
    pares() {
      return origenes
        .hermanos(idSistema)
        .map((h) => ({ real: h.origenReal, puerta: `${esquemaPuerta}://${h.host}` }))
        .sort((a, b) => b.real.length - a.real.length);
    },
  };
}

function escapar(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// el origen no puede seguir con otro caracter de host, otro puerto ni un sufijo de dominio
const FIN = String.raw`(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-]|:\d|%3A\d)`;

export function traducirTexto(texto: string, mapa: Mapa): string {
  let salida = texto;
  for (const par of mapa.pares()) {
    const real = new URL(par.real);
    const hostPuerta = par.puerta.replace(/^[a-z]+:\/\//, '');
    const literal = escapar(par.real);
    const escapada = escapar(par.real).replace(/\//g, String.raw`\\/`);
    const codificada = escapar(encodeURIComponent(par.real));
    const sinEsquema = '//' + escapar(real.host);
    const re = new RegExp(
      [literal, escapada, codificada, sinEsquema].map((a) => `(${a})${FIN}`).join('|'),
      'gi',
    );
    salida = salida.replace(re, (_m, lit, esc, cod) => {
      if (lit !== undefined) return par.puerta;
      if (esc !== undefined) return par.puerta.replace(/\//g, '\\/');
      if (cod !== undefined) return encodeURIComponent(par.puerta);
      return `//${hostPuerta}`;
    });
  }
  return salida;
}
