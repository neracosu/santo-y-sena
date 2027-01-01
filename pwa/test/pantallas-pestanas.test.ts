// La barra de pestanas y las pantallas «Mas» y «Mi negocio», sobre el DOM de mentira (innerHTML lanza).
import { describe, expect, it, vi } from 'vitest';
import type { Pestana } from '../src/navegacion.js';
import * as P from '../src/pantallas-pestanas.js';
import { botonCon, buscar, conClase, documentoFalso, Elemento, todos } from './dom-falso.js';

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
const botones = (p: Elemento) => todos(p).filter((x) => x.tag === 'button');
const titulos = (p: Elemento, tag: string) => todos(p).filter((x) => x.tag === tag).map((x) => x.textContent);
const nada = async (): Promise<void> => undefined;

const TODAS: Pestana[] = ['inicio', 'enviar', 'negocio', 'mas'];
const barra = (x: Partial<Parameters<typeof P.barra>[0]> = {}) =>
  P.barra({ pestanas: TODAS, activa: 'inicio', esperan: 0, alIr: () => undefined, ...x });

describe('la barra de pestanas', () => {
  it('barra sin pestanas no existe', conDom(() => {
    expect(barra({ pestanas: [] })).toBeNull();
  }));

  it('marca la activa con aria-current', conDom(() => {
    const b = ena(barra({ activa: 'negocio' }));
    expect(b.tag).toBe('nav');
    expect(b.attrs.class).toBe('barra');
    expect(b.attrs['aria-label']).toBe('Secciones');
    expect(botones(b).map((x) => x.textContent)).toEqual(['Inicio', 'Enviar', 'Mi negocio', 'Más']);
    expect(botones(b).map((x) => x.attrs['aria-current'])).toEqual([undefined, undefined, 'page', undefined]);
    const sinActiva = ena(barra({ activa: null }));
    expect(botones(sinActiva).some((x) => 'aria-current' in x.attrs)).toBe(false);
  }));

  it('Inicio lleva la cuenta de lo que espera, y sin nada no lleva cuenta', conDom(() => {
    const con = ena(barra({ esperan: 3 }));
    const cuenta = conClase(botones(con)[0]!, 'cuenta');
    expect(cuenta.tag).toBe('span');
    expect(cuenta.textContent).toBe('3');
    expect(todos(con).filter((x) => x.attrs.class === 'cuenta')).toHaveLength(1);
    const sin = ena(barra({ esperan: 0 }));
    expect(buscar(sin, (x) => x.attrs.class === 'cuenta')).toBeUndefined();
  }));

  it('con cuenta, la pestana Inicio se lee entera', conDom(() => {
    const inicioDe = (esperan: number) => botones(ena(barra({ esperan })))[0]!.attrs['aria-label'];
    expect(inicioDe(3)).toBe('Inicio, 3 esperan');
    expect(inicioDe(1)).toBe('Inicio, 1 espera');
    expect(inicioDe(0)).toBeUndefined();
  }));

  it('Mi negocio lleva la cuenta de sus avisos y se lee entera', conDom(() => {
    const negocioDe = (avisos?: number) => botones(ena(barra({ avisos })))[2]!;
    const con = negocioDe(3);
    expect(conClase(con, 'cuenta').textContent).toBe('3');
    expect(con.attrs['aria-label']).toBe('Mi negocio, 3 avisos');
    expect(negocioDe(1).attrs['aria-label']).toBe('Mi negocio, 1 aviso');
    for (const sin of [negocioDe(0), negocioDe()]) {
      expect(buscar(sin, (x) => x.attrs.class === 'cuenta')).toBeUndefined();
      expect(sin.attrs['aria-label']).toBeUndefined();
    }
    // los avisos no se suman a lo que espera en Inicio
    expect(buscar(botones(ena(barra({ avisos: 3 })))[0]!, (x) => x.attrs.class === 'cuenta')).toBeUndefined();
  }));

  it('al tocar una pestana, la pantalla empieza arriba', conDom(async () => {
    const hechos: unknown[] = [];
    vi.stubGlobal('scrollTo', (x: number, y: number) => void hechos.push([x, y]));
    await botones(ena(barra({ alIr: (p) => void hechos.push(p) })))[1]!.click();
    expect(hechos).toEqual([[0, 0], 'enviar']);
  }));

  it('repintar la barra deja el foco en la pestana que lo tenia', conDom(() => {
    const lugar = new Elemento('div');
    const enfocadas: string[] = [];
    const proto = Elemento.prototype as unknown as { focus?: () => void };
    proto.focus = function (this: Elemento) {
      enfocadas.push(this.textContent);
    };
    try {
      const vieja = ena(barra());
      const nueva = ena(barra({ activa: 'mas' }));
      const cambiar = (b: Elemento | null, enfocado: Elemento | null) =>
        P.cambiarBarra(lugar as unknown as HTMLElement, b as unknown as HTMLElement | null, enfocado as unknown as Element | null);
      cambiar(nueva, botones(vieja)[3]!);
      expect(lugar.hijos).toEqual([nueva]);
      expect(enfocadas).toEqual(['Más']);
      // sin foco en la barra, o sin barra nueva, no se enfoca nada
      cambiar(ena(barra()), new Elemento('input'));
      cambiar(ena(barra()), null);
      cambiar(null, botones(vieja)[3]!);
      expect(lugar.hijos).toEqual([]);
      expect(enfocadas).toEqual(['Más']);
    } finally {
      delete proto.focus;
    }
  }));

  it('tocar una pestana llama alIr con ella', conDom(async () => {
    const idas: Pestana[] = [];
    const b = ena(barra({ alIr: (p) => void idas.push(p) }));
    for (const x of botones(b)) await x.click();
    expect(idas).toEqual(TODAS);
  }));
});

