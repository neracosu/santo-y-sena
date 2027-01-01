import { beforeEach, describe, expect, it } from 'vitest';
import { RAIZ, Recorrido, conBarra, pantallaDeFase, pestanaDe, pestanasDe } from '../src/navegacion.js';

const T = { conectado: false, miembro: false, puerta: false, haEnviado: false, equipos: false, enEquipo: false };

describe('pestanas', () => {
  it('pestanas por telefono', () => {
    expect(pestanasDe(T)).toEqual([]);
    expect(pestanasDe({ ...T, haEnviado: true })).toEqual(['inicio', 'enviar']);
    expect(pestanasDe({ ...T, equipos: true })).toEqual(['inicio', 'enviar', 'mas']);
    expect(pestanasDe({ ...T, enEquipo: true, equipos: true })).toEqual(['inicio', 'enviar', 'mas']);
    expect(pestanasDe({ ...T, conectado: true })).toEqual(['inicio', 'enviar', 'mas']);
    expect(pestanasDe({ ...T, conectado: true, puerta: true })).toEqual(['inicio', 'enviar', 'negocio', 'mas']);
    expect(pestanasDe({ ...T, miembro: true })).toEqual(['inicio', 'enviar', 'mas']);
    expect(pestanasDe({ ...T, conectado: true, miembro: true, puerta: true })).toEqual(['inicio', 'enviar', 'negocio', 'mas']);
  });

  it('en un equipo sin que el servidor ofrezca equipos no sale Mas', () => {
    expect(pestanasDe({ ...T, enEquipo: true })).toEqual(['inicio', 'enviar']);
  });

  it('cada pestana tiene su pantalla raiz', () => {
    expect(RAIZ).toEqual({ inicio: 'inicio', enviar: 'enlaces', negocio: 'negocio', mas: 'mas' });
  });

  it('la barra no sale en las pantallas de tarea', () => {
    for (const v of ['enviar', 'subiendo', 'enlace-creado', 'detalle', 'aprobar-enlace', 'emparejar', 'codigo', 'persona', 'sistema-nuevo']) expect(conBarra(v)).toBe(false);
    for (const v of ['inicio', 'sin-enlace', 'miembro', 'enlaces', 'negocio', 'mas', 'equipo', 'sistemas', 'hoy', 'registro', 'mi-equipo', 'respaldos']) expect(conBarra(v)).toBe(true);
  });

  it('cada lista enciende su pestana', () => {
    for (const v of ['inicio', 'sin-enlace', 'miembro']) expect(pestanaDe(v)).toBe('inicio');
    expect(pestanaDe('enlaces')).toBe('enviar');
    for (const v of ['negocio', 'equipo', 'sistemas', 'hoy', 'registro']) expect(pestanaDe(v)).toBe('negocio');
    for (const v of ['mas', 'mi-equipo', 'respaldos']) expect(pestanaDe(v)).toBe('mas');
    expect(pestanaDe('detalle')).toBeNull();
  });
});

