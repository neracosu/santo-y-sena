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

function detalle(s: Solicitud, hechos: string[] = [], respuesta: Parameters<typeof P.pantallaDetalle>[0]['respuesta'] = 'ninguna'): Elemento {
  return P.pantallaDetalle({
    p: { id: 'i', canonica: new Uint8Array(), solicitud: s, recibida: AHORA },
    ahora: AHORA,
    respuesta,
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
    expect(rotulos(deTag(r, 'dl')[1]!)).toEqual(['Id', 'Dirección', 'Clave', 'Entrada', 'Otros dominios', 'Rutas sensibles', 'Descargas']);
    expect(plegadas(r)).toEqual([
      'Plantilla', 'Ritmo máximo', 'Ruta de salida',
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
    const lineas: Array<[string, string]> = [['Plantilla', 'a'], ['Algo nuevo', 'b']];
    expect(P.repartirDetalle(lineas, true)).toEqual({ vista: [['Algo nuevo', 'b']], plegadas: [['Plantilla', 'a']] });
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

  it('tope: la fila de lo que pasa al aprobar solo sale mientras esta viva', () => {
    const datos = { alias: 'x', tipo: 'mysql', destino: 'd', tope: 30, usos: 30 };
    const filas = (s: Solicitud) => filasDe(deTag(detalle(s), 'dl')[1]!);
    expect(filas(sol('tope', datos))).toContainEqual(['Al aprobar', 'se permiten otros 30']);
    expect(filas(sol('tope', datos, AHORA - 1))).toEqual([['Tope', '30 usos por hora'], ['Lleva', '30 en la última hora']]);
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

describe('con una respuesta en camino', () => {
  it.each([
    ['Aprobar con mi huella', TEXTO_NO_FUI_YO],
    [TEXTO_NO_FUI_YO, 'Aprobar con mi huella'],
  ])('tras tocar «%s», «%s» queda apagado y se dice; si falla, vuelven los dos', async (tocado, otro) => {
    let caer: () => void = () => undefined;
    const envio = () => new Promise<void>((_ok, mal) => (caer = () => mal(new Error('Sin red.'))));
    const r = P.pantallaDetalle({
      p: { id: 'i', canonica: new Uint8Array(), solicitud: uso, recibida: AHORA },
      ahora: AHORA, respuesta: 'ninguna', alAprobar: envio, alRechazar: envio, alQuitar: envio, alVolver: () => undefined,
    }) as unknown as Elemento;
    const aviso = () => conTexto(r, 'p', 'Enviando tu respuesta…')!;
    expect(aviso().hidden).toBe(true);
    const toque = botonCon(r, tocado)!.click();
    expect(botonCon(r, tocado)!.disabled).toBe(true);
    expect(botonCon(r, otro)!.disabled).toBe(true);
    expect(aviso().hidden).toBe(false);
    caer();
    await toque;
    expect(botonCon(r, tocado)!.disabled).toBe(false);
    expect(botonCon(r, otro)!.disabled).toBe(false);
    expect(aviso().hidden).toBe(true);
    expect(conClase(r, 'alerta').textContent).toBe('Sin red.');
  });

  it('reabierta con el envio en marcha: lo dice y no ofrece nada, aunque haya vencido', () => {
    for (const s of [uso, sol('uso', { alias: 'x', tipo: 'mysql', destino: 'd' }, AHORA - 1)]) {
      const r = detalle(s, [], 'enviando');
      expect(conTexto(r, 'p', 'Enviando tu respuesta…')!.hidden).toBe(false);
      expect(botones(r).map(([t]) => t)).toEqual(['‹ Volver']);
      expect(r.textContent).not.toContain('Si apruebas');
      expect(r.textContent).not.toContain(FRASE_FIJA);
      expect(r.textContent).not.toContain('venció. Si');
    }
  });

  it.each([
    ['repetir-aprobar', uso, 'Aprobar con mi huella', 'aprobar'],
    ['repetir-rechazar', uso, TEXTO_NO_FUI_YO, 'rechazar'],
    ['repetir-rechazar', confirmar, TEXTO_NO_APROBAR, 'rechazar'],
  ] as const)('%s: solo el mismo boton, destacado, con el motivo encima', async (respuesta, s, rotulo, hecho) => {
    const hechos: string[] = [];
    const r = detalle(s, hechos, respuesta);
    expect(botones(r)).toEqual([['‹ Volver', 'volver'], [rotulo, 'btn']]);
    const motivo = conTexto(r, 'p', 'No sabemos si tu respuesta llegó. Puedes enviarla otra vez.')!;
    expect(motivo.attrs.class).toBe('alerta');
    expect(todos(r).indexOf(motivo)).toBeLessThan(todos(r).indexOf(botonCon(r, rotulo)!));
    // la frase fija manda a un boton que no esta
    expect(r.textContent).not.toContain(FRASE_FIJA);
    expect(r.textContent).not.toContain(FRASE_FIJA_OTRA);
    // antes de poner otra vez la huella se sigue leyendo lo que se aprueba
    expect(r.textContent.includes('Si apruebas')).toBe(hecho === 'aprobar');
    await botonCon(r, rotulo)!.click();
    expect(hechos).toEqual([hecho]);
  });

  it('vencida con la duda: solo quitarla', () => {
    const r = detalle(sol('uso', { alias: 'x', tipo: 'mysql', destino: 'd' }, AHORA - 1), [], 'repetir-aprobar');
    expect(botones(r).map(([t]) => t)).toEqual(['‹ Volver', 'Quitar de la lista']);
    expect(r.textContent).not.toContain('No sabemos si');
  });

  it('si no se sabe en que quedo la respuesta, lo dice y no ofrece contestar', () => {
    const r = detalle(uso, [], 'sin-saber');
    expect(conClase(r, 'alerta').textContent).toBe('Ya contestaste esta solicitud, pero no sabemos si tu respuesta llegó. Si todavía hace falta, hay que pedirla otra vez.');
    expect(botones(r).map(([t]) => t)).toEqual(['‹ Volver']);
    // ya vencida, se puede quitar
    const vieja = detalle(sol('uso', { alias: 'x', tipo: 'mysql', destino: 'd' }, AHORA - 1), [], 'sin-saber');
    expect(botones(vieja).map(([t]) => t)).toEqual(['‹ Volver', 'Quitar de la lista']);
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
    const p = resultado(resultadoRechazar(uso), hechos);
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
    expect(botones(resultado(resultadoRechazar(uso), [], false))).toEqual([['Listo', 'btn']]);
    expect(botones(resultado(resultadoRechazar(confirmar), []))).toEqual([['Listo', 'btn']]);
  });
});

describe('avisos', () => {
  const aLaVista = () => documentoFalso.body.children.map((n) => n.textContent);
  beforeEach(() => {
    documentoFalso.body.hijos = [];
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('el breve se va solo, y uno nuevo reemplaza al anterior', () => {
    P.avisar('uno');
    P.avisar('dos');
    expect(aLaVista()).toEqual(['dos']);
    vi.advanceTimersByTime(4000);
    expect(aLaVista()).toEqual([]);
  });

  it('el fijo queda hasta que la persona lo cierra, aunque salgan otros', async () => {
    P.avisarFijo(P.TEXTO_NO_GUARDADO);
    P.avisar('breve');
    vi.advanceTimersByTime(3_600_000);
    expect(aLaVista()).toEqual([`${P.TEXTO_NO_GUARDADO}Entendido`]);
    // otro igual no se amontona
    P.avisarFijo(P.TEXTO_NO_GUARDADO);
    expect(aLaVista()).toHaveLength(1);
    await botonCon(documentoFalso.body, 'Entendido')!.click();
    expect(aLaVista()).toEqual([]);
  });
});
