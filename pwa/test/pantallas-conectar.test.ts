// Conectar el telefono en pasos: lo que se lee en cada pantalla y lo que hace cada boton.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { olvidarHojas } from '../src/dom.js';
import * as PC from '../src/pantallas-conectar.js';
import { botonCon, buscar, conClase, documentoFalso, Elemento, todos } from './dom-falso.js';

beforeEach(() => {
  vi.stubGlobal('document', documentoFalso);
  olvidarHojas();
});
afterEach(() => void vi.unstubAllGlobals());

const el_ = (n: HTMLElement): Elemento => n as unknown as Elemento;
const deTag = (r: Elemento, tag: string): Elemento[] => todos(r).filter((x) => x.tag === tag);
const h1 = (r: Elemento): string => deTag(r, 'h1')[0]!.textContent;
const botones = (r: Elemento): Array<[string, string]> => deTag(r, 'button').map((b) => [b.textContent, b.attrs.class ?? '']);
const eti = (r: Elemento): string | undefined => buscar(r, (x) => x.attrs.class === 'eti')?.textContent;
const parrafo = (r: Elemento, t: string): Elemento | undefined => buscar(r, (x) => x.tag === 'p' && x.textContent === t);
const hoja = (r: Elemento) => buscar(r, (x) => x.attrs.role === 'alertdialog');
const PROHIBIDAS = /passkey|llave de acceso|emparej|terminal|la pieza|\bPRF\b/i;
/** lo que lee la persona, sin la orden que si se llama asi */
const sinOrden = (r: Elemento): string => r.textContent.replaceAll('santo emparejar', '');

describe('antes de empezar', () => {
  const pinta = (alPegar: ((e: string) => Promise<void>) | null = null, alVolver = () => undefined as void) =>
    el_(PC.pantallaAntesDeEmpezar({ alVolver, alPegar }));

  it('explica de donde sale el codigo QR, sin boton destacado', async () => {
    const hechos: string[] = [];
    const p = pinta(null, () => void hechos.push('volver'));
    await botonCon(p, '‹ Volver')!.click();
    expect(hechos).toEqual(['volver']);
    expect(h1(p)).toBe('Necesitas el código QR de tu servidor');
    expect(deTag(p, 'h2').map((h) => h.textContent)).toEqual(['¿Tú instalaste Santo y Seña?', '¿Lo instaló otra persona?']);
    for (const t of [
      'En tu servidor escribe:', 'Te pide tu frase secreta y te muestra el código QR.', 'Pídele que te muestre el código QR.',
      'Cuando lo tengas a la vista, escanéalo con la cámara de este teléfono.',
    ]) expect(parrafo(p, t), t).toBeDefined();
    expect(conClase(p, 'ruta').textContent).toBe('santo emparejar');
    expect(botones(p)).toEqual([['‹ Volver', 'volver'], ['Copiar', 'btn btn-b']]);
    expect(deTag(p, 'details')).toEqual([]);
  });

  it('«Copiar» copia la orden; si no puede, lo dice', async () => {
    const copiado: string[] = [];
    vi.stubGlobal('navigator', { clipboard: { writeText: async (t: string) => void copiado.push(t) } });
    const p = pinta();
    const b = botonCon(p, 'Copiar')!;
    await b.click();
    expect(copiado).toEqual(['santo emparejar']);
    expect(b.textContent).toBe('Copiado');

    vi.stubGlobal('navigator', { clipboard: { writeText: async () => Promise.reject(new Error('no')) } });
    const q = pinta();
    await botonCon(q, 'Copiar')!.click();
    expect(buscar(q, (x) => x.attrs.role === 'alert')!.textContent).toBe('No se pudo copiar. Escríbela a mano en tu servidor.');
  });

  it('con «alPegar» deja pegar el enlace', async () => {
    const pegado: string[] = [];
    const p = pinta(async (e) => void pegado.push(e));
    const d = deTag(p, 'details')[0]!;
    expect(deTag(d, 'summary')[0]!.textContent).toBe('¿Tienes el enlace de conexión? Pégalo aquí');
    const campo = deTag(d, 'textarea')[0]!;
    expect(campo.attrs.class).toBe('campo-secreto');
    campo.value = '  https://ejemplo/#p=abc\n';
    const seguir = botonCon(d, 'Seguir')!;
    expect(seguir.attrs.class).toBe('btn btn-b');
    await seguir.click();
    expect(pegado).toEqual(['https://ejemplo/#p=abc']);
    // el enlace lleva un secreto: no se queda en el campo
    expect(campo.value).toBe('');
  });

  it('un enlace que no sirve lo dice y tambien vacia el campo', async () => {
    const p = pinta(async () => Promise.reject(new Error('Ese enlace no sirve. Cópialo completo otra vez.')));
    const campo = deTag(p, 'textarea')[0]!;
    campo.value = 'cualquier cosa';
    await botonCon(p, 'Seguir')!.click();
    expect(buscar(deTag(p, 'details')[0]!, (x) => x.attrs.role === 'alert')!.textContent).toBe('Ese enlace no sirve. Cópialo completo otra vez.');
    expect(campo.value).toBe('');
  });
});