describe('Recorrido', () => {
  type V = { v: string; dato?: number };
  let llamadas: unknown[][];
  let r: Recorrido<V>;

  beforeEach(() => {
    llamadas = [];
    r = new Recorrido<V>({
      pushState: (e) => { llamadas.push(['push', e]); },
      replaceState: (e) => { llamadas.push(['replace', e]); },
      back: () => { llamadas.push(['back']); },
      go: (n) => { llamadas.push(['go', n]); },
    });
  });

  it('la primera vista reemplaza la entrada del navegador con { n: 0 }', () => {
    expect(r.actual()).toBeNull();
    r.ir({ v: 'inicio' });
    expect(llamadas).toEqual([['replace', { n: 0 }]]);
    expect(r.actual()).toEqual({ v: 'inicio' });
  });

  it('de una lista a otra apila', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enlaces' });
    expect(llamadas).toEqual([['replace', { n: 0 }], ['push', { n: 1 }]]);
    expect(r.actual()).toEqual({ v: 'enlaces' });
  });

  it('la misma lista otra vez reemplaza con los datos nuevos', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'inicio', dato: 2 });
    expect(llamadas).toEqual([['replace', { n: 0 }], ['replace', { n: 0 }]]);
    expect(r.actual()).toEqual({ v: 'inicio', dato: 2 });
    expect(r.hayAnterior()).toBe(false);
  });

  it('de una pantalla de tarea se sale reemplazando', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enviar' });
    r.ir({ v: 'enlaces' });
    expect(llamadas).toEqual([['replace', { n: 0 }], ['push', { n: 1 }], ['replace', { n: 1 }]]);
    expect(r.actual()).toEqual({ v: 'enlaces' });
    expect(r.alRetroceder({ n: 2 })).toEqual({ t: 'desconocida' });
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'vista', v: { v: 'inicio' } });
  });

  it('volver al mismo inicio desde un detalle no lo duplica', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'detalle' });
    r.ir({ v: 'inicio', dato: 2 });
    expect(llamadas).toEqual([['replace', { n: 0 }], ['push', { n: 1 }], ['back']]);
    expect(r.actual()).toEqual({ v: 'inicio', dato: 2 });
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'nada' });
    expect(r.hayAnterior()).toBe(false);
  });

  it('la pantalla de tarea que se dejo con back no revive al adelantar', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'detalle' });
    r.ir({ v: 'inicio' });
    r.alRetroceder({ n: 0 });
    expect(r.alRetroceder({ n: 1 })).toEqual({ t: 'desconocida' });
    expect(r.actual()).toEqual({ v: 'inicio' });
  });

  it('atras devuelve la vista anterior', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enlaces' });
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'vista', v: { v: 'inicio' } });
    expect(r.actual()).toEqual({ v: 'inicio' });
  });

  it('una pantalla de tarea que se deja con atras no revive al adelantar', () => {
    r.ir({ v: 'enlaces' });
    r.ir({ v: 'detalle' });
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'vista', v: { v: 'enlaces' } });
    expect(r.alRetroceder({ n: 1 })).toEqual({ t: 'desconocida' });
    expect(r.actual()).toEqual({ v: 'enlaces' });
  });

  it('una lista que se deja con atras si vuelve al adelantar', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enlaces' });
    r.alRetroceder({ n: 0 });
    expect(r.alRetroceder({ n: 1 })).toEqual({ t: 'vista', v: { v: 'enlaces' } });
  });

  it('despues de un atras, ir a otra lista corta lo que habia por delante', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enlaces' });
    r.ir({ v: 'mas' });
    r.alRetroceder({ n: 0 });
    llamadas.length = 0;
    r.ir({ v: 'negocio' });
    expect(llamadas).toEqual([['push', { n: 1 }]]);
    expect(r.alRetroceder({ n: 2 })).toEqual({ t: 'desconocida' });
    expect(r.actual()).toEqual({ v: 'negocio' });
  });

  it('una entrada que no conoce (recarga) es desconocida', () => {
    expect(r.alRetroceder({ n: 3 })).toEqual({ t: 'desconocida' });
    expect(r.alRetroceder(null)).toEqual({ t: 'desconocida' });
    r.ir({ v: 'inicio' });
    for (const e of [undefined, 'n', {}, { n: '0' }, { n: -1 }, { n: 0.5 }]) expect(r.alRetroceder(e)).toEqual({ t: 'desconocida' });
    expect(r.actual()).toEqual({ v: 'inicio' });
  });

  it('quedarse vuelve a apilar la misma entrada', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enviar' });
    llamadas.length = 0;
    r.quedarse();
    expect(llamadas).toEqual([['push', { n: 1 }]]);
    expect(r.actual()).toEqual({ v: 'enviar' });
  });

  it('quedarse sin vista actual no toca el historial', () => {
    r.quedarse();
    expect(llamadas).toEqual([]);
  });

  it('hayAnterior es false en el indice 0 y true despues de apilar', () => {
    expect(r.hayAnterior()).toBe(false);
    r.ir({ v: 'inicio' });
    expect(r.hayAnterior()).toBe(false);
    r.ir({ v: 'enlaces' });
    expect(r.hayAnterior()).toBe(true);
  });

  it('reiniciar olvida todo', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enlaces' });
    r.reiniciar();
    expect(r.actual()).toBeNull();
    expect(r.hayAnterior()).toBe(false);
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'desconocida' });
    llamadas.length = 0;
    r.ir({ v: 'mas' });
    expect(llamadas).toEqual([['replace', { n: 0 }]]);
  });

  it('quedarse y otro atras: vuelve a la anterior una sola vez', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enviar' });
    r.quedarse();
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'vista', v: { v: 'inicio' } });
    expect(r.alRetroceder({ n: 1 })).toEqual({ t: 'desconocida' });
  });

  it('quedarse y despues ir sigue desde la pantalla que se quedo', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'subiendo' });
    r.quedarse();
    llamadas.length = 0;
    r.ir({ v: 'enviar' });
    expect(llamadas).toEqual([['replace', { n: 1 }]]);
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'vista', v: { v: 'inicio' } });
  });

  it('un ir justo despues de replegar espera al popstate y luego apila', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'detalle' });
    r.ir({ v: 'inicio' });
    llamadas.length = 0;
    r.ir({ v: 'enlaces' });
    expect(llamadas).toEqual([]);
    expect(r.actual()).toEqual({ v: 'enlaces' });
    expect(r.hayAnterior()).toBe(false);
    expect(r.replegado({ n: 0 })).toBe(true);
    expect(llamadas).toEqual([['push', { n: 1 }]]);
    expect(r.hayAnterior()).toBe(true);
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'vista', v: { v: 'inicio' } });
  });

  it('varios ir en espera se aplican en orden, aunque uno vuelva a replegar', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'detalle' });
    r.ir({ v: 'inicio' });
    r.ir({ v: 'generada' });
    r.ir({ v: 'inicio' });
    r.ir({ v: 'mas' });
    llamadas.length = 0;
    expect(r.replegado({ n: 0 })).toBe(true);
    expect(llamadas).toEqual([['push', { n: 1 }], ['back']]);
    expect(r.replegado({ n: 0 })).toBe(true);
    expect(llamadas).toEqual([['push', { n: 1 }], ['back'], ['push', { n: 1 }]]);
    expect(r.actual()).toEqual({ v: 'mas' });
  });

  it('sin repliegue pendiente un popstate no se traga', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enlaces' });
    expect(r.replegado({ n: 0 })).toBe(false);
  });

  it('si en vez del popstate esperado llega otro, es un atras de la persona y lo encolado se olvida', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enlaces' });
    r.ir({ v: 'detalle' });
    r.ir({ v: 'enlaces' });
    r.ir({ v: 'mas' });
    expect(r.replegado({ n: 0 })).toBe(false);
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'vista', v: { v: 'inicio' } });
    expect(r.replegado({ n: 0 })).toBe(false);
  });

  it('soltarEntrada descarta la entrada que abrio el navegador y apila despues', () => {
    r.ir({ v: 'inicio' });
    llamadas.length = 0;
    r.soltarEntrada();
    r.ir({ v: 'emparejar' });
    expect(llamadas).toEqual([['back']]);
    expect(r.replegado({ n: 0 })).toBe(true);
    expect(llamadas).toEqual([['back'], ['push', { n: 1 }]]);
  });

  it('soltarEntrada sin ninguna vista no retrocede', () => {
    r.soltarEntrada();
    expect(llamadas).toEqual([]);
  });

  it('arrancar despues de una recarga rebobina hasta la primera entrada', () => {
    r.arrancar({ n: 3 }, 5);
    r.ir({ v: 'inicio' });
    expect(llamadas).toEqual([['go', -3]]);
    expect(r.replegado({ n: 0 })).toBe(true);
    expect(llamadas).toEqual([['go', -3], ['replace', { n: 0 }]]);
  });

  it('arrancar no pide mas pasos de los que hay', () => {
    r.arrancar({ n: 60 }, 50);
    expect(llamadas).toEqual([['go', -49]]);
  });

  it('arrancar sin nada que rebobinar no toca el historial', () => {
    for (const e of [null, undefined, {}, { n: 0 }, { n: '2' }]) r.arrancar(e, 5);
    r.arrancar({ n: 2 }, 1);
    expect(llamadas).toEqual([]);
  });

  it('reemplazar cambia la vista sin apilar, y atras salta la reemplazada', () => {
    r.ir({ v: 'mas' });
    r.ir({ v: 'mi-equipo' });
    llamadas.length = 0;
    r.reemplazar({ v: 'equipo-nuevo' });
    expect(llamadas).toEqual([['replace', { n: 1 }]]);
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'vista', v: { v: 'mas' } });
  });
});

