import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CARGA_PUSH_AVISO } from '../src/push.js';
import { crearRelevo, TOPES_RELEVO, type TopesRelevo } from '../src/servidor.js';
import { p256 } from '@noble/curves/nist.js';
import { huellaAlta, idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u, deB64u } from '@santo-y-sena/nucleo/primitivas';
import { symlinkSync } from 'node:fs';
import { CABECERA_DE } from '../src/autorizar.js';
import {
  agenteDePrueba, ClienteViejo, codigoDeAlta as codigoEn, cuerpoDeAlta, duenoEd, duenoP256, horaQueCrece, identidadDeAgente, pedirFirmado,
  telefonoDePrueba, escribirV1, type Dueno, type Parte, type RelevoDePrueba,
} from './ayuda.js';

// para contar las veces que se abre una prueba de alta, y para meterse mientras se abre
const apertura = vi.hoisted(() => ({ veces: 0, alAbrir: undefined as (() => void) | undefined }));
vi.mock('@santo-y-sena/nucleo/buzon', async (original) => {
  const m = await original<typeof import('@santo-y-sena/nucleo/buzon')>();
  return {
    ...m,
    abrirRegistro: async (...a: Parameters<typeof m.abrirRegistro>) => {
      apertura.veces++;
      const ed = await m.abrirRegistro(...a);
      apertura.alAbrir?.();
      return ed;
    },
  };
});

let cierres: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cierres) await c();
  cierres = [];
  Object.assign(apertura, { veces: 0, alAbrir: undefined });
  vi.restoreAllMocks();
});

