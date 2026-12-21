// Autoridad de la puerta dentro del agente (spec 13.1 y 13.2): personas y sistemas viven en la boveda;
// fuera de ella solo cortadas.json. Lo que da acceso lo aprueba el dueño y llega aqui por `aplicar`.
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { b64u } from '@santo-y-sena/nucleo/primitivas';
import { tieneEnganosos } from '@santo-y-sena/nucleo/aprobacion-local';
import type { Contenido, Persona, SistemaGuardado } from '../boveda.js';
import { escribirAtomico600 } from '../telefonos.js';
import { personaValida, sistemaValido } from './registros.js';

/** Filtro de un evento `registro` (13.3): filas del registro de la puerta. */
export type FiltroRegistro = { persona?: string; sistema?: string; limite: number };

export type Evento =
  | { t: 'config' }
  | { t: 'cortar'; idPersona: string; idSistema?: string }
  | { t: 'bloqueada' }
  // los tres siguientes traen `n` (16 caracteres al azar, 96 bits): la puerta contesta con puerta.resultado {n, datos} (13.7)
  | { t: 'registro'; n: string; filtro: FiltroRegistro }
  | { t: 'campos'; n: string; inicio: string }
  | { t: 'probar'; n: string; idSistema: string };

export type TipoPuerta = 'persona' | 'sistema' | 'jornada' | 'ruta-web';
/** La clase de una ruta que espera al dueño: abrirla (sensible) o descargar de ella. */
export type ClaseRuta = 'sensible' | 'descarga';

export const MAX_PERSONAS = 64;
export const MAX_SISTEMAS = 32;
export const VIGENCIA_RUTA_MS = 10 * 60_000;

const RE_ID_PERSONA = /^[A-Za-z0-9_-]{11}$/;
const RE_ID_SISTEMA = /^[a-z0-9-]{1,32}$/;
const RE_CODIGO = /^\d{6}$/;
const RE_METODO = /^[A-Z]{1,16}$/;

const DETALLE_INVALIDO = 'La solicitud no es válida.';
const SIN_BOVEDA = 'La bóveda no se pudo leer.';
const BLOQUEADA_AL_APLICAR = 'La bóveda se bloqueó mientras se aplicaba; vuelve a intentar.';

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
export function datosAlta(x: unknown): { idInv: string; credId: string; spki: string } | null {
  if (!esObjeto(x) || typeof x.idInv !== 'string' || typeof x.credId !== 'string' || typeof x.spki !== 'string') return null;
  if (x.idInv === '' || x.credId === '' || x.spki === '') return null;
  return { idInv: x.idInv, credId: x.credId, spki: x.spki };
}

/** Texto estable para espaciar y unir solicitudes iguales por «alias» en las aprobaciones; nunca vacio. */
export function objetivoDe(tipo: TipoPuerta | 'desbloquear', d: Record<string, unknown>, datos?: unknown): string {
  let o = '';
  if (tipo === 'persona' && d.accion === 'confirmar') o = datosAlta(datos)?.idInv ?? '';
  else if (tipo === 'persona' || (tipo === 'sistema' && d.accion === 'quitar')) o = String(d.id ?? '');
  else if (tipo === 'sistema') o = String((d.sistema as { id?: unknown } | undefined)?.id ?? '');
  else if (tipo === 'jornada') o = Array.isArray(d.sistemas) ? d.sistemas.join(',') : '';
  else if (tipo === 'ruta-web') o = [d.idPersona, d.idSistema, d.metodo, d.ruta, d.clase].join(':');
  else if (tipo === 'desbloquear') o = Array.isArray(d.jornada) ? d.jornada.join(',') : '';
  return `puerta:${tipo}:${o === '' ? '-' : o}`.slice(0, 200);
}

type OpcionesAutoridad = {
  reloj: () => number;
  leer: () => Promise<Contenido>;
  /** `leido` es el contenido que se leyo para armar `c`: quien guarda lo usa para saber de que lectura viene */
  guardar: (c: Contenido, leido: Contenido) => Promise<void>;
  rutaCortadas: string;
  emitir: (e: Evento) => void;
};

type RutaAprobada = { vence: number; idPersona: string; idSistema: string };

