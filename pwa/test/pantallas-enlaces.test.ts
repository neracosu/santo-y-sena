// Pantallas de los enlaces (quien envia, en la app; quien recibe, en /i/<id>) sobre el DOM de mentira, y el texto del aviso push.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { etiquetaAviso, opcionesAviso, textoAviso } from '../src/aviso.js';
import { TEXTO_APROBADA_ARCHIVO, TEXTO_ESTADO, type EnlaceVisto } from '../src/enlaces.js';
import { cortarSubidaAlSalir, detenerOAvisar, noSeInterrumpe, repintadoLibre, responderReintento, NavegacionAplazada, sigueEnFormulario } from '../src/durante-subida.js';
import { TEXTO_SUBIDA_CANCELADA } from '../src/subida.js';
import { cancelarHojas, hojaAbierta, olvidarHojas, trasLaHoja, vigilarHojas } from '../src/dom.js';
import * as E from '../src/pantallas-enlaces.js';
import { cuerpoDelMensaje, enlaceRecortado, mensajeConEnlace, TRES_LINEAS } from '../src/textos-enlace.js';
import { pantallaReceptor } from '../src/pantallas-recibir.js';
import { botonCon, buscar, conClase, documentoFalso, Elemento, todos } from './dom-falso.js';

const hoja = (r: Elemento): Elemento | undefined => buscar(r, (x) => x.attrs.role === 'alertdialog');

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
const AHORA = 1_800_000_000_000;
/** los textos propios de quien usa la pantalla del enlace creado para otra cosa (la invitacion a un equipo) */
const INVITACION = { eti: 'Equipo', titulo: 'Invitación creada', lede: 'Mándale este enlace a tu compañero.', listo: 'Ir a mis enlaces' };
/** la persona escribe (o pega) en un campo */
const escribir = (campo: Elemento, valor: string): void => {
  campo.value = valor;
  campo.dispatchEvent({ type: 'input' });
};
const enlace = (x: Partial<EnlaceVisto> = {}): EnlaceVisto => ({
  id: 'AAAAAAAAAAAAAAAAAAAAAA', nota: 'para Santiago', creada: AHORA / 1000 - 60, vence: AHORA / 1000 + 3600, estado: 'abierta', texto: 'Todavía nadie lo ha abierto',
  fallos: 0, viva: true, respaldos: 0, porRespaldo: false, ...x,
});
const pendiente = (lista: boolean, filtrada = false): EnlaceVisto =>
  enlace({ estado: filtrada ? 'filtrada' : 'pendiente', texto: 'Ya lo abrieron: falta que lo apruebes', solicitud: { navegador: 'Chrome en Android', desde: AHORA - 5000, lista, filtrada } });

describe('aviso push de los enlaces', () => {
  it('{"t":"enlace"} dice «Alguien abrió tu enlace» y no pisa a los otros avisos', () => {
    expect(textoAviso('{"t":"enlace"}')).toBe('Alguien abrió tu enlace');
    expect(etiquetaAviso('{"t":"enlace"}')).toBe('santo-enlace');
    expect(textoAviso('{"t":"hay-algo"}')).toBe('Hay algo que aprobar');
    expect(etiquetaAviso('{"t":"hay-algo"}')).toBe('santo-aprobar');
  });

  it('un segundo aviso del mismo tipo vuelve a sonar (renotify), cada clase con su etiqueta', () => {
    expect(opcionesAviso(null)).toEqual({ body: textoAviso(null), tag: 'santo-aprobar', renotify: true, icon: 'icono-192.png' });
    for (const [carga, tag] of [
      ['{"t":"enlace"}', 'santo-enlace'],
      ['{"t":"aviso"}', 'santo-aviso'],
    ] as const) {
      expect(opcionesAviso(carga)).toEqual({ body: textoAviso(carga), tag, renotify: true, icon: 'icono-192.png' });
    }
  });
});

describe('E: crear', () => {
  it('manda el secreto, la nota y la vigencia (72 h por omision) y vacia el campo del secreto', conDom(async () => {
    const enviados: unknown[] = [];
    const p = ena(E.pantallaCrearEnlace({ alCrear: async (f) => void enviados.push(f), alVolver: () => undefined }));
    const secreto = conClase(p, 'campo-secreto');
    const nota = conClase(p, 'campo-nota');
    const vigencia = conClase(p, 'campo-vigencia');
    expect(vigencia.value).toBe('72h');
    expect(todos(vigencia).filter((x) => x.tag === 'option').map((x) => [x.attrs.value, x.textContent])).toEqual([['24h', '24 horas'], ['72h', '3 días'], ['7d', '7 días']]);
    expect(p.textContent).toContain('Si borras los datos de este navegador pierdes tus enlaces pendientes.');
    secreto.value = 'clave-123';
    nota.value = 'para Santiago';
    vigencia.value = '7d';
    await botonCon(p, 'Crear enlace')!.click();
    expect(enviados).toEqual([{ secreto: 'clave-123', nota: 'para Santiago', vigencia: '7d', respaldos: [] }]);
    expect(secreto.value).toBe('');
    // el secreto nunca queda en un atributo
    expect(JSON.stringify(todos(p).map((x) => x.attrs))).not.toContain('clave-123');
  }));

  it('si crear falla, el motivo se muestra y lo escrito no se pierde', conDom(async () => {
    const p = ena(E.pantallaCrearEnlace({ alCrear: async () => { throw new Error('El secreto no puede estar vacío.'); }, alVolver: () => undefined }));
    conClase(p, 'campo-secreto').value = 'x';
    await botonCon(p, 'Crear enlace')!.click();
    expect(buscar(p, (x) => x.attrs.role === 'alert')!.textContent).toBe('El secreto no puede estar vacío.');
    expect(conClase(p, 'campo-secreto').value).toBe('x');
  }));
});

describe('E: «¿Qué quieres mandar?»', () => {
  const pintar = (o: Partial<Parameters<typeof E.pantallaCrearEnlace>[0]> = {}): Elemento =>
    ena(E.pantallaCrearEnlace({ alCrear: async () => undefined, alVolver: () => undefined, ...o }));
  const pestanas = (p: Elemento): Elemento[] => todos(p).filter((x) => x.attrs.role === 'tab');
  const detalles = (p: Elemento): Elemento & { open?: boolean } => buscar(p, (x) => x.tag === 'details')!;
  const resumen = (p: Elemento): string => buscar(p, (x) => x.tag === 'summary')!.textContent;
  const cambiar = (campo: Elemento, f: () => void): void => {
    f();
    campo.dispatchEvent({ type: 'change' });
  };

  it('titulo, dos pestanas, un campo, la promesa de privacidad y un solo boton destacado', conDom(async () => {
    const p = pintar({ tope: { tope: 25_000_000, conPlan: false } });
    expect(botonCon(p, '‹ Volver')).toBeDefined();
    expect(buscar(p, (x) => x.tag === 'h1')!.textContent).toBe('¿Qué quieres mandar?');
    expect(pestanas(p).map((x) => [x.textContent, x.attrs['aria-selected']])).toEqual([['Escribir', 'true'], ['Archivo', 'false']]);
    const texto = conClase(p, 'campo-secreto');
    const adjunto = conClase(p, 'panel-archivo');
    const mensaje = conClase(p, 'campo-del-mensaje');
    expect(texto.attrs.placeholder).toBe('Escribe aquí la clave o el mensaje');
    expect([texto.hidden, adjunto.hidden, mensaje.hidden]).toEqual([false, true, true]);
    expect(conClase(p, 'promesa').textContent).toBe('Solo lo verá esa persona, y solo cuando tú lo apruebes. Nosotros no podemos leerlo.');
    expect(todos(p).filter((x) => x.attrs.class === 'btn').map((x) => x.textContent)).toEqual(['Crear enlace']);
    expect(p.textContent).toContain('Hasta 25 MB');
    for (const no of ['Se cifra', 'servidor', 'KiB', 'MiB', 'Enviar una clave']) expect(p.textContent).not.toContain(no);
    await botonCon(p, 'Archivo')!.click();
    expect(pestanas(p).map((x) => x.attrs['aria-selected'])).toEqual(['false', 'true']);
    expect([texto.hidden, adjunto.hidden, mensaje.hidden]).toEqual([true, false, false]);
  }));

  it('sin archivos no hay pestanas a la vista', conDom(async () => {
    for (const tope of [() => null, async () => { throw new Error('sin red'); }]) {
      const p = pintar({ tope: tope() });
      await new Promise((ok) => setTimeout(ok, 0));
      expect(conClase(p, 'pestanas-envio').hidden).toBe(true);
    }
  }));

  it('«Mas opciones» entra cerrado, con sus campos en orden y 3 dias elegido', conDom(() => {
    const p = pintar();
    expect(detalles(p).open).toBeFalsy();
    expect(resumen(p)).toBe('Más opciones');
    const rotulos = todos(detalles(p)).filter((x) => x.tag === 'label').map((x) => x.children[0]!.textContent);
    expect(rotulos).toEqual(['Mensaje para quien lo recibe (opcional)', 'Nombre para tu lista (opcional; solo lo ves tú)', 'El enlace dura']);
    expect(conClase(p, 'campo-vigencia').value).toBe('72h');
  }));

  it('el resumen dice lo elegido cuando no es lo de omision', conDom(() => {
    const p = pintar({ respaldo: { candidatos: [{ ik: 'a', nombre: 'Beto', huella: 'BBBB', repetido: false }, { ik: 'b', nombre: 'Caro', huella: 'CCCC', repetido: false }] as never, tope: null } });
    const vigencia = conClase(p, 'campo-vigencia');
    cambiar(vigencia, () => { vigencia.value = '7d'; });
    expect(resumen(p)).toBe('Más opciones · vence en 7 días');
    const interruptor = conClase(p, 'campo-respaldo');
    const [uno, dos] = todos(p).filter((x) => x.attrs.class === 'campo-companero');
    cambiar(interruptor, () => { interruptor.checked = true; });
    cambiar(uno!, () => { uno!.checked = true; });
    expect(resumen(p)).toBe('Más opciones · vence en 7 días · 1 compañero');
    cambiar(dos!, () => { dos!.checked = true; });
    cambiar(vigencia, () => { vigencia.value = '24h'; });
    expect(resumen(p)).toBe('Más opciones · vence en 24 horas · 2 compañeros');
    cambiar(interruptor, () => { interruptor.checked = false; });
    cambiar(vigencia, () => { vigencia.value = '72h'; });
    expect(resumen(p)).toBe('Más opciones');
  }));

  it('la promesa cambia al marcar «Un compañero puede aprobar por mí», y vuelve al desmarcar', conDom(() => {
    const p = pintar({ respaldo: { candidatos: [{ ik: 'a', nombre: 'Beto', huella: 'BBBB', repetido: false }] as never, tope: null } });
    const sola = 'Solo lo verá esa persona, y solo cuando tú lo apruebes. Nosotros no podemos leerlo.';
    const interruptor = conClase(p, 'campo-respaldo');
    expect(conClase(p, 'promesa').textContent).toBe(sola);
    cambiar(interruptor, () => { interruptor.checked = true; });
    expect(conClase(p, 'promesa').textContent).toBe('Solo lo verá esa persona, y solo cuando lo apruebes tú o un compañero que elijas. Nosotros no podemos leerlo.');
    cambiar(interruptor, () => { interruptor.checked = false; });
    expect(conClase(p, 'promesa').textContent).toBe(sola);
  }));

  it('sin texto no se crea nada y se dice en palabras de la pantalla', conDom(async () => {
    let enviados = 0;
    const p = pintar({ alCrear: async () => void enviados++ });
    await botonCon(p, 'Crear enlace')!.click();
    expect(conClase(p, 'alerta').textContent).toBe('Escribe lo que quieres mandar.');
    expect(enviados).toBe(0);
  }));

  it('un error de un campo de dentro abre «Mas opciones»; uno de fuera no', conDom(async () => {
    let enviados = 0;
    const p = pintar({ alCrear: async () => void enviados++, respaldo: { candidatos: [{ ik: 'a', nombre: 'Beto', huella: 'BBBB', repetido: false }] as never, tope: 1 } });
    conClase(p, 'campo-secreto').value = 'x'.repeat(65_537);
    await botonCon(p, 'Crear enlace')!.click();
    expect(conClase(p, 'alerta').textContent).toBe('El texto es demasiado largo. Acórtalo.');
    expect(detalles(p).open).toBeFalsy();
    conClase(p, 'campo-secreto').value = 'x';
    conClase(p, 'campo-respaldo').checked = true;
    await botonCon(p, 'Crear enlace')!.click();
    expect(conClase(p, 'alerta').textContent).toContain('Elige al menos un compañero');
    expect(detalles(p).open).toBe(true);
    expect(enviados).toBe(0);
  }));

  it('un mensaje demasiado largo para un archivo se dice y abre «Mas opciones»', conDom(async () => {
    let enviados = 0;
    const p = pintar({ alCrear: async () => void enviados++, tope: { tope: 1_000_000, conPlan: false } });
    await botonCon(p, 'Archivo')!.click();
    conClase(p, 'campo-archivo').elegir({ name: 'a.txt', size: 10 });
    conClase(p, 'campo-mensaje').value = 'ñ'.repeat(2049);
    await botonCon(p, 'Crear enlace')!.click();
    expect(buscar(p, (x) => x.attrs.role === 'alert' && !x.hidden)!.textContent).toBe('El mensaje es demasiado largo. Acórtalo.');
    expect(detalles(p).open).toBe(true);
    expect(enviados).toBe(0);
  }));
});

