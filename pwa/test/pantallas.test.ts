// Pantallas del telefono: lo que corta o borra pregunta antes (conHoja).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Solicitud } from '@santo-y-sena/nucleo/aprobacion-local';
import {
  FRASE_FIJA, FRASE_FIJA_OTRA, resultadoAprobar, resultadoRechazar, siApruebas, TEXTO_NO_APROBAR, TEXTO_NO_FUI_YO, textoCuando,
} from '../src/aprobar.js';
import { olvidarHojas } from '../src/dom.js';
import { AVISO_ORIGEN, textoQuien, textoSolicitud } from '../src/logica.js';
import * as P from '../src/pantallas.js';
import { TEXTO_ES_INVITACION } from '../src/pantallas-recibir.js';
import { botonCon, buscar, conClase, documentoFalso, Elemento, todos } from './dom-falso.js';

beforeEach(() => {
  vi.stubGlobal('document', documentoFalso);
  olvidarHojas();
});
afterEach(() => void vi.unstubAllGlobals());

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

describe('conectar este telefono', () => {
  it('lleva «‹ Volver»', async () => {
    const hechos: string[] = [];
    const p = P.pantallaSinEnlace(() => void hechos.push('volver')) as unknown as Elemento;
    await botonCon(p, '‹ Volver')!.click();
    expect(hechos).toEqual(['volver']);
    expect(p.textContent).toContain('Este teléfono todavía no está emparejado');
  });
});

describe('clave nueva', () => {
  it('la pantalla de la clave lleva la etiqueta «Clave nueva»', () => {
    const p = P.pantallaGenerada({ alMostrar: async () => 'x', alOlvidar: async () => undefined, alVolver: () => undefined }) as unknown as Elemento;
    expect(buscar(p, (x) => x.attrs.class === 'eti')!.textContent).toBe('Clave nueva');
  });

  it('«Borrarla de este teléfono» pregunta antes', async () => {
    const hechos: unknown[] = [];
    const p = P.pantallaGenerada({ alMostrar: async () => 'x', alOlvidar: async () => void hechos.push('borrar'), alVolver: () => undefined }) as unknown as Elemento;
    await pideHoja(p, hechos, {
      abrir: 'Borrarla de este teléfono', titulo: '¿Borrar esta clave del teléfono?',
      texto: 'No se puede volver a ver. Cópiala antes si la necesitas.', si: 'Sí, borrar', no: 'No', hecho: 'borrar',
    });
  });
});

describe('los textos que mandan a una pantalla', () => {
  it('la invitacion pegada por error manda a «Más», donde se pega', () => {
    expect(TEXTO_ES_INVITACION).toContain('entra en «Más», toca «Crear un equipo o unirme a uno» y pégala en «La invitación».');
    expect(TEXTO_ES_INVITACION).not.toContain('«Equipo»');
  });
});

describe('emparejado', () => {
  it('el boton para seguir dice «Ir al inicio»', async () => {
    let siguio = 0;
    const p = P.pantallaEmparejado({ avisos: false, alAvisos: async () => undefined, alSeguir: () => void siguio++ }) as unknown as Elemento;
    await botonCon(p, 'Ir al inicio')!.click();
    expect(siguio).toBe(1);
  });
});

// ---------- detalle y resultado ----------

