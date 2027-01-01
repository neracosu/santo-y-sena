// El inicio: primero lo que espera respuesta, un solo boton destacado y lo que corta pregunta antes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { olvidarHojas } from '../src/dom.js';
import type { Espera } from '../src/inicio.js';
import { hora } from '../src/logica.js';
import { pantallaInicio, type DatosInicio } from '../src/pantallas-inicio.js';
import { botonCon, buscar, documentoFalso, Elemento, todos } from './dom-falso.js';

beforeEach(() => {
  vi.stubGlobal('document', documentoFalso);
  olvidarHojas();
});
afterEach(() => void vi.unstubAllGlobals());

const inicio = (d: Partial<DatosInicio> = {}): Elemento =>
  pantallaInicio({
    conectado: true, esperas: [], estado: null, generadas: [], trabajo: null,
    alAbrir: () => undefined, alQuitar: async () => undefined, alCerrar: async () => undefined,
    alVerGenerada: () => undefined, alEnviar: () => undefined, alConectar: null,
    ...d,
  }) as unknown as Elemento;

const viva = (id: string): Espera => ({ t: 'solicitud', id, titulo: `Abrir ${id}`, linea: 'vence', viva: true });
const vencida: Espera = { t: 'solicitud', id: 'v', titulo: 'Abrir v', linea: 'venció', viva: false };
const abierta = { desbloqueada: true, permisos: [], recibido: 0 };
const cerrada = { desbloqueada: false, permisos: [], recibido: 0 };

const titulo = (r: Elemento): string => buscar(r, (x) => x.tag === 'h1')!.textContent;
const destacados = (r: Elemento): string[] => todos(r).filter((x) => x.tag === 'button' && x.attrs.class === 'btn').map((x) => x.textContent);
const hoja = (r: Elemento) => buscar(r, (x) => x.attrs.role === 'alertdialog');

/** un toque no llama a nada y abre la hoja; «No» la quita; «Si» llama una sola vez */
async function pideHoja(r: Elemento, hechos: unknown[], o: { abrir: string; titulo: string; texto: string; si: string; no: string; hecho: unknown }): Promise<void> {
  await botonCon(r, o.abrir)!.click();
  expect(hechos).toEqual([]);
  expect(hoja(r)!.textContent).toContain(o.titulo);
  expect(hoja(r)!.textContent).toContain(o.texto);
  await botonCon(r, o.no)!.click();
  expect(hoja(r)).toBeUndefined();
  expect(hechos).toEqual([]);
  await botonCon(r, o.abrir)!.click();
  await botonCon(r, o.si)!.click();
  expect(hechos).toEqual([o.hecho]);
  expect(hoja(r)).toBeUndefined();
}

describe('lo que espera', () => {
  it('con una solicitud: el titulo cuenta y la tarjeta trae su boton', async () => {
    const abiertas: Espera[] = [];
    const r = inicio({ esperas: [viva('a')], alAbrir: (e) => void abiertas.push(e) });
    expect(titulo(r)).toBe('Te esperan (1)');
    expect(r.textContent).toContain('Abrir a');
    await botonCon(r, 'Revisar y aprobar')!.click();
    expect(abiertas).toEqual([viva('a')]);
  });

  it('solo un boton destacado', async () => {
    const abiertas: Espera[] = [];
    const muchas = Array.from({ length: 20 }, (_, i) => viva(`s${i}`));
    const r = inicio({ esperas: muchas, trabajo: { dominio: 'd', alEntrar: async () => undefined }, alAbrir: (e) => void abiertas.push(e) });
    const b = todos(r).filter((x) => x.tag === 'button' && x.attrs.class === 'btn');
    expect(b).toHaveLength(1);
    await b[0]!.click();
    expect(abiertas).toEqual([muchas[0]]);
  });

  it('enlace, respaldo y altas: cada tarjeta con su boton', () => {
    const r = inicio({
      esperas: [
        { t: 'enlace', id: 'e', titulo: 'Alguien abrió tu enlace', linea: 'Sin mensaje' },
        { t: 'respaldo', id: 'r', titulo: 'Un enlace de Ana espera aprobación', linea: 'x' },
        { t: 'altas', n: 2 },
      ],
    });
    expect(titulo(r)).toBe('Te esperan (3)');
    expect(r.textContent).toContain('2 personas quieren entrar a tu grupo');
    expect(destacados(r)).toEqual(['Revisar y aprobar']);
    expect(botonCon(r, 'Revisar')!.attrs.class).toBe('btn btn-b');
    expect(inicio({ esperas: [{ t: 'altas', n: 1 }] }).textContent).toContain('1 persona quiere entrar a tu grupo');
  });

  it('una solicitud vencida solo se ve, y no se lleva el destacado', () => {
    const r = inicio({ esperas: [vencida] });
    expect(botonCon(r, 'Ver')!.attrs.class).toBe('btn btn-b');
    expect(destacados(r)).toEqual(['Enviar una clave']);
  });
});

