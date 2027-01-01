// Los textos que viajan con un enlace y los que se repiten en las pantallas de quien envia y de quien recibe.
// Puro: sin DOM, sin red y sin estado.

const MB = 1_000_000;

/** 'menos de 1 MB', '3,6 MB', '25 MB'. Con coma puesta a mano: no depende de los idiomas que traiga el navegador. */
export function textoTamano(bytes: number): string {
  if (bytes < MB) return 'menos de 1 MB';
  const n = bytes / MB;
  const redondeado = n < 10 ? Math.round(n * 10) / 10 : Math.round(n);
  return `${String(redondeado).replace('.', ',')} MB`;
}

/** El maximo permitido: siempre hacia abajo, para no anunciar uno que no existe. Bajo 1 MB, en KB. */
export function textoMaximo(bytes: number): string {
  if (bytes < MB) return `${Math.floor(bytes / 1000)} KB`;
  const n = bytes < 10 * MB ? Math.floor(bytes / (MB / 10)) / 10 : Math.floor(bytes / MB);
  return `${String(n).replace('.', ',')} MB`;
}

/** '30 dic, 12:00 p. m.', para «Vence el …». */
export function fechaHora(ms: number): string {
  return new Date(ms).toLocaleString('es-VE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** El dia de la semana y el numero, en es-VE. */
function diaDelMes(ms: number): string {
  const f = new Date(ms);
  return `${f.toLocaleDateString('es-VE', { weekday: 'long' })} ${f.getDate()}`;
}

/** El cuerpo por omision (sin el enlace), que la persona puede cambiar. */
export function cuerpoDelMensaje(vence: number): string {
  return [
    'Te mando algo privado por Santo y Seña.',
    '1. Abre este enlace (no hay que instalar nada).',
    '2. Te va a salir un código de 4 números.',
    '3. Llámame y me lo dictas. Ahí se abre.',
    `Sirve una sola vez y vence el ${diaDelMes(vence * 1000)}.`,
  ].join('\n');
}

/** El texto que acompana al enlace; `vence` en segundos Unix. El enlace va al final, en su propia linea. */
export function mensajeConEnlace(o: { enlace: string; vence: number; cuerpo?: string }): string {
  const cuerpo = (o.cuerpo ?? cuerpoDelMensaje(o.vence)).trim();
  if (cuerpo.includes(o.enlace)) return cuerpo;
  return cuerpo === '' ? o.enlace : `${cuerpo}\n\n${o.enlace}`;
}

/** «app.ejemplo/i/QLxF…ndK3»: dominio, principio y final; nunca el fragmento. */
export function enlaceRecortado(enlace: string): string {
  const sinFragmento = enlace.split('#')[0]!;
  const recortado = sinFragmento.length > 24 ? `${sinFragmento.slice(0, 24)}…` : sinFragmento;
  if (!/^https?:\/\//i.test(sinFragmento)) return recortado;
  let direccion: URL;
  try {
    // no URL.canParse: no existe en Chrome 116 a 119
    direccion = new URL(sinFragmento);
  } catch {
    return recortado;
  }
  const { host, pathname } = direccion;
  const partes = pathname.split('/');
  const id = partes.pop()!;
  partes.push(id.length > 8 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id);
  return host + partes.join('/');
}

/** `companeros`: cuantos companeros de respaldo se eligieron al crear; con alguno, no solo aprueba quien envia. */
export const TRES_LINEAS = (vence: number, companeros = 0): [string, string, string] => [
  'Se abre una sola vez',
  `Vence el ${fechaHora(vence * 1000)}`,
  companeros > 0 ? 'Nadie lo abre sin que lo apruebes tú o un compañero que elegiste' : 'Nadie lo abre sin que tú lo apruebes',
];

/** Tras «Pedirle que lo abra de nuevo». Sin los avisos activados no se promete avisar. */
export const TEXTO_PEDIDA_OTRA = (avisos: boolean): string =>
  `Listo. Cuando lo abra de nuevo, ${avisos ? 'te avisamos' : 'lo verás en «Mis enlaces»'}.`;

export const TRES_PASOS: [string, string, string] = [
  'Esperas un código de 4 números',
  'Llamas a quien te lo mandó y se lo dictas',
  'Aparece lo que te mandó',
];

export const MENSAJE_PEDIR_OTRO = 'Hola. El enlace que me mandaste por Santo y Seña ya no sirve. ¿Me puedes mandar uno nuevo?';
export const FRASE_RECIBE = 'Llama a quien te lo mandó y díctale este código. Así sabe que eres tú quien lo va a abrir.';
export const FRASE_ENVIA = 'Escribe el código que te dicte por teléfono. Si no te ha llamado, no apruebes.';
