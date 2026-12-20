import { Readable, type Transform } from 'node:stream';
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from 'node:zlib';
import { HTMLRewriter } from 'html-rewriter-wasm';
import { describe, expect, it, vi } from 'vitest';
import { Origenes } from '../src/origenes.js';
import { reescritor, type Hallazgos } from '../src/reescribir.js';
import { mapaDe } from '../src/traducir.js';
import type { Sistema } from '../src/tipos.js';

const secreto = new Uint8Array(32).fill(9);
const sis = (id: string, inicio: string): Sistema => ({ id, nombre: id, inicio, alias: id });

function montar() {
  const o = new Origenes('puerta.test', secreto, [sis('a', 'https://panel.cliente.com:2083/')]);
  const mapa = mapaDe(o, 'a');
  const h = o.hostDe('a', 'https://panel.cliente.com:2083')!;
  return { o, mapa, h };
}

function correr(rw: Transform, trozos: Array<Buffer | string>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const sal: Buffer[] = [];
    rw.on('data', (d: Buffer) => sal.push(d));
    rw.on('end', () => resolve(Buffer.concat(sal)));
    rw.on('error', reject);
    for (const t of trozos) rw.write(t);
    rw.end();
  });
}

function nuevo(tipo: string | undefined, extra: Partial<Parameters<typeof reescritor>[0]> = {}) {
  const m = montar();
  const rw = reescritor({ tipo, codificacion: undefined, mapa: m.mapa, ...extra });
  if (!rw) throw new Error('se esperaba un reescritor');
  return { ...m, rw };
}

async function traducir(tipo: string, cuerpo: string | Buffer, extra: Partial<Parameters<typeof reescritor>[0]> = {}) {
  const { rw, h, mapa } = nuevo(tipo, extra);
  const sal = await correr(rw, [cuerpo]);
  return { texto: sal.toString('latin1'), sal, h, mapa };
}

describe('reescritor: seleccion', () => {
  const mapa = montar().mapa;
  it('binarios y tipos desconocidos pasan intactos (null)', () => {
    expect(reescritor({ tipo: 'image/png', codificacion: undefined, mapa })).toBeNull();
    expect(reescritor({ tipo: 'application/octet-stream', codificacion: undefined, mapa })).toBeNull();
    expect(reescritor({ tipo: undefined, codificacion: undefined, mapa })).toBeNull();
    expect(reescritor({ tipo: 'font/woff2', codificacion: 'gzip', mapa })).toBeNull();
  });
  it('tipos de texto conocidos dan un reescritor', () => {
    for (const t of ['text/html; charset=utf-8', 'text/css', 'application/javascript', 'text/javascript', 'application/json',
      'application/xml', 'text/xml', 'application/ld+json', 'image/svg+xml', 'APPLICATION/JSON; x=y']) {
      expect(reescritor({ tipo: t, codificacion: undefined, mapa }), t).not.toBeNull();
    }
  });
  it('codificacion desconocida en tipo de texto devuelve null', () => {
    expect(reescritor({ tipo: 'text/html', codificacion: 'compress', mapa })).toBeNull();
    expect(reescritor({ tipo: 'text/html', codificacion: 'gzip, br', mapa })).toBeNull();
    expect(reescritor({ tipo: 'text/html', codificacion: 'identity', mapa })).not.toBeNull();
  });
});