async function levantar(extra: { secretoProxy?: string; origenPuerta?: string; reloj?: { t: number }; datos?: string; pushes?: unknown[]; fallo?: number; topes?: Partial<TopesRelevo> } = {}) {
  // con `datos`, su carpeta: junto a ese archivo van los codigos y los agentes
  const dir = extra.datos === undefined ? mkdtempSync(join(tmpdir(), 'rl-')) : dirname(extra.datos);
  const dirPwa = join(dir, 'dist');
  mkdirSync(dirPwa, { recursive: true });
  writeFileSync(join(dirPwa, 'index.html'), '<html></html>');
  writeFileSync(join(dir, 'package.json'), '{"secreto":1}');
  const datos = extra.datos ?? join(dir, 'b.json');
  const reloj = extra.reloj ?? { t: 1_800_000_000_000 };
  const pushes = extra.pushes ?? [];
  // el puerto es al azar: si esta ocupado (otra suite en la misma maquina), se prueba con otro
  let puerto = 0;
  let r!: ReturnType<typeof crearRelevo>;
  for (let intento = 0; ; intento++) {
    puerto = 20000 + Math.floor(Math.random() * 20000);
    r = crearRelevo({
      datos,
      puerto,
      dirPwa,
      reloj: () => reloj.t,
      ...(extra.topes ? { topes: extra.topes } : {}),
      ...(extra.origenPuerta !== undefined ? { origenPuerta: extra.origenPuerta } : {}),
      ...(extra.secretoProxy !== undefined ? { secretoProxy: extra.secretoProxy } : {}),
      push: async (sub, carga) => {
        pushes.push({ sub, carga });
        if (extra.fallo) throw Object.assign(new Error('x'), { statusCode: extra.fallo });
      },
    });
    try {
      await r.escuchar();
      break;
    } catch (e) {
      if (intento >= 5 || (e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
    }
  }
  cierres.push(() => r.cerrar());
  const base = `http://127.0.0.1:${puerto}`;
  return { base, reloj, datos, dir, puerto, pushes, r, ts: () => ++reloj.t };
}
type Servidor = Awaited<ReturnType<typeof levantar>>;

/** Un agente con un telefono en su lista: los dos pueden dejarse mensajes. */
async function pareja(s: RelevoDePrueba) {
  const a = await agenteDePrueba(s);
  return { a, t: await telefonoDePrueba(s, a) };
}
/** Un relevo que acaba de migrar el archivo de antes: un agente y un telefono en gracia, y la app vieja de ese telefono. */
async function deAntes(extra: Parameters<typeof levantar>[0] = {}) {
  const datos = join(mkdtempSync(join(tmpdir(), 'rl-')), 'b.json');
  const a = await identidadDeAgente();
  const dueno = await duenoP256();
  const id = b64u(azar(16));
  escribirV1(datos, [a, { id, d: dueno }], 1_800_000_000_000);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const s = await levantar({ datos, ...extra });
  return { s, a, viejo: new ClienteViejo({ ...s, id, dueno }), t: { id: idBuzonTelefono(deB64u(dueno.publica)), d: dueno as Dueno } };
}
/** Un alta sin nada mas que la llave: para las que se rechazan antes de mirar quien respalda. */
const crear = (s: RelevoDePrueba, id: string, d: Dueno) => pedirFirmado(s, d, 'POST', '/api/buzon', { id, tipo: d.tipo, publica: d.publica });
/** Un agente nuevo con su prueba y su codigo; `cabeceras` dice desde que IP. */
async function altaNueva(s: RelevoDePrueba, cabeceras: Record<string, string>) {
  const x = await identidadDeAgente();
  return pedirFirmado(s, x.d, 'POST', '/api/buzon', await cuerpoDeAlta(s, x, codigoEn(s.dir, s.ts())), { cabeceras });
}
async function leer(s: RelevoDePrueba, id: string, d: Dueno, espera = 0, ts = s.ts()) {
  const ruta = `/api/buzon/${id}/mensajes`;
  const f = await d.firmar('GET', ruta, ts);
  return fetch(`${s.base}${ruta}?espera=${espera}&acuse=1`, { headers: { 'x-santo-firma': f } });
}

type Lectura = { epoca: string; mensajes: Array<{ n: number; cuerpo: unknown }> };
// cada firma sirve una vez: las peticiones con acuse adelantan el reloj antes de firmar
async function leerConAcuse(s: { base: string; reloj: { t: number } }, id: string, d: Dueno, espera = 0) {
  const ruta = `/api/buzon/${id}/mensajes`;
  const f = await d.firmar('GET', ruta, ++s.reloj.t);
  const r = await fetch(`${s.base}${ruta}?espera=${espera}&acuse=1`, { headers: { 'x-santo-firma': f } });
  expect(r.status).toBe(200);
  return (await r.json()) as Lectura;
}
async function acusar(s: { base: string; reloj: { t: number } }, id: string, d: Dueno, cuerpo: unknown) {
  const ruta = `/api/buzon/${id}/acuse`;
  const texto = typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo);
  const f = await d.firmar('POST', ruta, ++s.reloj.t, texto);
  return fetch(`${s.base}${ruta}`, { method: 'POST', body: texto, headers: { 'x-santo-firma': f } });
}

describe('las ayudas de las pruebas', () => {
  it('codigoDeAlta da un codigo que sirve aunque caiga en el mismo instante en que arranco el relevo', async () => {
    const s = await levantar();
    const x = await identidadDeAgente();
    const r = await pedirFirmado(s, x.d, 'POST', '/api/buzon', await cuerpoDeAlta(s, x, codigoEn(s.dir, s.reloj.t)));
    expect(r.status).toBe(201);
    expect(readFileSync(join(s.dir, 'agentes.json'), 'utf8')).toContain('"probado":true');
  });

  it('agenteDePrueba entra probado, respalda, deja, lee y acusa', async () => {
    const s = await levantar();
    const a = await agenteDePrueba(s);
    const sesiones = [{ id: b64u(azar(16)), dura: 300 }];
    const d = await duenoP256();
    expect((await a.respaldar([d.publica], sesiones)).status).toBe(204);
    expect(a.lista).toEqual({ telefonos: [d.publica], sesiones });
    expect((await a.respaldar(['x'])).status).toBe(400);
    const t = await telefonoDePrueba(s, a);
    expect(a.lista).toEqual({ telefonos: [d.publica, t.d.publica], sesiones });
    expect((await a.dejar(t.id, { t: 'x' })).status).toBe(202);
    expect((await t.dejar(a.id, { t: 'y' })).status).toBe(202);
    const { epoca, mensajes } = await a.leer();
    expect(mensajes).toEqual([{ n: 1, cuerpo: { t: 'y' } }]);
    expect((await a.acusar(epoca, 1)).status).toBe(204);
    expect((await a.leer()).mensajes).toEqual([]);
  });

  it('telefonoDePrueba entra en la lista con el id de su llave, sin plazo, y lee y acusa', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    expect(t.id).toBe(idBuzonTelefono(deB64u(t.d.publica)));
    const { buzones } = JSON.parse(readFileSync(s.datos, 'utf8')) as { buzones: Record<string, { agente?: string; vence?: number }> };
    expect(buzones[t.id]!.agente).toBe(a.id);
    expect(buzones[t.id]!.vence).toBeUndefined();
    await a.dejar(t.id, { t: 'x' });
    const { epoca, mensajes } = await t.leer();
    expect(mensajes.length).toBe(1);
    expect((await t.acusar(epoca, 1)).status).toBe(204);
  });

  it('ClienteViejo nace con un id al azar; el de un buzon migrado se registra, deja sin firma y lee sin acusar', async () => {
    const { s, viejo } = await deAntes();
    const otro = new ClienteViejo(s);
    expect(otro.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect((await otro.registrar()).status).toBe(426);
    expect((await viejo.registrar()).status).toBe(201);
    expect((await otro.dejar(viejo.id, { t: 'x' })).status).toBe(202);
    expect(await (await viejo.leer()).json()).toEqual({ mensajes: [{ n: expect.any(Number) as number, cuerpo: { t: 'x' } }] });
    expect(await (await viejo.leer()).json()).toEqual({ mensajes: [] });
  });
});

describe('relevo', () => {
  it('salud', async () => {
    const s = await levantar();
    const r = await fetch(`${s.base}/api/salud`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
  });

  it('crea, deja y lee (Ed25519 y P-256), y lo acusado no vuelve', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    for (const [de, para] of [[t, a], [a, t]] as const) {
      expect((await de.dejar(para.id, { t: 'solicitud', enc: 'a', ct: 'b' })).status).toBe(202);
      const j = await para.leer();
      expect(j.mensajes).toEqual([{ n: 1, cuerpo: { t: 'solicitud', enc: 'a', ct: 'b' } }]);
      expect((await para.acusar(j.epoca, 1)).status).toBe(204);
      expect((await para.leer()).mensajes).toEqual([]);
    }
  });

  it('crear con otra llave da 409 y con la misma 201', async () => {
    const s = await levantar();
    const a = await agenteDePrueba(s);
    expect((await a.pedir('POST', '/api/buzon', await cuerpoDeAlta(s, a))).status).toBe(201);
    expect((await crear(s, a.id, duenoEd())).status).toBe(409);
  });

  it('mensaje de 65537 bytes da 413 y el 61 en un minuto da 429', async () => {
    const s = await levantar({ topes: { mensajes: 1000 } });
    const { a, t } = await pareja(s);
    expect((await t.dejar(a.id, 'a'.repeat(65537))).status).toBe(413);
    for (let i = 0; i < 60; i++) expect((await t.dejar(a.id, { t: 'x' })).status).toBe(202);
    expect((await t.dejar(a.id, { t: 'x' })).status).toBe(429);
    s.reloj.t += 60_001;
    expect((await t.dejar(a.id, { t: 'x' })).status).toBe(202);
  });

  it('dejar en buzon inexistente da 404', async () => {
    const s = await levantar();
    const { t } = await pareja(s);
    expect((await t.dejar('nada', { t: 'x' })).status).toBe(404);
  });

  it('leer sin firma, con firma ajena, repetida o fuera de ventana da 401', async () => {
    const s = await levantar();
    const { id, d } = await agenteDePrueba(s);
    const ruta = `/api/buzon/${id}/mensajes`;
    const url = `${s.base}${ruta}?acuse=1`;
    expect((await fetch(url)).status).toBe(401);
    expect((await leer(s, id, duenoEd())).status).toBe(401);
    expect((await leer(s, id, await duenoP256())).status).toBe(401);
    const f = await d.firmar('GET', ruta, s.reloj.t);
    const h = { 'x-santo-firma': f };
    expect((await fetch(url, { headers: h })).status).toBe(200);
    expect((await fetch(url, { headers: h })).status).toBe(401);
    expect((await leer(s, id, d, 0, s.reloj.t - 121_000)).status).toBe(401);
    expect((await leer(s, id, d, 0, s.reloj.t + 121_000)).status).toBe(401);
    expect((await leer(s, id, d, 0, s.reloj.t - 120_000)).status).toBe(200);
    // firma de otro metodo o ruta no sirve
    const g = await d.firmar('DELETE', ruta, s.reloj.t + 5);
    expect((await fetch(url, { headers: { 'x-santo-firma': g } })).status).toBe(401);
    // buzon desconocido: tambien 401
    expect((await leer(s, 'nada', d)).status).toBe(401);
  });

  it('sondeo largo despierta al llegar un mensaje', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    const p = a.leer(25);
    await new Promise((r) => setTimeout(r, 100));
    await t.dejar(a.id, { t: 'x' });
    expect((await p).mensajes.length).toBe(1);
  });

  it('sondeo largo vence con lista vacia', async () => {
    const s = await levantar();
    const a = await agenteDePrueba(s);
    const t0 = Date.now();
    const j = await a.leer(1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(j.mensajes).toEqual([]);
  });

  it('una lectura cortada se repite y no pierde nada', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    await t.dejar(a.id, { t: 'x' });
    const primera = await leerConAcuse(s, a.id, a.d);
    expect(primera.mensajes).toEqual([{ n: 1, cuerpo: { t: 'x' } }]);
    expect(await leerConAcuse(s, a.id, a.d)).toEqual(primera);
    expect((await acusar(s, a.id, a.d, { epoca: primera.epoca, hasta: 1 })).status).toBe(204);
    expect(await leerConAcuse(s, a.id, a.d)).toEqual({ epoca: primera.epoca, mensajes: [] });
  });

  it('acuse: 204 repetido, 409 de otra epoca, 400 fuera de rango, 401 sin firma o de otro dueño', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    await t.dejar(a.id, { t: 'x' });
    const { epoca } = await leerConAcuse(s, a.id, a.d);
    // lo que llega despues de la lectura no lo borra el acuse de lo leido
    await t.dejar(a.id, { t: 'y' });

    const otra = await acusar(s, a.id, a.d, { epoca: 'AAAAAAAAAAA', hasta: 1 });
    expect(otra.status).toBe(409);
    expect(await otra.json()).toMatchObject({ codigo: 'epoca' });
    const malos: unknown[] = [
      { epoca, hasta: 3 }, { epoca, hasta: -1 }, { epoca, hasta: 1.5 }, { epoca, hasta: '1' }, { epoca }, { hasta: 1 },
      { epoca, hasta: 1, mas: 1 }, { epoca: 1, hasta: 1 }, '{roto', '[]',
    ];
    for (const mal of malos) {
      const r = await acusar(s, a.id, a.d, mal);
      expect(r.status, JSON.stringify(mal)).toBe(400);
      expect(await r.json()).toMatchObject({ codigo: 'invalido' });
    }
    expect((await acusar(s, a.id, a.d, 'x'.repeat(257))).status).toBe(413);

    const cuerpo = JSON.stringify({ epoca, hasta: 2 });
    const sinFirma = await fetch(`${s.base}/api/buzon/${a.id}/acuse`, { method: 'POST', body: cuerpo });
    expect(sinFirma.status).toBe(401);
    expect(await sinFirma.json()).toMatchObject({ codigo: 'firma' });
    expect((await acusar(s, a.id, duenoEd(), cuerpo)).status).toBe(401);
    expect((await acusar(s, 'no-esta', a.d, cuerpo)).status).toBe(401);
    expect((await leerConAcuse(s, a.id, a.d)).mensajes.map((m) => m.n)).toEqual([1, 2]);

    expect((await acusar(s, a.id, a.d, { epoca, hasta: 1 })).status).toBe(204);
    expect((await acusar(s, a.id, a.d, { epoca, hasta: 1 })).status).toBe(204);
    expect((await leerConAcuse(s, a.id, a.d)).mensajes.map((m) => m.n)).toEqual([2]);
  });

  it('dos lecturas en espera reciben el mismo mensaje', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    const p1 = leerConAcuse(s, a.id, a.d, 25);
    await new Promise((r) => setTimeout(r, 100));
    const p2 = leerConAcuse(s, a.id, a.d, 25);
    await new Promise((r) => setTimeout(r, 100));
    await t.dejar(a.id, { t: 'x' });
    const [x, y] = await Promise.all([p1, p2]);
    expect(x.mensajes).toEqual([{ n: 1, cuerpo: { t: 'x' } }]);
    expect(y).toEqual(x);
    expect(await leerConAcuse(s, a.id, a.d)).toEqual(x);
  });

  it('un acuse que llega con una lectura en espera no la despierta ni borra lo que llegue despues', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    await t.dejar(a.id, { t: 'x' });
    const { epoca } = await leerConAcuse(s, a.id, a.d);
    expect((await acusar(s, a.id, a.d, { epoca, hasta: 1 })).status).toBe(204);
    let llego = false;
    const p = leerConAcuse(s, a.id, a.d, 25).then((j) => {
      llego = true;
      return j;
    });
    await new Promise((r) => setTimeout(r, 100));
    // acuse repetido (la respuesta del primero se perdio)
    expect((await acusar(s, a.id, a.d, { epoca, hasta: 1 })).status).toBe(204);
    await new Promise((r) => setTimeout(r, 50));
    expect(llego).toBe(false);
    await t.dejar(a.id, { t: 'y' });
    expect((await p).mensajes).toEqual([{ n: 2, cuerpo: { t: 'y' } }]);
    expect((await leerConAcuse(s, a.id, a.d)).mensajes.map((m) => m.n)).toEqual([2]);
  });

  it('un lector de antes y uno con acuse esperando: el mensaje les llega a los dos', async () => {
    const { s, t, viejo } = await deAntes();
    // el de antes llega primero: sin orden, al despertar borraria el mensaje antes de que lo vea el otro
    const suya = viejo.leer(10);
    await new Promise((r) => setTimeout(r, 100));
    const nuevo = leerConAcuse(s, t.id, t.d, 10);
    await new Promise((r) => setTimeout(r, 100));
    expect((await viejo.dejar(t.id, { t: 'x' })).status).toBe(202);
    const esperado = [{ n: expect.any(Number) as number, cuerpo: { t: 'x' } }];
    expect((await nuevo).mensajes).toEqual(esperado);
    expect(((await (await suya).json()) as Lectura).mensajes).toEqual(esperado);
  });

  // el de antes, en un buzon en gracia
  for (const [quien, query] of [['', '?espera=25&acuse=1'], [' (de un cliente de antes)', '?espera=25']]) it(`una lectura en espera que se corta no se lleva el mensaje${quien}`, async () => {
    const { s, t, viejo } = await deAntes();
    const corte = new AbortController();
    const ruta = `/api/buzon/${t.id}/mensajes`;
    const f = await t.d.firmar('GET', ruta, s.ts());
    const p = fetch(`${s.base}${ruta}${query}`, { headers: { 'x-santo-firma': f }, signal: corte.signal });
    p.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    corte.abort();
    await expect(p).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 100));
    expect((await viejo.dejar(t.id, { t: 'x' })).status).toBe(202);
    expect((await leerConAcuse(s, t.id, t.d)).mensajes.map((m) => m.cuerpo)).toEqual([{ t: 'x' }]);
  });

  it('borrar el buzon durante una espera con acuse contesta una lista vacia sin epoca', async () => {
    const s = await levantar();
    const a = await agenteDePrueba(s);
    const p = leerConAcuse(s, a.id, a.d, 25);
    await new Promise((r) => setTimeout(r, 100));
    const f = await a.d.firmar('DELETE', `/api/buzon/${a.id}`, ++s.reloj.t);
    expect((await fetch(`${s.base}/api/buzon/${a.id}`, { method: 'DELETE', headers: { 'x-santo-firma': f } })).status).toBe(204);
    expect(await p).toEqual({ epoca: '', mensajes: [] });
  });

  it('sin acuse=1, en la gracia, entrega y borra como siempre, sin epoca en la respuesta', async () => {
    const { s, t, viejo } = await deAntes();
    await viejo.dejar(t.id, { t: 'x' });
    expect(await (await viejo.leer()).json()).toEqual({ mensajes: [{ n: expect.any(Number) as number, cuerpo: { t: 'x' } }] });
    s.reloj.t += 1;
    expect(await (await viejo.leer()).json()).toEqual({ mensajes: [] });
    // tambien cuando estaba esperando
    s.reloj.t += 1;
    const p = viejo.leer(25);
    await new Promise((r) => setTimeout(r, 100));
    await viejo.dejar(t.id, { t: 'y' });
    expect(await (await p).json()).toEqual({ mensajes: [{ n: expect.any(Number) as number, cuerpo: { t: 'y' } }] });
    expect((await leerConAcuse(s, t.id, t.d)).mensajes).toEqual([]);
  });

  it('PUT push y aviso con solo {"t":"hay-algo"}; 410 borra la suscripcion', async () => {
    const pushes: Array<{ sub: unknown; carga: string }> = [];
    const s = await levantar({ pushes });
    const { a, t } = await pareja(s);
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' } };
    const cuerpo = JSON.stringify({ suscripcion: sub });
    const ruta = `/api/buzon/${t.id}/push`;
    const sinFirma = await fetch(`${s.base}${ruta}`, { method: 'PUT', body: cuerpo });
    expect(sinFirma.status).toBe(401);
    const f = await t.d.firmar('PUT', ruta, s.reloj.t, cuerpo);
    const r = await fetch(`${s.base}${ruta}`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } });
    expect(r.status).toBe(204);
    s.reloj.t += 1;
    await a.dejar(t.id, { t: 'solicitud', enc: 'secreto', ct: 'secreto' });
    await new Promise((r) => setTimeout(r, 50));
    expect(pushes.length).toBe(1);
    expect(pushes[0]!.carga).toBe('{"t":"hay-algo"}');
    expect(pushes[0]!.sub).toEqual(sub);
  });

  it('el push sale solo por una solicitud, una clave generada o un aviso de la puerta, cada uno con su carga; r-panel no avisa', async () => {
    const pushes: Array<{ sub: unknown; carga: string }> = [];
    const s = await levantar({ pushes });
    const { a, t } = await pareja(s);
    const cuerpo = JSON.stringify({ suscripcion: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' } } });
    const f = await t.d.firmar('PUT', `/api/buzon/${t.id}/push`, s.reloj.t, cuerpo);
    expect((await fetch(`${s.base}/api/buzon/${t.id}/push`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } })).status).toBe(204);
    for (const tipo of ['estado', 'resuelta', 'ktel', 'otro', 'r-panel', 'panel']) expect((await a.dejar(t.id, { t: tipo, id: 'x' })).status).toBe(202);
    expect((await a.dejar(t.id, 'texto')).status).toBe(202);
    await new Promise((r) => setTimeout(r, 50));
    expect(pushes).toEqual([]);
    expect((await a.dejar(t.id, { t: 'generada', id: 'x', enc: 'e', ct: 'c' })).status).toBe(202);
    expect((await a.dejar(t.id, { t: 'solicitud', enc: 'e', ct: 'c' })).status).toBe(202);
    expect((await a.dejar(t.id, { t: 'aviso', enc: 'e', ct: 'c' })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 50));
    expect(pushes.map((p) => p.carga)).toEqual(['{"t":"generada"}', '{"t":"hay-algo"}', CARGA_PUSH_AVISO]);
    expect(CARGA_PUSH_AVISO).toBe('{"t":"aviso"}');
  });

  it('push que da 410 elimina la suscripcion', async () => {
    const pushes: unknown[] = [];
    const s = await levantar({ pushes, fallo: 410 });
    const { a, t } = await pareja(s);
    const cuerpo = JSON.stringify({ suscripcion: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' } } });
    const f = await t.d.firmar('PUT', `/api/buzon/${t.id}/push`, s.reloj.t, cuerpo);
    await fetch(`${s.base}/api/buzon/${t.id}/push`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } });
    await a.dejar(t.id, { t: 'solicitud' });
    await new Promise((r) => setTimeout(r, 50));
    s.reloj.t += 10;
    await a.dejar(t.id, { t: 'solicitud' });
    await new Promise((r) => setTimeout(r, 50));
    expect(pushes.length).toBe(1);
  });

  it('DELETE firmado borra el buzon', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    const ruta = `/api/buzon/${a.id}`;
    const f = await a.d.firmar('DELETE', ruta, s.reloj.t);
    expect((await fetch(`${s.base}${ruta}`, { method: 'DELETE' })).status).toBe(401);
    expect((await fetch(`${s.base}${ruta}`, { method: 'DELETE', headers: { 'x-santo-firma': f } })).status).toBe(204);
    expect((await t.dejar(a.id, { t: 'x' })).status).toBe(404);
  });

  it('crear exige la firma de la llave que se registra', async () => {
    const s = await levantar();
    const { t } = await pareja(s);
    const x = await identidadDeAgente();
    const cuerpo = JSON.stringify(await cuerpoDeAlta(s, x, codigoEn(s.dir, s.ts())));
    const registrar = async (f?: string) => (await fetch(`${s.base}/api/buzon`, { method: 'POST', body: cuerpo, headers: f === undefined ? {} : { 'x-santo-firma': f } })).status;
    // sin firma
    expect(await registrar()).toBe(401);
    // firmada por otra llave
    expect(await registrar(await (await duenoP256()).firmar('POST', '/api/buzon', s.reloj.t, cuerpo))).toBe(401);
    // firmada sobre otro cuerpo
    expect(await registrar(await x.d.firmar('POST', '/api/buzon', s.reloj.t, cuerpo + ' '))).toBe(401);
    // fuera de ventana
    expect(await registrar(await x.d.firmar('POST', '/api/buzon', s.reloj.t - 121_000, cuerpo))).toBe(401);
    expect((await t.dejar(x.id, { t: 'x' })).status).toBe(404);
    // bien firmada: se crea; repetir la misma firma no vale
    const f = await x.d.firmar('POST', '/api/buzon', s.reloj.t, cuerpo);
    expect(await registrar(f)).toBe(201);
    expect(await registrar(f)).toBe(401);
    expect((await leer(s, x.id, x.d)).status).toBe(200);
  });

  it('topes por defecto del relevo', () => {
    expect(TOPES_RELEVO).toEqual({
      buzones: 384, agentes: 32, buzonesPorAgente: 12, telefonosPorAgente: 7, sesionesPorAgente: 3, provisionalesPorSesion: 3,
      mensajes: 50, bytesBuzon: 262_144, bytesAgente: 524_288, bytesTotal: 16_777_216, inactivoMs: 30 * 86_400_000,
      depositosPorIpMin: 30, creacionesPorIpHora: 10,
    });
    // los agentes que se admiten, llenos, caben todos
    expect(TOPES_RELEVO.agentes * TOPES_RELEVO.bytesAgente).toBe(TOPES_RELEVO.bytesTotal);
    expect(TOPES_RELEVO.agentes * TOPES_RELEVO.buzonesPorAgente).toBe(TOPES_RELEVO.buzones);
  });

  it('pasado el tope de buzones el alta da 429, y el buzon lleno tambien, con acentos', async () => {
    const s = await levantar({ topes: { buzones: 3 } });
    const { a, t } = await pareja(s);
    const ultimo = await agenteDePrueba(s);
    const nuevo = await identidadDeAgente();
    const cuerpo = JSON.stringify(await cuerpoDeAlta(s, nuevo, codigoEn(s.dir, s.ts())));
    const alta = { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': await nuevo.d.firmar('POST', '/api/buzon', s.reloj.t, cuerpo) } };
    const r = await fetch(`${s.base}/api/buzon`, alta);
    expect(r.status).toBe(429);
    // el alta rechazada no gasto su firma: con lugar, la misma peticion entra
    expect((await ultimo.pedir('DELETE', `/api/buzon/${ultimo.id}`)).status).toBe(204);
    expect((await fetch(`${s.base}/api/buzon`, alta)).status).toBe(201);
    for (let i = 0; i < 50; i++) expect((await t.dejar(a.id, { t: 'x' })).status).toBe(202);
    const l = await t.dejar(a.id, { t: 'x' });
    expect(l.status).toBe(429);
    expect(await l.json()).toEqual({ error: 'El buzón está lleno.', codigo: 'lleno' });
  });

  it('con secreto de proxy, X-Forwarded-For solo cuenta si llega con X-Santo-Proxy correcto (otro proceso local no elige su IP)', async () => {
    const SECRETO = 'S'.repeat(43);
    const { s, a, viejo } = await deAntes({ secretoProxy: SECRETO, topes: { depositosPorIpMin: 2, mensajes: 1000 } });
    // sin la cabecera (o con una mala), cambiar el X-Forwarded-For no da otra cuenta: todo cuenta como el par local
    const falsos: Record<string, string>[] = [
      { 'x-forwarded-for': '203.0.113.1' },
      { 'x-forwarded-for': '203.0.113.2' },
      { 'x-forwarded-for': '203.0.113.3', 'x-santo-proxy': 'S'.repeat(42) + 'T' },
      { 'x-forwarded-for': '203.0.113.4', 'x-santo-proxy': 'corto' },
    ];
    expect((await viejo.dejar(a.id, { t: 'x' }, falsos[0]!)).status).toBe(202);
    expect((await viejo.dejar(a.id, { t: 'x' }, falsos[1]!)).status).toBe(202);
    expect((await viejo.dejar(a.id, { t: 'x' }, falsos[2]!)).status).toBe(429);
    expect((await viejo.dejar(a.id, { t: 'x' }, falsos[3]!)).status).toBe(429);
    // Apache (que si conoce el secreto) sigue dando a cada cliente su cuenta
    const apache = (ip: string) => ({ 'x-forwarded-for': ip, 'x-santo-proxy': SECRETO });
    expect((await viejo.dejar(a.id, { t: 'x' }, apache('198.51.100.1'))).status).toBe(202);
    expect((await viejo.dejar(a.id, { t: 'x' }, apache('198.51.100.1'))).status).toBe(202);
    expect((await viejo.dejar(a.id, { t: 'x' }, apache('198.51.100.1'))).status).toBe(429);
    expect((await viejo.dejar(a.id, { t: 'x' }, apache('198.51.100.2'))).status).toBe(202);
  });

  it('un secreto de proxy corto o con caracteres raros no deja arrancar', () => {
    for (const mal of ['', 'corto', 'a'.repeat(31), `${'a'.repeat(40)} b`, `${'a'.repeat(40)}"`, 'a'.repeat(129)]) {
      expect(() => crearRelevo({ datos: '/tmp/no-se-usa.json', puerto: 0, dirPwa: '/tmp', secretoProxy: mal }), mal).toThrow();
    }
  });

  it('la raiz lleva a /app/ y la app sale con HSTS', async () => {
    const s = await levantar();
    const r = await fetch(`${s.base}/`, { redirect: 'manual' });
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe('/app/');
    expect((await fetch(`${s.base}/`, { method: 'POST', redirect: 'manual' })).status).toBe(404);
    expect((await fetch(`${s.base}/app/`)).headers.get('strict-transport-security')).toBe('max-age=31536000');
  });

  it('limite por IP de depositos: X-Forwarded-For solo si el par es 127.0.0.1 (Apache)', async () => {
    const { s, a, viejo } = await deAntes({ topes: { depositosPorIpMin: 3, mensajes: 1000 } });
    const desde = (ip: string) => ({ 'x-forwarded-for': `1.1.1.1, ${ip}` });
    for (let i = 0; i < 3; i++) expect((await viejo.dejar(a.id, { t: 'x' }, desde('203.0.113.7'))).status).toBe(202);
    const r = await viejo.dejar(a.id, { t: 'x' }, desde('203.0.113.7'));
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ error: 'Demasiados mensajes desde tu conexión; espera un minuto.', codigo: 'ritmo' });
    // otra IP (la ultima de la cadena, la que agrego Apache) tiene su propia cuenta
    expect((await viejo.dejar(a.id, { t: 'x' }, desde('203.0.113.8'))).status).toBe(202);
    // al minuto se libera
    s.reloj.t += 60_001;
    expect((await viejo.dejar(a.id, { t: 'x' }, desde('203.0.113.7'))).status).toBe(202);
  });

  it('limite por IP de creaciones de buzones', async () => {
    const s = await levantar({ topes: { creacionesPorIpHora: 2 } });
    const desde = { 'x-forwarded-for': '198.51.100.4' };
    expect((await altaNueva(s, desde)).status).toBe(201);
    expect((await altaNueva(s, desde)).status).toBe(201);
    expect((await altaNueva(s, desde)).status).toBe(429);
    expect((await altaNueva(s, { 'x-forwarded-for': '198.51.100.5' })).status).toBe(201);
  });

  it('un buzon que su dueno no lee en 30 dias desaparece; leerlo lo mantiene', async () => {
    const s = await levantar();
    const { a, t: t1 } = await pareja(s);
    const t2 = await telefonoDePrueba(s, a);
    s.reloj.t += 20 * 86_400_000;
    await a.leer();
    await t2.leer();
    s.reloj.t += 10 * 86_400_000 + 1;
    // la purga corre en cada vuelta; aqui se fuerza con la del deposito
    expect((await a.dejar(t1.id, { t: 'x' })).status).toBe(404);
    expect((await a.dejar(t2.id, { t: 'x' })).status).toBe(202);
  });

  it('textos de error con acentos', async () => {
    const s = await levantar();
    const { t } = await pareja(s);
    const r = await fetch(`${s.base}/api/buzon/x/mensajes`, { method: 'PUT' });
    expect(await r.json()).toEqual({ error: 'Método no permitido.' });
    const r2 = await fetch(`${s.base}/api/buzon/x/mensajes?acuse=1`);
    expect(await r2.json()).toEqual({ error: 'Firma no válida.', codigo: 'firma' });
    const r3 = await t.dejar('nada', { t: 'x' });
    expect(await r3.json()).toEqual({ error: 'No existe ese buzón.', codigo: 'no-existe' });
  });

  it('reiniciar con el mismo archivo conserva lo no entregado; archivo 600', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    await t.dejar(a.id, { t: 'x' });
    await s.r.cerrar();
    cierres = [];
    expect(statSync(s.datos).mode & 0o777).toBe(0o600);
    const s2 = await levantar({ datos: s.datos, reloj: s.reloj });
    s2.reloj.t += 1;
    const r = await leer(s2, a.id, a.d);
    expect(((await r.json()) as { mensajes: unknown[] }).mensajes.length).toBe(1);
  });

  it('sirve /app/ con CSP exacta y no sale del directorio', async () => {
    const s = await levantar();
    const r = await fetch(`${s.base}/app/`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-security-policy')).toBe(
      "default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
    expect(r.headers.get('cache-control')).toBe('no-cache');
    for (const ruta of ['/app/../package.json', '/app/%2e%2e/package.json', '/app/..%2fpackage.json', '/app/nada.js']) {
      const st = await new Promise<number>((res, rej) => {
        const q = request({ host: '127.0.0.1', port: s.puerto, path: ruta, method: 'GET' }, (x) => {
          x.resume();
          res(x.statusCode ?? 0);
        });
        q.on('error', rej);
        q.end();
      });
      expect(st).toBe(404);
    }
  });

  it('con origenPuerta la CSP agrega ese origen a connect-src y nada mas', async () => {
    const s = await levantar({ origenPuerta: 'https://puerta.example.com' });
    const r = await fetch(`${s.base}/app/`);
    expect(r.headers.get('content-security-policy')).toBe(
      "default-src 'self'; script-src 'self'; connect-src 'self' https://puerta.example.com; img-src 'self' data:; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
  });

  it('un origenPuerta que no es un origen https bien formado impide arrancar', () => {
    for (const mal of [
      'http://puerta.example.com', 'https://puerta.example.com/', 'https://puerta.example.com/ruta', 'https://*.example.com', '*',
      'https://puerta.example.com?x=1', 'https://puerta.example.com#x', 'https://u:p@puerta.example.com', 'https://puerta.example.com; script-src *',
      'puerta.example.com', '', 'https://', 'https://puerta.example.com:99999', 'https://Puerta.Example.com', 'https://puerta.example.com:443',
    ]) {
      expect(() => crearRelevo({ datos: '/tmp/no-se-usa.json', puerto: 0, dirPwa: '/tmp', origenPuerta: mal }), mal).toThrow();
    }
    expect(() => crearRelevo({ datos: join(tmpdir(), `rl-${Date.now()}.json`), puerto: 0, dirPwa: '/tmp', origenPuerta: 'https://puerta.example.com:8443' })).not.toThrow();
  });

  it('no registra cuerpos', async () => {
    const espias = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'info')];
    const s = await levantar();
    const { a, t } = await pareja(s);
    await t.dejar(a.id, { t: 'x', ct: 'CUERPO-SECRETO-123' });
    await t.dejar(a.id, 'a'.repeat(70000));
    const roto = await t.pedir('POST', `/api/buzon/${a.id}/mensajes`, '{roto CUERPO-SECRETO-123', { cabeceras: { [CABECERA_DE]: t.id } });
    expect(roto.status).toBe(400);
    const vistos = JSON.stringify(espias.flatMap((e) => e.mock.calls));
    expect(vistos).not.toContain('CUERPO-SECRETO-123');
    expect(vistos).not.toContain('aaaaaaaaaa');
  });

  it('la variante de S alto de una firma P-256 usada no se acepta (maleabilidad)', async () => {
    const s = await levantar();
    const { t: { id, d } } = await pareja(s);
    const ruta = `/api/buzon/${id}/mensajes`;
    const f = await d.firmar('GET', ruta, s.reloj.t);
    const [ts, sig] = f.split('.') as [string, string];
    const b = deB64u(sig);
    const sv = BigInt('0x' + Buffer.from(b.slice(32)).toString('hex'));
    const n = p256.Point.Fn.ORDER;
    const alto = new Uint8Array(64);
    alto.set(b.slice(0, 32));
    alto.set(Buffer.from((n - sv).toString(16).padStart(64, '0'), 'hex'), 32);
    expect((await fetch(`${s.base}${ruta}?acuse=1`, { headers: { 'x-santo-firma': f } })).status).toBe(200);
    const r = await fetch(`${s.base}${ruta}?acuse=1`, { headers: { 'x-santo-firma': `${ts}.${b64u(alto)}` } });
    expect(r.status).toBe(401);
  });

  it('rechaza suscripciones a destinos que no son servicios de push', async () => {
    const s = await levantar();
    const { t: { id, d } } = await pareja(s);
    const ruta = `/api/buzon/${id}/push`;
    const malos = ['https://127.0.0.1/x', 'http://fcm.googleapis.com/x', 'https://evil.example/x', 'https://fcm.googleapis.com.evil.example/x', 'https://x.push.apple.com:8443/x', 'https://u@fcm.googleapis.com/x'];
    for (const endpoint of malos) {
      const cuerpo = JSON.stringify({ suscripcion: { endpoint, keys: { p256dh: 'k', auth: 'a' } } });
      const f = await d.firmar('PUT', ruta, s.reloj.t++, cuerpo);
      expect((await fetch(`${s.base}${ruta}`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } })).status).toBe(400);
    }
    for (const endpoint of ['https://web.push.apple.com/x', 'https://updates.push.services.mozilla.com/x', 'https://db5.notify.windows.com/x']) {
      const cuerpo = JSON.stringify({ suscripcion: { endpoint, keys: { p256dh: 'k', auth: 'a' } } });
      const f = await d.firmar('PUT', ruta, s.reloj.t++, cuerpo);
      expect((await fetch(`${s.base}${ruta}`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } })).status).toBe(204);
    }
  });

  it('un push que lanza de forma sincrona no tumba el proceso', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-'));
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const r = crearRelevo({ datos: join(dir, 'b.json'), puerto, dirPwa: dir, push: () => { throw new Error('boom'); } });
    await r.escuchar();
    cierres.push(() => r.cerrar());
    const base = `http://127.0.0.1:${puerto}`;
    const { a, t } = await pareja({ base, dir, ts: horaQueCrece() });
    const cuerpo = JSON.stringify({ suscripcion: { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'k', auth: 'a' } } });
    expect((await t.pedir('PUT', `/api/buzon/${t.id}/push`, cuerpo)).status).toBe(204);
    expect((await a.dejar(t.id, { t: 'solicitud' })).status).toBe(202);
    expect((await fetch(`${base}/api/salud`)).status).toBe(200);
  });

  it('no sirve un enlace simbolico que sale de dist', async () => {
    const s = await levantar();
    symlinkSync(join(s.dir, 'package.json'), join(s.dir, 'dist', 'enlace.json'));
    expect((await fetch(`${s.base}/app/enlace.json`)).status).toBe(404);
    expect((await fetch(`${s.base}/app/`)).status).toBe(200);
  });

  it('un 410 del push con guardar fallando no tumba el proceso', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-'));
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const datosDir = join(dir, 'datos');
    mkdirSync(datosDir);
    const r = crearRelevo({
      datos: join(datosDir, 'b.json'),
      puerto,
      dirPwa: dir,
      push: async () => {
        chmodSync(datosDir, 0o500); // desde aqui guardar falla
        throw Object.assign(new Error('gone'), { statusCode: 410 });
      },
    });
    await r.escuchar();
    cierres.push(() => r.cerrar());
    const base = `http://127.0.0.1:${puerto}`;
    const { a, t } = await pareja({ base, dir: datosDir, ts: horaQueCrece() });
    const cuerpo = JSON.stringify({ suscripcion: { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'k', auth: 'a' } } });
    expect((await t.pedir('PUT', `/api/buzon/${t.id}/push`, cuerpo)).status).toBe(204);
    // el mensaje se guarda antes de que el push falle; despues guardar lanza
    expect((await a.dejar(t.id, { t: 'solicitud' })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 100));
    expect((await fetch(`${base}/api/salud`)).status).toBe(200);
    chmodSync(datosDir, 0o700);
  });
});

