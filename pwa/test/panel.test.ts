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
import { ErrorTelefono, ESPERA_PANEL_MS, MENSAJE_SIN_RESPUESTA } from '../src/telefono.js';
import { ErrorPasskey } from '../src/passkey.js';
import { AlmacenEspia, emparejados, levantarRelevo, panelDelAgente, vacio } from './ayuda-tel.js';
import { botonCon, buscar, conClase, documentoFalso, Elemento, todos } from './dom-falso.js';

let base = '';
let cerrar: () => Promise<void>;
beforeAll(async () => {
  ({ base, cerrar } = await levantarRelevo());
});
afterAll(async () => {
  await cerrar();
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

describe('pedirPanel contra el relevo real y un agente simulado', () => {
  it('firma con la llave de lectura, sella para el agente y devuelve los datos del r-panel con su ts', async () => {
    const { agente, tel, j, cred } = await emparejados(base);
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
    const { agente, tel, j } = await emparejados(base);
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
    const { agente, tel, j } = await emparejados(base);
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
    const { tel } = await emparejados(base, { esperaPanelMs: 300 });
    const t0 = Date.now();
    await expect(tel.pedirPanel('resumen')).rejects.toThrow('El servidor no respondió');
    expect(Date.now() - t0).toBeLessThan(6000);
  });

  it('dos pedidos a la vez salen con ts crecientes y cada uno recibe lo suyo', async () => {
    const { agente, tel, j } = await emparejados(base);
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

  it('un cuerpo con «op» propio o demasiado grande se rechaza antes de sellar', async () => {
    const { tel, agente } = await emparejados(base);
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
    const { agente, tel, j } = await emparejados(base, { fetch: espia, almacen });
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
  it('el push dice «Hay un aviso de la puerta» y no pisa a una solicitud', () => {
    expect(textoAviso('{"t":"aviso"}')).toBe('Hay un aviso de la puerta');
    expect(textoAviso('{"t":"hay-algo"}')).toBe('Hay algo que aprobar');
    expect(textoAviso('{"t":"generada"}')).toBe('Llegó una clave generada');
    expect(etiquetaAviso('{"t":"aviso"}')).toBe('santo-aviso');
    expect(etiquetaAviso('{"t":"hay-algo"}')).toBe('santo-aprobar');
    expect(etiquetaAviso(null)).toBe('santo-aprobar');
  });

  it('un aviso del agente se guarda y se muestra; uno sellado por otra clave o mal formado se descarta', async () => {
    const { agente, tel, j } = await emparejados(base);
    const ag = panelDelAgente(agente, j);
    const otro = await hpkeNuevo();
    const hora = new Date().toISOString();
    await ag.aviso({ t: 'aviso', clase: 'ritmo', persona: 'Ana', sistema: 'Panel', hora }, otro.par);
    await ag.aviso({ t: 'aviso', clase: 'inventada', persona: null, sistema: null, hora });
    await ag.aviso({ t: 'aviso', clase: 'salud', persona: null, sistema: 'Panel', hora, extra: 1 });
    expect(await tel.recibir(0)).toEqual([]);
    await ag.aviso({ t: 'aviso', clase: 'ritmo', persona: 'Ana\u202E', sistema: 'Panel', hora });
    expect(await tel.recibir(0)).toEqual([{ t: 'aviso' }]);
    const [a] = await tel.avisosPuerta();
    expect(a).toMatchObject({ clase: 'ritmo', persona: 'Ana\u202E', sistema: 'Panel', hora });
    expect(PN.textoDeAviso(a!)).toBe('Ana\uFFFD va demasiado rápido en «Panel». La puerta lo frenó.');
    await tel.descartarAvisosPuerta();
    expect(await tel.avisosPuerta()).toEqual([]);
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

  it('jornada lista los sistemas; ruta-web dice abrir o descargar', () => {
    const j = textoSolicitud(solicitudDe('jornada', { sistemas: ['panel', 'tienda'] }));
    expect(j.titulo).toBe('Permiso de hoy para la puerta');
    expect(j.lineas).toEqual([['Sistema', 'panel'], ['Sistema', 'tienda']]);
    const r = { persona: 'Ana\u202E', idPersona: 'AAAAAAAAAAA', sistema: 'Panel', idSistema: 'panel', metodo: 'POST', ruta: '/cpsess1/borrar', clase: 'sensible' };
    expect(textoSolicitud(solicitudDe('ruta-web', r))).toMatchObject({ titulo: 'Ana\uFFFD quiere abrir en Panel', lineas: [['Método', 'POST'], ['Ruta', '/cpsess1/borrar']] });
    expect(textoSolicitud(solicitudDe('ruta-web', { ...r, clase: 'descarga', metodo: 'GET' })).titulo).toBe('Ana\uFFFD quiere descargar en Panel');
  });

  it('sistema guardar y quitar muestran lo que se aplica, con los textos neutralizados', () => {
    const s = sistemaDe('panel', 'Pa\u202Enel', { receta: { usuario: '#u', clave: '#c', boton: '#b', totp: null }, salud: undefined });
    delete (s as Record<string, unknown>).salud;
    const g = textoSolicitud(solicitudDe('sistema', { accion: 'guardar', sistema: s }));
    expect(g.entendida).toBe(true);
    expect(g.titulo).toBe('Guardar el sistema «Pa\uFFFDnel»');
    expect(g.lineas).toContainEqual(['Dirección', 'https://panel.ejemplo.test/login']);
    expect(g.lineas).toContainEqual(['Credencial', 'web-panel']);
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
      titulo: 'Abrir la bóveda y dar el permiso de hoy para la puerta',
      lineas: [['Permiso de hoy', 'panel']],
      entendida: true,
    });
    expect(textoSolicitud(solicitudDe('desbloquear', {}))).toMatchObject({ titulo: 'Abrir la bóveda', entendida: true });
    expect(textoSolicitud(solicitudDe('desbloquear', { jornada: 'todo' })).entendida).toBe(false);
  });

  it('el telefono no aprueba lo que no entiende (ni pide la huella); lo que si entiende, lo aprueba', async () => {
    const { agente, tel, j, cred } = await emparejados(base);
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

  it('el registro: ultimas 50 filas, todo como texto neutralizado, con las dos formas de respuesta', () => {
    const fila = (i: number) => ({ t: '2026-12-17T10:00:00.000Z', persona: `Ana\u202E${i}`, sistema: 'Panel', metodo: 'GET', ruta: '/a', estado: 200, evento: i === 0 ? 'entrada' : undefined, motivo: 'ok' });
    const filas = Array.from({ length: 80 }, (_, i) => fila(i));
    const a = PN.leerRegistro({ filas });
    const b = PN.leerRegistro(filas);
    expect(a).toHaveLength(50);
    expect(b).toEqual(a);
    expect(a[0]!.persona).toBe('Ana\uFFFD0');
    expect(a[0]!.detalle).toBe('entrada · GET · /a · 200 · ok');
    expect(() => PN.leerRegistro('nada')).toThrow('no entiende');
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
    await expect(PN.agregarSistema(tel, { ...FORM }, [])).rejects.toThrow('La clave quedó guardada, pero el sistema no se creó: Rechazaste');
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
    const reg = ena(PP.pantallaRegistro({ resumen, mensaje: null, filas: PN.leerRegistro([{ t: 1, persona: feo, ruta: feo }]), persona: '', sistema: '', alFiltrar: async () => undefined, alVolver: () => undefined }));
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
    expect(cortes).toEqual(['AAAAAAAAAAA']);
    expect(botonCon(raiz, 'Invitar a alguien')).toBeUndefined();
  }));

  it('invitar: muestra el enlace y «Compartir» (navigator.share) o, si no hay, «Copiar»', conDom(async () => {
    const enlace = 'https://santoysena.app/app/#m=abc';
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
    const detalle = (s: Solicitud) => ena(P.pantallaDetalle({ p: pendiente(s), ahora: Date.now(), alAprobar: async () => undefined, alRechazar: async () => undefined, alVolver: () => undefined }));
    const mala = detalle(solicitudDe('jornada', { sistemas: ['panel'], extra: 1 }));
    expect(mala.textContent).toContain('Solicitud que este teléfono no entiende');
    expect(botonCon(mala, 'Aprobar con mi huella')).toBeUndefined();
    expect(botonCon(mala, 'Rechazar')).toBeDefined();
    const buena = detalle(solicitudDe('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '123456' }));
    expect(buena.textContent).toContain('Aprueba solo si Ana te dijo este mismo código.');
    expect(botonCon(buena, 'Aprobar con mi huella')).toBeDefined();
  }));

  it('el inicio ofrece el panel y los avisos de la puerta', conDom(async () => {
    const ir: string[] = [];
    const panel = ena(PP.seccionPanel({ alIr: (d) => ir.push(d) }));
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
