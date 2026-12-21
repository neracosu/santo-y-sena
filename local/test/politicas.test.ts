// La copia de los horarios (Task 4): solo alias -> horario, sin secretos; modo 600; ilegible o invalida -> null.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContadorUsos, guardarHorarios, leerHorarios, mensajeFueraDeHorario, mensajeTopeSinTelefono, VENTANA_TOPE_MS } from '../src/politicas.js';
import { TOPE_MAX } from '@santo-y-sena/nucleo/politica';
import type { Entrada } from '../src/boveda.js';

const H = { dias: [1, 2, 3, 4, 5], desde: '08:00', hasta: '18:00' };
const H2 = { dias: [6], desde: '09:00', hasta: '13:00' };
const ENTRADAS: Entrada[] = [
  { alias: 'api', tipo: 'http', secreto: 'tok-secreto-inventado-98765', plantilla: { base: 'https://ejemplo.test/v1', auth: { forma: 'bearer' } }, politica: { horario: H, tope: 30 } },
  {
    alias: 'bd',
    tipo: 'mysql',
    secreto: 'clave-mysql-inventada-4321',
    plantilla: { host: 'localhost', puerto: 3306, usuario: 'lector', bases: ['tienda'], permiteDump: true },
    politica: { horario: H2 },
  },
  { alias: 'sin', tipo: 'http', secreto: 'otro-secreto-inventado-1', plantilla: { base: 'https://otro.test', auth: { forma: 'bearer' } }, politica: { tope: 5 } },
  { alias: 'panel', tipo: 'web', secreto: JSON.stringify({ clave: 'clave-web-inventada-123' }), plantilla: { inicio: 'https://panel.ejemplo.test/entrar', usuario: 'ana' } },
];

let dir: string;
let ruta: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'santo-horarios-'));
  ruta = join(dir, 'horarios.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('copia de horarios', () => {
  it('horario: ida y vuelta solo con alias y horario, modo 600, sin secretos ni temporales', async () => {
    await guardarHorarios(ruta, ENTRADAS);
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    const texto = readFileSync(ruta, 'utf8');
    expect(JSON.parse(texto)).toEqual({ api: H, bd: H2 });
    for (const s of ['tok-secreto', 'clave-mysql', 'otro-secreto', 'clave-web', 'tope']) expect(texto).not.toContain(s);
    expect(readdirSync(dir)).toEqual(['horarios.json']);
    const m = await leerHorarios(ruta);
    expect(m).toEqual(new Map([['api', H], ['bd', H2]]));
    // sin ningun horario queda una copia valida y vacia
    await guardarHorarios(ruta, [ENTRADAS[2]!]);
    expect(await leerHorarios(ruta)).toEqual(new Map());
  });

  it('horario: archivo inexistente, JSON roto, forma rara o un horario invalido dan null', async () => {
    expect(await leerHorarios(ruta)).toBeNull();
    for (const malo of [
      '{roto',
      '[]',
      'null',
      JSON.stringify({ api: H, bd: { dias: [9], desde: '08:00', hasta: '18:00' } }),
      JSON.stringify({ api: { ...H, desde: '18:00', hasta: '08:00' } }),
      JSON.stringify({ api: 'lun-vie 08:00-18:00' }),
      JSON.stringify({ api: { ...H, extra: 1 } }),
    ]) {
      writeFileSync(ruta, malo, { mode: 0o600 });
      expect(await leerHorarios(ruta), malo).toBeNull();
    }
  });

  it('horario: el mensaje dice la franja, la hora del servidor y que no se pidió aprobación', () => {
    const m = mensajeFueraDeHorario('api', H);
    expect(m).toContain('«api»');
    expect(m).toContain('lunes a viernes, de 08:00 a 18:00');
    expect(m).toContain('hora del servidor');
    expect(m).toContain('no se pidió aprobación');
  });
});

describe('contador de usos', () => {
  it('tope: cuenta en una ventana de 60 minutos que se desliza; reiniciar lo deja en cero', () => {
    let t = 1_000_000;
    const c = new ContadorUsos(() => t);
    const t0 = t;
    c.anotar('api');
    t += 1000;
    c.anotar('api');
    t += 1000;
    c.anotar('api');
    c.anotar('bd');
    expect(c.usos('api')).toBe(3);
    expect(c.usos('bd')).toBe(1);
    expect(c.usos('otra')).toBe(0);
    t = t0 + 59 * 60_000 + 59_000;
    expect(c.usos('api')).toBe(3);
    t = t0 + VENTANA_TOPE_MS + 1;
    expect(c.usos('api')).toBe(2);
    c.reiniciar('api');
    expect(c.usos('api')).toBe(0);
    expect(c.usos('bd')).toBe(1);
  });

  it('tope: no guarda mas de lo que el tope mas alto necesita', () => {
    let t = 0;
    const c = new ContadorUsos(() => t);
    for (let i = 0; i < TOPE_MAX + 50; i++) {
      t += 1;
      c.anotar('api');
    }
    expect(c.usos('api')).toBe(TOPE_MAX);
  });

  it('tope: el mensaje sin telefono dice el tope y como subirlo', () => {
    const m = mensajeTopeSinTelefono('api', 3);
    expect(m).toContain('«api»');
    expect(m).toContain('3 usos por hora');
    expect(m).toContain('santo politica api --tope N');
    expect(mensajeTopeSinTelefono('api', 1)).toContain('1 uso por hora');
  });
});