describe('reescritor: descompresion', () => {
  it('gzip y br salen descomprimidos y traducidos', async () => {
    const html = '<a href="https://panel.cliente.com:2083/x">ok</a>';
    for (const [cod, cuerpo] of [['gzip', gzipSync(html)], ['br', brotliCompressSync(html)]] as const) {
      const { rw, h } = nuevo('text/html', { codificacion: cod });
      const sal = await correr(rw, [cuerpo.subarray(0, 7), cuerpo.subarray(7)]);
      expect(sal.toString()).toBe(`<a href="https://${h}/x">ok</a>`);
    }
  });
  it('deflate acepta formato zlib y deflate crudo', async () => {
    const html = '<a href="https://panel.cliente.com:2083/x">ok</a>';
    for (const cuerpo of [deflateSync(html), deflateRawSync(html)]) {
      const { rw, h } = nuevo('text/html', { codificacion: 'deflate' });
      const sal = await correr(rw, [cuerpo.subarray(0, 5), cuerpo.subarray(5)]);
      expect(sal.toString()).toBe(`<a href="https://${h}/x">ok</a>`);
    }
  });
  it('deflate zlib llegando en trozos de 1 byte', async () => {
    const html = '<a href="https://panel.cliente.com:2083/x">ok</a>';
    const z = deflateSync(html);
    const { rw, h } = nuevo('text/html', { codificacion: 'deflate' });
    const sal = await correr(rw, [...z].map((b) => Buffer.from([b])));
    expect(sal.toString()).toBe(`<a href="https://${h}/x">ok</a>`);
  });
  it('cuerpo vacio con gzip da salida vacia sin error', async () => {
    for (const cod of ['gzip', 'br', 'deflate']) {
      const { rw } = nuevo('text/html', { codificacion: cod });
      expect((await correr(rw, [])).length).toBe(0);
    }
  });
  it('un gzip corrupto da error en el flujo', async () => {
    const { rw } = nuevo('text/html', { codificacion: 'gzip' });
    await expect(correr(rw, [Buffer.from('esto no es gzip')])).rejects.toThrow();
  });
});

describe('reescritor: atributos HTML', () => {
  it('traduce href, src, action, formaction, srcset, refresh y base', async () => {
    const { texto, h } = await traducir('text/html', [
      '<html><head><base href="https://panel.cliente.com:2083/b/">',
      '<meta http-equiv="refresh" content="0;url=https://panel.cliente.com:2083/r"></head><body>',
      '<a href="https://panel.cliente.com:2083/a">a</a><img src="https://panel.cliente.com:2083/i.png"',
      ' srcset="https://panel.cliente.com:2083/1.png 1x, https://panel.cliente.com:2083/2.png 2x">',
      '<form action="https://panel.cliente.com:2083/f"><button formaction="https://panel.cliente.com:2083/g"></button></form>',
      '</body></html>',
    ].join(''));
    expect(texto).not.toContain('panel.cliente.com');
    expect(texto.match(new RegExp(`https://${h}/`, 'g'))).toHaveLength(8);
    expect(texto).toContain(`content="0;url=https://${h}/r"`);
  });

  it('origen hermano visto por primera vez en un atributo se asigna y se traduce', async () => {
    const { texto, mapa } = await traducir('text/html', '<img src="https://api.cliente.com/x.png"><a href="https://malo.net/y">m</a>');
    const hermano = mapa.aPuerta('https://api.cliente.com/x.png')!;
    expect(hermano).toMatch(/^https:\/\/p-[0-9a-f]{10}\.puerta\.test\/x\.png$/);
    expect(texto).toContain(`src="${hermano}"`);
    expect(texto).toContain('href="https://malo.net/y"');
  });

  it('url sin esquema usa el esquema del origen real indicado', async () => {
    const o = new Origenes('puerta.test', secreto, [sis('a', 'http://panel.cliente.com:8080/')]);
    const mapa = mapaDe(o, 'a');
    const rw = reescritor({ tipo: 'text/html', codificacion: undefined, mapa, origenReal: 'http://panel.cliente.com:8080/' })!;
    const sal = (await correr(rw, ['<script src="//api.cliente.com/x.js" integrity="sha256-Z"></script>'])).toString();
    const hp = mapa.aPuerta('http://api.cliente.com/')!.replace('https://', '').replace(/\/$/, '');
    expect(sal).toBe(`<script src="//${hp}/x.js"></script>`);
  });

  it('url sin esquema en atributo asigna el hermano y se traduce', async () => {
    const { texto, mapa } = await traducir('text/html', '<script src="//api.cliente.com/x.js"></script>');
    const hp = mapa.aPuerta('https://api.cliente.com/')!.replace('https://', '').replace(/\/$/, '');
    expect(texto).toContain(`src="//${hp}/x.js"`);
  });
});