describe('instalar en iPhone', () => {
  const pinta = (o: Partial<Parameters<typeof PC.pantallaInstalarIphone>[0]> = {}) =>
    el_(PC.pantallaInstalarIphone({ alCopiar: async () => undefined, alSeguirSinInstalar: () => undefined, ...o }));

  it('explica los pasos en el orden en que se hacen, con sus dibujos', () => {
    const p = pinta();
    expect(h1(p)).toBe('En iPhone, primero instala la app');
    expect(parrafo(p, 'En iPhone los avisos solo llegan a la app instalada.')).toBeDefined();
    const lista = conClase(p, 'pasos');
    expect(lista.tag).toBe('ol');
    expect(deTag(lista, 'li').map((x) => x.textContent)).toEqual([
      'Toca «Copiar el enlace de conexión», aquí abajo.',
      'Toca Compartir',
      'Toca «Agregar a inicio»',
      'Abre Santo y Seña desde el icono nuevo, toca «Conectar este teléfono» y pega el enlace.',
    ]);
    expect(deTag(lista, 'img').map((x) => [x.attrs.src, x.attrs.alt])).toEqual([['compartir.svg', ''], ['agregar-a-inicio.svg', '']]);
    expect(botones(p)).toEqual([['Copiar el enlace de conexión', 'btn'], ['Seguir sin instalar', 'btn btn-b']]);
    expect(parrafo(p, 'El enlace sirve durante 10 minutos. ¿Ya tienes la app instalada? Copia el enlace y pégalo en ella.')!.attrs.class).toBe('nota');
    const aparte = conClase(p, 'aparte');
    expect(botones(aparte)).toEqual([['Seguir sin instalar', 'btn btn-b']]);
    expect(conClase(aparte, 'nota').textContent).toBe('Podrás aprobar, pero no te llegarán avisos.');
    expect(sinOrden(p)).not.toMatch(PROHIBIDAS);
  });

  it('los botones hacen lo suyo y un fallo al copiar queda en la pantalla', async () => {
    const hechos: string[] = [];
    const p = pinta({ alCopiar: async () => void hechos.push('copiar'), alSeguirSinInstalar: () => void hechos.push('seguir') });
    await botonCon(p, 'Copiar el enlace de conexión')!.click();
    await botonCon(p, 'Seguir sin instalar')!.click();
    expect(hechos).toEqual(['copiar', 'seguir']);

    const q = pinta({ alCopiar: async () => Promise.reject(new Error('No se pudo.')) });
    await botonCon(q, 'Copiar el enlace de conexión')!.click();
    expect(buscar(q, (x) => x.attrs.role === 'alert')!.textContent).toBe('No se pudo.');
  });
});

