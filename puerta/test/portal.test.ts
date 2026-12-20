// El portal del dominio raiz (13.5, 13.6): QR, numero, canje y lista de sistemas, con el agente falso en memoria.
// La computadora y el telefono son dos clientes con IP distinta; el telefono firma de verdad con un autenticador de
// software y el agente falso verifica la asercion.
import { b64u } from '@santo-y-sena/nucleo/primitivas';
import QRCode from 'qrcode';
import { describe, expect, it } from 'vitest';
import { CABECERAS_PAGINA } from '../src/paginas.js';
import { ENLACE_APP } from '../src/portal.js';
import { Cliente, DOMINIO } from './ayuda.js';
import { ESPERA, IP_OTRA, IP_PC, IP_TEL, montar, numeroDe, pcYQr, PASE, RAIZ, type Montaje } from './fijos/montaje-portal.js';

describe('portal: entrada qr', () => {
  it('la computadora ve el QR en linea, sin JavaScript, con la CSP de las paginas propias', async () => {
    const m = await montar();
    const pc = m.pc();
    const r = await pc.pedir(`${RAIZ}/`);
    expect(r.estado).toBe(200);
    expect(r.texto).toContain('Entrar con Santo y Seña');
    expect(r.texto).toContain('Escanea este código con la cámara de tu teléfono.');
    expect(r.texto).toMatch(/<svg[\s>]/);
    expect(r.texto).not.toMatch(/<script/i);
    expect(r.texto).toContain('http-equiv="refresh" content="2"');
    expect(r.cabeceras['content-security-policy']).toBe(CABECERAS_PAGINA['content-security-policy']);
    const cookie = [r.cabeceras['set-cookie']].flat().find((x) => x?.startsWith(ESPERA))!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).toMatch(/Max-Age=120/);
    expect(cookie).not.toMatch(/Domain/i);
    expect(m.agente.cuenta('puerta.entrada.crear')).toBe(1);
    // recargar con la cookie no crea otra
    await pc.pedir(`${RAIZ}/`);
    expect(m.agente.cuenta('puerta.entrada.crear')).toBe(1);
  });

  it('el QR codifica exactamente ENLACE_APP + el id de la entrada, y ese id es el de la cookie de espera', async () => {
    const m = await montar();
    const pc = m.pc();
    const r = await pc.pedir(`${RAIZ}/`);
    const id = pc.cookie(DOMINIO, ESPERA)!;
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const svg = /<div class="qr">([\s\S]*?)<\/div>/.exec(r.texto)![1]!;
    const opciones = { type: 'svg', margin: 2, errorCorrectionLevel: 'M' } as const;
    expect(svg).toBe(await QRCode.toString(`${ENLACE_APP}${id}`, opciones));
    // otro id u otro enlace dan otro dibujo
    expect(svg).not.toBe(await QRCode.toString(`${ENLACE_APP}${id.slice(0, -1)}${id.endsWith('A') ? 'B' : 'A'}`, opciones));
    expect(ENLACE_APP).toBe('https://app.santoysena.app/app/#e=');
    // y es la entrada que el agente creo: el telefono la abre con ese id
    const ab = await m.api(m.pc(IP_TEL), 'POST', `entrada/${id}/abrir`, { credId: b64u(m.miembro.credId) });
    expect(ab.json.ok).toBe(true);
  });

  it('recorrido completo: el numero y el pase solo los recibe la computadora con la cookie', async () => {
    const m = await montar();
    const pc = m.pc();
    const tel = m.pc(IP_TEL);
    const rival = m.pc(IP_OTRA); // conoce el idEntrada (una foto del QR reenviada), no la cookie
    const { id, para } = await pcYQr(m, pc, tel);
    expect(para.opciones).toHaveLength(3);
    expect(para.desde).toContain(IP_PC);

    // el telefono no recibe el numero en ningun campo
    const ab2 = await m.api(rival, 'POST', `entrada/${id}/abrir`, { credId: b64u(m.miembro.credId) });
    expect(ab2.json.ok).toBe(false); // el agente fija el credId una sola vez
    expect(JSON.stringify(para)).not.toContain('numero');

    const pagina = await pc.pedir(`${RAIZ}/`);
    expect(pagina.texto).toContain('Toca este número en tu teléfono');
    const numero = numeroDe(pagina.texto);
    expect(para.opciones).toContain(numero);
    expect(pagina.texto).toContain('http-equiv="refresh"');

    // el rival, con el id pero sin la cookie (o con la cookie desde otra IP), no ve numero ni canje
    for (const intruso of [rival, m.pc(IP_PC)]) {
      const v = await intruso.pedir(`${RAIZ}/`);
      expect(v.texto).not.toContain('class="numero"');
      expect(v.texto).not.toContain('Toca este número');
      expect(v.estado).toBe(200);
    }
    const conCookie = m.pc(IP_OTRA);
    const robada = await conCookie.pedir(`${RAIZ}/`, { cabeceras: { cookie: `${ESPERA}=${id}` } });
    expect(robada.texto).not.toContain('class="numero"');
    expect(robada.estado).toBe(200);

    const ok = await m.aprobar(tel, id, para, numero);
    expect(ok.json).toEqual({ ok: true });
    expect(JSON.stringify(ok.json)).not.toContain('vf');

    // ni el rival ni el que roba la cookie reciben el canje
    for (const f of [() => rival.pedir(`${RAIZ}/`), () => conCookie.pedir(`${RAIZ}/`, { cabeceras: { cookie: `${ESPERA}=${id}` } })]) {
      const v = await f();
      expect(v.estado).toBe(200);
      expect(v.cabeceras.location).toBeUndefined();
      expect(v.texto).not.toContain('canjear');
    }

    // la computadora: 302 al canje del portal, y luego su pase
    const red = await pc.pedir(`${RAIZ}/`);
    expect(red.estado).toBe(302);
    expect(String(red.cabeceras.location)).toMatch(new RegExp(`^https://${DOMINIO}/__puerta/canjear\\?vf=[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+&volver=%2F$`));
    const canje = await pc.pedir(String(red.cabeceras.location));
    expect(canje.estado).toBe(302);
    expect(pc.cookie(DOMINIO, PASE)).toBeTruthy();
    expect(pc.cookie(DOMINIO, ESPERA)).toBeUndefined();
    const lista = await pc.pedir(`${RAIZ}/`);
    expect(lista.estado).toBe(200);
    expect(lista.texto).toContain('Tus sistemas');
    expect(lista.texto).toContain('Sistema a');
    expect(lista.texto).toContain('href="/__puerta/ir?s=a"');
    expect(lista.texto).toContain('Salir');
    expect(lista.texto).not.toContain('Sistema b');
    expect(lista.texto).not.toMatch(/<script/i);
    // el pase es del portal: no vale en un host de sistema
    const hSis = await pc.pedir(`https://${m.hostSistema}/`, { cabeceras: { cookie: `${PASE}=${pc.cookie(DOMINIO, PASE)}` } });
    expect(hSis.estado).toBe(302);
    // solo la computadora (su IP) tiene el pase
    const ajeno = m.pc(IP_OTRA);
    const sin = await ajeno.pedir(`${RAIZ}/`, { cabeceras: { cookie: `${PASE}=${pc.cookie(DOMINIO, PASE)}` } });
    expect(sin.texto).not.toContain('Tus sistemas');
  });

  it('con el numero equivocado: «No coincidió el número» y la entrada no se reintenta', async () => {
    const m = await montar();
    const pc = m.pc();
    const tel = m.pc(IP_TEL);
    const { id, para } = await pcYQr(m, pc, tel);
    const numero = numeroDe((await pc.pedir(`${RAIZ}/`)).texto);
    const mal = para.opciones.find((x: number) => x !== numero) as number;
    const r1 = await m.aprobar(tel, id, para, mal);
    expect(r1.json).toEqual({ ok: false, motivo: 'numero' });
    const v = await pc.pedir(`${RAIZ}/`);
    expect(v.texto).toContain('No coincidió el número. Recarga la página y vuelve a intentar.');
    expect(v.cabeceras.location).toBeUndefined();
    // otro intento con el numero bueno: ya no
    const r2 = await m.aprobar(tel, id, para, numero);
    expect(r2.json.ok).toBe(false);
    expect(['resuelta']).toContain(r2.json.motivo);
    const otra = await pc.pedir(`${RAIZ}/`);
    expect(otra.texto).not.toContain('canjear');
    expect(pc.cookie(DOMINIO, PASE)).toBeUndefined();
    // recargar pide una entrada nueva
    expect(otra.texto).toContain('Escanea este código');
    expect(m.agente.cuenta('puerta.entrada.crear')).toBe(2);
  });

  it('una entrada vencida muestra «Este código venció»', async () => {
    const m = await montar();
    const pc = m.pc();
    await pc.pedir(`${RAIZ}/`);
    m.reloj.t += 121_000;
    await new Promise((r) => setTimeout(r, 300)); // una sincronizacion buena con el reloj nuevo
    const v = await pc.pedir(`${RAIZ}/`);
    expect(v.texto).toContain('Este código venció. Recarga la página para pedir otro.');
    const nueva = await pc.pedir(`${RAIZ}/`);
    expect(nueva.texto).toContain('Escanea este código');
  });

  it('un host de sistema sin pase manda al portal y la entrada queda atada a ese sistema', async () => {
    const m = await montar();
    const pc = m.pc();
    const tel = m.pc(IP_TEL);
    const r = await pc.pedir(`https://${m.hostSistema}/algo`);
    expect(r.estado).toBe(302);
    expect(r.cabeceras.location).toBe(`https://${DOMINIO}/?s=${encodeURIComponent(m.hostSistema)}`);
    const { id, para } = await pcYQr(m, pc, tel, `/?s=${encodeURIComponent(m.hostSistema)}`);
    expect(para.idSistema).toBe('a');
    const numero = numeroDe((await pc.pedir(`${RAIZ}/`)).texto);
    expect((await m.aprobar(tel, id, para, numero)).json).toEqual({ ok: true });
    const red = await pc.pedir(`${RAIZ}/`);
    expect(red.estado).toBe(302);
    expect(String(red.cabeceras.location)).toContain(`https://${m.hostSistema}/__puerta/canjear?vf=`);
    const canje = await pc.pedir(String(red.cabeceras.location));
    expect(canje.estado).toBe(302);
    expect(pc.cookie(m.hostSistema, PASE)).toBeTruthy();
  });
});

