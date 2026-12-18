// Autoridad de la puerta dentro del agente (spec 13.1 y 13.2): personas y sistemas viven en la boveda;
// fuera de ella solo cortadas.json. Lo que da acceso lo aprueba el dueño y llega aqui por `aplicar`.
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { b64u } from '@santo-y-sena/nucleo/primitivas';
import { tieneEnganosos } from '@santo-y-sena/nucleo/aprobacion-local';
import type { Contenido, Persona, SistemaGuardado } from '../boveda.js';
import { escribirAtomico600 } from '../telefonos.js';
import { personaValida, sistemaValido } from './registros.js';

export type Evento = { t: 'config' } | { t: 'cortar'; idPersona: string; idSistema?: string } | { t: 'bloqueada' };

export type TipoPuerta = 'persona' | 'sistema' | 'jornada' | 'ruta-web';

export const MAX_PERSONAS = 64;
export const MAX_SISTEMAS = 32;
export const VIGENCIA_RUTA_MS = 10 * 60_000;

const RE_ID_PERSONA = /^[A-Za-z0-9_-]{11}$/;
const RE_ID_SISTEMA = /^[a-z0-9-]{1,32}$/;
const RE_CODIGO = /^\d{6}$/;
const RE_METODO = /^[A-Z]{1,16}$/;

const DETALLE_INVALIDO = 'La solicitud no es válida.';
const SIN_BOVEDA = 'La bóveda no se pudo leer.';

const esObjeto = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const esTexto = (x: unknown, min: number, max: number): x is string => typeof x === 'string' && x.length >= min && x.length <= max;
const esNombre = (x: unknown): x is string => esTexto(x, 1, 64) && !tieneEnganosos(x);
const esIdSistema = (x: unknown): x is string => typeof x === 'string' && RE_ID_SISTEMA.test(x) && x !== 'portal';
const esListaSistemas = (x: unknown, min: number): x is string[] =>
  Array.isArray(x) && x.length >= min && x.length <= MAX_SISTEMAS && x.every(esIdSistema) && new Set(x).size === x.length;
const mismasClaves = (o: Record<string, unknown>, claves: string[]): boolean => {
  const k = Object.keys(o);
  return k.length === claves.length && claves.every((c) => k.includes(c));
};

/** Valida el `detalle` de P2 sin tocar la boveda: lo que no cumple no llega al telefono. true o el motivo. */
export function validarDetalle(tipo: TipoPuerta | 'desbloquear', d: Record<string, unknown>): true | string {
  const mal = DETALLE_INVALIDO;
  switch (tipo) {
    case 'desbloquear':
      return mismasClaves(d, ['jornada']) && esListaSistemas(d.jornada, 1) ? true : mal;
    case 'jornada':
      return mismasClaves(d, ['sistemas']) && esListaSistemas(d.sistemas, 1) ? true : mal;
    case 'ruta-web':
      return mismasClaves(d, ['persona', 'idPersona', 'sistema', 'idSistema', 'metodo', 'ruta', 'clase']) &&
        esNombre(d.persona) && typeof d.idPersona === 'string' && RE_ID_PERSONA.test(d.idPersona) &&
        esNombre(d.sistema) && esIdSistema(d.idSistema) &&
        typeof d.metodo === 'string' && RE_METODO.test(d.metodo) &&
        esTexto(d.ruta, 1, 2048) && d.ruta.startsWith('/') && !tieneEnganosos(d.ruta) &&
        (d.clase === 'sensible' || d.clase === 'descarga')
        ? true
        : mal;
    case 'sistema':
      if (d.accion === 'guardar') return mismasClaves(d, ['accion', 'sistema']) && sistemaValido(d.sistema) ? true : mal;
      if (d.accion === 'quitar') return mismasClaves(d, ['accion', 'id', 'nombre']) && esIdSistema(d.id) && esNombre(d.nombre) ? true : mal;
      return mal;
    case 'persona':
      if (d.accion === 'confirmar') {
        return mismasClaves(d, ['accion', 'nombre', 'codigo']) && esNombre(d.nombre) && typeof d.codigo === 'string' && RE_CODIGO.test(d.codigo)
          ? true
          : mal;
      }
      if (d.accion === 'quitar') {
        return mismasClaves(d, ['accion', 'id', 'nombre']) && typeof d.id === 'string' && RE_ID_PERSONA.test(d.id) && esNombre(d.nombre) ? true : mal;
      }
      if (d.accion === 'cambiar') {
        if (!mismasClaves(d, ['accion', 'id', 'nombre', 'sistemas', 'horario', 'maxMinutos'])) return mal;
        // se reutiliza el validador de la persona completa con datos de relleno para lo que no cambia
        const prueba = { id: d.id, nombre: d.nombre, credId: 'x', spki: 'x', contador: 0, sistemas: d.sistemas, horario: d.horario, maxMinutos: d.maxMinutos, creada: 'x' };
        return personaValida(prueba) && esListaSistemas(d.sistemas, 0) ? true : mal;
      }
      return mal;
  }
}

