// El cableado de app.ts con el navegador: se carga el modulo entero sobre un DOM minimo, con el almacen en memoria y sin red.
import { beforeAll, expect, it, vi } from 'vitest';
import * as P from '../src/pantallas.js';
import { Telefono, type Evento } from '../src/telefono.js';
import { botonCon, documentoFalso, Elemento } from './dom-falso.js';

vi.mock('../src/almacen.js', async (original) => {
  const m = await original<typeof import('../src/almacen.js')>();
  return { ...m, AlmacenIndexado: m.AlmacenMemoria };
});

// los globales se quedan puestos: la app sigue pintando por su cuenta, y cada archivo de pruebas corre aparte
let llegan: (ev: Evento[]) => void;

beforeAll(async () => {
  const nada = () => undefined;
  const historia = { state: null, length: 1, pushState: nada, replaceState: nada, go: nada, back: nada };
  const lugar = { hash: '', href: 'https://app.ejemplo.test/app/', origin: 'https://app.ejemplo.test', pathname: '/app/', search: '' };
  const partes: Record<string, Elemento> = { app: new Elemento('main'), barra: new Elemento('nav') };
  for (const e of [partes.app, partes.barra, documentoFalso.body]) Object.assign(e!, { classList: { toggle: nada } });
  // oculta: el sondeo del buzon no arranca
  vi.stubGlobal('document', { ...documentoFalso, visibilityState: 'hidden', addEventListener: nada, removeEventListener: nada, getElementById: (id: string) => partes[id] });
  vi.stubGlobal('window', { addEventListener: nada, matchMedia: () => ({ matches: false, addEventListener: nada }) });
  vi.stubGlobal('navigator', { userAgent: '', platform: '', maxTouchPoints: 0, credentials: {} });
  vi.stubGlobal('history', historia);
  vi.stubGlobal('location', lugar);
  vi.stubGlobal('fetch', async () => Promise.reject(new TypeError('sin red')));
  const espia = vi.spyOn(Telefono.prototype, 'alRecibirEventos').mockImplementation((f) => ((llegan = f), nada));
  await import('../src/app.js');
  espia.mockRestore();
});

it('un mensaje que no se pudo guardar deja un aviso fijo en la pantalla', () => {
  const cuerpo = documentoFalso.body;
  llegan([]);
  expect(cuerpo.textContent).not.toContain(P.TEXTO_NO_GUARDADO);
  llegan([{ t: 'no-guardado' }]);
  expect(cuerpo.textContent).toContain(P.TEXTO_NO_GUARDADO);
  // no se va solo: la persona lo cierra
  expect(botonCon(cuerpo, 'Entendido')).toBeDefined();
});
