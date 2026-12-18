// Panel del dueño (spec 13.3): el telefono administra la puerta por los buzones del relevo, con la llave de
// lectura. Aqui se abre y se verifica cada `panel`, se ejecuta su operacion y se contesta con `r-panel`; tambien
// salen de aqui los `aviso` al telefono. El agente es el unico que habla con la bóveda: la puerta solo recibe
// eventos y contesta con puerta.resultado.
import { z } from 'zod';
import { b64u, deB64u, hpkeAbrir, hpkeSellarAuth, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { bytesPanel } from '@santo-y-sena/nucleo/puerta';
import { tieneEnganosos } from '@santo-y-sena/nucleo/aprobacion-local';
import type { Entrada } from '../boveda.js';
import type { FilaAprobacion } from '../aprobaciones.js';
import { infoRelevo } from '../emparejamiento.js';
import type { Respuesta } from '../protocolo.js';
import type { ClienteRelevo, Dispositivo } from '../relevo-cliente.js';
import type { TelefonoGuardado } from '../telefonos.js';
import type { Autoridad } from './autoridad.js';
import type { ClaseAviso, ResultadoEvento, ServicioPuerta } from './socket.js';

// la PWA repite esta funcion (Task 13): vive en nucleo para que los tres paquetes usen la misma
export { bytesPanel };

/** tope del texto de un `r-panel` (13.3) */
export const TOPE_TEXTO_PANEL = 60_000;
// el relevo rechaza mensajes de mas de 65536 bytes (relevo/src/servidor.ts) y el texto sellado crece 4/3 en
// base64url: lo que cabe de verdad en un buzon es menos que los 60 000 del texto
const TOPE_MENSAJE_RELEVO = 65_536;
const SOBRE_MENSAJE = 74; // {"t":"r-panel","enc":"<43>","ct":""}
const TAG_AEAD = 16;
export const TOPE_TEXTO_EFECTIVO = Math.min(TOPE_TEXTO_PANEL, Math.floor(((TOPE_MENSAJE_RELEVO - SOBRE_MENSAJE) * 3) / 4) - TAG_AEAD - 100);
/** como maximo un aviso por (clase, persona, sistema) en este tiempo (13.3) */
export const VENTANA_AVISO_MS = 10 * 60_000;
// tope global de avisos por ventana: una puerta que se descontrola no inunda el telefono
const MAX_AVISOS_VENTANA = 30;
const MAX_EN_CURSO = 8;
export const BOVEDA_BLOQUEADA = 'La bóveda está bloqueada';
const PEDIDO_INVALIDO = 'Pedido inválido';

const vacio = new Uint8Array(0);
const dec = new TextDecoder('utf-8', { fatal: true });
const enc = new TextEncoder();

// ---- el pedido ----

const zIdPersona = z.string().regex(/^[A-Za-z0-9_-]{11}$/);
const zIdSistema = z.string().regex(/^[a-z0-9-]{1,32}$/).refine((x) => x !== 'portal');
const zInicio = z.string().max(2048).refine((x) => {
  if (!x.startsWith('https://') || /\s/.test(x) || tieneEnganosos(x)) return false;
  try {
    const u = new URL(x);
    return u.protocol === 'https:' && u.username === '' && u.password === '' && u.hostname !== '';
  } catch {
    return false;
  }
});

const zPanel = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('resumen') }),
  z.strictObject({ op: z.literal('registro'), persona: zIdPersona.optional(), sistema: zIdSistema.optional(), limite: z.number().int().min(1).max(200) }),
  z.strictObject({ op: z.literal('invitar'), nombre: z.string().min(1).max(64) }),
  z.strictObject({ op: z.literal('pedir'), tipo: z.enum(['persona', 'sistema', 'jornada']), detalle: z.record(z.string(), z.unknown()) }),
  z.strictObject({
    op: z.literal('agregar-web'),
    alias: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    inicio: zInicio,
    usuario: z.string().min(1).max(256),
    clave: z.string().min(1).max(1024),
    totp: z.string().min(1).max(256).optional(),
  }),
  z.strictObject({ op: z.literal('cortar'), idPersona: zIdPersona }),
  z.strictObject({ op: z.literal('campos'), inicio: zInicio }),
  z.strictObject({ op: z.literal('probar'), idSistema: zIdSistema }),
]);
type PedidoPanel = z.infer<typeof zPanel>;