const MIB = 1024 * 1024;
const archivo = (name: string, size: number): File => ({ name, size, type: '' }) as File;

describe('E: el tamano en palabras', () => {
  it('en MB: menos de 1 MB, un decimal con coma sin «,0», y sin decimales desde 10 MB', () => {
    const casos: Array<[number, string]> = [
      [0, 'menos de 1 MB'], [999_999, 'menos de 1 MB'], [1_000_000, '1 MB'], [3_565_158, '3,6 MB'],
      [9_940_000, '9,9 MB'], [10_400_000, '10 MB'], [25_000_000, '25 MB'],
    ];
    for (const [n, t] of casos) expect(E.textoTamano(n)).toBe(t);
  });
});

describe('E: crear con archivo', () => {
  const pestana = (p: Elemento, nombre: string): Promise<void> => botonCon(p, nombre)!.click();
  const crear = (o: Partial<Parameters<typeof E.pantallaCrearEnlace>[0]> = {}, enviados: E.FormEnlace[] = []): Elemento =>
    ena(E.pantallaCrearEnlace({ alCrear: async (f) => void enviados.push(f), alVolver: () => undefined, tope: { tope: MIB, conPlan: false }, ...o }));

  it('el boton dice el tope, y si viene del plan del equipo', conDom(() => {
    const p = crear();
    expect(botonCon(p, 'Adjuntar un archivo')).toBeDefined();
    expect(p.textContent).toContain('Hasta 1 MB por archivo.');
    expect(crear({ tope: { tope: 25 * MIB, conPlan: false } }).textContent).toContain('Hasta 26 MB');
    expect(crear({ tope: { tope: 12 * MIB, conPlan: true } }).textContent).toContain('Hasta 12 MB por archivo (plan de tu equipo).');
  }));

  it('sin tope, mientras se pregunta o si la pregunta falla no hay boton y el texto se envia igual', conDom(async () => {
    const enviados: E.FormEnlace[] = [];
    for (const tope of [() => null, () => new Promise<null>(() => undefined), async () => null, async () => { throw new Error('sin red'); }]) {
      const p = crear({ tope: tope() }, enviados);
      await new Promise((ok) => setTimeout(ok, 0));
      expect(botonCon(p, 'Adjuntar un archivo')).toBeUndefined();
      expect(p.textContent).not.toContain('por archivo');
      expect(buscar(p, (x) => x.attrs.role === 'alert')!.hidden).toBe(true);
      conClase(p, 'campo-secreto').value = 'clave';
      await botonCon(p, 'Crear enlace')!.click();
    }
    expect(enviados).toHaveLength(4);
    expect(enviados[3]).toEqual({ secreto: 'clave', nota: '', vigencia: '72h', respaldos: [] });
  }));

  it('el boton aparece al llegar el tope sin tocar lo que ya se escribio', conDom(async () => {
    let llega!: (t: { tope: number; conPlan: boolean }) => void;
    const p = crear({ tope: new Promise((ok) => { llega = ok; }) });
    const campo = conClase(p, 'campo-secreto');
    campo.value = 'a medio escribir';
    expect(botonCon(p, 'Adjuntar un archivo')).toBeUndefined();
    llega({ tope: MIB, conPlan: false });
    await new Promise((ok) => setTimeout(ok, 0));
    expect(botonCon(p, 'Adjuntar un archivo')).toBeDefined();
    expect(conClase(p, 'campo-secreto')).toBe(campo);
    expect(campo.value).toBe('a medio escribir');
  }));

  it('ni el tope que llega ni quitar el archivo rehabilitan «Crear enlace» mientras se envia', conDom(async () => {
    let llega!: (t: { tope: number; conPlan: boolean }) => void;
    let termina!: () => void;
    const p = crear({ tope: new Promise((ok) => { llega = ok; }), alCrear: () => new Promise<void>((ok) => { termina = ok; }) });
    const boton = botonCon(p, 'Crear enlace')!;
    conClase(p, 'campo-secreto').value = 'clave';
    const envio = boton.click();
    llega({ tope: MIB, conPlan: false });
    await new Promise((ok) => setTimeout(ok, 0));
    expect(botonCon(p, 'Adjuntar un archivo')).toBeDefined();
    expect(boton.disabled).toBe(true);
    await pestana(p, 'Archivo');
    conClase(p, 'campo-archivo').elegir(archivo('contrato.pdf', 10));
    await botonCon(p, 'Quitar')!.click();
    expect(boton.disabled).toBe(true);
    termina();
    await envio;
    expect(boton.disabled).toBe(false);
  }));

  it('un archivo que no se puede enviar, elegido mientras se envia, sigue bloqueado cuando el envio termina', conDom(async () => {
    for (const falla of [false, true]) {
      for (const [size, texto] of [[3 * MIB, 'Este archivo es demasiado grande. El máximo es 1 MB.'], [0, 'El archivo está vacío.']] as const) {
        let veces = 0;
        let termina!: () => void;
        const p = crear({
          alCrear: () => {
            veces++;
            return new Promise<void>((ok, mal) => { termina = () => (falla ? mal(new Error(TEXTO_SUBIDA_CANCELADA)) : ok()); });
          },
        });
        await pestana(p, 'Archivo');
        const b = botonCon(p, 'Crear enlace')!;
        conClase(p, 'campo-archivo').elegir(archivo('bueno.txt', 10));
        const envio = b.click();
        conClase(p, 'campo-archivo').elegir(archivo('a.bin', size));
        termina();
        await envio;
        expect(b.disabled).toBe(true);
        expect(p.textContent).toContain(texto);
        // aunque el toque llegara igual, no se envia
        b.disabled = false;
        await b.click();
        expect(veces).toBe(1);
        expect(b.disabled).toBe(true);
        await botonCon(p, 'Quitar')!.click();
        expect(b.disabled).toBe(false);
      }
    }
  }));

  it('el maximo se dice hacia abajo, y bajo 1 MB en KB', () => {
    const casos: Array<[number, string]> = [
      [512 * 1024, '524 KB'], [999_999, '999 KB'], [MIB, '1 MB'], [1_150_000, '1,1 MB'], [5 * MIB, '5,2 MB'],
      [10 * MIB, '10 MB'], [12 * MIB, '12 MB'], [25_999_999, '25 MB'],
    ];
    for (const [n, t] of casos) expect(E.textoMaximo(n)).toBe(t);
  });

  it('el rechazo no dice un peso que se confunda con el maximo', conDom(() => {
    const motivo = (size: number, tope: number): string => {
      const p = crear({ tope: { tope, conPlan: false } });
      void pestana(p, 'Archivo');
      conClase(p, 'campo-archivo').elegir(archivo('a.bin', size));
      return conClase(p, 'adjunto').hijos.at(-1)!.textContent;
    };
    expect(motivo(1_048_577, MIB)).toBe('Este archivo es demasiado grande. El máximo es 1 MB.');
    expect(motivo(12_800_000, 12 * MIB)).toBe('Este archivo es demasiado grande. El máximo es 12 MB.');
    expect(motivo(600_000, 512 * 1024)).toBe('Este archivo es demasiado grande. El máximo es 524 KB.');
  }));

  it('el boton abre el selector de archivos', conDom(async () => {
    const p = crear();
    const entrada = conClase(p, 'campo-archivo');
    expect([entrada.tag, entrada.attrs.type, entrada.hidden]).toEqual(['input', 'file', true]);
    let abierto = 0;
    entrada.addEventListener('click', () => abierto++);
    await botonCon(p, 'Adjuntar un archivo')!.click();
    expect(abierto).toBe(1);
  }));

  it('«Quitar» el archivo elegido mide 48 px', conDom(async () => {
    const p = crear();
    await pestana(p, 'Archivo');
    conClase(p, 'campo-archivo').elegir(archivo('a.txt', 10));
    expect(botonCon(p, 'Quitar')!.attrs.class).toBe('btn btn-b btn-fila');
  }));

  it('con archivo: nombre, tamano y «Quitar»; el mensaje va aparte y puede ir vacio', conDom(async () => {
    const enviados: E.FormEnlace[] = [];
    const p = crear({}, enviados);
    const f = archivo('contrato.pdf', 812 * 1024);
    await pestana(p, 'Archivo');
    conClase(p, 'campo-archivo').elegir(f);
    expect(p.textContent).toContain('contrato.pdf');
    expect(p.textContent).toContain('menos de 1 MB');
    await botonCon(p, 'Crear enlace')!.click();
    expect(enviados).toEqual([{ secreto: '', nota: '', vigencia: '72h', respaldos: [], archivo: f }]);
    expect(enviados[0]!.archivo).toBe(f);
    conClase(p, 'campo-mensaje').value = 'léelo hoy';
    await botonCon(p, 'Crear enlace')!.click();
    expect(enviados[1]).toEqual({ secreto: 'léelo hoy', nota: '', vigencia: '72h', respaldos: [], archivo: f });
    expect(conClase(p, 'campo-mensaje').value).toBe('');

    await botonCon(p, 'Quitar')!.click();
    expect(p.textContent).not.toContain('contrato.pdf');
    expect(botonCon(p, 'Adjuntar un archivo')).toBeDefined();
    // en «Archivo» sin archivo no se manda nada
    await botonCon(p, 'Crear enlace')!.click();
    expect(enviados).toHaveLength(2);
    expect(buscar(p, (x) => x.attrs.role === 'alert' && !x.hidden)!.textContent).toBe('Elige un archivo.');
  }));

  it('pasar de «Escribir» a «Archivo» y volver no manda las dos cosas', conDom(async () => {
    const enviados: E.FormEnlace[] = [];
    const p = crear({}, enviados);
    const f = archivo('contrato.pdf', 10);
    conClase(p, 'campo-secreto').value = 'clave';
    await pestana(p, 'Archivo');
    conClase(p, 'campo-archivo').elegir(f);
    conClase(p, 'campo-mensaje').value = 'va adjunto';
    await pestana(p, 'Escribir');
    await botonCon(p, 'Crear enlace')!.click();
    expect(enviados).toEqual([{ secreto: 'clave', nota: '', vigencia: '72h', respaldos: [] }]);
    conClase(p, 'campo-secreto').value = 'otra clave';
    await pestana(p, 'Archivo');
    await botonCon(p, 'Crear enlace')!.click();
    expect(enviados[1]!.archivo).toBe(f);
    expect(enviados[1]!.secreto).not.toBe('otra clave');
  }));

  it('un archivo que no se puede enviar no estorba al texto', conDom(async () => {
    const enviados: E.FormEnlace[] = [];
    const p = crear({}, enviados);
    await pestana(p, 'Archivo');
    conClase(p, 'campo-archivo').elegir(archivo('nada.txt', 0));
    expect(botonCon(p, 'Crear enlace')!.disabled).toBe(true);
    await pestana(p, 'Escribir');
    expect(botonCon(p, 'Crear enlace')!.disabled).toBe(false);
    conClase(p, 'campo-secreto').value = 'clave';
    await botonCon(p, 'Crear enlace')!.click();
    expect(enviados).toEqual([{ secreto: 'clave', nota: '', vigencia: '72h', respaldos: [] }]);
  }));

  it('cerrar el selector sin elegir deja el archivo que ya estaba', conDom(() => {
    const p = crear();
    void pestana(p, 'Archivo');
    conClase(p, 'campo-archivo').elegir(archivo('contrato.pdf', 10));
    conClase(p, 'campo-archivo').elegir();
    expect(p.textContent).toContain('contrato.pdf');
  }));

  it('mayor que el tope, o vacio: se dice al elegirlo y no se puede enviar hasta quitarlo', conDom(async () => {
    const enviados: E.FormEnlace[] = [];
    for (const [f, texto] of [
      [archivo('video.mp4', Math.round(3.4 * MIB)), 'Este archivo es demasiado grande. El máximo es 1 MB.'],
      [archivo('nada.txt', 0), 'El archivo está vacío.'],
    ] as const) {
      const p = crear({}, enviados);
      void pestana(p, 'Archivo');
      conClase(p, 'campo-archivo').elegir(f);
      expect(todos(p).filter((x) => x.attrs.role === 'alert' && !x.hidden).map((x) => x.textContent)).toEqual([texto]);
      expect(botonCon(p, 'Crear enlace')!.disabled).toBe(true);
      await botonCon(p, 'Crear enlace')!.click();
      expect(enviados).toHaveLength(0);
      await botonCon(p, 'Quitar')!.click();
      expect(p.textContent).not.toContain(texto);
      expect(botonCon(p, 'Crear enlace')!.disabled).toBe(false);
    }
  }));

  it('el tope se compara con el tamano relleno, igual que al enviar', conDom(() => {
    const bloqueado = (size: number, tope: number): boolean => {
      const p = crear({ tope: { tope, conPlan: false } });
      void pestana(p, 'Archivo');
      conClase(p, 'campo-archivo').elegir(archivo('a.bin', size));
      return botonCon(p, 'Crear enlace')!.disabled;
    };
    expect(bloqueado(MIB, MIB)).toBe(false);
    expect(bloqueado(MIB + 1, MIB)).toBe(true);
    // 1,2 MiB se rellena hasta 2 MiB
    expect(bloqueado(Math.round(1.2 * MIB), 1.5 * MIB)).toBe(true);
  }));

  it('un nombre con HTML se lee tal cual y no crea nada', conDom(() => {
    const malo = '<img src=x onerror=1>';
    const p = crear();
    void pestana(p, 'Archivo');
    conClase(p, 'campo-archivo').elegir(archivo(malo, 10));
    const s = ena(E.pantallaSubiendo({ nombre: malo, avance: { hechos: 0, total: 1 }, alCancelar: () => undefined }));
    for (const x of [p, s]) {
      expect(x.textContent).toContain(malo);
      expect(todos(x).some((e) => e.tag === 'img')).toBe(false);
    }
  }));
});