describe('reescritor: calce', () => {
  const calce = { src: '/__puerta/calce.js', nonce: 'abc123', config: '{"a":1}' };
  it('queda como primer hijo de head', async () => {
    const { texto } = await traducir('text/html', '<!doctype html><html><head><title>t</title></head><body></body></html>', { calce });
    expect(texto).toContain('<head><script nonce="abc123" src="/__puerta/calce.js" data-config="{&quot;a&quot;:1}"></script><title>');
  });
  it('sin head va antes del primer elemento, solo una vez', async () => {
    const { texto } = await traducir('text/html', '<html><body><p>x</p></body></html>', { calce });
    expect(texto.match(/__puerta\/calce\.js/g)).toHaveLength(1);
    expect(texto.indexOf('<script')).toBeLessThan(texto.indexOf('<body>'));
    const frag = await traducir('text/html', '<div>a</div><div>b</div>', { calce });
    expect(frag.texto.startsWith('<script nonce="abc123"')).toBe(true);
    expect(frag.texto.match(/<script/g)).toHaveLength(1);
  });
  it('nonce vacio omite el atributo y los valores se escapan', async () => {
    const { texto } = await traducir('text/html', '<head></head>', { calce: { src: '/a?x=1&y="2"', nonce: '', config: "<'>ñ" } });
    expect(texto).toBe('<head><script src="/a?x=1&amp;y=&quot;2&quot;" data-config="&lt;&#39;&gt;&#241;"></script></head>');
  });
  it('no se inyecta en tipos que no son html ni sin calce', async () => {
    expect((await traducir('application/json', '{"a":1}', { calce })).texto).toBe('{"a":1}');
    expect((await traducir('text/html', '<head></head>')).texto).toBe('<head></head>');
  });
});

describe('reescritor: SRI', () => {
  it('quita integrity del contenido que la puerta modifica y conserva el de otros origenes', async () => {
    const { texto } = await traducir('text/html', [
      '<script src="/local.js" integrity="sha256-AAA"></script>',
      '<script src="https://panel.cliente.com:2083/s.js" integrity="sha256-BBB" crossorigin></script>',
      '<link rel="stylesheet" href="https://api.cliente.com/c.css" integrity="sha256-CCC">',
      '<link rel="stylesheet" href="//panel.cliente.com:2083/d.css" integrity="sha256-DDD">',
      '<script src="https://cdn.malo.net/lib.js" integrity="sha256-EEE"></script>',
      '<link rel="stylesheet" href="https://cdn.malo.net/c.css" integrity="sha256-FFF">',
    ].join(''));
    expect(texto).not.toMatch(/sha256-(AAA|BBB|CCC|DDD)/);
    expect(texto).toContain('integrity="sha256-EEE"');
    expect(texto).toContain('integrity="sha256-FFF"');
  });
});

describe('reescritor: hallazgos', () => {
  it('campoDeClave es true con input password', async () => {
    const hallazgos: Hallazgos = { campoDeClave: false };
    await traducir('text/html', '<form><input type="text"><input TYPE="Password" name="p"></form>', { hallazgos });
    expect(hallazgos.campoDeClave).toBe(true);
    const sin: Hallazgos = { campoDeClave: false };
    await traducir('text/html', '<input type="text">', { hallazgos: sin });
    expect(sin.campoDeClave).toBe(false);
  });
});

