// Da a los resultados de mysql2 el formato del cliente mysql cuando la salida no es una terminal:
// por lotes (columnas separadas por tabuladores) o, con -t, en tabla ASCII.

export type Columna = { nombre: string; numerica: boolean };

export type EventoSql =
  // empieza un conjunto de resultados (un SELECT, SHOW, CALL...)
  | { t: 'campos'; columnas: Columna[] }
  | { t: 'fila'; valores: (Uint8Array | null)[] }
  // sentencia sin conjunto de resultados (INSERT, UPDATE, SET...)
  | { t: 'ok'; afectadas: number };

export type OpcionesFormato = {
  tabla: boolean;
  sinCabecera: boolean;
  detallado: boolean;
};

const cod = new TextEncoder();
const dec = new TextDecoder();
const NULO = cod.encode('NULL');

// Como mysql -B: \ -> \\, tab -> \t, salto -> \n, NUL -> \0. Se hace sobre bytes: en UTF-8
// esos bytes nunca aparecen dentro de un caracter de varios bytes.
export function escaparLote(b: Uint8Array): Uint8Array {
  let extra = 0;
  for (const x of b) if (x === 0x5c || x === 0x09 || x === 0x0a || x === 0x00) extra++;
  if (extra === 0) return b;
  const r = new Uint8Array(b.length + extra);
  let j = 0;
  for (const x of b) {
    if (x === 0x5c || x === 0x09 || x === 0x0a || x === 0x00) {
      r[j++] = 0x5c;
      r[j++] = x === 0x5c ? 0x5c : x === 0x09 ? 0x74 : x === 0x0a ? 0x6e : 0x30;
    } else r[j++] = x;
  }
  return r;
}

function unir(partes: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of partes) n += p.length;
  const r = new Uint8Array(n);
  let i = 0;
  for (const p of partes) {
    r.set(p, i);
    i += p.length;
  }
  return r;
}

const ancho = (s: string) => [...s].length;

export class FormatoMysql {
  private columnas: Columna[] | undefined;
  private filas: (Uint8Array | null)[][] = [];
  private cabeceraHecha = false;

  constructor(
    private readonly o: OpcionesFormato,
    private readonly escribir: (b: Uint8Array) => void,
  ) {}

  evento(e: EventoSql): void {
    switch (e.t) {
      case 'campos':
        this.cerrarConjunto();
        this.columnas = e.columnas;
        return;
      case 'fila':
        if (!this.columnas) return;
        if (this.o.tabla) this.filas.push(e.valores);
        else {
          if (!this.cabeceraHecha && !this.o.sinCabecera) this.escribir(this.lineaLote(this.columnas.map((c) => cod.encode(c.nombre))));
          this.cabeceraHecha = true;
          this.escribir(this.lineaLote(e.valores));
        }
        return;
      case 'ok':
        this.cerrarConjunto();
        if (this.o.detallado) {
          this.escribir(cod.encode(`Query OK, ${e.afectadas} ${e.afectadas === 1 ? 'row' : 'rows'} affected\n`));
        }
        return;
    }
  }

  /** Imprime lo pendiente (la tabla del ultimo conjunto). */
  terminar(): void {
    this.cerrarConjunto();
  }

  private lineaLote(valores: (Uint8Array | null)[]): Uint8Array {
    const partes: Uint8Array[] = [];
    valores.forEach((v, i) => {
      if (i > 0) partes.push(cod.encode('\t'));
      partes.push(v === null ? NULO : escaparLote(v));
    });
    partes.push(cod.encode('\n'));
    return unir(partes);
  }

  // un conjunto vacio no imprime nada, como el cliente fuera de una terminal
  private cerrarConjunto(): void {
    const cols = this.columnas;
    const filas = this.filas;
    this.columnas = undefined;
    this.filas = [];
    this.cabeceraHecha = false;
    if (!cols || !this.o.tabla || filas.length === 0) return;
    const textos = filas.map((f) => f.map((v) => (v === null ? 'NULL' : dec.decode(v))));
    const anchos = cols.map((c, i) => Math.max(this.o.sinCabecera ? 0 : ancho(c.nombre), ...textos.map((f) => ancho(f[i] ?? ''))));
    const borde = '+' + anchos.map((a) => '-'.repeat(a + 2)).join('+') + '+\n';
    const celda = (t: string, i: number, derecha: boolean) => {
      const relleno = ' '.repeat(anchos[i]! - ancho(t));
      return ' ' + (derecha ? relleno + t : t + relleno) + ' ';
    };
    let s = borde;
    if (!this.o.sinCabecera) s += '|' + cols.map((c, i) => celda(c.nombre, i, false)).join('|') + '|\n' + borde;
    for (const f of textos) s += '|' + f.map((t, i) => celda(t, i, cols[i]?.numerica === true && f[i] !== 'NULL')).join('|') + '|\n';
    s += borde;
    this.escribir(cod.encode(s));
  }
}
