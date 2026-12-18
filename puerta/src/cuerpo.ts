// Regla «campo de clave» (plan, Task 9): ¿lleva el cuerpo de una peticion un campo cuyo NOMBRE parece de clave?
// Solo se miran nombres, nunca valores: un comentario que dice «password» pasa. Los nombres se leen ya decodificados,
// como los leeria el sistema real: urlencoded (`+` y %XX), multipart (`name=` con o sin comillas y `name*=` de
// RFC 5987) y JSON (claves a cualquier profundidad, con escapes \uXXXX). Funciones puras, sin estado.

/** Sobre NOMBRES de campo, nunca valores. */
export const NOMBRE_DE_CLAVE = /pass|pwd|clave|contrase/i;

/** Cuanto del cuerpo se inspecciona (lo demas pasa sin mirar: hueco declarado en LEEME). */
export const TOPE_INSPECCION = 256 * 1024;

export type Formato = 'urlencoded' | 'multipart' | 'json' | 'adivinar' | null;

/** El tipo de medio, sin parametros y en minusculas ('' si no hay). */
export function tipoDeMedio(tipo: string | undefined): string {
  return (tipo ?? '').split(';', 1)[0]!.trim().toLowerCase();
}

/**
 * Que formato se inspecciona segun el Content-Type. `adivinar`: sin tipo o text/plain, que muchos sistemas leen
 * igual como formulario o JSON (se prueban los tres). null: no se inspecciona (binarios, XML, octet-stream...).
 */
export function formatoDe(tipo: string | undefined): Formato {
  const m = tipoDeMedio(tipo);
  if (m === 'application/x-www-form-urlencoded') return 'urlencoded';
  if (m === 'multipart/form-data') return 'multipart';
  if (m === 'application/json' || m === 'text/json' || /^application\/[a-z0-9.+-]*\+json$/.test(m)) return 'json';
  if (m === '' || m === 'text/plain') return 'adivinar';
  return null;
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

const esClave = (nombre: string): boolean => NOMBRE_DE_CLAVE.test(nombre);

// cada nombre en su forma cruda y decodificada (una y dos veces): el sistema real puede decodificar de mas
function algunaForma(nombre: string): boolean {
  if (esClave(nombre)) return true;
  const una = decodificarPorciento(nombre);
  return esClave(una) || esClave(decodificarPorciento(una));
}

/** Nombres de un cuerpo urlencoded (`&` y tambien `;`, que algunos servidores aceptan). */
export function nombresUrlencoded(texto: string, soloConIgual = false): string[] {
  const sal: string[] = [];
  for (const par of texto.split(/[&;]/)) {
    if (par === '') continue;
    const i = par.indexOf('=');
    if (i < 0 && soloConIgual) continue;
    sal.push((i < 0 ? par : par.slice(0, i)).replace(/\+/g, ' '));
  }
  return sal;
}

function urlencodedConClave(texto: string, soloConIgual = false): boolean {
  return nombresUrlencoded(texto, soloConIgual).some(algunaForma);
}

// parametros `name` y `name*` de una cabecera Content-Disposition (todas sus apariciones)
function nombresDeDisposicion(valor: string): string[] {
  const sal: string[] = [];
  const re = /(?:^|;)\s*(name\*?)\s*=\s*("(?:[^"\\]|\\.)*"?|[^;]*)/gi;
  for (let m = re.exec(valor); m !== null; m = re.exec(valor)) {
    let v = m[2]!.trim();
    if (v.startsWith('"')) v = v.slice(1, v.endsWith('"') && v.length > 1 ? -1 : undefined).replace(/\\(.)/g, '$1');
    if (m[1]!.endsWith('*')) {
      // RFC 5987: charset'idioma'valor-con-%XX
      const partes = v.split("'");
      v = partes.length >= 3 ? partes.slice(2).join("'") : v;
    }
    sal.push(v);
  }
  return sal;
}

