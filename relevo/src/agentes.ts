// Los agentes admitidos y las huellas de los codigos de alta ya gastados: agentes.json, modo 600, que solo escribe el
// relevo. Va aparte de buzones.json porque la admision sobrevive al buzon.
import { chmodSync, copyFileSync, readFileSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import type { Alta } from './altas.js';
import { llaveValida, VENTANA_MS } from './auth.js';
import { alArrancar, GRACIA_MS } from './buzones.js';
import { escribirAtomico } from './vetos.js';

export const MAX_AGENTES = 32;

export interface RegistroAgente {
  ed25519: string;
  /** hora (ms) en que entro; para uno sin probar, desde cuando cuenta su plazo */
  desde: number;
  /** ya demostro que tiene la X25519 de su id */
  probado: boolean;
  /** llaves P-256 de sus telefonos: la ultima lista que mando, entera */
  telefonos: string[];
  /** sesiones de emparejar que anuncio; una vencida sigue aqui mientras venga en la lista, para que no reviva */
  sesiones: Array<{ id: string; vence: number }>;
  /** hora firmada de esa lista; 0 si nunca mando una */
  respaldoTs: number;
}

interface Contenido {
  agentes: Map<string, RegistroAgente>;
  /** huella de un codigo gastado -> cuando vence */
  gastadas: Map<string, number>;
  /** hora (ms) en que se empezo sin lista (no habia archivo, o estaba dañado): lo gastado hasta ahi no se sabe */
  apartado?: number;
  /** agente que saco el operador -> la marca de quitados.json que ya se aplico: una misma marca no lo saca dos veces */
  quitados: Map<string, number>;
}

const objeto = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

function registroValido(x: unknown): x is RegistroAgente {
  return (
    objeto(x) && typeof x.ed25519 === 'string' && llaveValida('ed25519', x.ed25519) && Number.isSafeInteger(x.desde) &&
    typeof x.probado === 'boolean' && Number.isSafeInteger(x.respaldoTs) &&
    Array.isArray(x.telefonos) && x.telefonos.every((t) => typeof t === 'string') &&
    Array.isArray(x.sesiones) && x.sesiones.every((s) => objeto(s) && typeof s.id === 'string' && Number.isSafeInteger(s.vence))
  );
}

/** El contenido de agentes.json. Lanza si algo no tiene su forma: descartar solo una huella gastada la volveria a hacer valer. */
export function interpretar(j: unknown): Contenido {
  if (!objeto(j) || j.version !== 1 || !objeto(j.agentes) || !objeto(j.gastadas)) throw new Error('forma');
  const agentes = Object.entries(j.agentes);
  const gastadas = Object.entries(j.gastadas);
  if (!agentes.every((e): e is [string, RegistroAgente] => registroValido(e[1]))) throw new Error('forma');
  if (!gastadas.every((e): e is [string, number] => Number.isSafeInteger(e[1]))) throw new Error('forma');
  if (j.apartado !== undefined && !Number.isSafeInteger(j.apartado)) throw new Error('forma');
  const { quitados = {} } = j;
  if (!objeto(quitados) || !Object.values(quitados).every(Number.isSafeInteger)) throw new Error('forma');
  return { agentes: new Map(agentes), gastadas: new Map(gastadas), quitados: new Map(Object.entries(quitados) as Array<[string, number]>), ...(j.apartado === undefined ? {} : { apartado: j.apartado as number }) };
}

export class Agentes {
  private c: Contenido = { agentes: new Map(), gastadas: new Map(), quitados: new Map() };

  constructor(
    readonly ruta: string,
    private readonly reloj: () => number,
    private readonly tope = MAX_AGENTES,
  ) {
    const crudo = alArrancar('leer el archivo de agentes', ruta, () => {
      try {
        return readFileSync(ruta);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
      }
    });
    if (crudo === null) {
      // en el acto: asi, desde el primer arranque, que falte solo puede ser que lo borraron, y un codigo usado no revive
      alArrancar('crear el archivo de agentes', ruta, () => this.guardar({ ...this.c, apartado: reloj() }));
      return;
    }
    try {
      this.c = interpretar(JSON.parse(crudo.toString('utf8')));
    } catch {
      this.apartar();
    }
  }

  /**
   * Deja una copia del archivo dañado y empieza vacio, recordando cuando: con el se perdio que codigos ya se gastaron, asi
   * que los creados hasta ese instante dejan de valer. El dañado solo se reemplaza al guardar esa marca: un corte en el
   * medio se repite entero.
   */
  private apartar(): void {
    const ahora = this.reloj();
    const malo = `${this.ruta}.malo-${ahora}`;
    alArrancar('apartar el archivo de agentes, que está dañado', this.ruta, () => {
      try {
        copyFileSync(this.ruta, malo);
        chmodSync(malo, 0o600);
        this.guardar({ agentes: new Map(), gastadas: new Map(), quitados: new Map(), apartado: ahora });
      } catch (e) {
        rmSync(malo, { force: true });
        throw e;
      }
    });
    console.error(`relevo: el archivo de agentes no se pudo leer; se aparto como ${basename(malo)} y los codigos de alta de antes ya no valen`);
  }

  /** Escribe y despues cambia la memoria: si falla, todo queda como estaba. */
  private guardar(c: Contenido): void {
    escribirAtomico(this.ruta, {
      version: 1,
      agentes: Object.fromEntries(c.agentes),
      gastadas: Object.fromEntries(c.gastadas),
      ...(c.apartado === undefined ? {} : { apartado: c.apartado }),
      ...(c.quitados.size === 0 ? {} : { quitados: Object.fromEntries(c.quitados) }),
    });
    this.c = c;
  }

  private nuevo(ed25519: string, probado: boolean): RegistroAgente {
    return { ed25519, desde: this.reloj(), probado, telefonos: [], sesiones: [], respaldoTs: 0 };
  }

  obtener(id: string): RegistroAgente | undefined {
    return this.c.agentes.get(id);
  }

  /** Los que ya mandaron su lista de telefonos. */
  conLista(): Array<[string, RegistroAgente]> {
    return [...this.c.agentes].filter(([, r]) => r.respaldoTs > 0);
  }

  /**
   * Reemplaza la lista de telefonos y de sesiones de un agente. `viejo`: `ts` no es mayor que el de la ultima, asi que una
   * lista repetida por otro no trae de vuelta un telefono quitado, tampoco tras reiniciar. Un `ts` guardado por delante del
   * reloj mas de lo que admite una firma es de cuando el reloj estaba mal: no cuenta. Sin ninguna lista guardada vale la hora en
   * que se empezo sin archivo: pudo haberla antes. Quien llama ya comprobo la forma.
   */
  respaldar(id: string, telefonos: string[], sesiones: Array<{ id: string; dura: number }>, ts: number): 'ok' | 'viejo' {
    const r = this.obtener(id);
    if (!r) throw new Error('agente sin registro');
    const ahora = this.reloj();
    const ultimo = r.respaldoTs || (this.c.apartado ?? 0);
    if (ts <= ultimo && ultimo <= ahora + VENTANA_MS) return 'viejo';
    const vence = new Map(r.sesiones.map((s) => [s.id, s.vence]));
    const nuevo: RegistroAgente = {
      ...r,
      telefonos: [...telefonos],
      sesiones: sesiones.map((s) => ({ id: s.id, vence: vence.get(s.id) ?? ahora + s.dura * 1000 })),
      respaldoTs: ts,
    };
    this.guardar({ ...this.c, agentes: new Map(this.c.agentes).set(id, nuevo) });
    return 'ok';
  }

  /** Si cabe un agente admitido mas. */
  hayLugar(): boolean {
    return this.c.agentes.size < this.tope;
  }

  gastada(huella: string): boolean {
    return this.c.gastadas.has(huella);
  }

  /** Si ese codigo todavia puede admitir a alguien: ni gastado, ni de antes de empezar sin lista. */
  sirve(alta: Pick<Alta, 'huella' | 'creado'>): boolean {
    return !this.gastada(alta.huella) && (this.c.apartado === undefined || alta.creado > this.c.apartado);
  }

  /**
   * Admite a un agente que ya presento su prueba y gasta su codigo, en una sola escritura. A quien ya consta como
   * probado no le gasta nada; a un adoptado, si. `gastada`: el codigo no sirve, o no lo trae y le hacia falta.
   */
  admitir(id: string, ed25519: string, alta: Pick<Alta, 'huella' | 'creado' | 'vence'> | null): 'ok' | 'tope' | 'otra-llave' | 'gastada' {
    const r = this.obtener(id);
    if (r && r.ed25519 !== ed25519) return 'otra-llave';
    if (r?.probado) return 'ok';
    if (!alta || !this.sirve(alta)) return 'gastada';
    if (!r && !this.hayLugar()) return 'tope';
    this.guardar({
      ...this.c,
      agentes: new Map(this.c.agentes).set(id, r ? { ...r, probado: true } : this.nuevo(ed25519, true)),
      gastadas: new Map(this.c.gastadas).set(alta.huella, alta.vence),
    });
    return 'ok';
  }

  /** Anota sin probar a uno que ya tenia buzon. Sin tope: no se deja fuera a quien ya estaba. */
  adoptar(id: string, ed25519: string): void {
    this.adoptarTodos([{ id, publica: ed25519 }]);
  }

  /**
   * Adopta los que no esten, en una sola escritura. Con `renovar` (buzones.json se acaba de migrar otra vez) los que siguen
   * sin probar cuentan su plazo desde ahora, como la gracia de sus buzones: con el relevo viejo no podian probarse.
   */
  adoptarTodos(lista: Array<{ id: string; publica: string }>, renovar = false): void {
    const agentes = new Map(this.c.agentes);
    let cambio = false;
    for (const { id, publica } of lista) {
      const r = agentes.get(id);
      if (r ? r.probado || !renovar || r.ed25519 !== publica : !llaveValida('ed25519', publica)) continue;
      agentes.set(id, r ? { ...r, desde: this.reloj() } : this.nuevo(publica, false));
      cambio = true;
    }
    if (cambio) this.guardar({ ...this.c, agentes });
  }

  /** La ultima marca del operador que ya se aplico a ese agente. */
  quitadoCon(id: string): number | undefined {
    return this.c.quitados.get(id);
  }

  /** Lo saca por orden del operador y anota la marca, en una sola escritura. Para volver necesita un codigo nuevo. */
  quitar(id: string, marca: number): void {
    const agentes = new Map(this.c.agentes);
    agentes.delete(id);
    this.guardar({ ...this.c, agentes, quitados: new Map(this.c.quitados).set(id, marca) });
  }

  /** Presento su prueba: ya no sale por plazo. */
  probar(id: string): void {
    const r = this.obtener(id);
    if (!r || r.probado) return;
    this.guardar({ ...this.c, agentes: new Map(this.c.agentes).set(id, { ...r, probado: true }) });
  }

  /**
   * Saca a los que no se probaron en GRACIA_MS y devuelve sus ids; olvida las huellas vencidas. `alSalir` corre antes de
   * guardar: si lanza, el agente sigue en la lista y se reintenta (si no, al reiniciar su buzon lo volveria a adoptar).
   */
  purgar(alSalir: (id: string) => void = () => undefined): string[] {
    const ahora = this.reloj();
    const salen = [...this.c.agentes].filter(([, r]) => !r.probado && ahora - r.desde >= GRACIA_MS).map(([id]) => id);
    const gastadas = new Map([...this.c.gastadas].filter(([, vence]) => ahora < vence));
    if (salen.length === 0 && gastadas.size === this.c.gastadas.size) return [];
    for (const id of salen) alSalir(id);
    const agentes = new Map(this.c.agentes);
    for (const id of salen) agentes.delete(id);
    this.guardar({ ...this.c, agentes, gastadas });
    return salen;
  }
}