describe('E: subiendo', () => {
  it('el nombre, la barra que avanza en su sitio, el aviso y «Detener la subida», que pregunta antes', conDom(async () => {
    let cancelado = 0;
    let mover!: (a: { hechos: number; total: number }) => void;
    const p = ena(E.pantallaSubiendo({ nombre: 'contrato.pdf', avance: { hechos: 1, total: 4 }, alCancelar: () => void cancelado++, alMontar: (f) => { mover = f; } }));
    expect(buscar(p, (x) => x.tag === 'h1')!.textContent).toBe('Subiendo tu archivo…');
    expect(p.textContent).toContain('contrato.pdf');
    expect(conClase(p, 'porcentaje').textContent).toBe('25 %');
    expect(conClase(p, 'aviso').textContent).toBe('Deja la app abierta hasta que termine.');
    const barra = buscar(p, (x) => x.tag === 'progress')!;
    expect([barra.attrs.value, barra.attrs.max]).toEqual(['1', '4']);
    const detener = botonCon(p, 'Detener la subida')!;
    mover({ hechos: 3, total: 4 });
    expect([barra.attrs.value, barra.attrs.max]).toEqual(['3', '4']);
    expect(conClase(p, 'porcentaje').textContent).toBe('75 %');
    expect(botonCon(p, 'Detener la subida')).toBe(detener);
    await detener.click();
    expect(cancelado).toBe(0);
    expect(hoja(p)!.textContent).toContain('¿Detener la subida?');
    expect(hoja(p)!.textContent).toContain('Se pierde lo que ya subió.');
    await botonCon(p, 'No, seguir')!.click();
    expect(hoja(p)).toBeUndefined();
    expect(cancelado).toBe(0);
    await botonCon(p, 'Detener la subida')!.click();
    await botonCon(p, 'Sí, detener')!.click();
    expect(cancelado).toBe(1);
  }));
});

describe('E: textos sin «cancelar»', () => {
  it('el estado y el aviso de respaldo dicen «anular»', () => {
    expect(TEXTO_ESTADO.cancelando).toBe('Anulado');
    expect(E.TEXTO_RESPALDO_PERSONA).toContain('sí puedes anular el enlace.');
    expect(TEXTO_SUBIDA_CANCELADA).toBe('Subida detenida.');
  });
});

describe('E: detener una subida', () => {
  it('avisa solo si ya habia terminado', async () => {
    const avisos: string[] = [];
    await detenerOAvisar(async () => true, (t) => void avisos.push(t));
    expect(avisos).toEqual([]);
    await detenerOAvisar(async () => false, (t) => void avisos.push(t));
    expect(avisos).toEqual(['La subida ya había terminado.']);
  });
});

describe('auditoria: comprobar de nuevo', () => {
  it('responde solo si la persona lo pidio y el problema sigue, una sola vez', () => {
    const avisos: string[] = [];
    const avisar = (t: string): void => void avisos.push(t);
    const v: { reintento?: boolean } = {};
    responderReintento(v, true, avisar);
    expect(avisos).toEqual([]);
    v.reintento = true;
    responderReintento(v, true, avisar);
    responderReintento(v, true, avisar);
    expect(avisos).toEqual(['Lo comprobé de nuevo: sigue sin coincidir.']);
  });

  it('si el reintento sale bien no avisa, ni despues', () => {
    const avisos: string[] = [];
    const v = { reintento: true };
    responderReintento(v, false, (t) => void avisos.push(t));
    expect(v.reintento).toBe(false);
    responderReintento(v, true, (t) => void avisos.push(t));
    expect(avisos).toEqual([]);
  });
});