type Resultado = { ok: true; datos: unknown } | { ok: false; mensaje: string };
const ok = (datos: unknown = {}): Resultado => ({ ok: true, datos });
const falla = (mensaje: string): Resultado => ({ ok: false, mensaje });
const deEvento = (r: ResultadoEvento): Resultado => (r.ok ? ok(r.datos) : falla(r.mensaje));
const deRespuesta = (r: Respuesta): Resultado => (r.ok ? ok() : falla(r.mensaje));

export type OpcionesPanel = {
  reloj: () => number;
  relevo: () => Promise<{ disp: Dispositivo; cliente: ClienteRelevo }>;
  telefonos: () => TelefonoGuardado[];
  /** verifica un `panel` abierto (firma, ts, contador); null si se descarta */
  verificar: (j: Record<string, unknown>) => { tel: TelefonoGuardado; ts: number; cuerpo: string } | null;
  /** el abierto/bloqueado de la boveda (revisa el bloqueo automatico) */
  abierta: () => boolean;
  autoridad: Autoridad;
  puerta: Pick<
    ServicioPuerta,
    'invitar' | 'invitaciones' | 'dominio' | 'hayEscucha' | 'salud' | 'pedirRegistro' | 'pedirCampos' | 'probar'
  >;
  /** una solicitud de 13.2 al telefono; espera la respuesta del dueño */
  solicitar: (p: { tipo: 'persona' | 'sistema' | 'jornada'; detalle: Record<string, unknown>; quien: string }) => Promise<Respuesta>;
  /** un `agregar` de una credencial web al telefono; espera la respuesta del dueño */
  agregarWeb: (entrada: Entrada, quien: string) => Promise<Respuesta>;
  anotar: (f: FilaAprobacion) => void;
};

/** `panel@<nombre del telefono>` (13.2): sin controles y dentro de los 255 bytes. */
function quienDe(tel: TelefonoGuardado): string {
  const nombre = tel.nombre.replace(/\p{C}/gu, '').trim() || 'telefono';
  let q = `panel@${nombre}`;
  while (enc.encode(q).length > 255) q = q.slice(0, -1);
  return q;
}

/** Abre el `{t:'panel', enc, ct}`; el texto en claro queda en bytes que se ponen en cero al terminar. */
async function abrirPanel(par: CryptoKeyPair, c: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const claves = Object.keys(c);
  if (claves.length !== 3 || !['t', 'enc', 'ct'].every((k) => claves.includes(k)) || c.t !== 'panel') return null;
  let e: Bytes;
  let ct: Bytes;
  try {
    if (typeof c.enc !== 'string' || typeof c.ct !== 'string' || c.enc.length > 64 || c.ct.length > 90_000) return null;
    e = deB64u(c.enc);
    ct = deB64u(c.ct);
  } catch {
    return null;
  }
  if (e.length !== 32 || ct.length < 16 || ct.length > 65536) return null;
  let pt: Bytes | undefined;
  try {
    pt = await hpkeAbrir(par, e, infoRelevo('panel'), vacio, ct);
    const j: unknown = JSON.parse(dec.decode(pt));
    return typeof j === 'object' && j !== null && !Array.isArray(j) && (j as { t?: unknown }).t === 'panel' ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    // la clave de un agregar-web viaja aqui dentro
    pt?.fill(0);
  }
}

const bytesDe = (t: string): number => enc.encode(t).length;

/**
 * El texto de un `r-panel` ok con `datos`, de a lo sumo `tope` bytes. Si no cabe y los datos son una lista de filas
 * (o un objeto con `filas`), se recortan filas del final hasta que quepa; si no, null.
 */
export function textoRespuesta(ts: number, datos: unknown, tope = TOPE_TEXTO_EFECTIVO): string | null {
  const armar = (d: unknown) => JSON.stringify({ t: 'r-panel', ts, ok: true, datos: d });
  const completo = armar(datos);
  if (bytesDe(completo) <= tope) return completo;
  const objeto = typeof datos === 'object' && datos !== null && !Array.isArray(datos) ? (datos as Record<string, unknown>) : null;
  const filas = Array.isArray(datos) ? datos : objeto && Array.isArray(objeto.filas) ? (objeto.filas as unknown[]) : null;
  if (!filas) return null;
  const con = (k: number) => armar(Array.isArray(datos) ? filas.slice(0, k) : { ...objeto, filas: filas.slice(0, k) });
  let lo = 0;
  let hi = filas.length - 1;
  while (lo < hi) {
    const m = Math.ceil((lo + hi) / 2);
    if (bytesDe(con(m)) <= tope) lo = m;
    else hi = m - 1;
  }
  const t = con(lo);
  return bytesDe(t) <= tope ? t : null;
}

