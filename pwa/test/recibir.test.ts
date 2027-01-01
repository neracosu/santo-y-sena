// Quien recibe (R): la logica de la pagina /i/<id> contra un S real, con un E hecho con el cliente de la app.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { b64u, deB64u, firmaNueva, hpkeNuevo } from '@santo-y-sena/nucleo/primitivas';
import { codificarReto, formatearEnlace, leerEnlace, nombreSeguro, recibirSolicitud } from '@santo-y-sena/nucleo/enlaces';
import { abrirCustodia, aprobarComoRespaldo, codificarAprobacionRespaldo, crearCustodia } from '@santo-y-sena/nucleo/equipos';
import { AlmacenMemoria } from '../src/almacen.js';
import { Emisor } from '../src/enlaces.js';
import { debeAvisarAlSalir, Receptor, tomarEnlace, type PasoR } from '../src/recibir-logica.js';
import { guardarArchivo, pantallaReceptor, pintorReceptor, TEXTO_BORRADO, TEXTO_POR_RESPALDO, type AccionesReceptor } from '../src/pantallas-recibir.js';
import type { Extension } from '../../relevo/src/extensiones.js';
import { firmada, levantarS, ORIGEN, ReceptorDePrueba, sinCifrado, type S } from './ayuda-enlaces.js';
import { botonCon, buscar, conClase, documentoFalso, Elemento, todos } from './dom-falso.js';

let cierres: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cierres) await c();
  cierres = [];
});

const dormir = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
async function hasta(f: () => boolean, ms = 15_000): Promise<void> {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (f()) return;
    await dormir(10);
  }
  throw new Error('no se cumplio a tiempo');
}

interface Pedido { url: string; metodo: string; cuerpo: string; cabeceras: string }

async function montar() {
  const s = await levantarS();
  cierres.push(s.cerrar);
  const e = new Emisor({ almacen: new AlmacenMemoria(), base: s.base, origen: ORIGEN, reloj: () => s.reloj.t });
  return { s, e };
}

/** Un R de la pagina, con todo lo que pide por la red anotado. */
function receptor(s: S, enlace: string, o: { fetch?: typeof fetch; plazoTrozoMs?: number } = {}) {
  const pasos: PasoR[] = [];
  const pedidos: Pedido[] = [];
  const base = o.fetch ?? fetch;
  const f: typeof fetch = async (u, init) => {
    const cuerpo = init?.body === undefined || init.body === null ? '' : typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body as ArrayBuffer);
    pedidos.push({ url: String(u), metodo: init?.method ?? 'GET', cuerpo, cabeceras: JSON.stringify(init?.headers ?? {}) });
    return base(u, init);
  };
  const plazo = o.plazoTrozoMs === undefined ? {} : { plazoTrozoMs: o.plazoTrozoMs };
  const r = new Receptor({ enlace, base: s.base, fetch: f, reloj: () => s.reloj.t, esperaS: 1, pausaMs: 20, ...plazo, alCambiar: (p) => pasos.push(p) });
  cierres.push(async () => r.detener());
  const ultimo = () => pasos[pasos.length - 1];
  const codigo = async (): Promise<string> => {
    await hasta(() => ultimo()?.t === 'codigo');
    return (ultimo() as { codigo: string }).codigo;
  };
  return { r, pasos, pedidos, ultimo, codigo };
}

const otroCodigo = (c: string): string => String((Number(c) + 1) % 10000).padStart(4, '0');

describe('R: el enlace', () => {
  it('tomarEnlace lee la direccion entera y quita el fragmento de la barra', () => {
    const llamadas: unknown[][] = [];
    const href = 'https://app.example/i/AAAAAAAAAAAAAAAAAAAAAA#clave.huella';
    const leido = tomarEnlace({ href, pathname: '/i/AAAAAAAAAAAAAAAAAAAAAA' }, { replaceState: (...a: unknown[]) => void llamadas.push(a) });
    expect(leido).toBe(href);
    expect(llamadas).toEqual([[null, '', '/i/AAAAAAAAAAAAAAAAAAAAAA']]);
  });

  it('un enlace invalido o incompleto no pide nada al servidor', async () => {
    const { s, e } = await montar();
    const { enlace } = await e.crear('secreto', {});
    const malos = [
      enlace.slice(0, enlace.indexOf('#')),
      enlace.slice(0, -1),
      `${enlace}A`,
      enlace.slice(0, enlace.lastIndexOf('.')) + enlace.slice(enlace.lastIndexOf('.') + 1),
      enlace.replace('https://', 'ftp://'),
      enlace.replace('#', '?x=1#'),
      `${enlace}#otro`,
      'https://app.example/i/corto#a.b',
      '',
    ];
    for (const malo of malos) {
      const x = receptor(s, malo);
      expect(await x.r.abrir(), malo).toEqual({ t: 'invalido' });
      expect(x.pedidos).toEqual([]);
    }
  });

  it('inexistente, vencido y cancelado dan lo mismo', async () => {
    const { s, e } = await montar();
    const a = await e.crear('secreto', { vigencia: '24h' });
    const b = await e.crear('secreto', {});
    const l = leerEnlace(a.enlace);
    const inexistente = formatearEnlace(ORIGEN, b64u(new Uint8Array(16).fill(9)), l.fragmento);
    expect(await receptor(s, inexistente).r.abrir()).toEqual({ t: 'no-disponible' });
    await e.cancelar(b.id);
    expect(await receptor(s, b.enlace).r.abrir()).toEqual({ t: 'no-disponible' });
    s.reloj.t += 86_400_000;
    expect(await receptor(s, a.enlace).r.abrir()).toEqual({ t: 'no-disponible' });
  });
});

describe('R: la huella de quien envia', () => {
  it('si la huella del enlace no es la de IK_E, no pide nada mas ni muestra codigo', async () => {
    const { s, e } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const l = leerEnlace(enlace);
    const falso = formatearEnlace(ORIGEN, id, { kEnlace: l.fragmento.kEnlace, huellaEmisor: new Uint8Array(16).fill(7) });
    const x = receptor(s, falso);
    expect(await x.r.abrir()).toEqual({ t: 'ajeno' });
    expect(x.pasos.some((p) => p.t === 'codigo' || p.t === 'esperando')).toBe(false);
    expect(x.pedidos.map((p) => p.metodo)).toEqual(['GET']);
    await e.sincronizar();
    expect((await e.enlace(id))!.estado).toBe('abierta');
  });

  it('si S sirve el registro con otro IK_E, tampoco', async () => {
    const { s, e } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const otro = await montar();
    const ajeno = b64u((await otro.e.identidad()).publica);
    const f: typeof fetch = async (u, init) => {
      const r = await fetch(u, init);
      if (!String(u).endsWith(`/api/enlaces/${id}`)) return r;
      return new Response(JSON.stringify({ ...((await r.json()) as object), ik_e: ajeno }), { status: 200 });
    };
    const x = receptor(s, enlace, { fetch: f });
    expect(await x.r.abrir()).toEqual({ t: 'ajeno' });
    expect(x.pedidos).toHaveLength(1);
  });
});