describe('E: la navegacion mientras sube', () => {
  const subiendo = () => ({ v: 'subiendo', subida: { ctl: new AbortController() } });

  it('salir a otra pantalla, o a otra subida, corta la que habia; repintar la misma no', () => {
    const a = subiendo();
    cortarSubidaAlSalir(a, { v: 'subiendo', subida: a.subida });
    expect(a.subida.ctl.signal.aborted).toBe(false);
    const b = subiendo();
    cortarSubidaAlSalir(a, b);
    expect([a.subida.ctl.signal.aborted, b.subida.ctl.signal.aborted]).toEqual([true, false]);
    cortarSubidaAlSalir(b, { v: 'enviar' });
    expect(b.subida.ctl.signal.aborted).toBe(true);
    cortarSubidaAlSalir({ v: 'inicio' }, subiendo());
  });

  it('la subida solo empieza si se sigue viendo ese mismo formulario', () => {
    const f = {};
    expect(sigueEnFormulario({ v: 'enviar', formulario: f }, f)).toBe(true);
    expect(sigueEnFormulario({ v: 'enviar', formulario: {} }, f)).toBe(false);
    expect(sigueEnFormulario({ v: 'enviar' }, f)).toBe(false);
    expect(sigueEnFormulario({ v: 'inicio' }, f)).toBe(false);
  });

  it('lo que llega solo espera mientras sube: se guarda lo ultimo y se entrega una vez', () => {
    const n = new NavegacionAplazada<{ v: string }>();
    expect(n.aplazar({ v: 'inicio' }, { v: 'emparejado' })).toBe(false);
    expect(n.tomar()).toBeNull();
    expect(n.aplazar(subiendo(), { v: 'falta-huella' })).toBe(true);
    expect(n.aplazar(subiendo(), { v: 'emparejado' })).toBe(true);
    expect(n.tomar()).toEqual({ v: 'emparejado' });
    expect(n.tomar()).toBeNull();
  });
});

describe('E: la lista con archivos', () => {
  const ID = 'DDDDDDDDDDDDDDDDDDDDDD';
  const lista = (e: EnlaceVisto, hechos: string[], subidaEnCurso?: string): Elemento =>
    conClase(ena(E.pantallaEnlaces({
      enlaces: [e], avisos: false, ...(subidaEnCurso ? { subidaEnCurso } : {}),
      alAbrir: () => undefined, alCancelar: async (id, reenviar) => void hechos.push(`cancelar ${id}${reenviar ? ' y reenviar' : ''}`),
      alDetener: async (id) => void hechos.push(`detener ${id}`),
      alQuitar: async () => undefined, alCrear: () => undefined, alAvisos: async () => undefined, alVolver: () => undefined,
    })), 'enlace');
  const botones = (f: Elemento): string[] => todos(f).filter((x) => x.tag === 'button').map((x) => x.textContent);
  const adjunto = { nombre: 'contrato.pdf', tamano: 812 * 1024 };

  it('una subida que quedo a medias: «La subida no terminó» y solo «Anular el enlace»', conDom(async () => {
    const hechos: string[] = [];
    const f = lista(enlace({ id: ID, estado: 'subiendo', texto: TEXTO_ESTADO.subiendo, archivo: adjunto }), hechos);
    expect(f.textContent).toContain('La subida no terminó');
    expect(f.textContent).toContain('contrato.pdf · menos de 1 MB');
    expect(botones(f)).toEqual(['Anular el enlace']);
    await botonCon(f, 'Anular el enlace')!.click();
    expect(hechos).toEqual([]);
    expect(hoja(f)!.textContent).toContain('¿Anular este enlace?');
    expect(hoja(f)!.textContent).toContain('Ya nadie podrá abrirlo.');
    await botonCon(f, 'No, dejarlo')!.click();
    expect(hoja(f)).toBeUndefined();
    expect(hechos).toEqual([]);
    await botonCon(f, 'Anular el enlace')!.click();
    await botonCon(f, 'Sí, anular')!.click();
    expect(hechos).toEqual([`cancelar ${ID}`]);
  }));

  it('la que sube ahora en esta app: «Subiendo…» y «Detener la subida», que pregunta antes y nunca anula', conDom(async () => {
    const hechos: string[] = [];
    const f = lista(enlace({ id: ID, estado: 'subiendo', texto: TEXTO_ESTADO.subiendo, archivo: adjunto }), hechos, ID);
    expect(f.textContent).toContain('Subiendo…');
    expect(f.textContent).not.toContain('La subida no terminó');
    expect(botones(f)).toEqual(['Detener la subida']);
    await botonCon(f, 'Detener la subida')!.click();
    expect(hechos).toEqual([]);
    expect(hoja(f)!.textContent).toContain('¿Detener la subida?');
    expect(hoja(f)!.textContent).toContain('Se pierde lo que ya subió.');
    await botonCon(f, 'No, seguir')!.click();
    expect(hoja(f)).toBeUndefined();
    expect(hechos).toEqual([]);
    await botonCon(f, 'Detener la subida')!.click();
    await botonCon(f, 'Sí, detener')!.click();
    expect(hechos).toEqual([`detener ${ID}`]);
  }));

  it('aprobado sin terminar la descarga: «Anular y enviar de nuevo»; uno de texto sigue con «Anular el enlace»', conDom(async () => {
    const hechos: string[] = [];
    const f = lista(enlace({ id: ID, estado: 'aprobada', texto: TEXTO_APROBADA_ARCHIVO, archivo: adjunto }), hechos);
    expect(f.textContent).toContain('Aprobado: todavía lo están bajando');
    expect(botones(f)).toEqual(['Anular y enviar de nuevo']);
    await botonCon(f, 'Anular y enviar de nuevo')!.click();
    expect(hechos).toEqual([]);
    await botonCon(f, 'Sí, anular')!.click();
    expect(hechos).toEqual([`cancelar ${ID} y reenviar`]);
    expect(botones(lista(enlace({ id: ID, estado: 'aprobada', texto: TEXTO_ESTADO.aprobada }), []))).toEqual(['Anular el enlace']);
  }));
});

describe('E: el mensaje para quien lo recibe puede llevar la clave del archivo', () => {
  it('no se corrige ni se pone en mayusculas solo', conDom(() => {
    const p = ena(E.pantallaCrearEnlace({ alCrear: async () => undefined, alVolver: () => undefined }));
    const campo = conClase(p, 'campo-mensaje');
    expect([campo.attrs.spellcheck, campo.attrs.autocapitalize]).toEqual(['false', 'off']);
  }));
});

describe('E: la invitacion, en la pantalla del enlace creado', () => {
  it('muestra el enlace con Compartir (si el navegador sabe) y Copiar, y manda solo el enlace', conDom(async () => {
    const usados: string[] = [];
    const url = 'https://app.example/i/AAAAAAAAAAAAAAAAAAAAAA#k.h';
    const p = ena(E.pantallaEnlaceCreado({
      enlace: url, vence: AHORA / 1000 + 3600,
      alCompartir: async (x) => void usados.push(`compartir ${x}`), alCopiar: async (x) => void usados.push(`copiar ${x}`),
      alCopiarSolo: async () => void usados.push('solo'), alListo: () => void usados.push('listo'), textos: INVITACION,
    }));
    expect(conClase(p, 'enlace-creado').textContent).toBe(url);
    expect(buscar(p, (x) => x.tag === 'h1')!.textContent).toBe('Invitación creada');
    expect(p.textContent).toContain('Mándale este enlace a tu compañero.');
    expect(buscar(p, (x) => x.tag === 'textarea' || x.tag === 'details' || x.tag === 'ul')).toBeUndefined();
    await botonCon(p, 'Compartir')!.click();
    await botonCon(p, 'Copiar')!.click();
    expect(botonCon(p, 'Copiado')).toBeDefined();
    await botonCon(p, 'Ir a mis enlaces')!.click();
    expect(usados).toEqual([`compartir ${url}`, `copiar ${url}`, 'listo']);
    const sin = ena(E.pantallaEnlaceCreado({ enlace: url, vence: 0, alCompartir: null, alCopiar: async () => undefined, alCopiarSolo: async () => undefined, alListo: () => undefined, textos: INVITACION }));
    expect(botonCon(sin, 'Compartir')).toBeUndefined();
  }));
});

describe('E: salir de «Enlace creado» sin haber mandado el enlace', () => {
  const url = 'https://app.example/i/AAAAAAAAAAAAAAAAAAAAAA#k.h';
  const montar = (x: Partial<Parameters<typeof E.pantallaEnlaceCreado>[0]> = {}) => {
    const alListo = vi.fn();
    const p = ena(E.pantallaEnlaceCreado({ enlace: url, vence: 0, alCompartir: async () => undefined, alCopiar: async () => undefined, alCopiarSolo: async () => undefined, alListo, textos: INVITACION, ...x }));
    return { p, alListo };
  };
  const tocar = (p: Elemento, texto: string) => botonCon(p, texto)!.click();
  const saleDirecto = async (p: Elemento, alListo: () => void, texto = 'Ir a mis enlaces') => {
    await tocar(p, texto);
    expect(hoja(p)).toBeUndefined();
    expect(alListo).toHaveBeenCalledTimes(1);
  };

  beforeEach(olvidarHojas);

  it('Ir a mis enlaces sin copiar abre la hoja y alListo no se llama hasta el Si', conDom(async () => {
    const { p, alListo } = montar();
    await tocar(p, 'Ir a mis enlaces');
    expect(hoja(p)!.textContent).toContain('¿Salir sin enviar el enlace?');
    expect(hoja(p)!.textContent).toContain('El enlace solo se muestra ahora. Si sales, se pierde y tendrás que crear otro.');
    expect(todos(hoja(p)!).filter((x) => x.tag === 'button').map((x) => x.textContent)).toEqual(['No, volver', 'Sí, salir']);
    await tocar(p, 'No, volver');
    expect(hoja(p)).toBeUndefined();
    expect(alListo).not.toHaveBeenCalled();
    await tocar(p, 'Ir a mis enlaces');
    await tocar(p, 'Sí, salir');
    expect(alListo).toHaveBeenCalledTimes(1);
  }));

  it('despues de copiar, Ir a mis enlaces sale directo y el resto de la pantalla no se redibuja', conDom(async () => {
    const { p, alListo } = montar();
    const copiar = botonCon(p, 'Copiar')!;
    await copiar.click();
    expect(botonCon(p, 'Copiado')).toBe(copiar);
    expect(botonCon(p, 'Ir a mis enlaces')!.attrs.class).toBe('btn btn-b');
    await saleDirecto(p, alListo);
  }));

  it('despues de compartir, sale directo', conDom(async () => {
    const { p, alListo } = montar();
    await tocar(p, 'Compartir');
    await saleDirecto(p, alListo);
  }));

  it('con otro rotulo para salir', conDom(async () => {
    const { p, alListo } = montar({ textos: { eti: 'Equipo', titulo: 'Invitación creada', lede: 'x', listo: 'Volver' } });
    await tocar(p, 'Volver');
    expect(hoja(p)).toBeDefined();
    await tocar(p, 'No, volver');
    await tocar(p, 'Copiar');
    await saleDirecto(p, alListo, 'Volver');
  }));

  it('si copiar o compartir fallan, o se cancela compartir, sigue preguntando', conDom(async () => {
    const falla = async () => {
      throw new Error('no se pudo');
    };
    for (const x of [{ alCopiar: falla }, { alCompartir: falla }, { alCompartir: async () => false }]) {
      olvidarHojas();
      const { p, alListo } = montar(x);
      await tocar(p, 'alCopiar' in x ? 'Copiar' : 'Compartir');
      await tocar(p, 'Ir a mis enlaces');
      expect(hoja(p)).toBeDefined();
      expect(alListo).not.toHaveBeenCalled();
    }
  }));

  it('copiar con la hoja abierta la cierra: no queda reteniendo nada', conDom(async () => {
    const { p, alListo } = montar();
    await tocar(p, 'Ir a mis enlaces');
    await tocar(p, 'Copiar');
    expect(hoja(p)).toBeUndefined();
    expect(hojaAbierta()).toBe(false);
    await saleDirecto(p, alListo);
  }));
});

