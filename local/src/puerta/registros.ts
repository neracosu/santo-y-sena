// Validadores y ayudas de los registros de la puerta en la boveda (spec 13.1).
import { tieneEnganosos } from '@santo-y-sena/nucleo/aprobacion-local';
import type { Entrada, Horario, Persona, Reglas, SistemaGuardado } from '../boveda.js';

const RE_ID_PERSONA = /^[A-Za-z0-9_-]{11}$/;
const RE_ID_SISTEMA = /^[a-z0-9-]{1,32}$/;
const RE_HORA = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_SENSIBLES = 16;

const esObjeto = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const esTexto = (x: unknown, min: number, max: number): x is string => typeof x === 'string' && x.length >= min && x.length <= max;
const esNombre = (x: unknown): x is string => esTexto(x, 1, 64) && !tieneEnganosos(x);

function horarioValido(x: unknown): x is Horario {
  if (!esObjeto(x)) return false;
  const { dias, desde, hasta } = x;
  if (!Array.isArray(dias) || dias.length < 1 || dias.length > 7) return false;
  if (!dias.every((d) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) return false;
  if (new Set(dias).size !== dias.length) return false;
  return typeof desde === 'string' && typeof hasta === 'string' && RE_HORA.test(desde) && RE_HORA.test(hasta) && desde !== hasta;
}

export function personaValida(x: unknown): x is Persona {
  if (!esObjeto(x)) return false;
  if (typeof x.id !== 'string' || !RE_ID_PERSONA.test(x.id)) return false;
  if (!esNombre(x.nombre)) return false;
  if (!esTexto(x.credId, 1, 2048) || !esTexto(x.spki, 1, 512)) return false;
  if (!Number.isSafeInteger(x.contador) || (x.contador as number) < 0) return false;
  if (!Array.isArray(x.sistemas) || x.sistemas.length > 32) return false;
  if (!x.sistemas.every((s) => typeof s === 'string' && RE_ID_SISTEMA.test(s))) return false;
  if (x.horario !== null && !horarioValido(x.horario)) return false;
  if (x.maxMinutos !== null && !(Number.isInteger(x.maxMinutos) && (x.maxMinutos as number) >= 15 && (x.maxMinutos as number) <= 480)) return false;
  return esTexto(x.creada, 1, 64);
}

function reglasValidas(x: unknown): x is Reglas {
  if (!esObjeto(x)) return false;
  if (!Array.isArray(x.sensibles) || x.sensibles.length > MAX_SENSIBLES) return false;
  if (!x.sensibles.every((s) => esTexto(s, 1, 64))) return false;
  if (x.descargas !== 'permitir' && x.descargas !== 'pedir' && x.descargas !== 'bloquear') return false;
  if (!Number.isInteger(x.ritmoPorMin) || (x.ritmoPorMin as number) < 30 || (x.ritmoPorMin as number) > 6000) return false;
  return x.salir === null || esTexto(x.salir, 1, 512);
}

function ipv4Interna(a: number, b: number): boolean {
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/**
 * ¿La URL apunta a este servidor? localhost o una IP literal de loopback, privada, de enlace local o CGNAT, en
 * cualquier puerto. Los puertos de cPanel, WHM y webmail (2083, 2087, 2096) de un servidor ajeno se admiten: para
 * eso estan las plantillas cpanel y whm (Ruling 28). Defensa en profundidad: la puerta tiene sus propias
 * comprobaciones (y es la unica que resuelve el nombre y conoce las direcciones del servidor). Lo que no se puede
 * leer cuenta como que si.
 */
export function apuntaAEsteServidor(inicio: string): boolean {
  let u: URL;
  try {
    u = new URL(inicio);
  } catch {
    return true;
  }
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) return ipv4Interna(Number(v4[1]), Number(v4[2]));
  if (h.startsWith('[')) {
    const v6 = h.slice(1, -1);
    if (v6 === '::' || v6 === '::1') return true;
    const primero = parseInt(v6.split(':')[0] || '0', 16);
    if ((primero & 0xfe00) === 0xfc00 || (primero & 0xffc0) === 0xfe80) return true;
    // ::ffff:7f00:1 es 127.0.0.1 escrito en IPv6
    const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
    if (m) {
      const hi = parseInt(m[1]!, 16);
      return ipv4Interna(hi >> 8, hi & 255);
    }
    return v6.startsWith('::ffff:') || v6.startsWith('64:ff9b:');
  }
  return false;
}

function inicioValido(x: unknown): x is string {
  if (!esTexto(x, 9, 2048) || !x.startsWith('https://') || /\s/.test(x) || tieneEnganosos(x)) return false;
  try {
    const u = new URL(x);
    return u.protocol === 'https:' && u.username === '' && u.password === '' && u.hostname !== '' && !apuntaAEsteServidor(x);
  } catch {
    return false;
  }
}

export function sistemaValido(x: unknown): x is SistemaGuardado {
  if (!esObjeto(x)) return false;
  if (typeof x.id !== 'string' || !RE_ID_SISTEMA.test(x.id) || x.id === 'portal') return false;
  if (!esNombre(x.nombre) || !inicioValido(x.inicio)) return false;
  if (!esTexto(x.alias, 1, 64)) return false;
  if (!Array.isArray(x.permitidos) || x.permitidos.length > 64 || !x.permitidos.every((p) => esTexto(p, 1, 253))) return false;
  if (x.plantilla !== null && x.plantilla !== 'cpanel' && x.plantilla !== 'whm' && x.plantilla !== 'wordpress') return false;
  if (x.entrada !== 'puerta' && x.entrada !== 'persona') return false;
  if (!reglasValidas(x.reglas)) return false;
  if (x.receta === null) return true;
  if (!esObjeto(x.receta)) return false;
  const r = x.receta;
  return esTexto(r.usuario, 1, 256) && esTexto(r.clave, 1, 256) && esTexto(r.boton, 1, 256) && (r.totp === null || esTexto(r.totp, 1, 256));
}

export function reglasPorDefecto(plantilla: SistemaGuardado['plantilla']): Reglas {
  return { sensibles: [], descargas: plantilla === 'cpanel' || plantilla === 'whm' ? 'pedir' : 'permitir', ritmoPorMin: 600, salir: null };
}

const aMinutos = (h: string): number => Number(h.slice(0, 2)) * 60 + Number(h.slice(3));

/** El dia (0 = domingo) en que empieza la ventana que contiene a `ahora`, o null si esta fuera. */
function diaDeVentana(h: Horario, ahora: number): { cruza: boolean; enTramoTarde: boolean } | null {
  const f = new Date(ahora);
  const m = f.getHours() * 60 + f.getMinutes();
  const d = aMinutos(h.desde);
  const a = aMinutos(h.hasta);
  if (d < a) return h.dias.includes(f.getDay()) && m >= d && m < a ? { cruza: false, enTramoTarde: false } : null;
  // cruza la medianoche: el dia listado es el que empieza la ventana
  if (m >= d && h.dias.includes(f.getDay())) return { cruza: true, enTramoTarde: true };
  if (m < a && h.dias.includes((f.getDay() + 6) % 7)) return { cruza: true, enTramoTarde: false };
  return null;
}

/** Sin horario siempre se puede; con el, solo dentro de la ventana de un dia listado. */
export function dentroDeHorario(h: Horario | null, ahora: number): boolean {
  return h === null || diaDeVentana(h, ahora) !== null;
}

/** Instante (ms) en que termina la ventana en curso; `ahora` si esta fuera; Infinity sin horario. */
export function finDeHorario(h: Horario | null, ahora: number): number {
  if (h === null) return Infinity;
  const v = diaDeVentana(h, ahora);
  if (v === null) return ahora;
  const fin = new Date(ahora);
  if (v.cruza && v.enTramoTarde) fin.setDate(fin.getDate() + 1);
  const a = aMinutos(h.hasta);
  fin.setHours(Math.floor(a / 60), a % 60, 0, 0);
  return fin.getTime();
}

/** La clave y la semilla TOTP de una credencial `web`; lanza si no lo es o el JSON no sirve. */
export function secretoWeb(e: Entrada): { clave: string; totp?: string } {
  if (e.tipo !== 'web') throw new Error('La credencial no es de tipo web.');
  let j: unknown;
  try {
    j = JSON.parse(e.secreto);
  } catch {
    throw new Error('El secreto web no es JSON.');
  }
  if (!esObjeto(j) || typeof j.clave !== 'string' || j.clave === '') throw new Error('El secreto web no trae clave.');
  if (j.totp !== undefined && (typeof j.totp !== 'string' || j.totp === '')) throw new Error('La semilla TOTP no es válida.');
  return { clave: j.clave, ...(j.totp !== undefined ? { totp: j.totp } : {}) };
}
