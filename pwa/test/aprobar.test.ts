import { describe, expect, it } from 'vitest';
import type { Solicitud } from '@santo-y-sena/nucleo/aprobacion-local';
import {
  destinoDeAviso, FRASE_FIJA, FRASE_FIJA_OTRA, hayTarea, laPideOtraPersona, MENSAJE_NADA_ESPERA, resultadoAprobar,
  resultadoRechazar, siApruebas, TEXTO_NO_APROBAR, TEXTO_NO_FUI_YO, textoCuando,
} from '../src/aprobar.js';
import { textoSolicitud } from '../src/logica.js';

const CREADA = 1_700_000_000_000;
const sol = (tipo: Solicitud['tipo'], detalle: object): Solicitud => ({
  id: new Uint8Array(16), tipo, detalle: JSON.stringify(detalle), quien: 'cli@equipo',
  pkEfimera: new Uint8Array(tipo === 'desbloquear' ? 32 : 0), creada: CREADA, vence: CREADA + 300_000,
});

const sistema = {
  id: 'panel', nombre: 'Panel', inicio: 'https://panel.ejemplo.test/', alias: 'web-panel', permitidos: [], plantilla: null,
  entrada: 'puerta', reglas: { sensibles: [], descargas: 'pedir', ritmoPorMin: 600, salir: null }, receta: null,
};
const ID = 'AAAAAAAAAAA';
const confirmar = sol('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '123456' });
const ruta = (clase: string, metodo = 'GET') =>
  sol('ruta-web', { persona: 'Ana', idPersona: ID, sistema: 'Panel', idSistema: 'panel', metodo, ruta: '/a', clase });
const cambiar = sol('persona', { accion: 'cambiar', id: ID, nombre: 'Ana', sistemas: ['panel'], horario: null, maxMinutos: null });
const quitarPersona = sol('persona', { accion: 'quitar', id: ID, nombre: 'Ana' });

const aprobaste = (que: string) => `Aprobaste ${que}. Ya se lo dijimos a tu servidor.`;
const USA = 'Aprobaste usar la clave «x». Ya se lo dijimos a tu servidor.';
const GUARDA = 'Aprobaste guardar la clave «x». Ya se lo dijimos a tu servidor.';
const GUARDA_PROGRAMA = 'Aprobaste guardar «x» para los programas de tu servidor. Ya se lo dijimos a tu servidor.';
const CAMBIA =
  'Se cambia «x», que usan los programas de tu servidor. Podrán leer el valor nuevo sin pedirte permiso, también con la bóveda cerrada.';

// solicitud, siApruebas, la pide otra persona, texto al aprobar
const CASOS: Array<[string, Solicitud, string, boolean, string]> = [
  ['desbloquear', sol('desbloquear', {}),
    'Tu servidor podrá usar las claves que tú permitas, hasta que la bóveda se cierre.', false, 'Aprobaste abrir la bóveda. Ya se lo dijimos a tu servidor.'],
  ['desbloquear con alias', sol('desbloquear', { alias: 'x' }),
    'Se abre la bóveda y tu servidor podrá usar la clave «x» hasta que se cierre.', false, 'Aprobaste abrir la bóveda y usar la clave «x». Ya se lo dijimos a tu servidor.'],
  ['desbloquear con jornada', sol('desbloquear', { jornada: ['panel'] }),
    'Se abre la bóveda y las personas de tu negocio podrán entrar hoy a los sistemas de abajo.', false, 'Aprobaste abrir la bóveda y abrir por hoy tu negocio. Ya se lo dijimos a tu servidor.'],
  ['desbloquear con alias y jornada', sol('desbloquear', { alias: 'x', jornada: ['panel'] }),
    'Se abre la bóveda, tu servidor podrá usar la clave «x» hasta que se cierre y las personas de tu negocio podrán entrar hoy a los sistemas de abajo.',
    false, 'Aprobaste abrir la bóveda, usar la clave «x» y abrir por hoy tu negocio. Ya se lo dijimos a tu servidor.'],
  ['permiso', sol('permiso', { alias: 'x', tipo: 'mysql', destino: 'd' }),
    'Tu servidor podrá usar la clave «x» hasta que la bóveda se cierre.', false, USA],
  ['uso', sol('uso', { alias: 'x', tipo: 'mysql', destino: 'd' }), 'Tu servidor usará la clave «x» una sola vez.', false, USA],
  ['tope', sol('tope', { alias: 'x', tipo: 'mysql', destino: 'd', tope: 20, usos: 21 }),
    'La clave «x» podrá usarse otras 20 veces en la próxima hora.', false, USA],
  ['agregar', sol('agregar', { alias: 'x', tipo: 'mysql', destino: 'd' }),
    'Se guarda una clave nueva en tu bóveda con el nombre «x».', false, GUARDA],
  ['agregar que reemplaza', sol('agregar', { alias: 'x', tipo: 'web', destino: 'd', reemplaza: true }),
    'Se guarda la clave «x» en tu bóveda y reemplaza la que había con ese nombre.', false, GUARDA],
  ['agregar de programa', sol('agregar', { alias: 'x', tipo: 'programa', destino: 'programas de este usuario' }),
    'Se guarda «x» para los programas de tu servidor. Podrán leerla sin pedirte permiso, también con la bóveda cerrada.',
    false, GUARDA_PROGRAMA],
  ['rotar de programa', sol('agregar', { alias: 'x', tipo: 'programa', destino: 'valor nuevo: reemplaza al anterior' }), CAMBIA,
    false, GUARDA_PROGRAMA],
  ['programa con reemplaza', sol('agregar', { alias: 'x', tipo: 'programa', destino: 'programas de este usuario', reemplaza: true }), CAMBIA,
    false, GUARDA_PROGRAMA],
  // un destino que no es el de agregar no se presenta como nuevo
  ['programa con otro destino', sol('agregar', { alias: 'x', tipo: 'programa', destino: 'otro' }), CAMBIA,
    false, GUARDA_PROGRAMA],
  ['generar', sol('generar', { admin: 'a', usuario: 'u', base: 'b', permisos: 'SELECT' }),
    'Se crea en tu base de datos «b» un usuario con permisos de SELECT. Su clave queda guardada en tu bóveda y también llega a este teléfono.', false,
    'Aprobaste crear el usuario. Su clave te llega aquí en un momento.'],
  ['politica', sol('politica', { alias: 'x', antes: {}, despues: { tope: 1 } }),
    'Cambian las reglas para usar la clave «x»: quedan como se ve abajo.', false, 'Aprobaste el cambio. Ya se lo dijimos a tu servidor.'],
  ['jornada', sol('jornada', { sistemas: ['panel'] }),
    'Las personas de tu negocio podrán entrar hoy a los sistemas de abajo, hasta que la bóveda se cierre.', false, aprobaste('abrir por hoy tu negocio')],
  ['sistema guardar', sol('sistema', { accion: 'guardar', sistema }),
    'Las personas que tú elijas podrán entrar a «Panel» sin conocer su clave. Si ya tienes un sistema con el Id «panel», este lo reemplaza y quienes entraban a aquel entrarán a este.', false, aprobaste('guardar el sistema «Panel»')],
  ['sistema quitar', sol('sistema', { accion: 'quitar', id: 'panel', nombre: 'Panel' }),
    'Se borra el sistema «Panel» y todas las personas pierden el acceso a él. Su clave guardada también se borra si ningún otro sistema la usa.', false, aprobaste('quitar el sistema «Panel»')],
  ['persona confirmar', confirmar,
    'Ana podrá entrar a los sistemas que le asignes. Aprueba solo si te dijo este mismo código.', true, 'Aprobaste a Ana. Dale acceso a sus sistemas en «Mi negocio».'],
  ['persona quitar', quitarPersona, 'Ana pierde el acceso a todos los sistemas.', false, aprobaste('quitar a Ana')],
  ['persona cambiar', cambiar, 'El acceso de Ana queda como se ve abajo. Si estaba cortado, lo recupera.', false, aprobaste('el cambio de Ana')],
  ['ruta-web sensible', ruta('sensible'), 'Ana podrá abrir esa dirección en «Panel» durante 10 minutos.', true, 'Aprobaste lo que pidió Ana. Ya se lo dijimos a tu servidor.'],
  ['ruta-web sensible que solo mira', ruta('sensible', 'HEAD'), 'Ana podrá abrir esa dirección en «Panel» durante 10 minutos.', true, 'Aprobaste lo que pidió Ana. Ya se lo dijimos a tu servidor.'],
  ['ruta-web que envia cambios', ruta('sensible', 'POST'), 'Ana podrá enviar cambios a esa dirección en «Panel» durante 10 minutos.', true, 'Aprobaste lo que pidió Ana. Ya se lo dijimos a tu servidor.'],
  ['ruta-web descarga con otro metodo', ruta('descarga', 'POST'), 'Ana podrá descargar de esa dirección en «Panel» durante 10 minutos.', true, 'Aprobaste lo que pidió Ana. Ya se lo dijimos a tu servidor.'],
  ['ruta-web descarga', ruta('descarga'), 'Ana podrá descargar de esa dirección en «Panel» durante 10 minutos.', true, 'Aprobaste lo que pidió Ana. Ya se lo dijimos a tu servidor.'],
];

describe('lo que se dice de cada solicitud', () => {
  it.each(CASOS)('%s', (_n, s, frase, otra, hecho) => {
    expect(textoSolicitud(s).entendida).toBe(true);
    expect(siApruebas(s)).toBe(frase);
    expect(laPideOtraPersona(s)).toBe(otra);
    expect(resultadoAprobar(s)).toEqual({ t: 'aprobada', titulo: 'Aprobado', texto: hecho });
  });

  it('lo que no se entiende no tiene frase ni es de otra persona', () => {
    for (const s of [
      sol('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '1' }),
      sol('ruta-web', { persona: 'Ana' }),
      sol('desbloquear', { jornada: [] }),
      sol('sistema', { accion: 'otra' }),
    ]) {
      expect(textoSolicitud(s).entendida).toBe(false);
      expect(siApruebas(s)).toBeNull();
      expect(laPideOtraPersona(s)).toBe(false);
    }
  });

  it('neutraliza los caracteres enganosos de los nombres', () => {
    const s = sol('permiso', { alias: 'a\u202Eb', tipo: 't', destino: 'd' });
    expect(siApruebas(s)).toContain('«a\uFFFDb»');
    expect(resultadoAprobar(s).texto).toContain('«a\uFFFDb»');
    const p = sol('persona', { accion: 'quitar', id: ID, nombre: 'A\u202En' });
    expect(siApruebas(p)).toBe('A\uFFFDn pierde el acceso a todos los sistemas.');
  });

  // las comillas y los signos de marcado se muestran tal cual (son texto, no HTML); el salto de linea no
  const MALO = 'a"»<b>\nc';
  const LIMPIO = 'a"»<b>\uFFFDc';

  it('neutraliza el nombre del sistema al guardarlo y al quitarlo', () => {
    const g = sol('sistema', { accion: 'guardar', sistema: { ...sistema, nombre: MALO } });
    expect(siApruebas(g)).toContain(`podrán entrar a «${LIMPIO}» sin conocer su clave. Si ya tienes un sistema con el Id «panel»,`);
    const q = sol('sistema', { accion: 'quitar', id: 'panel', nombre: MALO });
    expect(siApruebas(q)).toContain(`el sistema «${LIMPIO}» y`);
    expect(resultadoAprobar(g).texto).toBe(aprobaste(`guardar el sistema «${LIMPIO}»`));
    expect(resultadoAprobar(q).texto).toBe(aprobaste(`quitar el sistema «${LIMPIO}»`));
    expect(resultadoAprobar(sol('persona', { accion: 'quitar', id: ID, nombre: MALO })).texto).toBe(aprobaste(`quitar a ${LIMPIO}`));
    // lo que no se entiende no se describe
    expect(resultadoAprobar(sol('sistema', { accion: 'otra' })).texto).toBe('Hecho. Ya se lo dijimos a tu servidor.');
  });

  it('neutraliza la persona y el sistema de ruta-web', () => {
    const s = sol('ruta-web', { persona: MALO, idPersona: ID, sistema: MALO, idSistema: 'panel', metodo: 'GET', ruta: '/a', clase: 'sensible' });
    expect(siApruebas(s)).toBe(`${LIMPIO} podrá abrir esa dirección en «${LIMPIO}» durante 10 minutos.`);
    expect(resultadoAprobar(s).texto).toBe(`Aprobaste lo que pidió ${LIMPIO}. Ya se lo dijimos a tu servidor.`);
  });

  it('neutraliza la base y los permisos de generar', () => {
    const s = sol('generar', { admin: 'a', usuario: 'u', base: MALO, permisos: MALO });
    expect(siApruebas(s)).toBe(`Se crea en tu base de datos «${LIMPIO}» un usuario con permisos de ${LIMPIO}. Su clave queda guardada en tu bóveda y también llega a este teléfono.`);
  });

  it('textos fijos', () => {
    expect(TEXTO_NO_FUI_YO).toBe('No fui yo');
    expect(TEXTO_NO_APROBAR).toBe('No aprobar');
    expect(FRASE_FIJA).toBe('¿Tú lo pediste? Aprueba. Si no, toca «No fui yo».');
    expect(FRASE_FIJA_OTRA).toBe('¿Esperabas esto de esa persona? Aprueba. Si no, toca «No aprobar».');
  });
});

describe('textoCuando', () => {
  const s = sol('desbloquear', {});
  it.each([
    [0, 'Hace un momento · tienes 5 minutos'],
    [59_999, 'Hace un momento · tienes 5 minutos'],
    [60_000, 'Hace 1 minuto · tienes 4 minutos'],
    [150_000, 'Hace 2 minutos · tienes 3 minutos'],
    [250_000, 'Hace 4 minutos · tienes menos de un minuto'],
    [300_000, 'Hace 5 minutos · tienes menos de un minuto'],
    [12 * 60_000, 'Hace 12 minutos · venció'],
  ])('a los %i ms', (pasado, frase) => {
    expect(textoCuando(s, CREADA + pasado)).toBe(frase);
  });

  it.each([
    ['uso', sol('uso', { alias: 'x', tipo: 't', destino: 'd' })],
    ['ruta-web', ruta('sensible')],
  ])('%s: el servidor la da por vencida al minuto', (_n, corta) => {
    expect(textoCuando(corta, CREADA)).toBe('Hace un momento · tienes menos de un minuto');
    expect(textoCuando(corta, CREADA + 60_000)).toBe('Hace 1 minuto · tienes menos de un minuto');
    expect(textoCuando(corta, CREADA + 60_001)).toBe('Hace 1 minuto · venció');
  });

  it('con el reloj del telefono atrasado no cuenta minutos negativos', () => {
    expect(textoCuando(s, CREADA - 90_000)).toMatch(/^Hace un momento · /);
  });
});

describe('resultadoRechazar', () => {
  const s = sol('permiso', { alias: 'x', tipo: 't', destino: 'd' });

  it('siempre ofrece cerrar la boveda: el telefono no sabe si esta abierta', () => {
    for (const x of [s, sol('desbloquear', {}), sol('uso', { mal: 1 })]) {
      expect(resultadoRechazar(x)).toEqual({
        t: 'rechazada', titulo: 'No se aprobó nada',
        texto: 'Si no sabes quién lo pidió, cierra la bóveda y revisa tu servidor.', ofreceCerrar: true,
      });
    }
  });

  it('si la origina otra persona', () => {
    for (const o of [confirmar, ruta('sensible')]) {
      expect(resultadoRechazar(o)).toEqual({
        t: 'rechazada', titulo: 'No se aprobó', texto: 'Esa persona tendrá que pedirlo otra vez.', ofreceCerrar: false,
      });
    }
  });
});

describe('destinoDeAviso', () => {
  const ir = (etiqueta: string, vivas: string[], enTarea = false) => destinoDeAviso({ etiqueta, vivas, enTarea, leido: true });

  it('lleva segun la etiqueta y las solicitudes vivas', () => {
    expect(ir('santo-aprobar', ['a'])).toEqual({ t: 'detalle', id: 'a' });
    expect(ir('santo-aprobar', ['a', 'b'])).toEqual({ t: 'inicio', mensaje: null });
    expect(MENSAJE_NADA_ESPERA).toBe('No hay ninguna solicitud esperando.');
    expect(ir('santo-aprobar', [])).toEqual({ t: 'inicio', mensaje: MENSAJE_NADA_ESPERA });
    for (const vivas of [[], ['a'], ['a', 'b']]) expect(ir('santo-clave', vivas)).toEqual({ t: 'inicio', mensaje: null });
    expect(ir('santo-aviso', ['a'])).toEqual({ t: 'negocio' });
    expect(ir('santo-enlace', ['a'])).toEqual({ t: 'inicio', mensaje: null });
    expect(ir('otra', [])).toEqual({ t: 'inicio', mensaje: null });
  });

  it('con una tarea a medias no mueve nada', () => {
    for (const e of ['santo-aprobar', 'santo-clave', 'santo-aviso', 'santo-enlace', 'otra']) {
      expect(ir(e, ['a'], true)).toEqual({ t: 'nada' });
      expect(ir(e, [], true)).toEqual({ t: 'nada' });
    }
  });

  it('sin haber podido leer el buzon no dice nada, y con una viva guardada va a ella', () => {
    expect(destinoDeAviso({ etiqueta: 'santo-aprobar', vivas: [], enTarea: false, leido: false })).toEqual({ t: 'inicio', mensaje: null });
    expect(destinoDeAviso({ etiqueta: 'santo-aprobar', vivas: ['a'], enTarea: false, leido: false })).toEqual({ t: 'detalle', id: 'a' });
  });
});

describe('hayTarea', () => {
  const libre = { conBarra: true, detalleVencido: false, hoja: false, subida: false, editado: false, accion: false };

  it('una pantalla sin barra es una tarea, salvo el detalle de una vencida', () => {
    expect(hayTarea(libre)).toBe(false);
    expect(hayTarea({ ...libre, conBarra: false })).toBe(true);
    expect(hayTarea({ ...libre, conBarra: false, detalleVencido: true })).toBe(false);
  });

  it('una hoja, una subida, algo escrito o una accion en marcha siempre lo son', () => {
    for (const k of ['hoja', 'subida', 'editado', 'accion'] as const) {
      expect(hayTarea({ ...libre, [k]: true })).toBe(true);
      expect(hayTarea({ ...libre, conBarra: false, detalleVencido: true, [k]: true })).toBe(true);
    }
  });
});
