import { describe, it, expect } from 'vitest';
import type { Entrada, Horario, Persona, SistemaGuardado } from '../src/boveda.js';
import { apuntaAEsteServidor, dentroDeHorario, finDeHorario, personaValida, reglasPorDefecto, secretoWeb, sistemaValido } from '../src/puerta/registros.js';

const persona = (o: Record<string, unknown> = {}): Persona =>
  ({
    id: 'AAAAAAAAAAA', nombre: 'Ana', credId: 'Y3JlZA', spki: 'c3BraQ', contador: 0,
    sistemas: ['panel'], horario: null, maxMinutos: null, creada: '2026-12-17T00:00:00.000Z', ...o,
  }) as Persona;

const sistema = (o: Record<string, unknown> = {}): SistemaGuardado =>
  ({
    id: 'panel', nombre: 'Panel', inicio: 'https://panel.ejemplo.test/entrar', alias: 'panel-web', permitidos: ['panel.ejemplo.test'],
    plantilla: null, entrada: 'puerta', reglas: reglasPorDefecto(null), receta: null, ...o,
  }) as SistemaGuardado;

describe('personaValida', () => {
  it('acepta una persona completa y rechaza lo fuera de rango', () => {
    expect(personaValida(persona())).toBe(true);
    expect(personaValida(persona({ maxMinutos: 15 }))).toBe(true);
    expect(personaValida(persona({ maxMinutos: 480 }))).toBe(true);
    expect(personaValida(persona({ maxMinutos: 14 }))).toBe(false);
    expect(personaValida(persona({ maxMinutos: 481 }))).toBe(false);
    expect(personaValida(persona({ horario: { dias: [1, 7], desde: '08:00', hasta: '17:00' } }))).toBe(false);
    expect(personaValida(persona({ horario: { dias: [1], desde: '24:00', hasta: '17:00' } }))).toBe(false);
    expect(personaValida(persona({ horario: { dias: [1], desde: '08:00', hasta: '17:00' } }))).toBe(true);
    expect(personaValida(persona({ nombre: '' }))).toBe(false);
    expect(personaValida(persona({ nombre: 'a\u202eb' }))).toBe(false);
    expect(personaValida(persona({ id: 'corto' }))).toBe(false);
    expect(personaValida(null)).toBe(false);
  });
});

describe('sistemaValido', () => {
  it('acepta uno bien formado', () => {
    expect(sistemaValido(sistema())).toBe(true);
    expect(sistemaValido(sistema({ receta: { usuario: '#u', clave: '#c', boton: '#b', totp: null } }))).toBe(true);
  });

  it('rechaza id portal, inicio sin https, con usuario o con espacios', () => {
    expect(sistemaValido(sistema({ id: 'portal' }))).toBe(false);
    expect(sistemaValido(sistema({ id: 'Mayus' }))).toBe(false);
    expect(sistemaValido(sistema({ inicio: 'http://panel.ejemplo.test/' }))).toBe(false);
    expect(sistemaValido(sistema({ inicio: 'https://ana:clave@panel.ejemplo.test/' }))).toBe(false);
    expect(sistemaValido(sistema({ inicio: 'https://panel.ejemplo.test/a b' }))).toBe(false);
  });

  it('topes de reglas: 16 sensibles y ritmo de 30 a 6000', () => {
    const reglas = (o: Record<string, unknown>) => ({ ...reglasPorDefecto(null), ...o });
    expect(sistemaValido(sistema({ reglas: reglas({ sensibles: Array(16).fill('x') }) }))).toBe(true);
    expect(sistemaValido(sistema({ reglas: reglas({ sensibles: Array(17).fill('x') }) }))).toBe(false);
    expect(sistemaValido(sistema({ reglas: reglas({ ritmoPorMin: 29 }) }))).toBe(false);
    expect(sistemaValido(sistema({ reglas: reglas({ ritmoPorMin: 30 }) }))).toBe(true);
    expect(sistemaValido(sistema({ reglas: reglas({ ritmoPorMin: 6001 }) }))).toBe(false);
    expect(sistemaValido(sistema({ reglas: reglas({ descargas: 'otra' }) }))).toBe(false);
  });
});

