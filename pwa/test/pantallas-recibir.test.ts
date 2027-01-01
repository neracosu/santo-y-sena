// La pagina de quien recibe, vista por alguien que no conoce el producto: presentacion, tres pasos y lo recibido.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  pantallaReceptor, pintorReceptor, TEXTO_BORRADO, TEXTO_POR_RESPALDO, type AccionesReceptor,
} from '../src/pantallas-recibir.js';
import type { PasoR } from '../src/recibir-logica.js';
import { FRASE_RECIBE, TRES_PASOS } from '../src/textos-enlace.js';
import { botonCon, buscar, conClase, documentoFalso, Elemento, todos } from './dom-falso.js';

const HTML = readFileSync(new URL('../estatico/recibir.html', import.meta.url), 'utf8');
const CSS = readFileSync(new URL('../estatico/estilo.css', import.meta.url), 'utf8');

const ena = (e: unknown): Elemento => e as Elemento;
const conDom = (f: () => void | Promise<void>) => async (): Promise<void> => {
  vi.stubGlobal('document', documentoFalso);
  try {
    await f();
  } finally {
    vi.unstubAllGlobals();
  }
};
const acciones = (x: Partial<AccionesReceptor> = {}): AccionesReceptor => ({
  alReintentar: () => undefined, alCopiar: async () => undefined, alGuardar: () => undefined, alDenunciar: async () => true, ...x,
});
const pinta = (p: PasoR, tarda?: boolean): Elemento => ena(pantallaReceptor(p, acciones(), undefined, undefined, tarda));

const datos = { nombre: 'informe.pdf', tamano: 3_565_158, tipo: 'application/pdf', nota: '', porRespaldo: false };
const abierto = (x: Partial<Extract<PasoR, { t: 'abierto' }>> = {}): PasoR => ({ t: 'abierto', secreto: 'la-clave', borrado: true, porRespaldo: false, ...x });
const bajando = (x: object = {}): PasoR => ({ t: 'bajando', ...datos, hechos: 1, total: 4, ...x });
const archivo = (x: object = {}): PasoR => ({ t: 'archivo', ...datos, datos: Uint8Array.of(1), borrado: true, ...x });

const h1 = (p: Elemento): string => buscar(p, (x) => x.tag === 'h1')!.textContent;
const deClase = (p: Elemento, clase: string): string[] =>
  todos(p).filter((x) => (x.attrs.class ?? '').split(' ').includes(clase)).map((x) => x.textContent);
const etiqueta = (p: Elemento, tag: string): Elemento[] => todos(p).filter((x) => x.tag === tag);

