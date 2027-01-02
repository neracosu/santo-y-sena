// El panel del dueno (Task 14): pedirPanel contra el relevo real y un agente simulado, los textos de las solicitudes
// de la puerta, la lectura de lo que manda el agente y las pantallas (con un DOM minimo, sin jsdom).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { p256 } from '@noble/curves/nist.js';
import { azar, b64u, deB64u, hpkeNuevo, hpkeSellarAuth } from '@santo-y-sena/nucleo/primitivas';
import { codificarSolicitud, type Solicitud, type TipoSolicitud } from '@santo-y-sena/nucleo/aprobacion-local';
import { bytesPanel } from '@santo-y-sena/nucleo/puerta';
import { etiquetaAviso, textoAviso } from '../src/aviso.js';
import { infoRelevo, leerMensajeEntrante, NO_ENTIENDE, textoSolicitud } from '../src/logica.js';
import { sePuedeReintentar } from '../src/miembro.js';
import * as PN from '../src/panel.js';
import * as PP from '../src/pantallas-panel.js';
import * as P from '../src/pantallas.js';
import * as M from '../src/pantallas-miembro.js';
import { Lecturas } from '../src/lecturas.js';
import * as PT from '../src/pantallas-pestanas.js';
import { ErrorTelefono, ESPERA_PANEL_MS, MENSAJE_SIN_RESPUESTA } from '../src/telefono.js';
import { ErrorPasskey } from '../src/passkey.js';
import { AlmacenEspia, emparejados, levantarRelevo, panelDelAgente, vacio } from './ayuda-tel.js';
import { botonCon, buscar, conClase, documentoFalso, Elemento, todos } from './dom-falso.js';

let relevo: Awaited<ReturnType<typeof levantarRelevo>>;
beforeAll(async () => {
  relevo = await levantarRelevo();
});
afterAll(async () => {
  await relevo.cerrar();
});

const RESUMEN = {
  puerta: { conectada: true, dominio: 'acceso.ejemplo.test' },
  jornada: ['panel'],
  personas: [{ id: 'AAAAAAAAAAA', nombre: 'Ana', contador: 0, sistemas: ['panel'], horario: null, maxMinutos: null, creada: '2026-12-17T00:00:00.000Z', cortada: false }],
  sistemas: [sistemaDe('panel', 'Panel')],
  invitaciones: [],
};

function sistemaDe(id: string, nombre: string, extra: Record<string, unknown> = {}) {
  return {
    id, nombre, inicio: 'https://panel.ejemplo.test/login', alias: `web-${id}`, permitidos: [], plantilla: null, entrada: 'puerta',
    reglas: { sensibles: [], descargas: 'permitir', ritmoPorMin: 600, salir: null }, receta: null, salud: null, ...extra,
  };
}

async function dejarSolicitud(agente: Awaited<ReturnType<typeof emparejados>>['agente'], j: Record<string, unknown>): Promise<void> {
  const creada = Date.now();
  const s: Solicitud = { id: azar(16), tipo: 'permiso' as TipoSolicitud, detalle: JSON.stringify({ alias: 'a', tipo: 'mysql', destino: 'd' }), quien: 'mcp@vps1', pkEfimera: new Uint8Array(0), creada, vence: creada + 300_000 };
  const c = await hpkeSellarAuth(deB64u(j.pkLecturaX25519 as string), agente.par, infoRelevo('solicitud'), vacio, codificarSolicitud(s));
  await agente.dejar(j.buzonTel as string, { t: 'solicitud', enc: b64u(c.enc), ct: b64u(c.ct) });
}

