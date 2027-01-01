// Quien envia (E) contra un S real: crear, reto solo, aprobar con el codigo, rechazos, filtrada, cancelar, vencer
// y reintentos de red. Quien recibe es un R hecho con el nucleo (ayuda-enlaces.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { b64u } from '@santo-y-sena/nucleo/primitivas';
import {
  abrirAprobadaBytes, armarArchivo, codificarRevelacion, descifrarTrozo, iniciarApertura, leerAprobacion, leerEnlace, leerSobre, planDeTrozos,
  type GuardadoEmisor, type IdentidadEmisor,
} from '@santo-y-sena/nucleo/enlaces';
import { AlmacenMemoria, type Almacen } from '../src/almacen.js';
import { Emisor, ErrorEnvio, TEXTO_APROBADA_ARCHIVO, TEXTO_APROBADA_RESPALDO, TEXTO_ESTADO, TEXTO_USADA_RESPALDO, type Avance, type Candado, type EnlaceVisto } from '../src/enlaces.js';
import { ErrorRelevo } from '../src/relevo.js';
import { PLAZO_SUBIDA_MS, TEXTO_SUBIDA_CANCELADA, TEXTO_TOPE_ARCHIVOS } from '../src/subida.js';
import { PLAZO_PETICION_MS } from '../../relevo/src/servidor.js';
import { AlmacenEspia } from './ayuda-tel.js';
import { firmada, levantarS, ORIGEN, ReceptorDePrueba, sinCifrado, T0, type S } from './ayuda-enlaces.js';

let cierres: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cierres) await c();
  cierres = [];
});

async function montar(o: { almacen?: AlmacenMemoria; fetch?: typeof fetch; s?: S } = {}) {
  const s = o.s ?? (await levantarS());
  if (!o.s) cierres.push(s.cerrar);
  const almacen = o.almacen ?? new AlmacenMemoria();
  const e = new Emisor({ almacen, base: s.base, origen: ORIGEN, reloj: () => s.reloj.t, ...(o.fetch ? { fetch: o.fetch } : {}) });
  return { s, almacen, e };
}

type Guardada = { guardado: GuardadoEmisor };
const guardadas = async (a: AlmacenMemoria) => (await a.leer<Guardada[]>('enlaces:lista')) ?? [];
const guardadoDe = async (a: AlmacenMemoria, id: string) => (await guardadas(a)).find((x) => x.guardado.id === id)?.guardado;
const identidadDe = async (a: AlmacenMemoria) => (await a.leer<IdentidadEmisor>('enlaces:identidad'))!;
const visto = async (e: Emisor, id: string): Promise<EnlaceVisto> => {
  const v = (await e.lista()).find((x) => x.id === id);
  if (!v) throw new Error('ese enlace no esta en la lista');
  return v;
};
const fallosEnS = async (s: S, a: AlmacenMemoria, id: string): Promise<number> => {
  const ik = await identidadDe(a);
  const r = await firmada(s, ik, 'GET', `/api/enlaces/emisor/${b64u(ik.publica)}`);
  const j = (await r.json()) as { invitaciones: Array<{ id: string; fallos: number }> };
  return j.invitaciones.find((i) => i.id === id)!.fallos;
};

/** Un codigo de 4 digitos que seguro no es `c`. */
const otroCodigo = (c: string): string => String((Number(c) + 1) % 10000).padStart(4, '0');

/** R pide, E manda el reto solo, R revela y E recibe la revelacion. Devuelve el codigo que R dictaria. */
async function hastaElCodigo(s: S, e: Emisor, enlace: string): Promise<{ r: ReceptorDePrueba; codigo: string }> {
  const r = new ReceptorDePrueba(s, enlace);
  expect(await r.solicitar()).toBe(201);
  await e.sincronizar();
  const codigo = await r.revelar();
  await e.sincronizar();
  return { r, codigo };
}

describe('E: identidad y creacion', () => {
  it('IK_E se crea la primera vez y queda guardada', async () => {
    const { e, almacen, s } = await montar();
    expect(await almacen.leer('enlaces:identidad')).toBeUndefined();
    const ik = await e.identidad();
    expect(ik.publica).toHaveLength(32);
    expect((await identidadDe(almacen)).publica).toEqual(ik.publica);
    const otra = new Emisor({ almacen, base: s.base, origen: ORIGEN, reloj: () => s.reloj.t });
    expect((await otra.identidad()).publica).toEqual(ik.publica);
  });

  it('crear sube el registro, guarda k_aprob y no guarda ni el secreto ni el enlace', async () => {
    const almacen = new AlmacenEspia();
    const { e, s } = await montar({ almacen });
    const secreto = 'la clave del wifi es Ñandú-42';
    const { id, enlace, vence } = await e.crear(secreto, { nota: 'para Santiago' });
    const leido = leerEnlace(enlace);
    expect(leido.id).toBe(id);
    expect(enlace.startsWith(`${ORIGEN}/i/${id}#`)).toBe(true);
    expect(vence).toBe(Math.floor(T0 / 1000) + 72 * 3600);
    expect(await sinCifrado(s, id)).toBe(false);

    const g = (await guardadoDe(almacen, id))!;
    expect(g.kAprob).toHaveLength(32);
    const escrito = almacen.escrito.join('\n');
    expect(escrito).not.toContain(b64u(leido.fragmento.kEnlace));
    expect(escrito).not.toContain(secreto);
    expect(escrito).not.toContain(enlace);
    expect(escrito).toContain('para Santiago');

    expect(await e.lista()).toEqual([
      { id, nota: 'para Santiago', creada: Math.floor(T0 / 1000), vence, estado: 'abierta', texto: 'Todavía nadie lo ha abierto', fallos: 0, viva: true, respaldos: 0, porRespaldo: false },
    ]);
  });

  it('vigencias: 24 h, 72 h por omision y 7 dias; el secreto vacio o de mas de 64 KiB no se sube', async () => {
    const { e, s } = await montar();
    const ahora = Math.floor(T0 / 1000);
    expect((await e.crear('a', { vigencia: '24h' })).vence).toBe(ahora + 86_400);
    expect((await e.crear('a', {})).vence).toBe(ahora + 259_200);
    expect((await e.crear('a', { vigencia: '7d' })).vence).toBe(ahora + 604_800);
    await expect(e.crear('', {})).rejects.toThrow('El secreto no puede estar vacío.');
    await expect(e.crear('x'.repeat(65_537), {})).rejects.toThrow('El secreto es demasiado grande (máximo 64 KiB).');
    await expect(e.crear('a', { vigencia: '30d' as never })).rejects.toThrow(ErrorEnvio);
    expect((await e.crear('ñ'.repeat(32_768), {})).id).toHaveLength(22);
    expect(await e.lista()).toHaveLength(4);
    expect(s.pushes).toEqual([]);
  });

  it('la nota se recorta y sin red no queda nada guardado', async () => {
    const sinRed: typeof fetch = async () => {
      throw new TypeError('sin red');
    };
    const { e, almacen } = await montar({ fetch: sinRed });
    await expect(e.crear('secreto', {})).rejects.toThrow(ErrorRelevo);
    expect(await guardadas(almacen)).toEqual([]);
    const b = await montar();
    const { id } = await b.e.crear('secreto', { nota: `  ${'n'.repeat(200)}  ` });
    expect((await visto(b.e, id)).nota).toBe('n'.repeat(80));
  });
});

describe('E: recorrido feliz', () => {
  it('reto solo, codigo, aprobacion, y tras el acuse E ya no tiene k_aprob ni S tiene c', async () => {
    const { e, s, almacen } = await montar();
    const secreto = 'clave-de-la-caja-fuerte';
    const { id, enlace } = await e.crear(secreto, {});
    const r = new ReceptorDePrueba(s, enlace);
    expect(await r.solicitar()).toBe(201);
    expect((await r.paso()).paso).toBe(0);

    // E ve la solicitud y manda el reto sin que nadie toque nada
    const uno = await e.sincronizar();
    expect(uno.nuevas).toEqual([id]);
    expect((await r.paso()).paso).toBe(1);
    let v = await visto(e, id);
    expect(v).toMatchObject({ estado: 'pendiente', texto: 'Ya lo abrieron: falta que lo apruebes' });
    expect(v.solicitud).toEqual({ navegador: 'Navegador desconocido', desde: T0, lista: false, filtrada: false });
    // sin la revelacion no hay nada que aprobar todavia
    await expect(e.aprobar(id, '1234')).rejects.toThrow(ErrorEnvio);
    expect((await visto(e, id)).fallos).toBe(0);

    const codigo = await r.revelar();
    const dos = await e.sincronizar();
    expect(dos.nuevas).toEqual([]);
    expect((await visto(e, id)).solicitud!.lista).toBe(true);

    await e.aprobar(id, ` ${codigo.slice(0, 2)}-${codigo.slice(2)} `);
    expect((await visto(e, id)).estado).toBe('aprobada');
    expect((await guardadoDe(almacen, id))!.kAprob).toHaveLength(32);

    expect(await r.abrir()).toBe(secreto);
    await e.sincronizar();
    v = await visto(e, id);
    expect(v).toMatchObject({ estado: 'usada', texto: 'Entregado', viva: false });
    expect(v.solicitud).toBeUndefined();
    const g = (await guardadoDe(almacen, id))!;
    expect(g.kAprob).toHaveLength(0);
    expect(g.destruida).toBe(true);
    expect(await sinCifrado(s, id)).toBe(true);
    // ya no se aprueba nada con ese enlace
    await expect(e.aprobar(id, codigo)).rejects.toThrow(ErrorEnvio);
    // y se puede quitar de la lista
    await e.quitar(id);
    expect(await e.lista()).toEqual([]);
  });

  it('la espera larga vuelve cuando alguien abre el enlace', async () => {
    const { e, s } = await montar();
    const { id, enlace } = await e.crear('x', {});
    await e.sincronizar();
    const r = new ReceptorDePrueba(s, enlace);
    const t = Date.now();
    const espera = e.sincronizar(20);
    await new Promise((ok) => setTimeout(ok, 150));
    expect(await r.solicitar()).toBe(201);
    expect((await espera).nuevas).toEqual([id]);
    expect(Date.now() - t).toBeLessThan(10_000);
    expect((await r.paso()).paso).toBe(1);
  });

  it('otro aparato con el mismo almacen sigue donde iba (el reto ya dado no cambia)', async () => {
    const { e, s, almacen } = await montar();
    const { id, enlace } = await e.crear('secreto-compartido', {});
    const r = new ReceptorDePrueba(s, enlace);
    await r.solicitar();
    await e.sincronizar();
    const codigo = await r.revelar();
    // la app se cierra y se vuelve a abrir: todo sale del almacen
    s.reloj.t += 1000;
    const e2 = new Emisor({ almacen, base: s.base, origen: ORIGEN, reloj: () => s.reloj.t });
    await e2.sincronizar();
    expect((await visto(e2, id)).solicitud!.lista).toBe(true);
    await e2.aprobar(id, codigo);
    expect(await r.abrir()).toBe('secreto-compartido');
  });
});