describe('relevo: revision del 20/12', () => {
  it('un cuerpo JSON que no es un objeto (null, numero, lista) da 400 y no 500', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    for (const cuerpo of ['null', '7', '[]', '"x"']) {
      expect((await fetch(`${s.base}/api/buzon`, { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': '1.x' } })).status).toBe(400);
      expect((await t.pedir('POST', `/api/buzon/${a.id}/mensajes`, cuerpo, { cabeceras: { [CABECERA_DE]: t.id } })).status).toBe(400);
    }
    expect((await t.pedir('PUT', `/api/buzon/${t.id}/push`, 'null')).status).toBe(400);
  });

  it('las direcciones IPv6 de una misma red /64 comparten el limite por IP', async () => {
    const { s, a, viejo } = await deAntes({ topes: { depositosPorIpMin: 3, mensajes: 1000 } });
    const desde = (ip: string) => ({ 'x-forwarded-for': ip });
    for (let i = 0; i < 3; i++) expect((await viejo.dejar(a.id, { t: 'x' }, desde(`2001:db8:1:2::${i + 1}`))).status).toBe(202);
    expect((await viejo.dejar(a.id, { t: 'x' }, desde('2001:db8:1:2:ffff:1:2:9'))).status).toBe(429);
    expect((await viejo.dejar(a.id, { t: 'x' }, desde('2001:DB8:1:2::77'))).status).toBe(429);
    // otra red /64 tiene su propia cuenta
    expect((await viejo.dejar(a.id, { t: 'x' }, desde('2001:db8:1:3::1'))).status).toBe(202);
  });

  it('la firma con que se creo un buzon no sirve para recrearlo despues de borrarlo', async () => {
    const s = await levantar();
    const { t } = await pareja(s);
    const x = await identidadDeAgente();
    const cuerpo = JSON.stringify(await cuerpoDeAlta(s, x, codigoEn(s.dir, s.ts())));
    const alta = { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': await x.d.firmar('POST', '/api/buzon', s.ts(), cuerpo) } };
    expect((await fetch(`${s.base}/api/buzon`, alta)).status).toBe(201);
    expect((await pedirFirmado(s, x.d, 'DELETE', `/api/buzon/${x.id}`)).status).toBe(204);
    expect((await fetch(`${s.base}/api/buzon`, alta)).status).toBe(401);
    expect((await t.dejar(x.id, { t: 'x' })).status).toBe(404);
  });

  it('un intento de crear un buzon ajeno con otra llave da 409 sin gastar memoria de firmas de ese buzon', async () => {
    const s = await levantar({ topes: { creacionesPorIpHora: 1e9 } });
    const a = await agenteDePrueba(s);
    for (let i = 0; i < 600; i++) expect((await crear(s, a.id, duenoEd())).status).toBe(409);
    // el dueño sigue pudiendo usar su buzon
    s.reloj.t += 1;
    expect((await leer(s, a.id, a.d)).status).toBe(200);
  });

  it('con el archivo de datos dañado arranca vacio y aparta el archivo malo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-malo-'));
    const datos = join(dir, 'b.json');
    writeFileSync(datos, '{"version":1,"buzones":{"x":{"tipo":"ed25519"', { mode: 0o600 });
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = await levantar({ datos });
    expect((await fetch(`${s.base}/api/salud`)).status).toBe(200);
    await agenteDePrueba(s);
    expect(readdirSync(dir).some((n) => n.startsWith('b.json.malo-'))).toBe(true);
    expect(errores).toHaveBeenCalled();
  });

  it('un buzon con forma invalida en el archivo se descarta y los demas se conservan', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    await t.dejar(a.id, { t: 'x' });
    await s.r.cerrar();
    cierres = [];
    const j = JSON.parse(readFileSync(s.datos, 'utf8')) as { buzones: Record<string, unknown> };
    j.buzones.roto = { tipo: 'ed25519', publica: 'x' };
    j.buzones.otro = null;
    writeFileSync(s.datos, JSON.stringify(j), { mode: 0o600 });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(s, await levantar({ datos: s.datos, reloj: s.reloj }));
    expect((await a.leer()).mensajes.length).toBe(1);
    expect((await t.dejar('roto', { t: 'x' })).status).toBe(404);
  });

  it('las respuestas JSON llevan nosniff', async () => {
    const s = await levantar();
    expect((await fetch(`${s.base}/api/salud`)).headers.get('x-content-type-options')).toBe('nosniff');
    expect((await fetch(`${s.base}/api/buzon/nada/mensajes`, { method: 'POST', body: '{}' })).headers.get('x-content-type-options')).toBe('nosniff');
  });
});