const nadaAplica = { avisos: null, respaldo: null, alNegocio: null, alCerrar: null, alOlvidarTrabajo: null, alConectarOtraVez: null, alDesconectar: null, alInstalar: null };
const respaldo = () => {
  const s = new Elemento('section');
  s.append('Companeros');
  return s as unknown as HTMLElement;
};
const todoAplica = () => ({ avisos: nada, respaldo: respaldo(), alNegocio: () => undefined, alCerrar: nada, alOlvidarTrabajo: nada, alConectarOtraVez: () => undefined, alDesconectar: nada, alInstalar: nada });

describe('Mas', () => {
  it('Mas: cada cosa aparece solo si aplica', conDom(() => {
    const vacia = ena(P.pantallaMas(nadaAplica));
    expect(vacia.textContent).toBe('Más');
    expect(titulos(vacia, 'h1')).toEqual(['Más']);
    // sus secciones van separadas como las demas de la app (estilo.css)
    expect(vacia.attrs.class).toBe('botones mas');

    const llena = ena(P.pantallaMas(todoAplica()));
    const texto = llena.textContent;
    const orden = ['Activar avisos', 'Instalar la app', 'Companeros', 'Mi negocio', 'Cerrar la bóveda ahora', 'Olvidar mi equipo en este teléfono', 'Conectar este teléfono otra vez', 'Desconectar este teléfono'];
    const lugares = orden.map((t) => texto.indexOf(t));
    expect(lugares.every((i) => i >= 0)).toBe(true);
    expect(lugares).toEqual([...lugares].sort((a, b) => a - b));
    expect(titulos(llena, 'h2')).toEqual(['La bóveda', 'Mi trabajo']);
    expect(conClase(llena, 'pie').textContent).toContain('Cerrar la bóveda y quitar un permiso no piden huella: solo quitan permisos, nunca los dan.');

    // miembro sin conectar: solo lo de su trabajo
    const miembro = ena(P.pantallaMas({ ...nadaAplica, alOlvidarTrabajo: nada }));
    expect(botones(miembro).map((x) => x.textContent)).toEqual(['Olvidar mi equipo en este teléfono']);
    expect(titulos(miembro, 'h2')).toEqual(['Mi trabajo']);
    expect(buscar(miembro, (x) => x.attrs.class === 'pie')).toBeUndefined();
  }));

  it('Mas: Activar avisos y Mi negocio llaman a lo suyo', conDom(async () => {
    const hechas: string[] = [];
    const p = ena(P.pantallaMas({ ...nadaAplica, avisos: async () => void hechas.push('avisos'), alNegocio: () => void hechas.push('negocio') }));
    await botonCon(p, 'Activar avisos')!.click();
    await botonCon(p, 'Mi negocio')!.click();
    expect(hechas).toEqual(['avisos', 'negocio']);
  }));

  it('Mas: Cerrar la boveda ahora, Olvidar mi equipo y Desconectar este telefono preguntan antes', conDom(async () => {
    const casos = [
      ['alCerrar', 'Cerrar la bóveda ahora', '¿Cerrar la bóveda?', 'Sí, cerrar'],
      ['alOlvidarTrabajo', 'Olvidar mi equipo en este teléfono', '¿Olvidar tu equipo en este teléfono?', 'Sí, olvidar'],
      ['alDesconectar', 'Desconectar este teléfono', '¿Desconectar este teléfono?', 'Sí, desconectar'],
    ] as const;
    for (const [clave, abrir, titulo, si] of casos) {
      const accion = vi.fn(nada);
      const p = ena(P.pantallaMas({ ...nadaAplica, [clave]: accion }));
      await botonCon(p, abrir)!.click();
      expect(accion).not.toHaveBeenCalled();
      const hoja = buscar(p, (x) => x.attrs.role === 'alertdialog')!;
      expect(hoja.attrs['aria-label']).toBe(titulo);
      await botonCon(hoja, si)!.click();
      expect(accion).toHaveBeenCalledTimes(1);
    }
  }));

  it('Mas: «Instalar la app» solo cuando se puede, y llama a lo suyo', conDom(async () => {
    expect(botonCon(ena(P.pantallaMas(nadaAplica)), 'Instalar la app')).toBeUndefined();
    const accion = vi.fn(nada);
    const b = botonCon(ena(P.pantallaMas({ ...nadaAplica, alInstalar: accion })), 'Instalar la app')!;
    expect(b.attrs.class).toBe('btn btn-b');
    await b.click();
    expect(accion).toHaveBeenCalledTimes(1);
  }));

  it('Mas: «Conectar este teléfono otra vez» va antes de desconectar, separado, y llama a lo suyo', conDom(async () => {
    const accion = vi.fn();
    const p = ena(P.pantallaMas({ ...nadaAplica, alConectarOtraVez: accion, alDesconectar: nada }));
    expect(botones(p).map((x) => x.textContent)).toEqual(['Conectar este teléfono otra vez', 'Desconectar este teléfono']);
    expect(botones(conClase(p, 'aparte')).map((x) => x.textContent)).toEqual(['Desconectar este teléfono']);
    const b = botonCon(p, 'Conectar este teléfono otra vez')!;
    expect(b.attrs.class).toBe('btn btn-b');
    await b.click();
    expect(accion).toHaveBeenCalledTimes(1);
    expect(botonCon(ena(P.pantallaMas(nadaAplica)), 'Conectar este teléfono otra vez')).toBeUndefined();
  }));

  it('Mas no tiene boton destacado', conDom(() => {
    const p = ena(P.pantallaMas(todoAplica()));
    expect(botones(p).length).toBeGreaterThan(0);
    expect(botones(p).filter((x) => x.attrs.class === 'btn')).toEqual([]);
  }));
});

