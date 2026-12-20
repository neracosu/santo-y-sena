// Quien recibe (R): la logica de la pagina /i/<id> contra un S real, con un E hecho con el cliente de la app.
import { afterEach, describe, expect, it } from 'vitest';
import { b64u } from '@santo-y-sena/nucleo/primitivas';
import { formatearEnlace, leerEnlace } from '@santo-y-sena/nucleo/enlaces';
import { AlmacenMemoria } from '../src/almacen.js';
import { Emisor } from '../src/enlaces.js';
import { Receptor, tomarEnlace, type PasoR } from '../src/recibir-logica.js';
import { levantarS, ORIGEN, ReceptorDePrueba, sinCifrado, type S } from './ayuda-enlaces.js';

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
function receptor(s: S, enlace: string, o: { fetch?: typeof fetch } = {}) {
  const pasos: PasoR[] = [];
  const pedidos: Pedido[] = [];
  const base = o.fetch ?? fetch;
  const f: typeof fetch = async (u, init) => {
    const cuerpo = init?.body === undefined || init.body === null ? '' : typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body as ArrayBuffer);
    pedidos.push({ url: String(u), metodo: init?.method ?? 'GET', cuerpo, cabeceras: JSON.stringify(init?.headers ?? {}) });
    return base(u, init);
  };
  const r = new Receptor({ enlace, base: s.base, fetch: f, reloj: () => s.reloj.t, esperaS: 1, pausaMs: 20, alCambiar: (p) => pasos.push(p) });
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