describe('las vencidas no cuentan', () => {
  it('la tarjeta vencida se ve atenuada y la viva no', () => {
    const r = inicio({ esperas: [viva('a'), vencida] });
    const clases = todos(r).filter((x) => (x.attrs.class ?? '').split(' ').includes('espera')).map((x) => x.attrs.class);
    expect(clases).toEqual(['espera', 'espera vencida']);
  });

  it('con solo una vencida no se dice que no hay nada esperando', () => {
    expect(inicio({ esperas: [vencida] }).textContent).not.toContain('No hay nada esperando');
  });

  it('una viva y una vencida: Te esperan (1)', () => {
    const r = inicio({ esperas: [viva('a'), vencida] });
    expect(titulo(r)).toBe('Te esperan (1)');
    expect(botonCon(r, 'Ver')).toBeDefined();
  });

  it('solo una vencida: el titulo de sin nada y la tarjeta sigue con su «Ver»', () => {
    for (const [d, h1] of [
      [{ conectado: true }, 'Inicio'],
      [{ conectado: false }, '¿Qué quieres hacer?'],
    ] as const) {
      const r = inicio({ ...d, esperas: [vencida] });
      expect(titulo(r)).toBe(h1);
      expect(r.textContent).toContain('Abrir v');
      expect(botonCon(r, 'Ver')).toBeDefined();
    }
  });
});

describe('sin nada esperando', () => {
  it('sin nada y sin conectar pregunta que quieres hacer', async () => {
    const hechos: string[] = [];
    const r = inicio({ conectado: false, alEnviar: () => void hechos.push('enviar'), alConectar: () => void hechos.push('conectar') });
    expect(titulo(r)).toBe('¿Qué quieres hacer?');
    expect(r.textContent).not.toContain('La bóveda');
    expect(destacados(r)).toEqual(['Enviar una clave']);
    await botonCon(r, 'Enviar una clave')!.click();
    await botonCon(r, 'Conectar este teléfono')!.click();
    expect(hechos).toEqual(['enviar', 'conectar']);
  });

  it('sin nada y conectado dice que no hay nada esperando', () => {
    const r = inicio();
    expect(titulo(r)).toBe('Inicio');
    expect(r.textContent).toContain('No hay nada esperando. Cuando alguien pida algo, te avisamos aquí.');
    expect(botonCon(r, 'Conectar este teléfono')).toBeUndefined();
  });
});

describe('la boveda', () => {
  it('Cerrar la boveda: esta si esta abierta o no se sabe, y no esta si esta cerrada', () => {
    const si = inicio({ estado: abierta });
    expect(si.textContent).toContain('La bóveda está abierta');
    expect(si.textContent).toContain('Actualizado a las ');
    expect(botonCon(si, 'Cerrar la bóveda')).toBeDefined();
    const nose = inicio({ estado: null });
    expect(nose.textContent).toContain('Todavía no sabemos si la bóveda está abierta o cerrada.');
    expect(nose.textContent).not.toContain('Actualizado');
    expect(botonCon(nose, 'Cerrar la bóveda')).toBeDefined();
    const no = inicio({ estado: cerrada });
    expect(no.textContent).toContain('La bóveda está cerrada');
    expect(botonCon(no, 'Cerrar la bóveda')).toBeUndefined();
  });

  it('Cerrar la boveda pregunta antes', async () => {
    const hechos: unknown[] = [];
    await pideHoja(inicio({ estado: abierta, alCerrar: async () => void hechos.push('cerrar') }), hechos, {
      abrir: 'Cerrar la bóveda', titulo: '¿Cerrar la bóveda?',
      texto: 'Se corta lo que esté usando una clave ahora. Para abrirla hará falta aprobar de nuevo.',
      si: 'Sí, cerrar', no: 'No, dejarla abierta', hecho: 'cerrar',
    });
  });

  it('un permiso con vencimiento dice hasta que hora', () => {
    const vence = '2026-12-31T18:30:00.000Z';
    const r = inicio({ estado: { ...abierta, permisos: [{ alias: 'correo', vence }] } });
    expect(r.textContent).toContain(`Hasta las ${hora(Date.parse(vence))}`);
    expect(r.textContent).not.toContain('Hasta que la bóveda se cierre');
  });

  it('Abierto ahora solo aparece con permisos, y su «Quitar» pregunta con el nombre', async () => {
    expect(inicio({ estado: abierta }).textContent).not.toContain('Abierto ahora');
    const hechos: unknown[] = [];
    const r = inicio({
      estado: { ...abierta, permisos: [{ alias: 'correo', vence: null }] },
      alQuitar: async (a) => void hechos.push(`quitar ${a}`),
    });
    expect(r.textContent).toContain('Abierto ahora');
    expect(r.textContent).toContain('Hasta que la bóveda se cierre');
    // btn-chico mide 40 px: aqui el minimo es 48
    expect(botonCon(r, 'Quitar')!.attrs.class).toBe('btn btn-r btn-fila');
    await pideHoja(r, hechos, {
      abrir: 'Quitar', titulo: '¿Quitar el permiso de «correo»?', texto: 'Lo que la esté usando deja de poder hacerlo.',
      si: 'Sí, quitar', no: 'No', hecho: 'quitar correo',
    });
  });
});