describe('reescritor: texto en flujo', () => {
  const cuerpo = (h?: string) => `{"u":"https://${h ?? 'panel.cliente.com:2083'}/x"}`;

  it('origen partido en dos trozos, en cada posicion', async () => {
    const entrada = Buffer.from(cuerpo());
    expect(entrada.length).toBeLessThanOrEqual(48);
    for (let i = 0; i <= entrada.length; i++) {
      const { rw, h } = nuevo('application/json');
      const sal = await correr(rw, [entrada.subarray(0, i), entrada.subarray(i)]);
      expect(sal.toString(), `corte ${i}`).toBe(cuerpo(h));
    }
  });

  it('origen partido en trozos de un byte', async () => {
    const entrada = Buffer.from(`aa ${cuerpo()} bb`);
    const { rw, h } = nuevo('text/css');
    const sal = await correr(rw, [...entrada].map((b) => Buffer.from([b])));
    expect(sal.toString()).toBe(`aa ${cuerpo(h)} bb`);
  });

  it('forma escapada y codificada partida en cada posicion', async () => {
    const formas = [
      (h: string) => ['{"u":"https:\\/\\/panel.cliente.com:2083\\/x"}', `{"u":"https:\\/\\/${h}\\/x"}`],
      (h: string) => ['q=https%3A%2F%2Fpanel.cliente.com%3A2083%2Fx&z=1', `q=https%3A%2F%2F${h}%2Fx&z=1`],
    ];
    for (const f of formas) {
      const [entrada, _] = f('');
      const buf = Buffer.from(entrada!);
      for (let i = 0; i <= buf.length; i++) {
        const { rw, h } = nuevo('application/json');
        const sal = (await correr(rw, [buf.subarray(0, i), buf.subarray(i)])).toString();
        expect(sal, `${entrada} corte ${i}`).toBe(f(h)[1]);
      }
    }
  });

  it('origen dentro de un atributo html partido en cada posicion', async () => {
    const entrada = Buffer.from('<a href="https://panel.cliente.com:2083/x" title="t">z</a>');
    for (let i = 0; i <= entrada.length; i++) {
      const { rw, h } = nuevo('text/html');
      const sal = await correr(rw, [entrada.subarray(0, i), entrada.subarray(i)]);
      expect(sal.toString(), `corte ${i}`).toBe(`<a href="https://${h}/x" title="t">z</a>`);
    }
  });

  it('racha sin separadores mayor que la ventana con un origen', async () => {
    const largo = 'a'.repeat(3000);
    const casos = [`x https://panel.cliente.com:2083/${largo} y`, `${largo}https://panel.cliente.com:2083/z y`];
    for (const c of casos) {
      const b = Buffer.from(c);
      for (const paso of [700, 1]) {
        const { rw, h } = nuevo('text/css');
        const trozos: Buffer[] = [];
        for (let i = 0; i < b.length; i += paso) trozos.push(b.subarray(i, i + paso));
        const sal = (await correr(rw, trozos)).toString();
        expect(sal).toBe(c.replace('panel.cliente.com:2083', h));
      }
    }
  });

  it('json con https:\\/\\/ se traduce', async () => {
    const { texto, h } = await traducir('application/json', '{"u":"https:\\/\\/panel.cliente.com:2083\\/a\\/b"}');
    expect(texto).toBe(`{"u":"https:\\/\\/${h}\\/a\\/b"}`);
  });

  it('hermano visto por primera vez en un json se asigna y se traduce (literal, escapado)', async () => {
    const { texto, mapa } = await traducir('application/json', '{"a":"https://api.cliente.com/v1","b":"https:\\/\\/api.cliente.com\\/v2","c":"https://malo.net/z"}');
    const hp = mapa.aPuerta('https://api.cliente.com/')!.replace('https://', '').replace(/\/$/, '');
    expect(texto).toBe(`{"a":"https://${hp}/v1","b":"https:\\/\\/${hp}\\/v2","c":"https://malo.net/z"}`);
  });

  it('css y js se traducen', async () => {
    const { texto, h } = await traducir('text/css', 'a{background:url(https://panel.cliente.com:2083/i.png)}');
    expect(texto).toBe(`a{background:url(https://${h}/i.png)}`);
    const js = await traducir('application/javascript', 'fetch("https://panel.cliente.com:2083/api")');
    expect(js.texto).toBe(`fetch("https://${js.h}/api")`);
  });

  it('un cuerpo grande pasa en trozos sin alterarse', async () => {
    const linea = 'x'.repeat(100) + ' https://panel.cliente.com:2083/p\n';
    const grande = linea.repeat(30000);
    const { rw, h } = nuevo('text/css');
    const trozos: Buffer[] = [];
    const b = Buffer.from(grande);
    for (let i = 0; i < b.length; i += 65536) trozos.push(b.subarray(i, i + 65536));
    const sal = await correr(rw, trozos);
    expect(sal.toString()).toBe(linea.replace('panel.cliente.com:2083', h).repeat(30000));
  });
});

