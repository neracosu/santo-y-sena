// El modo miembro de la app contra una puerta real (puerta/src) con el agente falso de sus pruebas.
// El fetch de la app se redirige a la puerta de prueba (127.0.0.1, puerto al azar) con el Host y el Origin que usaria el navegador.
import { b64u, deB64u, hpkeNuevo, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { RP_ID } from '@santo-y-sena/nucleo/aprobacion-local';
import { abrirAlta, codigoAlta, macAlta, retoEntrada } from '@santo-y-sena/nucleo/puerta';
import { describe, expect, it } from 'vitest';
import { autenticadorNuevo, type Autenticador } from '../../nucleo/test/fijos/autenticador.js';
import { DOMINIO } from '../../puerta/test/ayuda.js';
import { IP_PC, IP_TEL, montar, numeroDe, ORIGEN, RAIZ, type Montaje } from '../../puerta/test/fijos/montaje-portal.js';
import { AlmacenMemoria } from '../src/almacen.js';
import { clasificarEnlace, textoMotivo } from '../src/logica.js';
import { Miembro, urlDelDominio } from '../src/miembro.js';
import type { Credenciales } from '../src/passkey.js';
import { Telefono } from '../src/telefono.js';

const ab = (b: Bytes) => b.slice().buffer as ArrayBuffer;
const bytes = (x: BufferSource): Bytes =>
  x instanceof ArrayBuffer ? new Uint8Array(x) : new Uint8Array(x.buffer, x.byteOffset, x.byteLength).slice();

// passkey de software SIN PRF; apunta lo que le piden para revisarlo
function credencialesFalsas(aut: Autenticador) {
  const registro = { creates: [] as CredentialCreationOptions[], gets: [] as CredentialRequestOptions[] };
  const c: Credenciales = {
    async create(op) {
      registro.creates.push(op);
      return {
        rawId: ab(aut.credId),
        response: { getPublicKey: () => ab(aut.spki), getPublicKeyAlgorithm: () => -7 },
        getClientExtensionResults: () => ({}),
      } as unknown as Credential;
    },
    async get(op) {
      registro.gets.push(op);
      const pk = op.publicKey!;
      expect(pk.rpId).toBe(RP_ID);
      expect(pk.userVerification).toBe('required');
      expect(bytes(pk.allowCredentials![0]!.id)).toEqual(aut.credId);
      const a = aut.firmar({ reto: bytes(pk.challenge) });
      return {
        rawId: ab(a.credId),
        response: { authenticatorData: ab(a.authenticatorData), clientDataJSON: ab(a.clientDataJSON), signature: ab(a.firma) },
        getClientExtensionResults: () => ({}),
      } as unknown as Credential;
    },
  };
  return { c, registro };
}

// fetch de la app hacia la puerta de prueba; `vistos` apunta cada pedido
function fetchHacia(m: Montaje, ip = IP_TEL) {
  const cliente = m.pc(ip);
  const vistos: string[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    vistos.push(`${init?.method ?? 'GET'} ${u.href}`);
    const r = await cliente.pedir(`${u.origin}${u.pathname}${u.search}`, {
      metodo: init?.method ?? 'GET',
      ...(init?.body !== undefined ? { cuerpo: String(init.body) } : {}),
      cabeceras: { origin: ORIGEN, ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    });
    return new Response(r.texto, { status: r.estado, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { f, vistos };
}

async function conPuerta() {
  const m = await montar();
  const { f, vistos } = fetchHacia(m);
  const cred = credencialesFalsas(m.miembro);
  const almacen = new AlmacenMemoria();
  const miembro = new Miembro({ almacen, credenciales: cred.c, fetch: f });
  return { m, vistos, cred, almacen, miembro, f };
}

async function altaCompleta(x: Awaited<ReturnType<typeof conPuerta>>) {
  const agente = await hpkeNuevo();
  const idInv = deB64u(b64u(new Uint8Array(16).fill(7)));
  const secreto = new Uint8Array(32).fill(9);
  const { codigo } = await x.miembro.darseDeAlta({ idInv, secreto, pkAgente: agente.publica, dominio: DOMINIO });
  x.m.agente.altaEstado = async () => 'lista';
  expect(await x.miembro.revisarAlta()).toBe('lista');
  return { codigo, agente, idInv, secreto };
}

describe('alta', () => {
  it('sella el alta para el agente, el codigo coincide con codigoAlta y la passkey no usa PRF', async () => {
    const x = await conPuerta();
    const agente = await hpkeNuevo();
    const idInv = new Uint8Array(16).fill(7);
    const secreto = new Uint8Array(32).fill(9);
    let recibido: { inv: string; enc: string; ct: string } | null = null;
    const alta = x.m.agente.alta.bind(x.m.agente);
    x.m.agente.alta = async (a) => {
      recibido = a;
      return alta(a);
    };
    expect(await x.miembro.fase()).toBe('nuevo');
    const { codigo } = await x.miembro.darseDeAlta({ idInv, secreto, pkAgente: agente.publica, dominio: DOMINIO });
    expect(codigo).toBe(codigoAlta(secreto, idInv, m_spki(x), m_cred(x)));
    expect(codigo).toMatch(/^\d{6}$/);
    expect(await x.miembro.fase()).toBe('esperando');
    // lo que llego a la puerta es solo el sello: el agente lo abre y todo coincide
    expect(recibido!.inv).toBe(b64u(idInv));
    const abierto = await abrirAlta(agente.par, idInv, deB64u(recibido!.enc), deB64u(recibido!.ct));
    expect(abierto).not.toBeNull();
    expect(abierto!.spki).toEqual(m_spki(x));
    expect(abierto!.credId).toEqual(m_cred(x));
    expect(abierto!.mac).toEqual(macAlta(secreto, idInv, m_spki(x), m_cred(x)));
    expect(abierto!.dominio).toBe(DOMINIO);
    // sin PRF: ni al crear ni nunca
    const ext = (x.cred.registro.creates[0]!.publicKey as { extensions?: unknown }).extensions;
    expect(JSON.stringify(ext ?? {})).not.toContain('prf');
    // y todo fue a la puerta, nada al relevo
    expect(x.vistos.every((v) => v.includes(`https://${DOMINIO}/__puerta/api/`))).toBe(true);
    expect(x.vistos.some((v) => v.includes('/api/buzon'))).toBe(false);
  });

  it('revisarAlta: esperando, lista (queda como miembro) y vencida (se conserva para volver a pedirla)', async () => {
    const x = await conPuerta();
    const agente = await hpkeNuevo();
    const base = { idInv: new Uint8Array(16).fill(1), secreto: new Uint8Array(32).fill(2), pkAgente: agente.publica, dominio: DOMINIO };
    await x.miembro.darseDeAlta(base);
    expect(await x.miembro.revisarAlta()).toBe('esperando');
    x.m.agente.altaEstado = async () => 'vencida';
    expect(await x.miembro.revisarAlta()).toBe('vencida');
    expect(await x.miembro.fase()).toBe('vencida');
    await x.miembro.darseDeAlta(base);
    expect(x.cred.registro.creates.length).toBe(1);
    x.m.agente.altaEstado = async () => 'lista';
    expect(await x.miembro.revisarAlta()).toBe('lista');
    expect(await x.miembro.fase()).toBe('listo');
    const g = (await x.almacen.leer<{ version: number; credId: string; dominio: string; creado: number }>('miembro'))!;
    expect(g.version).toBe(1);
    expect(g.credId).toBe(b64u(x.m.miembro.credId));
    expect(g.dominio).toBe(DOMINIO);
    expect(typeof g.creado).toBe('number');
    expect(await x.almacen.leer('miembroAlta')).toBeUndefined();
  });

  it('vencida sin confirmar: «Volver a pedir» reenvia la MISMA alta sellada, sin otra llave, y queda lista', async () => {
    const x = await conPuerta();
    const agente = await hpkeNuevo();
    const base = { idInv: new Uint8Array(16).fill(3), secreto: new Uint8Array(32).fill(4), pkAgente: agente.publica, dominio: DOMINIO };
    const recibidas: string[] = [];
    const alta = x.m.agente.alta.bind(x.m.agente);
    x.m.agente.alta = async (a) => {
      recibidas.push(JSON.stringify(a));
      return alta(a);
    };
    const { codigo } = await x.miembro.darseDeAlta(base);
    x.m.agente.altaEstado = async () => 'vencida';
    expect(await x.miembro.revisarAlta()).toBe('vencida');
    expect(await x.miembro.codigoPendiente()).toBe(codigo);
    // el secreto de la invitacion no se guarda: solo el sello para el agente
    expect(JSON.stringify(await x.almacen.leer('miembroAlta'))).not.toContain(b64u(base.secreto));
    x.m.agente.altaEstado = async () => 'esperando';
    await x.miembro.volverAPedir();
    expect(await x.miembro.fase()).toBe('esperando');
    expect(recibidas).toHaveLength(2);
    expect(recibidas[1]).toBe(recibidas[0]);
    expect(x.cred.registro.creates.length).toBe(1);
    x.m.agente.altaEstado = async () => 'lista';
    expect(await x.miembro.revisarAlta()).toBe('lista');
    expect(await x.miembro.fase()).toBe('listo');
  });

  it('la invitacion ya no sirve: texto propio del alta (no de una entrada) y reabrir el enlace no crea otra llave', async () => {
    const { TEXTO_ALTA_VENCIDA } = await import('../src/miembro.js');
    expect(TEXTO_ALTA_VENCIDA).toBe('La invitación venció sin que te confirmaran. Pide a quien te invitó una invitación nueva.');
    const x = await conPuerta();
    const agente = await hpkeNuevo();
    const base = { idInv: new Uint8Array(16).fill(5), secreto: new Uint8Array(32).fill(6), pkAgente: agente.publica, dominio: DOMINIO };
    x.m.agente.alta = async () => 'vencida';
    for (let i = 0; i < 2; i++) {
      const e = await x.miembro.darseDeAlta(base).catch((y: unknown) => y);
      expect(e).toBeInstanceOf(Error);
      expect((e as Error).message).toBe(TEXTO_ALTA_VENCIDA);
      expect((e as Error).message).not.toContain('código');
    }
    expect(x.cred.registro.creates.length).toBe(1);
    expect(await x.miembro.fase()).toBe('nuevo');
    expect(await x.miembro.codigoPendiente()).toBeNull();
    // volver a pedir una que vencio y que la puerta ya no acepta: la misma explicacion, y queda muerta
    const y = await conPuerta();
    await y.miembro.darseDeAlta(base);
    y.m.agente.altaEstado = async () => 'vencida';
    expect(await y.miembro.revisarAlta()).toBe('vencida');
    y.m.agente.alta = async () => 'vencida';
    await expect(y.miembro.volverAPedir()).rejects.toThrow(TEXTO_ALTA_VENCIDA);
    expect(await y.miembro.fase()).toBe('nuevo');
    await expect(y.miembro.darseDeAlta(base)).rejects.toThrow(TEXTO_ALTA_VENCIDA);
    expect(y.cred.registro.creates.length).toBe(1);
  });

  it('el mismo enlace otra vez mientras se espera: el mismo codigo y ninguna llave nueva', async () => {
    const x = await conPuerta();
    const agente = await hpkeNuevo();
    const base = { idInv: new Uint8Array(16).fill(8), secreto: new Uint8Array(32).fill(8), pkAgente: agente.publica, dominio: DOMINIO };
    const a = await x.miembro.darseDeAlta(base);
    const b = await x.miembro.darseDeAlta(base);
    expect(b.codigo).toBe(a.codigo);
    expect(x.cred.registro.creates.length).toBe(1);
  });

  it('rechaza entradas mal formadas sin hablar con la puerta ni crear la passkey', async () => {
    const x = await conPuerta();
    const agente = await hpkeNuevo();
    const ok = { idInv: new Uint8Array(16), secreto: new Uint8Array(32), pkAgente: agente.publica, dominio: DOMINIO };
    for (const mal of [
      { ...ok, dominio: 'Puerta.Test' }, { ...ok, dominio: 'a/b' }, { ...ok, dominio: '' }, { ...ok, idInv: new Uint8Array(15) },
      { ...ok, secreto: new Uint8Array(31) }, { ...ok, pkAgente: new Uint8Array(31) },
    ]) {
      await expect(x.miembro.darseDeAlta(mal)).rejects.toThrow();
    }
    expect(x.cred.registro.creates.length).toBe(0);
    expect(x.vistos.length).toBe(0);
  });
});

const m_spki = (x: Awaited<ReturnType<typeof conPuerta>>) => x.m.miembro.spki;
const m_cred = (x: Awaited<ReturnType<typeof conPuerta>>) => x.m.miembro.credId;

describe('enlaces', () => {
  it('desdeEnlace distingue #p=, #m= y #e=; un #m= malformado es invalido', () => {
    const idInv = b64u(new Uint8Array(16));
    const sec = b64u(new Uint8Array(32));
    const pk = b64u(new Uint8Array(32).fill(1));
    expect(clasificarEnlace(`#m=${idInv}.${sec}.${pk}.puerta.test`).tipo).toBe('miembro');
    expect(clasificarEnlace(`#p=${idInv}.${pk}.${sec}`).tipo).toBe('emparejar');
    const id = b64u(new Uint8Array(16).fill(5));
    expect(clasificarEnlace(`#e=${id}`)).toEqual({ tipo: 'entrada', idEntrada: id });
    for (const mal of ['#m=malo', `#m=${idInv}.${sec}.${pk}`, `#m=${idInv}.${sec}.${pk}.PUERTA.test`, `#m=${idInv}.${sec}.${pk}.a b`, '#e=corto', `#e=${id}x`, '#x=1', '#p=malo', '#']) {
      expect(clasificarEnlace(mal).tipo, mal).toBe('invalido');
    }
  });
});

describe('entrada con QR y numero', () => {
  it('aprobar firma el reto de retoEntrada con el numero elegido y la computadora recibe el vale', async () => {
    const x = await conPuerta();
    await altaCompleta(x);
    const pc = x.m.pc(IP_PC);
    await pc.pedir(`${RAIZ}/`);
    const idEntrada = pc.cookie(DOMINIO, '__Host-sys-espera')!;
    const p = await x.miembro.abrirEntrada(idEntrada);
    const numero = numeroDe((await pc.pedir(`${RAIZ}/`)).texto);
    expect(p.opciones).toHaveLength(3);
    expect(p.opciones).toContain(numero);
    expect(p.persona).toBeTypeOf('string');
    const res = await x.miembro.aprobar(idEntrada, p, numero);
    expect(res.url).toBeUndefined();
    // el reto que firmo la passkey es el de la spec con ese numero
    const esperado = retoEntrada({
      id: deB64u(idEntrada), credId: x.m.miembro.credId, idSistema: p.idSistema ?? '', desde: p.desde, elegido: numero, creada: p.creada, vence: p.vence,
    });
    const g = x.cred.registro.gets.at(-1)!.publicKey!;
    expect(bytes(g.challenge)).toEqual(esperado);
    expect(JSON.stringify((g as { extensions?: unknown }).extensions ?? {})).not.toContain('prf');
    expect(x.m.agente.cuenta('puerta.entrada.aprobar')).toBe(1);
    expect(x.vistos.some((v) => v.includes('/api/buzon'))).toBe(false);
  });

  it('un numero que no es una de las tres opciones no firma nada; uno equivocado vuelve con «No coincidió»', async () => {
    const x = await conPuerta();
    await altaCompleta(x);
    const pc = x.m.pc(IP_PC);
    await pc.pedir(`${RAIZ}/`);
    const idEntrada = pc.cookie(DOMINIO, '__Host-sys-espera')!;
    const p = await x.miembro.abrirEntrada(idEntrada);
    const numero = numeroDe((await pc.pedir(`${RAIZ}/`)).texto);
    const getsAntes = x.cred.registro.gets.length;
    const fuera = [10, 11, 12, 13].find((n) => !p.opciones!.includes(n))!;
    await expect(x.miembro.aprobar(idEntrada, p, fuera)).rejects.toThrow();
    await expect(x.miembro.aprobar(idEntrada, p, null)).rejects.toThrow();
    expect(x.cred.registro.gets.length).toBe(getsAntes);
    const otro = p.opciones!.find((n) => n !== numero)!;
    const err = await x.miembro.aprobar(idEntrada, p, otro).catch((e) => e);
    expect(err).toMatchObject({ motivo: 'numero' });
    expect(err.message).toBe('No coincidió. Pide otro código en la computadora.');
  });

  it('un paraTelefono sin tres opciones no se firma (modo qr)', async () => {
    const x = await conPuerta();
    await altaCompleta(x);
    const pc = x.m.pc(IP_PC);
    await pc.pedir(`${RAIZ}/`);
    const idEntrada = pc.cookie(DOMINIO, '__Host-sys-espera')!;
    const abrir = x.m.agente.entrada.abrir.bind(x.m.agente.entrada);
    x.m.agente.entrada.abrir = async (id, cred) => {
      const r = await abrir(id, cred);
      return { ...r, paraTelefono: { ...r.paraTelefono, opciones: r.paraTelefono.opciones!.slice(0, 2) } };
    };
    await expect(x.miembro.abrirEntrada(idEntrada)).rejects.toThrow();
    expect(x.cred.registro.gets.length).toBe(0);
  });

  it('un paraTelefono vencido no deja aprobar', async () => {
    const x = await conPuerta();
    await altaCompleta(x);
    const pc = x.m.pc(IP_PC);
    await pc.pedir(`${RAIZ}/`);
    const idEntrada = pc.cookie(DOMINIO, '__Host-sys-espera')!;
    const p = await x.miembro.abrirEntrada(idEntrada);
    const numero = numeroDe((await pc.pedir(`${RAIZ}/`)).texto);
    const tarde = new Miembro({ almacen: x.almacen, credenciales: x.cred.c, fetch: x.f, reloj: () => p.vence + 1 });
    const err = await tarde.aprobar(idEntrada, p, numero).catch((e) => e);
    expect(err).toMatchObject({ motivo: 'vencida' });
    expect(x.cred.registro.gets.length).toBe(0);
    expect(x.m.agente.cuenta('puerta.entrada.aprobar')).toBe(0);
  });

  it('un id de entrada mal formado se rechaza antes de hablar con la puerta', async () => {
    const x = await conPuerta();
    await altaCompleta(x);
    const n = x.vistos.length;
    await expect(x.miembro.abrirEntrada('../../x')).rejects.toThrow();
    expect(x.vistos.length).toBe(n);
  });
});

describe('entrar desde este telefono', () => {
  it('crea, abre y aprueba; devuelve una url del dominio guardado', async () => {
    const x = await conPuerta();
    await altaCompleta(x);
    const { url } = await x.miembro.entrarAqui();
    const u = new URL(url);
    expect(u.protocol).toBe('https:');
    expect(u.hostname).toBe(DOMINIO);
    expect(u.pathname).toBe('/__puerta/canjear');
    expect(x.vistos.some((v) => v.includes('/api/buzon'))).toBe(false);
    // en modo telefono el reto lleva elegido vacio
    const g = x.cred.registro.gets.at(-1)!.publicKey!;
    expect(bytes(g.challenge)).toHaveLength(32);
  });

  it('rechaza una url de otro dominio (y no firma de mas)', async () => {
    const x = await conPuerta();
    await altaCompleta(x);
    for (const mala of [
      'https://evil.example/x', `https://${DOMINIO}.evil.example/x`, `https://evil${DOMINIO}/x`, `http://${DOMINIO}/x`,
      `https://usuario@${DOMINIO}/x`, `https://${DOMINIO}:8443/x`, 'javascript:alert(1)', '/relativa', '',
    ]) {
      const f: typeof fetch = async (u, init) => {
        if (String(u).endsWith('/aprobar')) return new Response(JSON.stringify({ ok: true, url: mala }), { status: 200 });
        return x.f(u, init);
      };
      const m2 = new Miembro({ almacen: x.almacen, credenciales: x.cred.c, fetch: f });
      await expect(m2.entrarAqui(), mala).rejects.toThrow();
    }
  });

  it('urlDelDominio acepta el dominio y sus subdominios, y nada mas', () => {
    expect(urlDelDominio(`https://${DOMINIO}/a?b=1`, DOMINIO)).toBe(`https://${DOMINIO}/a?b=1`);
    expect(urlDelDominio(`https://p-abc.${DOMINIO}/`, DOMINIO)).not.toBeNull();
    expect(urlDelDominio(`https://xpuerta.test/`, DOMINIO)).toBeNull();
    expect(urlDelDominio(`https://puerta.test.otro.com/`, DOMINIO)).toBeNull();
    expect(urlDelDominio(`http://puerta.test/`, DOMINIO)).toBeNull();
    expect(urlDelDominio(`https://u:p@puerta.test/`, DOMINIO)).toBeNull();
    expect(urlDelDominio('no es url', DOMINIO)).toBeNull();
  });
});

describe('olvidar y separacion', () => {
  it('olvidar del miembro conserva el emparejamiento del dueño y al reves', async () => {
    const x = await conPuerta();
    await altaCompleta(x);
    // un emparejamiento del dueño de mentira (el relevo no responde)
    await x.almacen.guardar('tel', { version: 1, buzonTel: 'x', lecturaP256: { privateKey: null } });
    await x.almacen.guardar('estado', { desbloqueada: true });
    const tel = new Telefono({ almacen: x.almacen, credenciales: x.cred.c, fetch: (async () => { throw new Error('sin relevo'); }) as typeof fetch });
    await x.miembro.olvidar();
    expect(await x.miembro.fase()).toBe('nuevo');
    expect(await x.almacen.leer('miembro')).toBeUndefined();
    expect(await x.almacen.leer('tel')).toBeDefined();
    expect(await x.almacen.leer('estado')).toBeDefined();
    await altaCompleta(x);
    await tel.olvidar();
    expect(await x.almacen.leer('tel')).toBeUndefined();
    expect(await x.almacen.leer('estado')).toBeUndefined();
    expect(await x.almacen.leer('miembro')).toBeDefined();
    expect(await x.miembro.fase()).toBe('listo');
  });

  it('el miembro nunca toca la clave tel', async () => {
    const x = await conPuerta();
    await x.almacen.guardar('tel', { marca: 1 });
    await altaCompleta(x);
    await x.miembro.olvidar();
    expect(await x.almacen.leer('tel')).toEqual({ marca: 1 });
  });
});

describe('textos de motivos', () => {
  it('cada motivo de 13.5 tiene texto propio y uno desconocido da un texto generico sin el motivo crudo', () => {
    const motivos = ['desconocida', 'cortada', 'fuera-de-horario', 'boveda', 'sin-acceso', 'vencida', 'numero', 'firma', 'resuelta'];
    const textos = motivos.map((m) => textoMotivo(m));
    expect(new Set(textos).size).toBe(motivos.length);
    expect(textoMotivo('numero')).toBe('No coincidió. Pide otro código en la computadora.');
    const raro = textoMotivo('<img src=x onerror=alert(1)>');
    expect(raro).not.toContain('<img');
    expect(raro).toBe(textoMotivo('otro-desconocido'));
    expect(textos).not.toContain(raro);
  });
});
