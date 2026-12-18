// Etiqueta fija del navegador que se muestra en el telefono («Chrome en Windows»): la puerta la deduce del
// User-Agent y nunca pasa el texto crudo (lo controla el cliente). Lo que no calza da `Otro navegador`.
export const OTRO_NAVEGADOR = 'Otro navegador';

export function etiquetaNavegador(ua: string | undefined): string {
  if (typeof ua !== 'string' || ua.length === 0 || ua.length > 1024) return OTRO_NAVEGADOR;
  let so: string | null = null;
  if (/iPhone/.test(ua)) so = 'iPhone';
  else if (/iPad/.test(ua)) so = 'iPad';
  else if (/Android/.test(ua)) so = 'Android';
  else if (/Windows NT/.test(ua)) so = 'Windows';
  else if (/Macintosh|Mac OS X/.test(ua)) so = 'Mac';
  else if (/Linux|X11/.test(ua)) so = 'Linux';
  let nav: string | null = null;
  if (/Edg(e|A|iOS)?\//.test(ua)) nav = 'Edge';
  else if (/OPR\/|Opera/.test(ua)) nav = 'Opera';
  else if (/Firefox\/|FxiOS\//.test(ua)) nav = 'Firefox';
  else if (/Chrome\/|CriOS\//.test(ua)) nav = 'Chrome';
  else if (/Safari\//.test(ua) && /Version\//.test(ua)) nav = 'Safari';
  return nav && so ? `${nav} en ${so}` : OTRO_NAVEGADOR;
}