/** Lo que el alta confirmada trae del miembro; vive en memoria junto a la solicitud viva. */
function datosAlta(x: unknown): { idInv: string; credId: string; spki: string } | null {
  if (!esObjeto(x) || typeof x.idInv !== 'string' || typeof x.credId !== 'string' || typeof x.spki !== 'string') return null;
  return { idInv: x.idInv, credId: x.credId, spki: x.spki };
}

export class Autoridad {
  private readonly o: {
    reloj: () => number;
    leer: () => Promise<Contenido>;
    guardar: (c: Contenido) => Promise<void>;
    rutaCortadas: string;
    emitir: (e: Evento) => void;
  };
  private readonly cortadas = new Set<string>();
  private readonly enJornada = new Set<string>();
  private readonly rutas = new Map<string, number>();

  constructor(o: Autoridad['o']) {
    this.o = o;
    try {
      const j: unknown = JSON.parse(readFileSync(o.rutaCortadas, 'utf8'));
      if (Array.isArray(j)) for (const id of j) if (typeof id === 'string' && RE_ID_PERSONA.test(id)) this.cortadas.add(id);
    } catch {
      // sin archivo o ilegible: nadie cortado
    }
  }

  async personas(): Promise<Persona[]> {
    return (await this.o.leer()).personas ?? [];
  }

  async sistemas(): Promise<SistemaGuardado[]> {
    return (await this.o.leer()).sistemas ?? [];
  }

  /** ids de sistemas con permiso de jornada vigente (hasta que la boveda se bloquee) */
  jornada(): string[] {
    return [...this.enJornada];
  }

  cortada(idPersona: string): boolean {
    return this.cortadas.has(idPersona);
  }

  /** Corta a una persona: no cuesta huella. Persiste y avisa a la puerta. */
  async cortar(idPersona: string): Promise<void> {
    if (!this.cortadas.has(idPersona)) {
      this.cortadas.add(idPersona);
      await this.guardarCortadas();
    }
    this.o.emitir({ t: 'cortar', idPersona });
  }

  private guardarCortadas(): Promise<void> {
    return escribirAtomico600(this.o.rutaCortadas, new TextEncoder().encode(JSON.stringify([...this.cortadas]) + '\n'));
  }

  private static claveRuta(idPersona: string, idSistema: string, metodo: string, ruta: string): string {
    return JSON.stringify([idPersona, idSistema, metodo, ruta]);
  }

  rutaPermitida(idPersona: string, idSistema: string, metodo: string, ruta: string): boolean {
    const k = Autoridad.claveRuta(idPersona, idSistema, metodo, ruta);
    const vence = this.rutas.get(k);
    if (vence === undefined) return false;
    if (this.o.reloj() >= vence) {
      this.rutas.delete(k);
      return false;
    }
    return true;
  }

  /** Al bloquear la boveda se pierden la jornada y las rutas aprobadas. */
  alBloquear(): void {
    this.enJornada.clear();
    this.rutas.clear();
    this.o.emitir({ t: 'bloqueada' });
  }

  /** Lo que se hace al aceptar la aprobacion. Devuelve true o un mensaje fijo en español; no guarda nada si falla. */
  async aplicar(tipo: TipoPuerta, detalle: Record<string, unknown>, datos?: unknown): Promise<true | string> {
    const v = validarDetalle(tipo, detalle);
    if (v !== true) return v;
    let c: Contenido;
    try {
      c = await this.o.leer();
    } catch {
      return SIN_BOVEDA;
    }
    try {
      switch (tipo) {
        case 'persona':
          return await this.aplicarPersona(c, detalle, datos);
        case 'sistema':
          return await this.aplicarSistema(c, detalle);
        case 'jornada': {
          const ids = detalle.sistemas as string[];
          const falta = ids.find((id) => !(c.sistemas ?? []).some((s) => s.id === id));
          if (falta !== undefined) return `No existe el sistema «${falta}»`;
          for (const id of ids) this.enJornada.add(id);
          return true;
        }
        case 'ruta-web': {
          const idP = detalle.idPersona as string;
          const idS = detalle.idSistema as string;
          if (!(c.personas ?? []).some((p) => p.id === idP)) return `No existe la persona «${detalle.persona as string}»`;
          if (!(c.sistemas ?? []).some((s) => s.id === idS)) return `No existe el sistema «${detalle.sistema as string}»`;
          this.rutas.set(Autoridad.claveRuta(idP, idS, detalle.metodo as string, detalle.ruta as string), this.o.reloj() + VIGENCIA_RUTA_MS);
          return true;
        }
      }
    } catch {
      return 'No se pudo guardar la bóveda.';
    }
  }

