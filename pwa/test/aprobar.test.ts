import { describe, expect, it } from 'vitest';
import type { Solicitud } from '@santo-y-sena/nucleo/aprobacion-local';
import {
  destinoDeAviso, FRASE_FIJA, FRASE_FIJA_OTRA, laPideOtraPersona, MENSAJE_YA_RESUELTA, resultadoAprobar,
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
const ruta = (clase: string) =>
  sol('ruta-web', { persona: 'Ana', idPersona: ID, sistema: 'Panel', idSistema: 'panel', metodo: 'GET', ruta: '/a', clase });
const cambiar = sol('persona', { accion: 'cambiar', id: ID, nombre: 'Ana', sistemas: ['panel'], horario: null, maxMinutos: null });
const quitarPersona = sol('persona', { accion: 'quitar', id: ID, nombre: 'Ana' });

const HECHO = 'Hecho. Ya se lo dijimos a tu servidor.';
const USA = 'Tu servidor ya puede usar la clave «x».';

// solicitud, siApruebas, la pide otra persona, texto al aprobar
const CASOS: Array<[string, Solicitud, string, boolean, string]> = [
  ['desbloquear', sol('desbloquear', {}),
    'Tu servidor podrá usar las claves que tú permitas, hasta que cierres la bóveda.', false, 'La bóveda quedó abierta.'],
  ['desbloquear con alias', sol('desbloquear', { alias: 'x' }),
    'Se abre la bóveda y tu servidor podrá usar la clave «x» hasta que la cierres.', false, 'La bóveda quedó abierta.'],
  ['desbloquear con jornada', sol('desbloquear', { jornada: ['panel'] }),
    'Se abre la bóveda y las personas de tu negocio podrán entrar hoy a los sistemas de abajo.', false, 'La bóveda quedó abierta.'],
  ['desbloquear con alias y jornada', sol('desbloquear', { alias: 'x', jornada: ['panel'] }),
    'Se abre la bóveda, tu servidor podrá usar la clave «x» hasta que la cierres y las personas de tu negocio podrán entrar hoy a los sistemas de abajo.',
    false, 'La bóveda quedó abierta.'],
  ['permiso', sol('permiso', { alias: 'x', tipo: 'mysql', destino: 'd' }),
    'Tu servidor podrá usar la clave «x» hasta que cierres la bóveda.', false, USA],
  ['uso', sol('uso', { alias: 'x', tipo: 'mysql', destino: 'd' }), 'Tu servidor usará la clave «x» una sola vez.', false, USA],
  ['tope', sol('tope', { alias: 'x', tipo: 'mysql', destino: 'd', tope: 20, usos: 21 }),
    'La clave «x» podrá usarse otras 20 veces en la próxima hora.', false, USA],
  ['agregar', sol('agregar', { alias: 'x', tipo: 'mysql', destino: 'd' }),
    'Se guarda una clave nueva en tu bóveda con el nombre «x».', false, 'La clave «x» quedó guardada.'],
  ['generar', sol('generar', { admin: 'a', usuario: 'u', base: 'b', permisos: 'SELECT' }),
    'Se crea un usuario nuevo en tu base de datos «b» y su clave llega a este teléfono.', false,
    'El usuario se está creando. Su clave te llega aquí en un momento.'],
  ['politica', sol('politica', { alias: 'x', antes: {}, despues: { tope: 1 } }),
    'Cambia cuándo hay que pedirte permiso para usar la clave «x».', false, 'El cambio quedó hecho.'],
  ['jornada', sol('jornada', { sistemas: ['panel'] }),
    'Las personas de tu negocio podrán entrar hoy a los sistemas de abajo, hasta que la bóveda se cierre.', false, HECHO],
  ['sistema guardar', sol('sistema', { accion: 'guardar', sistema }),
    'Las personas que tú elijas podrán entrar a «Panel» sin conocer su clave.', false, HECHO],
  ['sistema quitar', sol('sistema', { accion: 'quitar', id: 'panel', nombre: 'Panel' }),
    'Se borra el sistema «Panel» y todas las personas pierden el acceso a él.', false, HECHO],
  ['persona confirmar', confirmar,
    'Ana podrá entrar a los sistemas que le asignes. Aprueba solo si te dijo este mismo código.', true, 'Ana ya puede entrar.'],
  ['persona quitar', quitarPersona, 'Ana pierde el acceso a todos los sistemas.', false, HECHO],
  ['persona cambiar', cambiar, 'El acceso de Ana queda como se ve abajo. Si estaba cortado, lo recupera.', false, HECHO],
  ['ruta-web sensible', ruta('sensible'), 'Ana podrá abrir esa dirección en «Panel» durante 10 minutos.', true, 'Ana ya puede seguir.'],
  ['ruta-web descarga', ruta('descarga'), 'Ana podrá descargar de esa dirección en «Panel» durante 10 minutos.', true, 'Ana ya puede seguir.'],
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

  it('con el reloj del telefono atrasado no cuenta minutos negativos', () => {
    expect(textoCuando(s, CREADA - 90_000)).toMatch(/^Hace un momento · /);
  });
});

