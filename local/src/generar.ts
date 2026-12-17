// Generar usuarios MySQL por la UAPI de cPanel (11.7, "generar"). La clave la crea el agente, nunca la IA.
import { randomBytes } from 'node:crypto';
import type { Entrada } from './boveda.js';
import { crearTachador } from './tachado.js';
import { autenticar, baseValida } from './usos/http.js';
import { ErrorUso } from './usos/error.js';

export const LARGO_CLAVE = 24;
export const PRIVILEGIOS_LECTURA = 'SELECT';
export const PRIVILEGIOS_ESCRITURA = 'SELECT,INSERT,UPDATE,DELETE';
const ALFABETO = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const NOMBRE = /^[a-z0-9_]+$/;
const MAX_USUARIO = 32; // limite de MySQL para el nombre de usuario (con el prefijo)
const MAX_BASE = 64;
const ESPERA_MS = 20_000;

type Admin = Entrada & { tipo: 'http' };
type Fetch = typeof fetch;

/** 24 caracteres de [A-Za-z0-9] con muestreo por rechazo (sin sesgo de modulo). */
export function claveAlAzar(): string {
  const limite = 256 - (256 % ALFABETO.length); // 248: lo que pase de ahi se descarta
  let s = '';
  while (s.length < LARGO_CLAVE) {
    for (const b of randomBytes(LARGO_CLAVE * 2)) {
      if (b < limite && s.length < LARGO_CLAVE) s += ALFABETO[b % ALFABETO.length];
    }
  }
  return s;
}

/** Prefijo de la cuenta cPanel (`<usuario>_`) y nombres completos; error si algo no sirve. */
export function prepararNombres(admin: Entrada, usuario: string, base: string): { prefijo: string; usuario: string; base: string } {
  if (admin.tipo !== 'http' || admin.plantilla.auth.forma !== 'cpanel') {
    throw new ErrorUso('La credencial de administración debe ser http con la forma cpanel.');
  }
  const prefijo = `${admin.plantilla.auth.usuario}_`;
  if (!NOMBRE.test(prefijo.slice(0, -1))) throw new ErrorUso('El usuario de cPanel de esa credencial no es válido para derivar el prefijo.');
  const conPrefijo = (n: string, campo: string) => {
    if (!NOMBRE.test(n)) throw new ErrorUso(`El nombre ${campo} solo puede llevar letras minúsculas, números y guion bajo.`);
    return n.startsWith(prefijo) ? n : prefijo + n;
  };
  const u = conPrefijo(usuario, 'del usuario');
  const b = conPrefijo(base, 'de la base');
  if (u.length > MAX_USUARIO) throw new ErrorUso(`El usuario MySQL completo («${u}») pasa de ${MAX_USUARIO} caracteres.`);
  if (b.length > MAX_BASE) throw new ErrorUso(`El nombre completo de la base pasa de ${MAX_BASE} caracteres.`);
  return { prefijo, usuario: u, base: b };
}

async function uapi(admin: Admin, f: Fetch, modulo: string, campos: Record<string, string>, secretos: string[]): Promise<void> {
  const b = baseValida(admin.plantilla, {});
  const ruta = `${b.pathname.replace(/\/+$/, '')}/execute/Mysql/${modulo}`;
  const { url, cab } = autenticar(admin, new URL(ruta, b), [['content-type', 'application/x-www-form-urlencoded']]);
  const redactar = (t: string) => {
    const tach = crearTachador([...secretos, admin.secreto].map((x) => new TextEncoder().encode(x)));
    const a = tach.pasar(new TextEncoder().encode(t));
    return new TextDecoder().decode(a) + new TextDecoder().decode(tach.terminar());
  };
  let r: Response;
  try {
    r = await f(url, { method: 'POST', headers: cab, body: new URLSearchParams(campos).toString(), redirect: 'manual', signal: AbortSignal.timeout(ESPERA_MS) });
  } catch {
    throw new ErrorUso('No se pudo hablar con cPanel.');
  }
  let j: { status?: unknown; errors?: unknown } | null = null;
  try {
    j = (await r.json()) as { status?: unknown; errors?: unknown } | null;
  } catch {
    // no es JSON
  }
  if (r.status >= 200 && r.status < 300 && j?.status === 1) return;
  const errores = Array.isArray(j?.errors) ? (j.errors as unknown[]).filter((e): e is string => typeof e === 'string').join(' ') : '';
  throw new ErrorUso(`cPanel rechazó la operación (${modulo})${errores ? `: ${redactar(errores).slice(0, 500)}` : ` (HTTP ${r.status})`}`);
}

/** Borra un usuario MySQL de cPanel; devuelve si se pudo. */
export async function borrarUsuarioMysql(admin: Admin, usuario: string, f: Fetch = fetch): Promise<boolean> {
  try {
    await uapi(admin, f, 'delete_user', { name: usuario }, []);
    return true;
  } catch {
    return false;
  }
}

/**
 * Crea el usuario y le da permisos sobre la base (nunca ALL). Si los permisos fallan, borra el usuario:
 * no queda nada a medias. Devuelve la entrada para la boveda y la clave (que solo va al telefono).
 */
export async function generarMysql(o: {
  admin: Admin;
  alias: string;
  usuario: string;
  base: string;
  soloLectura: boolean;
  fetch?: Fetch;
}): Promise<{ entrada: Entrada & { tipo: 'mysql' }; clave: string }> {
  const f = o.fetch ?? fetch;
  const n = prepararNombres(o.admin, o.usuario, o.base);
  const clave = claveAlAzar();
  await uapi(o.admin, f, 'create_user', { name: n.usuario, password: clave }, [clave]);
  try {
    await uapi(
      o.admin,
      f,
      'set_privileges_on_database',
      { user: n.usuario, database: n.base, privileges: o.soloLectura ? PRIVILEGIOS_LECTURA : PRIVILEGIOS_ESCRITURA },
      [clave],
    );
  } catch (e) {
    const borrado = await borrarUsuarioMysql(o.admin, n.usuario, f);
    const msg = e instanceof Error ? e.message : 'cPanel falló.';
    throw new ErrorUso(borrado ? msg : `${msg} Además no se pudo borrar el usuario «${n.usuario}»; bórralo en cPanel.`);
  }
  return {
    entrada: {
      alias: o.alias,
      tipo: 'mysql',
      secreto: clave,
      plantilla: { host: 'localhost', usuario: n.usuario, bases: [n.base], permiteDump: false },
    },
    clave,
  };
}