export class Autoridad {
  private readonly o: OpcionesAutoridad;
  private cortadas = new Set<string>();
  // cortadas.json ilegible: falla cerrada, todos cortados hasta que se reescriba con exito
  private ilegible = false;
  private readonly enJornada = new Set<string>();
  // sube en cada alBloquear: la jornada y las rutas (solo en memoria) no se dan si hubo un bloqueo mientras se leia
  private bloqueos = 0;
  private readonly rutas = new Map<string, RutaAprobada>();

  constructor(o: OpcionesAutoridad) {
    this.o = o;
    let texto: string | null = null;
    try {
      texto = readFileSync(o.rutaCortadas, 'utf8');
    } catch (e) {
      // sin archivo: nadie cortado; cualquier otro error: no se sabe
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.ilegible = true;
    }
    if (texto !== null) {
      try {
        const j: unknown = JSON.parse(texto);
        if (!Array.isArray(j) || !j.every((id) => typeof id === 'string' && RE_ID_PERSONA.test(id))) throw new Error('forma');
        this.cortadas = new Set(j as string[]);
      } catch {
        this.ilegible = true;
      }
    }
    if (this.ilegible) console.error('agente: cortadas.json no se pudo leer; la puerta trata a todos como cortados hasta que se reescriba.');
  }

  // un oyente que lanza no debe romper un cambio ya guardado
  private emitir(e: Evento): void {
    try {
      this.o.emitir(e);
    } catch {
      // el oyente es de otro; el cambio ya esta hecho
    }
  }

  async personas(): Promise<Persona[]> {
    return (await this.o.leer()).personas ?? [];
  }

  async sistemas(): Promise<SistemaGuardado[]> {
    return (await this.o.leer()).sistemas ?? [];
  }

  /** Personas y sistemas de una sola lectura de la boveda. */
  async registros(): Promise<{ personas: Persona[]; sistemas: SistemaGuardado[] }> {
    const c = await this.o.leer();
    return { personas: c.personas ?? [], sistemas: c.sistemas ?? [] };
  }

  /** Guarda el contador de firmas de la passkey de un miembro si sube (11.7 regla 5); quien llama serializa. */
  async guardarContador(idPersona: string, contador: number): Promise<void> {
    const c = await this.o.leer();
    const personas = c.personas ?? [];
    const i = personas.findIndex((p) => p.id === idPersona);
    if (i < 0 || !Number.isSafeInteger(contador) || contador <= personas[i]!.contador) return;
    const lista = personas.slice();
    lista[i] = { ...personas[i]!, contador };
    await this.o.guardar({ ...c, personas: lista }, c);
  }

  /** ids de sistemas con permiso de jornada vigente (hasta que la boveda se bloquee) */
  jornada(): string[] {
    return [...this.enJornada];
  }

  /** Con cortadas.json ilegible todos estan cortados (falla cerrada). */
  cortada(idPersona: string): boolean {
    return this.ilegible || this.cortadas.has(idPersona);
  }

  /** Los ids cortados (cortadas.json, fuera de la boveda) y si estan todos cortados por un archivo ilegible. */
  listaCortadas(): { ids: string[]; todas: boolean } {
    return { ids: [...this.cortadas], todas: this.ilegible };
  }

  /**
   * Corta a una persona: no cuesta huella. Persiste y avisa a la puerta. Con cortadas.json ilegible (Ruling 49) no se
   * reescribe ni se baja la bandera: todos siguen cortados, y `todas` lo dice. Bajar privilegios nunca devuelve el
   * acceso a nadie: eso solo lo hace un `cambiar` aprobado con huella.
   */
  async cortar(idPersona: string): Promise<{ todas: boolean }> {
    const nuevas = new Set(this.cortadas).add(idPersona);
    // en memoria queda cortada aunque el disco falle
    this.cortadas = nuevas;
    if (this.ilegible) {
      this.emitir({ t: 'cortar', idPersona });
      return { todas: true };
    }
    await this.escribirCortadas(nuevas);
    this.emitir({ t: 'cortar', idPersona });
    return { todas: false };
  }

  private escribirCortadas(set: Set<string>): Promise<void> {
    return escribirAtomico600(this.o.rutaCortadas, new TextEncoder().encode(JSON.stringify([...set]) + '\n'));
  }