describe('apuntaAEsteServidor', () => {
  const internos = [
    'https://localhost/', 'https://app.localhost/', 'https://127.0.0.1/', 'https://127.1.2.3/', 'https://2130706433/', 'https://0x7f.1/',
    'https://10.0.0.5/', 'https://172.16.0.1/', 'https://172.31.255.1/', 'https://192.168.1.1/', 'https://169.254.169.254/', 'https://0.0.0.0/',
    'https://[::1]/', 'https://[::]/', 'https://[fe80::1]/', 'https://[fd00::1]/', 'https://[::ffff:127.0.0.1]/',
    'https://100.64.0.1/', 'https://127.0.0.1:2083/', 'https://localhost:2087/', 'https://10.0.0.5:2096/',
  ];
  it('rechaza localhost e IP internas en cualquier puerto, tambien los de cPanel, WHM y webmail', () => {
    for (const u of internos) {
      expect(apuntaAEsteServidor(u), u).toBe(true);
      expect(sistemaValido(sistema({ inicio: u })), u).toBe(false);
    }
  });
  it('deja pasar un dominio y una IP publica con el puerto normal o uno cualquiera, incluidos 2083, 2087 y 2096 (Ruling 28)', () => {
    for (const u of [
      'https://panel.ejemplo.test/', 'https://203.0.113.7/', 'https://172.32.0.1/', 'https://ejemplo.test:8443/', 'https://[2001:db8::1]/',
      'https://ejemplo.test:2083/', 'https://ejemplo.test:2087/x', 'https://203.0.113.7:2096/',
    ]) {
      expect(apuntaAEsteServidor(u), u).toBe(false);
      expect(sistemaValido(sistema({ inicio: u })), u).toBe(true);
    }
  });
});

describe('reglasPorDefecto', () => {
  it('descargas piden con cpanel y whm; permiten en lo demas', () => {
    expect(reglasPorDefecto('cpanel')).toEqual({ sensibles: [], descargas: 'pedir', ritmoPorMin: 600, salir: null });
    expect(reglasPorDefecto('whm').descargas).toBe('pedir');
    expect(reglasPorDefecto('wordpress').descargas).toBe('permitir');
    expect(reglasPorDefecto(null).descargas).toBe('permitir');
  });
});

describe('horario', () => {
  // 2026-12-14 es lunes (getDay() = 1); hora local del servidor
  const f = (dia: number, h: number, m = 0) => new Date(2026, 11, 13 + dia, h, m).getTime();
  const laboral: Horario = { dias: [1, 2, 3, 4, 5], desde: '08:00', hasta: '17:00' };
  const noche: Horario = { dias: [5], desde: '22:00', hasta: '06:00' }; // viernes por la noche

  it('sin horario siempre se puede y no termina', () => {
    expect(dentroDeHorario(null, f(0, 3))).toBe(true);
    expect(finDeHorario(null, f(0, 3))).toBe(Infinity);
  });

  it('horario de un mismo dia', () => {
    expect(dentroDeHorario(laboral, f(1, 8))).toBe(true);
    expect(dentroDeHorario(laboral, f(1, 16, 59))).toBe(true);
    expect(dentroDeHorario(laboral, f(1, 17))).toBe(false);
    expect(dentroDeHorario(laboral, f(1, 7, 59))).toBe(false);
    expect(dentroDeHorario(laboral, f(0, 10))).toBe(false); // domingo
    expect(finDeHorario(laboral, f(2, 10))).toBe(f(2, 17));
    expect(finDeHorario(laboral, f(0, 10))).toBe(f(0, 10));
  });

  it('horario que cruza la medianoche cuenta desde el dia listado', () => {
    expect(dentroDeHorario(noche, f(5, 21, 59))).toBe(false);
    expect(dentroDeHorario(noche, f(5, 22))).toBe(true);
    expect(dentroDeHorario(noche, f(5, 23, 59))).toBe(true);
    expect(dentroDeHorario(noche, f(6, 0))).toBe(true); // sabado de madrugada
    expect(dentroDeHorario(noche, f(6, 5, 59))).toBe(true);
    expect(dentroDeHorario(noche, f(6, 6))).toBe(false);
    expect(dentroDeHorario(noche, f(5, 3))).toBe(false); // viernes de madrugada viene del jueves
    expect(dentroDeHorario(noche, f(6, 23))).toBe(false); // el sabado no esta listado
    expect(finDeHorario(noche, f(5, 23))).toBe(f(6, 6));
    expect(finDeHorario(noche, f(6, 2))).toBe(f(6, 6));
  });
});

describe('secretoWeb', () => {
  const web = (secreto: string): Entrada => ({ alias: 'w', tipo: 'web', secreto, plantilla: { inicio: 'https://a.test/', usuario: 'u' } });

  it('lee clave y semilla', () => {
    expect(secretoWeb(web(JSON.stringify({ clave: 'k' })))).toEqual({ clave: 'k' });
    expect(secretoWeb(web(JSON.stringify({ clave: 'k', totp: 'JBSWY3DP' })))).toEqual({ clave: 'k', totp: 'JBSWY3DP' });
  });

  it('lanza si no es web o el JSON es malo', () => {
    const http: Entrada = { alias: 'h', tipo: 'http', secreto: '{"clave":"k"}', plantilla: { base: 'https://a.test', auth: { forma: 'bearer' } } };
    expect(() => secretoWeb(http)).toThrow();
    expect(() => secretoWeb(web('no es json'))).toThrow();
    expect(() => secretoWeb(web('{}'))).toThrow();
    expect(() => secretoWeb(web('{"clave":""}'))).toThrow();
    expect(() => secretoWeb(web('{"clave":"k","totp":3}'))).toThrow();
  });
});