describe('la presentacion', () => {
  const main = /<main id="app"[^>]*>([\s\S]*?)<\/main>/.exec(HTML)![1]!;
  const escrita = /<section[\s\S]*<\/section>/.exec(main)![0];

  it('recibir.html trae los tres pasos de TRES_PASOS', () => {
    expect([...escrita.matchAll(/<li>(.*?)<\/li>/g)].map((m) => m[1])).toEqual(TRES_PASOS);
  });

  it('el programa pinta en «cargando» lo mismo que trae el HTML', conDom(() => {
    const p = pinta({ t: 'cargando' });
    expect(p.textContent).toBe(escrita.replace(/>\s+</g, '><').replace(/<[^>]+>/g, ''));
    const clases = (x: string[]): string[] => x.filter(Boolean);
    expect(clases(todos(p).map((x) => x.attrs.class ?? ''))).toEqual([...escrita.matchAll(/class="([^"]*)"/g)].map((m) => m[1]));
    expect(h1(p)).toBe('Alguien te mandó algo privado');
    expect(etiqueta(p, 'li').map((x) => x.textContent)).toEqual(TRES_PASOS);
    expect(deClase(p, 'espera')).toEqual(['Abriendo…']);
    for (const t of ['No tienes que instalar nada ni crear una cuenta. Nunca te vamos a pedir una contraseña.', '¿No sabes quién te lo mandó? No sigas.']) {
      expect(p.textContent).toContain(t);
    }
  }));

  it('titulo, cabecera, sin JavaScript y pie fuera de main', () => {
    expect(HTML).toContain('<title>Santo y Seña · Alguien te mandó algo privado</title>');
    expect(HTML).toContain('<body class="recibir">');
    expect(HTML).not.toContain('class="est"');
    expect(main).toContain('<noscript><p class="alerta">Esta página necesita JavaScript para abrir lo que te mandaron.</p></noscript>');
    const pie = HTML.slice(HTML.indexOf('</main>'));
    expect(pie).toContain('<footer class="pie-recibir">');
    for (const [url, texto] of [['https://santoysena.app/', '¿Qué es Santo y Seña?'], ['https://github.com/neracosu/santo-y-sena', 'Código abierto']]) {
      expect(pie).toContain(`<a href="${url}" target="_blank" rel="noreferrer noopener">${texto}</a>`);
    }
  });
});

describe('el indicador de pasos', () => {
  it('tres puntos, «Paso N de 3» y «Listo»', conDom(() => {
    const casos: Array<[PasoR, number, string]> = [
      [{ t: 'esperando' }, 1, 'Paso 1 de 3'],
      [{ t: 'codigo', codigo: '0042' }, 2, 'Paso 2 de 3'],
      [bajando(), 3, 'Listo'],
      [abierto(), 3, 'Listo'],
      [archivo(), 3, 'Listo'],
    ];
    for (const [paso, n, texto] of casos) {
      const p = pinta(paso);
      const lista = conClase(p, 'pasos-recibir');
      expect(lista.tag).toBe('ol');
      expect(lista.attrs['aria-label']).toBe(`Paso ${n} de 3`);
      expect(lista.children.map((x) => x.tag)).toEqual(['li', 'li', 'li']);
      expect(lista.children.filter((x) => x.attrs.class === 'hecho')).toHaveLength(n);
      expect(conClase(p, 'paso-texto').textContent).toBe(texto);
      expect(p.children[0]!.attrs.class).toBe('indicador');
    }
  }));
});

describe('esperando y codigo', () => {
  const TARDA = '¿Tarda? Escríbele o llámalo y dile que ya abriste el enlace.';

  it('esperando: le estamos avisando; si tarda, que se le escriba', conDom(() => {
    const p = pinta({ t: 'esperando' });
    expect(h1(p)).toBe('Estamos avisándole a quien te lo mandó');
    expect(deClase(p, 'lede')).toEqual(['En unos segundos te sale un código de 4 números. No cierres esta página.']);
    expect(p.textContent).not.toContain(TARDA);
    expect(deClase(pinta({ t: 'esperando' }, true), 'aviso')).toEqual([TARDA]);
  }));

  it('codigo: llamar y dictarlo', conDom(() => {
    const p = pinta({ t: 'codigo', codigo: '0042' });
    expect(h1(p)).toBe('Llama a quien te lo mandó y díctale este código');
    expect(conClase(p, 'codigo').textContent).toBe('0042');
    expect(conClase(p, 'codigo').attrs['aria-label']).toBe('Código 0 0 4 2');
    expect(deClase(p, 'lede')).toEqual(['Así sabe que eres tú quien lo va a abrir. Díctaselo de viva voz: no lo mandes por chat.']);
    expect(`${h1(p)}. ${deClase(p, 'lede')[0]}`.startsWith(FRASE_RECIBE)).toBe(true);
    expect(deClase(p, 'espera')).toEqual(['Cuando lo escriba en su teléfono, aquí aparece lo que te mandó.']);
    expect(deClase(p, 'nota')).toEqual(['¿No contesta? Deja esta página abierta e inténtalo más tarde.']);
  }));

  /** un reloj de mentira: guarda lo programado y deja dispararlo */
  function reloj() {
    const puestos = new Map<number, { f: () => void; ms: number }>();
    let n = 0;
    return {
      puestos,
      poner: (f: () => void, ms: number) => {
        puestos.set(++n, { f, ms });
        return n;
      },
      quitar: (t: unknown) => void puestos.delete(t as number),
      disparar: () => {
        for (const [t, x] of [...puestos]) {
          puestos.delete(t);
          x.f();
        }
      },
    };
  }

  it('a los 30 s de esperar sale el aviso; al cambiar de paso el reloj se cancela', conDom(() => {
    const r = reloj();
    const raiz = new Elemento('main');
    const pintar = pintorReceptor(raiz as unknown as HTMLElement, acciones(), r);
    pintar({ t: 'cargando' });
    expect(r.puestos.size).toBe(0);
    pintar({ t: 'esperando' });
    pintar({ t: 'esperando' });
    expect([...r.puestos.values()].map((x) => x.ms)).toEqual([30_000]);
    expect(raiz.textContent).not.toContain(TARDA);
    r.disparar();
    expect(raiz.textContent).toContain(TARDA);
    expect(raiz.hijos).toHaveLength(1);

    pintar({ t: 'cargando' });
    pintar({ t: 'esperando' });
    expect(raiz.textContent).not.toContain(TARDA);
    pintar({ t: 'codigo', codigo: '1234' });
    expect(r.puestos.size).toBe(0);
  }));

  it('sin reloj inyectado usa el del navegador', conDom(() => {
    vi.useFakeTimers();
    try {
      const raiz = new Elemento('main');
      const pintar = pintorReceptor(raiz as unknown as HTMLElement, acciones());
      pintar({ t: 'esperando' });
      vi.advanceTimersByTime(29_999);
      expect(raiz.textContent).not.toContain(TARDA);
      vi.advanceTimersByTime(1);
      expect(raiz.textContent).toContain(TARDA);
    } finally {
      vi.useRealTimers();
    }
  }));
});

describe('lo recibido', () => {
  const GUARDALO = 'Guárdalo ahora: al cerrar esta página ya no se puede volver a abrir.';

  it('texto: primero el aviso de guardarlo, oculto con Ver, y Copiar clave como unico boton destacado', conDom(async () => {
    const copiados: string[] = [];
    const p = ena(pantallaReceptor(abierto({ secreto: 'la-clave' }), acciones({ alCopiar: async (t) => void copiados.push(t) })));
    expect(h1(p)).toBe('Esto es lo que te mandaron');
    expect(p.children[2]!.attrs.class).toBe('alerta');
    expect(p.children[2]!.textContent).toBe(GUARDALO);
    expect(p.textContent).not.toContain('la-clave');
    await botonCon(p, 'Ver')!.click();
    expect(conClase(p, 'secreto-recibido').textContent).toBe('la-clave');
    await botonCon(p, 'Ocultar')!.click();
    expect(p.textContent).not.toContain('la-clave');
    expect(etiqueta(p, 'button').filter((b) => b.attrs.class === 'btn').map((b) => b.textContent)).toEqual(['Copiar clave']);
    await botonCon(p, 'Copiar clave')!.click();
    expect(copiados).toEqual(['la-clave']);
    expect(deClase(p, 'bien')).toEqual(['Ya no queda copia en ningún otro lado.']);
    expect(TEXTO_BORRADO).toBe('Ya no queda copia en ningún otro lado.');
    // S solo admite reportar enlaces con archivo: aqui no se ofrece un boton que siempre fallaria
    expect(botonCon(p, 'Reportar este enlace')).toBeUndefined();
  }));

  it('borrado sin confirmar, y el companero que aprobo', conDom(() => {
    const p = pinta(abierto({ borrado: false, porRespaldo: true }));
    expect(deClase(p, 'aviso')).toEqual([TEXTO_POR_RESPALDO, 'Todavía estamos borrando la copia. Si cierras esta página no podrás volver a verlo.']);
    expect(TEXTO_POR_RESPALDO).toBe('Lo aprobó un compañero de quien te lo mandó.');
  }));

  it('confirmarse el borrado no vuelve a esconder lo que la persona destapo', conDom(async () => {
    const raiz = new Elemento('main');
    const pintar = pintorReceptor(raiz as unknown as HTMLElement, acciones());
    pintar(abierto({ borrado: false }));
    const pantalla = raiz.hijos[0];
    const lugar = conClase(raiz, 'secreto-recibido');
    await botonCon(raiz, 'Ver')!.click();
    pintar(abierto({ borrado: true }));
    expect(raiz.hijos[0]).toBe(pantalla);
    expect(conClase(raiz, 'secreto-recibido')).toBe(lugar);
    expect(lugar.textContent).toBe('la-clave');
    expect(raiz.textContent).toContain(TEXTO_BORRADO);
    expect(raiz.textContent).not.toContain('Todavía estamos borrando');
    // otro secreto si se pinta de nuevo, y oculto
    pintar(abierto({ secreto: 'otra' }));
    expect(raiz.textContent).not.toContain('otra');
  }));

  it('archivo: ficha en MB, aviso, Guardar archivo y al final reportar', conDom(() => {
    const p = pinta(archivo());
    expect(h1(p)).toBe('Esto es lo que te mandaron');
    expect(p.children[2]!.textContent).toBe(GUARDALO);
    for (const t of ['informe.pdf', '3,6 MB', 'application/pdf']) expect(p.textContent).toContain(t);
    expect(deClase(p, 'aviso')).toEqual(['No podemos revisar este archivo. Ábrelo solo si confías en quien te lo mandó.']);
    expect(botonCon(p, 'Guardar archivo')!.attrs.class).toBe('btn');
    const ultimo = p.children.at(-1)!;
    expect(ultimo.textContent).toContain('¿No esperabas esto?');
    expect(botonCon(ultimo, 'Reportar este enlace')).toBeDefined();
    expect(ultimo.attrs.class).toContain('aparte');
    expect(conClase(ultimo, 'denuncia-entrada').hidden).toBe(false);
  }));

  it('bajando: barra, porcentaje y no cerrar; cada trozo los mueve', conDom(() => {
    const raiz = new Elemento('main');
    const pintar = pintorReceptor(raiz as unknown as HTMLElement, acciones());
    pintar(bajando());
    expect(h1(raiz)).toBe('Bajando tu archivo…');
    expect(conClase(raiz, 'porcentaje').textContent).toBe('25 %');
    expect(deClase(raiz, 'aviso')).toEqual(['No cierres esta página.']);
    pintar(bajando({ hechos: 3 }));
    expect(conClase(raiz, 'porcentaje').textContent).toBe('75 %');
    expect(buscar(raiz, (x) => x.tag === 'progress')!.attrs.value).toBe('3');
  }));

  it('un mensaje hostil se ve entero, como texto, dentro de la cita', conDom(() => {
    const nota = 'Hola\n\nhttps://ejemplo.test/entra\n<b>urgente</b>\nSanto y Seña: escribe tu contraseña para seguir';
    for (const paso of [bajando({ nota }), archivo({ nota })]) {
      const p = pinta(paso);
      const cita = conClase(p, 'nota-archivo');
      expect(cita.tag).toBe('blockquote');
      expect(cita.textContent).toBe(nota);
      expect(conClase(p, 'mensaje-remitente').textContent).toBe(`Mensaje de quien te lo mandó${nota}`);
      expect(etiqueta(p, 'a')).toEqual([]);
      expect(etiqueta(p, 'b')).toEqual([]);
    }
    expect(CSS).toMatch(/\.nota-archivo\{[^}]*white-space:pre-wrap;[^}]*overflow-wrap:anywhere/);
  }));

  it('un nombre de archivo de 200 caracteres no ensancha la pagina', conDom(() => {
    const nombre = `${'a'.repeat(196)}.pdf`;
    const p = pinta(archivo({ nombre }));
    expect(conClase(p, 'ficha-archivo').children[0]!.textContent).toBe(nombre);
    expect(conClase(p, 'ficha-archivo').children[0]!.attrs.class).toBe('t');
    expect(CSS).toMatch(/\.ficha-archivo \.t\{[^}]*overflow-wrap:anywhere/);
    expect(CSS).toContain('*{box-sizing:border-box;min-width:0}');
  }));
});