describe('pedirPanel contra el relevo real y un agente simulado', () => {
  it('firma con la llave de lectura, sella para el agente y devuelve los datos del r-panel con su ts', async () => {
    const { agente, tel, j, cred } = await emparejados(relevo);
    const ag = panelDelAgente(agente, j);
    const p = tel.pedirPanel('resumen');
    const m = await ag.esperar();
    expect(m.claves).toEqual(['t', 'ts', 'cuerpo', 'firmaLectura']);
    expect(m.cuerpo).toBe('{"op":"resumen"}');
    // la firma es de la llave de lectura sobre bytesPanel de nucleo (misma formula que el agente)
    expect(
      p256.verify(deB64u(m.firmaLectura), bytesPanel(m.ts, m.cuerpo), deB64u(j.pkLecturaP256 as string), { prehash: true, format: 'compact', lowS: false }),
    ).toBe(true);
    await ag.responder({ t: 'r-panel', ts: m.ts, ok: true, datos: RESUMEN });
    expect(await p).toEqual(RESUMEN);
    // sin huella: leer el panel no pide la passkey
    expect(cred.registro.gets).toHaveLength(0);
  });

  it('ignora un r-panel con otro ts o sellado por otra clave, y sigue esperando el bueno', async () => {
    const { agente, tel, j } = await emparejados(relevo);
    const ag = panelDelAgente(agente, j);
    const p = tel.pedirPanel('registro', { limite: 50 });
    const m = await ag.esperar();
    expect(JSON.parse(m.cuerpo)).toEqual({ op: 'registro', limite: 50 });
    const otro = await hpkeNuevo();
    await ag.responder({ t: 'r-panel', ts: m.ts + 1000, ok: true, datos: 'de otro pedido' });
    await ag.responder({ t: 'r-panel', ts: m.ts, ok: true, datos: 'falso' }, otro.par);
    await ag.responder({ t: 'r-panel', ts: m.ts, ok: true, datos: ['bueno'] });
    expect(await p).toEqual(['bueno']);
  });

  it('si el agente dice que no, lanza ErrorTelefono con su mensaje (neutralizado)', async () => {
    const { agente, tel, j } = await emparejados(relevo);
    const ag = panelDelAgente(agente, j);
    const p = tel.pedirPanel('probar', { idSistema: 'panel' });
    const m = await ag.esperar();
    await ag.responder({ t: 'r-panel', ts: m.ts, ok: false, mensaje: 'La bóveda está bloqueada\u202E' });
    const e = await p.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ErrorTelefono);
    expect((e as Error).message).toBe('La bóveda está bloqueada\uFFFD');
  });

  it('sin respuesta, «El servidor no respondió»; el tiempo normal es de 20 s', async () => {
    expect(ESPERA_PANEL_MS).toBe(20_000);
    expect(MENSAJE_SIN_RESPUESTA).toBe('El servidor no respondió');
    const { tel } = await emparejados(relevo, { esperaPanelMs: 300 });
    const t0 = Date.now();
    await expect(tel.pedirPanel('resumen')).rejects.toThrow('El servidor no respondió');
    expect(Date.now() - t0).toBeLessThan(6000);
  });

  it('dos pedidos a la vez salen con ts crecientes y cada uno recibe lo suyo', async () => {
    const { agente, tel, j } = await emparejados(relevo);
    const ag = panelDelAgente(agente, j);
    const a = tel.pedirPanel('resumen');
    const b = tel.pedirPanel('registro', { limite: 5 });
    const m1 = await ag.esperar();
    const m2 = await ag.esperar();
    expect(m2.ts).toBeGreaterThan(m1.ts);
    await ag.responder({ t: 'r-panel', ts: m2.ts, ok: true, datos: JSON.parse(m2.cuerpo).op });
    await ag.responder({ t: 'r-panel', ts: m1.ts, ok: true, datos: JSON.parse(m1.cuerpo).op });
    expect([await a, await b]).toEqual(['resumen', 'registro']);
  });

  it('lo que llega al buzon mientras se espera el r-panel (solicitud, aviso) se entrega a la app, y el pedido sigue', async () => {
    const { agente, tel, j } = await emparejados(relevo);
    const ag = panelDelAgente(agente, j);
    const eventos: Array<{ t: string }> = [];
    tel.alRecibirEventos((ev) => void eventos.push(...ev));
    const p = tel.pedirPanel('resumen');
    const m = await ag.esperar();
    const hora = new Date().toISOString();
    await ag.aviso({ t: 'aviso', clase: 'ritmo', persona: 'Ana', sistema: 'Panel', hora });
    await dejarSolicitud(agente, j);
    await ag.responder({ t: 'r-panel', ts: m.ts, ok: true, datos: RESUMEN });
    expect(await p).toEqual(RESUMEN);
    await vi.waitFor(() => expect(eventos.map((e) => e.t).sort()).toEqual(['aviso', 'solicitud']));
    expect(await tel.avisosPuerta()).toHaveLength(1);
    expect(await tel.solicitudes()).toHaveLength(1);
    // lo que llego despues de resolver lo lee la lectura normal, no se perdio nada
    expect(await tel.recibir(0)).toEqual([]);
  });

  it('un fallo de red en la lectura no aborta un pedido ya enviado: se reintenta y llega el r-panel', async () => {
    let lecturas = 0;
    let activo = false;
    const fallando: typeof fetch = (url, init) => {
      if (activo && (init?.method ?? 'GET') === 'GET' && String(url).includes('/mensajes') && ++lecturas <= 2) return Promise.reject(new TypeError('red caida'));
      return fetch(url, init);
    };
    const { agente, tel, j } = await emparejados(relevo, { fetch: fallando });
    const ag = panelDelAgente(agente, j);
    activo = true;
    const p = tel.pedirPanel('resumen');
    const m = await ag.esperar();
    await ag.responder({ t: 'r-panel', ts: m.ts, ok: true, datos: ['tras el fallo'] });
    expect(await p).toEqual(['tras el fallo']);
    expect(lecturas).toBeGreaterThan(2);
  });

  it('un r-panel que la marca da por visto llega igual a quien lo espera', async () => {
    let marcar: (() => Promise<void>) | null = null;
    const espia: typeof fetch = async (url, init) => {
      const r = await fetch(url, init);
      if (marcar && String(url).includes('/mensajes?')) await marcar();
      return r;
    };
    const { agente, tel, almacen, j } = await emparejados(relevo, { fetch: espia });
    const ag = panelDelAgente(agente, j);
    // otra ventana lo leyo y subio la marca mientras esta lo recibia
    marcar = async () => {
      const marcas = (await almacen.leer<Record<string, { epoca: string; hasta: number }>>('leidoBuzon'))!;
      const buzon = j.buzonTel as string;
      await almacen.guardar('leidoBuzon', { [buzon]: { ...marcas[buzon]!, hasta: 2 } });
    };
    const p = tel.pedirPanel('resumen');
    const m = await ag.esperar();
    await ag.responder({ t: 'r-panel', ts: m.ts, ok: true, datos: 'llego' });
    expect(await p).toBe('llego');
  });

  it('al resolver o vencer no queda ninguna lectura del buzon corriendo', async () => {
    let vivas = 0;
    let abiertas = 0;
    const espia: typeof fetch = (url, init) => {
      if ((init?.method ?? 'GET') !== 'GET' || !String(url).includes('/mensajes')) return fetch(url, init);
      vivas++;
      abiertas++;
      return fetch(url, init).finally(() => void vivas--);
    };
    const { agente, tel, j } = await emparejados(relevo, { fetch: espia, esperaPanelMs: 1500 });
    const ag = panelDelAgente(agente, j);
    const p = tel.pedirPanel('resumen');
    const m = await ag.esperar();
    await ag.responder({ t: 'r-panel', ts: m.ts, ok: true, datos: 1 });
    await p;
    expect(abiertas).toBeGreaterThan(0);
    expect(vivas).toBe(0);
    // y al vencer
    await expect(tel.pedirPanel('resumen')).rejects.toThrow('El servidor no respondió');
    expect(vivas).toBe(0);
  });

  /** cuenta las lecturas del buzon y anota si alguna lleva con que cortarla */
  const espiaLecturas = () => {
    const l = { abiertas: 0, conSenal: 0 };
    const f: typeof fetch = (url, init) => {
      if ((init?.method ?? 'GET') === 'GET' && String(url).includes('/mensajes')) {
        l.abiertas++;
        if (init?.signal) l.conSenal++;
      }
      return fetch(url, init);
    };
    return { l, f };
  };

  it('con una lectura de la app en marcha se une a ella: no abre otra ni la corta, y lo demas que trae se guarda', async () => {
    const { l, f } = espiaLecturas();
    const lecturas = new Lecturas();
    const { agente, tel, j } = await emparejados(relevo, { fetch: f, lecturas });
    const ag = panelDelAgente(agente, j);
    l.abiertas = 0;
    const dela = tel.recibir(25);
    void lecturas.anotar(dela.then(() => undefined));
    await vi.waitFor(() => expect(l.abiertas).toBe(1));
    const p = tel.pedirPanel('resumen');
    const m = await ag.esperar();
    await ag.responder({ t: 'r-panel', ts: m.ts, ok: true, datos: 'bien' });
    expect(await p).toBe('bien');
    await dela;
    expect(l).toEqual({ abiertas: 1, conSenal: 0 });
  });

  it('la lectura que abre por su cuenta queda anotada y sin nada que la corte', async () => {
    const { l, f } = espiaLecturas();
    const lecturas = new Lecturas();
    const { agente, tel, j } = await emparejados(relevo, { fetch: f, lecturas });
    const ag = panelDelAgente(agente, j);
    const p = tel.pedirPanel('resumen');
    const m = await ag.esperar();
    await vi.waitFor(() => expect(lecturas.hayEnMarcha).toBe(true));
    await ag.responder({ t: 'r-panel', ts: m.ts, ok: true, datos: 1 });
    await p;
    expect(l.conSenal).toBe(0);
  });

  it('lo que llega con la app ya oculta, por la lectura que estaba en marcha, se guarda igual', async () => {
    const { l, f } = espiaLecturas();
    let vista = true;
    const { agente, tel, j } = await emparejados(relevo, { fetch: f, aLaVista: () => vista });
    l.abiertas = 0;
    const enMarcha = tel.recibir(25);
    await vi.waitFor(() => expect(l.abiertas).toBe(1));
    vista = false;
    await dejarSolicitud(agente, j);
    expect(await enMarcha).toMatchObject([{ t: 'solicitud' }]);
    expect(await tel.solicitudes()).toHaveLength(1);
  });

  it('con la app oculta no empieza lecturas; al volver lee aunque el plazo haya pasado', async () => {
    const { l, f } = espiaLecturas();
    let vista = true;
    const { agente, tel, j } = await emparejados(relevo, { fetch: f, esperaPanelMs: 300, aLaVista: () => vista });
    const ag = panelDelAgente(agente, j);
    l.abiertas = 0;
    vista = false;
    const p = tel.pedirPanel('resumen');
    const m = await ag.esperar();
    await ag.responder({ t: 'r-panel', ts: m.ts, ok: true, datos: 'llego' });
    await new Promise((ok) => setTimeout(ok, 500));
    expect(l.abiertas).toBe(0);
    vista = true;
    expect(await p).toBe('llego');
    expect(l.abiertas).toBe(1);
  });

  it('un r-panel sin datos o de forma inesperada es un error legible, no una espera hasta el plazo', async () => {
    const { agente, tel, j } = await emparejados(relevo);
    const ag = panelDelAgente(agente, j);
    for (const raro of [{ t: 'r-panel', ok: true }, { t: 'r-panel', ok: true, datos: 1, extra: 1 }, { t: 'r-panel', ok: false }]) {
      const p = tel.pedirPanel('resumen');
      const m = await ag.esperar();
      await ag.responder({ ...raro, ts: m.ts });
      const e = await p.catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ErrorTelefono);
      expect((e as Error).message).toBe('El servidor contestó algo que este teléfono no entiende');
    }
  });

  it('un cuerpo con «op» propio o demasiado grande se rechaza antes de sellar', async () => {
    const { tel, agente } = await emparejados(relevo);
    await expect(tel.pedirPanel('resumen', { op: 'cortar' })).rejects.toThrow('Pedido inválido');
    await expect(tel.pedirPanel('invitar', { nombre: 'x'.repeat(50_000) })).rejects.toThrow('demasiado grande');
    expect(await agente.leer()).toEqual([]);
  });

  it('la clave de agregar-web llega al agente y no queda en el almacen ni en lo que viaja en claro', async () => {
    const clave = 'Cl4ve-Sup3r-Secreta-Del-Sistema';
    const cuerpos: string[] = [];
    const espia: typeof fetch = (url, init) => {
      if (typeof init?.body === 'string') cuerpos.push(init.body);
      return fetch(url, init);
    };
    const almacen = new AlmacenEspia();
    const { agente, tel, j } = await emparejados(relevo, { fetch: espia, almacen });
    const ag = panelDelAgente(agente, j);
    const p = tel.pedirPanel('agregar-web', { alias: 'web-x', inicio: 'https://x.ejemplo.test/', usuario: 'ana', clave });
    const m = await ag.esperar();
    expect(JSON.parse(m.cuerpo)).toMatchObject({ op: 'agregar-web', clave });
    await ag.responder({ t: 'r-panel', ts: m.ts, ok: true, datos: {} });
    await p;
    expect(almacen.escrito.join('\n')).not.toContain(clave);
    expect(cuerpos.join('\n')).not.toContain(clave);
  });
});