describe('E: enlace creado, textos y errores', () => {
  const url = 'https://app.example/i/AAAAAAAAAAAAAAAAAAAAAA#k.h';
  const acciones = { enlace: url, alCompartir: null, alCopiar: async () => undefined, alCopiarSolo: async () => undefined, alListo: () => undefined, textos: INVITACION };

  beforeEach(olvidarHojas);

  it('la fecha de vencimiento no termina en doble punto', conDom(() => {
    // una fecha de la tarde: en es-VE termina en «p. m.»
    const vence = new Date(2027, 0, 15, 16, 30).getTime() / 1000;
    const p = ena(E.pantallaEnlaceCreado({ ...acciones, vence }));
    const nota = conClase(p, 'nota').textContent;
    expect(nota).toMatch(/^El enlace solo se muestra ahora: no queda guardado en este teléfono\. Vence el .*m\.$/);
    expect(nota).not.toContain('..');
  }));

  it('el fallo de «Copiar» sigue a la vista despues de abrir la hoja de salir y decir que no', conDom(async () => {
    const texto = 'No se pudo copiar. Mantén pulsado el enlace para copiarlo a mano.';
    const p = ena(E.pantallaEnlaceCreado({ ...acciones, vence: 0, alCopiar: async () => { throw new Error(texto); } }));
    await botonCon(p, 'Copiar')!.click();
    await botonCon(p, 'Ir a mis enlaces')!.click();
    await botonCon(p, 'No, volver')!.click();
    const alerta = conClase(p, 'alerta');
    expect([alerta.hidden, alerta.textContent]).toEqual([false, texto]);
  }));
});

describe('E: «Tu enlace está listo»', () => {
  const url = 'https://app.example/i/QLxFabcdefghijklmnndK3#llave-secreta.huella';
  const vence = AHORA / 1000 + 3600;
  const LISTO = 'Listo, ya lo mandé';
  const montar = (x: Partial<Parameters<typeof E.pantallaEnlaceCreado>[0]> = {}) => {
    const sale: string[] = [];
    const alListo = vi.fn();
    const p = ena(E.pantallaEnlaceCreado({
      enlace: url, vence, alListo,
      alCompartir: async (t) => void sale.push(`compartir|${t}`),
      alCopiar: async (t) => void sale.push(`copiar|${t}`),
      alCopiarSolo: async (t) => void sale.push(`solo|${t}`),
      ...x,
    }));
    return { p, sale, alListo };
  };
  const tocar = (p: Elemento, texto: string) => botonCon(p, texto)!.click();
  const botones = (p: Elemento) => todos(p).filter((x) => x.tag === 'button').map((x) => [x.textContent, x.attrs.class]);
  const campo = (p: Elemento) => buscar(p, (x) => x.tag === 'textarea')!;
  const ruta = (p: Elemento) => conClase(p, 'ruta').textContent;

  beforeEach(olvidarHojas);

  it('titulo, lede, las tres lineas, que sigue y que no se guarda', conDom(() => {
    const { p } = montar();
    expect(buscar(p, (x) => x.tag === 'h1')!.textContent).toBe('Tu enlace está listo');
    expect(conClase(p, 'lede').textContent).toBe('Mándaselo a la persona.');
    expect(todos(p).filter((x) => x.tag === 'li').map((x) => x.textContent)).toEqual(TRES_LINEAS(vence));
    const notas = todos(p).filter((x) => x.tag === 'p' && x.attrs.class === 'nota').map((x) => x.textContent);
    expect(notas).toEqual([
      'Qué sigue: cuando lo abra, lo verás en «Mis enlaces». Te va a llamar para dictarte un código de 4 números.',
      'El enlace va al final, solo.',
      'Por seguridad no guardamos el enlace. Si lo pierdes, crea otro.',
    ]);
    expect(buscar(p, (x) => x.tag === 'summary')!.textContent).toBe('Ver o cambiar el mensaje');
    expect(campo(p).value).toBe(cuerpoDelMensaje(vence));
    expect(campo(p).attrs.spellcheck).toBeUndefined();
  }));

  it('«te avisamos» solo con los avisos activos', conDom(() => {
    const { p } = montar({ avisos: true });
    expect(p.textContent).toContain('Qué sigue: cuando lo abra, te avisamos. Te va a llamar para dictarte un código de 4 números.');
    expect(p.textContent).not.toContain('lo verás en «Mis enlaces»');
  }));

  it('con un companero elegido no se promete que solo tu apruebas', conDom(() => {
    const lineas = (p: Elemento) => todos(p).filter((x) => x.tag === 'li').map((x) => x.textContent);
    expect(lineas(montar({ companeros: 2 }).p)).toEqual(TRES_LINEAS(vence, 2));
    expect(montar({ companeros: 2 }).p.textContent).not.toContain('sin que tú lo apruebes');
  }));

  it('los botones: con compartir y sin compartir', conDom(() => {
    expect(botones(montar().p)).toEqual([
      ['Enviar por WhatsApp u otra app', 'btn'], ['Copiar enlace', 'btn btn-b'], ['Ver completo', 'btn btn-b btn-fila'], [LISTO, 'btn btn-b'],
    ]);
    expect(botones(montar({ alCompartir: null }).p)).toEqual([
      ['Copiar enlace con mensaje', 'btn'], ['Copiar solo el enlace', 'btn btn-b'], ['Ver completo', 'btn btn-b btn-fila'], [LISTO, 'btn btn-b'],
    ]);
  }));

  it('compartir y copiar mandan el mensaje que haya en el campo, con el enlace entero', conDom(async () => {
    const { p, sale } = montar();
    await tocar(p, 'Enviar por WhatsApp u otra app');
    campo(p).value = 'Hola, aquí va.';
    await tocar(p, 'Copiar enlace');
    expect(sale).toEqual([
      `compartir|${mensajeConEnlace({ enlace: url, vence })}`,
      `copiar|${mensajeConEnlace({ enlace: url, vence, cuerpo: 'Hola, aquí va.' })}`,
    ]);
    expect(sale[1]).toBe(`copiar|Hola, aquí va.\n\n${url}`);
  }));

  it('sin compartir: con mensaje, o el enlace solo y entero', conDom(async () => {
    const { p, sale } = montar({ alCompartir: null });
    campo(p).value = 'Va.';
    await tocar(p, 'Copiar enlace con mensaje');
    await tocar(p, 'Copiar solo el enlace');
    expect(sale).toEqual([`copiar|Va.\n\n${url}`, `solo|${url}`]);
  }));

  it('la direccion sale recortada, se ve completa al pedirlo y nunca va en un atributo', conDom(async () => {
    const { p } = montar();
    expect(ruta(p)).toBe(enlaceRecortado(url));
    expect(p.textContent).not.toContain('llave-secreta');
    const clase = () => conClase(p, 'ruta').attrs.class;
    expect(clase()).toBe('ruta');
    const ver = botonCon(p, 'Ver completo')!;
    await ver.click();
    // entera: un toque largo la selecciona toda, para copiarla a mano sin cortarla
    expect(clase()).toBe('ruta enlace-invitacion');
    expect([ruta(p), ver.textContent]).toEqual([url, 'Ver menos']);
    for (const e of todos(p)) expect(Object.values(e.attrs).join(' ')).not.toContain('llave-secreta');
    await ver.click();
    expect([ruta(p), ver.textContent]).toEqual([enlaceRecortado(url), 'Ver completo']);
    expect(clase()).toBe('ruta');
  }));

  it('sin mandarlo, salir pregunta; cerrar la hoja de compartir no cuenta', conDom(async () => {
    const { p, alListo } = montar({ alCompartir: async () => false });
    await tocar(p, 'Enviar por WhatsApp u otra app');
    await tocar(p, LISTO);
    expect(hoja(p)!.textContent).toContain('¿Salir sin enviar el enlace?');
    expect(alListo).not.toHaveBeenCalled();
  }));

  it('tras compartir o copiar, sale sin preguntar', conDom(async () => {
    for (const [con, texto] of [[true, 'Enviar por WhatsApp u otra app'], [true, 'Copiar enlace'], [false, 'Copiar enlace con mensaje'], [false, 'Copiar solo el enlace']] as const) {
      const { p, alListo } = montar(con ? {} : { alCompartir: null });
      await tocar(p, texto);
      await tocar(p, LISTO);
      expect(hoja(p)).toBeUndefined();
      expect(alListo).toHaveBeenCalledTimes(1);
    }
  }));

  it('si copiar falla, sale el error, la direccion entera queda a la vista y sigue preguntando', conDom(async () => {
    const falla = async () => {
      throw new Error('No se pudo copiar.');
    };
    for (const [x, texto] of [[{ alCopiar: falla }, 'Copiar enlace'], [{ alCompartir: null, alCopiarSolo: falla }, 'Copiar solo el enlace']] as const) {
      olvidarHojas();
      const { p, alListo } = montar(x);
      await tocar(p, texto);
      expect(conClase(p, 'alerta').textContent).toBe('No se pudo copiar.');
      expect(ruta(p)).toBe(url);
      expect(conClase(p, 'ruta').attrs.class).toBe('ruta enlace-invitacion');
      expect(botonCon(p, 'Ver menos')).toBeDefined();
      await tocar(p, LISTO);
      expect(hoja(p)).toBeDefined();
      expect(alListo).not.toHaveBeenCalled();
    }
  }));
});