describe('instalar en Android', () => {
  it('ofrece instalar, y «Ahora no» aparte', async () => {
    const hechos: string[] = [];
    const p = el_(PC.pantallaInstalarAndroid({ alInstalar: async () => void hechos.push('instalar'), alAhoraNo: () => void hechos.push('no') }));
    expect(h1(p)).toBe('Instala la app');
    expect(parrafo(p, 'Así la abres desde tu pantalla de inicio, como cualquier otra app.')).toBeDefined();
    expect(botones(p)).toEqual([['Instalar en este teléfono', 'btn'], ['Ahora no', 'btn btn-b']]);
    expect(botones(conClase(p, 'aparte'))).toEqual([['Ahora no', 'btn btn-b']]);
    await botonCon(p, 'Instalar en este teléfono')!.click();
    await botonCon(p, 'Ahora no')!.click();
    expect(hechos).toEqual(['instalar', 'no']);
  });
});

describe('enlace no valido', () => {
  it('lo dice y lleva al inicio', async () => {
    let fue = 0;
    const p = el_(PC.pantallaEnlaceInvalido({ alInicio: () => void fue++ }));
    expect(h1(p)).toBe('Este enlace de conexión no sirve');
    expect(parrafo(p, 'Está incompleto o ya se usó. Pide el código QR otra vez en tu servidor y escanéalo completo.')).toBeDefined();
    expect(botones(p)).toEqual([['Ir al inicio', 'btn']]);
    await botonCon(p, 'Ir al inicio')!.click();
    expect(fue).toBe(1);
  });
});

describe('paso 1: crear la llave', () => {
  const pinta = (o: Partial<Parameters<typeof PC.pantallaCrearLlave>[0]> = {}) =>
    el_(PC.pantallaCrearLlave({ yaConectado: false, iphone: false, alCrear: async () => undefined, alCancelar: () => undefined, ...o }));

  it('en Android: la explicacion y los dos botones, sin cajas', async () => {
    const hechos: string[] = [];
    const p = pinta({ alCrear: async () => void hechos.push('crear'), alCancelar: () => void hechos.push('cancelar') });
    expect(eti(p)).toBe('Paso 1 de 4');
    expect(h1(p)).toBe('Crea tu llave con la huella');
    expect(
      parrafo(p, 'Tu teléfono te va a pedir la huella o el bloqueo de pantalla. Con eso se crea la llave con la que vas a aprobar. Tu huella no sale de este teléfono.'),
    ).toBeDefined();
    expect(buscar(p, (x) => x.attrs.class === 'caja')).toBeUndefined();
    expect(buscar(p, (x) => x.attrs.class === 'aviso')).toBeUndefined();
    expect(p.textContent).not.toContain('ya estaba conectado');
    expect(sinOrden(p)).not.toMatch(PROHIBIDAS);
    expect(botones(p)).toEqual([['Crear mi llave', 'btn'], ['Cancelar', 'volver']]);
    // lejos del boton principal
    expect(conClase(p, 'aparte').textContent).toBe('Cancelar');
    await botonCon(p, 'Crear mi llave')!.click();
    await botonCon(p, 'Cancelar')!.click();
    expect(hechos).toEqual(['crear', 'cancelar']);
  });

  it('en iPhone: la caja para activar Google', () => {
    const p = pinta({ iphone: true });
    const caja = conClase(p, 'caja');
    expect(deTag(caja, 'h2')[0]!.textContent).toBe('En iPhone, primero activa Google');
    expect(deTag(caja, 'li').map((x) => x.textContent)).toEqual([
      'Abre Ajustes › Contraseñas › Opciones de contraseñas.',
      'Enciende Google (Chrome) como proveedor de contraseñas.',
      'Vuelve aquí y toca «Crear mi llave».',
    ]);
    // el li es una rejilla de numero y contenido: con mas de un hijo, lo que sobra cae en la columna del numero
    for (const li of deTag(caja, 'li')) expect(li.hijos, li.textContent).toHaveLength(1);
    expect(sinOrden(p)).not.toMatch(PROHIBIDAS);
  });

  it('un telefono que ya estaba conectado lo avisa', () => {
    expect(conClase(pinta({ yaConectado: true }), 'alerta').textContent).toBe(
      'Este teléfono ya estaba conectado. Conectarlo de nuevo borra lo de antes.',
    );
  });

  it('si no se pudo crear, el motivo queda en la pantalla', async () => {
    const p = pinta({ alCrear: async () => Promise.reject(new Error('Cancelaste la huella.')) });
    await botonCon(p, 'Crear mi llave')!.click();
    expect(buscar(p, (x) => x.attrs.role === 'alert')!.textContent).toBe('Cancelaste la huella.');
  });
});