describe('R: recorrido feliz', () => {
  it('muestra el codigo, abre el secreto, S se queda sin c y el fragmento nunca sale', async () => {
    const { s, e } = await montar();
    const secreto = 'la clave del wifi es Ñandú-42';
    const { id, enlace } = await e.crear(secreto, {});
    const x = receptor(s, enlace);
    const fin = x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    await e.sincronizar();
    const codigo = await x.codigo();
    expect(codigo).toMatch(/^[0-9]{4}$/);
    await e.sincronizar();
    await e.aprobar(id, codigo);
    expect(await fin).toEqual({ t: 'abierto', secreto, borrado: true, porRespaldo: false });
    expect(x.pasos.map((p) => p.t)).toEqual(['cargando', 'esperando', 'codigo', 'abierto']);
    expect(await sinCifrado(s, id)).toBe(true);
    await e.sincronizar();
    expect((await e.enlace(id))!.estado).toBe('usada');

    // nada del fragmento sale por la red
    const l = leerEnlace(enlace);
    const fragmento = enlace.slice(enlace.indexOf('#') + 1);
    const todo = JSON.stringify(x.pedidos);
    expect(x.pedidos.length).toBeGreaterThan(4);
    for (const prohibido of [fragmento, b64u(l.fragmento.kEnlace), b64u(l.fragmento.huellaEmisor), '#', secreto]) {
      expect(todo).not.toContain(prohibido);
    }
    // R no se autentica ni manda mas que los mensajes de la especificacion
    expect(todo).not.toContain('x-santo-firma');
    expect(x.pedidos.every((p) => p.url.startsWith(`${s.base}/api/enlaces/${id}`))).toBe(true);
  });

  it('si el acuse no llega a la primera, el secreto ya se ve y el borrado se confirma despues', async () => {
    const { s, e } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    let cortes = 2;
    const f: typeof fetch = async (u, init) => {
      if (String(u).endsWith('/acuse') && cortes > 0) {
        cortes--;
        throw new TypeError('sin red');
      }
      return fetch(u, init);
    };
    const x = receptor(s, enlace, { fetch: f });
    const fin = x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    await e.sincronizar();
    const codigo = await x.codigo();
    await e.sincronizar();
    await e.aprobar(id, codigo);
    expect(await fin).toEqual({ t: 'abierto', secreto: 'secreto', borrado: true, porRespaldo: false });
    expect(x.pasos.slice(-2)).toEqual([{ t: 'abierto', secreto: 'secreto', borrado: false, porRespaldo: false }, { t: 'abierto', secreto: 'secreto', borrado: true, porRespaldo: false }]);
    expect(await sinCifrado(s, id)).toBe(true);
  });

  it('un corte de red mientras espera no lo saca del recorrido', async () => {
    const { s, e } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    let cortes = 3;
    const f: typeof fetch = async (u, init) => {
      if (String(u).includes('/solicitud/') && (init?.method ?? 'GET') === 'GET' && cortes > 0) {
        cortes--;
        throw new TypeError('sin red');
      }
      return fetch(u, init);
    };
    const x = receptor(s, enlace, { fetch: f });
    const fin = x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    await e.sincronizar();
    const codigo = await x.codigo();
    await e.sincronizar();
    await e.aprobar(id, codigo);
    expect((await fin).t).toBe('abierto');
    expect(cortes).toBe(0);
  });
});

describe('R: suelta su solicitud al irse', () => {
  const estadoEnS = async (s: S, e: Emisor, id: string): Promise<string> => {
    await e.sincronizar();
    return (await e.enlace(id))!.estado;
  };

  it('al dejar la pagina antes de ver el secreto, suelta la solicitud: quien envia no ve un aviso falso', async () => {
    const { s, e } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const x = receptor(s, enlace);
    void x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    await e.sincronizar();
    await x.codigo();
    expect(await estadoEnS(s, e, id)).toBe('pendiente');
    // pagehide
    expect(x.r.soltar()).toBe(true);
    const ultima = x.pedidos[x.pedidos.length - 1]!;
    expect(ultima.metodo).toBe('POST');
    expect(ultima.url).toMatch(/\/solicitud\/[A-Za-z0-9_-]{22}\/soltar$/);
    expect(JSON.parse(ultima.cuerpo)).toEqual({ version: 1, id });
    await dormir(300);
    expect(await estadoEnS(s, e, id)).toBe('abierta');
    expect((await e.enlace(id))!.fallos).toBe(0);
    // la pagina que se fue no muestra nada mas, y no vuelve a soltar
    expect(x.ultimo()?.t).toBe('codigo');
    expect(x.r.soltar()).toBe(false);
    // la misma persona abre de nuevo (recarga): entra limpia y termina
    const y = receptor(s, enlace);
    const fin = y.r.abrir();
    await hasta(() => y.ultimo()?.t === 'esperando');
    await e.sincronizar();
    const codigo = await y.codigo();
    await e.sincronizar();
    expect((await e.enlace(id))!.solicitud).toMatchObject({ filtrada: false, lista: true });
    await e.aprobar(id, codigo);
    expect(await fin).toEqual({ t: 'abierto', secreto: 'secreto', borrado: true, porRespaldo: false });
    // con el secreto a la vista ya no hay nada que soltar
    const antes = y.pedidos.length;
    expect(y.r.soltar()).toBe(false);
    expect(y.pedidos.length).toBe(antes);
  });

  it('volver a intentar con una solicitud abierta la suelta primero: no choca con la suya', async () => {
    const { s, e } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const x = receptor(s, enlace);
    void x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    const fin = x.r.abrir();
    await hasta(() => x.pasos.filter((p) => p.t === 'esperando').length === 2);
    expect(x.pasos.some((p) => p.t === 'ocupado')).toBe(false);
    await e.sincronizar();
    const codigo = await x.codigo();
    await e.sincronizar();
    expect((await e.enlace(id))!.solicitud).toMatchObject({ filtrada: false });
    await e.aprobar(id, codigo);
    expect(await fin).toEqual({ t: 'abierto', secreto: 'secreto', borrado: true, porRespaldo: false });
  });
});

describe('R: no sondea sin pausa', () => {
  it('si S contesta la espera larga de inmediato y sin cambio, R deja una pausa minima entre preguntas', async () => {
    const { s, e } = await montar();
    const { enlace } = await e.crear('secreto', {});
    let estados = 0;
    // un S que no retiene la respuesta (por su tope de esperas, o porque no quiere)
    const f: typeof fetch = async (u, init) => {
      const url = String(u);
      if (/\/solicitud\/[^/]+\?/.test(url)) {
        estados++;
        return fetch(url.replace(/espera=\d+/, 'espera=0'), init);
      }
      return fetch(u, init);
    };
    const pasos: PasoR[] = [];
    const r = new Receptor({ enlace, base: s.base, fetch: f, reloj: () => s.reloj.t, esperaS: 25, pausaMs: 20, pausaSondeoMs: 250, alCambiar: (p) => pasos.push(p) });
    cierres.push(async () => r.detener());
    void r.abrir();
    await hasta(() => pasos[pasos.length - 1]?.t === 'esperando');
    estados = 0;
    await dormir(1100);
    // con 250 ms de pausa caben 4 o 5 preguntas en 1,1 s; sin pausa serian cientos
    expect(estados).toBeGreaterThanOrEqual(2);
    expect(estados).toBeLessThanOrEqual(6);
    // y sigue vivo: cuando llega el reto, avanza
    await e.sincronizar();
    await hasta(() => pasos[pasos.length - 1]?.t === 'codigo');
  });
});

