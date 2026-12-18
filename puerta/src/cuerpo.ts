// Lectura de los campos de un cuerpo para las reglas (plan, Task 9): sus NOMBRES (regla del campo de clave) y los
// valores de unos pocos campos de control (`_method` y los parametros de enrutamiento de las plantillas, reglas.ts).
// Se leen como los leeria el sistema real, y ante la duda, de todas las formas posibles (falla cerrada):
// - el Content-Type se corta en `;`, `,` o espacio (como PHP); con varios valores o uno unido con comas, se prueba
//   cada candidato; un tipo que no se reconoce se lee con las tres sintaxis, salvo los binarios conocidos;
// - urlencoded: `+` y %XX, separadores `&` y `;`;
// - multipart: cada aparicion de `boundary` en el tipo (tambien como subcadena, como PHP), `name=` con o sin
//   comillas, `name*=` de RFC 5987, cabeceras plegadas, y ademas toda cabecera Content-Disposition suelta;
// - JSON: claves a cualquier profundidad con sus escapes, tambien en un JSON cortado.
// Funciones puras, sin estado.

/** Sobre NOMBRES de campo, nunca valores. */
export const NOMBRE_DE_CLAVE = /pass|pwd|clave|contrase/i;

/** Cuanto del cuerpo se inspecciona (lo demas pasa sin mirar: hueco declarado en LEEME). */
export const TOPE_INSPECCION = 256 * 1024;

/** Largo maximo de un valor que se guarda (los de control son cortos). */
const TOPE_VALOR = 2048;

export type Formato = 'urlencoded' | 'multipart' | 'json' | 'adivinar' | null;
export type Tipo = string | string[] | undefined;

/** El tipo de medio en minusculas, cortado en `;`, `,` o espacio como lo corta PHP ('' si no hay). */
export function tipoDeMedio(tipo: string | undefined): string {
  return (tipo ?? '').trim().split(/[;,\s]/, 1)[0]!.toLowerCase();
}

// binarios conocidos: nadie los lee como formulario ni como JSON
const BINARIO = /^(?:application\/(?:octet-stream|zip|gzip|x-gzip|x-tar|x-7z-compressed|x-rar-compressed|pdf|wasm)|(?:image|audio|video|font)\/[a-z0-9!#$&^_.+-]+)$/;

/** Fronteras multipart distintas que se prueban a lo sumo; con mas, la peticion no pasa (cada una es una pasada). */
export const MAX_FRONTERAS = 8;
/** Largo total de los Content-Type que se considera; con mas, la peticion no pasa. */
export const TOPE_TIPO = 1024;

/**
 * Que formato se inspecciona segun UN Content-Type. `adivinar`: sin tipo, text/plain o un tipo que no se reconoce
 * (se prueban las tres sintaxis). null: un binario conocido, que no se inspecciona.
 */
export function formatoDe(tipo: string | undefined): Formato {
  const m = tipoDeMedio(tipo);
  if (m === 'application/x-www-form-urlencoded') return 'urlencoded';
  if (m === 'multipart/form-data') return 'multipart';
  if (m === 'application/json' || m === 'text/json' || /^application\/[a-z0-9.+-]*\+json$/.test(m)) return 'json';
  if (BINARIO.test(m)) return null;
  return 'adivinar';
}

/** Los valores de Content-Type (uno o varios) y cada trozo de uno unido con comas. Sin cabecera: ['']. */
export function candidatosDeTipo(tipo: Tipo): string[] {
  const valores = tipo === undefined ? [] : Array.isArray(tipo) ? tipo : [tipo];
  if (valores.length === 0) return [''];
  const c = new Set<string>();
  for (const v of valores) {
    c.add(v);
    for (const p of v.split(',')) c.add(p.trim());
  }
  return [...c];
}

/**
 * ¿Se puede inspeccionar con este Content-Type en un tiempo acotado? No si sus valores suman mas de TOPE_TIPO o dan
 * mas de MAX_FRONTERAS fronteras distintas (cada frontera es una pasada sobre el cuerpo, en el bucle de eventos).
 */
export function tipoAdmisible(tipo: Tipo): boolean {
  const valores = tipo === undefined ? [] : Array.isArray(tipo) ? tipo : [tipo];
  if (valores.reduce((n, v) => n + v.length, 0) > TOPE_TIPO) return false;
  return fronteras(tipo).length <= MAX_FRONTERAS;
}

/** ¿Hay que inspeccionar un cuerpo con este Content-Type? Si algun candidato no es un binario conocido. */
export function seInspecciona(tipo: Tipo): boolean {
  return candidatosDeTipo(tipo).some((t) => formatoDe(t) !== null);
}

// %XX a bytes; un % que no forma un par queda tal cual (como hacen PHP y la mayoria)
function porcientoABytes(s: string): Buffer {
  const crudo = Buffer.from(s, 'utf8');
  const sal: number[] = [];
  for (let i = 0; i < crudo.length; i++) {
    const c = crudo[i]!;
    if (c === 0x25 && esHex(crudo[i + 1]) && esHex(crudo[i + 2])) {
      sal.push(parseInt(String.fromCharCode(crudo[i + 1]!, crudo[i + 2]!), 16));
      i += 2;
    } else sal.push(c);
  }
  return Buffer.from(sal);
}

function esHex(c: number | undefined): boolean {
  return c !== undefined && ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66));
}

