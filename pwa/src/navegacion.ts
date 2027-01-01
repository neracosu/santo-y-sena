// Reglas de la navegacion: que pestanas ve un telefono, que pantallas llevan la barra
// y el recorrido que usa el boton de atras. Sin DOM: solo reglas.

export type Pestana = 'inicio' | 'enviar' | 'negocio' | 'mas';

export interface QueTelefono {
  conectado: boolean;   // tel.fase() === 'listo'
  miembro: boolean;     // miembro.fase() === 'listo'
  puerta: boolean;      // este telefono ya vio la puerta configurada
  haEnviado: boolean;   // tiene al menos un enlace en su lista
  equipos: boolean;     // el servidor ofrece companeros de respaldo
  enEquipo: boolean;    // ya esta en un grupo de respaldo
}

export function pestanasDe(t: QueTelefono): Pestana[] {
  if (t.conectado) return t.puerta ? ['inicio', 'enviar', 'negocio', 'mas'] : ['inicio', 'enviar', 'mas'];
  if (t.miembro) return ['inicio', 'enviar', 'mas'];
  if (!t.haEnviado && !t.enEquipo && !t.equipos) return [];
  return t.equipos ? ['inicio', 'enviar', 'mas'] : ['inicio', 'enviar'];
}

export const RAIZ: Record<Pestana, string> = { inicio: 'inicio', enviar: 'enlaces', negocio: 'negocio', mas: 'mas' };

// Las pantallas con barra y la pestana que enciende cada una. Las de tarea no estan.
const CON_BARRA = new Map<string, Pestana>([
  ['inicio', 'inicio'], ['sin-enlace', 'inicio'], ['miembro', 'inicio'],
  ['enlaces', 'enviar'],
  ['negocio', 'negocio'], ['equipo', 'negocio'], ['sistemas', 'negocio'], ['hoy', 'negocio'], ['registro', 'negocio'],
  ['mas', 'mas'], ['mi-equipo', 'mas'], ['respaldos', 'mas'],
]);

export function conBarra(v: string): boolean {
  return CON_BARRA.has(v);
}

export function pestanaDe(v: string): Pestana | null {
  return CON_BARRA.get(v) ?? null;
}

export type Retroceso<V> = { t: 'vista'; v: V } | { t: 'nada' } | { t: 'desconocida' };

interface Historial {
  pushState(e: unknown, t: string): void;
  replaceState(e: unknown, t: string): void;
  back(): void;
}

// Las vistas se quedan en memoria (llevan secretos y datos que no se serializan);
// al historial del navegador solo va el indice. Una pantalla sin barra solo puede
// estar en la punta: al dejarla se reemplaza o se olvida, para que no reviva.
export class Recorrido<V extends { v: string }> {
  private vistas: V[] = [];
  private i = 0;

  constructor(private readonly h: Historial) {}

  actual(): V | null {
    return this.vistas[this.i] ?? null;
  }

  ir(v: V): void {
    const actual = this.actual();
    if (!actual) {
      this.vistas = [v];
      this.i = 0;
      this.h.replaceState({ n: 0 }, '');
    } else if (!conBarra(actual.v) && this.vistas[this.i - 1]?.v === v.v) {
      this.vistas.length = this.i;
      this.i -= 1;
      this.vistas[this.i] = v;
      this.h.back();
    } else if (!conBarra(actual.v) || actual.v === v.v) {
      this.vistas[this.i] = v;
      this.h.replaceState({ n: this.i }, '');
    } else {
      this.vistas.length = this.i + 1;
      this.vistas.push(v);
      this.i += 1;
      this.h.pushState({ n: this.i }, '');
    }
  }

  hayAnterior(): boolean {
    return this.i > 0;
  }

  alRetroceder(estado: unknown): Retroceso<V> {
    const n = (estado as { n?: unknown } | null | undefined)?.n;
    if (typeof n !== 'number') return { t: 'desconocida' };
    const v = this.vistas[n];
    if (!v) return { t: 'desconocida' };
    if (n === this.i) return { t: 'nada' };
    const dejada = this.actual();
    if (n < this.i && dejada && !conBarra(dejada.v)) this.vistas.length = this.i;
    this.i = n;
    return { t: 'vista', v };
  }

  // Deshace un atras que hay que confirmar: el navegador ya retrocedio, se vuelve a apilar.
  quedarse(): void {
    if (this.actual()) this.h.pushState({ n: this.i }, '');
  }

  reiniciar(): void {
    this.vistas = [];
    this.i = 0;
  }
}