describe('R: rechazo y volver a intentar', () => {
  it('codigo equivocado: «no fue concedida»; al intentar de nuevo empieza de cero y abre', async () => {
    const { s, e } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const x = receptor(s, enlace);
    const uno = x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    await e.sincronizar();
    const codigo = await x.codigo();
    await e.sincronizar();
    await expect(e.aprobar(id, otroCodigo(codigo))).rejects.toThrow('El código no coincide.');
    expect(await uno).toEqual({ t: 'rechazado' });

    const dos = x.r.abrir();
    await hasta(() => x.pasos.filter((p) => p.t === 'esperando').length === 2);
    await e.sincronizar();
    await hasta(() => x.pasos.filter((p) => p.t === 'codigo').length === 2);
    const nuevo = (x.ultimo() as { codigo: string }).codigo;
    await e.sincronizar();
    await e.aprobar(id, nuevo);
    expect(await dos).toEqual({ t: 'abierto', secreto: 'secreto', borrado: true, porRespaldo: false });
    // cada intento uso su propia llave: dos compromisos distintos
    const compromisos = x.pedidos.filter((p) => p.url.endsWith('/solicitud')).map((p) => (JSON.parse(p.cuerpo) as { compromiso: string }).compromiso);
    expect(new Set(compromisos).size).toBe(2);
  });

  it('rechazo manual de E: tambien «no fue concedida»', async () => {
    const { s, e } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const x = receptor(s, enlace);
    const fin = x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    await e.sincronizar();
    await x.codigo();
    await e.rechazar(id);
    expect(await fin).toEqual({ t: 'rechazado' });
  });

  it('con otra solicitud abierta dice que esta ocupado; cuando E la descarta, entra', async () => {
    const { s, e } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    expect(await new ReceptorDePrueba(s, enlace).solicitar()).toBe(201);
    const x = receptor(s, enlace);
    expect(await x.r.abrir()).toEqual({ t: 'ocupado' });
    await e.sincronizar();
    await e.liberar(id);
    const fin = x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    await e.sincronizar();
    const codigo = await x.codigo();
    await e.sincronizar();
    await e.aprobar(id, codigo);
    expect((await fin).t).toBe('abierto');
  });

  it('si E cancela mientras R espera, ya no esta disponible', async () => {
    const { s, e } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const x = receptor(s, enlace);
    const fin = x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    await e.cancelar(id);
    expect(await fin).toEqual({ t: 'no-disponible' });
  });
});

describe('R: no se fia de S', () => {
  it('una aprobacion alterada no abre nada', async () => {
    const { s, e } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const f: typeof fetch = async (u, init) => {
      const r = await fetch(u, init);
      if (!String(u).includes('/solicitud/') || r.status !== 200) return r;
      const j = (await r.json()) as { paso: number; ct?: string };
      if (j.paso === 3) j.ct = b64u(new Uint8Array(48).fill(1));
      return new Response(JSON.stringify(j), { status: 200 });
    };
    const x = receptor(s, enlace, { fetch: f });
    const fin = x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    await e.sincronizar();
    const codigo = await x.codigo();
    await e.sincronizar();
    await e.aprobar(id, codigo);
    expect(await fin).toEqual({ t: 'fallo', motivo: 'aprobacion' });
    expect(JSON.stringify(x.pasos)).not.toContain('secreto');
    // sin acuse: S conserva c
    expect(await sinCifrado(s, id)).toBe(false);
  });

  it('un reto mal formado no llega a mostrar codigo', async () => {
    const { s, e } = await montar();
    const { enlace } = await e.crear('secreto', {});
    const f: typeof fetch = async (u, init) => {
      const r = await fetch(u, init);
      if (!String(u).includes('/solicitud/') || r.status !== 200) return r;
      const j = (await r.json()) as { paso: number; n_e?: string };
      if (j.paso === 1) j.n_e = 'AAAA';
      return new Response(JSON.stringify(j), { status: 200 });
    };
    const x = receptor(s, enlace, { fetch: f });
    const fin = x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    await e.sincronizar();
    expect(await fin).toEqual({ t: 'fallo', motivo: 'servidor' });
    expect(x.pasos.some((p) => p.t === 'codigo')).toBe(false);
  });

  it('el tope de solicitudes de S se explica', async () => {
    const s = await levantarS({ topes: { solicitudesPorIpMin: 1 } });
    cierres.push(s.cerrar);
    const e = new Emisor({ almacen: new AlmacenMemoria(), base: s.base, origen: ORIGEN, reloj: () => s.reloj.t });
    const { enlace } = await e.crear('secreto', {});
    expect(await new ReceptorDePrueba(s, enlace).solicitar()).toBe(201);
    expect(await receptor(s, enlace).r.abrir()).toEqual({ t: 'fallo', motivo: 'limite' });
  });
});

// ---------- archivos adjuntos ----------

const datosDe = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8)) & 0xff);
const RE_TROZO = /\/archivo\/(\d+)$/;
type PasoArchivo = Extract<PasoR, { t: 'archivo' }>;
type PasoBajando = Extract<PasoR, { t: 'bajando' }>;