/** Decodifica %XX (sin tocar `+`); en UTF-8 y, si no lo es, en latin1. */
export function decodificarPorciento(s: string): string {
  const b = porcientoABytes(s);
  const u = b.toString('utf8');
  return u.includes('\ufffd') ? b.toString('latin1') : u;
}

/**
 * Un nombre de parametro (ya decodificado) como lo registra PHP (`php_register_variable_ex`, PHP 8): se corta en el
 * primer NUL; se quitan los espacios iniciales; ` ` y `.` pasan a `_` hasta el primer `[`. Si ese `[` tiene un `]`
 * despues, es un arreglo y su nombre base es lo de antes del `[`; si no, el `[` pasa a `_` y, en el resto, ` `, `.`
 * y `[` tambien. null: un nombre vacio, que PHP descarta.
 */
export function nombrePhp(nombre: string): { base: string; arreglo: boolean } | null {
  let n = nombre.split('\u0000', 1)[0]!.replace(/^ +/, '');
  const i = n.indexOf('[');
  const antes = (i < 0 ? n : n.slice(0, i)).replace(/[ .]/g, '_');
  if (antes === '') return null;
  if (i < 0) return { base: antes, arreglo: false };
  if (n.indexOf(']', i + 1) >= 0) return { base: antes, arreglo: true };
  n = antes + '_' + n.slice(i + 1).replace(/[ .[]/g, '_');
  return { base: n, arreglo: false };
}

const esClave = (nombre: string): boolean => NOMBRE_DE_CLAVE.test(nombre) || NOMBRE_DE_CLAVE.test(nombrePhp(nombre)?.base ?? '');

/**
 * ¿Algun nombre es de clave? Cada uno crudo, decodificado y decodificado dos veces (el sistema puede decodificar de
 * mas), y cada forma tambien como la registra PHP.
 */
export function hayNombreDeClave(nombres: string[]): boolean {
  return nombres.some((n) => {
    if (esClave(n)) return true;
    const una = decodificarPorciento(n);
    return esClave(una) || esClave(decodificarPorciento(una));
  });
}

/**
 * Un campo con su valor decodificado; `valor` null: no es un texto (un archivo, un objeto JSON, uno sin valor leido).
 * `json`: es una clave de un cuerpo JSON (PHP no la registra: no enruta, reglas.ts).
 */
export type Par = { nombre: string; valor: string | null; json?: true };

/** Lo leido de un cuerpo: todos los nombres (crudos) y los pares nombre/valor ya decodificados. */
export interface Campos {
  nombres: string[];
  pares: Par[];
  /** pasadas lineales sobre el cuerpo (para acotar el costo de la inspeccion) */
  pasadas?: number;
}

const recortar = (v: string): string => (v.length > TOPE_VALOR ? v.slice(0, TOPE_VALOR) : v);

/** Pares de un texto urlencoded (`&` y tambien `;`); `soloConIgual`: se saltan los que no traen `=`. */
export function leerUrlencoded(texto: string, soloConIgual = false): Campos {
  const c: Campos = { nombres: [], pares: [] };
  for (const par of texto.split(/[&;]/)) {
    if (par === '') continue;
    const i = par.indexOf('=');
    if (i < 0 && soloConIgual) continue;
    const nombre = (i < 0 ? par : par.slice(0, i)).replace(/\+/g, ' ');
    c.nombres.push(nombre);
    c.pares.push({ nombre: decodificarPorciento(nombre), valor: i < 0 ? '' : recortar(decodificarPorciento(par.slice(i + 1).replace(/\+/g, ' '))) });
  }
  return c;
}

/** Nombres de un cuerpo urlencoded (crudos, con `+` como espacio). */
export function nombresUrlencoded(texto: string, soloConIgual = false): string[] {
  return leerUrlencoded(texto, soloConIgual).nombres;
}

// parametros `name` y `name*` de una cabecera Content-Disposition (todas sus apariciones), y si trae `filename`
function disposicion(valor: string): { nombres: string[]; archivo: boolean } {
  const nombres: string[] = [];
  const re = /(?:^|;)\s*(name\*?)\s*=\s*("(?:[^"\\]|\\.)*"?|[^;]*)/gi;
  for (let m = re.exec(valor); m !== null; m = re.exec(valor)) {
    let v = m[2]!.trim();
    if (v.startsWith('"')) v = v.slice(1, v.endsWith('"') && v.length > 1 ? -1 : undefined).replace(/\\(.)/g, '$1');
    if (m[1]!.endsWith('*')) {
      // RFC 5987: charset'idioma'valor-con-%XX
      const partes = v.split("'");
      v = partes.length >= 3 ? partes.slice(2).join("'") : v;
    }
    // los nombres van en UTF-8 dentro del cuerpo (leido como latin1): se releen asi
    const u = Buffer.from(v, 'latin1').toString('utf8');
    nombres.push(u.includes('\ufffd') ? v : u);
  }
  return { nombres, archivo: /(?:^|;)\s*filename\*?\s*=/i.test(valor) };
}

