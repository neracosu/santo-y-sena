// La regla del campo de clave sobre el cuerpo (cuerpo.ts): solo nombres, ya decodificados como los leeria el sistema.
import { describe, expect, it } from 'vitest';
import {
  campoDeClaveEn, candidatosDeTipo, clavesJson, consultaConClave, formatoDe, fronteras, leerCampos, MAX_FRONTERAS, NOMBRE_DE_CLAVE, nombrePhp,
  nombresMultipart, seInspecciona, tipoAdmisible, TOPE_INSPECCION, TOPE_TIPO,
} from '../src/cuerpo.js';

const b = (s: string): Buffer => Buffer.from(s, 'utf8');
const FORM = 'application/x-www-form-urlencoded';

describe('NOMBRE_DE_CLAVE', () => {
  it('reconoce los nombres de clave en cualquier capitalizacion', () => {
    for (const n of ['password', 'newpass', 'PASSWD', 'pwd', 'clave_nueva', 'Contraseña', 'user[pass]']) expect(NOMBRE_DE_CLAVE.test(n), n).toBe(true);
    for (const n of ['usuario', 'comentario', 'email', 'dato']) expect(NOMBRE_DE_CLAVE.test(n), n).toBe(false);
  });
});

describe('formatoDe', () => {
  it('lee el tipo sin importar mayusculas ni parametros', () => {
    expect(formatoDe('Application/X-WWW-Form-Urlencoded; charset=UTF-8')).toBe('urlencoded');
    expect(formatoDe('MULTIPART/FORM-DATA; boundary=x')).toBe('multipart');
    expect(formatoDe('application/json;charset=utf-8')).toBe('json');
    expect(formatoDe('application/vnd.api+json')).toBe('json');
    expect(formatoDe('text/json')).toBe('json');
    expect(formatoDe(undefined)).toBe('adivinar');
    expect(formatoDe('text/plain;charset=utf-8')).toBe('adivinar');
    expect(formatoDe('application/octet-stream')).toBeNull();
    expect(formatoDe('image/png')).toBeNull();
    // un tipo que no se reconoce se lee con las tres sintaxis (falla cerrada); el tipo se corta en `;`, `,` o espacio
    expect(formatoDe('application/xml')).toBe('adivinar');
    expect(formatoDe('application/x-www-form-urlencoded,x')).toBe('urlencoded');
    expect(formatoDe('multipart/form-data boundary=x')).toBe('multipart');
  });
});

describe('fronteras y candidatos de tipo (como PHP)', () => {
  it('cada aparicion de boundary, tambien como subcadena, terminada en `,` o `;`; cada valor y trozo con comas', () => {
    expect(fronteras('multipart/form-data; xboundary=A; boundary=B')).toEqual(expect.arrayContaining(['A', 'B']));
    expect(fronteras('multipart/form-data; boundary=A,B')).toEqual(expect.arrayContaining(['A', 'A,B']));
    expect(fronteras('multipart/form-data; boundary="a b"; x=1')).toContain('a b');
    expect(fronteras('multipart/form-data;boundary= Z')).toContain('Z');
    expect(candidatosDeTipo([FORM, 'image/png'])).toEqual(expect.arrayContaining([FORM, 'image/png']));
    expect(candidatosDeTipo('image/png, application/json')).toEqual(expect.arrayContaining(['image/png', 'application/json']));
    expect(seInspecciona('image/png')).toBe(false);
    expect(seInspecciona(['image/png', FORM])).toBe(true);
  });
  it('una cabecera plegada se despliega tambien en el barrido de cabeceras sueltas', () => {
    const cuerpo = b('basura\r\nContent-Disposition: form-data;\r\n\tname="password"\r\n\r\nx');
    expect(campoDeClaveEn('multipart/form-data; boundary=nada', cuerpo)).toBe(true);
  });
});

describe('campoDeClaveEn: urlencoded', () => {
  it('un campo de clave, tambien codificado con %XX, con + o dentro de corchetes', () => {
    for (const c of ['newpass=x', 'usuario=a&newpass=x', 'new%70ass=x', 'nueva+clave=x', 'user%5Bpwd%5D=x', 'a=1;password=2', 'p%61ss%77ord=x', 'pa%2573s=x']) {
      expect(campoDeClaveEn(FORM, b(c)), c).toBe(true);
    }
  });
  it('el valor «password» en un campo que no es de clave pasa', () => {
    expect(campoDeClaveEn(FORM, b('comentario=password&otro=mi+clave'))).toBe(false);
    expect(campoDeClaveEn(`${FORM}; charset=utf-8`, b('comentario=password'))).toBe(false);
  });
  it('mayusculas y charset en el Content-Type no lo evitan', () => {
    expect(campoDeClaveEn('APPLICATION/x-www-form-URLENCODED;Charset=ISO-8859-1', b('PassWord=x'))).toBe(true);
  });
});