export class Panel {
  private enCurso = 0;
  private readonly avisados = new Map<string, number>();
  private avisosVentana: number[] = [];

  constructor(private readonly o: OpcionesPanel) {}

  // ---- teléfono -> agente ----

  /** Un `{t:'panel', enc, ct}` del buzon del agente. Lo que no verifica se descarta sin responder. */
  async recibir(c: Record<string, unknown>): Promise<void> {
    const { disp } = await this.o.relevo();
    const j = await abrirPanel(disp.parAgente, c);
    if (!j) {
      this.o.anotar({ uso: 'panel-invalido', alias: '-', destino: '-', origen: 'tel', resultado: 'rechazado' });
      return;
    }
    const v = this.o.verificar(j);
    if (!v) return;
    // las operaciones que esperan al dueño o a la puerta no frenan el buzon
    if (this.enCurso >= MAX_EN_CURSO) {
      await this.responder(v.tel, v.ts, falla('Hay demasiadas operaciones en curso; intenta de nuevo en un momento.'));
      return;
    }
    this.enCurso++;
    void this.ejecutar(v.tel, v.ts, v.cuerpo).finally(() => {
      this.enCurso--;
    });
  }

  private async ejecutar(tel: TelefonoGuardado, ts: number, cuerpo: string): Promise<void> {
    let res: Resultado;
    let op = '-';
    try {
      const p = zPanel.safeParse(JSON.parse(cuerpo));
      if (!p.success) {
        res = falla(PEDIDO_INVALIDO);
      } else {
        op = p.data.op;
        res = await this.operar(tel, p.data);
      }
    } catch (e) {
      // nunca un valor del pedido: solo el tipo del error
      console.error('agente: panel:', (e as Error)?.name ?? 'error');
      res = falla('No se pudo completar la operación.');
    }
    if (op !== 'resumen' && op !== '-') {
      this.o.anotar({ uso: `panel-${op}`, alias: '-', destino: `tel:${tel.id}`, origen: 'tel', resultado: res.ok ? 'ok' : 'rechazado' });
    }
    await this.responder(tel, ts, res);
  }

  private async operar(tel: TelefonoGuardado, p: PedidoPanel): Promise<Resultado> {
    switch (p.op) {
      case 'resumen':
        return this.resumen();
      case 'registro': {
        const filtro = { limite: p.limite, ...(p.persona !== undefined ? { persona: p.persona } : {}), ...(p.sistema !== undefined ? { sistema: p.sistema } : {}) };
        return deEvento(await this.o.puerta.pedirRegistro(filtro));
      }
      case 'invitar': {
        const r = await this.o.puerta.invitar(p.nombre);
        return typeof r === 'string' ? falla(r) : ok(r);
      }
      case 'pedir': {
        // la confirmacion de un alta solo nace de un alta recibida (13.2)
        if (p.tipo === 'persona' && p.detalle.accion === 'confirmar') return falla('Esa solicitud solo la crea el agente al recibir un alta.');
        return deRespuesta(await this.o.solicitar({ tipo: p.tipo, detalle: p.detalle, quien: quienDe(tel) }));
      }
      case 'agregar-web': {
        let totp: string | undefined;
        if (p.totp !== undefined) {
          totp = p.totp.replace(/\s+/g, '').toUpperCase();
          if (!/^[A-Z2-7]{10,256}=*$/.test(totp)) return falla('La semilla de un solo uso no es válida (base32).');
        }
        const entrada: Entrada = {
          alias: p.alias,
          tipo: 'web',
          secreto: JSON.stringify(totp !== undefined ? { clave: p.clave, totp } : { clave: p.clave }),
          plantilla: { inicio: p.inicio, usuario: p.usuario },
        };
        return deRespuesta(await this.o.agregarWeb(entrada, quienDe(tel)));
      }
      case 'cortar':
        // bajar privilegios no cuesta huella; con la puerta apagada igual queda en cortadas.json
        await this.o.autoridad.cortar(p.idPersona);
        return ok();
      case 'campos':
        return deEvento(await this.o.puerta.pedirCampos(p.inicio));
      case 'probar': {
        if (!this.o.abierta()) return falla(BOVEDA_BLOQUEADA);
        let existe: boolean;
        try {
          existe = (await this.o.autoridad.sistemas()).some((s) => s.id === p.idSistema);
        } catch {
          return falla(BOVEDA_BLOQUEADA);
        }
        if (!existe) return falla('No hay ningún sistema así.');
        return deEvento(await this.o.puerta.probar(p.idSistema));
      }
    }
  }