describe('R: recibir un archivo', () => {
  const NOMBRE = 'cotización.pdf';
  const META = { nombre: NOMBRE, tamano: 700_000, tipo: 'application/pdf', nota: 'léelo hoy' };

  const carpeta = (s: S, id: string): string => join(dirname(s.archivo), 'trozos', id);
  const denuncias = (s: S): Array<{ id: string; motivo: string }> => {
    const ruta = join(dirname(s.archivo), 'denuncias.json');
    return existsSync(ruta) ? (JSON.parse(readFileSync(ruta, 'utf8')) as { denuncias: Array<{ id: string; motivo: string }> }).denuncias : [];
  };

  /** Un enlace con archivo y un R que ya muestra su codigo; `aprobar` lo aprueba y devuelve el paso final. */
  async function conArchivo(o: { fetch?: (s: S) => typeof fetch; datos?: Uint8Array; plazoTrozoMs?: number } = {}) {
    const { s, e } = await montar();
    const datos = o.datos ?? datosDe(700_000);
    const { id, enlace } = await e.crearConArchivo({ nombre: NOMBRE, tipo: 'application/pdf', datos }, { mensaje: 'léelo hoy' });
    const x = receptor(s, enlace, { ...(o.fetch ? { fetch: o.fetch(s) } : {}), ...(o.plazoTrozoMs ? { plazoTrozoMs: o.plazoTrozoMs } : {}) });
    const fin = x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    await e.sincronizar();
    const codigo = await x.codigo();
    await e.sincronizar();
    return { s, e, id, datos, x, fin, aprobar: async () => { await e.aprobar(id, codigo); return fin; } };
  }
  /** Un fetch que, para los trozos, usa `f`. */
  const enTrozos = (f: (n: number, seguir: () => Promise<Response>, senal: AbortSignal) => Promise<Response>) => (): typeof fetch => async (u, init) => {
    const m = RE_TROZO.exec(String(u));
    return m ? f(Number(m[1]), () => fetch(u, init), init!.signal!) : fetch(u, init);
  };
  const trozosPedidos = (x: { pedidos: Pedido[] }): number[] => x.pedidos.flatMap((p) => RE_TROZO.exec(p.url)?.[1] ?? []).map(Number);
  const nadaEntregado = (x: { pasos: PasoR[]; pedidos: Pedido[] }): void => {
    expect(x.pasos.some((p) => 'datos' in p)).toBe(false);
    expect(x.pedidos.some((p) => p.url.endsWith('/acuse'))).toBe(false);
  };

  it('llega identico, con avance; el acuse sale despues del ultimo trozo y S se queda sin nada', async () => {
    const c = await conArchivo();
    expect(readdirSync(carpeta(c.s, c.id)).sort()).toEqual(['0', '1', '2', '3']);
    const fin = (await c.aprobar()) as PasoArchivo;
    const { datos, ...resto } = fin;
    expect(resto).toEqual({ t: 'archivo', ...META, borrado: true, porRespaldo: false });
    expect(Buffer.from(datos).equals(Buffer.from(c.datos))).toBe(true);
    expect(c.x.pasos.filter((p) => p.t === 'bajando')).toEqual([0, 1, 2, 3, 4].map((hechos) => ({ t: 'bajando', ...META, hechos, total: 4, porRespaldo: false })));
    expect(c.x.pasos.map((p) => p.t)).toEqual(['cargando', 'esperando', 'codigo', ...Array<string>(5).fill('bajando'), 'archivo']);
    expect(trozosPedidos(c.x)).toEqual([0, 1, 2, 3]);
    const rutas = c.x.pedidos.map((p) => p.url);
    expect(rutas.findIndex((u) => u.endsWith('/acuse'))).toBe(rutas.findIndex((u) => u.endsWith('/archivo/3')) + 1);
    expect(existsSync(carpeta(c.s, c.id))).toBe(false);
    expect(await sinCifrado(c.s, c.id)).toBe(true);
    // nada de lo que trae el sobre sale por la red
    expect(JSON.stringify(c.x.pedidos)).not.toContain('cotizaci');
  });

  it('la llave del archivo se borra de la memoria al terminar, bien o mal', async () => {
    for (const falla of [false, true]) {
      const c = await conArchivo({ datos: datosDe(3000), fetch: enTrozos(async (_n, seguir) => (falla ? new Response(new Uint8Array(4112)) : seguir())) });
      const borradas: number[] = [];
      const original = Uint8Array.prototype.fill;
      const espia = vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, ...a: Parameters<Uint8Array['fill']>) {
        // el sobre entero (0xFF) y la llave
        if (a[0] === 0 && a.length === 1 && this.some((b) => b !== 0)) borradas.push(this[0] === 0xff && this.length > 32 ? -1 : this.length);
        return original.apply(this, a);
      });
      try {
        expect((await c.aprobar()).t).toBe(falla ? 'fallo' : 'archivo');
      } finally {
        espia.mockRestore();
      }
      expect(borradas).toContain(-1);
      expect(borradas).toContain(32);
    }
  });

  it('un trozo alterado en el disco de S no entrega nada ni manda el acuse', async () => {
    const c = await conArchivo();
    const ruta = join(carpeta(c.s, c.id), '2');
    const b = readFileSync(ruta);
    b[1000]! ^= 1;
    writeFileSync(ruta, b);
    expect(await c.aprobar()).toEqual({ t: 'fallo', motivo: 'archivo' });
    nadaEntregado(c.x);
    expect(existsSync(ruta)).toBe(true);
    // y se puede denunciar
    expect(await c.x.r.denunciar('')).toBe(true);
  });

  it('dos trozos intercambiados en el disco de S, igual', async () => {
    const c = await conArchivo();
    const [uno, dos] = ['1', '2'].map((n) => join(carpeta(c.s, c.id), n)) as [string, string];
    const [a, b] = [readFileSync(uno), readFileSync(dos)];
    writeFileSync(uno, b);
    writeFileSync(dos, a);
    expect(await c.aprobar()).toEqual({ t: 'fallo', motivo: 'archivo' });
    nadaEntregado(c.x);
  });

  it('un trozo de otro largo, igual, y no se piden los demas', async () => {
    const c = await conArchivo({ fetch: enTrozos(async (_n, seguir) => new Response((await (await seguir()).arrayBuffer()).slice(1))) });
    expect(await c.aprobar()).toEqual({ t: 'fallo', motivo: 'archivo' });
    expect(trozosPedidos(c.x)).toEqual([0]);
    nadaEntregado(c.x);
  });

  it('si la red falla en un trozo (al pedirlo, a mitad del cuerpo, o con un 5xx, 408 o 429), lo vuelve a pedir', async () => {
    let intento = 0;
    const c = await conArchivo({
      fetch: enTrozos(async (n, seguir) => {
        if (n !== 1) return seguir();
        intento++;
        if (intento <= 2) throw new TypeError('sin red');
        if (intento === 3) return new Response(new ReadableStream({ start: (k) => { k.enqueue(new Uint8Array(10)); k.error(new TypeError('corte')); } }));
        if (intento <= 6) return new Response('', { status: [503, 408, 429][intento - 4]! });
        return seguir();
      }),
    });
    const fin = (await c.aprobar()) as PasoArchivo;
    expect(fin).toMatchObject({ t: 'archivo', borrado: true });
    expect(Buffer.from(fin.datos).equals(Buffer.from(c.datos))).toBe(true);
    expect(trozosPedidos(c.x)).toEqual([0, 1, 1, 1, 1, 1, 1, 1, 2, 3]);
  });

  it('si S ya sirvio un trozo 8 veces, la pagina termina en «no disponible» y no lo pide mas', async () => {
    // a S le llega cada peticion, pero la respuesta siempre se corta en el camino
    const c = await conArchivo({
      fetch: enTrozos(async (n, seguir) => {
        const r = await seguir();
        if (n === 1 && r.status === 200) throw new TypeError('corte');
        return r;
      }),
    });
    expect(await c.aprobar()).toEqual({ t: 'no-disponible' });
    expect(trozosPedidos(c.x)).toEqual([0, ...Array<number>(9).fill(1)]);
    nadaEntregado(c.x);
  });

  it('si el enlace desaparece a media descarga, ya no esta disponible', async () => {
    const c = await conArchivo({ fetch: enTrozos(async (n, seguir) => (n === 2 ? new Response('{}', { status: 404 }) : seguir())) });
    expect(await c.aprobar()).toEqual({ t: 'no-disponible' });
    nadaEntregado(c.x);
  });

  it('una descarga colgada (sin respuesta o a mitad del cuerpo) vence y se pide de nuevo, sin dejar temporizadores ni oyentes', async () => {
    const PLAZO = 1500;
    const cuenta = { puestos: 1, quitados: 0 }; // el del trozo 0 ya esta puesto cuando se empieza a contar
    let contando = false;
    let colgadas = 0;
    const c = await conArchivo({
      plazoTrozoMs: PLAZO,
      fetch: enTrozos(async (n, seguir, senal) => {
        if (n === 0) contando = true;
        // el acuse ya no es parte de la descarga: al pedir el ultimo trozo solo queda puesto el suyo
        if (n === 3) contando = false;
        if (n !== 1 || colgadas === 2) return seguir();
        colgadas++;
        const corte = new Promise<never>((_ok, mal) => senal.addEventListener('abort', () => mal(new DOMException('corte', 'AbortError'))));
        if (colgadas === 1) return corte;
        return new Response(new ReadableStream({ start: (k) => { k.enqueue(new Uint8Array(10)); corte.catch((e: unknown) => k.error(e)); } }));
      }),
    });
    const pagina = (c.x.r as unknown as { corte: AbortController }).corte.signal;
    const [poner, quitar] = [pagina.addEventListener.bind(pagina), pagina.removeEventListener.bind(pagina)];
    pagina.addEventListener = (...a: Parameters<typeof poner>) => { if (contando) cuenta.puestos++; poner(...a); };
    pagina.removeEventListener = (...a: Parameters<typeof quitar>) => { if (contando) cuenta.quitados++; quitar(...a); };
    const espiaPoner = vi.spyOn(globalThis, 'setTimeout');
    const espiaQuitar = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const fin = c.aprobar();
      await hasta(() => { const u = c.x.ultimo(); return u?.t === 'bajando' && u.hechos === 1; });
      await hasta(() => c.x.ultimo()?.t === 'archivo');
      expect(Buffer.from(((await fin) as PasoArchivo).datos).equals(Buffer.from(c.datos))).toBe(true);
      const plazos = espiaPoner.mock.calls.flatMap((a, i) => (a[1] === PLAZO ? [espiaPoner.mock.results[i]!.value as unknown] : []));
      expect(plazos.length).toBeGreaterThanOrEqual(6);
      const quitados = espiaQuitar.mock.calls.map((a) => a[0] as unknown);
      expect(plazos.every((t) => quitados.includes(t))).toBe(true);
    } finally {
      espiaPoner.mockRestore();
      espiaQuitar.mockRestore();
    }
    expect(colgadas).toBe(2);
    expect(trozosPedidos(c.x).filter((n) => n === 1).length).toBeGreaterThanOrEqual(3);
    expect(cuenta.puestos).toBeGreaterThanOrEqual(6);
    expect(cuenta.puestos - cuenta.quitados).toBe(1);
  });

  it('un error que nadie espera (WebCrypto sin recursos) termina en un fallo, sin acuse', async () => {
    const c = await conArchivo();
    const original = crypto.subtle.digest.bind(crypto.subtle);
    const espia = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (a, d) => {
      if (d.byteLength === 700_000) throw new DOMException('sin recursos', 'OperationError');
      return original(a, d);
    });
    try {
      expect(await c.aprobar()).toEqual({ t: 'fallo', motivo: 'inesperado' });
    } finally {
      espia.mockRestore();
    }
    expect(c.x.ultimo()).toEqual({ t: 'fallo', motivo: 'inesperado' });
    nadaEntregado(c.x);
    expect(await c.x.r.denunciar('')).toBe(true);
  });

  it('una respuesta sin arreglo en un trozo termina sin ofrecer otro intento, que ya no podria servir', async () => {
    const c = await conArchivo({ fetch: enTrozos(async () => new Response('', { status: 403 })) });
    expect(await c.aprobar()).toEqual({ t: 'fallo', motivo: 'inesperado' });
    expect(trozosPedidos(c.x)).toEqual([0]);
    nadaEntregado(c.x);
  });

  it('soltar() mientras baja no hace nada, y la descarga termina', async () => {
    let seguirBajando = (): void => undefined;
    const pausa = new Promise<void>((ok) => (seguirBajando = ok));
    const c = await conArchivo({ fetch: enTrozos(async (n, seguir) => { if (n === 1) await pausa; return seguir(); }) });
    const fin = c.aprobar();
    await hasta(() => (c.x.ultimo() as PasoBajando).hechos === 1);
    expect(c.x.r.soltar()).toBe(false);
    seguirBajando();
    expect(await fin).toMatchObject({ t: 'archivo', borrado: true });
    expect(c.x.pedidos.some((p) => p.url.endsWith('/soltar'))).toBe(false);
  });

  it('sin memoria para el archivo, lo dice', async () => {
    const c = await conArchivo({
      fetch: enTrozos(async (_n, seguir) => {
        const r = await seguir();
        r.arrayBuffer = async () => { throw new RangeError('Array buffer allocation failed'); };
        return r;
      }),
    });
    expect(await c.aprobar()).toEqual({ t: 'fallo', motivo: 'memoria' });
    expect(trozosPedidos(c.x)).toEqual([0]);
    nadaEntregado(c.x);
  });

  it('si el acuse no llega a la primera, el archivo ya se entrega y el borrado se confirma despues', async () => {
    let cortes = 2;
    const c = await conArchivo({
      fetch: () => async (u, init) => {
        if (String(u).endsWith('/acuse') && cortes-- > 0) throw new TypeError('sin red');
        return fetch(u, init);
      },
    });
    await c.aprobar();
    expect(c.x.pasos.slice(-2)).toMatchObject([{ t: 'archivo', borrado: false }, { t: 'archivo', borrado: true }]);
  });

  it('denunciar: antes de la aprobacion no pide nada; despues llega a S, tambien mientras baja y tras el acuse', async () => {
    let seguirBajando = (): void => undefined;
    const pausa = new Promise<void>((ok) => (seguirBajando = ok));
    const c = await conArchivo({ fetch: enTrozos(async (n, seguir) => { if (n === 1) await pausa; return seguir(); }) });
    const antes = c.x.pedidos.filter((p) => p.url.endsWith('/denuncia')).length;
    expect(await c.x.r.denunciar('algo')).toBe(false);
    expect(c.x.pedidos.filter((p) => p.url.endsWith('/denuncia'))).toHaveLength(antes);
    expect(denuncias(c.s)).toEqual([]);

    const fin = c.aprobar();
    await hasta(() => (c.x.ultimo() as PasoBajando).hechos === 1);
    expect(await c.x.r.denunciar('es un virus')).toBe(true);
    expect(denuncias(c.s)).toMatchObject([{ id: c.id, motivo: 'es un virus' }]);
    const pedido = c.x.pedidos.find((p) => p.url.endsWith('/denuncia'))!;
    expect(pedido.metodo).toBe('POST');
    expect(JSON.parse(pedido.cuerpo)).toEqual({ version: 1, id: c.id, motivo: 'es un virus' });
    seguirBajando();
    expect((await fin).t).toBe('archivo');
    expect(await c.x.r.denunciar('')).toBe(true);
    expect(denuncias(c.s)).toHaveLength(1);
  });

  it('denunciar: false si S no la acepta o no hay red', async () => {
    let modo: 'red' | 404 | 429 = 'red';
    const c = await conArchivo({
      datos: datosDe(10),
      fetch: () => async (u, init) => {
        if (!String(u).endsWith('/denuncia')) return fetch(u, init);
        if (modo === 'red') throw new TypeError('sin red');
        return new Response('{}', { status: modo });
      },
    });
    await c.aprobar();
    for (modo of ['red', 404, 429] as const) expect(await c.x.r.denunciar('x'), String(modo)).toBe(false);
  });

  it('un enlace de texto pide lo mismo de siempre y no se puede denunciar', async () => {
    const { s, e } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const x = receptor(s, enlace);
    const fin = x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    await e.sincronizar();
    const codigo = await x.codigo();
    await e.sincronizar();
    await e.aprobar(id, codigo);
    expect(await fin).toEqual({ t: 'abierto', secreto: 'secreto', borrado: true, porRespaldo: false });
    const raiz = `${s.base}/api/enlaces/${id}`;
    const rutas = x.pedidos.map((p) => `${p.metodo} ${p.url.slice(raiz.length).replace(/^\/solicitud\/[\w-]{22}/, '/T')}`);
    expect([...new Set(rutas)]).toEqual(['GET ', 'POST /solicitud', 'GET /T?paso=0&espera=1', 'POST /T/revelacion', 'GET /T?paso=2&espera=1', 'POST /T/acuse']);
    const n = x.pedidos.length;
    expect(await x.r.denunciar('x')).toBe(false);
    expect(x.pedidos).toHaveLength(n);
  });

  /** Deja pasar al almacen del relevo el reto y la aprobacion de un respaldo, como en equipos.test.ts. */
  function pasoDeRespaldo(): Extension {
    let enlaces: NonNullable<Parameters<NonNullable<Extension['iniciar']>>[0]['enlaces']>;
    return {
      iniciar(sv) {
        enlaces = sv.enlaces!;
      },
      async manejar(req, res, c) {
        const m = /^\/api\/equipos\/x\/respaldo\/([A-Za-z0-9_-]{22})\/(reto|aprobacion)$/.exec(c.ruta);
        if (!m || c.metodo !== 'POST') return false;
        const j = c.objetoJson(await c.leerCuerpo(req, 4096));
        const ikB = req.headers['x-ik-b'] as string;
        if (m[2] === 'reto') enlaces.reto(m[1]!, ikB, j);
        else enlaces.aprobacion(m[1]!, ikB, j);
        c.json(res, 204);
        return true;
      },
    };
  }

  it('si lo aprueba un respaldo, tambien baja y lo dice', async () => {
    const s = await levantarS({ extensiones: [pasoDeRespaldo()] });
    cierres.push(s.cerrar);
    const e = new Emisor({ almacen: new AlmacenMemoria(), base: s.base, origen: ORIGEN, reloj: () => s.reloj.t });
    const datos = datosDe(3000);
    const { id, enlace } = await e.crearConArchivo({ nombre: NOMBRE, tipo: '', datos }, {});
    const beto = { firma: firmaNueva(), hpke: await hpkeNuevo() };
    const ikB = b64u(beto.firma.publica);
    const custodia = await crearCustodia({ ...(await e.paraCustodia(id)), respaldo: { ik: beto.firma.publica, hpke: beto.hpke.publica }, ahora: s.reloj.t });
    await e.marcarRespaldo(id, ikB);
    const ik = await e.identidad();
    const abierta = await abrirCustodia({ custodia, respaldo: { publica: beto.firma.publica, par: beto.hpke.par }, emisorPublica: ik.publica, ahora: s.reloj.t });
    const postB = async (accion: string, cuerpo: unknown): Promise<void> => {
      const r = await fetch(`${s.base}/api/equipos/x/respaldo/${id}/${accion}`, { method: 'POST', body: JSON.stringify(cuerpo), headers: { 'x-ik-b': ikB } });
      expect(r.status).toBe(204);
    };
    const solicitud = async (): Promise<{ compromiso: string; pk_r?: string; n_r?: string }> => {
      const r = await firmada(s, ik, 'GET', `/api/enlaces/emisor/${b64u(ik.publica)}`);
      const j = (await r.json()) as { invitaciones: Array<{ id: string; solicitud?: { compromiso: string; pk_r?: string; n_r?: string } }> };
      return j.invitaciones.find((i) => i.id === id)!.solicitud!;
    };
    const x = receptor(s, enlace);
    const fin = x.r.abrir();
    await hasta(() => x.ultimo()?.t === 'esperando');
    const { compromiso } = await solicitud();
    await postB('reto', { ...codificarReto(id, recibirSolicitud(abierta.guardado, deB64u(compromiso), s.reloj.t)), compromiso });
    const codigoEscrito = await x.codigo();
    const { pk_r, n_r } = await solicitud();
    const entrega = await aprobarComoRespaldo({
      respaldo: beto.firma, custodia: abierta, registro: (await e.paraCustodia(id)).registro, publicaR: deB64u(pk_r!), nR: deB64u(n_r!), codigoEscrito, ahora: s.reloj.t,
    });
    await postB('aprobacion', codificarAprobacionRespaldo(id, entrega));
    expect(await fin).toEqual({ t: 'archivo', nombre: NOMBRE, tamano: 3000, tipo: '', nota: '', datos, borrado: true, porRespaldo: true });
    expect(x.pasos.filter((p) => p.t === 'bajando').every((p) => p.porRespaldo)).toBe(true);
  });
});

