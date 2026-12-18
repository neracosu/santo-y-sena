import type { ServerResponse } from 'node:http';

// Paginas propias de la puerta: HTML minimo, sin recursos externos ni scripts.
// Todo dato variable ({nombre}, {host}, direcciones) pasa por `escapar`.

export const CABECERAS_PAGINA = {
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
} as const;

export function escapar(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const ESTILO =
  'body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#f6f5f2;color:#1d1d1b}' +
  'main{max-width:34rem;margin:12vh auto;padding:0 1.25rem}h1{font-size:1.35rem;margin:0 0 .75rem}' +
  'a{color:#0b5cad}nav a{margin-right:1.25rem}' +
  '.qr svg{width:16rem;height:16rem;display:block;background:#fff}.numero{font-size:6rem;font-weight:700;margin:1rem 0}' +
  'ul.sistemas{padding-left:1.25rem}ul.sistemas li{margin:.4rem 0}button{font:inherit;padding:.4rem 1rem}';

function documento(titulo: string, cuerpo: string, cabeza = ''): string {
  return (
    '<!doctype html><html lang="es-VE"><head><meta charset="utf-8">' +
    cabeza +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>${titulo}</title><style>${ESTILO}</style></head><body><main>${cuerpo}</main></body></html>`
  );
}

export interface Pagina {
  estado: number;
  html: string;
}

export const sinPase = (nombre: string): Pagina => ({
  estado: 401,
  html: documento(
    'Santo y Seña',
    `<h1>Entrar a ${escapar(nombre)} con Santo y Seña</h1><p>Pide un enlace de entrada a quien administra este sistema.</p>`,
  ),
});

export const sistemaCaido = (nombre: string, estado: 502 | 504): Pagina => ({
  estado,
  html: documento('Santo y Seña', `<h1>No pudimos llegar a ${escapar(nombre)}. Intenta de nuevo en un momento.</h1>`),
});

export const entradaFallida = (nombre: string): Pagina => ({
  estado: 502,
  html: documento('Santo y Seña', `<h1>No pudimos entrar a ${escapar(nombre)}. Avisa a quien lo administra.</h1>`),
});

// `destino` solo se ofrece como enlace si es http(s); si no, se muestra el host y nada mas.
export const destinoDeFuera = (nombre: string, destino: string): Pagina => {
  let host = destino;
  let enlace: string | null = null;
  try {
    const u = new URL(destino.startsWith('//') ? `https:${destino}` : destino);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      host = u.host;
      enlace = u.href;
    } else {
      host = u.protocol.replace(/:$/, '');
    }
  } catch {
    // se muestra tal cual, escapado
  }
  const abrir = enlace ? `<a href="${escapar(enlace)}" rel="noreferrer noopener">Abrir fuera de la puerta</a>` : '';
  return {
    estado: 200,
    html: documento(
      'Santo y Seña',
      `<h1>${escapar(nombre)} quiere llevarte a ${escapar(host)}, que está fuera de este sistema.</h1>` +
        `<nav><a href="/">Volver</a>${abrir}</nav>`,
    ),
  };
};

export const reentrada = (nombre: string): Pagina => ({
  estado: 409,
  html: documento(
    'Santo y Seña',
    `<h1>La sesión de ${escapar(nombre)} se había vencido y ya volvimos a entrar. Repite lo que estabas haciendo.</h1>`,
  ),
});

export const sesionVencida = (nombre: string): Pagina => ({
  estado: 503,
  html: documento('Santo y Seña', `<h1>La sesión de ${escapar(nombre)} se venció. Intenta de nuevo en un momento.</h1>`),
});

export const salida = (nombre: string): Pagina => ({
  estado: 200,
  html: documento('Santo y Seña', `<h1>Saliste de ${escapar(nombre)}.</h1>`),
});

export const prohibido = (nombre: string): Pagina => ({
  estado: 403,
  html: documento(
    'Santo y Seña',
    `<h1>La puerta no dejó pasar esta petición a ${escapar(nombre)}.</h1><p>No viene de una página de este sistema.</p>`,
  ),
});

// Con la autoridad del agente (13.7): la clave no salio porque la boveda esta cerrada, falta la jornada o no hay agente.
export const bovedaCerrada = (nombre: string): Pagina => ({
  estado: 503,
  html: documento('Santo y Seña', `<h1>La bóveda está cerrada. Avisa a quien administra ${escapar(nombre)}.</h1>`),
});

export const faltaJornada = (nombre: string): Pagina => ({
  estado: 503,
  html: documento(
    'Santo y Seña',
    `<h1>Falta el permiso de hoy para ${escapar(nombre)}. Ya se lo pedimos a quien lo administra; intenta de nuevo en un momento.</h1>`,
  ),
});

export const sinAutoridad = (): Pagina => ({
  estado: 503,
  html: documento('Santo y Seña', '<h1>No pudimos hablar con la bóveda. Intenta de nuevo en un momento.</h1>'),
});

// ---- reglas dentro del sistema (reglas.ts) ----

// Escalon 4: un envio con una ficha que no sirve (ya usada, vencida, de otra pagina o mal puesta). La pagina no dice
// cual de esas fue.
export const fichaInvalida = (nombre: string): Pagina => ({
  estado: 403,
  html: documento(
    'Santo y Seña',
    `<h1>La página de entrada de ${escapar(nombre)} venció o ya se usó.</h1><p>Vuelve a abrir la página de entrada y entra de nuevo.</p>`,
  ),
});

export const noCambiarClave = (nombre: string): Pagina => ({
  estado: 403,
  html: documento('Santo y Seña', `<h1>${escapar(nombre)}: cambiar la clave o el correo no se puede desde la puerta.</h1>`),
});

export const noAprobada = (nombre: string): Pagina => ({
  estado: 403,
  html: documento('Santo y Seña', `<h1>Quien administra ${escapar(nombre)} no aprobó esta acción.</h1>`),
});

export const descargaBloqueada = (nombre: string): Pagina => ({
  estado: 403,
  html: documento('Santo y Seña', `<h1>Las descargas de ${escapar(nombre)} están bloqueadas.</h1>`),
});

export const demasiadoRapido = (nombre: string): Pagina => ({
  estado: 429,
  html: documento('Santo y Seña', `<h1>Vas demasiado rápido en ${escapar(nombre)}. Espera un minuto.</h1>`),
});

// muchas peticiones esperando una aprobacion, o demasiado cuerpo retenido para revisarlo, en toda la puerta
export const puertaOcupada = (): Pagina => ({
  estado: 503,
  html: documento('Santo y Seña', '<h1>La puerta está ocupada. Intenta de nuevo en un momento.</h1>'),
});

export const errorInterno = (): Pagina => ({
  estado: 500,
  html: documento('Santo y Seña', '<h1>Algo falló en la puerta. Intenta de nuevo en un momento.</h1>'),
});

export const noEncontrado = (): Pagina => ({ estado: 404, html: documento('Santo y Seña', '<h1>No encontrado.</h1>') });

export const peticionMala = (estado = 400): Pagina => ({
  estado,
  html: documento('Santo y Seña', '<h1>Petición no válida.</h1>'),
});

// ---- el portal del dominio raiz (13.5): sin JavaScript, la espera es una recarga cada 2 s ----

const REFRESCO = '<meta http-equiv="refresh" content="2">';

// `svg` es el QR generado en el servidor (solo marcas de un codigo, nunca texto del cliente)
export const portalConQr = (svg: string): Pagina => ({
  estado: 200,
  html: documento(
    'Entrar con Santo y Seña',
    `<h1>Entrar con Santo y Seña</h1><p>Escanea este código con la cámara de tu teléfono.</p><div class="qr">${svg}</div>`,
    REFRESCO,
  ),
});

export const portalConNumero = (numero: number): Pagina => ({
  estado: 200,
  html: documento(
    'Entrar con Santo y Seña',
    `<h1>Toca este número en tu teléfono</h1><p class="numero">${escapar(String(numero))}</p>`,
    REFRESCO,
  ),
});

export const codigoVencido = (): Pagina => ({
  estado: 410,
  html: documento('Entrar con Santo y Seña', '<h1>Este código venció. Recarga la página para pedir otro.</h1>'),
});

export const numeroNoCoincidio = (): Pagina => ({
  estado: 403,
  html: documento('Entrar con Santo y Seña', '<h1>No coincidió el número. Recarga la página y vuelve a intentar.</h1>'),
});

// cualquier otro rechazo del agente: un solo texto, sin decir cual (cortada, sin acceso, fuera de horario...)
export const noSePudoEntrar = (): Pagina => ({
  estado: 403,
  html: documento(
    'Entrar con Santo y Seña',
    '<h1>No se pudo entrar. Recarga la página y vuelve a intentar, o avisa a quien administra.</h1>',
  ),
});

export const portalBovedaCerrada = (): Pagina => ({
  estado: 503,
  html: documento('Santo y Seña', '<h1>La bóveda está cerrada. Avisa a quien administra Santo y Seña.</h1>'),
});

export const demasiadasEntradas = (): Pagina => ({
  estado: 429,
  html: documento('Santo y Seña', '<h1>Demasiados intentos. Espera un minuto y recarga la página.</h1>'),
});

export const valeInvalido = (): Pagina => ({
  estado: 401,
  html: documento('Santo y Seña', '<h1>Este enlace ya no sirve.</h1><nav><a href="/">Volver a empezar</a></nav>'),
});

export const sinAccesoASistema = (): Pagina => ({
  estado: 403,
  html: documento('Santo y Seña', '<h1>No tienes acceso a ese sistema.</h1><nav><a href="/">Volver a tus sistemas</a></nav>'),
});

export const sistemaNoAbrio = (): Pagina => ({
  estado: 503,
  html: documento('Santo y Seña', '<h1>No pudimos abrir ese sistema. Intenta de nuevo en un momento.</h1><nav><a href="/">Volver</a></nav>'),
});

export const tusSistemas = (lista: Array<{ id: string; nombre: string }>): Pagina => ({
  estado: 200,
  html: documento(
    'Tus sistemas',
    '<h1>Tus sistemas</h1>' +
      (lista.length === 0
        ? '<p>Todavía no tienes sistemas. Pídeselos a quien administra.</p>'
        : '<ul class="sistemas">' +
          lista.map((x) => `<li><a href="/__puerta/ir?s=${encodeURIComponent(x.id)}">${escapar(x.nombre)}</a></li>`).join('') +
          '</ul>') +
      '<form method="post" action="/__puerta/salir"><button type="submit">Salir</button></form>',
  ),
});

export function enviarPagina(res: ServerResponse, p: Pagina, extra: Record<string, string | string[]> = {}): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const cuerpo = Buffer.from(p.html, 'utf8');
  res.writeHead(p.estado, {
    ...CABECERAS_PAGINA,
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(cuerpo.length),
    ...extra,
  });
  res.end(cuerpo);
}
