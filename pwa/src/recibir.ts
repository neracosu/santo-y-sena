// Arranque de la pagina de quien recibe (/i/<id>#...). Nada se guarda en disco: ni almacen, ni cookies, ni service
// worker. El fragmento se lee, se quita de la barra y solo queda en memoria; la logica esta en recibir-logica.ts.
import { guardarArchivo, pintorReceptor } from './pantallas-recibir.js';
import { debeAvisarAlSalir, Receptor, tomarEnlace, type PasoR } from './recibir-logica.js';

const raiz = document.getElementById('app')!;
const enlace = tomarEnlace(location, history);

const pintar = pintorReceptor(raiz, {
  alReintentar: () => void receptor.abrir(),
  alCopiar: async (texto) => {
    try {
      await navigator.clipboard.writeText(texto);
    } catch {
      throw new Error('No se pudo copiar. Toca «Mostrar» y cópialo a mano.');
    }
  },
  alGuardar: guardarArchivo,
  alDenunciar: (motivo) => receptor.denunciar(motivo),
});

/** El paso que esta en la pantalla. */
let paso: PasoR = { t: 'cargando' };
const receptor: Receptor = new Receptor({
  enlace,
  alCambiar: (p) => {
    paso = p;
    pintar(p);
  },
});

void receptor.abrir();

// Con lo recibido a la vista, el navegador pregunta antes de cerrar o recargar.
window.addEventListener('beforeunload', (e) => {
  if (!debeAvisarAlSalir(paso)) return;
  e.preventDefault();
  // los Chromium viejos solo preguntan con esto
  e.returnValue = '';
});

// Si la pagina se va (se cierra, se recarga o se navega a otra) antes de mostrar el secreto, suelta su solicitud:
// asi, al volver a abrir el enlace, quien envia no ve un aviso falso de «alguien mas lo abrio».
let soltada = false;
window.addEventListener('pagehide', () => {
  if (receptor.soltar()) soltada = true;
});
// Si el navegador la devuelve tal cual (boton «atras»), empieza de nuevo: la solicitud de antes ya no existe.
window.addEventListener('pageshow', (e) => {
  if (e.persisted && soltada) {
    soltada = false;
    void receptor.abrir();
  }
});
