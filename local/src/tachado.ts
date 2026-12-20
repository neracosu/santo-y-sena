// Tachado en flujo: reemplaza secretos (y sus codificaciones) por **** aunque lleguen partidos entre trozos.

const MIN_BYTES = 8;
const MARCA = new TextEncoder().encode('****');

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

// Parte de la codificacion base64 que no depende de los bytes vecinos, para cada alineacion (0, 1 o 2 bytes antes).
function b64Alineado(s: Uint8Array, k: number, url: boolean): Uint8Array {
  const total = k + s.length;
  let bits = 0;
  let acum = 0;
  let salida = '';
  const pasar = (b: number) => {
    acum = (acum << 8) | b;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      salida += B64[(acum >> bits) & 63];
    }
    acum &= (1 << bits) - 1;
  };
  for (let i = 0; i < k; i++) pasar(0);
  for (const b of s) pasar(b);
  const inicio = Math.ceil((8 * k) / 6);
  const fin = Math.floor((8 * total) / 6);
  let r = salida.slice(inicio, fin);
  if (url) r = r.replace(/\+/g, '-').replace(/\//g, '_');
  return new TextEncoder().encode(r);
}

function formas(s: Uint8Array): Uint8Array[] {
  const t = new TextEncoder();
  const out: Uint8Array[] = [s.slice()];
  for (let k = 0; k < 3; k++) {
    out.push(b64Alineado(s, k, false), b64Alineado(s, k, true));
  }
  const hex = Buffer.from(s).toString('hex');
  out.push(t.encode(hex), t.encode(hex.toUpperCase()));
  const texto = new TextDecoder().decode(s);
  const pct = encodeURIComponent(texto);
  out.push(t.encode(pct), t.encode(pct.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())));
  // como texto dentro de un JSON (una API que devuelve la clave) y dentro de un HTML (una pagina que la muestra):
  // solo cambian si la clave trae comillas, barras, &, <, > o letras fuera de ASCII
  for (const f of [...formasJson(texto), ...formasHtml(texto)]) if (f !== texto) out.push(t.encode(f));
  return out;
}

function formasJson(texto: string): string[] {
  const j = JSON.stringify(texto).slice(1, -1);
  const barra = j.replace(/\//g, '\\/'); // json_encode de PHP escapa la barra
  const u = (x: string) => x.replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  return [j, barra, u(j), u(barra)];
}

function formasHtml(texto: string): string[] {
  const base = texto.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return ['&#39;', '&#x27;', '&#039;', '&apos;'].map((ap) => base.replace(/'/g, ap));
}

// Partes de una llave PEM: cada linea base64 de 8 o mas caracteres y el cuerpo unido sin saltos.
function partesPem(s: Uint8Array): Uint8Array[] {
  const texto = new TextDecoder().decode(s);
  if (!texto.includes('-----BEGIN')) return [];
  const lineas = texto
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('-----'));
  const partes = lineas.filter((l) => l.length >= MIN_BYTES);
  const unido = lineas.join('');
  if (unido.length >= MIN_BYTES) partes.push(unido);
  return partes.map((p) => new TextEncoder().encode(p));
}

export function variantes(secreto: Uint8Array): Uint8Array[] {
  if (secreto.length < MIN_BYTES) return [];
  const base = [secreto, ...partesPem(secreto)];
  const vistos = new Set<string>();
  const out: Uint8Array[] = [];
  for (const b of base) {
    for (const f of formas(b)) {
      if (f.length < MIN_BYTES) continue;
      const clave = Buffer.from(f).toString('latin1');
      if (vistos.has(clave)) continue;
      vistos.add(clave);
      out.push(f);
    }
  }
  return out;
}

function unir(a: Uint8Array, b: Uint8Array): Buffer {
  return Buffer.concat([a, b]);
}

export function crearTachador(secretos: Uint8Array[]): { pasar(trozo: Uint8Array): Uint8Array; terminar(): Uint8Array } {
  const vars = secretos.flatMap((s) => variantes(s).map((v) => Buffer.from(v)));
  const largoMax = vars.reduce((m, v) => Math.max(m, v.length), 0);
  let retenido: Uint8Array = new Uint8Array(0);

  // intervalos [ini, fin) de todas las apariciones, ya fusionados
  const buscar = (buf: Buffer): Array<[number, number]> => {
    const r: Array<[number, number]> = [];
    for (const v of vars) {
      let i = buf.indexOf(v);
      while (i !== -1) {
        r.push([i, i + v.length]);
        i = buf.indexOf(v, i + 1);
      }
    }
    r.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const m: Array<[number, number]> = [];
    for (const x of r) {
      const u = m[m.length - 1];
      if (u && x[0] <= u[1]) u[1] = Math.max(u[1], x[1]);
      else m.push([x[0], x[1]]);
    }
    return m;
  };

  // emite buf[0, hasta) con los intervalos tachados; los intervalos caben enteros antes de hasta
  const emitir = (buf: Buffer, ms: Array<[number, number]>, hasta: number): Buffer => {
    const partes: Uint8Array[] = [];
    let pos = 0;
    for (const [a, b] of ms) {
      if (a >= hasta) break;
      partes.push(buf.subarray(pos, a), MARCA);
      pos = b;
    }
    partes.push(buf.subarray(pos, hasta));
    return Buffer.concat(partes);
  };

  return {
    pasar(trozo) {
      if (vars.length === 0) return trozo;
      const buf = unir(retenido, trozo);
      const ms = buscar(buf);
      let hasta = Math.max(0, buf.length - (largoMax - 1));
      // una aparicion que cruza el limite se emite completa
      for (const [a, b] of ms) if (a < hasta && b > hasta) hasta = b;
      const salida = emitir(buf, ms, hasta);
      retenido = Uint8Array.from(buf.subarray(hasta));
      return salida;
    },
    terminar() {
      if (vars.length === 0 || retenido.length === 0) return new Uint8Array(0);
      const buf = Buffer.from(retenido);
      retenido = new Uint8Array(0);
      return emitir(buf, buscar(buf), buf.length);
    },
  };
}