describe('reescritor: bytes fuera de ASCII', () => {
  const palabras = Buffer.from('contrase\xf1a configuraci\xf3n', 'latin1'); // ISO-8859-1

  function pagina(cab: string, extra = '') {
    return Buffer.concat([
      Buffer.from(`<html><head>${cab}</head><body><a href="https://panel.cliente.com:2083/x" title="`),
      palabras,
      Buffer.from(`">`),
      palabras,
      Buffer.from(`</a>${extra}</body></html>`),
    ]);
  }

  it.each([
    ['charset en la cabecera', 'text/html; charset=ISO-8859-1', ''],
    ['meta windows-1252', 'text/html', '<meta charset="windows-1252">'],
    ['sin pista alguna', 'text/html', ''],
  ])('%s: los bytes de las palabras no cambian', async (_n, tipo, cab) => {
    const { rw, h } = nuevo(tipo, { calce: { src: '/c.js', nonce: 'n', config: '{}' } });
    const sal = await correr(rw, [pagina(cab)]);
    expect(sal.includes(palabras)).toBe(true);
    expect(sal.toString('latin1').split(palabras.toString('latin1')).length - 1).toBe(2);
    expect(sal.toString('latin1')).toContain(`href="https://${h}/x"`);
  });

  it('bytes arbitrarios (no utf-8) pasan intactos en texto no html, partidos en trozos', async () => {
    const todos = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const { rw } = nuevo('application/javascript');
    const sal = await correr(rw, [todos.subarray(0, 100), todos.subarray(100)]);
    expect(sal.equals(todos)).toBe(true);
  });

  it('html con todos los bytes y sin cambios sale igual', async () => {
    const todos = Buffer.from(Array.from({ length: 256 }, (_, i) => i).filter((i) => i !== 0x3c));
    const html = Buffer.concat([Buffer.from('<p>'), todos, Buffer.from('</p>')]);
    const { rw } = nuevo('text/html');
    const sal = await correr(rw, [html.subarray(0, 50), html.subarray(50, 200), html.subarray(200)]);
    expect(sal.equals(html)).toBe(true);
  });
});

describe('reescritor: hosts con muchas etiquetas', () => {
  const MUCHAS = 'a.b.c.d.e.panel.cliente.com:2083';
  const trocear = (b: Buffer, n: number) => {
    const t: Buffer[] = [];
    for (let i = 0; i < b.length; i += n) t.push(b.subarray(i, i + n));
    return t;
  };

  it('hermano de 5+ etiquetas descubierto en texto, atributo y //host, en trozos de 1000 y de 7', async () => {
    const casos: Array<[string, string, (hp: string) => string]> = [
      ['application/json', `{"u":"https://${MUCHAS}/z","e":"https:\\/\\/${MUCHAS}\\/y"}`, (hp) => `{"u":"https://${hp}/z","e":"https:\\/\\/${hp}\\/y"}`],
      ['text/html', `<img src="https://${MUCHAS}/z">`, (hp) => `<img src="https://${hp}/z">`],
      ['text/html', `<script src="//${MUCHAS}/z.js"></script>`, (hp) => `<script src="//${hp}/z.js"></script>`],
    ];
    for (const [tipo, entrada, esperado] of casos) {
      for (const n of [1000, 7]) {
        const { rw, mapa } = nuevo(tipo);
        const sal = (await correr(rw, trocear(Buffer.from(entrada), n))).toString();
        const hp = mapa.aPuerta(`https://${MUCHAS}/`)!.replace('https://', '').replace(/\/$/, '');
        expect(sal, `${entrada} / ${n}`).toBe(esperado(hp));
      }
    }
  });

  it('origen de inicio de 5 etiquetas dentro de una racha larga sin separadores', async () => {
    const o = new Origenes('puerta.test', secreto, [sis('a', `https://${MUCHAS}/`)]);
    const largo = 'q'.repeat(3000);
    for (const c of [`x https://${MUCHAS}/${largo} y`, `${largo}https://${MUCHAS}/z y`]) {
      for (const n of [700, 1]) {
        const mapa = mapaDe(o, 'a');
        const h = o.hostDe('a', `https://${MUCHAS}`)!;
        const rw = reescritor({ tipo: 'text/css', codificacion: undefined, mapa })!;
        const sal = (await correr(rw, trocear(Buffer.from(c), n))).toString();
        expect(sal).toBe(c.replace(MUCHAS, h));
      }
    }
  });
});