describe('alta del agente', () => {
  const DIA = 86_400_000;
  const agentesDe = (s: { datos: string }) =>
    JSON.parse(readFileSync(join(dirname(s.datos), 'agentes.json'), 'utf8')) as { agentes: Record<string, { probado: boolean; desde: number }>; gastadas: Record<string, number> };

  const agente = identidadDeAgente;
  type Agente = Awaited<ReturnType<typeof agente>>;
  const pkDe = async (s: Servidor) => ((await (await fetch(`${s.base}/api/relevo`)).json()) as { pk: string }).pk;
  const prueba = async (s: Servidor, a: Agente, publica = a.d.publica) => (await cuerpoDeAlta(s, { ...a, d: { ...a.d, publica } })).prueba;
  const codigoDeAlta = (s: Servidor, creado = s.ts()) => codigoEn(s.dir, creado);
  /** uno que ya vencio: duran un dia */
  const codigoVencido = (s: Servidor) => codigoDeAlta(s, s.reloj.t - DIA);
  /** Con su prueba y un codigo nuevo, como un agente de verdad. */
  const entrar = async (s: Servidor, a: Agente) =>
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: codigoDeAlta(s) })).estado).toBe(201);
  async function telefono(): Promise<Parte> {
    const d = await duenoP256();
    return { id: idBuzonTelefono(deB64u(d.publica)), d };
  }
  const respaldar = async (s: Servidor, a: Agente, telefonos: Parte[]) =>
    expect((await pedirFirmado(s, a.d, 'PUT', `/api/buzon/${a.id}/telefonos`, { telefonos: telefonos.map((t) => t.d.publica), sesiones: [] })).status).toBe(204);
  const dejar = async (s: Servidor, de: Parte, destino: string) =>
    (await pedirFirmado(s, de.d, 'POST', `/api/buzon/${destino}/mensajes`, { cuerpo: { t: 'x' } }, { cabeceras: { [CABECERA_DE]: de.id } })).status;
  async function alta(s: Servidor, a: { id: string; d: Dueno }, mas: Record<string, unknown> = {}) {
    const r = await pedirFirmado(s, a.d, 'POST', '/api/buzon', { id: a.id, tipo: a.d.tipo, publica: a.d.publica, ...mas });
    return { estado: r.status, ...((await r.json()) as { ok?: boolean; v?: number; error?: string; codigo?: string }) };
  }
  async function borrar(s: Servidor, a: Agente) {
    const ruta = `/api/buzon/${a.id}`;
    const f = await a.d.firmar('DELETE', ruta, ++s.reloj.t);
    expect((await fetch(`${s.base}${ruta}`, { method: 'DELETE', headers: { 'x-santo-firma': f } })).status).toBe(204);
  }
  async function reiniciar(s: Servidor) {
    await s.r.cerrar();
    cierres = [];
    return levantar({ datos: s.datos, reloj: s.reloj });
  }

  it('GET /api/relevo da v 2 y una llave de 32 bytes, otra tras reiniciar', async () => {
    const s = await levantar();
    const r = (await (await fetch(`${s.base}/api/relevo`)).json()) as { v: number; pk: string };
    expect(Object.keys(r).sort()).toEqual(['pk', 'v']);
    expect(r.v).toBe(2);
    expect(deB64u(r.pk).length).toBe(32);
    expect(await pkDe(s)).toBe(r.pk);
    expect(await pkDe(await reiniciar(s))).not.toBe(r.pk);
  });

  it('el 201 trae v 2', async () => {
    const s = await levantar();
    const a = await agente();
    expect(await alta(s, a, { prueba: await prueba(s, a), alta: codigoDeAlta(s) })).toEqual({ estado: 201, ok: true, v: 2 });
    const t = await telefono();
    await respaldar(s, a, [t]);
    expect(await alta(s, t, { agente: a.id })).toEqual({ estado: 201, ok: true, v: 2 });
    expect(agentesDe(s).agentes[a.id]).toMatchObject({ probado: true, ed25519: a.d.publica });
    expect(Object.keys(agentesDe(s).gastadas).length).toBe(1);
  });

  it('con prueba de otro agente, de otra llave o para el relevo de antes: 403 prueba, y el codigo sigue sirviendo', async () => {
    let s = await levantar();
    const a = await agente();
    const otro = await agente();
    const deAntes = await prueba(s, a);
    s = await reiniciar(s);
    const c = codigoDeAlta(s);
    for (const mala of [await prueba(s, otro, a.d.publica), await prueba(s, a, otro.d.publica), deAntes, { enc: '', ct: '*' }]) {
      const r = await alta(s, a, { prueba: mala, alta: c });
      expect([r.estado, r.codigo]).toEqual([403, 'prueba']);
    }
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: c })).estado).toBe(201);
    // tampoco entra con una mala quien ya esta admitido
    expect((await alta(s, a, { prueba: deAntes })).codigo).toBe('prueba');
  });

  it('con codigo inventado, vencido o gastado: 403 alta-cerrada; sin prueba, 403 prueba', async () => {
    const s = await levantar();
    const a = await agente();
    const gastado = codigoDeAlta(s);
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: gastado })).estado).toBe(201);
    const b = await agente();
    for (const c of [b64u(azar(16)), 'corto', codigoVencido(s), gastado]) {
      const r = await alta(s, b, { prueba: await prueba(s, b), alta: c });
      expect([r.estado, r.codigo]).toEqual([403, 'alta-cerrada']);
      expect(JSON.stringify(r)).not.toContain(c);
      expect((await alta(s, b, { alta: c })).codigo).toBe('prueba');
    }
    expect(agentesDe(s).agentes).not.toHaveProperty(b.id);
  });

  it('dos altas a la vez con el mismo codigo: entra una sola', async () => {
    const s = await levantar();
    const [a, b] = [await agente(), await agente()];
    const c = codigoDeAlta(s);
    const [pa, pb] = [await prueba(s, a), await prueba(s, b)];
    const r = await Promise.all([alta(s, a, { prueba: pa, alta: c }), alta(s, b, { prueba: pb, alta: c })]);
    expect(r.map((x) => x.codigo ?? 'entro').sort()).toEqual(['alta-cerrada', 'entro']);
    expect(Object.keys(agentesDe(s).agentes).length).toBe(1);
  });

  it('prueba o alta con otra forma: 400 invalido', async () => {
    const s = await levantar();
    const a = await agente();
    for (const mas of [{ prueba: 'x' }, { prueba: null }, { prueba: [] }, { prueba: { enc: 'a' } }, { alta: 7 }, { alta: null }]) {
      const r = await alta(s, a, mas);
      expect([r.estado, r.codigo]).toEqual([400, 'invalido']);
    }
  });

  it('un admitido cuyo buzon vencio vuelve sin codigo, y si lo manda no se gasta', async () => {
    const s = await levantar();
    const a = await agente();
    await alta(s, a, { prueba: await prueba(s, a), alta: codigoDeAlta(s) });
    s.reloj.t += 31 * DIA;
    expect((await leer(s, a.id, a.d)).status).toBe(401);
    // con otra llave no lo toma nadie mientras tanto
    expect((await alta(s, { id: a.id, d: duenoEd() })).codigo).toBe('otra-llave');
    expect((await alta(s, a, { prueba: await prueba(s, a) })).estado).toBe(201);
    await borrar(s, a);
    const c = codigoDeAlta(s);
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: c })).estado).toBe(201);
    const b = await agente();
    expect((await alta(s, b, { prueba: await prueba(s, b), alta: c })).estado).toBe(201);
  });

  it('un buzon de agente en buzones.json que no este en agentes.json se adopta al arrancar, y probarse lo deja fijo', async () => {
    let s = await levantar();
    const [a, b] = [await agente(), await agente()];
    const t = await telefono();
    await entrar(s, a);
    await entrar(s, b);
    await respaldar(s, a, [t]);
    expect((await alta(s, t, { agente: a.id })).estado).toBe(201);
    rmSync(join(s.dir, 'agentes.json'));
    s = await reiniciar(s);
    expect(Object.keys(agentesDe(s).agentes).sort()).toEqual([a.id, b.id].sort());
    expect(agentesDe(s).agentes[a.id]!.probado).toBe(false);
    // reconfirmar sin prueba sirve, y no prueba nada
    expect((await alta(s, a)).estado).toBe(201);
    expect(agentesDe(s).agentes[a.id]!.probado).toBe(false);
    expect((await alta(s, a, { prueba: await prueba(s, a) })).estado).toBe(201);
    expect(agentesDe(s).agentes[a.id]!.probado).toBe(true);
    await respaldar(s, a, [t]);
    s.reloj.t += 14 * DIA;
    expect(await dejar(s, t, a.id)).toBe(202);
    // el que no se probo pierde tambien su buzon
    expect(await dejar(s, t, b.id)).toBe(404);
    expect(Object.keys(agentesDe(s).agentes)).toEqual([a.id]);
  });

  /** Deja a esos agentes sin probar, como los que ya estaban antes de pedir la prueba. Con el relevo parado. */
  function sinProbar(s: Servidor, ...ids: string[]) {
    const j = agentesDe(s);
    for (const id of ids) j.agentes[id]!.probado = false;
    writeFileSync(join(s.dir, 'agentes.json'), JSON.stringify(j));
  }

  it('volver a migrar le da otro plazo al agente que no se ha probado', async () => {
    let s = await levantar();
    const a = await agente();
    await entrar(s, a);
    await s.r.cerrar();
    cierres = [];
    sinProbar(s, a.id);
    // el relevo viejo guardo el archivo otra vez como v1
    const j = JSON.parse(readFileSync(s.datos, 'utf8')) as Record<string, unknown>;
    s.reloj.t += 20 * DIA;
    writeFileSync(s.datos, JSON.stringify({ ...j, version: 1 }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    s = await levantar({ datos: s.datos, reloj: s.reloj });
    s.reloj.t += DIA;
    expect((await leer(s, a.id, a.d)).status).toBe(200);
    expect(agentesDe(s).agentes[a.id]!.probado).toBe(false);
  });

  it('un adoptado sin buzon no lo crea solo con su prueba: le hace falta un codigo, y lo gasta', async () => {
    let s = await levantar();
    const a = await agente();
    await entrar(s, a);
    rmSync(join(s.dir, 'agentes.json'));
    s = await reiniciar(s);
    expect(agentesDe(s).agentes[a.id]!.probado).toBe(false);
    await borrar(s, a);
    const sin = await alta(s, a, { prueba: await prueba(s, a) });
    expect([sin.estado, sin.codigo]).toEqual([403, 'alta-cerrada']);
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: b64u(azar(16)) })).codigo).toBe('alta-cerrada');
    const c = codigoDeAlta(s);
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: c })).estado).toBe(201);
    expect(agentesDe(s).agentes[a.id]!.probado).toBe(true);
    expect(Object.keys(agentesDe(s).gastadas)).toEqual([huellaAlta(c)]);
  });

  it('borrar agentes.json no revive un codigo usado; uno creado despues de reiniciar sirve', async () => {
    let s = await levantar();
    const [a, b] = [await agente(), await agente()];
    const c = codigoDeAlta(s);
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: c })).estado).toBe(201);
    rmSync(join(s.dir, 'agentes.json'));
    s = await reiniciar(s);
    expect((await alta(s, b, { prueba: await prueba(s, b), alta: c })).codigo).toBe('alta-cerrada');
    expect((await alta(s, b, { prueba: await prueba(s, b), alta: codigoDeAlta(s) })).estado).toBe(201);
  });

  it('con llaves distintas en los dos archivos manda la probada: el otro buzon se borra al arrancar', async () => {
    let s = await levantar();
    const [a, otro] = [await agente(), await agente()];
    await alta(s, a, { prueba: await prueba(s, a), alta: codigoDeAlta(s) });
    await entrar(s, otro);
    await s.r.cerrar();
    cierres = [];
    sinProbar(s, otro.id);
    const [k2, k3] = [duenoEd(), duenoEd()];
    const j = JSON.parse(readFileSync(s.datos, 'utf8')) as { buzones: Record<string, { publica: string }> };
    j.buzones[a.id]!.publica = k2.publica;
    j.buzones[otro.id]!.publica = k3.publica;
    writeFileSync(s.datos, JSON.stringify(j));
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    s = await levantar({ datos: s.datos, reloj: s.reloj });
    expect(errores).toHaveBeenCalledTimes(1);
    const linea = String(errores.mock.calls[0]![0]);
    expect(linea).toContain('se borro 1 buzon');
    for (const x of [a.id, a.d.publica, k2.publica]) expect(linea).not.toContain(x);
    s.reloj.t++;
    expect((await leer(s, a.id, k2)).status).toBe(401);
    expect((await alta(s, { id: a.id, d: k2 })).codigo).toBe('otra-llave');
    expect((await alta(s, a, { prueba: await prueba(s, a) })).estado).toBe(201);
    // sin ninguna probada, el buzon sigue como estaba
    expect((await leer(s, otro.id, k3)).status).toBe(200);
  });

  it('un codigo que no sirve u otra llave se rechazan sin abrir la prueba, y los fallos no gastan el cupo por IP', async () => {
    const s = await levantar({ topes: { creacionesPorIpHora: 2 } });
    const [a, b] = [await agente(), await agente()];
    const usado = codigoDeAlta(s);
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: usado })).estado).toBe(201);
    expect(apertura.veces).toBe(1);
    const mala = { enc: '', ct: '' };
    for (const c of [b64u(azar(16)), 'corto', usado, codigoVencido(s)]) {
      for (const p of [await prueba(s, b), mala]) expect((await alta(s, b, { prueba: p, alta: c })).codigo).toBe('alta-cerrada');
    }
    // otra llave: con el buzon puesto, y solo con el registro
    const ajena = { id: a.id, d: duenoEd() };
    expect((await alta(s, ajena, { prueba: mala })).codigo).toBe('otra-llave');
    await borrar(s, a);
    expect((await alta(s, ajena, { prueba: mala })).codigo).toBe('otra-llave');
    expect(apertura.veces).toBe(1);
    expect((await alta(s, b, { prueba: await prueba(s, b), alta: codigoDeAlta(s) })).estado).toBe(201);
    expect(apertura.veces).toBe(2);
  });

  it('un codigo anulado mientras se abre la prueba ya no sirve', async () => {
    const s = await levantar();
    const a = await agente();
    const c = codigoDeAlta(s);
    apertura.alAbrir = () => writeFileSync(join(s.dir, 'altas.json'), '{"version":1,"codigos":[]}');
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: c })).codigo).toBe('alta-cerrada');
    expect(apertura.veces).toBe(1);
    expect(agentesDe(s).agentes).toEqual({});
  });

  it('sin lugar: 429 cupo; muchas altas: 429 ritmo; y el codigo sigue sirviendo', async () => {
    const s = await levantar({ topes: { agentes: 1, buzones: 2, creacionesPorIpHora: 3 } });
    const [a, b] = [await agente(), await agente()];
    await alta(s, a, { prueba: await prueba(s, a), alta: codigoDeAlta(s) });
    const [t1, t2, t3] = [await telefono(), await telefono(), await telefono()];
    await respaldar(s, a, [t1, t2, t3]);
    const c = codigoDeAlta(s);
    const conAgentes = await alta(s, b, { prueba: await prueba(s, b), alta: c });
    expect([conAgentes.estado, conAgentes.codigo]).toEqual([429, 'cupo']);
    expect((await alta(s, t1, { agente: a.id })).estado).toBe(201);
    const conBuzones = await alta(s, t2, { agente: a.id });
    expect([conBuzones.estado, conBuzones.codigo]).toEqual([429, 'cupo']);
    await borrar(s, a);
    expect((await alta(s, a, { prueba: await prueba(s, a) })).estado).toBe(201);
    const porIp = await alta(s, t3, { agente: a.id });
    expect([porIp.estado, porIp.codigo]).toEqual([429, 'ritmo']);
    expect(Object.keys(agentesDe(s).gastadas).length).toBe(1);
    expect(agentesDe(s).agentes).not.toHaveProperty(b.id);
  });

  it('con altas.json dañado no vale ningun codigo, y se avisa una vez por hora sin decirlo', async () => {
    const s = await levantar();
    const a = await agente();
    const c = codigoDeAlta(s);
    writeFileSync(join(s.dir, 'altas.json'), `{"roto":"${c}"`);
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const intento = async () => expect((await alta(s, a, { prueba: await prueba(s, a), alta: c })).codigo).toBe('alta-cerrada');
    await intento();
    await intento();
    expect(errores).toHaveBeenCalledTimes(1);
    s.reloj.t += 3_600_000;
    await intento();
    expect(errores).toHaveBeenCalledTimes(2);
    expect(String(errores.mock.calls)).toContain('altas.json');
    expect(String(errores.mock.calls)).not.toContain(c);
  });
});
