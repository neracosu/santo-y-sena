// Los pasos de las pantallas de enlaces que comparten las pruebas de enlaces, archivos y respaldo.
import { expect } from 'vitest';
import type { Page } from 'playwright-core';

const FORMA_ENLACE = /^https:\/\/app\.santoysena\.app\/i\/([A-Za-z0-9_-]{22})#[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}$/;

/**
 * En «Tu enlace esta listo» la direccion sale recortada, sin el fragmento, hasta tocar «Ver completo». Devuelve la
 * entera (y su id) sin salir de la pantalla.
 */
export async function enlaceDeLaPantalla(p: Page, espera: number): Promise<{ enlace: string; id: string }> {
  await p.getByRole('heading', { name: 'Tu enlace está listo', exact: true }).waitFor({ timeout: espera });
  const ruta = p.locator('p.ruta');
  const recortada = (await ruta.textContent()) ?? '';
  expect(recortada).toMatch(/^app\.santoysena\.app\/i\/[A-Za-z0-9_-]{4}…[A-Za-z0-9_-]{4}$/);
  await p.getByRole('button', { name: 'Ver completo', exact: true }).click();
  const enlace = (await ruta.textContent()) ?? '';
  const m = FORMA_ENLACE.exec(enlace);
  expect(m, 'la app muestra un enlace con la forma de la especificacion').not.toBeNull();
  return { enlace, id: m![1]! };
}

/** Sale de «Tu enlace esta listo» a la lista. Sin haber copiado ni compartido, la app pregunta antes. */
export async function salirSinEnviar(p: Page, espera: number): Promise<void> {
  await p.getByRole('button', { name: 'Listo, ya lo mandé', exact: true }).click();
  await p.getByRole('alertdialog', { name: '¿Salir sin enviar el enlace?' }).getByRole('button', { name: 'Sí, salir' }).click();
  await p.getByRole('heading', { name: 'Mis enlaces' }).waitFor({ timeout: espera });
}

/** Teclea el codigo, aprueba y cierra el resultado («Aprobado» se queda hasta «Listo»). */
export async function aprobarConCodigo(p: Page, codigo: string, espera: number): Promise<void> {
  await p.locator('.campo-codigo').fill(codigo, { timeout: espera });
  await p.getByRole('button', { name: 'Aprobar y entregar', exact: true }).click();
  await p.getByRole('heading', { name: 'Aprobado', exact: true }).waitFor({ timeout: espera });
  await p.getByRole('button', { name: 'Listo', exact: true }).click();
}

/** En la pagina de quien recibe: espera el borrado confirmado, destapa el secreto y lo devuelve. */
export async function secretoDe(p: Page, espera: number): Promise<string> {
  await p.getByText('Ya no queda copia en ningún otro lado.').waitFor({ timeout: espera });
  await p.getByRole('button', { name: 'Ver', exact: true }).click();
  return (await p.locator('.secreto-recibido').textContent()) ?? '';
}