describe('reescritor: resto acotado', () => {
  it('https:// seguido de 2 MB sin separadores no acumula el resto ni se vuelve cuadratico', async () => {
    for (const prefijo of ['https://', '//', 'https:\\/\\/']) {
      const { rw } = nuevo('text/css');
      const resto = () => (rw as unknown as { sust: { resto: string } }).sust.resto.length;
      let mayor = 0;
      let total = 0;
      rw.on('data', (d: Buffer) => (total += d.length));
      const t0 = Date.now();
      const trozo = Buffer.alloc(1024, 97);
      rw.write(prefijo);
      for (let i = 0; i < 2048; i++) {
        await new Promise<void>((r) => rw.write(trozo, () => r()));
        mayor = Math.max(mayor, resto());
      }
      await new Promise<void>((r) => rw.end(() => r()));
      expect(mayor, prefijo).toBeLessThan(2500);
      expect(total).toBe(prefijo.length + 2048 * 1024);
      expect(Date.now() - t0).toBeLessThan(2000);
    }
  });
});

describe('reescritor: tachado de las cookies HttpOnly', () => {
  const SECRETO = 'cpsess-Abc123/def+456==XYZ';
  const tachar = [SECRETO];
  it('quita el valor literal y en forma encodeURIComponent, en html, json y texto de script', async () => {
    for (const tipo of ['text/html', 'application/json', 'text/javascript']) {
      const { texto } = await traducir(tipo, `a ${SECRETO} b ${encodeURIComponent(SECRETO)} c`, { tachar });
      expect(texto, tipo).not.toContain(SECRETO);
      expect(texto, tipo).not.toContain(encodeURIComponent(SECRETO));
      expect(texto, tipo).toContain('a [oculto] b [oculto] c');
    }
  });
  it('un valor de cookie con %XX tambien se tacha en su forma decodificada (lo que imprime phpinfo o $_COOKIE)', async () => {
    const crudo = 'admin%7C1893456000%7CAbCdEfGhIjKlMnOp%3D';
    const visto = decodeURIComponent(crudo);
    const conMas = 'usuario+de+prueba%3Atoken0123456789';
    for (const tipo of ['text/html', 'application/json']) {
      const { texto } = await traducir(tipo, `a ${visto} b ${crudo} c ${decodeURIComponent(conMas.replace(/\+/g, ' '))} d`, { tachar: [crudo, conMas] });
      expect(texto, tipo).toContain('a [oculto] b [oculto] c [oculto] d');
    }
    // un %XX mal formado no rompe nada
    const { texto } = await traducir('text/html', 'x valor%ZZ-con-porcentaje-malo y', { tachar: ['valor%ZZ-con-porcentaje-malo'] });
    expect(texto).toContain('x [oculto] y');
  });
  it('partido entre trozos en cada posicion, tambien de un byte en un byte', async () => {
    const cuerpo = `<p>cookie: sesion=${SECRETO}; y ${encodeURIComponent(SECRETO)}</p>`;
    for (let i = 1; i < cuerpo.length; i++) {
      const { rw } = nuevo('text/html', { tachar });
      const sal = (await correr(rw, [cuerpo.slice(0, i), cuerpo.slice(i)])).toString('latin1');
      expect(sal, String(i)).not.toContain(SECRETO);
      expect(sal, String(i)).toContain('sesion=[oculto]; y [oculto]');
    }
    const { rw } = nuevo('text/plain+json', { tachar });
    const sal = (await correr(rw, [...cuerpo].map((ch) => Buffer.from(ch, 'latin1')))).toString('latin1');
    expect(sal).not.toContain(SECRETO);
  });
  it('con gzip tambien', async () => {
    const { texto } = await traducir('text/html', gzipSync(Buffer.from(`x${SECRETO}y`)), { tachar, codificacion: 'gzip' });
    expect(texto).not.toContain(SECRETO);
  });
  it('sin secretos el texto pasa igual; un valor corto (menos de 16) no se tacha', async () => {
    const { texto } = await traducir('application/json', '{"a":"corto123"}', { tachar: ['corto123'] });
    expect(texto).toBe('{"a":"corto123"}');
  });
  it('conserva la contrapresion: 64 MB comprimidos no se acumulan si nadie lee', async () => {
    const gz = gzipSync(Buffer.alloc(64 * 1024 * 1024, 97));
    const { rw } = nuevo('text/css', { codificacion: 'gzip', tachar: ['b'.repeat(4000)] });
    rw.write(gz);
    rw.end();
    await new Promise((r) => setTimeout(r, 500));
    expect(rw.readableLength).toBeLessThan(4 * 1024 * 1024);
    let total = 0;
    await new Promise<void>((resolver, rechazar) => {
      rw.on('data', (d: Buffer) => (total += d.length));
      rw.on('end', resolver);
      rw.on('error', rechazar);
    });
    expect(total).toBe(64 * 1024 * 1024);
  });
});