describe('Mi negocio', () => {
  it('Mi negocio: los cuatro destinos y los avisos de la puerta arriba', conDom(async () => {
    const idas: string[] = [];
    const avisos = new Elemento('section');
    avisos.append('Avisos de la puerta');
    const p = ena(P.pantallaNegocio({ avisos: avisos as unknown as HTMLElement, alIr: (d) => void idas.push(d) }));
    expect(titulos(p, 'h1')).toEqual(['Mi negocio']);
    expect(conClase(p, 'nota').textContent).toBe('Quién entra, a qué sistemas y qué hace. Dar acceso siempre pide tu huella; quitarlo, no.');
    expect(p.textContent.indexOf('Avisos de la puerta')).toBeLessThan(p.textContent.indexOf('EquipoSistemasHoyRegistro'));
    expect(botones(p).map((x) => x.attrs.class)).toEqual(Array(4).fill('btn btn-b'));
    for (const b of ['Equipo', 'Sistemas', 'Hoy', 'Registro']) await botonCon(p, b)!.click();
    expect(idas).toEqual(['equipo', 'sistemas', 'hoy', 'registro']);

    const sin = ena(P.pantallaNegocio({ avisos: null, alIr: () => undefined }));
    expect(sin.textContent).not.toContain('Avisos');
  }));
});