  // la clase va en la llave: una aprobacion de abrir (sensible) no sirve para descargar ni al reves (13.2)
  private static claveRuta(idPersona: string, idSistema: string, metodo: string, ruta: string, clase: ClaseRuta): string {
    return JSON.stringify([idPersona, idSistema, metodo, ruta, clase]);
  }

  rutaPermitida(idPersona: string, idSistema: string, metodo: string, ruta: string, clase: ClaseRuta): boolean {
    const k = Autoridad.claveRuta(idPersona, idSistema, metodo, ruta, clase);
    const r = this.rutas.get(k);
    if (r === undefined) return false;
    if (this.o.reloj() >= r.vence) {
      this.rutas.delete(k);
      return false;
    }
    return true;
  }

  private soltarRutas(f: (r: RutaAprobada) => boolean): void {
    for (const [k, r] of this.rutas) if (f(r)) this.rutas.delete(k);
  }

  /** Al bloquear la boveda se pierden la jornada y las rutas aprobadas. */
  alBloquear(): void {
    this.bloqueos++;
    this.enJornada.clear();
    this.rutas.clear();
    this.emitir({ t: 'bloqueada' });
  }

  /**
   * Comprueba, sin aplicar nada, que lo que el telefono va a ver es lo que existe en la boveda: los nombres del
   * detalle deben ser los de esos ids, y un alta debe traer sus datos internos. true o un mensaje fijo.
   */
  async comprobar(tipo: TipoPuerta, detalle: Record<string, unknown>, datos?: unknown): Promise<true | string> {
    const v = validarDetalle(tipo, detalle);
    if (v !== true) return v;
    if (tipo === 'persona' && detalle.accion === 'confirmar' && datosAlta(datos) === null) return DETALLE_INVALIDO;
    let c: Contenido;
    try {
      c = await this.o.leer();
    } catch {
      return SIN_BOVEDA;
    }
    return nombresCoinciden(c, tipo, detalle) ? true : DETALLE_INVALIDO;
  }

  /** Lo que se hace al aceptar la aprobacion. Devuelve true o un mensaje fijo en español; no guarda nada si falla. */
  async aplicar(tipo: TipoPuerta, detalle: Record<string, unknown>, datos?: unknown): Promise<true | string> {
    const v = validarDetalle(tipo, detalle);
    if (v !== true) return v;
    const bloqueos = this.bloqueos;
    let c: Contenido;
    try {
      c = await this.o.leer();
    } catch {
      return SIN_BOVEDA;
    }
    if (!nombresCoinciden(c, tipo, detalle)) return DETALLE_INVALIDO;
    // la jornada y las rutas viven en memoria y solo las borra alBloquear: dadas tras un bloqueo que llego durante la
    // lectura, sobrevivirian al siguiente desbloqueo (persona y sistema ya no se guardan: guardar mira la generacion)
    if ((tipo === 'jornada' || tipo === 'ruta-web') && bloqueos !== this.bloqueos) return BLOQUEADA_AL_APLICAR;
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
          this.rutas.set(Autoridad.claveRuta(idP, idS, detalle.metodo as string, detalle.ruta as string, detalle.clase as ClaseRuta), {
            vence: this.o.reloj() + VIGENCIA_RUTA_MS, idPersona: idP, idSistema: idS,
          });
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
      await this.o.guardar({ ...c, personas: [...personas, nueva] }, c);
      this.emitir({ t: 'config' });
      return true;
    }
    const i = personas.findIndex((p) => p.id === d.id);
    if (i < 0) return `No existe la persona «${d.nombre as string}»`;
    const antes = personas[i]!;
    if (d.accion === 'quitar') {
      await this.o.guardar({ ...c, personas: personas.filter((p) => p.id !== antes.id) }, c);
      this.soltarRutas((r) => r.idPersona === antes.id);
      this.emitir({ t: 'config' });
      this.emitir({ t: 'cortar', idPersona: antes.id });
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
    await this.o.guardar({ ...c, personas: lista }, c);
    const quitados = antes.sistemas.filter((x) => !nuevos.includes(x));
    this.soltarRutas((r) => r.idPersona === antes.id && quitados.includes(r.idSistema));
    // levantar el corte (13.2): solo se olvida en memoria si el disco lo acepta; si no, sigue cortada (lado seguro).
    // Con cortadas.json ilegible (Ruling 49) el archivo nuevo deja cortadas a TODAS las demas personas conocidas: un
    // archivo dañado nunca devuelve el acceso a quien no se nombro
    let falloCorte = false;
    if (this.ilegible || this.cortadas.has(antes.id)) {
      const resto = new Set(this.cortadas);
      if (this.ilegible) for (const p of personas) resto.add(p.id);
      resto.delete(antes.id);
      try {
        try {
          await this.escribirCortadas(resto);
        } catch {
          await this.escribirCortadas(resto);
        }
        this.cortadas = resto;
        this.ilegible = false;
      } catch {
        falloCorte = true;
      }
    }
    this.emitir({ t: 'config' });
    for (const idSistema of quitados) this.emitir({ t: 'cortar', idPersona: antes.id, idSistema });
    return falloCorte ? `Se guardó el cambio, pero ${cambiada.nombre} sigue cortada. Vuelve a intentarlo.` : true;
  }