describe('E: la lista', () => {
  const nada = async (): Promise<void> => undefined;
  const base = { avisos: false, alAbrir: () => undefined, alDetener: nada, alCancelar: nada, alQuitar: nada, alCrear: () => undefined, alAvisos: nada };
  const filasDe = (p: Elemento): Elemento[] => todos(p).filter((x) => (x.attrs.class ?? '').split(' ').includes('enlace'));

  it('cada enlace con su estado en palabras; los vivos se anulan, los terminados se quitan', conDom(async () => {
    const hechos: string[] = [];
    const lista = [
      pendiente(true),
      enlace({ id: 'BBBBBBBBBBBBBBBBBBBBBB', nota: '', fallos: 2 }),
      enlace({ id: 'CCCCCCCCCCCCCCCCCCCCCC', estado: 'usada', texto: 'Entregado', viva: false }),
    ];
    const p = ena(E.pantallaEnlaces({
      enlaces: lista, avisos: true,
      alAbrir: (id) => void hechos.push(`abrir ${id}`), alDetener: nada, alCancelar: async (id) => void hechos.push(`cancelar ${id}`), alQuitar: async (id) => void hechos.push(`quitar ${id}`),
      alCrear: () => void hechos.push('crear'), alAvisos: async () => void hechos.push('avisos'), alVolver: () => void hechos.push('volver'),
    }));
    expect(buscar(p, (x) => x.tag === 'h1')!.textContent).toBe('Mis enlaces');
    const filas = filasDe(p);
    expect(filas).toHaveLength(3);
    expect(filas[0]!.textContent).toContain('para Santiago');
    expect(filas[0]!.textContent).toContain('Ya lo abrieron: falta que lo apruebes');
    expect(filas[1]!.textContent).toContain('Sin nombre');
    expect(filas[1]!.textContent).toContain('Todavía nadie lo ha abierto');
    expect(filas[1]!.textContent).toContain('2 de 5 intentos fallidos');
    expect(filas[2]!.textContent).toContain('Entregado');
    // vence solo se dice de los vivos
    expect(filas[0]!.textContent).toContain('Vence el ');
    expect(filas[1]!.textContent).toContain('Vence el ');
    expect(filas[2]!.textContent).not.toContain('Vence el ');
    await botonCon(filas[0]!, 'Revisar y aprobar')!.click();
    expect(botonCon(filas[1]!, 'Revisar y aprobar')).toBeUndefined();
    await botonCon(filas[1]!, 'Anular el enlace')!.click();
    await botonCon(filas[1]!, 'Sí, anular')!.click();
    expect(botonCon(filas[2]!, 'Anular el enlace')).toBeUndefined();
    await botonCon(filas[2]!, 'Quitar de la lista')!.click();
    await botonCon(p, 'Mandar otra cosa')!.click();
    await botonCon(p, 'Avisarme cuando abran mis enlaces')!.click();
    expect(hechos).toEqual(['abrir AAAAAAAAAAAAAAAAAAAAAA', 'cancelar BBBBBBBBBBBBBBBBBBBBBB', 'quitar CCCCCCCCCCCCCCCCCCCCCC', 'crear', 'avisos']);
    expect(p.textContent).toContain('Tus enlaces se guardan en este teléfono. Si borras los datos del navegador, los que estén pendientes se pierden.');
  }));

  it('vacia: lo dice, y «Mandar otra cosa» es el destacado', conDom(() => {
    const vacia = ena(E.pantallaEnlaces({ ...base, enlaces: [] }));
    expect(vacia.textContent).toContain('Todavía no has mandado nada.');
    expect(botonCon(vacia, 'Mandar otra cosa')!.attrs.class).toBe('btn');
    expect(botonCon(vacia, 'Avisarme cuando abran mis enlaces')).toBeUndefined();
  }));

  it('un solo destacado: el primero que espera; los demas y «Mandar otra cosa» van sin destacar', conDom(() => {
    const p = ena(E.pantallaEnlaces({
      ...base, avisos: true,
      enlaces: [enlace(), pendiente(true), { ...pendiente(true, true), id: 'BBBBBBBBBBBBBBBBBBBBBB' }],
    }));
    const destacados = todos(p).filter((x) => x.tag === 'button' && x.attrs.class === 'btn');
    expect(destacados.map((x) => x.textContent)).toEqual(['Revisar y aprobar']);
    const filas = filasDe(p);
    expect(botonCon(filas[1]!, 'Revisar y aprobar')!.attrs.class).toBe('btn');
    expect(botonCon(filas[2]!, 'Revisar y aprobar')!.attrs.class).toBe('btn btn-b');
    expect(botonCon(p, 'Mandar otra cosa')!.attrs.class).toBe('btn btn-b');
    // junto al destacado, lo delicado va aparte
    const aparte = conClase(filas[1]!, 'aparte');
    expect(botonCon(aparte, 'Anular el enlace')).toBeDefined();
    // ningun boton por debajo de 48 px
    expect(todos(p).some((x) => (x.attrs.class ?? '').includes('btn-chico'))).toBe(false);
  }));

  it('«Te avisamos cuando lo abran.» solo en los que nadie abrio y con los avisos activos', conDom(() => {
    const enlaces = [enlace(), pendiente(true), enlace({ id: 'CCCCCCCCCCCCCCCCCCCCCC', estado: 'vencida', viva: false })];
    const con = filasDe(ena(E.pantallaEnlaces({ ...base, enlaces, avisosActivos: true })));
    expect(con.map((f) => f.textContent.includes('Te avisamos cuando lo abran.'))).toEqual([true, false, false]);
    expect(ena(E.pantallaEnlaces({ ...base, enlaces })).textContent).not.toContain('Te avisamos');
  }));
});

describe('E: Mis enlaces como raiz de Enviar', () => {
  it('sin alVolver, Mis enlaces no dibuja el boton Volver', conDom(() => {
    const o = {
      enlaces: [], avisos: false, alAbrir: () => undefined, alDetener: async () => undefined, alCancelar: async () => undefined,
      alQuitar: async () => undefined, alCrear: () => undefined, alAvisos: async () => undefined,
    };
    expect(botonCon(ena(E.pantallaEnlaces(o)), '‹ Volver')).toBeUndefined();
    expect(botonCon(ena(E.pantallaEnlaces({ ...o, alVolver: () => undefined })), '‹ Volver')).toBeDefined();
  }));
});