describe('avisos de la puerta', () => {
  it('el push dice «Hay un aviso de tu negocio» y no pisa a una solicitud', () => {
    expect(textoAviso('{"t":"aviso"}')).toBe('Hay un aviso de tu negocio');
    expect(textoAviso('{"t":"hay-algo"}')).toBe('Hay algo que aprobar');
    expect(textoAviso('{"t":"generada"}')).toBe('Llegó una clave nueva');
    expect(etiquetaAviso('{"t":"aviso"}')).toBe('santo-aviso');
    expect(etiquetaAviso('{"t":"hay-algo"}')).toBe('santo-aprobar');
    expect(etiquetaAviso(null)).toBe('santo-aprobar');
  });

  it('un aviso del agente se guarda y se muestra; uno sellado por otra clave o mal formado se descarta', async () => {
    const { agente, tel, j } = await emparejados(relevo);
    const ag = panelDelAgente(agente, j);
    const otro = await hpkeNuevo();
    const hora = new Date().toISOString();
    await ag.aviso({ t: 'aviso', clase: 'ritmo', persona: 'Ana', sistema: 'Panel', hora }, otro.par);
    await ag.aviso({ t: 'aviso', clase: 'inventada', persona: null, sistema: null, hora });
    await ag.aviso({ t: 'aviso', clase: 'salud', persona: null, sistema: 'Panel', hora, extra: 1 });
    expect(await tel.recibir(0)).toEqual([]);
    expect(await tel.puertaVista()).toBe(false);
    await ag.aviso({ t: 'aviso', clase: 'ritmo', persona: 'Ana\u202E', sistema: 'Panel', hora });
    expect(await tel.recibir(0)).toEqual([{ t: 'aviso' }]);
    const [a] = await tel.avisosPuerta();
    expect(a).toMatchObject({ clase: 'ritmo', persona: 'Ana\u202E', sistema: 'Panel', hora });
    expect(PN.textoDeAviso(a!)).toBe('Ana\uFFFD va demasiado rápido en «Panel». La puerta lo frenó.');
    await tel.descartarAvisosPuerta();
    expect(await tel.avisosPuerta()).toEqual([]);
    // el aviso que llego prueba que hay puerta, aunque ya se haya descartado
    expect(await tel.puertaVista()).toBe(true);
  });

  it('el relevo entrega r-panel y aviso con la forma de un mensaje sellado', () => {
    const x = { enc: b64u(azar(32)), ct: b64u(azar(40)) };
    expect(leerMensajeEntrante({ t: 'r-panel', ...x })).toMatchObject({ t: 'r-panel' });
    expect(leerMensajeEntrante({ t: 'aviso', ...x })).toMatchObject({ t: 'aviso' });
    expect(leerMensajeEntrante({ t: 'aviso', enc: 'x', ct: x.ct })).toBeNull();
  });
});

function solicitudDe(tipo: TipoSolicitud, detalle: unknown): Solicitud {
  const creada = Date.now();
  return { id: azar(16), tipo, detalle: JSON.stringify(detalle), quien: 'panel@Tel', pkEfimera: vacio, creada, vence: creada + 300_000 };
}