  private async aplicarSistema(c: Contenido, d: Record<string, unknown>): Promise<true | string> {
    const sistemas = c.sistemas ?? [];
    if (d.accion === 'guardar') {
      const s = d.sistema as SistemaGuardado;
      const cred = c.entradas.find((e) => e.alias === s.alias);
      if (!cred || cred.tipo !== 'web') return `No existe la credencial web «${s.alias}»`;
      const i = sistemas.findIndex((x) => x.id === s.id);
      if (i < 0 && sistemas.length >= MAX_SISTEMAS) return `Ya hay ${MAX_SISTEMAS} sistemas; quita alguno antes de guardar otro.`;
      const previo = i >= 0 ? sistemas[i]! : null;
      const lista = sistemas.slice();
      if (i < 0) lista.push(s);
      else lista[i] = s;
      await this.o.guardar({ ...c, sistemas: lista }, c);
      this.emitir({ t: 'config' });
      // otro login o otra direccion: las sesiones abiertas tienen el viejo
      if (previo && (previo.alias !== s.alias || previo.inicio !== s.inicio)) {
        for (const p of c.personas ?? []) if (p.sistemas.includes(s.id)) this.emitir({ t: 'cortar', idPersona: p.id, idSistema: s.id });
      }
      return true;
    }
    // quitar
    const id = d.id as string;
    if (!sistemas.some((s) => s.id === id)) return `No existe el sistema «${d.nombre as string}»`;
    const afectadas = (c.personas ?? []).filter((p) => p.sistemas.includes(id)).map((p) => p.id);
    const personas = (c.personas ?? []).map((p) => (p.sistemas.includes(id) ? { ...p, sistemas: p.sistemas.filter((x) => x !== id) } : p));
    await this.o.guardar({ ...c, personas, sistemas: sistemas.filter((s) => s.id !== id) }, c);
    this.enJornada.delete(id);
    this.soltarRutas((r) => r.idSistema === id);
    this.emitir({ t: 'config' });
    for (const idPersona of afectadas) this.emitir({ t: 'cortar', idPersona, idSistema: id });
    return true;
  }
}

/** Los nombres que vio el dueño deben ser los de la boveda para esos ids (lo mostrado es lo aplicado). */
function nombresCoinciden(c: Contenido, tipo: TipoPuerta, d: Record<string, unknown>): boolean {
  const personas = c.personas ?? [];
  const sistemas = c.sistemas ?? [];
  if (tipo === 'persona' && d.accion === 'quitar') {
    const p = personas.find((x) => x.id === d.id);
    return p === undefined || p.nombre === d.nombre; // si no existe, aplicar responde que no existe
  }
  if (tipo === 'sistema' && d.accion === 'quitar') {
    const s = sistemas.find((x) => x.id === d.id);
    return s === undefined || s.nombre === d.nombre;
  }
  if (tipo === 'ruta-web') {
    const p = personas.find((x) => x.id === d.idPersona);
    const s = sistemas.find((x) => x.id === d.idSistema);
    return (p === undefined || p.nombre === d.persona) && (s === undefined || s.nombre === d.sistema);
  }
  return true;
}