describe('la pantalla que toca segun la fase', () => {
  it('un telefono emparejado o a medias', () => {
    expect(pantallaDeFase('listo', 'nuevo')).toBe('inicio');
    expect(pantallaDeFase('listo', 'esperando')).toBe('inicio');
    expect(pantallaDeFase('esperando-ktel', 'nuevo')).toBe('esperando');
    expect(pantallaDeFase('falta-huella', 'nuevo')).toBe('falta-huella');
  });

  it('un telefono sin emparejar: manda lo que sea como miembro', () => {
    expect(pantallaDeFase('nuevo', 'nuevo')).toBe('sin-enlace');
    expect(pantallaDeFase('nuevo', 'listo')).toBe('miembro');
    expect(pantallaDeFase('nuevo', 'esperando')).toBe('codigo-miembro');
    expect(pantallaDeFase('nuevo', 'vencida')).toBe('codigo-miembro');
  });
});

describe('Recorrido: la entrada que apoya una hoja en la primera pantalla', () => {
  type V = { v: string };
  let llamadas: unknown[][];
  let r: Recorrido<V>;
  beforeEach(() => {
    llamadas = [];
    r = new Recorrido<V>({
      pushState: (e) => { llamadas.push(['push', e]); },
      replaceState: (e) => { llamadas.push(['replace', e]); },
      back: () => { llamadas.push(['back']); },
      go: (n) => { llamadas.push(['go', n]); },
    });
  });
  const enLaPrimera = (): void => { r.ir({ v: 'inicio' }); llamadas.length = 0; };
  const HOJA = ['push', { n: 0, hoja: true }];

  it('en la primera entrada apila una propia, una sola vez', () => {
    enLaPrimera();
    r.apoyarHoja();
    r.apoyarHoja();
    expect(llamadas).toEqual([HOJA]);
    expect(r.hayAnterior()).toBe(false);
  });

  it('con una entrada anterior, o sin ninguna vista, no apila nada', () => {
    r.apoyarHoja();
    r.ir({ v: 'inicio' });
    r.ir({ v: 'mas' });
    llamadas.length = 0;
    r.apoyarHoja();
    expect(llamadas).toEqual([]);
    expect(r.consumirHoja()).toBe(false);
  });

  it('el atras que la saca se reconoce una sola vez y no deja nada pendiente', () => {
    enLaPrimera();
    r.apoyarHoja();
    expect(r.consumirHoja()).toBe(true);
    expect(r.consumirHoja()).toBe(false);
    r.soltarHoja();
    expect(llamadas).toEqual([HOJA]);
  });

  it('al cerrar la hoja se suelta con back y su popstate se traga', () => {
    enLaPrimera();
    r.apoyarHoja();
    r.soltarHoja();
    r.soltarHoja();
    expect(llamadas).toEqual([HOJA, ['back']]);
    expect(r.replegado({ n: 0 })).toBe(true);
  });

  it('navegar con la hoja apoyada la suelta antes de apilar', () => {
    enLaPrimera();
    r.apoyarHoja();
    r.ir({ v: 'mas' });
    expect(llamadas).toEqual([HOJA, ['back']]);
    expect(r.actual()).toEqual({ v: 'mas' });
    r.replegado({ n: 0 });
    expect(llamadas).toEqual([HOJA, ['back'], ['push', { n: 1 }]]);
  });

  it('redirigir con la hoja apoyada tambien la suelta antes', () => {
    enLaPrimera();
    r.apoyarHoja();
    r.reemplazar({ v: 'falta-huella' });
    r.replegado({ n: 0 });
    expect(llamadas).toEqual([HOJA, ['back'], ['replace', { n: 0 }]]);
  });

  it('un enlace que llega con la hoja apoyada suelta las dos entradas', () => {
    enLaPrimera();
    r.apoyarHoja();
    r.soltarEntrada();
    r.ir({ v: 'emparejar' });
    expect(llamadas).toEqual([HOJA, ['go', -2]]);
    r.replegado({ n: 0 });
    expect(llamadas).toEqual([HOJA, ['go', -2], ['push', { n: 1 }]]);
  });

  it('recargar sobre la entrada de una hoja la rebobina', () => {
    r.arrancar({ n: 0, hoja: true }, 2);
    expect(llamadas).toEqual([['go', -1]]);
  });

  it('desdeCero olvida todo y rebobina: nada de lo anterior queda detras', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'negocio' });
    r.ir({ v: 'mas' });
    llamadas.length = 0;
    r.desdeCero(9);
    r.ir({ v: 'sin-enlace' });
    expect(llamadas).toEqual([['go', -2]]);
    expect(r.hayAnterior()).toBe(false);
    r.replegado({ n: 0 });
    expect(llamadas).toEqual([['go', -2], ['replace', { n: 0 }]]);
  });

  it('desdeCero en la primera entrada no mueve el historial, salvo por la hoja', () => {
    enLaPrimera();
    r.desdeCero(9);
    expect(llamadas).toEqual([]);
    enLaPrimera();
    r.apoyarHoja();
    r.desdeCero(9);
    expect(llamadas).toEqual([HOJA, ['go', -1]]);
  });
});