/** Nombres de los campos de un multipart/form-data (sin frontera, se miran todas las cabeceras de parte). */
export function nombresMultipart(cuerpo: Buffer, tipo: string | undefined): string[] {
  const texto = cuerpo.toString('latin1');
  const m = /;\s*boundary\s*=\s*("([^"]*)"|[^;\s]+)/i.exec(tipo ?? '');
  const frontera = m ? (m[2] ?? m[1]!) : null;
  const sal: string[] = [];
  const deCabeceras = (bloque: string): void => {
    // se despliegan las lineas continuadas (obs-fold)
    for (const linea of bloque.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
      const d = /^\s*content-disposition\s*:(.*)$/i.exec(linea);
      if (d) sal.push(...nombresDeDisposicion(d[1]!));
    }
  };
  if (frontera !== null && frontera !== '') {
    const partes = texto.split(`--${frontera}`);
    for (const p of partes.slice(1)) {
      const sinSalto = p.replace(/^\r?\n/, '');
      const fin = /\r?\n\r?\n/.exec(sinSalto);
      deCabeceras(fin ? sinSalto.slice(0, fin.index) : sinSalto);
    }
  }
  // ademas, cualquier cabecera de parte suelta (frontera mal declarada, o una que el sistema lea distinto)
  for (const d of texto.matchAll(/(?:^|\n)[ \t]*content-disposition[ \t]*:([^\r\n]*)/gi)) sal.push(...nombresDeDisposicion(d[1]!));
  // los nombres van en UTF-8 dentro del cuerpo: se releen asi
  return sal.map((n) => {
    const u = Buffer.from(n, 'latin1').toString('utf8');
    return u.includes('\ufffd') ? n : u;
  });
}

function multipartConClave(cuerpo: Buffer, tipo: string | undefined): boolean {
  return nombresMultipart(cuerpo, tipo).some(algunaForma);
}

/**
 * Claves de objeto de un JSON, a cualquier profundidad, con sus escapes ya resueltos. Lector tolerante: sirve con
 * un JSON cortado (los primeros 256 KiB de uno mayor); una cadena seguida de `:` es una clave.
 */
export function clavesJson(texto: string): string[] {
  const sal: string[] = [];
  const n = texto.length;
  let i = 0;
  while (i < n) {
    if (texto[i] !== '"') {
      i++;
      continue;
    }
    let j = i + 1;
    let valor = '';
    let cerrada = false;
    while (j < n) {
      const c = texto[j]!;
      if (c === '"') {
        cerrada = true;
        break;
      }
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
    if (!cerrada) break;
    let k = j + 1;
    while (k < n && /\s/.test(texto[k]!)) k++;
    if (texto[k] === ':') sal.push(valor);
    i = j + 1;
  }
  return sal;
}

function jsonConClave(texto: string): boolean {
  return clavesJson(texto).some(algunaForma);
}

/**
 * ¿Lleva el cuerpo (sus primeros bytes, hasta TOPE_INSPECCION) un campo con nombre de clave? urlencoded, multipart y
 * JSON segun el Content-Type (sin importar mayusculas ni parametros como charset); sin tipo o con text/plain se
 * prueban los tres. Otros tipos (octet-stream, imagenes, XML...) no se inspeccionan: false.
 */
export function campoDeClaveEn(tipo: string | undefined, primeros: Buffer): boolean {
  const cuerpo = primeros.length > TOPE_INSPECCION ? primeros.subarray(0, TOPE_INSPECCION) : primeros;
  const formato = formatoDe(tipo);
  if (formato === null) return false;
  const texto = cuerpo.toString('utf8').replace(/^\ufeff/, '');
  switch (formato) {
    case 'urlencoded':
      return urlencodedConClave(texto);
    case 'multipart':
      return multipartConClave(cuerpo, tipo);
    case 'json':
      return jsonConClave(texto);
    case 'adivinar': {
      // sin tipo declarado el sistema puede leerlo de cualquier forma: se prueban todas las que apliquen. Un texto
      // libre no es un formulario: en urlencoded cuentan solo los pares con `=` (un texto que dice «password» pasa)
      const inicio = texto.trimStart();
      if ((inicio.startsWith('{') || inicio.startsWith('[')) && jsonConClave(texto)) return true;
      if (inicio.startsWith('--') && multipartConClave(cuerpo, tipo)) return true;
      return urlencodedConClave(texto, true);
    }
  }
}

/** ¿Algun parametro de la consulta tiene nombre de clave? (`?password=...` tambien lo acepta mas de un sistema) */
export function consultaConClave(ruta: string): boolean {
  const q = ruta.indexOf('?');
  if (q < 0) return false;
  const consulta = ruta.slice(q + 1).split('#', 1)[0]!;
  return urlencodedConClave(consulta);
}
