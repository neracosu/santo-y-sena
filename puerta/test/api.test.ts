// La API HTTPS de la app del miembro: CORS exacto, tope de cuerpo, limite por IP, motivos fijos y alta.
import { b64u } from '@santo-y-sena/nucleo/primitivas';
import { describe, expect, it } from 'vitest';
import { DOMINIO } from './ayuda.js';
import { IP_OTRA, IP_TEL, montar, ORIGEN, RAIZ } from './fijos/montaje-portal.js';

const B22 = 'A'.repeat(22);
const ALTA = { inv: B22, enc: 'B'.repeat(43), ct: 'C'.repeat(120) };

describe('API: origen y CORS', () => {
  it('sin Origin o con otro: 403 sin cabeceras de CORS', async () => {
    const m = await montar();
    const c = m.pc(IP_TEL);
    for (const cab of [{ origin: '' }, { origin: 'https://otro.example' }, { origin: `${ORIGEN}/` }, { origin: 'http://santoysena.app' }]) {
      const hdr: Record<string, string> = { 'content-type': 'application/json' };
      if (cab.origin !== '') hdr.origin = cab.origin;
      const r = await c.pedir(`${RAIZ}/__puerta/api/entrada`, { metodo: 'POST', cuerpo: '{"modo":"telefono"}', cabeceras: hdr });
      expect(r.estado).toBe(403);
      expect(JSON.parse(r.texto)).toEqual({ ok: false, motivo: 'origen' });
      expect(r.cabeceras['access-control-allow-origin']).toBeUndefined();
    }
    const g = await c.pedir(`${RAIZ}/__puerta/api/alta/${B22}`);
    expect(g.estado).toBe(403);
    expect(m.agente.cuenta('puerta.entrada.crear')).toBe(0);
  });

  it('OPTIONS: preflight con ese origen exacto, content-type y sin credenciales', async () => {
    const m = await montar();
    const r = await m.pc(IP_TEL).pedir(`${RAIZ}/__puerta/api/entrada`, {
      metodo: 'OPTIONS', cabeceras: { origin: ORIGEN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    expect(r.estado).toBe(204);
    expect(r.cabeceras['access-control-allow-origin']).toBe(ORIGEN);
    expect(r.cabeceras['access-control-allow-headers']).toBe('content-type');
    expect(String(r.cabeceras['access-control-allow-methods'])).toContain('POST');
    expect(r.cabeceras['access-control-allow-credentials']).toBeUndefined();
    const mal = await m.pc(IP_TEL).pedir(`${RAIZ}/__puerta/api/entrada`, { metodo: 'OPTIONS', cabeceras: { origin: 'https://otro.example' } });
    expect(mal.estado).toBe(403);
  });

  it('las respuestas llevan el origen exacto, sin credenciales ni cookies', async () => {
    const m = await montar();
    const r = await m.api(m.pc(IP_TEL), 'POST', 'entrada', { modo: 'telefono' });
    expect(r.estado).toBe(200);
    expect(r.r.cabeceras['access-control-allow-origin']).toBe(ORIGEN);
    expect(r.r.cabeceras['access-control-allow-credentials']).toBeUndefined();
    expect(r.r.cabeceras['set-cookie']).toBeUndefined();
    expect(r.r.cabeceras['content-type']).toContain('application/json');
  });

  it('las rutas de la API no existen en los hosts de sistemas', async () => {
    const m = await montar();
    const c = m.pc(IP_TEL);
    const r = await c.pedir(`https://${m.hostSistema}/__puerta/api/entrada`, {
      metodo: 'POST', cuerpo: '{"modo":"telefono"}', cabeceras: { origin: ORIGEN, 'content-type': 'application/json' },
    });
    expect(r.estado).toBe(404);
    expect((await c.pedir(`https://${m.hostSistema}/__puerta/api/alta/${B22}`, { cabeceras: { origin: ORIGEN } })).estado).toBe(404);
    expect(m.agente.cuenta('puerta.entrada.crear')).toBe(0);
  });
});

describe('API: forma, tope y limite', () => {
  it('un JSON malo, un cuerpo que no es objeto y campos mal formados: 400 forma', async () => {
    const m = await montar();
    const c = m.pc(IP_TEL);
    for (const cuerpo of ['{no es json', '[1]', '"x"', 'null', '{"modo":"qr"}', '{}']) {
      const r = await m.api(c, 'POST', 'entrada', cuerpo);
      expect(r.estado).toBe(400);
      expect(r.json).toEqual({ ok: false, motivo: 'forma' });
    }
    expect((await m.api(c, 'POST', 'alta', { inv: 'corto', enc: 'x', ct: 'y' })).json).toEqual({ ok: false, motivo: 'forma' });
    expect((await m.api(c, 'GET', 'alta/corto')).json).toEqual({ ok: false, motivo: 'forma' });
    expect(m.agente.cuenta('puerta.entrada.crear')).toBe(0);
    const id = (await m.api(c, 'POST', 'entrada', { modo: 'telefono' })).json.id as string;
    expect((await m.api(c, 'POST', `entrada/${id}/abrir`, { credId: 'con espacios' })).json).toEqual({ ok: false, motivo: 'forma' });
    expect((await m.api(c, 'POST', `entrada/${id}/aprobar`, { asercion: {}, elegido: 5 })).json).toEqual({ ok: false, motivo: 'forma' });
    expect(m.agente.cuenta('puerta.entrada.abrir')).toBe(0);
  });

  it('un cuerpo de 9 KiB: 413; de 8 KiB justos pasa a la validacion', async () => {
    const m = await montar();
    const c = m.pc(IP_TEL);
    const grande = JSON.stringify({ modo: 'telefono', relleno: 'x'.repeat(9 * 1024) });
    const r = await m.api(c, 'POST', 'entrada', grande);
    expect(r.estado).toBe(413);
    expect(r.json.ok).toBe(false);
    const justo = JSON.stringify({ modo: 'telefono', r: 'x'.repeat(8 * 1024 - 30) });
    expect(Buffer.byteLength(justo)).toBeLessThanOrEqual(8192);
    expect((await m.api(m.pc(IP_OTRA), 'POST', 'entrada', justo)).estado).toBe(200);
  });

  it('el pedido 21 en un minuto es 429; pasado el minuto vuelve a servir', async () => {
    const m = await montar();
    const c = m.pc(IP_TEL);
    for (let i = 0; i < 20; i++) expect((await m.api(c, 'GET', `alta/${B22}`)).estado).toBe(200);
    const r = await m.api(c, 'GET', `alta/${B22}`);
    expect(r.estado).toBe(429);
    expect(r.json).toEqual({ ok: false, motivo: 'limite' });
    expect(r.r.cabeceras['access-control-allow-origin']).toBe(ORIGEN);
    // otra IP no cuenta
    expect((await m.api(m.pc(IP_OTRA), 'GET', `alta/${B22}`)).estado).toBe(200);
    m.reloj.t += 61_000;
    expect((await m.api(c, 'GET', `alta/${B22}`)).estado).toBe(200);
  });

  it('un pedido de otro origen no gasta el limite de la app', async () => {
    const m = await montar();
    const c = m.pc(IP_TEL);
    for (let i = 0; i < 30; i++) await c.pedir(`${RAIZ}/__puerta/api/alta/${B22}`, { cabeceras: { origin: 'https://x.example' } });
    expect((await m.api(c, 'GET', `alta/${B22}`)).estado).toBe(200);
  });
});

describe('API: entrada, motivos fijos', () => {
  it('abrir con un credId desconocido: motivo fijo del agente; entrada que la puerta no conoce: desconocida', async () => {
    const m = await montar();
    const c = m.pc(IP_TEL);
    const id = (await m.api(c, 'POST', 'entrada', { modo: 'telefono' })).json.id as string;
    const r = await m.api(c, 'POST', `entrada/${id}/abrir`, { credId: b64u(new Uint8Array(16).fill(7)) });
    expect(r.json).toEqual({ ok: false, motivo: 'desconocida' });
    const otra = await m.api(c, 'POST', `entrada/${B22}/abrir`, { credId: b64u(m.miembro.credId) });
    expect(otra.json).toEqual({ ok: false, motivo: 'desconocida' });
    expect(otra.estado).toBe(404);
  });

  it('un motivo que no es de la lista, o un texto del agente, nunca sale', async () => {
    const m = await montar();
    const c = m.pc(IP_TEL);
    m.agente.entrada.crear = async () => {
      const { ErrorAutoridad } = await import('../src/agente.js');
      throw new ErrorAutoridad('Este texto es del agente: clave=hunter2');
    };
    const r = await m.api(c, 'POST', 'entrada', { modo: 'telefono' });
    expect(r.json).toEqual({ ok: false, motivo: 'sin-autoridad' });
    expect(r.r.texto).not.toContain('hunter2');
  });

  it('aprobar con una aserción que no verifica: firma, y la entrada sigue abierta', async () => {
    const m = await montar();
    const c = m.pc(IP_TEL);
    const id = (await m.api(c, 'POST', 'entrada', { modo: 'telefono' })).json.id as string;
    await m.api(c, 'POST', `entrada/${id}/abrir`, { credId: b64u(m.miembro.credId) });
    const basura = { credId: b64u(m.miembro.credId), authenticatorData: 'AAAA', clientDataJSON: 'AAAA', firma: 'AAAA' };
    const r = await m.api(c, 'POST', `entrada/${id}/aprobar`, { asercion: basura });
    expect(r.json).toEqual({ ok: false, motivo: 'firma' });
    expect((await m.api(c, 'POST', `entrada/${id}/aprobar`, { asercion: { credId: 'x' } })).json).toEqual({ ok: false, motivo: 'forma' });
  });
});

describe('API: alta', () => {
  it('pasa {inv, enc, ct} tal cual al agente y consulta el estado', async () => {
    const m = await montar();
    const pedidos: unknown[] = [];
    const alta = m.agente.alta.bind(m.agente);
    m.agente.alta = async (x) => {
      pedidos.push(x);
      return alta(x);
    };
    const c = m.pc(IP_TEL);
    const r = await m.api(c, 'POST', 'alta', { ...ALTA, extra: 'se descarta' });
    expect(r.json).toEqual({ ok: true });
    expect(pedidos).toEqual([ALTA]);
    const e = await m.api(c, 'GET', `alta/${ALTA.inv}`);
    expect(e.json).toEqual({ ok: true, estado: 'esperando' });
    expect((await m.api(c, 'GET', `alta/${'Z'.repeat(22)}`)).json.estado).toBe('vencida');
  });

  it('con la boveda bloqueada, el motivo es boveda', async () => {
    const m = await montar();
    m.agente.abierta = false;
    const r = await m.api(m.pc(IP_TEL), 'POST', 'alta', ALTA);
    expect(r.json).toEqual({ ok: false, motivo: 'boveda' });
    expect(r.estado).toBe(503);
  });
});

describe('API: sin sincronizar con el agente', () => {
  it('pasados 90 s sin sincronizar, error fijo y el agente no recibe nada', async () => {
    const m = await montar();
    m.agente.vigentesFalla = 'invalido';
    m.reloj.t += 100_000;
    await new Promise((r) => setTimeout(r, 400));
    const antes = m.agente.cuenta('puerta.entrada.crear');
    const r = await m.api(m.pc(IP_TEL), 'POST', 'entrada', { modo: 'telefono' });
    expect(r.estado).toBe(503);
    expect(r.json).toEqual({ ok: false, motivo: 'sin-autoridad' });
    expect(m.agente.cuenta('puerta.entrada.crear')).toBe(antes);
    m.agente.vigentesFalla = 'boveda';
    await new Promise((r2) => setTimeout(r2, 300));
    const b = await m.api(m.pc(IP_OTRA), 'GET', `alta/${B22}`);
    expect(b.json).toEqual({ ok: false, motivo: 'boveda' });
    void DOMINIO;
  });
});