const AHORA = 1_700_000_100_000;
const CREADA = AHORA - 60_000;
const sol = (tipo: Solicitud['tipo'], detalle: object, vence = CREADA + 300_000): Solicitud => ({
  id: new Uint8Array(16), tipo, detalle: JSON.stringify(detalle), quien: 'cli@equipo',
  pkEfimera: new Uint8Array(0), creada: CREADA, vence,
});
const ID = 'AAAAAAAAAAA';
const uso = sol('uso', { alias: 'x', tipo: 'mysql', destino: 'd' });
const confirmar = sol('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '123456' });

function detalle(s: Solicitud, hechos: string[] = []): Elemento {
  return P.pantallaDetalle({
    p: { id: 'i', canonica: new Uint8Array(), solicitud: s, recibida: AHORA },
    ahora: AHORA,
    alAprobar: async () => void hechos.push('aprobar'),
    alRechazar: async () => void hechos.push('rechazar'),
    alQuitar: async () => void hechos.push('quitar'),
    alVolver: () => void hechos.push('volver'),
  }) as unknown as Elemento;
}

const deTag = (r: Elemento, tag: string): Elemento[] => todos(r).filter((x) => x.tag === tag);
const filasDe = (dl: Elemento): Array<[string, string]> => dl.children.map((d) => [d.children[0]!.textContent, d.children[1]!.textContent]);
const botones = (r: Elemento): Array<[string, string]> => deTag(r, 'button').map((b) => [b.textContent, b.attrs.class ?? '']);
const conTexto = (r: Elemento, tag: string, t: string): Elemento | undefined => buscar(r, (x) => x.tag === tag && x.textContent === t);

describe('detalle de una solicitud viva', () => {
  it('dice quien lo pide, cuando y que pasa, en ese orden, y el aviso de origen debajo', async () => {
    const hechos: string[] = [];
    const r = detalle(uso, hechos);
    await botonCon(r, '‹ Volver')!.click();
    expect(hechos).toEqual(['volver']);
    expect(deTag(r, 'h1')[0]!.textContent).toBe(textoSolicitud(uso).titulo);
    const dl = deTag(r, 'dl')[0]!;
    expect(dl.attrs.class!.split(' ')).toContain('filas');
    expect(filasDe(dl)).toEqual([
      ['Quién lo pide', textoQuien(uso.quien)],
      ['Cuándo', textoCuando(uso, AHORA)],
      ['Si apruebas', siApruebas(uso)],
    ]);
    const nota = conTexto(r, 'p', AVISO_ORIGEN)!;
    expect(nota.attrs.class).toBe('nota');
    expect(r.children.indexOf(nota)).toBe(r.children.indexOf(dl) + 1);
    expect(r.textContent).toContain(FRASE_FIJA);
    expect(r.textContent).not.toContain('Origen');
    expect(r.textContent).not.toContain('Rechazar');
    expect(buscar(r, (x) => x.attrs.class === 'eti')).toBeUndefined();
  });

  it('un solo boton destacado, y «No fui yo» aparte, al primer toque y sin hoja', async () => {
    const hechos: string[] = [];
    const r = detalle(uso, hechos);
    expect(botones(r).filter(([, c]) => c === 'btn')).toEqual([['Aprobar con mi huella', 'btn']]);
    const aparte = conClase(r, 'aparte');
    expect(botones(aparte)).toEqual([[TEXTO_NO_FUI_YO, 'btn btn-b']]);
    await botonCon(r, TEXTO_NO_FUI_YO)!.click();
    expect(hoja(r)).toBeUndefined();
    expect(hechos).toEqual(['rechazar']);
    await botonCon(r, 'Aprobar con mi huella')!.click();
    expect(hechos).toEqual(['rechazar', 'aprobar']);
  });

  it('lo que pide otra persona: «No aprobar» y su frase', () => {
    const r = detalle(confirmar);
    expect(botonCon(r, TEXTO_NO_APROBAR)).toBeDefined();
    expect(botonCon(r, TEXTO_NO_FUI_YO)).toBeUndefined();
    expect(r.textContent).toContain(FRASE_FIJA_OTRA);
  });

  it('la nota de la solicitud se muestra si dice algo nuevo', () => {
    const reemplaza = sol('agregar', { alias: 'x', tipo: 'mysql', destino: 'd', reemplaza: true });
    expect(detalle(reemplaza).textContent).toContain(textoSolicitud(reemplaza).nota!);
  });

  // ocultas porque «Si apruebas» ya lo dice. El texto va fijado: si una nota cambia o crece, hay que decidir otra vez
  const ruta = (clase: string) =>
    sol('ruta-web', { persona: 'Ana', idPersona: ID, sistema: 'Panel', idSistema: 'panel', metodo: 'GET', ruta: '/a', clase });
  const NOTA_RUTA = 'Si apruebas, esa ruta queda abierta para esa persona durante 10 minutos.';
  it.each([
    ['persona confirmar', confirmar, 'Aprueba solo si Ana te dijo este mismo código.'],
    ['persona quitar', sol('persona', { accion: 'quitar', id: ID, nombre: 'Ana' }), 'Pierde el acceso a todos los sistemas.'],
    ['persona cambiar', sol('persona', { accion: 'cambiar', id: ID, nombre: 'Ana', sistemas: [], horario: null, maxMinutos: null }),
      'Si esta persona estaba cortada, al aprobar recupera el acceso.'],
    ['jornada', sol('jornada', { sistemas: ['panel'] }), 'La puerta podrá pedir la clave de estos sistemas hasta que la bóveda se cierre.'],
    ['ruta-web sensible', ruta('sensible'), NOTA_RUTA],
    ['ruta-web descarga', ruta('descarga'), NOTA_RUTA],
    ['sistema quitar', sol('sistema', { accion: 'quitar', id: 'panel', nombre: 'Panel' }),
      'Se borra el sistema y todas las personas lo pierden. Su clave guardada también se borra si ningún otro sistema la usa.'],
  ])('la nota que repite «Si apruebas» no se muestra: %s', (_n, s, nota) => {
    expect(textoSolicitud(s).nota).toBe(nota);
    expect(detalle(s).textContent).not.toContain(nota);
  });

  it('quitar un sistema dice la consecuencia una sola vez', () => {
    const t = detalle(sol('sistema', { accion: 'quitar', id: 'panel', nombre: 'Panel' })).textContent;
    expect(t.split('Su clave guardada también se borra')).toHaveLength(2);
    expect(t.split('pierden')).toHaveLength(2);
  });

  it('las filas van en dos renglones, el rotulo encima', () => {
    const r = detalle(sol('agregar', { alias: 'x', tipo: 'mysql', destino: 'd' }));
    const filas = deTag(r, 'dl').flatMap((dl) => dl.children);
    expect(filas).toHaveLength(5);
    for (const f of filas) expect(f.attrs.class).toBe('pila');
  });
});

describe('«Detalle»', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);
  const guardar = sol('sistema', {
    accion: 'guardar',
    sistema: {
      id: 'panel', nombre: 'Panel', inicio: 'https://panel.ejemplo.test/', alias: 'web-panel', permitidos: ['otro.ejemplo.test'],
      plantilla: null, entrada: 'puerta', reglas: { sensibles: [], descargas: 'pedir', ritmoPorMin: 600, salir: null },
      receta: { usuario: '#u', clave: '#c', boton: '#b', totp: '#t' },
    },
  });
  const rotulos = (dl: Elemento) => filasDe(dl).map(([k]) => k);
  const plegadas = (r: Elemento) => deTag(r, 'details').flatMap((d) => deTag(d, 'dl').flatMap(rotulos));

  it('guardar un sistema: lo que da acceso va a la vista y solo el resto se pliega', () => {
    const r = detalle(guardar);
    expect(conTexto(r, 'h2', 'Detalle')).toBeDefined();
    const d = deTag(r, 'details');
    expect(d).toHaveLength(1);
    expect(deTag(d[0]!, 'summary')[0]!.textContent).toBe('Ver el resto del detalle');
    expect(rotulos(deTag(r, 'dl')[1]!)).toEqual(['Dirección', 'Clave', 'Entrada', 'Otros dominios', 'Descargas']);
    expect(plegadas(r)).toEqual([
      'Id', 'Plantilla', 'Rutas sensibles', 'Ritmo máximo', 'Ruta de salida',
      'Campo del usuario', 'Campo de la clave', 'Botón', 'Campo del código del autenticador',
    ]);
  });

  it.each([
    ['jornada', sol('jornada', { sistemas: ids(6) })],
    ['desbloquear con jornada', sol('desbloquear', { jornada: ids(6) })],
  ])('%s: todos los sistemas a la vista, sin plegar', (_n, s) => {
    const r = detalle(s);
    expect(deTag(r, 'details')).toEqual([]);
    expect(conTexto(r, 'h2', 'Detalle')).toBeDefined();
    expect(filasDe(deTag(r, 'dl')[1]!)).toEqual(textoSolicitud(s).lineas);
    expect(textoSolicitud(s).lineas).toHaveLength(6);
  });

  it('una fila con un rotulo desconocido no se pliega', () => {
    const lineas: Array<[string, string]> = [['Id', 'a'], ['Algo nuevo', 'b']];
    expect(P.repartirDetalle(lineas, true)).toEqual({ vista: [['Algo nuevo', 'b']], plegadas: [['Id', 'a']] });
    expect(P.repartirDetalle(lineas, false)).toEqual({ vista: lineas, plegadas: [] });
  });

  it('sin lineas, nada', () => {
    const r = detalle(sol('desbloquear', {}));
    expect(deTag(r, 'dl')).toHaveLength(1);
    expect(r.textContent).not.toContain('Detalle');
    expect(deTag(r, 'details')).toEqual([]);
  });

  it('el codigo de confirmar a una persona va a la vista y monoespaciado', () => {
    const r = detalle(confirmar);
    expect(deTag(r, 'details')).toEqual([]);
    const codigo = conClase(r, 'codigo');
    expect(codigo.tag).toBe('dd');
    expect(codigo.textContent).toBe('123456');
  });
});