describe('paso 2: el codigo', () => {
  it('muestra el codigo y lo que pasa con el', () => {
    const p = el_(PC.pantallaCodigo({ codigo: '123456', alCancelar: () => undefined }));
    expect(eti(p)).toBe('Paso 2 de 4');
    expect(h1(p)).toBe('Escribe este código en tu servidor');
    expect(parrafo(p, 'En la misma ventana donde salió el código QR.')).toBeDefined();
    const codigo = conClase(p, 'codigo');
    expect(codigo.textContent).toBe('123456');
    expect(codigo.attrs['aria-label']).toBe('Código 1 2 3 4 5 6');
    expect(conClase(p, 'espera').textContent).toBe('Esperando a tu servidor…');
    expect(conClase(p, 'nota').textContent).toBe('El código sirve una sola vez. Si no coincide con el de tu servidor, no se conecta nada.');
    expect(botones(p)).toEqual([['Cancelar', 'volver']]);
    expect(sinOrden(p)).not.toMatch(PROHIBIDAS);
  });

  it('«Cancelar» pregunta antes', async () => {
    let cancelado = 0;
    const p = el_(PC.pantallaCodigo({ codigo: '123456', alCancelar: () => void cancelado++ }));
    await botonCon(p, 'Cancelar')!.click();
    expect(cancelado).toBe(0);
    expect(hoja(p)!.textContent).toContain('¿Cancelar la conexión?');
    expect(hoja(p)!.textContent).toContain('Tendrás que pedir otro código QR en tu servidor.');
    await botonCon(p, 'No')!.click();
    expect(hoja(p)).toBeUndefined();
    await botonCon(p, 'Cancelar')!.click();
    await botonCon(p, 'Sí, cancelar')!.click();
    expect(cancelado).toBe(1);
  });
});

describe('paso 3: confirmar', () => {
  it('«Empezar de nuevo», aparte, pregunta antes', async () => {
    let otra = 0;
    const p = el_(PC.pantallaConfirmar({ alTerminar: async () => undefined, alEmpezarDeNuevo: async () => void otra++ }));
    expect(conClase(p, 'aparte').textContent).toBe('Empezar de nuevo');
    await botonCon(p, 'Empezar de nuevo')!.click();
    expect(otra).toBe(0);
    expect(hoja(p)!.textContent).toContain('¿Empezar de nuevo?');
    expect(hoja(p)!.textContent).toContain('Tendrás que pedir otro código QR en tu servidor.');
    await botonCon(p, 'Sí, empezar de nuevo')!.click();
    expect(otra).toBe(1);
  });

  it('pide la huella una vez mas', async () => {
    let termino = 0;
    const p = el_(PC.pantallaConfirmar({ alTerminar: async () => void termino++, alEmpezarDeNuevo: () => undefined }));
    expect(eti(p)).toBe('Paso 3 de 4');
    expect(h1(p)).toBe('Confirma con tu huella');
    expect(parrafo(p, 'Tu servidor aceptó el código. Pon tu huella una vez más para terminar de guardar tu llave.')).toBeDefined();
    expect(botones(p)).toEqual([['Terminar con mi huella', 'btn'], ['Empezar de nuevo', 'btn btn-b']]);
    await botonCon(p, 'Terminar con mi huella')!.click();
    expect(termino).toBe(1);
  });
});