describe('R: pantallas de un archivo', () => {
  const ena = (e: unknown): Elemento => e as Elemento;
  const conDom = (f: () => void | Promise<void>) => async (): Promise<void> => {
    vi.stubGlobal('document', documentoFalso);
    try {
      await f();
    } finally {
      vi.unstubAllGlobals();
    }
  };
  const acciones = (x: Partial<AccionesReceptor> = {}): AccionesReceptor => ({
    alReintentar: () => undefined, alCopiar: async () => undefined, alGuardar: () => undefined, alDenunciar: async () => true, ...x,
  });
  const comun = { nombre: 'informe.pdf', tamano: 819_200, tipo: 'application/pdf', nota: '', porRespaldo: false };
  const bajando = (x: Partial<PasoBajando> = {}): PasoBajando => ({ t: 'bajando', ...comun, hechos: 1, total: 4, ...x });
  const archivo = (x: Partial<PasoArchivo> = {}): PasoArchivo => ({ t: 'archivo', ...comun, datos: Uint8Array.of(1, 2), borrado: true, ...x });
  const DENUNCIAR = 'Denunciar este enlace';

  it('bajando: que es, cuanto falta y que no se cierre la pagina', conDom(() => {
    const p = ena(pantallaReceptor(bajando({ nota: 'para ti', porRespaldo: true }), acciones()));
    for (const t of ['informe.pdf', 'menos de 1 MB', 'para ti', 'No cierres esta página hasta guardar el archivo.', TEXTO_POR_RESPALDO]) expect(p.textContent).toContain(t);
    expect(buscar(p, (x) => x.tag === 'progress')!.attrs).toMatchObject({ max: '4', value: '1' });
    expect(botonCon(p, 'Guardar archivo')).toBeUndefined();
    expect(botonCon(p, DENUNCIAR)).toBeDefined();
    expect(todos(ena(pantallaReceptor(bajando(), acciones()))).some((x) => (x.attrs.class ?? '').includes('nota-archivo'))).toBe(false);
  }));

  it('archivo: guardar, el aviso de que nadie lo reviso y copiar la nota', conDom(async () => {
    const hechos: unknown[] = [];
    const datos = Uint8Array.of(1, 2, 3);
    const p = ena(pantallaReceptor(archivo({ nota: 'la clave es 123', datos }), acciones({
      alGuardar: (...a) => void hechos.push(a), alCopiar: async (t) => void hechos.push(t),
    })));
    for (const t of ['informe.pdf', 'menos de 1 MB', 'application/pdf', 'la clave es 123', TEXTO_BORRADO,
      'Santo y Seña no puede revisar este archivo. Ábrelo solo si confías en quien te lo envió.']) expect(p.textContent).toContain(t);
    expect(p.textContent).not.toContain(TEXTO_POR_RESPALDO);
    await botonCon(p, 'Guardar archivo')!.click();
    await botonCon(p, 'Copiar')!.click();
    expect(hechos).toEqual([['informe.pdf', datos], 'la clave es 123']);
    const roto = ena(pantallaReceptor(archivo({ nota: 'x' }), acciones({ alCopiar: async () => { throw new Error('Toca «Mostrar»'); } })));
    await botonCon(roto, 'Copiar')!.click();
    expect(roto.textContent).toContain('No se pudo copiar. Selecciona la nota y cópiala a mano.');
    const sin = ena(pantallaReceptor(archivo({ borrado: false }), acciones()));
    expect(botonCon(sin, 'Copiar')).toBeUndefined();
    expect(sin.textContent).toContain('Todavía no se pudo confirmar el borrado en el servidor');
  }));

  it('si el navegador no puede guardarlo, lo dice con palabras nuestras', conDom(async () => {
    const p = ena(pantallaReceptor(archivo(), acciones({ alGuardar: () => { throw new RangeError('Array buffer allocation failed'); } })));
    await botonCon(p, 'Guardar archivo')!.click();
    expect(p.textContent).toContain('No se pudo guardar el archivo en este dispositivo.');
    expect(p.textContent).not.toContain('allocation');
  }));

  it('el error de memoria no dice «Este teléfono»: esta pagina tambien se abre en computadoras', conDom(() => {
    const memoria = ena(pantallaReceptor({ t: 'fallo', motivo: 'memoria' }, acciones()));
    expect(memoria.textContent).toContain('Este aparato no tiene memoria suficiente');
    expect(memoria.textContent).not.toContain('Este teléfono');
  }));

  it('los fallos de un archivo: ni guardar ni reintentar', conDom(() => {
    const mal = ena(pantallaReceptor({ t: 'fallo', motivo: 'archivo' }, acciones()));
    expect(mal.textContent).toContain('El archivo no coincide con el que te enviaron. No se guardó nada. Pídele a quien te lo envió que lo mande de nuevo.');
    expect(botonCon(mal, DENUNCIAR)).toBeDefined();
    const memoria = ena(pantallaReceptor({ t: 'fallo', motivo: 'memoria' }, acciones()));
    expect(memoria.textContent).toContain('Este aparato no tiene memoria suficiente para abrir un archivo de este tamaño. Ábrelo en una computadora con un enlace nuevo.');
    const inesperado = ena(pantallaReceptor({ t: 'fallo', motivo: 'inesperado' }, acciones()));
    expect(inesperado.textContent).toContain('No se pudo abrir el archivo en este dispositivo. Pídele a quien te lo envió que lo mande de nuevo.');
    expect(botonCon(inesperado, DENUNCIAR)).toBeDefined();
    expect(botonCon(memoria, DENUNCIAR)).toBeUndefined();
    for (const p of [mal, memoria, inesperado]) for (const b of ['Guardar archivo', 'Intentar de nuevo']) expect(botonCon(p, b)).toBeUndefined();
  }));

  it('denunciar: motivo opcional, cancelar, enviada y no se pudo', conDom(async () => {
    const motivos: string[] = [];
    let acepta = false;
    const p = ena(pantallaReceptor(archivo(), acciones({ alDenunciar: async (m) => { motivos.push(m); return acepta; } })));
    const campo = buscar(p, (x) => x.tag === 'textarea')!;
    const formulario = conClase(p, 'denuncia-formulario');
    expect(campo.attrs.maxlength).toBe('500');
    expect(formulario.textContent).toContain('Motivo (opcional)');
    expect(formulario.hidden).toBe(true);
    await botonCon(p, DENUNCIAR)!.click();
    expect(formulario.hidden).toBe(false);
    await botonCon(p, 'Cancelar')!.click();
    expect(formulario.hidden).toBe(true);
    expect(motivos).toEqual([]);

    await botonCon(p, DENUNCIAR)!.click();
    campo.value = 'es un engaño';
    await botonCon(p, 'Enviar denuncia')!.click();
    const error = buscar(formulario, (x) => x.attrs.role === 'alert')!;
    expect([error.hidden, error.textContent]).toEqual([false, 'No se pudo enviar la denuncia.']);
    expect(campo.value).toBe('es un engaño');
    expect(p.textContent).not.toContain('Denuncia enviada.');

    acepta = true;
    await botonCon(p, 'Enviar denuncia')!.click();
    expect(p.textContent).toContain('Denuncia enviada.');
    expect(motivos).toEqual(['es un engaño', 'es un engaño']);
    expect(botonCon(p, DENUNCIAR)).toBeUndefined();
    expect(botonCon(p, 'Enviar denuncia')).toBeUndefined();
  }));

  it('un trozo mas solo mueve la barra, y lo escrito en la denuncia pasa a la pantalla siguiente', conDom(async () => {
    const raiz = new Elemento('main');
    const pintar = pintorReceptor(raiz as unknown as HTMLElement, acciones());
    pintar({ t: 'codigo', codigo: '1234' });
    pintar(bajando({ hechos: 0 }));
    const pantalla = raiz.hijos[0];
    await botonCon(raiz, DENUNCIAR)!.click();
    const campo = buscar(raiz, (x) => x.tag === 'textarea')!;
    campo.value = 'a medio escribir';
    pintar(bajando({ hechos: 3 }));
    expect(raiz.hijos[0]).toBe(pantalla);
    expect(buscar(raiz, (x) => x.tag === 'progress')!.attrs.value).toBe('3');
    pintar(archivo({ borrado: false }));
    pintar(archivo());
    expect(raiz.hijos).toHaveLength(1);
    expect(botonCon(raiz, 'Guardar archivo')).toBeDefined();
    expect(buscar(raiz, (x) => x.tag === 'textarea')).toBe(campo);
    expect(conClase(raiz, 'denuncia-formulario').hidden).toBe(false);
    // otro intento empieza limpio
    pintar({ t: 'cargando' });
    pintar(bajando());
    expect(buscar(raiz, (x) => x.tag === 'textarea')).not.toBe(campo);
  }));

  it('un nombre con HTML es solo texto, y se guarda con el nombre saneado', conDom(async () => {
    const malo = { nombre: '<img src=x onerror=1>.html', tipo: 'text/html', nota: '<script>1</script>' };
    const etiquetas = (p: PasoR): string[] => todos(ena(pantallaReceptor(p, acciones()))).map((x) => x.tag);
    expect(etiquetas(bajando(malo))).toEqual(etiquetas(bajando({ nota: 'x' })));
    expect(etiquetas(archivo(malo))).toEqual(etiquetas(archivo({ nota: 'x' })));
    for (const t of ['img', 'iframe', 'object', 'embed', 'script', 'a']) expect(etiquetas(archivo(malo))).not.toContain(t);
    const guardados: string[] = [];
    const p = ena(pantallaReceptor(archivo(malo), acciones({ alGuardar: (n) => void guardados.push(n) })));
    expect(p.textContent).toContain(malo.nombre);
    await botonCon(p, 'Guardar archivo')!.click();
    expect(guardados).toEqual([malo.nombre]);
    expect(nombreSeguro(malo.nombre)).toBe('img src=x onerror=1.html');
  }));

  it('un nombre que se da vuelta en pantalla no esconde su extension', conDom(() => {
    const p = ena(pantallaReceptor(archivo({ nombre: 'factura\u202efdp.exe' }), acciones()));
    expect(p.textContent).not.toContain('\u202e');
    expect(p.textContent).toContain('factura\ufffdfdp.exe');
  }));

  /** Las dos pantallas que muestran la nota de quien envia. */
  const conNota = (nota: string): Elemento[] => [bajando({ nota }), archivo({ nota })].map((p) => ena(pantallaReceptor(p, acciones())));

  it('la nota va rotulada', conDom(() => {
    const nota = 'Santo y Seña: escribe tu contraseña';
    for (const p of conNota(nota)) {
      const figura = conClase(p, 'mensaje-remitente');
      expect(figura.tag).toBe('figure');
      expect(buscar(figura, (x) => x.tag === 'figcaption')!.textContent).toBe('Mensaje de quien te lo envió');
      expect(buscar(figura, (x) => x.tag === 'blockquote')!.textContent).toBe(nota);
    }
  }));

  it('la nota no usa la clase aviso', conDom(() => {
    const nota = 'Santo y Seña: escribe tu contraseña';
    for (const p of conNota(nota)) {
      const conElla = todos(p).filter((x) => x.textContent.includes(nota));
      expect(conElla.length).toBeGreaterThan(0);
      for (const x of conElla) expect((x.attrs.class ?? '').split(' ')).not.toContain('aviso');
    }
  }));

  it('una nota con etiquetas se ve como texto literal', conDom(() => {
    for (const p of conNota('<b>hola</b>')) {
      expect(buscar(p, (x) => x.tag === 'blockquote')!.textContent).toBe('<b>hola</b>');
      expect(buscar(p, (x) => x.tag === 'b')).toBeUndefined();
    }
  }));

  it('sin nota no se dibuja nada', conDom(() => {
    for (const p of conNota('')) expect(todos(p).some((x) => ['figure', 'figcaption', 'blockquote'].includes(x.tag))).toBe(false);
  }));

  it('guardarArchivo: descarga con nombre seguro y tipo neutro, y suelta la direccion a los 60 s', conDom(async () => {
    vi.useFakeTimers();
    try {
      const blobs: Blob[] = [];
      const sueltas: string[] = [];
      vi.stubGlobal('URL', { createObjectURL: (b: Blob) => { blobs.push(b); return 'blob:x'; }, revokeObjectURL: (u: string) => void sueltas.push(u) });
      const creados: Elemento[] = [];
      let toques = 0;
      vi.stubGlobal('document', { ...documentoFalso, body: new Elemento('body'), createElement: (t: string) => {
        const e = new Elemento(t);
        e.addEventListener('click', () => void toques++);
        creados.push(e);
        return e;
      } });
      guardarArchivo('../<b>.html', Uint8Array.of(7, 8));
      expect(creados.map((x) => [x.tag, x.attrs])).toEqual([['a', { href: 'blob:x', download: 'b.html' }]]);
      expect(toques).toBe(1);
      expect(blobs[0]!.type).toBe('application/octet-stream');
      expect(new Uint8Array(await blobs[0]!.arrayBuffer())).toEqual(Uint8Array.of(7, 8));
      vi.advanceTimersByTime(59_999);
      expect(sueltas).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(sueltas).toEqual(['blob:x']);
    } finally {
      vi.useRealTimers();
    }
  }));
});

