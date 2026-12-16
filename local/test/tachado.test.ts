import { describe, it, expect } from 'vitest';
import { crearTachador, variantes } from '../src/tachado.js';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const SEC = 'clave-super-secreta-123';

function tachar(secretos: string[], trozos: string[]): string {
  const t = crearTachador(secretos.map(enc));
  let out = '';
  for (const x of trozos) out += dec(t.pasar(enc(x)));
  return out + dec(t.terminar());
}

describe('tachado en flujo', () => {
  it('tacha en claro', () => {
    expect(tachar([SEC], ['a ' + SEC + ' b'])).toBe('a **** b');
  });

  it('tacha base64 estandar y url en las tres alineaciones', () => {
    for (const pre of ['usuario:', 'usuari:', 'usuar:', 'x', 'xy', '']) {
      const b = Buffer.from(pre + SEC).toString('base64');
      const u = Buffer.from(pre + SEC).toString('base64url');
      for (const cod of [b, u]) {
        const salida = tachar([SEC], ['Authorization: ' + cod]);
        expect(salida).toContain('****');
        expect(salida).not.toContain(cod.slice(Math.ceil((pre.length * 8) / 6) + 1, -2));
      }
    }
  });

  it('tacha base64 con secreto binario que usa + y /', () => {
    const sec = '\xfb\xff\xfe\xfb\xff\xfe-valores';
    const bytes = Uint8Array.from(Buffer.from(sec, 'latin1'));
    const b = Buffer.from(bytes).toString('base64');
    const t = crearTachador([bytes]);
    const s = dec(t.pasar(enc('x=' + b))) + dec(t.terminar());
    expect(s).toContain('****');
  });

  it('tacha hex en minusculas y mayusculas y url-encoded', () => {
    const sec = 'clave con/espacio&raro';
    const hex = Buffer.from(sec).toString('hex');
    expect(tachar([sec], [hex])).toBe('****');
    expect(tachar([sec], [hex.toUpperCase()])).toBe('****');
    expect(tachar([sec], [encodeURIComponent(sec)])).toBe('****');
  });

  it('tacha un secreto partido en 2 y en 3 trozos', () => {
    expect(tachar([SEC], ['uno ' + SEC.slice(0, 7), SEC.slice(7) + ' dos'])).toBe('uno **** dos');
    expect(tachar([SEC], ['uno ' + SEC.slice(0, 5), SEC.slice(5, 14), SEC.slice(14) + ' dos'])).toBe('uno **** dos');
  });

  it('tacha cuando la ultima parte llega en terminar()', () => {
    const t = crearTachador([enc(SEC)]);
    const a = dec(t.pasar(enc('x ' + SEC.slice(0, 10))));
    const b = dec(t.pasar(enc(SEC.slice(10))));
    expect(a + b + dec(t.terminar())).toBe('x ****');
    const t2 = crearTachador([enc(SEC)]);
    expect(dec(t2.pasar(enc('x ' + SEC))) + dec(t2.terminar())).toBe('x ****');
  });

  it('texto sin secretos sale identico y concatenado igual', () => {
    const trozos = ['hola ', 'mundo, esto no ', 'tiene nada', ' de secreto'];
    expect(tachar([SEC], trozos)).toBe(trozos.join(''));
    expect(tachar([SEC], [])).toBe('');
  });

  it('no tacha secretos de menos de 8 bytes', () => {
    expect(variantes(enc('1234567'))).toEqual([]);
    expect(tachar(['1234567'], ['clave 1234567 fin'])).toBe('clave 1234567 fin');
  });

  it('tacha una llave PEM tambien por su cuerpo base64', () => {
    const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2EAAAADAQABAAAB\nlineaDosDelCuerpo99\n-----END OPENSSH PRIVATE KEY-----\n';
    expect(tachar([pem], ['x AAAAB3NzaC1yc2EAAAADAQABAAAB y'])).toBe('x **** y');
    expect(tachar([pem], ['x AAAAB3NzaC1yc2EAAAADAQABAAABlineaDosDelCuerpo99 y'])).toBe('x **** y');
    expect(tachar([pem], ['x lineaDosDelCuerpo99 y'])).toBe('x **** y');
  });
});