describe('textos de las solicitudes de la puerta', () => {
  it('persona confirmar: nombre neutralizado, codigo y la advertencia exacta', () => {
    const t = textoSolicitud(solicitudDe('persona', { accion: 'confirmar', nombre: 'Ana\u202Efdp', codigo: '123456' }));
    expect(t).toEqual({
      titulo: 'Dar de alta a Ana\uFFFDfdp',
      lineas: [['Código', '123456']],
      nota: 'Aprueba solo si Ana\uFFFDfdp te dijo este mismo código.',
      entendida: true,
    });
  });

  it('persona cambiar y quitar muestran sus campos en claro', () => {
    const c = textoSolicitud(
      solicitudDe('persona', { accion: 'cambiar', id: 'AAAAAAAAAAA', nombre: 'Ana', sistemas: ['panel', 'tienda'], horario: { dias: [1, 2], desde: '08:00', hasta: '18:00' }, maxMinutos: 120 }),
    );
    expect(c.entendida).toBe(true);
    expect(c.titulo).toBe('Cambiar el acceso de Ana');
    expect(c.lineas).toEqual([
      ['Id', 'AAAAAAAAAAA'],
      ['Sistemas', 'panel, tienda'],
      ['Horario', 'lun, mar de 08:00 a 18:00'],
      ['Duración máxima', '120 minutos'],
    ]);
    const vacio_ = textoSolicitud(solicitudDe('persona', { accion: 'cambiar', id: 'AAAAAAAAAAA', nombre: 'Ana', sistemas: [], horario: null, maxMinutos: null }));
    expect(vacio_.lineas.slice(1)).toEqual([['Sistemas', 'Ninguno'], ['Horario', 'Sin horario'], ['Duración máxima', 'Sin tope']]);
    const q = textoSolicitud(solicitudDe('persona', { accion: 'quitar', id: 'AAAAAAAAAAA', nombre: 'Ana' }));
    expect(q).toMatchObject({ titulo: 'Quitar a Ana', entendida: true });
  });

  it('jornada lista los sistemas; ruta-web dice abrir, enviar cambios o descargar', () => {
    const j = textoSolicitud(solicitudDe('jornada', { sistemas: ['panel', 'tienda'] }));
    expect(j.titulo).toBe('Abrir por hoy tu negocio');
    expect(j.lineas).toEqual([['Sistema', 'panel'], ['Sistema', 'tienda']]);
    const r = { persona: 'Ana\u202E', idPersona: 'AAAAAAAAAAA', sistema: 'Panel', idSistema: 'panel', metodo: 'POST', ruta: '/cpsess1/borrar', clase: 'sensible' };
    expect(textoSolicitud(solicitudDe('ruta-web', r))).toMatchObject({ titulo: 'Ana\uFFFD quiere enviar cambios en Panel', lineas: [['Método', 'POST'], ['Dirección', '/cpsess1/borrar']] });
    for (const metodo of ['GET', 'HEAD']) expect(textoSolicitud(solicitudDe('ruta-web', { ...r, metodo })).titulo).toBe('Ana\uFFFD quiere abrir en Panel');
    expect(textoSolicitud(solicitudDe('ruta-web', { ...r, clase: 'descarga', metodo: 'GET' })).titulo).toBe('Ana\uFFFD quiere descargar en Panel');
  });

  it('sistema guardar y quitar muestran lo que se aplica, con los textos neutralizados', () => {
    const s = sistemaDe('panel', 'Pa\u202Enel', { receta: { usuario: '#u', clave: '#c', boton: '#b', totp: null }, salud: undefined });
    delete (s as Record<string, unknown>).salud;
    const g = textoSolicitud(solicitudDe('sistema', { accion: 'guardar', sistema: s }));
    expect(g.entendida).toBe(true);
    expect(g.titulo).toBe('Guardar el sistema «Pa\uFFFDnel»');
    expect(g.lineas).toContainEqual(['Dirección', 'https://panel.ejemplo.test/login']);
    expect(g.lineas).toContainEqual(['Clave', 'web-panel']);
    expect(g.lineas).toContainEqual(['Campo de la clave', '#c']);
    const q = textoSolicitud(solicitudDe('sistema', { accion: 'quitar', id: 'panel', nombre: 'Panel' }));
    expect(q).toMatchObject({ titulo: 'Quitar el sistema «Panel»', entendida: true });
  });

  it('un detalle con campos de mas o de otra forma es «Solicitud que este teléfono no entiende»', () => {
    const malos: Array<[TipoSolicitud, unknown]> = [
      ['persona', { accion: 'confirmar', nombre: 'Ana', codigo: '123456', spki: 'x' }],
      ['persona', { accion: 'confirmar', nombre: 'Ana', codigo: '12' }],
      ['persona', { accion: 'quitar', id: 'AAAAAAAAAAA', nombre: 'Ana', oculto: true }],
      ['persona', { accion: 'cambiar', id: 'AAAAAAAAAAA', nombre: 'Ana', sistemas: [], horario: null, maxMinutos: 5 }],
      ['persona', { accion: 'borrar-todo' }],
      ['jornada', { sistemas: ['panel'], extra: 1 }],
      ['jornada', { sistemas: [] }],
      ['jornada', { sistemas: ['MAL'] }],
      ['ruta-web', { persona: 'Ana', idPersona: 'AAAAAAAAAAA', sistema: 'P', idSistema: 'panel', metodo: 'POST', ruta: '/x', clase: 'otra' }],
      ['sistema', { accion: 'guardar', sistema: { ...sistemaDe('panel', 'P'), extra: 1 } }],
      ['sistema', { accion: 'quitar', id: 'panel' }],
    ];
    for (const [tipo, d] of malos) {
      const t = textoSolicitud(solicitudDe(tipo, d));
      expect(t, JSON.stringify(d)).toEqual({ titulo: NO_ENTIENDE, lineas: [], entendida: false });
    }
    expect(NO_ENTIENDE).toBe('Solicitud que este teléfono no entiende');
  });

  it('desbloquear con jornada muestra el permiso de hoy; con jornada mal formada no se entiende', () => {
    expect(textoSolicitud(solicitudDe('desbloquear', { jornada: ['panel'] }))).toMatchObject({
      titulo: 'Abrir la bóveda y abrir por hoy tu negocio',
      lineas: [['Abrir por hoy', 'panel']],
      entendida: true,
    });
    expect(textoSolicitud(solicitudDe('desbloquear', {}))).toMatchObject({ titulo: 'Abrir la bóveda', entendida: true });
    expect(textoSolicitud(solicitudDe('desbloquear', { jornada: 'todo' })).entendida).toBe(false);
  });

  it('el telefono no aprueba lo que no entiende (ni pide la huella); lo que si entiende, lo aprueba', async () => {
    const { agente, tel, j, cred } = await emparejados(relevo);
    const mandar = async (s: Solicitud) => {
      const c = await hpkeSellarAuth(deB64u(j.pkLecturaX25519 as string), agente.par, infoRelevo('solicitud'), vacio, codificarSolicitud(s));
      await agente.dejar(j.buzonTel as string, { t: 'solicitud', enc: b64u(c.enc), ct: b64u(c.ct) });
    };
    const mala = solicitudDe('jornada', { sistemas: ['panel'], extra: 1 });
    const buena = solicitudDe('jornada', { sistemas: ['panel'] });
    await mandar(mala);
    await mandar(buena);
    await tel.recibir(0);
    await expect(tel.aprobar(b64u(mala.id))).rejects.toThrow('no entiende');
    expect(cred.registro.gets).toHaveLength(0);
    expect(await tel.aprobar(b64u(buena.id))).toBe('ok');
    expect(cred.registro.gets).toHaveLength(1);
    // rechazar la que no entiende si se puede
    expect(await tel.rechazar(b64u(mala.id))).toBe('ok');
  });
});

describe('lo que manda el agente se lee con cuidado', () => {
  it('leerResumen acepta la forma de 13.3 y rechaza lo que no encaja', () => {
    const r = PN.leerResumen(RESUMEN)!;
    expect(r.personas[0]).toMatchObject({ id: 'AAAAAAAAAAA', cortada: false });
    expect(r.sistemas[0]!.salud).toBeNull();
    expect(PN.leerResumen({ ...RESUMEN, personas: [{ ...RESUMEN.personas[0], sistemas: 'todos' }] })).toBeNull();
    expect(PN.leerResumen({ ...RESUMEN, sistemas: [{ ...sistemaDe('panel', 'P'), extra: 1 }] })).toBeNull();
    expect(PN.leerResumen('hola')).toBeNull();
  });

  it('cargarResumen recuerda id y nombre de las personas para poder cortar con la boveda bloqueada', async () => {
    const guardado: PN.EquipoCache[] = [];
    const tel = { pedirPanel: async () => RESUMEN, guardarEquipoCache: async (c: PN.EquipoCache) => void guardado.push(c) };
    await PN.cargarResumen(tel, () => 7);
    expect(guardado).toEqual([{ hora: 7, personas: [{ id: 'AAAAAAAAAAA', nombre: 'Ana' }] }]);
    await expect(PN.cargarResumen({ ...tel, pedirPanel: async () => 5 })).rejects.toThrow('no entiende');
  });

  it('el registro: la forma real de la puerta ({ok, filas}), 50 filas, todo como texto neutralizado, y su mensaje si no pudo leer', () => {
    const fila = (i: number) => ({ t: '2026-12-17T10:00:00.000Z', persona: `Ana\u202E${i}`, sistema: 'panel', metodo: 'GET', ruta: '/a', estado: 200, bytes: 10, ms: 3, regla: i === 0 ? 'sensible' : undefined });
    const filas = Array.from({ length: 80 }, (_, i) => fila(i));
    const a = PN.leerRegistro({ ok: true, filas });
    expect(a.mensaje).toBeNull();
    expect(a.filas).toHaveLength(50);
    expect(a.filas[0]!.persona).toBe('Ana\uFFFD0');
    expect(a.filas[0]!.detalle).toBe('GET · /a · 200 · sensible');
    // una fila de evento: estado 0 y metodo/ruta vacios no meten ruido
    const ev = PN.leerRegistro({ ok: true, filas: [{ t: '2026-12-17T10:00:00.000Z', persona: 'p', sistema: 's', metodo: '', ruta: '', estado: 0, bytes: 0, ms: 5, evento: 'entrada', motivo: 'rechazada' }] });
    expect(ev.filas[0]!.detalle).toBe('entrada · rechazada');
    expect(PN.leerRegistro({ ok: false, mensaje: 'No se pudo leer el registro de la puerta.\u202E', filas: [] })).toEqual({ filas: [], mensaje: 'No se pudo leer el registro de la puerta.\uFFFD' });
    expect(() => PN.leerRegistro('nada')).toThrow('no entiende');
    expect(() => PN.leerRegistro([fila(1)])).toThrow('no entiende');
    expect(() => PN.leerRegistro({ ok: true })).toThrow('no entiende');
  });

  it('los campos: se descarta un selector con caracteres enganosos y un mensaje de la puerta sale como texto', () => {
    const c = PN.leerCampos({ ok: true, campos: [{ selector: '#user', clase: 'texto', etiqueta: 'Usuario' }, { selector: '#a\u202Eb', clase: 'texto', etiqueta: 'x' }, { selector: '#p', clase: 'rara', etiqueta: '' }] });
    expect(c).toEqual([{ selector: '#user', clase: 'texto', etiqueta: 'Usuario' }]);
    expect(() => PN.leerCampos({ ok: false, mensaje: 'La página tardó demasiado en responder.' })).toThrow('La página tardó demasiado en responder.');
  });

  it('la salud muestra la nota tal cual: «No se prueba sola» no es un «bien» a secas', () => {
    const hora = '2026-12-17T10:00:00.000Z';
    expect(PN.textoSalud(null)).toMatchObject({ estado: 'sin', etiqueta: 'Sin probar' });
    expect(PN.textoSalud({ ok: true, hora, nota: '' })).toMatchObject({ estado: 'bien', etiqueta: 'Bien', nota: '' });
    const p = PN.textoSalud({ ok: true, hora, nota: 'No se prueba sola: la entrada la hace la persona.' });
    expect(p).toMatchObject({ estado: 'nota', nota: 'No se prueba sola: la entrada la hace la persona.' });
    expect(p.etiqueta).not.toBe('Bien');
    expect(PN.textoSalud({ ok: false, hora, nota: 'Pide TOTP y no hay semilla' })).toMatchObject({ estado: 'falla', nota: 'Pide TOTP y no hay semilla' });
  });
});