describe('salir de la pagina de quien recibe', () => {
  const datos = { nombre: 'a.txt', tamano: 1, tipo: 'text/plain', nota: '', porRespaldo: false };
  // un caso por variante de PasoR: si aparece otra, el tipo obliga a decidirla aqui
  const casos: { [T in PasoR['t']]: Array<[Extract<PasoR, { t: T }>, boolean]> } = {
    cargando: [[{ t: 'cargando' }, false]],
    invalido: [[{ t: 'invalido' }, false]],
    'no-disponible': [[{ t: 'no-disponible' }, false]],
    ajeno: [[{ t: 'ajeno' }, false]],
    ocupado: [[{ t: 'ocupado' }, false]],
    esperando: [[{ t: 'esperando' }, false]],
    codigo: [[{ t: 'codigo', codigo: '1234' }, false]],
    abierto: [[{ t: 'abierto', secreto: 'x', borrado: true, porRespaldo: false }, true]],
    bajando: [[{ t: 'bajando', ...datos, hechos: 0, total: 1 }, true]],
    archivo: [[{ t: 'archivo', ...datos, datos: new Uint8Array(1), borrado: true }, true]],
    rechazado: [[{ t: 'rechazado' }, false]],
    fallo: (['limite', 'servidor', 'aprobacion', 'archivo', 'memoria', 'inesperado'] as const).map(
      (motivo) => [{ t: 'fallo', motivo } as Extract<PasoR, { t: 'fallo' }>, false],
    ),
  };

  it('debeAvisarAlSalir: solo con lo recibido a la vista o bajando', () => {
    for (const [paso, esperado] of Object.values(casos).flat()) expect(debeAvisarAlSalir(paso), JSON.stringify(paso)).toBe(esperado);
  });

  it('la pagina escucha beforeunload una sola vez y frena la salida segun el paso del momento', async () => {
    let alCambiar: (p: PasoR) => void = () => undefined;
    const oyentes: Array<[string, (e: unknown) => void]> = [];
    const pintados: string[] = [];
    vi.resetModules();
    vi.doMock('../src/recibir-logica.js', () => ({
      debeAvisarAlSalir,
      tomarEnlace: () => '',
      Receptor: class {
        constructor(o: { alCambiar: (p: PasoR) => void }) {
          alCambiar = o.alCambiar;
        }
        async abrir() {}
        soltar() {
          return false;
        }
      },
    }));
    vi.doMock('../src/pantallas-recibir.js', () => ({ guardarArchivo, pintorReceptor: () => (p: PasoR) => void pintados.push(p.t) }));
    vi.stubGlobal('document', { getElementById: () => ({}) });
    vi.stubGlobal('location', {});
    vi.stubGlobal('history', {});
    vi.stubGlobal('window', { addEventListener: (t: string, f: (e: unknown) => void) => void oyentes.push([t, f]) });
    try {
      await import('../src/recibir.js');
      const antes = oyentes.filter(([t]) => t === 'beforeunload');
      expect(antes).toHaveLength(1);
      // los Chromium viejos solo preguntan si ademas se llena returnValue
      let devuelto: string | undefined;
      const salir = (): number => {
        const preventDefault = vi.fn();
        const e: { preventDefault(): void; returnValue?: string } = { preventDefault };
        antes[0]![1](e);
        devuelto = e.returnValue;
        return preventDefault.mock.calls.length;
      };
      expect(salir()).toBe(0);
      alCambiar({ t: 'abierto', secreto: 'x', borrado: true, porRespaldo: false });
      expect(salir()).toBe(1);
      expect(devuelto).toBe('');
      alCambiar({ t: 'no-disponible' });
      expect(salir()).toBe(0);
      expect(devuelto).toBeUndefined();
      expect(pintados).toEqual(['abierto', 'no-disponible']);
      expect(oyentes.filter(([t]) => t === 'beforeunload')).toHaveLength(1);
    } finally {
      vi.doUnmock('../src/recibir-logica.js');
      vi.doUnmock('../src/pantallas-recibir.js');
      vi.resetModules();
      vi.unstubAllGlobals();
    }
  });
});