describe('E: codigo equivocado y quinto fallo', () => {
  it('un codigo que no coincide cuenta un fallo, R lo ve rechazado y puede empezar de nuevo', async () => {
    const { e, s, almacen } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const { r, codigo } = await hastaElCodigo(s, e, enlace);

    // formato invalido: no cuenta ni cierra
    await expect(e.aprobar(id, '12a4')).rejects.toThrow('El código debe tener 4 dígitos.');
    await expect(e.aprobar(id, '123')).rejects.toThrow('El código debe tener 4 dígitos.');
    expect((await visto(e, id)).fallos).toBe(0);
    expect((await r.paso()).paso).toBe(2);

    await expect(e.aprobar(id, otroCodigo(codigo))).rejects.toThrow('El código no coincide. Quedan 4 intentos.');
    expect(await r.paso()).toMatchObject({ paso: 9, motivo: 'codigo' });
    expect(await visto(e, id)).toMatchObject({ estado: 'abierta', fallos: 1, viva: true });
    expect(await fallosEnS(s, almacen, id)).toBe(1);
    // el codigo bueno de la solicitud cerrada ya no sirve
    await expect(e.aprobar(id, codigo)).rejects.toThrow(ErrorEnvio);
    expect((await visto(e, id)).fallos).toBe(1);

    // R empieza de cero y esta vez sale
    const otra = await hastaElCodigo(s, e, enlace);
    await e.aprobar(id, otra.codigo);
    expect(await otra.r.abrir()).toBe('secreto');
  });

  it('al quinto fallo E borra k_aprob y S borra c', async () => {
    const { e, s, almacen } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    for (let n = 1; n <= 5; n++) {
      const { codigo } = await hastaElCodigo(s, e, enlace);
      await expect(e.aprobar(id, otroCodigo(codigo))).rejects.toThrow(n < 5 ? 'El código no coincide.' : 'El enlace se anuló solo por demasiados códigos errados. Crea otro.');
      expect((await visto(e, id)).fallos).toBe(n);
    }
    expect(await visto(e, id)).toMatchObject({ estado: 'destruida', texto: 'Se anuló solo por demasiados códigos errados', viva: false });
    const g = (await guardadoDe(almacen, id))!;
    expect(g.kAprob).toHaveLength(0);
    expect(g.agotada).toBe(true);
    expect(await sinCifrado(s, id)).toBe(true);
    expect(await new ReceptorDePrueba(s, enlace).solicitar()).toBe(404);
  });

  it('S no acepta una revelacion que no corresponde al compromiso: E no la ve ni cuenta nada', async () => {
    const { e, s, almacen } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const r = new ReceptorDePrueba(s, enlace);
    await r.solicitar();
    await e.sincronizar();
    const otra = (await iniciarApertura()).estado;
    const mala = await fetch(`${s.base}/api/enlaces/${id}/solicitud/${r.testigo}/revelacion`, { method: 'POST', body: JSON.stringify(codificarRevelacion(id, otra.publica, r.estado.nR)) });
    expect(mala.status).toBe(400);
    await e.sincronizar();
    expect(await visto(e, id)).toMatchObject({ estado: 'pendiente', fallos: 0, solicitud: { lista: false } });
    expect(await fallosEnS(s, almacen, id)).toBe(0);
    // la solicitud sigue su curso con la revelacion verdadera
    const codigo = await r.revelar();
    await e.sincronizar();
    await e.aprobar(id, codigo);
    expect(await r.abrir()).toBe('secreto');
  });

  it('si S miente y entrega una revelacion que no corresponde al compromiso, E cuenta un fallo sin preguntarle a nadie', async () => {
    // la defensa de E no depende de que S compruebe nada: aqui el estado que sirve S llega con otro pk_r
    const ajena = b64u((await iniciarApertura()).estado.publica);
    const f: typeof fetch = async (u, init) => {
      const resp = await fetch(u, init);
      if (!String(u).includes('/api/enlaces/emisor/') || resp.status !== 200) return resp;
      const j = (await resp.json()) as { invitaciones: Array<{ solicitud?: { pk_r?: string } }> };
      for (const i of j.invitaciones) if (i.solicitud?.pk_r !== undefined) i.solicitud.pk_r = ajena;
      return new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const { e, s, almacen } = await montar({ fetch: f });
    const { id, enlace } = await e.crear('secreto', {});
    const r = new ReceptorDePrueba(s, enlace);
    await r.solicitar();
    await e.sincronizar();
    await r.revelar();
    await e.sincronizar();
    expect(await r.paso()).toMatchObject({ paso: 9, motivo: 'codigo' });
    expect(await visto(e, id)).toMatchObject({ estado: 'abierta', fallos: 1 });
    expect(await fallosEnS(s, almacen, id)).toBe(1);
  });
});

describe('E: posiblemente filtrada', () => {
  it('una segunda solicitud avisa; descartar no cuenta fallo y deja empezar de nuevo', async () => {
    const { e, s, almacen } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const uno = new ReceptorDePrueba(s, enlace);
    await uno.solicitar();
    await e.sincronizar();
    const dos = new ReceptorDePrueba(s, enlace);
    expect(await dos.solicitar()).toBe(409);
    await e.sincronizar();
    const v = await visto(e, id);
    expect(v.estado).toBe('filtrada');
    expect(v.solicitud!.filtrada).toBe(true);

    await e.liberar(id);
    expect(await visto(e, id)).toMatchObject({ estado: 'abierta', fallos: 0 });
    expect(await fallosEnS(s, almacen, id)).toBe(0);
    expect(await uno.paso()).toMatchObject({ paso: 9, motivo: 'cerrada' });

    const otra = await hastaElCodigo(s, e, enlace);
    await e.aprobar(id, otra.codigo);
    expect(await otra.r.abrir()).toBe('secreto');
  });

  it('si quien recibe suelta su solicitud (recargo la pagina), E la olvida y la siguiente no sale como filtrada', async () => {
    const { e, s, almacen } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const uno = new ReceptorDePrueba(s, enlace);
    await uno.solicitar();
    await e.sincronizar();
    expect((await guardadoDe(almacen, id))!.solicitudActiva).not.toBeNull();
    const soltar = await fetch(`${s.base}/api/enlaces/${id}/solicitud/${uno.testigo}/soltar`, { method: 'POST', body: JSON.stringify({ version: 1, id }) });
    expect(soltar.status).toBe(204);
    await e.sincronizar();
    expect(await visto(e, id)).toMatchObject({ estado: 'abierta', fallos: 0 });
    expect((await guardadoDe(almacen, id))!.solicitudActiva).toBeNull();
    // la misma persona vuelve a abrir: reto nuevo, sin aviso
    const dos = new ReceptorDePrueba(s, enlace);
    expect(await dos.solicitar()).toBe(201);
    expect((await e.sincronizar()).nuevas).toEqual([id]);
    const codigo = await dos.revelar();
    await e.sincronizar();
    expect(await visto(e, id)).toMatchObject({ estado: 'pendiente', fallos: 0, solicitud: { lista: true, filtrada: false } });
    expect((await guardadoDe(almacen, id))!.posiblementeFiltrada).toBe(false);
    await e.aprobar(id, codigo);
    expect(await dos.abrir()).toBe('secreto');
  });

  it('quien recibe recarga con E fuera: sale como dos aparatos; liberar quita la marca sin gastar intentos', async () => {
    const { e, s, almacen } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const uno = new ReceptorDePrueba(s, enlace);
    await uno.solicitar();
    await e.sincronizar();
    // E no mira: la pagina suelta su solicitud y pide otra
    const soltar = await fetch(`${s.base}/api/enlaces/${id}/solicitud/${uno.testigo}/soltar`, { method: 'POST', body: JSON.stringify({ version: 1, id }) });
    expect(soltar.status).toBe(204);
    const dos = new ReceptorDePrueba(s, enlace);
    expect(await dos.solicitar()).toBe(201);
    await e.sincronizar();
    expect(await visto(e, id)).toMatchObject({ estado: 'filtrada', fallos: 0, solicitud: { lista: false, filtrada: true } });

    await e.liberar(id);
    expect(await visto(e, id)).toMatchObject({ estado: 'abierta', fallos: 0 });
    expect((await guardadoDe(almacen, id))!.posiblementeFiltrada).toBe(false);
    expect(await fallosEnS(s, almacen, id)).toBe(0);
    expect(await dos.paso()).toMatchObject({ paso: 9, motivo: 'cerrada' });

    const otra = await hastaElCodigo(s, e, enlace);
    expect(await visto(e, id)).toMatchObject({ estado: 'pendiente', fallos: 0, solicitud: { lista: true, filtrada: false } });
    await e.aprobar(id, otra.codigo);
    expect(await otra.r.abrir()).toBe('secreto');
  });

  it('si S cambia la solicitud por otra, E no le da reto a la nueva y avisa', async () => {
    const { e, s, almacen } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const uno = new ReceptorDePrueba(s, enlace);
    await uno.solicitar();
    await e.sincronizar();
    // a espaldas de E: S suelta la solicitud y acepta otra
    const ik = await identidadDe(almacen);
    expect((await firmada(s, ik, 'POST', `/api/enlaces/${id}/liberar`, { version: 1, id })).status).toBe(204);
    const dos = new ReceptorDePrueba(s, enlace);
    expect(await dos.solicitar()).toBe(201);
    const r = await e.sincronizar();
    expect(r.nuevas).toEqual([]);
    expect((await dos.paso()).paso).toBe(0);
    expect((await visto(e, id)).estado).toBe('filtrada');
    expect((await guardadoDe(almacen, id))!.posiblementeFiltrada).toBe(true);
    // con el aviso puesto, que la solicitud desaparezca de S no lo quita: solo la persona lo descarta
    const soltar = await fetch(`${s.base}/api/enlaces/${id}/solicitud/${dos.testigo}/soltar`, { method: 'POST', body: JSON.stringify({ version: 1, id }) });
    expect(soltar.status).toBe(204);
    await e.sincronizar();
    expect((await visto(e, id)).estado).toBe('filtrada');
    expect((await guardadoDe(almacen, id))!.posiblementeFiltrada).toBe(true);
    // al descartar, la proxima solicitud se atiende normal
    await e.liberar(id);
    expect(await dos.paso()).toMatchObject({ paso: 9 });
    const otra = await hastaElCodigo(s, e, enlace);
    await e.aprobar(id, otra.codigo);
    expect(await otra.r.abrir()).toBe('secreto');
  });
});

describe('E: rechazo manual, cancelacion y vencimiento', () => {
  it('rechazar cuenta un fallo y R lo ve', async () => {
    const { e, s, almacen } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    // sin solicitud no hay nada que rechazar (y no cuenta)
    await expect(e.rechazar(id)).rejects.toThrow(ErrorEnvio);
    expect((await visto(e, id)).fallos).toBe(0);
    const { r } = await hastaElCodigo(s, e, enlace);
    await e.rechazar(id);
    expect(await r.paso()).toMatchObject({ paso: 9, motivo: 'rechazado-por-emisor' });
    expect(await visto(e, id)).toMatchObject({ estado: 'abierta', fallos: 1 });
    expect(await fallosEnS(s, almacen, id)).toBe(1);
  });

  it('cancelar borra todo en S y k_aprob en E', async () => {
    const { e, s, almacen } = await montar();
    const { id, enlace } = await e.crear('secreto', {});
    const otro = await e.crear('otro', {});
    const g = (await guardadoDe(almacen, id))!;
    await e.cancelar(id);
    expect(g.kAprob).toHaveLength(0);
    expect((await e.lista()).map((x) => x.id)).toEqual([otro.id]);
    expect(await sinCifrado(s, id)).toBe(true);
    expect(await new ReceptorDePrueba(s, enlace).solicitar()).toBe(404);
    expect(await sinCifrado(s, otro.id)).toBe(false);
  });

  it('cancelar sin red borra k_aprob ya y termina con S en la siguiente sincronizacion', async () => {
    let cortar = false;
    const f: typeof fetch = async (u, init) => {
      if (cortar && init?.method === 'DELETE') throw new TypeError('sin red');
      return fetch(u, init);
    };
    const { e, s, almacen } = await montar({ fetch: f });
    const { id } = await e.crear('secreto', {});
    const g = (await guardadoDe(almacen, id))!;
    cortar = true;
    await expect(e.cancelar(id)).rejects.toThrow(ErrorRelevo);
    expect(g.kAprob).toHaveLength(0);
    expect((await visto(e, id)).estado).toBe('cancelando');
    expect(await sinCifrado(s, id)).toBe(false);
    cortar = false;
    await e.sincronizar();
    expect(await e.lista()).toEqual([]);
    expect(await sinCifrado(s, id)).toBe(true);
  });

  it('pasado vence, E borra k_aprob y lo muestra vencido', async () => {
    const { e, s, almacen } = await montar();
    const { id, enlace } = await e.crear('secreto', { vigencia: '24h' });
    const { codigo } = await hastaElCodigo(s, e, enlace);
    s.reloj.t += 86_400_000;
    await e.sincronizar();
    expect(await visto(e, id)).toMatchObject({ estado: 'vencida', texto: 'Venció sin abrirse', viva: false });
    expect((await guardadoDe(almacen, id))!.kAprob).toHaveLength(0);
    await expect(e.aprobar(id, codigo)).rejects.toThrow(ErrorEnvio);
  });

  it('vencido sin red: lista() ya lo da por vencido y aprobar no entrega nada', async () => {
    const { e, s, almacen } = await montar();
    const { id, enlace } = await e.crear('secreto', { vigencia: '24h' });
    const { codigo, r } = await hastaElCodigo(s, e, enlace);
    s.reloj.t += 86_400_000;
    expect((await visto(e, id)).estado).toBe('vencida');
    await expect(e.aprobar(id, codigo)).rejects.toThrow(ErrorEnvio);
    expect((await guardadoDe(almacen, id))!.kAprob).toHaveLength(0);
    expect((await r.paso()).http).toBe(404);
  });
});

describe('E: reintentos de red sin efectos dobles', () => {
  /** fetch que deja pasar la peticion a S pero pierde la respuesta de las rutas que terminan en `sufijo`, `veces` veces. */
  function perdiendoRespuestas(sufijo: string, veces: number): { f: typeof fetch; perdidas: () => number } {
    let n = 0;
    return {
      perdidas: () => n,
      f: async (u, init) => {
        const r = await fetch(u, init);
        if (String(u).endsWith(sufijo) && n < veces) {
          n++;
          throw new TypeError('se corto');
        }
        return r;
      },
    };
  }

  it('el reto cuya respuesta se pierde se repite igual', async () => {
    const red = perdiendoRespuestas('/reto', 1);
    const { e, s } = await montar({ fetch: red.f });
    const { id, enlace } = await e.crear('secreto', {});
    const r = new ReceptorDePrueba(s, enlace);
    await r.solicitar();
    await expect(e.sincronizar()).rejects.toThrow(ErrorRelevo);
    expect(red.perdidas()).toBe(1);
    const antes = await r.paso();
    expect(antes.paso).toBe(1);
    await e.sincronizar();
    expect((await r.paso()).n_e).toBe(antes.n_e);
    const codigo = await r.revelar();
    await e.sincronizar();
    await e.aprobar(id, codigo);
    expect(await r.abrir()).toBe('secreto');
  });

  it('la aprobacion que no llega se vuelve a mandar tal cual', async () => {
    let cortar = false;
    const f: typeof fetch = async (u, init) => {
      if (cortar && String(u).endsWith('/aprobacion')) throw new TypeError('sin red');
      return fetch(u, init);
    };
    const { e, s } = await montar({ fetch: f });
    const { id, enlace } = await e.crear('secreto', {});
    const { r, codigo } = await hastaElCodigo(s, e, enlace);
    cortar = true;
    await expect(e.aprobar(id, codigo)).rejects.toThrow(ErrorRelevo);
    expect((await r.paso()).paso).toBe(2);
    expect((await visto(e, id)).estado).toBe('aprobada');
    cortar = false;
    await e.sincronizar();
    expect(await r.abrir()).toBe('secreto');
  });

  it('la aprobacion cuya respuesta se pierde no rompe nada al repetirla', async () => {
    const red = perdiendoRespuestas('/aprobacion', 1);
    const { e, s } = await montar({ fetch: red.f });
    const { id, enlace } = await e.crear('secreto', {});
    const { r, codigo } = await hastaElCodigo(s, e, enlace);
    await expect(e.aprobar(id, codigo)).rejects.toThrow(ErrorRelevo);
    await e.sincronizar();
    expect(await r.abrir()).toBe('secreto');
    await e.sincronizar();
    expect((await visto(e, id)).estado).toBe('usada');
  });

  it('el rechazo que no llega se manda despues, una sola vez', async () => {
    let cortar = false;
    const f: typeof fetch = async (u, init) => {
      if (cortar && String(u).endsWith('/rechazo')) throw new TypeError('sin red');
      return fetch(u, init);
    };
    const { e, s, almacen } = await montar({ fetch: f });
    const { id, enlace } = await e.crear('secreto', {});
    const { r, codigo } = await hastaElCodigo(s, e, enlace);
    cortar = true;
    await expect(e.aprobar(id, otroCodigo(codigo))).rejects.toThrow('El código no coincide.');
    expect((await visto(e, id)).fallos).toBe(1);
    expect((await r.paso()).paso).toBe(2);
    cortar = false;
    await e.sincronizar();
    expect(await r.paso()).toMatchObject({ paso: 9, motivo: 'codigo' });
    await e.sincronizar();
    expect(await fallosEnS(s, almacen, id)).toBe(1);
    expect((await visto(e, id)).fallos).toBe(1);
  });

  it('el quinto fallo sin red: k_aprob se borra ya, y S se entera (y borra c) en la siguiente sincronizacion', async () => {
    let cortar = false;
    const f: typeof fetch = async (u, init) => {
      if (cortar && String(u).endsWith('/rechazo')) throw new TypeError('sin red');
      return fetch(u, init);
    };
    const { e, s, almacen } = await montar({ fetch: f });
    const { id, enlace } = await e.crear('secreto', {});
    let ultimo!: ReceptorDePrueba;
    for (let n = 1; n <= 5; n++) {
      const { r, codigo } = await hastaElCodigo(s, e, enlace);
      ultimo = r;
      cortar = n === 5;
      await expect(e.aprobar(id, otroCodigo(codigo))).rejects.toThrow(n < 5 ? 'El código no coincide.' : 'El enlace se anuló solo');
    }
    expect((await guardadoDe(almacen, id))!.kAprob).toHaveLength(0);
    expect((await visto(e, id)).estado).toBe('destruida');
    expect(await sinCifrado(s, id)).toBe(false);
    expect(await e.hayVivos()).toBe(true);
    cortar = false;
    await e.sincronizar();
    expect(await ultimo.paso()).toMatchObject({ paso: 9, motivo: 'codigo' });
    expect(await sinCifrado(s, id)).toBe(true);
    expect(await e.hayVivos()).toBe(false);
  });

  it('el rechazo cuya respuesta se pierde no rechaza la solicitud siguiente', async () => {
    const red = perdiendoRespuestas('/rechazo', 1);
    const { e, s, almacen } = await montar({ fetch: red.f });
    const { id, enlace } = await e.crear('secreto', {});
    const { codigo } = await hastaElCodigo(s, e, enlace);
    await expect(e.aprobar(id, otroCodigo(codigo))).rejects.toThrow('El código no coincide.');
    const otra = await hastaElCodigo(s, e, enlace);
    expect(await fallosEnS(s, almacen, id)).toBe(1);
    await e.aprobar(id, otra.codigo);
    expect(await otra.r.abrir()).toBe('secreto');
  });
});

describe('E: dos ventanas sobre el mismo almacen', () => {
  /** Como IndexedDB: cada lectura y cada escritura es una copia; dos ventanas no comparten objetos en memoria. */
  class AlmacenCopias extends AlmacenMemoria {
    override async leer<T>(clave: string): Promise<T | undefined> {
      return structuredClone(await super.leer<T>(clave));
    }
    override async guardar(clave: string, valor: unknown): Promise<void> {
      await super.guardar(clave, structuredClone(valor));
    }
  }
  /** Un navegador sin Web Locks. */
  const sinCandado: Candado = (_nombre, f) => f();
  /** Lo que hace `navigator.locks.request` entre las ventanas de un mismo origen: una a la vez por nombre. */
  function candadoCompartido(): Candado {
    const colas = new Map<string, Promise<unknown>>();
    return (nombre, f) => {
      const p = (colas.get(nombre) ?? Promise.resolve()).then(f, f);
      colas.set(nombre, p.catch(() => undefined));
      return p;
    };
  }
  /** Una puerta que retiene la primera llamada que cumple `cuando` hasta `abrir()` (o hasta `maxMs`). */
  function puerta(maxMs = 0) {
    let abrir!: () => void;
    let llegar!: () => void;
    const abierta = new Promise<void>((ok) => (abrir = ok));
    const detenida = new Promise<void>((ok) => (llegar = ok));
    let usada = false;
    return {
      abrir,
      detenida,
      async pasar(cuando: boolean): Promise<void> {
        if (usada || !cuando) return;
        usada = true;
        llegar();
        await (maxMs > 0 ? Promise.race([abierta, new Promise<void>((ok) => setTimeout(ok, maxMs))]) : abierta);
      },
    };
  }
  /** Dos ventanas (A y B) sobre el mismo almacen y el mismo S. `fetchA` es la red de A. */
  async function dosVentanas(o: { candado: Candado; fetchA?: typeof fetch; fetchB?: typeof fetch; almacenA?: (base: Almacen) => Almacen }) {
    const s = await levantarS();
    cierres.push(s.cerrar);
    const almacen = new AlmacenCopias();
    const comun = { base: s.base, origen: ORIGEN, reloj: () => s.reloj.t, candado: o.candado };
    const a = new Emisor({ ...comun, almacen: o.almacenA ? o.almacenA(almacen) : almacen, ...(o.fetchA ? { fetch: o.fetchA } : {}) });
    // el reloj de B va 30 s adelante: con el reloj quieto de la prueba, dos ventanas firmarian la misma peticion con
    // la misma hora y S rechazaria la segunda por repetida
    const b = new Emisor({ ...comun, reloj: () => s.reloj.t + 30_000, almacen, ...(o.fetchB ? { fetch: o.fetchB } : {}) });
    return { s, almacen, a, b };
  }

  it('sin Web Locks: una escritura atrasada de la otra ventana no baja el contador de fallos', async () => {
    const p = puerta();
    const fetchA: typeof fetch = async (u, init) => {
      await p.pasar(String(u).endsWith('/reto'));
      return fetch(u, init);
    };
    const { s, almacen, a, b } = await dosVentanas({ candado: sinCandado, fetchA });
    const { id, enlace } = await a.crear('secreto', {});
    const r = new ReceptorDePrueba(s, enlace);
    await r.solicitar();
    // A leyo la lista (0 fallos) y se queda a medias, con su reto en camino
    const deA = a.sincronizar();
    await p.detenida;
    // mientras, en B: el reto sale (el mismo n_E), llega la revelacion y la persona teclea un codigo malo
    await b.sincronizar();
    const codigo = await r.revelar();
    await b.sincronizar();
    await expect(b.aprobar(id, otroCodigo(codigo))).rejects.toThrow('El código no coincide.');
    expect((await guardadoDe(almacen, id))!.fallos).toBe(1);
    // A termina y guarda lo que tenia en la mano
    p.abrir();
    await deA;
    expect((await guardadoDe(almacen, id))!.fallos).toBe(1);
    expect((await guardadoDe(almacen, id))!.solicitudActiva).toBeNull();
    expect((await visto(a, id)).fallos).toBe(1);
    expect((await visto(b, id)).fallos).toBe(1);
    // y el tope sigue siendo 5 en total, no 5 por ventana
    for (let n = 2; n <= 5; n++) {
      const otro = await hastaElCodigo(s, n % 2 ? a : b, enlace);
      await expect((n % 2 ? b : a).sincronizar().then(() => (n % 2 ? b : a).aprobar(id, otroCodigo(otro.codigo)))).rejects.toThrow(n < 5 ? 'El código no coincide.' : 'El enlace se anuló solo');
    }
    expect((await guardadoDe(almacen, id))!.kAprob).toHaveLength(0);
    expect((await visto(a, id)).estado).toBe('destruida');
    expect((await visto(b, id)).estado).toBe('destruida');
  });

  it('sin Web Locks: un enlace cancelado en la otra ventana no resucita, ni vuelve su k_aprob', async () => {
    for (const conRed of [true, false]) {
      const p = puerta();
      const fetchA: typeof fetch = async (u, init) => {
        await p.pasar(String(u).endsWith('/reto'));
        return fetch(u, init);
      };
      // sin red en B el enlace queda «cancelando»: sigue en la lista, ya sin k_aprob
      const fetchB: typeof fetch = async (u, init) => {
        if (!conRed && init?.method === 'DELETE') throw new TypeError('sin red');
        return fetch(u, init);
      };
      const { s, almacen, a, b } = await dosVentanas({ candado: sinCandado, fetchA, fetchB });
      const { id, enlace } = await a.crear('secreto', {});
      const otro = await a.crear('otro', {});
      await new ReceptorDePrueba(s, enlace).solicitar();
      const deA = a.sincronizar();
      await p.detenida;
      expect((await guardadoDe(almacen, id))!.kAprob).toHaveLength(32);
      if (conRed) await b.cancelar(id);
      else await expect(b.cancelar(id)).rejects.toThrow(ErrorRelevo);
      // en B, ademas, se crea un enlace que A no conoce
      const nuevo = await b.crear('nuevo', {});
      p.abrir();
      await deA.catch(() => undefined);
      const quedan = await guardadas(almacen);
      if (conRed) {
        expect(quedan.map((g) => g.guardado.id).sort()).toEqual([otro.id, nuevo.id].sort());
      } else {
        expect(quedan.map((g) => g.guardado.id).sort()).toEqual([id, otro.id, nuevo.id].sort());
        expect((await guardadoDe(almacen, id))!.kAprob).toHaveLength(0);
        expect((await visto(a, id)).estado).toBe('cancelando');
      }
      expect((await guardadoDe(almacen, otro.id))!.kAprob).toHaveLength(32);
      expect((await guardadoDe(almacen, nuevo.id))!.kAprob).toHaveLength(32);
    }
  });

  it('con candado: las dos ventanas atienden la misma solicitud a la vez y sale un solo n_E', async () => {
    const candado = candadoCompartido();
    const retos: string[] = [];
    const anotar: typeof fetch = async (u, init) => {
      if (String(u).endsWith('/reto')) retos.push((JSON.parse(new TextDecoder().decode(init!.body as ArrayBuffer)) as { n_e: string }).n_e);
      return fetch(u, init);
    };
    // A se detiene justo antes de guardar su n_E: sin candado, B leeria la lista sin el y generaria otro
    const p = puerta(400);
    let dentro = false;
    const almacenA = (base: Almacen): Almacen => ({
      leer: (c) => base.leer(c),
      borrar: (c) => base.borrar(c),
      vaciar: () => base.vaciar(),
      guardar: async (c, v) => {
        await p.pasar(dentro && c === 'enlaces:lista');
        await base.guardar(c, v);
      },
    });
    const { s, almacen, a, b } = await dosVentanas({ candado, fetchA: anotar, fetchB: anotar, almacenA });
    const { id, enlace } = await a.crear('secreto', {});
    await a.sincronizar();
    await b.sincronizar();
    const r = new ReceptorDePrueba(s, enlace);
    await r.solicitar();
    dentro = true;
    const deA = a.sincronizar();
    await p.detenida;
    const deB = b.sincronizar();
    const [ra, rb] = await Promise.all([deA, deB]);
    expect([...ra.nuevas, ...rb.nuevas]).toEqual([id]);
    expect(new Set(retos).size).toBe(1);
    const enS = (await r.paso()).n_e;
    expect(b64u((await guardadoDe(almacen, id))!.solicitudActiva!.nE)).toBe(enS);
    // y el codigo que dicta quien recibe es el que cualquiera de las dos ventanas acepta
    const codigo = await r.revelar();
    await b.aprobar(id, codigo);
    expect(await r.abrir()).toBe('secreto');
  });

  it('un estado de S mas viejo que el que ya atendio la otra ventana no hace olvidar la solicitud activa', async () => {
    // B pide el estado antes de que llegue la solicitud, pero su respuesta le llega tarde
    const p = puerta();
    let retener = false;
    const fetchB: typeof fetch = async (u, init) => {
      const r = await fetch(u, init);
      await p.pasar(retener && String(u).includes('/api/enlaces/emisor/'));
      return r;
    };
    const { s, almacen, a, b } = await dosVentanas({ candado: candadoCompartido(), fetchB });
    const { id, enlace } = await a.crear('secreto', {});
    await a.sincronizar();
    await b.sincronizar();
    retener = true;
    const deB = b.sincronizar();
    await p.detenida;
    // entre tanto llega la solicitud y A la atiende
    const r = new ReceptorDePrueba(s, enlace);
    await r.solicitar();
    expect((await a.sincronizar()).nuevas).toEqual([id]);
    const nE = b64u((await guardadoDe(almacen, id))!.solicitudActiva!.nE);
    // ahora B aplica su estado viejo («abierta», sin solicitud): no debe soltar la que A acaba de recibir
    p.abrir();
    await deB;
    expect(b64u((await guardadoDe(almacen, id))!.solicitudActiva!.nE)).toBe(nE);
    const codigo = await r.revelar();
    await b.aprobar(id, codigo);
    expect(await r.abrir()).toBe('secreto');
    expect((await guardadoDe(almacen, id))!.fallos).toBe(0);
  });

  it('con candado: la espera larga de una ventana no detiene a la otra', async () => {
    const { a, b } = await dosVentanas({ candado: candadoCompartido() });
    await a.crear('uno', {});
    await a.sincronizar();
    const ctl = new AbortController();
    const espera = a.sincronizar(20, ctl.signal).catch(() => undefined);
    await new Promise((ok) => setTimeout(ok, 200));
    const t = Date.now();
    const { id } = await b.crear('dos', {});
    expect((await b.lista()).map((x) => x.id)).toContain(id);
    await b.cancelar(id);
    expect(Date.now() - t).toBeLessThan(8000);
    ctl.abort();
    await espera;
  });

  it('IK_E se crea una sola vez aunque dos ventanas la pidan a la vez', async () => {
    const { almacen, a, b } = await dosVentanas({ candado: candadoCompartido() });
    const [ia, ib] = await Promise.all([a.identidad(), b.identidad()]);
    expect(ia.publica).toEqual(ib.publica);
    expect((await identidadDe(almacen)).publica).toEqual(ia.publica);
  });
});

describe('E: lo que diga S no manda', () => {
  it('si S contesta el rechazo con un 4xx y sigue mostrando la misma solicitud, E no la vuelve a retar', async () => {
    let mentir = true;
    const retos: string[] = [];
    const f: typeof fetch = async (u, init) => {
      const url = String(u);
      if (url.endsWith('/reto')) retos.push((JSON.parse(new TextDecoder().decode(init!.body as ArrayBuffer)) as { n_e: string }).n_e);
      // un S que no aplica el rechazo: responde 409 y deja la solicitud como estaba
      if (mentir && url.endsWith('/rechazo')) return new Response(JSON.stringify({ error: 'x', codigo: 'orden' }), { status: 409 });
      return fetch(u, init);
    };
    const { e, s, almacen } = await montar({ fetch: f });
    const { id, enlace } = await e.crear('secreto', {});
    const { r, codigo } = await hastaElCodigo(s, e, enlace);
    await expect(e.aprobar(id, otroCodigo(codigo))).rejects.toThrow('El código no coincide.');
    expect(retos).toHaveLength(1);
    // S sigue con la misma solicitud (mismo C, ya revelada): E no genera otro n_E para ella ni la da por nueva
    for (let n = 0; n < 3; n++) expect((await e.sincronizar()).nuevas).toEqual([]);
    expect(retos).toHaveLength(1);
    expect((await guardadoDe(almacen, id))!.solicitudActiva).toBeNull();
    expect(await visto(e, id)).toMatchObject({ estado: 'abierta', fallos: 1 });
    expect((await r.paso()).paso).toBe(2);
    // con el codigo bueno tampoco se aprueba esa solicitud: ya fue rechazada aqui
    await expect(e.aprobar(id, codigo)).rejects.toThrow('No hay una solicitud abierta.');
    expect((await visto(e, id)).fallos).toBe(1);
    // cuando S por fin la cierra y llega otra, E la atiende normal
    mentir = false;
    const ik = await identidadDe(almacen);
    expect((await firmada(s, ik, 'POST', `/api/enlaces/${id}/rechazo`, { version: 1, id, motivo: 'codigo' })).status).toBe(200);
    await e.sincronizar();
    const otra = await hastaElCodigo(s, e, enlace);
    expect(retos).toHaveLength(2);
    expect(retos[1]).not.toBe(retos[0]);
    await e.aprobar(id, otra.codigo);
    expect(await otra.r.abrir()).toBe('secreto');
    expect((await guardadoDe(almacen, id))!.fallos).toBe(1);
  });

  it('un estado mal formado no rompe ni cambia nada', async () => {
    let basura: unknown = null;
    const f: typeof fetch = async (u, init) => {
      if (basura !== null && String(u).includes('/api/enlaces/emisor/')) return new Response(JSON.stringify(basura), { status: 200 });
      return fetch(u, init);
    };
    const { e, almacen } = await montar({ fetch: f });
    const { id } = await e.crear('secreto', {});
    for (const x of [[], { version: 1, v: 'x', invitaciones: 7 }, { version: 1, v: 3, invitaciones: [null, 5, { id }, { id, estado: 'pendiente', solicitud: { compromiso: 'corto' } }] }]) {
      basura = x;
      await e.sincronizar();
      expect((await guardadoDe(almacen, id))!.kAprob).toHaveLength(32);
      expect((await guardadoDe(almacen, id))!.solicitudActiva).toBeNull();
    }
  });

  it('el navegador que dice S se muestra recortado', async () => {
    const f: typeof fetch = async (u, init) => {
      const r = await fetch(u, init);
      if (!String(u).includes('/api/enlaces/emisor/') || r.status !== 200) return r;
      const j = (await r.json()) as { invitaciones: Array<{ solicitud?: { navegador: string } }> };
      for (const i of j.invitaciones) if (i.solicitud) i.solicitud.navegador = `Chrome\u202E en ${'A'.repeat(300)}`;
      return new Response(JSON.stringify(j), { status: 200 });
    };
    const { e, s } = await montar({ fetch: f });
    const { id, enlace } = await e.crear('secreto', {});
    await new ReceptorDePrueba(s, enlace).solicitar();
    await e.sincronizar();
    const n = (await visto(e, id)).solicitud!.navegador;
    expect(n.length).toBeLessThanOrEqual(60);
    expect(n).not.toContain('\u202E');
  });

  it('si S dice que ya no lo tiene, E lo muestra asi y conserva k_aprob hasta vencer', async () => {
    const { e, s, almacen } = await montar();
    const { id } = await e.crear('secreto', {});
    const ik = await identidadDe(almacen);
    expect((await firmada(s, ik, 'DELETE', `/api/enlaces/${id}`)).status).toBe(204);
    await e.sincronizar();
    expect(await visto(e, id)).toMatchObject({ estado: 'ausente', texto: 'Ya no existe' });
    expect((await guardadoDe(almacen, id))!.kAprob).toHaveLength(32);
    await e.cancelar(id);
    expect(await e.lista()).toEqual([]);
  });
});

describe('E: avisos push', () => {
  it('con la suscripcion puesta, S avisa cuando alguien abre el enlace', async () => {
    const { e, s } = await montar();
    expect(await e.vapid()).toBe('VAPIDPUB');
    const { enlace } = await e.crear('secreto', {});
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'p', auth: 'a' } };
    await e.activarAvisos(sub);
    await new ReceptorDePrueba(s, enlace).solicitar();
    expect(s.pushes).toEqual([{ sub, carga: '{"t":"enlace"}' }]);
  });

  it('sin enlaces no hay donde poner la suscripcion: no falla', async () => {
    const { e } = await montar();
    await expect(e.activarAvisos({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'p', auth: 'a' } })).resolves.toBeUndefined();
  });
});