  private async resumen(): Promise<Resultado> {
    if (!this.o.abierta()) return falla(BOVEDA_BLOQUEADA);
    let r;
    try {
      r = await this.o.autoridad.registros();
    } catch {
      return falla(BOVEDA_BLOQUEADA);
    }
    const conectada = this.o.puerta.hayEscucha();
    return ok({
      puerta: { conectada, dominio: this.o.puerta.dominio() },
      jornada: this.o.autoridad.jornada(),
      // sin credId ni spki: lo que identifica la passkey de cada miembro no sale de la boveda
      personas: r.personas.map(({ credId: _c, spki: _s, ...resto }) => ({ ...resto, cortada: this.o.autoridad.cortada(resto.id) })),
      sistemas: r.sistemas.map((s) => ({ ...s, salud: this.o.puerta.salud(s.id) })),
      invitaciones: this.o.puerta.invitaciones(),
    });
  }

  // ---- agente -> teléfono ----

  private async responder(tel: TelefonoGuardado, ts: number, res: Resultado): Promise<void> {
    let texto: string | null;
    if (res.ok) {
      texto = textoRespuesta(ts, res.datos);
      if (texto === null) texto = JSON.stringify({ t: 'r-panel', ts, ok: false, mensaje: 'La respuesta es demasiado grande.' });
    } else {
      texto = JSON.stringify({ t: 'r-panel', ts, ok: false, mensaje: res.mensaje });
    }
    try {
      const { disp, cliente } = await this.o.relevo();
      const x = await hpkeSellarAuth(deB64u(tel.pkLecturaX25519), disp.parAgente, infoRelevo('r-panel'), vacio, enc.encode(texto));
      await cliente.mandar(tel.buzonTel, { t: 'r-panel', enc: b64u(x.enc), ct: b64u(x.ct) });
    } catch {
      // sin relevo el telefono no recibe la respuesta; el pedido ya se ejecuto
    }
  }

  /**
   * Un aviso de la puerta para el telefono (13.3), como mucho uno por (clase, persona, sistema) cada 10 minutos.
   * El relevo lo trata como una solicitud para el aviso push. No espera ni lanza: lo que falla se pierde.
   */
  aviso(a: { clase: ClaseAviso; idPersona?: string; idSistema?: string }): void {
    const t = this.o.reloj();
    for (const [k, v] of this.avisados) if (t - v >= VENTANA_AVISO_MS) this.avisados.delete(k);
    this.avisosVentana = this.avisosVentana.filter((x) => t - x < VENTANA_AVISO_MS);
    const clave = JSON.stringify([a.clase, a.idPersona ?? null, a.idSistema ?? null]);
    if (this.avisados.has(clave) || this.avisosVentana.length >= MAX_AVISOS_VENTANA) return;
    this.avisados.set(clave, t);
    this.avisosVentana.push(t);
    void this.mandarAviso(a, t).catch(() => undefined);
  }

  private async mandarAviso(a: { clase: ClaseAviso; idPersona?: string; idSistema?: string }, t: number): Promise<void> {
    const tels = this.o.telefonos();
    if (tels.length === 0) return;
    let persona: string | null = null;
    let sistema: string | null = null;
    if ((a.idPersona !== undefined || a.idSistema !== undefined) && this.o.abierta()) {
      try {
        const r = await this.o.autoridad.registros();
        persona = r.personas.find((p) => p.id === a.idPersona)?.nombre ?? null;
        sistema = r.sistemas.find((s) => s.id === a.idSistema)?.nombre ?? null;
      } catch {
        // los nombres quedan en null
      }
    }
    const texto = enc.encode(JSON.stringify({ t: 'aviso', clase: a.clase, persona, sistema, hora: new Date(t).toISOString() }));
    const { disp, cliente } = await this.o.relevo();
    await Promise.allSettled(
      tels.map(async (tel) => {
        const x = await hpkeSellarAuth(deB64u(tel.pkLecturaX25519), disp.parAgente, infoRelevo('aviso'), vacio, texto);
        await cliente.mandar(tel.buzonTel, { t: 'aviso', enc: b64u(x.enc), ct: b64u(x.ct) });
      }),
    );
  }
}