const desplegar = (t: string): string => t.replace(/\r?\n[ \t]+/g, ' ');

/**
 * Las fronteras posibles de un multipart en estos Content-Type: cada aparicion de `boundary` (tambien dentro de otra
 * palabra, como `xboundary`, porque PHP toma la primera subcadena) hasta el `=` siguiente, entre comillas o hasta
 * `,`/`;` (y tambien hasta un espacio).
 */
export function fronteras(tipo: Tipo): string[] {
  const sal = new Set<string>();
  for (const v of candidatosDeTipo(tipo)) {
    const minus = v.toLowerCase();
    for (let i = minus.indexOf('boundary'); i >= 0; i = minus.indexOf('boundary', i + 1)) {
      const j = v.indexOf('=', i + 8);
      if (j < 0) break;
      const resto = v.slice(j + 1);
      for (const r of [resto, resto.replace(/^\s+/, '')]) {
        if (r.startsWith('"')) {
          const k = r.indexOf('"', 1);
          sal.add(k < 0 ? r.slice(1) : r.slice(1, k));
        }
        sal.add(r.split(/[,;]/, 1)[0]!); // como PHP
        sal.add(r.split(';', 1)[0]!.trim()); // como los que solo cortan en `;`
        sal.add(r.split(/[,;\s]/, 1)[0]!);
      }
    }
  }
  sal.delete('');
  return [...sal];
}

/** Campos de un multipart/form-data: las partes de cada frontera posible y toda cabecera de parte suelta. */
export function leerMultipart(cuerpo: Buffer, tipo: Tipo): Campos {
  const texto = cuerpo.toString('latin1');
  const c: Campos = { nombres: [], pares: [], pasadas: 0 };
  for (const frontera of fronteras(tipo).slice(0, MAX_FRONTERAS)) {
    c.pasadas!++;
    const partes = texto.split(`--${frontera}`);
    for (const p of partes.slice(1)) {
      const sinSalto = p.replace(/^\r?\n/, '');
      const fin = /\r?\n\r?\n/.exec(sinSalto);
      const cabeceras = desplegar(fin ? sinSalto.slice(0, fin.index) : sinSalto);
      const valor = fin ? sinSalto.slice(fin.index + fin[0].length).replace(/\r?\n$/, '') : null;
      for (const linea of cabeceras.split(/\r?\n/)) {
        const d = /^\s*content-disposition\s*:(.*)$/i.exec(linea);
        if (!d) continue;
        const { nombres, archivo } = disposicion(d[1]!);
        for (const n of nombres) {
          c.nombres.push(n);
          const texto = valor === null || archivo ? null : Buffer.from(valor, 'latin1').toString('utf8');
          c.pares.push({ nombre: n, valor: texto === null ? null : recortar(texto) });
        }
      }
    }
  }
  // cualquier cabecera de parte suelta (frontera mal declarada, o una que el sistema lea distinto), ya desplegada
  c.pasadas!++;
  for (const d of desplegar(texto).matchAll(/(?:^|\n)[ \t]*content-disposition[ \t]*:([^\r\n]*)/gi)) {
    c.nombres.push(...disposicion(d[1]!).nombres);
  }
  return c;
}

/** Nombres de los campos de un multipart/form-data. */
export function nombresMultipart(cuerpo: Buffer, tipo: Tipo): string[] {
  return leerMultipart(cuerpo, tipo).nombres;
}