describe('E: enviar con archivo', () => {
  type Peticion = { metodo: string; ruta: string; cuerpo: Buffer; cabeceras: Record<string, string> };
  type Antes = (p: Peticion, senal: AbortSignal | null | undefined) => Response | undefined | void | Promise<Response | undefined | void>;
  const REGISTRO = 'POST /api/enlaces';

  /** Un fetch que anota lo que E manda y deja que `antes` falle o conteste en lugar de S. */
  function espia(antes?: Antes) {
    const vistas: Peticion[] = [];
    const f: typeof fetch = async (u, init) => {
      const cuerpo = init?.body instanceof ArrayBuffer ? Buffer.from(init.body) : Buffer.alloc(0);
      const p = { metodo: init?.method ?? 'GET', ruta: new URL(String(u)).pathname, cuerpo, cabeceras: { ...(init?.headers as Record<string, string>) } };
      vistas.push(p);
      return (await antes?.(p, init?.signal)) ?? fetch(u, init);
    };
    const de = (metodo: string, fin: RegExp) => vistas.filter((p) => p.metodo === metodo && fin.test(p.ruta));
    return { f, vistas, de, trozos: () => de('PUT', /\/archivo\/\d+$/).map((p) => Number(p.ruta.split('/').pop())) };
  }
  const sinRed = (): never => {
    throw new TypeError('sin red');
  };
  const contesta = (estado: number, cuerpo: object): Response => new Response(JSON.stringify(cuerpo), { status: estado });
  const esTrozo = (p: Peticion, n?: number): boolean => p.metodo === 'PUT' && (n === undefined ? /\/archivo\/\d+$/.test(p.ruta) : p.ruta.endsWith(`/archivo/${n}`));

  async function montarA(antes?: Antes, o: { almacen?: AlmacenMemoria; s?: S; plazoSubidaMs?: number } = {}) {
    const red = espia(antes);
    const s = o.s ?? (await levantarS());
    if (!o.s) cierres.push(s.cerrar);
    const almacen = o.almacen ?? new AlmacenMemoria();
    const e = new Emisor({ almacen, base: s.base, origen: ORIGEN, reloj: () => s.reloj.t, fetch: red.f, pausaSubidaMs: 1, ...(o.plazoSubidaMs ? { plazoSubidaMs: o.plazoSubidaMs } : {}) });
    return { s, almacen, e, red };
  }

  const datosDe = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8)) & 0xff);
  const archivo = (n = 700_000, nombre = 'cotización-secreta.pdf') => ({ nombre, tipo: 'application/pdf', datos: datosDe(n) });
  const FALLO = 'No se pudo subir el archivo. Inténtalo de nuevo.';
  /** Lo que tiene S de ese emisor. */
  const enS = async (s: S, a: AlmacenMemoria): Promise<Array<{ id: string; archivo?: { completo: boolean } }>> => {
    const ik = await identidadDe(a);
    const r = await firmada(s, ik, 'GET', `/api/enlaces/emisor/${b64u(ik.publica)}`);
    return ((await r.json()) as { invitaciones: Array<{ id: string }> }).invitaciones;
  };

  it('sube los trozos en orden, avisa el avance y devuelve un enlace que abre el archivo', async () => {
    const almacen = new AlmacenEspia();
    const { e, s, red } = await montarA(undefined, { almacen });
    const a = archivo();
    const avances: Avance[] = [];
    const { id, enlace, vence } = await e.crearConArchivo(a, { nota: 'para Ana', mensaje: 'léelo hoy', vigencia: '24h', alAvanzar: (x) => avances.push(x) });
    expect(avances).toEqual([0, 1, 2, 3, 4].map((hechos) => ({ hechos, total: 4 })));
    expect(red.trozos()).toEqual([0, 1, 2, 3]);
    expect(vence).toBe(Math.floor(T0 / 1000) + 86_400);
    expect(await visto(e, id)).toMatchObject({ estado: 'abierta', nota: 'para Ana', viva: true, archivo: { nombre: a.nombre, tamano: 700_000 } });
    expect(await enS(s, almacen)).toMatchObject([{ id, archivo: { completo: true } }]);

    // S no recibio el nombre, la nota ni el contenido en claro; aqui no quedo guardado el enlace
    const enviado = Buffer.concat(red.vistas.map((p) => p.cuerpo));
    for (const claro of [Buffer.from(a.nombre), Buffer.from(a.tipo), Buffer.from('léelo hoy'), Buffer.from('para Ana'), Buffer.from(a.datos.slice(0, 64)), Buffer.from(a.datos.slice(300_000, 300_064))]) {
      expect(enviado.includes(claro)).toBe(false);
      expect(enviado.includes(claro.toString('base64url'))).toBe(false);
    }
    expect(almacen.escrito.join('\n')).not.toContain(b64u(leerEnlace(enlace).fragmento.kEnlace));

    // quien recibe, de punta a punta
    const { r, codigo } = await hastaElCodigo(s, e, enlace);
    await e.aprobar(id, codigo);
    const { m } = await abrirAprobadaBytes({ registro: r.registro, fragmento: r.fragmento, estado: r.estado, entrega: leerAprobacion(await r.paso()).entrega, ahora: s.reloj.t });
    const sobre = leerSobre(m);
    expect(sobre).toMatchObject({ nombre: a.nombre, tipo: a.tipo, nota: 'léelo hoy', tamano: 700_000 });
    expect(almacen.escrito.join('\n')).not.toContain(b64u(sobre.kArchivo));
    const claros: Uint8Array[] = [];
    for (let i = 0; i < planDeTrozos(sobre.tamano).trozos; i++) {
      const t = await fetch(`${s.base}/api/enlaces/${id}/solicitud/${r.testigo}/archivo/${i}`);
      claros.push(descifrarTrozo(sobre.kArchivo, id, i, 4, new Uint8Array(await t.arrayBuffer())));
    }
    expect(Buffer.from(await armarArchivo(sobre, claros)).equals(Buffer.from(a.datos))).toBe(true);

    // aprobado y sin acuse: la descarga no termino, y se puede cancelar
    await e.sincronizar();
    expect(await visto(e, id)).toMatchObject({ estado: 'aprobada', texto: TEXTO_APROBADA_ARCHIVO, viva: true });
    await e.cancelar(id);
    expect(await e.lista()).toEqual([]);
    expect(await enS(s, almacen)).toEqual([]);
  });

  it('un enlace de texto aprobado conserva su texto, y crear uno no toca ninguna ruta de archivo', async () => {
    const { e, s, red } = await montarA();
    const { id, enlace } = await e.crear('secreto', {});
    expect(red.vistas.map((p) => `${p.metodo} ${p.ruta}`)).toEqual([REGISTRO]);
    const { codigo } = await hastaElCodigo(s, e, enlace);
    await e.aprobar(id, codigo);
    await e.sincronizar();
    const v = await visto(e, id);
    expect(v.texto).toBe('Aprobado: falta que termine de abrirse');
    expect(v).not.toHaveProperty('archivo');
    expect(red.vistas.some((p) => p.ruta.includes('archivo'))).toBe(false);
  });

  it('topeArchivo: el tope de S, el del plan, y null solo si S no ofrece archivos', async () => {
    expect(await (await montarA()).e.topeArchivo()).toEqual({ tope: 1_048_576, conPlan: false });

    const conPlan = await levantarS({
      extensiones: [{ manejar: async () => false, planArchivos: () => ({ tope: 5_242_880, cuenta: 'c', cupo: 10_485_760 }) }],
    });
    cierres.push(conPlan.cerrar);
    expect(await (await montarA(undefined, { s: conPlan })).e.topeArchivo()).toEqual({ tope: 5_242_880, conPlan: true });

    const sin = await levantarS({ archivos: false });
    cierres.push(sin.cerrar);
    const { e, red } = await montarA(undefined, { s: sin });
    expect(await e.topeArchivo()).toBeNull();
    await expect(e.crearConArchivo(archivo(), {})).rejects.toThrow(ErrorEnvio);
    expect(red.de('POST', /./)).toEqual([]);

    for (const r of [() => contesta(404, { error: 'x', codigo: 'vencida' }), () => contesta(500, {}), () => new Response('<html>', { status: 404 }), () => contesta(200, {}), sinRed]) {
      await expect((await montarA(r)).e.topeArchivo()).rejects.toThrow(ErrorRelevo);
    }
  });

  it('topeSiHay: a un S sin archivos no se le pide la ruta que no tiene (seria un 404 en cada formulario)', async () => {
    const sin = await levantarS({ archivos: false });
    cierres.push(sin.cerrar);
    const a = await montarA(undefined, { s: sin });
    expect(await a.e.topeSiHay()).toBeNull();
    expect(a.red.vistas.map((p) => `${p.metodo} ${p.ruta}`)).toEqual(['GET /api/salud']);

    const con = await montarA();
    expect(await con.e.topeSiHay()).toEqual({ tope: 1_048_576, conPlan: false });
    // si la salud no contesta algo que se entienda, decide la ruta de siempre
    const sinSalud = await montarA((p) => (p.ruta === '/api/salud' ? new Response('<html>', { status: 200 }) : undefined));
    expect(await sinSalud.e.topeSiHay()).toEqual({ tope: 1_048_576, conPlan: false });
    // ni una caida de la red al pedirla quita el boton de adjuntar
    const cortada = await montarA((p) => (p.ruta === '/api/salud' ? sinRed() : undefined));
    expect(await cortada.e.topeSiHay()).toEqual({ tope: 1_048_576, conPlan: false });
    expect(cortada.red.vistas.map((p) => p.ruta.split('/').pop())).toEqual(['salud', 'archivos']);
    await expect((await montarA(sinRed)).e.topeSiHay()).rejects.toThrow(ErrorRelevo);
  });

  it('lo que no se puede enviar se dice antes de registrar nada', async () => {
    const { e, red } = await montarA();
    await expect(e.crearConArchivo(archivo(2_097_152), {})).rejects.toThrow('El archivo es demasiado grande: el máximo es 1 MB.');
    await expect(e.crearConArchivo(archivo(2_097_152), {})).rejects.toThrow(ErrorEnvio);
    await expect(e.crearConArchivo(archivo(0), {})).rejects.toThrow(new ErrorEnvio('El archivo está vacío.'));
    await expect(e.crearConArchivo(archivo(10), { mensaje: 'ñ'.repeat(2049) })).rejects.toThrow(new ErrorEnvio('La nota es demasiado larga.'));
    await expect(e.crearConArchivo(archivo(10), { vigencia: '30d' as never })).rejects.toThrow(ErrorEnvio);
    expect(red.de('POST', /./)).toEqual([]);
    expect(await e.lista()).toEqual([]);
    // justo en el limite si pasa
    await e.crearConArchivo(archivo(10), { mensaje: 'ñ'.repeat(2048) });
    expect(await e.lista()).toHaveLength(1);
  });

  it('un nombre largo se recorta sin perder la extension y un tipo largo queda vacio', async () => {
    const { e, s } = await montarA();
    const { id, enlace } = await e.crearConArchivo({ nombre: `${'ñ'.repeat(200)}.pdf`, tipo: `x/${'y'.repeat(200)}`, datos: datosDe(10) }, {});
    expect((await visto(e, id)).archivo).toEqual({ nombre: `${'ñ'.repeat(125)}.pdf`, tamano: 10 });
    const { r, codigo } = await hastaElCodigo(s, e, enlace);
    await e.aprobar(id, codigo);
    const { m } = await abrirAprobadaBytes({ registro: r.registro, fragmento: r.fragmento, estado: r.estado, entrega: leerAprobacion(await r.paso()).entrega, ahora: s.reloj.t });
    expect(leerSobre(m)).toMatchObject({ nombre: `${'ñ'.repeat(125)}.pdf`, tipo: '' });
  });

  it('un trozo que falla dos veces se retoma sin repetir los que ya llegaron', async () => {
    let n = 0;
    const { e, red } = await montarA((p) => (esTrozo(p, 2) && n++ < 2 ? (n === 1 ? sinRed() : contesta(503, {})) : undefined));
    const avances: Avance[] = [];
    const { id } = await e.crearConArchivo(archivo(), { alAvanzar: (x) => avances.push(x) });
    expect(red.trozos()).toEqual([0, 1, 2, 2, 2, 3]);
    expect(red.de('GET', /\/archivo$/)).toHaveLength(2);
    expect(avances.map((x) => x.hechos)).toEqual([0, 1, 2, 3, 4]);
    expect((await visto(e, id)).estado).toBe('abierta');
  });

  it.each([408, 429])('un %i en un trozo, o al preguntar cuales llegaron, se retoma como un 5xx', async (estado) => {
    let trozos = 0;
    let consultas = 0;
    const { e, red } = await montarA((p) => {
      if (esTrozo(p, 2) && trozos++ === 0) return contesta(estado, {});
      if (p.metodo === 'GET' && p.ruta.endsWith('/archivo') && consultas++ === 0) return contesta(estado, {});
    });
    const { id } = await e.crearConArchivo(archivo(), {});
    expect(red.trozos()).toEqual([0, 1, 2, 2, 3]);
    expect(consultas).toBe(2);
    expect((await visto(e, id)).estado).toBe('abierta');
  });

  it('el relevo espera una peticion mas de lo que la app espera por un trozo', () => {
    expect(PLAZO_PETICION_MS).toBeGreaterThan(PLAZO_SUBIDA_MS);
  });

  it('si se pierde la respuesta del ultimo trozo, S dice que ya esta completo y no se repite', async () => {
    let perdida = false;
    const red = espia();
    const s = await levantarS();
    cierres.push(s.cerrar);
    const f: typeof fetch = async (u, init) => {
      const r = await red.f(u, init);
      if (String(u).endsWith('/archivo/3') && !perdida) {
        perdida = true;
        throw new TypeError('se corto');
      }
      return r;
    };
    const e = new Emisor({ almacen: new AlmacenMemoria(), base: s.base, origen: ORIGEN, reloj: () => s.reloj.t, fetch: f, pausaSubidaMs: 1 });
    const avances: Avance[] = [];
    await e.crearConArchivo(archivo(), { alAvanzar: (x) => avances.push(x) });
    expect(red.trozos()).toEqual([0, 1, 2, 3]);
    expect(avances.at(-1)).toEqual({ hechos: 4, total: 4 });
  });

  it('si S tiene todos los trozos pero no lo da por completo, se repite el ultimo', async () => {
    let falla = true;
    const { e, red } = await montarA((p) => {
      if (esTrozo(p, 3) && falla) return contesta(500, {});
      if (p.metodo === 'GET' && p.ruta.endsWith('/archivo') && falla) {
        falla = false;
        return contesta(200, { version: 1, id: p.ruta.split('/')[3], trozos: 4, bytes: 0, completo: false, tiene: [0, 1, 2, 3] });
      }
    });
    await e.crearConArchivo(archivo(), {});
    expect(red.trozos()).toEqual([0, 1, 2, 3, 3]);
  });

  it('las cinco rondas son por atasco: un trozo que llega las renueva', async () => {
    const fallos = new Map<string, number>();
    const { e } = await montarA((p) => {
      if (!esTrozo(p)) return;
      const n = fallos.get(p.ruta) ?? 0;
      fallos.set(p.ruta, n + 1);
      return n < 3 ? contesta(502, {}) : undefined;
    });
    await expect(e.crearConArchivo(archivo(), {})).resolves.toMatchObject({ id: expect.any(String) });
  });

  it('si la subida falla siempre, se rinde tras cinco rondas y no queda nada en S ni en la lista', async () => {
    const { e, s, almacen, red } = await montarA((p) => (esTrozo(p, 1) ? sinRed() : undefined));
    await expect(e.crearConArchivo(archivo(), {})).rejects.toThrow(new ErrorEnvio(FALLO));
    expect(red.trozos()).toEqual([0, 1, 1, 1, 1, 1, 1]);
    expect(await enS(s, almacen)).toEqual([]);
    expect(await e.lista()).toEqual([]);
  });

  it('un 4xx en un trozo no se reintenta', async () => {
    const { e, s, almacen, red } = await montarA((p) => (esTrozo(p, 1) ? contesta(404, { codigo: 'vencida' }) : undefined));
    await expect(e.crearConArchivo(archivo(), {})).rejects.toThrow(new ErrorEnvio(FALLO));
    expect(red.trozos()).toEqual([0, 1]);
    expect(await enS(s, almacen)).toEqual([]);
    expect(await e.lista()).toEqual([]);
  });

  it.each([
    [429, { error: 'x', codigo: 'limite' }, TEXTO_TOPE_ARCHIVOS],
    [507, { error: 'x', codigo: 'lleno' }, 'El servidor no tiene espacio para más archivos por ahora.'],
    [403, { error: 'Desde esta cuenta no se pueden adjuntar archivos.', codigo: 'vetado' }, 'Desde esta cuenta no se pueden adjuntar archivos.'],
    [409, { error: 'x', codigo: 'orden' }, FALLO],
    [500, {}, FALLO],
  ])('la declaracion responde %i: se explica y no queda nada', async (estado, cuerpo, texto) => {
    const { e, s, almacen, red } = await montarA((p) => (p.metodo === 'POST' && p.ruta.endsWith('/archivo') ? contesta(estado, cuerpo) : undefined));
    await expect(e.crearConArchivo(archivo(), {})).rejects.toThrow(new ErrorEnvio(texto));
    expect(red.trozos()).toEqual([]);
    expect(await enS(s, almacen)).toEqual([]);
    expect(await e.lista()).toEqual([]);
  });

  it('el tope de archivos vivos de S de verdad', async () => {
    const s = await levantarS({ topesArchivos: { vivosPorEmisor: 1_100_000 } });
    cierres.push(s.cerrar);
    const { e } = await montarA(undefined, { s });
    const uno = await e.crearConArchivo(archivo(), {});
    await expect(e.crearConArchivo(archivo(), {})).rejects.toThrow('Llegaste al tope de archivos por ahora.');
    expect((await e.lista()).map((x) => x.id)).toEqual([uno.id]);
  });

  it('abortar a media subida, tambien durante una pausa, cancela en S y lo quita de la lista', async () => {
    const ctl = new AbortController();
    const { e, s, almacen, red } = await montarA();
    const p = e.crearConArchivo(archivo(), { senal: ctl.signal, alAvanzar: (x) => x.hechos === 2 && ctl.abort() });
    await expect(p).rejects.toThrow(new ErrorEnvio(TEXTO_SUBIDA_CANCELADA));
    expect(red.trozos()).toEqual([0, 1]);
    expect(await enS(s, almacen)).toEqual([]);
    expect(await e.lista()).toEqual([]);

    // en la pausa entre rondas (de una hora): vuelve enseguida
    const otro = new AbortController();
    const lento = espia((q) => {
      if (!esTrozo(q)) return;
      setTimeout(() => otro.abort(), 50);
      return contesta(503, {});
    });
    const e2 = new Emisor({ almacen, base: s.base, origen: ORIGEN, reloj: () => s.reloj.t, fetch: lento.f, pausaSubidaMs: 3_600_000 });
    await expect(e2.crearConArchivo(archivo(), { senal: otro.signal })).rejects.toThrow(new ErrorEnvio(TEXTO_SUBIDA_CANCELADA));
    expect(await e2.lista()).toEqual([]);
    expect(await enS(s, almacen)).toEqual([]);

    // abortada de antemano, no sale ninguna peticion
    const antes = red.vistas.length;
    await expect(e.crearConArchivo(archivo(), { senal: ctl.signal })).rejects.toThrow(new ErrorEnvio(TEXTO_SUBIDA_CANCELADA));
    expect(red.vistas.length).toBe(antes);
  });

  it('abortar en el ultimo trozo no deja un enlace vivo que nadie vio', async () => {
    const ctl = new AbortController();
    const { e, s, almacen } = await montarA();
    const p = e.crearConArchivo(archivo(), { senal: ctl.signal, alAvanzar: (x) => x.hechos === 4 && ctl.abort() });
    await expect(p).rejects.toThrow(new ErrorEnvio(TEXTO_SUBIDA_CANCELADA));
    expect(await e.lista()).toEqual([]);
    expect(await enS(s, almacen)).toEqual([]);
  });

  it('cancelar desde la lista a media subida: lo dice asi y no queda nada', async () => {
    let id = '';
    let cancelado: Promise<void> | undefined;
    // el trozo 1 sale cuando la cancelacion ya termino: S lo contesta con un 404
    const { e, s, almacen, red } = await montarA((p) => {
      if (esTrozo(p, 0)) id = p.ruta.split('/')[3]!;
      if (esTrozo(p, 1)) return cancelado!.then(() => undefined);
    });
    const p = e.crearConArchivo(archivo(), { alAvanzar: (x) => { if (x.hechos === 1) cancelado = e.cancelar(id); } });
    await expect(p).rejects.toThrow(new ErrorEnvio(TEXTO_SUBIDA_CANCELADA));
    expect(red.trozos()).toEqual([0, 1]);
    expect(await e.lista()).toEqual([]);
    expect(await enS(s, almacen)).toEqual([]);
    expect(await sinCifrado(s, id)).toBe(true);
  });

  it('cancelar desde la lista con el ultimo trozo ya confirmado: el enlace no se devuelve ni revive', async () => {
    let id = '';
    let cancelado: Promise<void> | undefined;
    const { e, s, almacen, red } = await montarA((p) => {
      if (esTrozo(p, 0)) id = p.ruta.split('/')[3]!;
    });
    // la cancelacion entra en la cola antes que el paso final
    const p = e.crearConArchivo(archivo(), { alAvanzar: (x) => { if (x.hechos === 4) cancelado = e.cancelar(id); } });
    await expect(p).rejects.toThrow(new ErrorEnvio(TEXTO_SUBIDA_CANCELADA));
    await cancelado;
    expect(red.trozos()).toEqual([0, 1, 2, 3]);
    expect(await e.lista()).toEqual([]);
    expect(await enS(s, almacen)).toEqual([]);
    expect(await sinCifrado(s, id)).toBe(true);
  });

  /** Una peticion que no contesta nunca: solo termina si su senal la corta, como el fetch de verdad. */
  const colgada = (senal: AbortSignal | null | undefined): Promise<Response> =>
    new Promise((_, mal) => senal?.addEventListener('abort', () => mal(new DOMException('cortada', 'AbortError'))));

  it('abortar mientras se pregunta el tope corta la peticion y no registra nada', { timeout: 5000 }, async () => {
    const ctl = new AbortController();
    const { e, red } = await montarA((p, senal) => {
      if (!p.ruta.endsWith('/archivos')) return;
      setTimeout(() => ctl.abort(), 20);
      return colgada(senal);
    });
    await expect(e.crearConArchivo(archivo(), { senal: ctl.signal })).rejects.toThrow(new ErrorEnvio(TEXTO_SUBIDA_CANCELADA));
    expect(red.de('POST', /./)).toEqual([]);
    expect(await e.lista()).toEqual([]);
  });

  it('abortar durante el registro, aunque S ya lo haya hecho, no deja nada', { timeout: 5000 }, async () => {
    const ctl = new AbortController();
    const { e, s, almacen, red } = await montarA(async (p, senal) => {
      if (p.metodo !== 'POST' || p.ruta !== '/api/enlaces') return;
      const r = await fetch(s.base + p.ruta, { method: 'POST', headers: p.cabeceras, body: new Uint8Array(p.cuerpo) });
      expect(r.status).toBe(201);
      setTimeout(() => ctl.abort(), 20);
      return colgada(senal);
    });
    await expect(e.crearConArchivo(archivo(), { senal: ctl.signal })).rejects.toThrow(new ErrorEnvio(TEXTO_SUBIDA_CANCELADA));
    expect(red.de('POST', /\/archivo$/)).toEqual([]);
    expect(await enS(s, almacen)).toEqual([]);
    expect(await e.lista()).toEqual([]);
  });

  it('una peticion que no contesta se corta y se retoma, con senal o sin ella y sin AbortSignal.any ni timeout', { timeout: 20_000 }, async () => {
    const estaticos = AbortSignal as unknown as { any?: unknown; timeout?: unknown };
    const { any, timeout } = estaticos;
    estaticos.any = undefined;
    estaticos.timeout = undefined;
    try {
      for (const ctl of [new AbortController(), undefined]) {
        let n = 0;
        const { e, red } = await montarA((p, senal) => (esTrozo(p, 1) && n++ === 0 ? colgada(senal) : undefined), { plazoSubidaMs: 2000 });
        const pone = ctl && vi.spyOn(ctl.signal, 'addEventListener');
        const quita = ctl && vi.spyOn(ctl.signal, 'removeEventListener');
        await e.crearConArchivo(archivo(), ctl ? { senal: ctl.signal } : {});
        expect(red.trozos()).toEqual([0, 1, 1, 2, 3]);
        if (pone && quita) {
          expect(pone.mock.calls.length).toBeGreaterThan(0);
          expect(quita.mock.calls.map((c) => c[1])).toEqual(pone.mock.calls.map((c) => c[1]));
        }
      }
    } finally {
      estaticos.any = any;
      estaticos.timeout = timeout;
    }
  });

  it.each([['termina', false], ['falla', true]])('la llave del archivo y el sobre se borran de la memoria si la subida %s', async (_t, falla) => {
    const { e } = await montarA((p) => (falla && esTrozo(p, 1) ? contesta(404, {}) : undefined));
    const borrados: Array<{ b: Uint8Array; antes: Uint8Array }> = [];
    const original = Uint8Array.prototype.fill;
    const espiaFill = vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, ...a: Parameters<Uint8Array['fill']>) {
      if (a[0] === 0) borrados.push({ b: this, antes: this.slice() });
      return original.apply(this, a) as never;
    });
    try {
      const p = e.crearConArchivo(archivo(), {});
      if (falla) await expect(p).rejects.toThrow(new ErrorEnvio(FALLO));
      else await p;
    } finally {
      espiaFill.mockRestore();
    }
    const sobre = borrados.find((x) => x.antes[0] === 0xff && x.antes.length > 100 && Buffer.from(x.antes).includes('cotización-secreta.pdf'));
    expect(sobre).toBeDefined();
    const llave = borrados.find((x) => x.antes.length === 32 && Buffer.from(x.antes).equals(Buffer.from(sobre!.antes.slice(2, 34))));
    expect(llave).toBeDefined();
    for (const x of [sobre!, llave!]) expect(x.b.every((v) => v === 0)).toBe(true);
  });

  it('si tampoco se puede cancelar en S, queda como subida incompleta y se cancela despues', async () => {
    let cortada = false;
    const { e, s, almacen } = await montarA((p) => {
      if (esTrozo(p, 1)) cortada = true;
      if (cortada) sinRed();
    });
    await expect(e.crearConArchivo(archivo(), { nota: 'n' })).rejects.toThrow(new ErrorEnvio(FALLO));
    const [v] = await e.lista();
    expect(v).toMatchObject({ nota: 'n', estado: 'subiendo', texto: 'La subida no terminó', viva: true });

    // la app se abre de nuevo, con red: sigue igual tras sincronizar y solo admite cancelar
    const e2 = new Emisor({ almacen, base: s.base, origen: ORIGEN, reloj: () => s.reloj.t });
    expect((await visto(e2, v!.id)).estado).toBe('subiendo');
    await e2.sincronizar();
    expect(await visto(e2, v!.id)).toMatchObject({ estado: 'subiendo', archivo: { nombre: 'cotización-secreta.pdf', tamano: 700_000 } });
    await expect(e2.aprobar(v!.id, '1234')).rejects.toThrow(ErrorEnvio);
    await expect(e2.paraCustodia(v!.id)).rejects.toThrow(ErrorEnvio);
    await e2.cancelar(v!.id);
    expect(await e2.lista()).toEqual([]);
    expect(await enS(s, almacen)).toEqual([]);
  });

  it('mientras sube se ve como subiendo, aunque se sincronice a mitad', async () => {
    let durante = '';
    const b = await montarA();
    const otro = new Emisor({
      almacen: b.almacen, base: b.s.base, origen: ORIGEN, reloj: () => b.s.reloj.t,
      fetch: async (u, init) => {
        if (String(u).endsWith('/archivo/2')) {
          await otro.sincronizar();
          durante = (await otro.lista())[0]!.estado;
        }
        return fetch(u, init);
      },
    });
    const { id } = await otro.crearConArchivo(archivo(), {});
    expect(durante).toBe('subiendo');
    expect((await visto(otro, id)).estado).toBe('abierta');
  });
});

describe('los estados, dichos desde la persona', () => {
  it('ninguno nombra al servidor', () => {
    expect(TEXTO_ESTADO).toEqual({
      subiendo: 'La subida no terminó',
      abierta: 'Todavía nadie lo ha abierto',
      pendiente: 'Ya lo abrieron: falta que lo apruebes',
      filtrada: 'Lo abrieron dos aparatos: revísalo antes de aprobar',
      respaldo: 'Ya lo abrieron: lo está atendiendo un compañero',
      aprobada: 'Aprobado: falta que termine de abrirse',
      usada: 'Entregado',
      destruida: 'Se anuló solo por demasiados códigos errados',
      vencida: 'Venció sin abrirse',
      cancelando: 'Anulado',
      ausente: 'Ya no existe',
    });
    expect(TEXTO_APROBADA_RESPALDO).toBe('Lo aprobó un compañero: falta que termine de abrirse');
    expect(TEXTO_USADA_RESPALDO).toBe('Entregado con la aprobación de un compañero');
    expect(TEXTO_APROBADA_ARCHIVO).toBe('Aprobado: todavía lo están bajando');
  });
});
