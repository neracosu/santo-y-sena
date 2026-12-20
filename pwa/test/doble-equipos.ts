// Doble MINIMO del servidor de equipos para las pruebas de la app: solo el contrato de la nomina, de las altas, de las
// salidas y de la lectura de la auditoria
// (protocolo/ESPECIFICACION.md, «Equipos»), como una funcion `fetch` en memoria. El servidor de equipos de verdad es
// de codigo cerrado y no esta en este repositorio; alli corre el recorrido completo de esta misma logica contra el.
// Este doble NO comprueba la firma de las peticiones ni aplica planes: contesta lo que la prueba le diga, y deja
// torcer sus respuestas para probar que la app no le cree.
import { leerNomina, verificarAlta, verificarNominaSiguiente, type RegistroBitacora } from '@santo-y-sena/nucleo/equipos';
import { b64u, deB64u, type Bytes } from '@santo-y-sena/nucleo/primitivas';

export interface PlanDoble { plan: string; miembros: number; dias_auditoria: number; respaldos_por_enlace: number; hasta: number | null }

export class DobleEquipos {
  /** La cadena de nominas que este S guarda. */
  docs: Bytes[] = [];
  altas: Bytes[] = [];
  /** Quienes pidieron salir, con la baja que firmaron (lo que el servidor de verdad exige y sirve). */
  salidas: Array<{ ik: string; baja: string }> = [];
  /** La auditoria que este S entrega (la prueba la arma y la tuerce a gusto). */
  registros: RegistroBitacora[] = [];
  plan: PlanDoble = { plan: 'gratis', miembros: 2, dias_auditoria: 5, respaldos_por_enlace: 1, hasta: null };
  /** Si se pone, la proxima nomina se rechaza con esto (un tope del plan, con el texto de S). */
  frenar: { error: string; tope: string; limite: number } | null = null;
  /** Para torcer una respuesta 200 antes de entregarla. */
  torcer: ((ruta: string, cuerpo: Record<string, unknown>) => Record<string, unknown>) | null = null;
  pedidos: string[] = [];

  private json(estado: number, cuerpo: unknown, ruta = ''): Response {
    const c = estado === 200 && this.torcer ? this.torcer(ruta, cuerpo as Record<string, unknown>) : cuerpo;
    return new Response(estado === 204 ? null : JSON.stringify(c), { status: estado, headers: { 'content-type': 'application/json' } });
  }

  readonly fetch: typeof fetch = async (u, init) => {
    const url = new URL(String(u), 'http://doble.invalid');
    const metodo = init?.method ?? 'GET';
    const ruta = url.pathname;
    this.pedidos.push(`${metodo} ${ruta}`);
    if (ruta === '/api/salud') return this.json(200, { ok: true, equipos: true });
    if (!ruta.startsWith('/api/equipos')) return new Response('{"error":"No encontrado."}', { status: 404 });
    const cab = (init?.headers ?? {}) as Record<string, string>;
    const ik = cab['x-santo-ik'];
    const cuerpo = init?.body ? (JSON.parse(new TextDecoder().decode(init.body as ArrayBuffer)) as Record<string, unknown>) : {};
    const [, , , equipo, sub] = ruta.split('/');
    if (ruta === '/api/equipos' && metodo === 'POST') {
      const doc = deB64u(cuerpo.nomina as string);
      this.docs = [doc];
      return this.json(201, { version: 1, equipo: b64u(leerNomina(doc).equipo), serie: 1 });
    }
    if (sub === 'altas' && metodo === 'POST') {
      // lo mismo exista o no el equipo
      try {
        const alta = deB64u(cuerpo.alta as string);
        if (this.docs.length > 0) verificarAlta(alta, leerNomina(this.docs[0]!).equipo);
        this.altas.push(alta);
      } catch {
        // no se guarda
      }
      return this.json(202, {});
    }
    if (!ik || !cab['x-santo-firma']) return this.json(401, { error: 'Firma no válida.', codigo: 'firma' });
    const ultima = this.docs.length > 0 ? leerNomina(this.docs.at(-1)!) : null;
    const salio = this.salidas.some((x) => x.ik === ik);
    const yo = ultima && b64u(ultima.equipo) === equipo && !salio ? ultima.miembros.find((m) => b64u(m.ik) === ik) : undefined;
    if (!ultima || !yo) return this.json(404, { error: 'No encontrado.', codigo: 'desconocido' });
    if (sub === undefined && metodo === 'GET') {
      return this.json(200, {
        version: 1, equipo, serie: ultima.serie, eslabon: b64u(ultima.eslabon), miembros: ultima.miembros.length, rol: yo.rol, plan: this.plan,
        ...(yo.rol === 'admin' ? { altas: this.altas.length, salidas: this.salidas.length } : {}),
      }, ruta);
    }
    if (sub === 'nominas' && metodo === 'GET') {
      const desde = Number(url.searchParams.get('desde') ?? '1');
      return this.json(200, { version: 1, equipo, serie: ultima.serie, nominas: this.docs.slice(desde - 1).map(b64u) }, ruta);
    }
    if (sub === 'altas' && metodo === 'GET') return this.json(200, { version: 1, altas: this.altas.map((a) => ({ alta: b64u(a), desde: 0 })), salidas: this.salidas }, ruta);
    if (sub === 'salida' && metodo === 'POST') {
      this.salidas.push({ ik, baja: cuerpo.baja as string });
      return this.json(204, null);
    }
    if (sub === 'auditoria' && metodo === 'GET') return this.json(200, { version: 1, equipo, registros: this.registros, sigue: null }, ruta);
    if (sub === 'nomina' && metodo === 'PUT') {
      if (this.frenar) return this.json(403, { error: this.frenar.error, codigo: 'plan', tope: this.frenar.tope, limite: this.frenar.limite });
      const doc = deB64u(cuerpo.nomina as string);
      const n = verificarNominaSiguiente(this.docs.at(-1)!, doc);
      this.docs.push(doc);
      this.salidas = [];
      this.altas = this.altas.filter((a) => !n.miembros.some((m) => b64u(m.ik) === b64u(a.subarray(17, 49))));
      return this.json(200, { version: 1, serie: n.serie }, ruta);
    }
    return new Response('{"error":"No encontrado."}', { status: 404 });
  };
}