describe('campoDeClaveEn: multipart', () => {
  const tipo = 'multipart/form-data; boundary=----frontera';
  const parte = (disp: string, valor = 'x'): string => `------frontera\r\nContent-Disposition: ${disp}\r\n\r\n${valor}\r\n`;
  const cuerpo = (...partes: string[]): Buffer => b(partes.join('') + '------frontera--\r\n');
  it('name con comillas, sin comillas, en mayusculas y name* de RFC 5987', () => {
    for (const d of ['form-data; name="password2"', 'form-data; name=password2', 'FORM-DATA; NAME="Pwd"', "form-data; name*=UTF-8''contrase%C3%B1a", 'form-data; name="new%70ass"']) {
      expect(campoDeClaveEn(tipo, cuerpo(parte('form-data; name="usuario"'), parte(d))), d).toBe(true);
    }
  });
  it('el valor y el nombre de archivo no cuentan; frontera entre comillas', () => {
    expect(campoDeClaveEn(tipo, cuerpo(parte('form-data; name="comentario"', 'password=1'), parte('form-data; name="archivo"; filename="password.txt"')))).toBe(false);
    const comillas = 'multipart/form-data; boundary="----frontera"';
    expect(campoDeClaveEn(comillas, cuerpo(parte('form-data; name="clave"')))).toBe(true);
  });
  it('una frontera mal declarada no lo evita: se miran todas las cabeceras de parte', () => {
    expect(campoDeClaveEn('multipart/form-data; boundary=otra', cuerpo(parte('form-data; name="passwd"')))).toBe(true);
    expect(nombresMultipart(cuerpo(parte('form-data; name="a\\"b"')), tipo)).toContain('a"b');
  });
});

describe('campoDeClaveEn: JSON', () => {
  it('claves a cualquier profundidad, con escapes \\u', () => {
    for (const j of ['{"user":{"pwd":"x"}}', '[{"a":[{"b":{"newPassword":1}}]}]', '{"\\u0070ass":"x"}', '{"cla\\u0076e" : 1}', '{"x":"y","clave\\"z":1}']) {
      expect(campoDeClaveEn('application/json', b(j)), j).toBe(true);
    }
  });
  it('un valor que dice password no cuenta', () => {
    expect(campoDeClaveEn('application/json', b('{"comentario":"password","lista":["pwd"]}'))).toBe(false);
  });
  it('lee un JSON cortado (los primeros bytes de uno mayor)', () => {
    expect(clavesJson('{"a":{"b":1,"password":')).toContain('password');
    expect(campoDeClaveEn('application/json; charset=utf-8', b('{"a":"' + 'x'.repeat(1000) + '","pass'))).toBe(false);
  });
});

describe('campoDeClaveEn: sin tipo, text/plain y otros', () => {
  it('sin tipo o text/plain se prueba JSON, formulario y multipart', () => {
    expect(campoDeClaveEn(undefined, b('{"pwd":1}'))).toBe(true);
    expect(campoDeClaveEn('text/plain', b('usuario=a&password=b'))).toBe(true);
    expect(campoDeClaveEn(undefined, b('------f\r\nContent-Disposition: form-data; name="clave"\r\n\r\nx\r\n------f--'))).toBe(true);
    // un texto libre que dice «password» no es un nombre de campo
    expect(campoDeClaveEn('text/plain', b('me olvide el password, ayuda'))).toBe(false);
  });
  it('octet-stream, imagenes y XML no se inspeccionan', () => {
    expect(campoDeClaveEn('application/octet-stream', b('password=x'))).toBe(false);
    expect(campoDeClaveEn('application/xml', b('<password>x</password>'))).toBe(false);
  });
  it('solo cuentan los primeros 256 KiB', () => {
    const relleno = 'a=' + 'x'.repeat(TOPE_INSPECCION);
    expect(campoDeClaveEn(FORM, b(`${relleno}&password=1`))).toBe(false);
    expect(campoDeClaveEn(FORM, b(`password=1&${relleno}`))).toBe(true);
  });
});