  private async aplicarPersona(c: Contenido, d: Record<string, unknown>, datos: unknown): Promise<true | string> {
    const personas = c.personas ?? [];
    const sistemas = c.sistemas ?? [];
    if (d.accion === 'confirmar') {
      const alta = datosAlta(datos);
      if (!alta) return DETALLE_INVALIDO;
      if (personas.length >= MAX_PERSONAS) return `Ya hay ${MAX_PERSONAS} personas; quita alguna antes de dar de alta otra.`;
      if (personas.some((p) => p.credId === alta.credId)) return 'Esa passkey ya está dada de alta.';
      const nueva: Persona = {
        id: b64u(randomBytes(8)), nombre: d.nombre as string, credId: alta.credId, spki: alta.spki, contador: 0,
        sistemas: [], horario: null, maxMinutos: null, creada: new Date(this.o.reloj()).toISOString(),
      };
      if (!personaValida(nueva)) return DETALLE_INVALIDO;
      await this.o.guardar({ ...c, personas: [...personas, nueva] });
      this.o.emitir({ t: 'config' });
      return true;
    }
    const i = personas.findIndex((p) => p.id === d.id);
    if (i < 0) return `No existe la persona «${d.nombre as string}»`;
    const antes = personas[i]!;
    if (d.accion === 'quitar') {
      await this.o.guardar({ ...c, personas: personas.filter((p) => p.id !== antes.id) });
      this.o.emitir({ t: 'config' });
      this.o.emitir({ t: 'cortar', idPersona: antes.id });
      return true;
    }
    // cambiar
    const nuevos = d.sistemas as string[];
    const falta = nuevos.find((id) => !sistemas.some((s) => s.id === id));
    if (falta !== undefined) return `No existe el sistema «${falta}»`;
    const cambiada: Persona = {
      ...antes, nombre: d.nombre as string, sistemas: nuevos, horario: d.horario as Persona['horario'], maxMinutos: d.maxMinutos as number | null,
    };
    const lista = personas.slice();
    lista[i] = cambiada;
    await this.o.guardar({ ...c, personas: lista });
    if (this.cortadas.delete(antes.id)) await this.guardarCortadas();
    this.o.emitir({ t: 'config' });
    for (const idSistema of antes.sistemas) if (!nuevos.includes(idSistema)) this.o.emitir({ t: 'cortar', idPersona: antes.id, idSistema });
    return true;
  }

  private async aplicarSistema(c: Contenido, d: Record<string, unknown>): Promise<true | string> {
    const sistemas = c.sistemas ?? [];
    if (d.accion === 'guardar') {
      const s = d.sistema as SistemaGuardado;
      const cred = c.entradas.find((e) => e.alias === s.alias);
      if (!cred || cred.tipo !== 'web') return `No existe la credencial web «${s.alias}»`;
      const i = sistemas.findIndex((x) => x.id === s.id);
      if (i < 0 && sistemas.length >= MAX_SISTEMAS) return `Ya hay ${MAX_SISTEMAS} sistemas; quita alguno antes de guardar otro.`;
      const lista = sistemas.slice();
      if (i < 0) lista.push(s);
      else lista[i] = s;
      await this.o.guardar({ ...c, sistemas: lista });
      this.o.emitir({ t: 'config' });
      return true;
    }
    // quitar
    const id = d.id as string;
    if (!sistemas.some((s) => s.id === id)) return `No existe el sistema «${d.nombre as string}»`;
    const afectadas = (c.personas ?? []).filter((p) => p.sistemas.includes(id)).map((p) => p.id);
    const personas = (c.personas ?? []).map((p) => (p.sistemas.includes(id) ? { ...p, sistemas: p.sistemas.filter((x) => x !== id) } : p));
    await this.o.guardar({ ...c, personas, sistemas: sistemas.filter((s) => s.id !== id) });
    this.enJornada.delete(id);
    this.o.emitir({ t: 'config' });
    for (const idPersona of afectadas) this.o.emitir({ t: 'cortar', idPersona, idSistema: id });
    return true;
  }
}