describe('reescritor: contrapresion', () => {
  it('con compresion, el cuerpo descomprimido no se acumula si el consumidor no lee', async () => {
    const gz = gzipSync(Buffer.alloc(64 * 1024 * 1024, 97));
    expect(gz.length).toBeLessThan(1024 * 1024);
    const { rw } = nuevo('text/css', { codificacion: 'gzip' });
    rw.write(gz);
    rw.end();
    await new Promise((r) => setTimeout(r, 500));
    expect(rw.readableLength).toBeLessThan(4 * 1024 * 1024);
    let total = 0;
    await new Promise<void>((resolver, rechazar) => {
      rw.on('data', (d: Buffer) => (total += d.length));
      rw.on('end', resolver);
      rw.on('error', rechazar);
    });
    expect(total).toBe(64 * 1024 * 1024);
  });
});

describe('reescritor: destruccion', () => {
  it('destruir a medias no lanza ni deja rechazos sin manejar', async () => {
    const rechazos: unknown[] = [];
    const alRechazo = (e: unknown) => rechazos.push(e);
    process.on('unhandledRejection', alRechazo);
    try {
      for (const cod of [undefined, 'gzip']) {
        const { rw } = nuevo('text/html', { codificacion: cod, calce: { src: '/c.js', nonce: '', config: '' } });
        rw.on('error', () => {});
        const cuerpo = cod ? gzipSync('<html><head></head><body>'.repeat(2000)) : Buffer.from('<html><head></head><body>'.repeat(2000));
        rw.write(cuerpo.subarray(0, 30));
        rw.write(cuerpo.subarray(30, 90));
        rw.destroy();
        rw.write(cuerpo.subarray(90), () => {});
        await new Promise((r) => setTimeout(r, 50));
        expect(rw.destroyed).toBe(true);
      }
      // destruir justo despues de leer el primer dato
      const { rw } = nuevo('text/html');
      rw.on('error', () => {});
      const origen = Readable.from([Buffer.from('<p>a</p>'.repeat(50000))]);
      origen.pipe(rw);
      await new Promise((r) => rw.once('data', r));
      rw.destroy();
      await new Promise((r) => setTimeout(r, 50));
      expect(rechazos).toEqual([]);
    } finally {
      process.off('unhandledRejection', alRechazo);
    }
  });

  it('libera la instancia wasm una vez al terminar y una vez al destruir', async () => {
    const libre = vi.spyOn(HTMLRewriter.prototype, 'free');
    try {
      await correr(nuevo('text/html').rw, ['<p>a</p>']);
      expect(libre).toHaveBeenCalledTimes(1);
      libre.mockClear();
      const { rw } = nuevo('text/html');
      rw.on('error', () => {});
      rw.write('<p>a</p>');
      rw.destroy();
      rw.destroy();
      expect(libre).toHaveBeenCalledTimes(1);
    } finally {
      libre.mockRestore();
    }
  });
});
