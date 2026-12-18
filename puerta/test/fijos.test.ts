import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'undici';
import { TOTP, Secret } from 'otpauth';
import { get } from 'node:http';
import { gunzipSync, brotliDecompressSync } from 'node:zlib';
import { appDeUnaPagina, panelClasico } from './fijos/sistemas.js';

const cierres: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cierres.length) await cierres.pop()!();
});

async function panel(opts?: Parameters<typeof panelClasico>[0]) {
  const p = await panelClasico(opts);
  cierres.push(p.cerrar);
  return p;
}

function entrar(url: string, usuario: string, clave: string, extra: Record<string, string> = {}) {
  return fetch(`${url}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...extra },
    body: new URLSearchParams({ usuario, clave }),
  });
}

describe('panelClasico', () => {
  it('con la clave correcta da 302 y cookie de sesion HttpOnly', async () => {
    const p = await panel();
    const r = await entrar(p.url, 'admin', 'secreta');
    expect(r.status).toBe(302);
    const cookies = r.headers.getSetCookie();
    expect(cookies.some((c) => /httponly/i.test(c))).toBe(true);
    expect(cookies.some((c) => c.startsWith('csrftoken=') && !/httponly/i.test(c))).toBe(true);
    expect(r.headers.get('location')).toMatch(/^\/sess\d{10}\//);
  });

  it('con la clave mala da 200 y el formulario otra vez', async () => {
    const p = await panel();
    const r = await entrar(p.url, 'admin', 'mala');
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('name="clave"');
  });

  it('un POST con Origin ajeno da 403', async () => {
    const p = await panel();
    const r = await entrar(p.url, 'admin', 'secreta', { origin: 'https://otro.ejemplo' });
    expect(r.status).toBe(403);
  });

  it('un POST a /subir con Origin ajeno tambien da 403', async () => {
    const p = await panel();
    const r = await fetch(`${p.url}/subir`, { method: 'POST', headers: { origin: 'https://otro.ejemplo' }, body: 'x' });
    expect(r.status).toBe(403);
  });

  it('un cliente que aborta a medio subir o a medio bajar no deja el servidor colgado', async () => {
    const p = await panel();
    const ab = new AbortController();
    const largo = fetch(`${p.url}/bajar?mb=2048`, { signal: ab.signal }).then((r) => r.body!.getReader().read());
    await largo;
    ab.abort();
    await new Promise((res) => setTimeout(res, 100));
    expect((await fetch(`${p.url}/`)).status).toBe(200);
    const { request } = await import('node:http');
    await new Promise<void>((res) => {
      const rq = request(`${p.url}/subir`, { method: 'POST', headers: { 'content-length': '1000000' } });
      rq.on('error', () => res());
      rq.write('abc', () => setTimeout(() => rq.destroy(), 30));
    });
    await new Promise((res) => setTimeout(res, 100));
    expect((await fetch(`${p.url}/`)).status).toBe(200);
  });

  it('GET /bajar?mb=2 devuelve 2 097 152 bytes', async () => {
    const p = await panel();
    const r = await fetch(`${p.url}/bajar?mb=2`);
    expect((await r.arrayBuffer()).byteLength).toBe(2_097_152);
  });

  it('con venceMs la sesion caduca y la ruta privada redirige a la entrada', async () => {
    const p = await panel({ venceMs: 50 });
    const r = await entrar(p.url, 'admin', 'secreta');
    const cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const privada = r.headers.get('location')!;
    await new Promise((res) => setTimeout(res, 100));
    const x = await fetch(`${p.url}${privada}`, { redirect: 'manual', headers: { cookie } });
    expect(x.status).toBe(302);
    expect(x.headers.get('location')).toBe('/');
  });

  it('la ruta privada responde con la cookie y registra lo visto', async () => {
    const p = await panel();
    const r = await entrar(p.url, 'admin', 'secreta');
    const cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const x = await fetch(`${p.url}${r.headers.get('location')}`, { headers: { cookie } });
    expect(x.status).toBe(200);
    expect(x.headers.get('content-security-policy')).toMatch(/nonce-/);
    expect(await x.text()).toContain(`${p.url}/sess`);
    expect(p.vistos.map((v) => v.metodo)).toEqual(['POST', 'GET']);
  });
});

describe('appDeUnaPagina', () => {
  it('el WebSocket sin cookie cierra con 4401', async () => {
    const a = await appDeUnaPagina();
    cierres.push(a.cerrar);
    const ws = new WebSocket(`${a.url.replace('http', 'ws')}/ws`);
    const codigo = await new Promise<number>((res, rej) => {
      ws.addEventListener('close', (e) => res(e.code));
      ws.addEventListener('error', () => rej(new Error('error de websocket')));
    });
    expect(codigo).toBe(4401);
  });
  it('con cookie, el WebSocket hace eco, el SSE fluye y la API responde con CORS', async () => {
    const a = await appDeUnaPagina();
    cierres.push(a.cerrar);
    const entrada = await fetch(`${a.url}/entrar`, { redirect: 'manual' });
    const cookie = entrada.headers.getSetCookie()[0]!.split(';')[0]!;
    expect((await fetch(`${a.urlApi}/api/datos`)).status).toBe(401);
    const api = await fetch(`${a.urlApi}/api/datos`, { headers: { cookie } });
    expect(await api.json()).toEqual({ ok: true });
    expect(api.headers.get('access-control-allow-origin')).toBe(a.url);
    expect((await fetch(`${a.url}/eventos`)).status).toBe(401);
    const sse = await fetch(`${a.url}/eventos`, { headers: { cookie } });
    const lector = sse.body!.getReader();
    const { value } = await lector.read();
    expect(new TextDecoder().decode(value)).toContain('data: tic 1');
    await lector.cancel();
    const ws = new WebSocket(`${a.url.replace('http', 'ws')}/ws`, { headers: { cookie } });
    const eco = await new Promise<string>((res, rej) => {
      ws.addEventListener('open', () => ws.send('hola'));
      ws.addEventListener('message', (e) => res(String(e.data)));
      ws.addEventListener('error', () => rej(new Error('error de websocket')));
    });
    expect(eco).toBe('hola');
    ws.close();
  });
});

// fetch descomprime solo; aqui hace falta ver los bytes tal como salen
function crudo(url: string): Promise<{ codificacion: string | undefined; cuerpo: Buffer }> {
  return new Promise((res, rej) => {
    get(url, (r) => {
      const t: Buffer[] = [];
      r.on('data', (x: Buffer) => t.push(x));
      r.on('end', () => res({ codificacion: r.headers['content-encoding'], cuerpo: Buffer.concat(t) }));
    }).on('error', rej);
  });
}

describe('panelClasico: el resto de rutas', () => {
  const post = (url: string, ruta: string, datos: Record<string, string>, cookie = '') =>
    fetch(`${url}${ruta}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
      body: new URLSearchParams(datos),
    });

  it('dos pasos: usuario primero, clave despues', async () => {
    const p = await panel({ dosPasos: true });
    const paso1 = await post(p.url, '/login/usuario', { usuario: 'admin' });
    expect(await paso1.text()).toContain('name="clave"');
    const paso2 = await post(p.url, '/login/clave', { usuario: 'admin', clave: 'secreta' });
    expect(paso2.status).toBe(302);
  });

  it('con totp la sesion solo nace con el codigo bueno', async () => {
    const semilla = 'JBSWY3DPEHPK3PXP';
    const p = await panel({ totp: semilla });
    const r = await entrar(p.url, 'admin', 'secreta');
    expect(r.headers.get('location')).toBe('/totp');
    const previa = r.headers.getSetCookie()[0]!.split(';')[0]!;
    const mala = await post(p.url, '/totp', { codigo: '000000' }, previa);
    expect(mala.status).toBe(200);
    const codigo = new TOTP({ secret: Secret.fromBase32(semilla) }).generate();
    const buena = await post(p.url, '/totp', { codigo }, previa);
    expect(buena.status).toBe(302);
    expect(buena.headers.getSetCookie().some((c) => c.startsWith('sesion=') && /httponly/i.test(c))).toBe(true);
  });

  it('gzip, br, latin1, subir, fuera y estatico', async () => {
    const p = await panel();
    const gz = await crudo(`${p.url}/gzip`);
    expect(gz.codificacion).toBe('gzip');
    expect(gunzipSync(gz.cuerpo).toString()).toContain('comprimido gzip');
    const br = await crudo(`${p.url}/br`);
    expect(br.codificacion).toBe('br');
    expect(brotliDecompressSync(br.cuerpo).toString()).toContain('comprimido br');
    const l1 = await fetch(`${p.url}/latin1`);
    expect(l1.headers.get('content-type')).toContain('ISO-8859-1');
    expect(new TextDecoder('latin1').decode(await l1.arrayBuffer())).toContain('Canción');
    const sub = await fetch(`${p.url}/subir`, { method: 'POST', body: Buffer.alloc(300_000, 1) });
    expect(await sub.json()).toEqual({ bytes: 300_000 });
    const fuera = await fetch(`${p.url}/fuera`, { redirect: 'manual' });
    expect(fuera.headers.get('location')).toBe('https://fuera.ejemplo/');
    expect((await fetch(`${p.url}/estatico/app.js`)).status).toBe(200);
  });

  it('la pagina privada trae integrity, enlaces escapados y la salida borra la sesion', async () => {
    const p = await panel();
    const r = await entrar(p.url, 'admin', 'secreta');
    const cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const ruta = r.headers.get('location')!;
    const texto = await (await fetch(`${p.url}${ruta}`, { headers: { cookie } })).text();
    expect(texto).toContain('integrity="sha256-');
    expect(texto).toContain(p.url.replace(/\//g, '\\/'));
    await fetch(`${p.url}/salir`, { redirect: 'manual', headers: { cookie } });
    const despues = await fetch(`${p.url}${ruta}`, { redirect: 'manual', headers: { cookie } });
    expect(despues.status).toBe(302);
  });

  it('lento: cuelga y corta', async () => {
    const c = await panel({ lento: 'cuelga' });
    const ab = new AbortController();
    setTimeout(() => ab.abort(), 150);
    await expect(fetch(`${c.url}/lento`, { signal: ab.signal })).rejects.toThrow();
    const k = await panel({ lento: 'corta' });
    const r = await fetch(`${k.url}/lento`);
    await expect(r.arrayBuffer()).rejects.toThrow();
  });
  it('con conFormulario: GET /entrar da el formulario, la clave mala lo repite y la buena pone la cookie y va a /', async () => {
    const a = await appDeUnaPagina({ conFormulario: true });
    cierres.push(a.cerrar);
    const form = await fetch(`${a.url}/entrar`, { redirect: 'manual' });
    expect(form.status).toBe(200);
    expect(form.headers.getSetCookie()).toEqual([]);
    expect(await form.text()).toContain('name="clave"');
    const post = (clave: string) =>
      fetch(`${a.url}/entrar`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `usuario=admin&clave=${clave}` });
    const mala = await post('mala');
    expect(mala.status).toBe(200);
    expect(mala.headers.getSetCookie()).toEqual([]);
    expect(await mala.text()).toContain('incorrectos');
    const buena = await post('secreta');
    expect(buena.status).toBe(302);
    const cookie = buena.headers.getSetCookie()[0]!;
    expect(cookie).toMatch(/^sesion=ok-[0-9a-f]{24}; HttpOnly; Path=\/; SameSite=Lax$/);
    const valor = cookie.split(';')[0]!.slice('sesion='.length);
    // pasa por la API, que pone la misma cookie en su origen, y vuelve a /
    expect(buena.headers.get('location')).toBe(`${a.urlApi}/api/marcar?s=${valor}`);
    const marcar = await fetch(buena.headers.get('location')!, { redirect: 'manual' });
    expect(marcar.status).toBe(302);
    expect(marcar.headers.get('location')).toBe(`${a.url}/`);
    expect(marcar.headers.getSetCookie()[0]).toBe(cookie);
    expect((await fetch(`${a.urlApi}/api/datos`, { headers: { cookie: cookie.split(';')[0]! } })).status).toBe(200);
  });
  it('sin la opcion, GET /entrar sigue poniendo la cookie sin pedir nada', async () => {
    const a = await appDeUnaPagina();
    cierres.push(a.cerrar);
    const r = await fetch(`${a.url}/entrar`, { redirect: 'manual' });
    expect(r.status).toBe(302);
    expect(r.headers.getSetCookie()[0]).toMatch(/^sesion=ok-/);
  });
});
