import { ErrorCli, ALIAS } from './comun.js';

// Lectores de archivos de configuracion ajenos (my.cnf, ~/.ssh/config) y deteccion del tipo.

export type MyCnf = { usuario?: string; clave?: string; host?: string; puerto?: number; socket?: string; otrosGrupos: boolean };

// Valor de una opcion de my.cnf: entre comillas se respeta tal cual (con escapes); sin comillas termina en « #».
function valorMyCnf(crudo: string): string {
  const v = crudo.trim();
  const q = v[0];
  if (q === '"' || q === "'") {
    let r = '';
    for (let i = 1; i < v.length; i++) {
      const c = v[i]!;
      if (c === '\\' && i + 1 < v.length) {
        const n = v[++i]!;
        const mapa: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', s: ' ', '\\': '\\', '"': '"', "'": "'" };
        r += mapa[n] ?? '\\' + n;
      } else if (c === q) {
        const resto = v.slice(i + 1).trim();
        if (resto !== '' && !resto.startsWith('#') && !resto.startsWith(';')) throw new ErrorCli('Hay texto después de las comillas de un valor del my.cnf; revísalo.');
        return r;
      } else r += c;
    }
    throw new ErrorCli('Un valor del my.cnf tiene comillas sin cerrar; no se lee para no guardar una clave cortada.');
  }
  const i = v.search(/\s#|^#/);
  return (i >= 0 ? v.slice(0, i) : v).trim();
}

/** Lee un my.cnf: el grupo pedido (client por defecto). Rechaza !include. */
export function leerMyCnf(texto: string, grupo = 'client'): MyCnf {
  const r: MyCnf = { otrosGrupos: false };
  let actual = '';
  for (const bruta of texto.split(/\r?\n/)) {
    const l = bruta.trim();
    if (l === '' || l.startsWith('#') || l.startsWith(';')) continue;
    if (/^!include(dir)?\b/.test(l)) throw new ErrorCli('`!include` no se sigue; indica el archivo incluido con --desde.');
    const g = /^\[([^\]]+)\]/.exec(l);
    if (g) {
      actual = g[1]!.trim();
      if (actual !== grupo) r.otrosGrupos = true;
      continue;
    }
    if (actual !== grupo) continue;
    const m = /^([A-Za-z0-9_-]+)\s*(?:=(.*))?$/.exec(l);
    if (!m || m[2] === undefined) continue;
    const k = m[1]!.replace(/-/g, '_').toLowerCase();
    const v = valorMyCnf(m[2]);
    if (k === 'user') r.usuario = v;
    else if (k === 'password') r.clave = v;
    else if (k === 'host') r.host = v;
    else if (k === 'socket') r.socket = v;
    else if (k === 'port') {
      const n = Number(v);
      if (!/^[0-9]+$/.test(v) || n < 1 || n > 65535) throw new ErrorCli('El puerto del my.cnf no es válido.');
      r.puerto = n;
    }
  }
  return r;
}

export type SshConfig = { hostName: string; puerto: number; usuario?: string; identityFile?: string };

function expandirHome(r: string): string {
  const home = process.env.HOME ?? '';
  return r === '~' ? home : r.startsWith('~/') ? home + r.slice(1) : r;
}

export { expandirHome };

function sinComillas(v: string): string {
  const t = v.trim();
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
}

/** Lee ~/.ssh/config para un alias de Host exacto (sin comodines, sin Match, sin Include). */
export function leerSshConfig(texto: string, host: string): SshConfig {
  let dentro = false;
  let hallado = false;
  const v: Record<string, string> = {};
  for (const bruta of texto.split(/\r?\n/)) {
    const l = bruta.trim();
    if (l === '' || l.startsWith('#')) continue;
    const m = /^([A-Za-z]+)(?:\s*=\s*|\s+)(.*)$/.exec(l);
    if (!m) continue;
    const k = m[1]!.toLowerCase();
    if (k === 'host') {
      const pats = m[2]!.replace(/\s+#.*$/, '').split(/\s+/).map(sinComillas);
      dentro = pats.includes(host);
      if (dentro) hallado = true;
    } else if (k === 'match') dentro = false;
    else if (dentro && v[k] === undefined) v[k] = sinComillas(m[2]!.replace(/\s+#.*$/, ''));
  }
  if (!hallado) throw new ErrorCli(`No hay un Host «${host}» en ese archivo.`);
  const pt = v.port === undefined ? 22 : Number(v.port);
  if (!Number.isInteger(pt) || pt < 1 || pt > 65535) throw new ErrorCli('El Port del Host no es válido.');
  return {
    hostName: v.hostname ?? host,
    puerto: pt,
    ...(v.user !== undefined ? { usuario: v.user } : {}),
    ...(v.identityfile !== undefined ? { identityFile: expandirHome(v.identityfile) } : {}),
  };
}

/** Tipo de un archivo leido: llave privada, my.cnf o nada reconocible. */
export function detectarDesdeTexto(texto: string): 'mysql' | 'ssh-llave' | null {
  if (/^\s*-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(texto)) return 'ssh-llave';
  const tieneGrupo = /^\s*\[[^\]]+\]\s*$/m.test(texto);
  if (tieneGrupo && /^\s*(user|password|host|socket|port)\s*=/im.test(texto)) return 'mysql';
  return null;
}

export type Destino =
  | { tipo: 'ssh'; usuario: string; host: string; puerto?: number }
  | { tipo: 'http'; base: string }
  | { tipo: 'mysql' };

/** Lo que la persona pega en la primera pregunta: usuario@host[:puerto], una URL https o «mysql». */
export function detectarDestino(linea: string): Destino | null {
  const t = linea.trim();
  if (t.toLowerCase() === 'mysql') return { tipo: 'mysql' };
  if (/^https:\/\//i.test(t)) {
    try {
      new URL(t);
      return { tipo: 'http', base: t };
    } catch {
      return null;
    }
  }
  const m = /^([A-Za-z0-9._-]+)@([A-Za-z0-9][A-Za-z0-9.-]*)(?::([0-9]{1,5}))?$/.exec(t);
  if (!m) return null;
  const p = m[3] === undefined ? undefined : Number(m[3]);
  if (p !== undefined && (p < 1 || p > 65535)) return null;
  return { tipo: 'ssh', usuario: m[1]!, host: m[2]!, ...(p !== undefined ? { puerto: p } : {}) };
}

/** Alias sugerido: mysql-<usuario>, ssh-<host sin dominio>, http-<host>. Siempre cumple ALIAS. */
export function sugerirAlias(tipo: 'mysql' | 'ssh' | 'http', destino: { usuario?: string; host?: string }): string {
  let base = tipo === 'mysql' ? destino.usuario : destino.host;
  base = base ?? '';
  if (tipo === 'ssh' && !/^[0-9.]+$/.test(base)) base = base.split('.')[0]!;
  const limpio = base.replace(/[^A-Za-z0-9._-]/g, '-');
  const a = `${tipo}-${limpio}`.replace(/-+$/, '').slice(0, 64);
  return ALIAS.test(a) ? a : tipo;
}

/** Ofrecer borrar el original solo si es una llave suelta o un archivo sin otras cosas. */
export function puedeOfrecerBorrar(ruta: string, tipo: 'mysql' | 'ssh-llave' | 'ssh-config' | 'http', otrosGrupos = false): boolean {
  if (tipo === 'ssh-config') return false;
  if (/(^|\/)\.ssh\/config$/.test(ruta)) return false;
  if (tipo === 'mysql') return !otrosGrupos;
  return tipo === 'ssh-llave';
}