const FORM: PN.FormSistema = {
  nombre: 'Panel de Ana', inicio: 'https://panel.ejemplo.test/login', usuario: 'ana', clave: 'Cl4ve-Secreta', totp: 'jbsw y3dp ehpk 3pxp',
  plantilla: 'cpanel', entrada: 'puerta', descargas: 'pedir', sensibles: '/borrar\n/pagos\n', permitidos: 'cdn.ejemplo.test', ritmoPorMin: '', salir: '',
};

describe('agregar un sistema', () => {
  it('arma la credencial web y el sistema; valida lo que el agente rechazaria', () => {
    const n = PN.armarSistemaNuevo(FORM, [{ id: 'panel-de-ana' }]);
    expect(n.sistema.id).toBe('panel-de-ana-2');
    expect(n.alias).toBe('web-panel-de-ana-2');
    expect(n.web).toEqual({ alias: n.alias, inicio: FORM.inicio, usuario: 'ana', clave: 'Cl4ve-Secreta', totp: 'JBSWY3DPEHPK3PXP' });
    expect(n.sistema.reglas).toEqual({ sensibles: ['/borrar', '/pagos'], descargas: 'pedir', ritmoPorMin: 600, salir: null });
    expect(n.sistema.permitidos).toEqual(['cdn.ejemplo.test']);
    expect(PN.idDeNombre('Año Nuevo Portal', [])).toBe('ano-nuevo-portal');
    expect(PN.idDeNombre('Portal', [])).toBe('sistema');
    for (const mal of [{ inicio: 'http://x.test/' }, { inicio: 'https://u:p@x.test/' }, { nombre: '' }, { usuario: '' }, { clave: '' }, { totp: '!!!' }, { ritmoPorMin: '5' }]) {
      expect(() => PN.armarSistemaNuevo({ ...FORM, ...mal }, [])).toThrow(PN.ErrorPanel);
    }
  });

  it('manda la credencial, borra la clave de todas partes y despues pide guardar el sistema', async () => {
    const llamadas: Array<{ op: string; args: Record<string, unknown>; vistoEnElMomento: string }> = [];
    const tel = {
      pedirPanel: vi.fn(async (op: string, args: Record<string, unknown> = {}) => {
        llamadas.push({ op, args, vistoEnElMomento: JSON.stringify(args) });
        return {};
      }),
    };
    const f = { ...FORM };
    await PN.agregarSistema(tel, f, []);
    expect(llamadas.map((l) => l.op)).toEqual(['agregar-web', 'pedir']);
    // al llamar, la clave iba; al volver, ya no esta en el objeto, ni en el formulario
    expect(llamadas[0]!.vistoEnElMomento).toContain('Cl4ve-Secreta');
    expect(JSON.stringify(llamadas[0]!.args)).not.toContain('Cl4ve-Secreta');
    expect(JSON.stringify(llamadas[0]!.args)).not.toContain('JBSWY3DPEHPK3PXP');
    expect(f.clave).toBe('');
    expect(f.totp).toBe('');
    // el sistema nunca lleva la clave
    expect(JSON.stringify(llamadas[1]!.args)).not.toContain('Cl4ve-Secreta');
    expect(llamadas[1]!.args).toMatchObject({ tipo: 'sistema', detalle: { accion: 'guardar', sistema: { id: 'panel-de-ana', alias: 'web-panel-de-ana', receta: null } } });
  });

  it('si el sistema no se crea tras guardar la clave, lo dice', async () => {
    let n = 0;
    const tel = {
      pedirPanel: async () => {
        if (++n === 2) throw new ErrorTelefono('Rechazaste la solicitud en el teléfono.');
        return {};
      },
    };
    const e = await PN.agregarSistema(tel, { ...FORM }, []).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PN.ErrorAMedias);
    expect((e as Error).message).toBe('La clave de «Panel de Ana» quedó guardada, pero el sistema no se creó: Rechazaste la solicitud en el teléfono.');
    // lo que hace falta para «Terminar» no lleva la clave
    expect(JSON.stringify((e as PN.ErrorAMedias).sistema)).not.toContain('Cl4ve-Secreta');
    expect((e as PN.ErrorAMedias).sistema).toMatchObject({ id: 'panel-de-ana', alias: 'web-panel-de-ana' });
  });

  it('«Terminar» repite solo el pedido del sistema, con el mismo sistema armado', async () => {
    const llamadas: Array<{ op: string; args: Record<string, unknown> }> = [];
    let n = 0;
    const tel = {
      pedirPanel: async (op: string, args: Record<string, unknown> = {}) => {
        llamadas.push({ op, args });
        if (++n === 2) throw new ErrorTelefono('Venció sin respuesta.');
        return {};
      },
    };
    const e = (await PN.agregarSistema(tel, { ...FORM }, []).catch((x: unknown) => x)) as PN.ErrorAMedias;
    expect(await PN.terminarSistema(tel, e.sistema)).toEqual({ nombre: 'Panel de Ana' });
    expect(llamadas.map((l) => l.op)).toEqual(['agregar-web', 'pedir', 'pedir']);
    expect(llamadas[2]!.args).toEqual(llamadas[1]!.args);
  });
});

// ---------- pantallas ----------

function conDom(f: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    vi.stubGlobal('document', documentoFalso);
    try {
      await f();
    } finally {
      vi.unstubAllGlobals();
    }
  };
}

const ena = (e: unknown) => e as Elemento;

