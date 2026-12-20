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

  it('tacha la clave escrita como texto JSON (con \\/, \\" y \\uXXXX) y con entidades HTML', () => {
    const raro = 'p/a"s<s&w\'o>rd\\ñ-123';
    // JSON tal como lo da JSON.stringify, con la barra escapada (PHP json_encode) y con todo lo no ASCII en \u
    const json = JSON.stringify(raro).slice(1, -1);
    expect(tachar([raro], [`{"clave":"${json}"}`])).toBe('{"clave":"****"}');
    expect(tachar([raro], [`{"clave":"${json.replace(/\//g, '\\/')}"}`])).toBe('{"clave":"****"}');
    const ascii = json.replace(/\//g, '\\/').replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    expect(tachar([raro], [`{"clave":"${ascii}"}`])).toBe('{"clave":"****"}');
    // HTML: las cinco entidades, con &#39;, &#x27; y &#039; para el apostrofo
    const html = (ap: string) => raro.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, ap);
    for (const ap of ['&#39;', '&#x27;', '&#039;', '&apos;']) expect(tachar([raro], [`<td>${html(ap)}</td>`])).toBe('<td>****</td>');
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

  it('tacha base64 partido entre trozos (en cada punto de corte)', () => {
    const cod = Buffer.from('usuario:' + SEC).toString('base64');
    const texto = 'Authorization: Basic ' + cod + ' fin';
    const uno = tachar([SEC], [texto]);
    expect(uno).toContain('****');
    for (let i = 1; i < texto.length; i++) {
      expect(tachar([SEC], [texto.slice(0, i), texto.slice(i)])).toBe(uno);
    }
  });

  it('tacha el cuerpo base64 de una PEM partido entre trozos', () => {
    const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2EAAAADAQABAAAB\nlineaDosDelCuerpo99\n-----END OPENSSH PRIVATE KEY-----\n';
    for (const texto of ['x AAAAB3NzaC1yc2EAAAADAQABAAABlineaDosDelCuerpo99 y', 'pem:\n' + pem + 'fin']) {
      const uno = tachar([pem], [texto]);
      expect(uno).not.toContain('AAAAB3NzaC1yc2EAAAADAQABAAAB');
      expect(uno).not.toContain('lineaDosDelCuerpo99');
      for (let i = 1; i < texto.length; i++) {
        expect(tachar([pem], [texto.slice(0, i), texto.slice(i)])).toBe(uno);
      }
    }
  });

  it('de a un byte por vez da lo mismo que en un solo trozo', () => {
    const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2EAAAADAQABAAAB\nlineaDosDelCuerpo99\n-----END OPENSSH PRIVATE KEY-----\n';
    const secretos = [SEC, pem, 'clave con/espacio&raro'];
    const texto =
      'a ' + SEC + ' b ' + Buffer.from('u:' + SEC).toString('base64') + ' c ' + Buffer.from(SEC).toString('hex').toUpperCase() +
      ' d ' + encodeURIComponent('clave con/espacio&raro') + ' e ' + pem + ' f ñandú ' + Buffer.from(SEC).toString('base64url') + ' g';
    const t1 = crearTachador(secretos.map(enc));
    const uno = Buffer.concat([t1.pasar(enc(texto)), t1.terminar()]);
    const t2 = crearTachador(secretos.map(enc));
    const partes: Uint8Array[] = [];
    for (const byte of enc(texto)) partes.push(t2.pasar(Uint8Array.of(byte)));
    partes.push(t2.terminar());
    const porByte = Buffer.concat(partes);
    expect(porByte.equals(uno)).toBe(true);
    const s = dec(uno);
    expect(s).not.toContain(SEC);
    expect(s).not.toContain('lineaDosDelCuerpo99');
    expect(s).toContain('ñandú');
  });
});