describe('resultadoRechazar', () => {
  const s = sol('permiso', { alias: 'x', tipo: 't', destino: 'd' });
  const abierta = {
    t: 'rechazada', titulo: 'No se aprobó nada',
    texto: 'Si no sabes quién lo pidió, cierra la bóveda y revisa tu servidor.', ofreceCerrar: true,
  };

  it('ofrece cerrar si la boveda esta abierta o no se sabe', () => {
    expect(resultadoRechazar(s, null)).toEqual(abierta);
    expect(resultadoRechazar(s, { desbloqueada: true })).toEqual(abierta);
  });

  it('con la boveda cerrada no ofrece cerrar', () => {
    expect(resultadoRechazar(s, { desbloqueada: false })).toEqual({
      t: 'rechazada', titulo: 'No se aprobó nada',
      texto: 'Si no sabes quién lo pidió, revisa tu servidor. La bóveda está cerrada.', ofreceCerrar: false,
    });
  });

  it('si la origina otra persona', () => {
    for (const o of [confirmar, ruta('sensible')]) {
      expect(resultadoRechazar(o, null)).toEqual({
        t: 'rechazada', titulo: 'No se aprobó', texto: 'Esa persona tendrá que pedirlo otra vez.', ofreceCerrar: false,
      });
    }
  });
});

describe('destinoDeAviso', () => {
  const ir = (etiqueta: string, vivas: string[], enTarea = false) => destinoDeAviso({ etiqueta, vivas, enTarea });

  it('lleva segun la etiqueta y las solicitudes vivas', () => {
    expect(ir('santo-aprobar', ['a'])).toEqual({ t: 'detalle', id: 'a' });
    expect(ir('santo-aprobar', ['a', 'b'])).toEqual({ t: 'inicio', mensaje: null });
    expect(MENSAJE_YA_RESUELTA).toBe('Esa solicitud ya se resolvió o venció.');
    expect(ir('santo-aprobar', [])).toEqual({ t: 'inicio', mensaje: MENSAJE_YA_RESUELTA });
    expect(ir('santo-aviso', ['a'])).toEqual({ t: 'negocio' });
    expect(ir('santo-enlace', ['a'])).toEqual({ t: 'inicio', mensaje: null });
    expect(ir('otra', [])).toEqual({ t: 'inicio', mensaje: null });
  });

  it('con una tarea a medias no mueve nada', () => {
    for (const e of ['santo-aprobar', 'santo-aviso', 'santo-enlace', 'otra']) {
      expect(ir(e, ['a'], true)).toEqual({ t: 'nada' });
      expect(ir(e, [], true)).toEqual({ t: 'nada' });
    }
  });
});