describe('pantallas del panel', () => {
  it('el formulario de agregar un sistema: la clave viaja una vez, se vacia el campo y no queda en ningun atributo', conDom(async () => {
    const enviados: PN.FormSistema[] = [];
    const raiz = ena(PP.pantallaSistemaNuevo({ validar: () => undefined, alEnviar: async (f) => void enviados.push({ ...f }), alVolver: () => undefined }));
    const clave = conClase(raiz, 'campo-clave');
    expect(clave.attrs.type).toBe('password');
    expect(clave.attrs.autocomplete).toBe('new-password');
    const totp = conClase(raiz, 'campo-totp');
    conClase(raiz, 'campo-nombre').value = 'Panel de Ana';
    clave.value = 'Cl4ve-Secreta';
    totp.value = 'JBSWY3DPEHPK3PXP';
    await botonCon(raiz, 'Agregar el sistema')!.click();
    expect(enviados).toHaveLength(1);
    expect(enviados[0]!.clave).toBe('Cl4ve-Secreta');
    expect(clave.value).toBe('');
    expect(totp.value).toBe('');
    const vista = JSON.stringify(todos(raiz).map((e) => [e.attrs, e.value, e.textContent]));
    expect(vista).not.toContain('Cl4ve-Secreta');
    expect(vista).not.toContain('JBSWY3DPEHPK3PXP');
  }));

  it('un fallo del agente al agregar queda fijo en el formulario y en Sistemas, con «Terminar» si la clave ya quedo', conDom(async () => {
    const terminados: number[] = [];
    let descartado = false;
    const falla: PP.FallaAgregar = {
      texto: 'La clave de «Tienda» quedó guardada, pero el sistema no se creó: Rechazaste la solicitud en el teléfono.',
      alTerminar: async () => void terminados.push(1),
      alDescartar: () => void (descartado = true),
    };
    const form = ena(PP.pantallaSistemaNuevo({ validar: () => undefined, alEnviar: async () => undefined, alVolver: () => undefined, falla }));
    const resumen = PN.leerResumen(RESUMEN)!;
    const lista = ena(PP.pantallaSistemas({ resumen, mensaje: null, alAgregar: () => undefined, alProbar: async () => undefined, alEnsenar: async () => undefined, alQuitar: async () => undefined, alVolver: () => undefined, falla }));
    for (const r of [form, lista]) {
      const aviso = todos(r).find((e) => e.attrs.class === 'alerta' && e.textContent === falla.texto);
      expect(aviso).toBeDefined();
      expect(aviso!.hidden).toBeFalsy();
      await botonCon(r, 'Terminar de crear el sistema')!.click();
    }
    expect(terminados).toEqual([1, 1]);
    await botonCon(form, 'Descartar este aviso')!.click();
    expect(descartado).toBe(true);
    // sin la clave guardada no hay «Terminar»: solo el motivo
    const sinClave = ena(PP.pantallaSistemaNuevo({ validar: () => undefined, alEnviar: async () => undefined, alVolver: () => undefined, falla: { ...falla, texto: 'Rechazaste la solicitud en el teléfono.', alTerminar: null } }));
    expect(botonCon(sinClave, 'Terminar de crear el sistema')).toBeUndefined();
    expect(sinClave.textContent).toContain('Rechazaste la solicitud en el teléfono.');
  }));

  it('con la boveda bloqueada, Equipo, Sistemas y Hoy dicen como abrirla (el comando real) y que cortar sigue', conDom(async () => {
    const { AYUDA } = await import('../../local/src/cli/ayuda.js');
    expect(AYUDA).toContain('santo desbloquear [--frase]');
    expect(PP.AYUDA_BOVEDA).toContain('/usr/local/bin/santo desbloquear');
    expect(PP.AYUDA_BOVEDA).toContain('«Cortar ahora» en Equipo sigue funcionando');
    const msj = 'La bóveda está bloqueada';
    const pantallas = [
      PP.pantallaEquipo({ resumen: null, mensaje: msj, cache: null, alInvitar: async () => undefined, alAbrirPersona: () => undefined, alCortar: async () => undefined, alVolver: () => undefined }),
      PP.pantallaSistemas({ resumen: null, mensaje: msj, alAgregar: () => undefined, alProbar: async () => undefined, alEnsenar: async () => undefined, alQuitar: async () => undefined, alVolver: () => undefined }),
      PP.pantallaHoy({ resumen: null, mensaje: msj, alDar: async () => undefined, alVolver: () => undefined }),
    ];
    for (const r of pantallas) {
      expect(ena(r).textContent).toContain(msj);
      expect(ena(r).textContent).toContain(PP.AYUDA_BOVEDA);
    }
    // otro motivo no trae la ayuda de la boveda
    const otra = ena(PP.pantallaSistemas({ resumen: null, mensaje: 'El servidor no respondió.', alAgregar: () => undefined, alProbar: async () => undefined, alEnsenar: async () => undefined, alQuitar: async () => undefined, alVolver: () => undefined }));
    expect(otra.textContent).not.toContain(PP.AYUDA_BOVEDA);
  }));

  it('si el formulario no es valido, no se envia y la clave escrita no se pierde', conDom(async () => {
    const enviados: unknown[] = [];
    const raiz = ena(PP.pantallaSistemaNuevo({
      validar: () => {
        throw new PN.ErrorPanel('La dirección debe empezar por https://');
      },
      alEnviar: async (f) => void enviados.push(f),
      alVolver: () => undefined,
    }));
    const clave = conClase(raiz, 'campo-clave');
    clave.value = 'Cl4ve-Secreta';
    await botonCon(raiz, 'Agregar el sistema')!.click();
    expect(enviados).toEqual([]);
    expect(clave.value).toBe('Cl4ve-Secreta');
    expect(conClase(raiz, 'alerta').textContent).toBe('La dirección debe empezar por https://');
  }));

  it('nombres, rutas y avisos del agente se ven como texto: nunca como HTML', conDom(async () => {
    const feo = '<img src=x onerror=alert(1)>\u202E';
    const resumen = PN.leerResumen({
      ...RESUMEN,
      personas: [{ ...RESUMEN.personas[0], nombre: feo }],
      sistemas: [sistemaDe('panel', feo, { salud: { ok: true, hora: '2026-12-17T10:00:00.000Z', nota: feo } })],
    })!;
    const equipo = ena(PP.pantallaEquipo({ resumen, mensaje: null, cache: null, alInvitar: async () => undefined, alAbrirPersona: () => undefined, alCortar: async () => undefined, alVolver: () => undefined }));
    const sistemas = ena(PP.pantallaSistemas({ resumen, mensaje: null, alAgregar: () => undefined, alProbar: async () => undefined, alEnsenar: async () => undefined, alQuitar: async () => undefined, alVolver: () => undefined }));
    const reg = ena(PP.pantallaRegistro({ resumen, mensaje: null, filas: PN.leerRegistro({ ok: true, filas: [{ t: 1, persona: feo, ruta: feo }] }).filas, persona: '', sistema: '', alFiltrar: async () => undefined, alVolver: () => undefined }));
    const avisos = ena(PP.seccionAvisos({ avisos: [{ clase: 'ritmo', persona: feo, sistema: feo, hora: new Date().toISOString(), recibido: 1 }], alDescartar: async () => undefined })!);
    for (const r of [equipo, sistemas, reg, avisos]) {
      expect(todos(r).filter((e) => e.tag === 'img' || e.tag === 'script')).toEqual([]);
      expect(r.textContent).toContain('<img src=x onerror=alert(1)>\uFFFD');
      expect(r.textContent).not.toContain('\u202E');
    }
  }));

  it('equipo: con la boveda bloqueada se ve el mensaje y se ofrece «Cortar ahora» con lo ultimo que se supo', conDom(async () => {
    const cortes: string[] = [];
    const raiz = ena(PP.pantallaEquipo({
      resumen: null, mensaje: 'La bóveda está bloqueada', cache: { hora: 1, personas: [{ id: 'AAAAAAAAAAA', nombre: 'Ana' }] },
      alInvitar: async () => undefined, alAbrirPersona: () => undefined, alCortar: async (id) => void cortes.push(id), alVolver: () => undefined,
    }));
    expect(raiz.textContent).toContain('La bóveda está bloqueada');
    await botonCon(raiz, 'Cortar ahora')!.click();
    expect(cortes).toEqual([]);
    expect(raiz.textContent).toContain('¿Cortar a Ana ahora?');
    await botonCon(raiz, 'Sí, cortar')!.click();
    expect(cortes).toEqual(['AAAAAAAAAAA']);
    expect(botonCon(raiz, 'Invitar a alguien')).toBeUndefined();
  }));

  it('«Cortar ahora» abre la hoja (No / Si, cortar), sin huella, tambien en la persona', conDom(async () => {
    const resumen = PN.leerResumen(RESUMEN)!;
    const cortes: number[] = [];
    const raiz = ena(PP.pantallaPersona({ p: resumen.personas[0]!, sistemas: resumen.sistemas, alGuardar: async () => undefined, alCortar: async () => void cortes.push(1), alQuitar: async () => undefined, alVolver: () => undefined }));
    await botonCon(raiz, 'Cortar ahora')!.click();
    expect(cortes).toEqual([]);
    const hoja = buscar(raiz, (x) => x.attrs.role === 'alertdialog')!;
    expect(hoja.textContent).toContain('¿Cortar a Ana ahora?');
    expect(hoja.textContent).toContain('Pierde el acceso en su siguiente clic. Se lo puedes devolver con tu huella.');
    expect(botonCon(raiz, 'Cortar ahora')).toBeUndefined();
    await botonCon(raiz, 'No')!.click();
    expect(cortes).toEqual([]);
    expect(raiz.textContent).not.toContain('¿Cortar a');
    await botonCon(raiz, 'Cortar ahora')!.click();
    await botonCon(raiz, 'Sí, cortar')!.click();
    expect(cortes).toEqual([1]);
  }));

  it('olvidar el equipo del miembro y desconectar el telefono piden la hoja antes de hacer nada', conDom(async () => {
    const hechos: string[] = [];
    const nadaEnMas = { avisos: null, respaldo: null, alNegocio: null, alCerrar: null, alOlvidarTrabajo: null, alConectarOtraVez: null, alDesconectar: null, alInstalar: null };
    const casos = [
      {
        raiz: ena(PT.pantallaMas({ ...nadaEnMas, alOlvidarTrabajo: async () => void hechos.push('equipo') })),
        abrir: 'Olvidar mi equipo en este teléfono', titulo: '¿Olvidar tu equipo en este teléfono?', si: 'Sí, olvidar',
        texto: 'Para volver tendrás que pedir otra invitación.',
      },
      {
        raiz: ena(PT.pantallaMas({ ...nadaEnMas, alDesconectar: async () => void hechos.push('telefono') })),
        abrir: 'Desconectar este teléfono', titulo: '¿Desconectar este teléfono?', si: 'Sí, desconectar',
        texto: 'La llave guardada en el Gestor de contraseñas de Google se borra aparte.',
      },
    ];
    for (const c of casos) {
      await botonCon(c.raiz, c.abrir)!.click();
      expect(buscar(c.raiz, (x) => x.attrs.role === 'alertdialog')!.textContent).toContain(c.titulo);
      expect(buscar(c.raiz, (x) => x.attrs.role === 'alertdialog')!.textContent).toContain(c.texto);
      await botonCon(c.raiz, 'No')!.click();
      expect(buscar(c.raiz, (x) => x.attrs.role === 'alertdialog')).toBeUndefined();
    }
    expect(hechos).toEqual([]);
    for (const c of casos) {
      await botonCon(c.raiz, c.abrir)!.click();
      await botonCon(c.raiz, c.si)!.click();
    }
    expect(hechos).toEqual(['equipo', 'telefono']);
  }));

  it('«Descartar los avisos» pregunta antes', conDom(async () => {
    let descartados = 0;
    const av = ena(PP.seccionAvisos({ avisos: [{ clase: 'ritmo', persona: 'Ana', sistema: 'Panel', hora: new Date().toISOString(), recibido: 1 }], alDescartar: async () => void descartados++ })!);
    const hoja = () => buscar(av, (x) => x.attrs.role === 'alertdialog');
    await botonCon(av, 'Descartar los avisos')!.click();
    expect(descartados).toBe(0);
    expect(hoja()!.textContent).toContain('¿Descartar estos avisos?');
    expect(hoja()!.textContent).toContain('No se pueden volver a ver.');
    await botonCon(av, 'No')!.click();
    expect(hoja()).toBeUndefined();
    expect(descartados).toBe(0);
    await botonCon(av, 'Descartar los avisos')!.click();
    await botonCon(av, 'Sí, descartar')!.click();
    expect(descartados).toBe(1);
  }));

  it('invitar: muestra el enlace y «Compartir» (navigator.share) o, si no hay, «Copiar»', conDom(async () => {
    const enlace = 'https://app.santoysena.app/app/#m=abc';
    const compartidos: unknown[] = [];
    vi.stubGlobal('navigator', { share: async (d: unknown) => void compartidos.push(d) });
    const a = ena(PP.pantallaInvitacion({ nombre: 'Ana', enlace, vence: new Date().toISOString(), alVolver: () => undefined }));
    expect(conClase(a, 'enlace-invitacion').textContent).toBe(enlace);
    expect(botonCon(a, 'Copiar')).toBeUndefined();
    await botonCon(a, 'Compartir')!.click();
    expect(compartidos).toMatchObject([{ url: enlace }]);

    const copiados: string[] = [];
    vi.stubGlobal('navigator', { clipboard: { writeText: async (t: string) => void copiados.push(t) } });
    const b = ena(PP.pantallaInvitacion({ nombre: 'Ana', enlace, vence: new Date().toISOString(), alVolver: () => undefined }));
    expect(botonCon(b, 'Compartir')).toBeUndefined();
    await botonCon(b, 'Copiar')!.click();
    expect(copiados).toEqual([enlace]);
    expect(PN.leerInvitacion({ enlace, vence: 'x' })).toEqual({ enlace, vence: 'x' });
    expect(() => PN.leerInvitacion({ enlace: 'javascript:alert(1)', vence: 'x' })).toThrow();
  }));

  it('sistemas: la nota de salud se ve tal cual y hay probar, ensenar y quitar', conDom(async () => {
    const resumen = PN.leerResumen({
      ...RESUMEN,
      sistemas: [sistemaDe('panel', 'Panel', { entrada: 'persona', salud: { ok: true, hora: '2026-12-17T10:00:00.000Z', nota: 'No se prueba sola: la entrada la hace la persona.' } })],
    })!;
    const raiz = ena(PP.pantallaSistemas({ resumen, mensaje: null, alAgregar: () => undefined, alProbar: async () => undefined, alEnsenar: async () => undefined, alQuitar: async () => undefined, alVolver: () => undefined }));
    expect(raiz.textContent).toContain('No se prueba sola: la entrada la hace la persona.');
    expect(raiz.textContent).not.toMatch(/Bien/);
    for (const b of ['Probar ahora', 'Enseñar la entrada', 'Agregar un sistema']) expect(botonCon(raiz, b)).toBeDefined();
  }));

  it('ensenar la entrada: elige de la lista de campos (texto) y entrega la receta', conDom(async () => {
    const campos = PN.leerCampos({ ok: true, campos: [{ selector: '#u', clase: 'texto', etiqueta: 'Usuario' }, { selector: '#c', clase: 'clave', etiqueta: 'Clave' }, { selector: '#b', clase: 'boton', etiqueta: 'Entrar' }] });
    const sistema = PN.leerResumen(RESUMEN)!.sistemas[0]!;
    const recetas: PN.Receta[] = [];
    const raiz = ena(PP.pantallaEnsenar({ sistema, campos, alElegir: async (r) => void recetas.push(r), alVolver: () => undefined }));
    expect(raiz.textContent).toContain('Usuario · #u');
    conClase(raiz, 'campo-usuario').value = '#u';
    conClase(raiz, 'campo-clave').value = '#c';
    conClase(raiz, 'campo-boton').value = '#b';
    await botonCon(raiz, 'Guardar la entrada')!.click();
    expect(recetas).toEqual([{ usuario: '#u', clave: '#c', boton: '#b', totp: null }]);
    expect(PN.sistemaConReceta(sistema, recetas[0]!)).toMatchObject({ id: 'panel', receta: recetas[0] });
    expect(PN.sistemaConReceta(sistema, recetas[0]!)).not.toHaveProperty('salud');
  }));

  it('ensenar la entrada: usuario, clave y TOTP no pueden ser el mismo campo (se valida antes de enviar)', conDom(async () => {
    const campos = PN.leerCampos({ ok: true, campos: [{ selector: '#u', clase: 'texto', etiqueta: 'Usuario' }, { selector: '#t', clase: 'texto', etiqueta: 'Codigo' }, { selector: '#c', clase: 'clave', etiqueta: 'Clave' }, { selector: '#b', clase: 'boton', etiqueta: 'Entrar' }] });
    const sistema = PN.leerResumen(RESUMEN)!.sistemas[0]!;
    const recetas: PN.Receta[] = [];
    const raiz = ena(PP.pantallaEnsenar({ sistema, campos, alElegir: async (r) => void recetas.push(r), alVolver: () => undefined }));
    conClase(raiz, 'campo-usuario').value = '#u';
    conClase(raiz, 'campo-clave').value = '#c';
    conClase(raiz, 'campo-boton').value = '#b';
    conClase(raiz, 'campo-totp').value = '#u';
    await botonCon(raiz, 'Guardar la entrada')!.click();
    expect(recetas).toEqual([]);
    expect(conClase(raiz, 'alerta').textContent).toContain('tienen que ser campos distintos');
    conClase(raiz, 'campo-totp').value = '#t';
    await botonCon(raiz, 'Guardar la entrada')!.click();
    expect(recetas).toEqual([{ usuario: '#u', clave: '#c', boton: '#b', totp: '#t' }]);
  }));

  it('un formulario a medio escribir se nota (input o change) y deja de notarse al limpiar: la app no lo repinta', conDom(async () => {
    const raiz = new Elemento('div');
    const v = P.vigilarEdicion(raiz as unknown as HTMLElement);
    expect(v.editado()).toBe(false);
    for (const f of raiz.oyentes.input ?? []) f();
    expect(v.editado()).toBe(true);
    v.limpiar();
    expect(v.editado()).toBe(false);
    for (const f of raiz.oyentes.change ?? []) f();
    expect(v.editado()).toBe(true);
  }));

  it('hoy: muestra la jornada vigente y da el permiso con los sistemas elegidos', conDom(async () => {
    const resumen = PN.leerResumen({ ...RESUMEN, sistemas: [sistemaDe('panel', 'Panel'), sistemaDe('tienda', 'Tienda')], jornada: ['panel'] })!;
    const dados: string[][] = [];
    const raiz = ena(PP.pantallaHoy({ resumen, mensaje: null, alDar: async (ids) => void dados.push(ids), alVolver: () => undefined }));
    expect(conClase(raiz, 'permiso-hoy').textContent).toBe('Panel');
    const marcas = todos(raiz).filter((e) => e.tag === 'input' && e.attrs.type === 'checkbox');
    expect(marcas.map((m) => m.checked)).toEqual([true, false]);
    marcas[1]!.checked = true;
    await botonCon(raiz, 'Dar el permiso de hoy')!.click();
    expect(dados).toEqual([['panel', 'tienda']]);
  }));

  it('persona: devolver el acceso solo aparece si esta cortada; cambiar valida el horario', conDom(async () => {
    const resumen = PN.leerResumen({ ...RESUMEN, personas: [{ ...RESUMEN.personas[0], cortada: true }] })!;
    const cambios: unknown[] = [];
    const pedir = (p: PN.PersonaVista) =>
      ena(PP.pantallaPersona({ p, sistemas: resumen.sistemas, alGuardar: async (c) => void cambios.push(c), alCortar: async () => undefined, alQuitar: async () => undefined, alVolver: () => undefined }));
    const cortada = pedir(resumen.personas[0]!);
    expect(botonCon(cortada, 'Devolver el acceso')).toBeDefined();
    expect(botonCon(cortada, 'Cortar ahora')).toBeUndefined();
    const viva = pedir({ ...resumen.personas[0]!, cortada: false });
    expect(botonCon(viva, 'Cortar ahora')).toBeDefined();
    conClase(viva, 'marca-horario').checked = true;
    await botonCon(viva, 'Guardar los cambios')!.click();
    expect(cambios).toEqual([]);
    expect(conClase(viva, 'alerta').textContent).toContain('Elige los días');
    todos(viva).filter((e) => e.attrs.class === 'marca-dia')[1]!.checked = true;
    conClase(viva, 'campo-desde').value = '08:00';
    conClase(viva, 'campo-hasta').value = '18:00';
    conClase(viva, 'campo-duracion').value = '90';
    await botonCon(viva, 'Guardar los cambios')!.click();
    expect(cambios).toEqual([{ sistemas: ['panel'], horario: { dias: [1], desde: '08:00', hasta: '18:00' }, maxMinutos: 90 }]);
    expect(PN.detalleCambiarPersona(resumen.personas[0]!, { maxMinutos: 60 })).toEqual({
      accion: 'cambiar', id: 'AAAAAAAAAAA', nombre: 'Ana', sistemas: ['panel'], horario: null, maxMinutos: 60,
    });
  }));

  it('el detalle de una solicitud que no se entiende no tiene boton de aprobar; una que si, lo tiene', conDom(async () => {
    const pendiente = (s: Solicitud) => ({ id: b64u(s.id), canonica: new Uint8Array(), solicitud: s, recibida: Date.now() });
    const detalle = (s: Solicitud) => ena(P.pantallaDetalle({ p: pendiente(s), ahora: Date.now(), respuesta: 'ninguna', alAprobar: async () => undefined, alRechazar: async () => undefined, alQuitar: async () => undefined, alVolver: () => undefined }));
    const mala = detalle(solicitudDe('jornada', { sistemas: ['panel'], extra: 1 }));
    expect(mala.textContent).toContain('Solicitud que este teléfono no entiende');
    expect(botonCon(mala, 'Aprobar con mi huella')).toBeUndefined();
    expect(botonCon(mala, 'No fui yo')).toBeDefined();
    const buena = detalle(solicitudDe('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '123456' }));
    expect(buena.textContent).toContain('Aprueba solo si te dijo este mismo código.');
    expect(botonCon(buena, 'Aprobar con mi huella')).toBeDefined();
  }));

  it('«Mi negocio» ofrece el panel y los avisos de la puerta', conDom(async () => {
    const ir: string[] = [];
    const panel = ena(PT.pantallaNegocio({ avisos: null, alIr: (d) => ir.push(d) }));
    for (const b of ['Equipo', 'Sistemas', 'Hoy', 'Registro']) await botonCon(panel, b)!.click();
    expect(ir).toEqual(['equipo', 'sistemas', 'hoy', 'registro']);
    expect(PP.seccionAvisos({ avisos: [], alDescartar: async () => undefined })).toBeNull();
    const av = ena(PP.seccionAvisos({ avisos: [{ clase: 'clave-cambiada', persona: null, sistema: 'Panel', hora: new Date().toISOString(), recibido: 1 }], alDescartar: async () => undefined })!);
    expect(av.textContent).toContain('La clave de «Panel» ya no funciona');
  }));
});

describe('arreglos de la entrada del miembro (revision de la Task 13)', () => {
  const p = { opciones: [11, 22, 33], vence: 10_000 } as never;

  it('una huella cancelada o fallida deja reintentar mientras la entrada no venza; lo demas, no', () => {
    expect(sePuedeReintentar(new ErrorPasskey('cancelada', 'No se completó la huella.'), p, 5_000)).toBe(true);
    expect(sePuedeReintentar(new ErrorPasskey('cancelada', 'No se completó la huella.'), p, 10_000)).toBe(false);
    expect(sePuedeReintentar(new Error('otra cosa'), p, 5_000)).toBe(false);
  });

  it('al tocar un numero, los tres botones se deshabilitan hasta que termine y no se puede tocar otro', conDom(async () => {
    let soltar!: () => void;
    const elegidos: number[] = [];
    const raiz = ena(M.pantallaEntrada({
      p: { persona: 'Ana', sistema: 'Panel', idSistema: 'panel', desde: 'Caracas', creada: 0, vence: 10_000, opciones: [11, 22, 33] },
      alElegir: (n) => {
        elegidos.push(n);
        return new Promise<void>((ok) => (soltar = ok));
      },
      alVolver: () => undefined,
    }));
    const numeros = [11, 22, 33].map((n) => botonCon(raiz, String(n))!);
    const primero = numeros[0]!.click();
    expect(numeros.map((b) => b.disabled)).toEqual([true, true, true]);
    await numeros[1]!.click();
    expect(elegidos).toEqual([11]);
    soltar();
    await primero;
    expect(numeros.map((b) => b.disabled)).toEqual([false, false, false]);
    expect(buscar(raiz, (e) => e.tag === 'button' && e.textContent === '22')).toBeDefined();
  }));
});