describe('claves nuevas y trabajo', () => {
  it('la clave nueva se llama Clave nueva', async () => {
    const vistas: string[] = [];
    const r = inicio({ generadas: [{ id: 'g1', recibida: 0 }], alVerGenerada: (id) => void vistas.push(id) });
    expect(r.textContent).toContain('Claves nuevas para ti');
    expect(r.textContent).toContain('Clave nueva');
    expect(r.textContent).toContain('mostrarla pide tu huella');
    expect(botonCon(r, 'Ver')!.attrs.class).toBe('btn btn-b');
    await botonCon(r, 'Ver')!.click();
    expect(vistas).toEqual(['g1']);
  });

  it('si entrar falla, el error se ve', async () => {
    const r = inicio({ conectado: false, trabajo: { dominio: 'd', alEntrar: async () => { throw new Error('La puerta no responde.'); } } });
    const err = buscar(r, (x) => x.attrs.role === 'alert')!;
    expect(err.hidden).toBe(true);
    await botonCon(r, 'Entrar desde este teléfono')!.click();
    expect(err.hidden).toBe(false);
    expect(err.textContent).toBe('La puerta no responde.');
  });

  it('miembro sin conectar: Mi trabajo, y Entrar desde este telefono es el destacado', async () => {
    const hechos: string[] = [];
    const r = inicio({ conectado: false, trabajo: { dominio: 'puerta.ejemplo', alEntrar: async () => void hechos.push('entrar') } });
    expect(titulo(r)).toBe('Inicio');
    expect(r.textContent).toContain('Mi trabajo');
    expect(r.textContent).toContain('Para entrar desde una computadora, abre puerta.ejemplo y escanea el código.');
    expect(r.textContent).toContain('No hay nada esperando.');
    expect(destacados(r)).toEqual(['Entrar desde este teléfono']);
    await botonCon(r, 'Entrar desde este teléfono')!.click();
    expect(hechos).toEqual(['entrar']);
  });

  it('un dueno conectado que ademas es miembro destaca Enviar una clave', () => {
    const r = inicio({ trabajo: { dominio: 'd', alEntrar: async () => undefined } });
    expect(destacados(r)).toEqual(['Enviar una clave']);
  });
});

describe('avisos del negocio', () => {
  const NADA = 'No hay nada esperando';
  const avisos = (n: number, alVer: () => void = () => undefined) => ({ avisosNegocio: { n, alVer } });

  it('una linea con su «Ver», que no es el destacado', async () => {
    const vistos = vi.fn();
    const r = inicio(avisos(1, vistos));
    expect(r.textContent).toContain('Hay 1 aviso de tu negocio');
    expect(botonCon(r, 'Ver')!.attrs.class).toBe('btn btn-b');
    expect(destacados(r)).toEqual(['Enviar una clave']);
    await botonCon(r, 'Ver')!.click();
    expect(vistos).toHaveBeenCalledTimes(1);
    expect(inicio(avisos(2)).textContent).toContain('Hay 2 avisos de tu negocio');
  });

  it('no cuenta en «Te esperan», y solos quitan el «No hay nada esperando»', () => {
    const solo = inicio(avisos(2));
    expect(titulo(solo)).toBe('Inicio');
    expect(solo.textContent).not.toContain(NADA);
    const con = inicio({ ...avisos(2), esperas: [viva('a')] });
    expect(titulo(con)).toBe('Te esperan (1)');
    expect(destacados(con)).toEqual(['Revisar y aprobar']);
  });

  it('sin avisos no hay linea', () => {
    for (const r of [inicio(), inicio({ avisosNegocio: null })]) {
      expect(r.textContent).not.toContain('de tu negocio');
      expect(r.textContent).toContain(NADA);
    }
  });
});

describe('el mensaje de un aviso tocado', () => {
  const MENSAJE = 'No hay ninguna solicitud esperando.';

  it('va fijo bajo el titulo y quita el «No hay nada esperando»', () => {
    const r = inicio({ mensaje: MENSAJE });
    const hijos = (r.children as unknown as Elemento[]);
    expect(hijos[0]!.tag).toBe('h1');
    expect(hijos[1]!.tag).toBe('p');
    expect(hijos[1]!.attrs.class).toBe('aviso');
    expect(hijos[1]!.textContent).toBe(MENSAJE);
    expect(r.textContent).not.toContain('No hay nada esperando');
  });

  it('sin mensaje no hay parrafo de aviso', () => {
    expect(buscar(inicio({ mensaje: null }), (x) => x.attrs.class === 'aviso')).toBeUndefined();
  });

  it('con una solicitud viva no se dice: la contradiria', () => {
    const r = inicio({ mensaje: MENSAJE, esperas: [viva('a')] });
    expect(r.textContent).not.toContain(MENSAJE);
  });

  it('con una vencida a la vista si se dice', () => {
    expect(inicio({ mensaje: MENSAJE, esperas: [vencida] }).textContent).toContain(MENSAJE);
  });
});