describe('consultaConClave', () => {
  it('nombres de la consulta, nunca la ruta ni los valores', () => {
    expect(consultaConClave('/execute/Email/x?email=a&password=b')).toBe(true);
    expect(consultaConClave('/x?new%70ass=1')).toBe(true);
    expect(consultaConClave('/password?x=1')).toBe(false);
    expect(consultaConClave('/x?action=lostpassword')).toBe(false);
    expect(consultaConClave('/x')).toBe(false);
  });
});

describe('nombrePhp (php_register_variable_ex, PHP 8)', () => {
  const casos: Array<[string, { base: string; arreglo: boolean } | null]> = [
    ['_method', { base: '_method', arreglo: false }],
    [' _method', { base: '_method', arreglo: false }],
    ['   rest_route', { base: 'rest_route', arreglo: false }],
    ['rest[route', { base: 'rest_route', arreglo: false }],
    [' action', { base: 'action', arreglo: false }],
    ['a.b', { base: 'a_b', arreglo: false }],
    ['a b', { base: 'a_b', arreglo: false }],
    ['a[b]', { base: 'a', arreglo: true }],
    ['a[b', { base: 'a_b', arreglo: false }],
    ['a[b[c', { base: 'a_b_c', arreglo: false }],
    ['a[b.c d', { base: 'a_b_c_d', arreglo: false }],
    [' a', { base: 'a', arreglo: false }],
    ['a[]', { base: 'a', arreglo: true }],
    ['a.b[c.d]', { base: 'a_b', arreglo: true }],
    ['a[b[c]', { base: 'a', arreglo: true }],
    ['pass word', { base: 'pass_word', arreglo: false }],
    ['_method\u0000x', { base: '_method', arreglo: false }],
    ['\u0000password', null],
    ['', null],
    ['   ', null],
    ['[a]', null],
    ['\u00ff\u00fe.x', { base: '\u00ff\u00fe_x', arreglo: false }],
    ['x\ufffd y', { base: 'x\ufffd_y', arreglo: false }],
  ];
  it.each(casos)('%j', (n, esperado) => expect(nombrePhp(n)).toEqual(esperado));
  it('los nombres de clave se reconocen como los veria PHP', () => {
    for (const c of ['pass word=1', 'pass.word=1', '+password=1', 'x[pass=1', 'pa%73s.word=1']) expect(campoDeClaveEn(FORM, b(c)), c).toBe(true);
  });
});

describe('costo acotado de la inspeccion', () => {
  it(`a lo sumo ${MAX_FRONTERAS} fronteras y ${TOPE_TIPO} bytes de Content-Type; el peor caso admitido hace pocas pasadas`, () => {
    const conFronteras = (k: number): string => 'multipart/form-data' + Array.from({ length: k }, (_, i) => `,boundary=b${i}`).join('');
    // cada `,boundary=` da dos candidatas distintas (cortada como PHP y cortada solo en `;`): el peor caso admitido es 4
    expect(fronteras(conFronteras(4)).length).toBeLessThanOrEqual(MAX_FRONTERAS);
    expect(fronteras(conFronteras(5)).length).toBeGreaterThan(MAX_FRONTERAS);
    expect(tipoAdmisible(conFronteras(4))).toBe(true);
    expect(tipoAdmisible(conFronteras(5))).toBe(false);
    expect(tipoAdmisible(`text/plain; x=${'y'.repeat(TOPE_TIPO)}`)).toBe(false);
    expect(tipoAdmisible([`text/plain; a=${'y'.repeat(600)}`, `text/plain; b=${'y'.repeat(600)}`])).toBe(false);
    expect(tipoAdmisible('multipart/form-data; boundary="a b"')).toBe(true);
    const cuerpo = Buffer.alloc(TOPE_INSPECCION, 0x61);
    const c = leerCampos([conFronteras(4), 'application/x-cosa'], cuerpo);
    expect(c.pasadas).toBeLessThanOrEqual(MAX_FRONTERAS + 4);
    // aunque alguien llamara sin mirar tipoAdmisible, no pasa de MAX_FRONTERAS
    expect(leerCampos(conFronteras(200), cuerpo).pasadas).toBeLessThanOrEqual(MAX_FRONTERAS + 4);
  });
  it('BINARIO esta anclado al final del subtipo', () => {
    expect(formatoDe('application/zip')).toBeNull();
    expect(formatoDe('application/zipx')).toBe('adivinar');
    expect(formatoDe('application/pdf-cosa')).toBe('adivinar');
    expect(formatoDe('image/png')).toBeNull();
  });
});