describe('portal: HEAD', () => {
  it('HEAD / no crea entrada en el agente ni gasta el cupo de creacion', async () => {
    const m = await montar();
    const pc = m.pc();
    for (let i = 0; i < 30; i++) expect((await pc.pedir(`${RAIZ}/`, { metodo: 'HEAD' })).estado).toBe(405);
    expect(m.agente.cuenta('puerta.entrada.crear')).toBe(0);
    expect((await pc.pedir(`${RAIZ}/`)).estado).toBe(200);
    expect(m.agente.cuenta('puerta.entrada.crear')).toBe(1);
  });
});

describe('portal: modo telefono', () => {
  it('la url da un pase de portal a quien la abre desde la misma IP y 401 desde otra', async () => {
    const m = await montar();
    const tel = m.pc(IP_TEL);
    const ent = await m.api(tel, 'POST', 'entrada', { modo: 'telefono' });
    expect(ent.json.ok).toBe(true);
    const id = ent.json.id as string;
    const ab = await m.api(tel, 'POST', `entrada/${id}/abrir`, { credId: b64u(m.miembro.credId) });
    expect(ab.json.paraTelefono.opciones).toBeNull();
    const ap = await m.aprobar(tel, id, ab.json.paraTelefono, null);
    expect(ap.json.ok).toBe(true);
    const url = ap.json.url as string;
    expect(url).toMatch(new RegExp(`^https://${DOMINIO}/__puerta/canjear\\?vf=`));
    // desde otra IP: 401 y el vale se gasto
    const otra = m.pc(IP_OTRA);
    expect((await otra.pedir(url)).estado).toBe(401);
    expect((await tel.pedir(url)).estado).toBe(401);
    // de nuevo, con un vale nuevo (otra entrada), desde la misma IP
    const e2 = (await m.api(tel, 'POST', 'entrada', { modo: 'telefono' })).json.id as string;
    const p2 = (await m.api(tel, 'POST', `entrada/${e2}/abrir`, { credId: b64u(m.miembro.credId) })).json.paraTelefono;
    const a2 = await m.aprobar(tel, e2, p2, null);
    const canje = await tel.pedir(a2.json.url);
    expect(canje.estado).toBe(302);
    expect(tel.cookie(DOMINIO, PASE)).toBeTruthy();
    const lista = await tel.pedir(`${RAIZ}/`);
    expect(lista.texto).toContain('Tus sistemas');
  });

  it('con elegido en modo telefono el agente rechaza con firma y la entrada sigue abierta', async () => {
    const m = await montar();
    const tel = m.pc(IP_TEL);
    const id = (await m.api(tel, 'POST', 'entrada', { modo: 'telefono' })).json.id as string;
    const para = (await m.api(tel, 'POST', `entrada/${id}/abrir`, { credId: b64u(m.miembro.credId) })).json.paraTelefono;
    const mal = await m.aprobar(tel, id, para, 42);
    expect(mal.json).toEqual({ ok: false, motivo: 'firma' });
    const bien = await m.aprobar(tel, id, para, null);
    expect(bien.json.ok).toBe(true);
  });
});