// lee una cadena JSON que empieza en `i` (en la comilla); devuelve su valor y donde termina, o null si no cierra
function cadenaJson(texto: string, i: number): { valor: string; fin: number } | null {
  const n = texto.length;
  let j = i + 1;
  let valor = '';
  while (j < n) {
    const c = texto[j]!;
    if (c === '"') return { valor, fin: j };
    if (c === '\\' && j + 1 < n) {
      const e = texto[j + 1]!;
      if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(texto.slice(j + 2, j + 6))) {
        valor += String.fromCharCode(parseInt(texto.slice(j + 2, j + 6), 16));
        j += 6;
        continue;
      }
      valor += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' } as Record<string, string>)[e] ?? e;
      j += 2;
      continue;
    }
    valor += c;
    j++;
  }
  return null;
}

/**
 * Pares clave/valor de un JSON, a cualquier profundidad, con sus escapes resueltos. Lector tolerante: sirve con un
 * JSON cortado; una cadena seguida de `:` es una clave, y su valor es la cadena que sigue (null si no es una cadena).
 */
export function paresJson(texto: string): Par[] {
  const sal: Par[] = [];
  const n = texto.length;
  let i = 0;
  while (i < n) {
    if (texto[i] !== '"') {
      i++;
      continue;
    }
    const cad = cadenaJson(texto, i);
    if (cad === null) break;
    let k = cad.fin + 1;
    while (k < n && /\s/.test(texto[k]!)) k++;
    if (texto[k] === ':') {
      let v = k + 1;
      while (v < n && /\s/.test(texto[v]!)) v++;
      const val = texto[v] === '"' ? cadenaJson(texto, v) : null;
      sal.push({ nombre: cad.valor, valor: val === null ? null : recortar(val.valor) });
    }
    i = cad.fin + 1;
  }
  return sal;
}

/** Claves de un JSON (ver paresJson). */
export function clavesJson(texto: string): string[] {
  return paresJson(texto).map((p) => p.nombre);
}

function sumar(a: Campos, b: Campos): void {
  a.nombres.push(...b.nombres);
  a.pares.push(...b.pares);
  a.pasadas = (a.pasadas ?? 0) + (b.pasadas ?? 1);
}

/**
 * Todos los campos de los primeros bytes de un cuerpo (hasta TOPE_INSPECCION), leidos con cada formato que pueda
 * aplicar segun los candidatos de su Content-Type. Sin formato (binarios conocidos): vacio.
 */
export function leerCampos(tipo: Tipo, primeros: Buffer): Campos {
  const cuerpo = primeros.length > TOPE_INSPECCION ? primeros.subarray(0, TOPE_INSPECCION) : primeros;
  const formatos = new Set(candidatosDeTipo(tipo).map(formatoDe));
  const c: Campos = { nombres: [], pares: [], pasadas: 0 };
  const texto = cuerpo.toString('utf8').replace(/^\ufeff/, '');
  if (formatos.has('urlencoded')) sumar(c, leerUrlencoded(texto));
  if (formatos.has('multipart') || formatos.has('adivinar')) sumar(c, leerMultipart(cuerpo, tipo));
  if (formatos.has('json') || formatos.has('adivinar')) {
    const p = paresJson(texto).map((x): Par => ({ ...x, json: true }));
    sumar(c, { nombres: p.map((x) => x.nombre), pares: p });
  }
  // un texto libre no es un formulario: en urlencoded adivinado cuentan solo los pares con `=`
  if (formatos.has('adivinar') && !formatos.has('urlencoded')) sumar(c, leerUrlencoded(texto, true));
  return c;
}

/**
 * ¿Lleva el cuerpo (sus primeros bytes, hasta TOPE_INSPECCION) un campo con nombre de clave? Con cada formato que
 * pueda aplicar (ver leerCampos). Los binarios conocidos no se inspeccionan: false.
 */
export function campoDeClaveEn(tipo: Tipo, primeros: Buffer): boolean {
  return hayNombreDeClave(leerCampos(tipo, primeros).nombres);
}

/** La consulta de una ruta (sin `?` ni fragmento), o ''. */
export function consultaDe(ruta: string): string {
  const q = ruta.indexOf('?');
  return q < 0 ? '' : ruta.slice(q + 1).split('#', 1)[0]!;
}

/** ¿Algun parametro de la consulta tiene nombre de clave? (`?password=...` tambien lo acepta mas de un sistema) */
export function consultaConClave(ruta: string): boolean {
  return hayNombreDeClave(leerUrlencoded(consultaDe(ruta)).nombres);
}