describe('E: aprobar', () => {
  const acciones = (hechos: string[]) => ({
    alAprobar: async (c: string) => void hechos.push(`aprobar ${c}`), alRechazar: async () => void hechos.push('rechazar'),
    alCancelar: async () => void hechos.push('cancelar'), alVolver: () => void hechos.push('volver'),
    // la hora en que lo abrieron: asi «Hoy» no depende de la zona horaria (AHORA cae junto a la medianoche en algunas)
    ahora: AHORA - 5000,
  });
  const campoDe = (p: Elemento): Elemento => conClase(p, 'campo-codigo');
  const aprobar = (p: Elemento): Elemento => botonCon(p, 'Aprobar y entregar')!;
  const casillas = (p: Elemento): string[] => todos(p).filter((x) => (x.attrs.class ?? '').split(' ').includes('digito')).map((x) => x.textContent);

  it('paso 2 de 3: que enlace, quien lo abrio, la frase, las cuatro casillas y los dos botones', conDom(async () => {
    const hechos: string[] = [];
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true), ...acciones(hechos) }));
    await botonCon(p, '‹ Volver')!.click();
    expect(conClase(p, 'eti').textContent).toBe('Paso 2 de 3');
    expect(buscar(p, (x) => x.tag === 'h1')!.textContent).toBe('Ya abrieron tu enlace');
    expect(p.textContent).toContain('«para Santiago»');
    expect(p.textContent).toMatch(/Hoy \d{1,2}:\d{2}.*· Chrome en Android \(dato sin confirmar\)/);
    expect(p.textContent).toContain('Escribe el código que te dicte por teléfono. Si no te ha llamado, no apruebes.');
    expect(p.textContent).toContain('Si te lo manda por chat, no lo aceptes: pídeselo de viva voz.');
    const campo = campoDe(p);
    expect([campo.tag, campo.attrs.inputmode, campo.attrs.autocomplete, campo.attrs['aria-label']]).toEqual(['input', 'numeric', 'off', 'Código de 4 dígitos']);
    expect(todos(p).filter((x) => x.tag === 'input')).toHaveLength(1);
    const cajas = todos(p).filter((x) => x.attrs.class === 'digito');
    expect(cajas.map((x) => x.attrs['aria-hidden'])).toEqual(['true', 'true', 'true', 'true']);
    const aparte = conClase(p, 'aparte');
    expect(botonCon(aparte, 'No es quien yo esperaba')!.attrs.class).toBe('btn btn-b');
    await botonCon(aparte, 'No es quien yo esperaba')!.click();
    expect(hechos).toEqual(['volver', 'rechazar']);
    expect(botonCon(p, 'Anular el enlace')).toBeUndefined();
  }));

  it('sin nombre no hay comillas, y lo de otro dia lleva la fecha', conDom(() => {
    const e = pendiente(true);
    const p = ena(E.pantallaAprobarEnlace({ e: { ...e, nota: '' }, ...acciones([]), ahora: AHORA + 3 * 86_400_000 }));
    expect(p.textContent).not.toContain('«');
    expect(p.textContent).not.toContain('Hoy ');
  }));

  it('mientras no se puede escribir: «Preparando…», sin casillas ni Aprobar, pero se puede rechazar', conDom(() => {
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(false), ...acciones([]) }));
    expect(conClase(p, 'espera').textContent).toBe('Preparando… Aprovecha y llámalo.');
    expect(todos(p).filter((x) => x.tag === 'input')).toHaveLength(0);
    expect(casillas(p)).toEqual([]);
    expect(aprobar(p)).toBeUndefined();
    expect(botonCon(p, 'No es quien yo esperaba')).toBeDefined();
  }));

  it('con fallos dice cuantos quedan; con 4, el ultimo intento encima del boton', conDom(() => {
    const e = pendiente(true);
    const dos = ena(E.pantallaAprobarEnlace({ e: { ...e, fallos: 2 }, ...acciones([]) }));
    expect(dos.textContent).toContain('Te quedan 3 intentos con este enlace.');
    expect(dos.textContent).not.toContain('Último intento');
    expect(ena(E.pantallaAprobarEnlace({ e, ...acciones([]) })).textContent).not.toContain('Te quedan');
    const ultimo = ena(E.pantallaAprobarEnlace({ e: { ...e, fallos: 4 }, ...acciones([]) }));
    const alerta = buscar(ultimo, (x) => x.attrs.class === 'alerta' && !x.hidden)!;
    expect(alerta.textContent).toBe('Último intento: si el código falla, o si tocas «No es quien yo esperaba», el enlace se anula solo.');
    const orden = todos(ultimo);
    expect(orden.indexOf(alerta)).toBeLessThan(orden.indexOf(aprobar(ultimo)));
    expect(ultimo.textContent).not.toContain('Te quedan');
  }));

  it('un fallo al aprobar se lee debajo; el campo y las casillas quedan vacios', conDom(async () => {
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true), ...acciones([]), alAprobar: async () => { throw new Error('El código no coincide. Quedan 4 intentos.'); } }));
    escribir(campoDe(p), '1111');
    await aprobar(p).click();
    expect(buscar(p, (x) => x.attrs.role === 'alert')!.textContent).toBe('El código no coincide. Quedan 4 intentos.');
    expect(campoDe(p).value).toBe('');
    expect(casillas(p)).toEqual(['', '', '', '']);
    expect(aprobar(p).disabled).toBe(true);
  }));

  it('soloDigitos quita todo lo que no sea 0-9', () => {
    expect(E.soloDigitos('7 3-0 5')).toBe('7305');
    expect(E.soloDigitos('')).toBe('');
  });

  it('el campo no trae placeholder', conDom(() => {
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true), ...acciones([]) }));
    expect(campoDe(p).getAttribute('placeholder')).toBeNull();
  }));

  it('Aprobar nace apagado', conDom(() => {
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true), ...acciones([]) }));
    expect(aprobar(p).disabled).toBe(true);
  }));

  it('4 digitos pegados con espacios o guiones: se ven en las casillas y se manda eso', conDom(async () => {
    const hechos: string[] = [];
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true), ...acciones(hechos) }));
    escribir(campoDe(p), '7 3-0 5');
    expect(casillas(p)).toEqual(['7', '3', '0', '5']);
    expect(campoDe(p).value).toBe('7305');
    expect(aprobar(p).disabled).toBe(false);
    await aprobar(p).click();
    expect(hechos).toEqual(['aprobar 7305']);
  }));

  it('de mas de 4 solo cuentan los 4 primeros, y el campo y las casillas muestran justo lo que se manda', conDom(async () => {
    const hechos: string[] = [];
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true), ...acciones(hechos) }));
    escribir(campoDe(p), '73 059');
    expect(campoDe(p).value).toBe('7305');
    expect(casillas(p)).toEqual(['7', '3', '0', '5']);
    await aprobar(p).click();
    expect(hechos).toEqual(['aprobar 7305']);
  }));

  it('con menos de 4 digitos Aprobar sigue apagado', conDom(async () => {
    const hechos: string[] = [];
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true), ...acciones(hechos) }));
    for (const malo of ['730', '7 3-0', 'abcd']) {
      escribir(campoDe(p), malo);
      expect(aprobar(p).disabled).toBe(true);
      await aprobar(p).click();
    }
    expect(hechos).toEqual([]);
  }));

  it('aunque el boton siga encendido, sin 4 digitos exactos al tocarlo no se aprueba ni se vacia el campo', conDom(async () => {
    const hechos: string[] = [];
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true), ...acciones(hechos) }));
    for (const colado of ['730', '73055']) {
      escribir(campoDe(p), '7305');
      campoDe(p).value = colado;
      expect(aprobar(p).disabled).toBe(false);
      await aprobar(p).click();
      expect(hechos).toEqual([]);
      expect(campoDe(p).value).toBe(colado);
    }
  }));

  it('mientras se aprueba: el campo ya vacio, y escribir no vuelve a encender Aprobar', conDom(async () => {
    let soltar = (): void => undefined;
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true), ...acciones([]), alAprobar: () => new Promise<void>((r) => { soltar = r; }) }));
    escribir(campoDe(p), '1111');
    const toque = aprobar(p).click();
    expect(campoDe(p).value).toBe('');
    expect(casillas(p)).toEqual(['', '', '', '']);
    escribir(campoDe(p), '2222');
    expect(aprobar(p).disabled).toBe(true);
    soltar();
    await toque;
    // al terminar, lo escrito entretanto cuenta
    expect(aprobar(p).disabled).toBe(false);
  }));

  it('dos aparatos: la pantalla sale sola, sin casillas; anular pregunta antes', conDom(async () => {
    const hechos: string[] = [];
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true, true), ...acciones(hechos) }));
    expect(buscar(p, (x) => x.tag === 'h1')!.textContent).toBe('Dos aparatos intentaron abrir este enlace');
    expect(conClase(p, 'lede').textContent).toBe('Puede que el enlace le haya llegado a otra persona.');
    expect(p.textContent).toContain('Es lo más seguro; luego creas otro.');
    expect(todos(p).filter((x) => x.tag === 'input')).toHaveLength(0);
    expect(aprobar(p)).toBeUndefined();
    expect(botonCon(p, 'Anular el enlace')!.attrs.class).toBe('btn');
    expect(botonCon(conClase(p, 'aparte'), 'Seguir: estoy hablando con la persona correcta')!.attrs.class).toBe('btn btn-b');
    await botonCon(p, 'Anular el enlace')!.click();
    expect(hoja(p)!.textContent).toContain('¿Anular este enlace?');
    expect(hechos).toEqual([]);
    await botonCon(p, 'No, dejarlo')!.click();
    expect(hoja(p)).toBeUndefined();
    await botonCon(p, 'Anular el enlace')!.click();
    await botonCon(p, 'Sí, anular')!.click();
    expect(hechos).toEqual(['cancelar']);
  }));

  it('dos aparatos: «Seguir» lleva a la pantalla normal, lo avisa y no aprueba nada', conDom(async () => {
    const hechos: string[] = [];
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true, true), ...acciones(hechos), alSeguir: () => void hechos.push('seguir') }));
    await botonCon(p, 'Seguir: estoy hablando con la persona correcta')!.click();
    expect(buscar(p, (x) => x.tag === 'h1')!.textContent).toBe('Ya abrieron tu enlace');
    expect(aprobar(p).disabled).toBe(true);
    expect(hechos).toEqual(['seguir']);
    escribir(campoDe(p), '0042');
    await aprobar(p).click();
    expect(hechos).toEqual(['seguir', 'aprobar 0042']);
  }));

  it('dos aparatos ya contestado con «Seguir»: al repintar sale la normal; sin el, se pregunta de nuevo', conDom(() => {
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true, true), ...acciones([]), sigue: true }));
    expect(campoDe(p)).toBeDefined();
    const otra = ena(E.pantallaAprobarEnlace({ e: pendiente(true, true), ...acciones([]) }));
    expect(todos(otra).filter((x) => x.tag === 'input')).toHaveLength(0);
  }));

  it('dos aparatos para un compañero: «No aprobar» en vez de anular', conDom(async () => {
    const hechos: string[] = [];
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true, true), ...acciones(hechos), alCancelar: null, porQuien: 'Ana', porQuienHuella: 'AAAA 0001' }));
    expect(p.textContent).toContain('Vas a aprobar por Ana (llave AAAA 0001)');
    expect(botonCon(p, 'Anular el enlace')).toBeUndefined();
    expect(p.textContent).toContain('Es lo más seguro.');
    expect(p.textContent).not.toContain('luego creas otro');
    await botonCon(p, 'No aprobar')!.click();
    expect(botonCon(p, 'No aprobar')!.attrs.class).toBe('btn');
    expect(hechos).toEqual(['rechazar']);
  }));
});

describe('E: despues de «Seguir», pedir que lo abra de nuevo', () => {
  const PEDIR = 'Pedirle que lo abra de nuevo';
  const NOTA = 'No gasta intentos. Dile que abra el enlace otra vez: le saldrá un código nuevo.';
  const o = (hechos: string[]) => ({
    alAprobar: async () => void hechos.push('aprobar'), alRechazar: async () => void hechos.push('rechazar'), alCancelar: async () => void hechos.push('cancelar'),
    alPedirOtra: async () => void hechos.push('pedir'), alVolver: () => undefined, ahora: AHORA - 5000,
  });
  it('la de dos aparatos no lo ofrece; con el codigo a la mano, aparte y sin destacar', conDom(async () => {
    const hechos: string[] = [];
    const p = ena(E.pantallaAprobarEnlace({ ...o(hechos), e: pendiente(true, true) }));
    expect(botonCon(p, PEDIR)).toBeUndefined();
    await botonCon(p, 'Seguir: estoy hablando con la persona correcta')!.click();
    const aparte = todos(p).filter((x) => (x.attrs.class ?? '').split(' ').includes('aparte')).find((x) => botonCon(x, PEDIR))!;
    expect(botonCon(aparte, PEDIR)!.attrs.class).toBe('btn btn-b');
    expect(aparte.textContent).toContain(NOTA);
    expect(botonCon(p, 'Aprobar y entregar')!.attrs.class).toBe('btn');
    await botonCon(p, PEDIR)!.click();
    expect(hechos).toEqual(['pedir']);
  }));

  it('si ese intento quedo a medias, lo dice y pedirlo es el destacado', conDom(async () => {
    const hechos: string[] = [];
    const p = ena(E.pantallaAprobarEnlace({ ...o(hechos), e: pendiente(false, true), sigue: true }));
    expect(conClase(p, 'lede').textContent).toBe('Ese intento quedó a medias. Pídele que abra el enlace otra vez.');
    expect(p.textContent).not.toContain('Preparando');
    expect(p.textContent).toContain(NOTA);
    expect(botonCon(p, 'Aprobar y entregar')).toBeUndefined();
    const destacados = todos(p).filter((x) => x.tag === 'button' && x.attrs.class === 'btn');
    expect(destacados.map((x) => x.textContent)).toEqual([PEDIR]);
    expect(botonCon(conClase(p, 'aparte'), 'No es quien yo esperaba')).toBeDefined();
    await destacados[0]!.click();
    expect(hechos).toEqual(['pedir']);
  }));

  it('un compañero no lo tiene en ningun estado: solo quien envia puede quitar la marca', conDom(async () => {
    for (const lista of [true, false]) {
      const p = ena(E.pantallaAprobarEnlace({ ...o([]), porQuien: 'Ana', alCancelar: null, e: pendiente(lista, true), sigue: true }));
      expect(botonCon(p, PEDIR)).toBeUndefined();
      expect(p.textContent).not.toContain('No gasta intentos');
    }
  }));

  it('compañero con el intento a medias: a quien avisar, y solo «No aprobar»', conDom(async () => {
    const hechos: string[] = [];
    const p = ena(E.pantallaAprobarEnlace({ ...o(hechos), porQuien: 'Ana', alCancelar: null, e: pendiente(false, true) }));
    await botonCon(p, 'Seguir: estoy hablando con la persona correcta')!.click();
    expect(conClase(p, 'lede').textContent).toBe('Ese intento quedó a medias. Pídele a la persona que abra el enlace otra vez, y avísale a Ana para que lo revise desde su teléfono.');
    expect(p.textContent).not.toContain('Preparando');
    expect(todos(p).filter((x) => x.tag === 'button').map((x) => x.textContent)).toEqual(['‹ Volver', 'No aprobar']);
    await botonCon(p, 'No aprobar')!.click();
    expect(hechos).toEqual(['rechazar']);
  }));

  it('sin dos aparatos no se ofrece, y «Preparando…» sigue igual', conDom(() => {
    for (const lista of [true, false]) expect(botonCon(ena(E.pantallaAprobarEnlace({ ...o([]), e: pendiente(lista) })), PEDIR)).toBeUndefined();
    expect(ena(E.pantallaAprobarEnlace({ ...o([]), e: pendiente(false) })).textContent).toContain('Preparando… Aprovecha y llámalo.');
  }));
});