describe('portal: /__puerta/ir y salir', () => {
  async function conPase(m: Montaje): Promise<Cliente> {
    const pc = m.pc();
    const tel = m.pc(IP_TEL);
    const { id, para } = await pcYQr(m, pc, tel);
    const numero = numeroDe((await pc.pedir(`${RAIZ}/`)).texto);
    await m.aprobar(tel, id, para, numero);
    await pc.pedir(String((await pc.pedir(`${RAIZ}/`)).cabeceras.location));
    return pc;
  }

  it('sin pase de portal: 302 a /', async () => {
    const m = await montar();
    const r = await m.pc().pedir(`${RAIZ}/__puerta/ir?s=a`);
    expect(r.estado).toBe(302);
    expect(r.cabeceras.location).toBe('/');
    expect(m.agente.cuenta('puerta.vale')).toBe(0);
  });

  it('un sistema que la persona no tiene: 403 con pagina propia, sin pedir vale', async () => {
    const m = await montar();
    const pc = await conPase(m);
    const r = await pc.pedir(`${RAIZ}/__puerta/ir?s=b`);
    expect(r.estado).toBe(403);
    expect(r.texto).toContain('No tienes acceso a ese sistema.');
    expect(r.texto).not.toMatch(/<script/i);
    expect((await pc.pedir(`${RAIZ}/__puerta/ir?s=no-existe`)).estado).toBe(403);
    expect((await pc.pedir(`${RAIZ}/__puerta/ir`)).estado).toBe(403);
    expect(m.agente.cuenta('puerta.vale')).toBe(0);
  });

  it('un sistema suyo: 302 al canje de su host con un vale que entra', async () => {
    const m = await montar();
    const pc = await conPase(m);
    const r = await pc.pedir(`${RAIZ}/__puerta/ir?s=a`);
    expect(r.estado).toBe(302);
    expect(String(r.cabeceras.location)).toMatch(new RegExp(`^https://${m.hostSistema.replace(/\./g, '\\.')}/__puerta/canjear\\?vf=[^&]+&volver=%2F$`));
    expect(r.cabeceras['cache-control']).toBe('no-store');
    const c = await pc.pedir(String(r.cabeceras.location));
    expect(c.estado).toBe(302);
    expect(pc.cookie(m.hostSistema, PASE)).toBeTruthy();
  });

  it('si el agente rechaza el vale (persona cortada alla): 403 propio y sin vf', async () => {
    const m = await montar();
    const pc = await conPase(m);
    m.agente.cortadas.add(m.persona);
    const r = await pc.pedir(`${RAIZ}/__puerta/ir?s=a`);
    expect(r.estado).toBe(403);
    expect(r.texto).toContain('No tienes acceso a ese sistema.');
    expect(r.cabeceras.location).toBeUndefined();
    expect(r.texto).not.toContain('vf=');
  });

  it('un vf raro del agente no llega a un Location', async () => {
    const m = await montar();
    const pc = await conPase(m);
    m.agente.vale = async () => 'basura\r\nset-cookie: x=1';
    const r = await pc.pedir(`${RAIZ}/__puerta/ir?s=a`);
    expect(r.estado).toBe(503);
    expect(r.texto).toContain('No pudimos abrir ese sistema');
    expect(r.cabeceras.location).toBeUndefined();
    // un vale bien firmado pero de otro host tampoco pasa
    m.agente.vale = async (_id, idSistema, _host, ip) => m.agente.firmarVale({ host: 'otro.puerta.test', idPersona: m.persona, idSistema: idSistema ?? '', ip, tope: m.reloj.t + 1000 });
    expect((await pc.pedir(`${RAIZ}/__puerta/ir?s=a`)).estado).toBe(503);
  });

  it('Salir cierra el pase de portal', async () => {
    const m = await montar();
    const pc = await conPase(m);
    const pase = pc.cookie(DOMINIO, PASE)!;
    const r = await pc.pedir(`${RAIZ}/__puerta/salir`, { metodo: 'POST' });
    expect(r.estado).toBe(302);
    expect(pc.cookie(DOMINIO, PASE)).toBeUndefined();
    const otra = await pc.pedir(`${RAIZ}/`, { cabeceras: { cookie: `${PASE}=${pase}` } });
    expect(otra.texto).not.toContain('Tus sistemas');
    expect((await pc.pedir(`${RAIZ}/__puerta/salir`)).estado).toBe(405);
  });

  it('una persona sin sistemas ve el aviso', async () => {
    const m = await montar({ sistemas: [] });
    const pc = await conPase(m);
    const r = await pc.pedir(`${RAIZ}/`);
    expect(r.texto).toContain('Todavía no tienes sistemas. Pídeselos a quien administra.');
  });

  it('una persona cortada pierde el pase de portal', async () => {
    const m = await montar();
    const pc = await conPase(m);
    m.agente.cortar(m.persona);
    await new Promise((r) => setTimeout(r, 300));
    const r = await pc.pedir(`${RAIZ}/`);
    expect(r.texto).not.toContain('Tus sistemas');
  });
});

describe('portal: sin sincronizar con el agente', () => {
  it('pasados 90 s sin sincronizar, el portal muestra la pagina de sin autoridad y no crea entradas', async () => {
    const m = await montar();
    m.agente.vigentesFalla = 'invalido';
    m.reloj.t += 100_000;
    await new Promise((r) => setTimeout(r, 400));
    const antes = m.agente.cuenta('puerta.entrada.crear');
    const r = await m.pc().pedir(`${RAIZ}/`);
    expect(r.estado).toBe(503);
    expect(r.texto).toContain('No pudimos hablar con la bóveda');
    expect(m.agente.cuenta('puerta.entrada.crear')).toBe(antes);
  });

  it('con la boveda bloqueada, crear la entrada da la pagina de boveda cerrada', async () => {
    const m = await montar();
    m.agente.entrada.crear = async () => {
      const { ErrorAutoridad } = await import('../src/agente.js');
      throw new ErrorAutoridad('boveda');
    };
    const r = await m.pc().pedir(`${RAIZ}/`);
    expect(r.estado).toBe(503);
    expect(r.texto).toContain('La bóveda está cerrada');
  });
});