describe('paso 4: dejar avisar', () => {
  it('ofrece activar los avisos, y «Ahora no» aparte', async () => {
    const hechos: string[] = [];
    const p = el_(PC.pantallaDejarAvisar({ alActivar: async () => void hechos.push('activar'), alAhoraNo: () => void hechos.push('no') }));
    expect(eti(p)).toBe('Paso 4 de 4');
    expect(h1(p)).toBe('Deja que te avisemos');
    expect(
      parrafo(p, 'Este teléfono ya puede aprobar. Cuando tu servidor pida algo, te llega un aviso. Sin avisos tendrás que abrir la app para ver si hay algo.'),
    ).toBeDefined();
    expect(botones(p)).toEqual([['Activar avisos', 'btn'], ['Ahora no', 'btn btn-b']]);
    expect(conClase(p, 'aparte').children.map((x) => x.textContent)).toEqual(['Ahora no']);
    expect(p.textContent).not.toContain('iPhone');
    await botonCon(p, 'Activar avisos')!.click();
    await botonCon(p, 'Ahora no')!.click();
    expect(hechos).toEqual(['activar', 'no']);
  });
});

describe('conexion a medias', () => {
  it('dice que esperar y deja empezar de nuevo', async () => {
    let otra = 0;
    const p = el_(PC.pantallaConexionAMedias({ alEmpezarDeNuevo: () => void otra++ }));
    expect(h1(p)).toBe('La conexión quedó a medias');
    expect(parrafo(p, 'Si ya escribiste el código en tu servidor, espera aquí unos segundos. Si no, empieza de nuevo.')).toBeDefined();
    expect(conClase(p, 'espera').textContent).toBe('Esperando a tu servidor…');
    expect(botones(p)).toEqual([['Empezar de nuevo', 'btn btn-b']]);
    await botonCon(p, 'Empezar de nuevo')!.click();
    expect(otra).toBe(1);
  });
});

describe('conectado', () => {
  it('lo dice y lleva al inicio', async () => {
    let siguio = 0;
    const p = el_(PC.pantallaConectado({ alSeguir: () => void siguio++ }));
    expect(h1(p)).toBe('Listo. Este teléfono ya aprueba.');
    expect(parrafo(p, 'Cuando tu servidor pida algo, lo verás en Inicio con su detalle. Aprobar pide tu huella; decir que no, no.')).toBeDefined();
    expect(botones(p)).toEqual([['Ir al inicio', 'btn']]);
    await botonCon(p, 'Ir al inicio')!.click();
    expect(siguio).toBe(1);
  });
});

describe('ninguna pantalla de conectar usa las palabras de antes', () => {
  const nada = async () => undefined;
  const pantallas: Array<[string, () => HTMLElement]> = [
    ['antes de empezar', () => PC.pantallaAntesDeEmpezar({ alVolver: () => undefined, alPegar: nada })],
    ['enlace no valido', () => PC.pantallaEnlaceInvalido({ alInicio: () => undefined })],
    ['paso 1', () => PC.pantallaCrearLlave({ yaConectado: true, iphone: true, alCrear: nada, alCancelar: () => undefined })],
    ['paso 2', () => PC.pantallaCodigo({ codigo: '123456', alCancelar: () => undefined })],
    ['paso 3', () => PC.pantallaConfirmar({ alTerminar: nada, alEmpezarDeNuevo: () => undefined })],
    ['paso 4', () => PC.pantallaDejarAvisar({ alActivar: nada, alAhoraNo: () => undefined })],
    ['instalar en iPhone', () => PC.pantallaInstalarIphone({ alCopiar: nada, alSeguirSinInstalar: () => undefined })],
    ['instalar en Android', () => PC.pantallaInstalarAndroid({ alInstalar: nada, alAhoraNo: () => undefined })],
    ['a medias', () => PC.pantallaConexionAMedias({ alEmpezarDeNuevo: () => undefined })],
    ['conectado', () => PC.pantallaConectado({ alSeguir: () => undefined })],
  ];
  for (const [nombre, pinta] of pantallas) {
    it(nombre, async () => {
      const p = el_(pinta());
      expect(sinOrden(p)).not.toMatch(PROHIBIDAS);
      for (const abrir of ['Cancelar', 'Empezar de nuevo']) {
        const b = botonCon(p, abrir);
        if (b && nombre.startsWith('paso') && nombre !== 'paso 1') await b.click();
      }
      expect(sinOrden(p)).not.toMatch(PROHIBIDAS);
    });
  }
});