describe('E: «Entregado»', () => {
  const ver = (o: { archivo: boolean; porCompanero: boolean }, hechos: string[] = []): Elemento => ena(E.pantallaEntregado({ ...o, alListo: () => void hechos.push('listo') }));

  it('texto, archivo y compañero, con un solo boton «Listo»', conDom(async () => {
    const casos = [
      // sin el acuse de quien recibe no se afirma que ya lo tiene
      [{ archivo: false, porCompanero: false }, 'Aprobado', 'La otra persona ya puede verlo. Cuando termine de abrirlo, en «Mis enlaces» dirá «Entregado».'],
      [{ archivo: true, porCompanero: false }, 'Aprobado', 'Todavía lo están bajando. Cuando termine, en «Mis enlaces» dirá «Entregado».'],
      // quien aprueba por otro no sabe si lleva archivo: no se afirma que ya lo tiene
      [{ archivo: false, porCompanero: true }, 'Aprobado', 'Falta que la otra persona termine de abrirlo.'],
    ] as const;
    for (const [o, titulo, texto] of casos) {
      const hechos: string[] = [];
      const p = ver(o, hechos);
      expect(buscar(p, (x) => x.tag === 'h1')!.textContent).toBe(titulo);
      expect(conClase(p, 'lede').textContent).toBe(texto);
      const botones = todos(p).filter((x) => x.tag === 'button');
      expect(botones.map((x) => [x.textContent, x.attrs.class])).toEqual([['Listo', 'btn']]);
      await botones[0]!.click();
      expect(hechos).toEqual(['listo']);
    }
  }));

  it('nada de afuera la interrumpe ni la repinta: se queda hasta «Listo»', () => {
    expect(noSeInterrumpe({ v: 'entregado' })).toBe(true);
    let pintadas = 0;
    repintadoLibre({ vista: () => 'entregado', editado: () => false, pintar: () => void pintadas++ })();
    expect(pintadas).toBe(0);
  });
});

describe('R: la pagina', () => {
  const o = { alReintentar: () => undefined, alCopiar: async () => undefined };

  it('los textos de cada paso', conDom(() => {
    expect(ena(pantallaReceptor({ t: 'invalido' }, o)).textContent).toContain('Este enlace está incompleto');
    expect(ena(pantallaReceptor({ t: 'no-disponible' }, o)).textContent).toContain('Este enlace ya no sirve');
    expect(ena(pantallaReceptor({ t: 'rechazado' }, o)).textContent).toContain('No te lo entregaron');
    const ajeno = ena(pantallaReceptor({ t: 'ajeno' }, o));
    expect(ajeno.textContent).toContain('Este enlace no se puede abrir');
    expect(buscar(ajeno, (x) => (x.attrs.class ?? '') === 'codigo')).toBeUndefined();
    for (const t of ['invalido', 'no-disponible', 'ajeno', 'cargando', 'esperando'] as const) {
      expect(botonCon(ena(pantallaReceptor({ t }, o)), 'Intentar de nuevo'), t).toBeUndefined();
    }
  }));

  it('rechazado y ocupado dejan intentar de nuevo', conDom(async () => {
    let n = 0;
    for (const paso of [{ t: 'rechazado' }, { t: 'ocupado' }, { t: 'fallo', motivo: 'limite' }] as const) {
      await botonCon(ena(pantallaReceptor(paso, { ...o, alReintentar: () => void n++ })), 'Intentar de nuevo')!.click();
    }
    expect(n).toBe(3);
    expect(botonCon(ena(pantallaReceptor({ t: 'fallo', motivo: 'aprobacion' }, o)), 'Intentar de nuevo')).toBeUndefined();
  }));

  it('el secreto: oculto al llegar, Ver/Ocultar, Copiar clave, y el aviso de que ya se borro', conDom(async () => {
    const copiados: string[] = [];
    const secreto = 'clave\ncon dos líneas';
    const p = ena(pantallaReceptor({ t: 'abierto', secreto, borrado: true, porRespaldo: false }, { ...o, alCopiar: async (x) => void copiados.push(x) }));
    expect(p.textContent).not.toContain(secreto);
    expect(p.textContent).toContain('Ya no queda copia en ningún otro lado.');
    await botonCon(p, 'Ver')!.click();
    expect(conClase(p, 'secreto').textContent).toBe(secreto);
    await botonCon(p, 'Ocultar')!.click();
    expect(p.textContent).not.toContain(secreto);
    await botonCon(p, 'Copiar clave')!.click();
    expect(copiados).toEqual([secreto]);
    expect(JSON.stringify(todos(p).map((x) => x.attrs))).not.toContain('dos líneas');
    const sin = ena(pantallaReceptor({ t: 'abierto', secreto, borrado: false, porRespaldo: false }, o));
    expect(sin.textContent).not.toContain('Ya no queda copia');
    expect(sin.textContent).toContain('Si cierras esta página no podrás volver a verlo.');
  }));
});

describe('E: el boton de atras', () => {
  beforeEach(() => olvidarHojas());
  const protegido = (p: Elemento): Elemento | undefined => buscar(p, (x) => x.attrs['data-al-salir'] !== undefined);

  it('Subiendo: el boton de detener lleva data-al-salir', conDom(() => {
    const p = ena(E.pantallaSubiendo({ nombre: 'a.pdf', avance: { hechos: 0, total: 1 }, alCancelar: () => undefined }));
    expect(protegido(p)?.textContent).toBe('Detener la subida');
  }));

  it('en la lista, detener la subida no protege la salida', conDom(() => {
    const p = ena(E.pantallaEnlaces({
      enlaces: [enlace({ estado: 'subiendo', archivo: { nombre: 'a.pdf', tamano: 10 } })], subidaEnCurso: 'AAAAAAAAAAAAAAAAAAAAAA',
      avisos: false, alAbrir: () => undefined, alCancelar: async () => undefined, alDetener: async () => undefined, alQuitar: async () => undefined, alCrear: () => undefined, alAvisos: async () => undefined,
    }));
    expect(botonCon(p, 'Detener la subida')).toBeDefined();
    expect(protegido(p)).toBeUndefined();
  }));

  it('Enlace creado: Ir a mis enlaces lleva data-al-salir hasta que se copia; despues no', conDom(async () => {
    const p = ena(E.pantallaEnlaceCreado({ enlace: 'https://ejemplo.test/i/x#y', vence: 0, alCompartir: null, alCopiar: async () => undefined, alCopiarSolo: async () => undefined, alListo: () => undefined, textos: INVITACION }));
    expect(protegido(p)?.textContent).toBe('Ir a mis enlaces');
    await protegido(p)!.click();
    await botonCon(p, 'No, volver')!.click();
    expect(protegido(p)?.textContent).toBe('Ir a mis enlaces');
    await botonCon(p, 'Copiar')!.click();
    expect(protegido(p)).toBeUndefined();
    expect(botonCon(p, 'Ir a mis enlaces')).toBeDefined();
  }));

  it('atras con una pregunta a la vista la cierra como el «No» y corre lo que esperaba', conDom(async () => {
    let salio = 0;
    let repintados = 0;
    const p = ena(E.pantallaSubiendo({ nombre: 'a.pdf', avance: { hechos: 0, total: 1 }, alCancelar: () => void salio++ }));
    await protegido(p)!.click();
    trasLaHoja(() => void repintados++);
    cancelarHojas();
    expect(hoja(p)).toBeUndefined();
    expect(hojaAbierta()).toBe(false);
    expect([salio, repintados]).toEqual([0, 1]);
  }));

  it('atras con la accion de la hoja en marcha no la cierra', conDom(async () => {
    let soltar: () => void = () => undefined;
    const p = ena(E.pantallaSubiendo({ nombre: 'a.pdf', avance: { hechos: 0, total: 1 }, alCancelar: () => new Promise<void>((ok) => { soltar = ok; }) }));
    await protegido(p)!.click();
    const enMarcha = botonCon(p, 'Sí, detener')!.click();
    cancelarHojas();
    expect(hojaAbierta()).toBe(true);
    soltar();
    await enMarcha;
    expect(hojaAbierta()).toBe(false);
  }));
});

describe('E: avisar cuando hay hojas', () => {
  beforeEach(() => olvidarHojas());

  it('avisa al abrir la primera y al no quedar ninguna, antes de correr lo que esperaba', conDom(async () => {
    const visto: string[] = [];
    vigilarHojas((hay) => void visto.push(hay ? 'hay' : 'no hay'));
    try {
      const p = ena(E.pantallaSubiendo({ nombre: 'a.pdf', avance: { hechos: 0, total: 1 }, alCancelar: () => undefined }));
      await botonCon(p, 'Detener la subida')!.click();
      trasLaHoja(() => void visto.push('lo que esperaba'));
      await botonCon(p, 'No, seguir')!.click();
      expect(visto).toEqual(['hay', 'no hay', 'lo que esperaba']);
      visto.length = 0;
      await botonCon(p, 'Detener la subida')!.click();
      olvidarHojas();
      olvidarHojas();
      expect(visto).toEqual(['hay', 'no hay']);
    } finally {
      vigilarHojas(null);
    }
  }));
});
