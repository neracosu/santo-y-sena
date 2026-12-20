// Arranque de la pagina de quien recibe (/i/<id>#...). Nada se guarda en disco: ni almacen, ni cookies, ni service
// worker. El fragmento se lee, se quita de la barra y solo queda en memoria; la logica esta en recibir-logica.ts.
import { pantallaReceptor } from './pantallas-recibir.js';
import { Receptor, tomarEnlace } from './recibir-logica.js';

const raiz = document.getElementById('app')!;
const enlace = tomarEnlace(location, history);

const receptor = new Receptor({
  enlace,
  alCambiar: (p) => {
    raiz.replaceChildren(
      pantallaReceptor(p, {
        alReintentar: () => void receptor.abrir(),
        alCopiar: async (texto) => {
          try {
            await navigator.clipboard.writeText(texto);
          } catch {
            throw new Error('No se pudo copiar. Toca «Mostrar» y cópialo a mano.');
          }
        },
      }),
    );
  },
});

void receptor.abrir();
