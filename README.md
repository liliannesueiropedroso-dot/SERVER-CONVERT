<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/c320428c-a369-4087-9970-46b60ffdd46c

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

## Vista previa de juegos (servidor virtual)

La pestaña "Probar en vivo" ejecuta el juego en un servidor HTTP real, no en `file://`.

* **Con backend Node** (`npm run dev` / Railway / Render / Cloud Run): `server.ts` crea una
  sesión HTTP por juego y guarda los archivos en un directorio temporal
  (`os.tmpdir()/portforge-preview/<sesión>`), así que el límite real es el disco, no la RAM.
  Límites configurables:

  | Variable | Por defecto | Qué controla |
  | --- | --- | --- |
  | `PORTFORGE_MAX_PREVIEW_FILES` | `50000` | archivos por sesión de vista previa |
  | `PORTFORGE_MAX_PREVIEW_MB` | `2048` | tamaño total por sesión (MB) |
  | `PORTFORGE_PREVIEW_TTL_MINUTES` | `60` | minutos de inactividad antes de borrar la sesión |
  | `PORTFORGE_MAX_PREVIEW_SESSIONS` | `10` | sesiones simultáneas |

* **Sin backend** (Vercel, Netlify, GitHub Pages, hosting estático): la app detecta que no
  hay API y sirve el juego desde un Service Worker (`public/portforge-preview-sw.js`) que
  responde `http://<host>/sw-preview/<sesión>/<ruta>` desde la memoria del navegador.
  Sin límite de archivos (solo RAM del navegador). Añade `?preview=client` a la URL para
  forzar este modo y probarlo en local.

En modo estático la captura de API para builds offline no está disponible: usa la versión
con backend Node para grabar respuestas reales del servidor del juego.

## Despliegue en Vercel

`vercel.json` ya está configurado (Vite, `dist/`, rewrites SPA). Importa el repo en Vercel
y despliega: la app funciona como sitio estático con la vista previa en el navegador.
Si necesitas captura de API y sesiones de más de 2 GB, despliega `npm run dev`-equivalente
(`server.ts`) en un host con Node persistente.