describe('estados que no aprueban', () => {
  it('vencida: lo dice y solo deja quitarla de la lista', async () => {
    for (const s of [sol('uso', { alias: 'x', tipo: 'mysql', destino: 'd' }, AHORA - 1), sol('uso', { mal: 1 }, AHORA - 1)]) {
      const hechos: string[] = [];
      const r = detalle(s, hechos);
      expect(conClase(r, 'alerta').textContent).toBe('Esta solicitud venció. Si todavía hace falta, hay que pedirla otra vez.');
      expect(botones(r).filter(([t]) => t !== '‹ Volver')).toEqual([['Quitar de la lista', 'btn']]);
      expect(r.textContent).not.toContain('no sabe explicar');
      expect(r.textContent).not.toContain(FRASE_FIJA);
      expect(filasDe(deTag(r, 'dl')[0]!).map(([k]) => k)).toEqual(['Quién lo pide', 'Cuándo']);
      expect(r.textContent).not.toContain('Si apruebas');
      await botonCon(r, 'Quitar de la lista')!.click();
      expect(hechos).toEqual(['quitar']);
    }
  });

  it('vencida: ninguna nota habla de lo que pasaria al aprobar', () => {
    const s = sol('agregar', { alias: 'x', tipo: 'mysql', destino: 'd', reemplaza: true }, AHORA - 1);
    const r = detalle(s);
    expect(r.textContent).not.toContain(textoSolicitud(s).nota!);
    expect(r.textContent).not.toContain('al aprobar');
  });

  it('no entendida y viva: no se aprueba y «No fui yo» es el destacado', () => {
    const r = detalle(sol('uso', { mal: 1 }));
    expect(conClase(r, 'alerta').textContent).toBe('Este teléfono no sabe explicar lo que pide esta solicitud, así que no te deja aprobarla.');
    expect(botonCon(r, 'Aprobar con mi huella')).toBeUndefined();
    expect(botonCon(r, TEXTO_NO_FUI_YO)!.attrs.class).toBe('btn');
    expect(r.textContent).not.toContain('Si apruebas');
    expect(r.textContent).not.toContain(FRASE_FIJA);
  });
});

