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
  go(pasos: number): void;
}

const indice = (estado: unknown): number | null => {
  const n = (estado as { n?: unknown } | null | undefined)?.n;
  return typeof n === 'number' ? n : null;
};

// Las vistas se quedan en memoria (llevan secretos y datos que no se serializan);
// al historial del navegador solo va el indice. Una pantalla sin barra solo puede
// estar en la punta: al dejarla se reemplaza o se olvida, para que no reviva.
export class Recorrido<V extends { v: string }> {
  private vistas: V[] = [];
  private i = 0;

  constructor(private readonly h: Historial) {}

  // back() y go() son asincronos: hasta que llega su popstate no se toca el historial, y lo que se pida se encola.
  private replegando = false;
  private cola: Array<{ v: V; reemplaza: boolean }> = [];

  actual(): V | null {
    return this.cola[this.cola.length - 1]?.v ?? this.vistas[this.i] ?? null;
  }

  ir(v: V): void {
    if (this.replegando) {
      this.cola.push({ v, reemplaza: false });
      return;
    }
    // no actual(): al aplicar la cola, ahi todavia estaria lo que falta por entrar
    const actual = this.vistas[this.i];
    if (!actual) {
      this.vistas = [v];
      this.i = 0;
      this.h.replaceState({ n: 0 }, '');
    } else if (!conBarra(actual.v) && this.vistas[this.i - 1]?.v === v.v) {
      this.vistas.length = this.i;
      this.i -= 1;
      this.vistas[this.i] = v;
      this.replegar(() => this.h.back());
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

  // Para una pantalla que manda sola a otra: ocupa su sitio, asi atras no vuelve a ella (y de ahi otra vez adelante).
  reemplazar(v: V): void {
    if (this.replegando) this.cola.push({ v, reemplaza: true });
    else if (!this.vistas[this.i]) this.ir(v);
    else {
      this.vistas.length = this.i + 1;
      this.vistas[this.i] = v;
      this.h.replaceState({ n: this.i }, '');
    }
  }

  // Un enlace abierto con la app ya en marcha llega en una entrada que apilo el navegador: se suelta.
  soltarEntrada(): void {
    if (!this.replegando && this.actual()) this.replegar(() => this.h.back());
  }

  // Tras una recarga el navegador guarda las entradas de antes y la memoria no: se rebobina, para que no queden atras muertos.
  arrancar(estado: unknown, largo: number): void {
    const pasos = Math.min(indice(estado) ?? 0, largo - 1);
    if (!this.replegando && !this.actual() && pasos > 0) this.replegar(() => this.h.go(-pasos));
  }

  // true si este popstate es el del repliegue que se pidio (no es un atras de la persona). Aplica lo encolado.
  replegado(estado: unknown): boolean {
    if (!this.replegando) return false;
    this.replegando = false;
    if (this.vistas.length > 0 && indice(estado) !== this.i) {
      this.cola = [];
      return false;
    }
    while (!this.replegando) {
      const o = this.cola.shift();
      if (!o) break;
      if (o.reemplaza) this.reemplazar(o.v);
      else this.ir(o.v);
    }
    return true;
  }

  hayAnterior(): boolean {
    return !this.replegando && this.i > 0;
  }

  private replegar(mover: () => void): void {
    this.replegando = true;
    mover();
  }

  alRetroceder(estado: unknown): Retroceso<V> {
    const n = indice(estado);
    if (n === null) return { t: 'desconocida' };
    const v = this.vistas[n];
    if (!v) return { t: 'desconocida' };
    if (n === this.i) return { t: 'nada' };
    const dejada = this.actual();
    if (n < this.i && dejada && !conBarra(dejada.v)) this.vistas.length = this.i;
    this.i = n;
    return { t: 'vista', v };
  }

  // Para un atras que hay que confirmar. Se llama EN LUGAR de alRetroceder, nunca despues (alRetroceder ya mueve el
  // recorrido): el navegador retrocedio pero la memoria no, y se vuelve a apilar la entrada de la pantalla actual.
  quedarse(): void {
    if (this.actual()) this.h.pushState({ n: this.i }, '');
  }

  reiniciar(): void {
    this.vistas = [];
    this.i = 0;
    this.replegando = false;
    this.cola = [];
  }
}