describe('textos largos', () => {
  it('el titulo los muestra neutralizados y puede partirlos', () => {
    const alias = 'a'.repeat(64);
    const destino = ('"\n\u202E' + 'b'.repeat(256)).slice(0, 256);
    const h1 = deTag(detalle(sol('uso', { alias, tipo: 'mysql', destino })), 'h1')[0]!;
    expect(h1.textContent).toContain(alias);
    expect(h1.textContent).toContain('"\uFFFD\uFFFD' + 'b'.repeat(253));
    expect(h1.textContent).not.toMatch(/[\n\u202E]/);
    expect(h1.attrs.class!.split(' ')).toContain('corta');
  });
});

describe('resultado', () => {
  const resultado = (r: Parameters<typeof P.pantallaResultado>[0]['r'], hechos: string[], conCerrar = true): Elemento =>
    P.pantallaResultado({
      r,
      alListo: () => void hechos.push('listo'),
      alCerrar: conCerrar ? async () => void hechos.push('cerrar') : null,
    }) as unknown as Elemento;

  it('un nombre de 64 letras se puede partir en el titulo y en el texto', () => {
    const alias = 'a'.repeat(64);
    const p = resultado(resultadoAprobar(sol('uso', { alias, tipo: 'mysql', destino: 'd' })), []);
    expect(conClase(p, 'lede').textContent).toContain(alias);
    for (const e of [deTag(p, 'h1')[0]!, conClase(p, 'lede')]) expect(e.attrs.class!.split(' ')).toContain('corta');
  });

  it('aprobada: titulo, texto y un solo «Listo»', async () => {
    const hechos: string[] = [];
    const r = resultadoAprobar(uso);
    const p = resultado(r, hechos);
    expect(deTag(p, 'h1')[0]!.textContent).toBe(r.titulo);
    expect(conClase(p, 'lede').textContent).toBe(r.texto);
    expect(botones(p)).toEqual([['Listo', 'btn']]);
    await botonCon(p, 'Listo')!.click();
    expect(hechos).toEqual(['listo']);
  });

  it('rechazada que ofrece cerrar: «Cerrar la bóveda» aparte, pregunta antes y despues sigue', async () => {
    const hechos: string[] = [];
    const p = resultado(resultadoRechazar(uso, null), hechos);
    expect(botones(p)).toEqual([['Listo', 'btn'], ['Cerrar la bóveda', 'btn btn-b']]);
    expect(botonCon(conClase(p, 'aparte'), 'Cerrar la bóveda')).toBeDefined();
    await botonCon(p, 'Cerrar la bóveda')!.click();
    expect(hechos).toEqual([]);
    expect(hoja(p)!.textContent).toContain('¿Cerrar la bóveda?');
    expect(hoja(p)!.textContent).toContain('Se corta lo que esté usando una clave ahora. Para abrirla hará falta aprobar de nuevo.');
    await botonCon(p, 'No, dejarla abierta')!.click();
    await botonCon(p, 'Cerrar la bóveda')!.click();
    await botonCon(p, 'Sí, cerrar')!.click();
    expect(hechos).toEqual(['cerrar', 'listo']);
  });

  it('sin que hacer o sin ofrecerlo, solo «Listo»', () => {
    expect(botones(resultado(resultadoRechazar(uso, null), [], false))).toEqual([['Listo', 'btn']]);
    expect(botones(resultado(resultadoRechazar(uso, { desbloqueada: false }), []))).toEqual([['Listo', 'btn']]);
  });
});
