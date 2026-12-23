# PortForge — notas de mantenimiento

App React + Vite + Express (AI Studio) que convierte juegos HTML5 en paquetes para
portales web, Steam (Electron) y Android (Capacitor).

## Comandos

- `npm run dev` — Express + Vite en `PORT` (por defecto 3000). En este entorno: `PORT=12000 npx tsx server.ts`.
- `npx tsc --noEmit` — typecheck (Vite no lo hace en build, así que ejecútalo siempre).
- `npm test` — `tsx --test src/lib/*.test.ts` (27 tests, incluido el shim ejecutado en `node:vm`).

## Arquitectura relevante

- `server.ts` — servidor de vista previa: metadatos de sesión en memoria y **archivos en
  disco** (`os.tmpdir()/portforge-preview/<sesión>`, borrados en TTL/DELETE). Rutas:
  `/api/preview/:id/<path>`, backend virtual `/api/preview/:id/api/*` y capturas en
  `/api/preview/:id/recordings`. Límites por env: `PORTFORGE_MAX_PREVIEW_FILES/MB/...`.
- `public/portforge-preview-sw.js` + `src/lib/clientPreviewServer.ts` — servidor de vista
  previa en el navegador (Service Worker) usado cuando no hay backend (Vercel/estático):
  sirve `/sw-preview/<sesión>/<ruta>` desde memoria y replica la reescritura + shim del
  servidor Node. `?preview=client` fuerza ese modo en dev.
- `src/lib/assetRewriter.ts` — convierte rutas absolutas (`/assets/x`) en relativas para
  HTML, CSS, `srcset`, `<base href>`, estilos en línea. Se usa en la vista previa (con
  prefijo absoluto) y en los tres exports (relativo).
- `src/lib/offlineShim.ts` — runtime inyectado en el juego. Reescribe URLs en `fetch`,
  XHR y sinks del DOM (`img.src`, `new Audio`, `new Worker`, `setAttribute`), reproduce
  respuestas grabadas y emula endpoints desconocidos.
- `src/lib/sdkInjector.ts`, `steamBuilder.ts`, `androidBuilder.ts` — escriben el shim
  **junto al HTML de entrada** (`dirOf(entryHtmlPath)`), nunca en la raíz del ZIP.

## Trampas conocidas

- El entry HTML puede estar anidado (`public/index.html` con `server.js` al lado). Cualquier
  archivo auxiliar debe escribirse en el mismo directorio y referenciarse con ruta relativa,
  o el `<script src>` da 404 y el build offline no arranca.
- En la vista previa el origen es `localhost`, así que `isLocalhostUrl()` coincide con
  cualquier ruta de la página: en modo preview nunca se emula localmente, todo va al
  servidor virtual para poder grabarlo.
- `generateOfflineShimJs` devuelve un template literal enorme: las regex internas necesitan
  doble escape (`\\/`, `\\d`) y conviene comprobar `new Function(shim)` tras editarlo.
- Los exports pueden usar rutas relativas solo si el HTML de entrada es el documento raíz
  del hosting; el shim reescribe en runtime lo que el HTML estático no puede tocar.
- El shim decide interceptar `fetch`/XHR con la URL **ya reescrita** y `isLocalhostUrl`
  ignora el mismo origen: si no, en `localhost` cualquier asset relativo parecía backend.
- El iframe de vista previa solo recibe `allow-same-origin` cuando el juego usa
  workers/WASM o cuando el servidor es el Service Worker (lo necesita para interceptar).
- Vercel/serverless no puede mantener sesiones ni GBs de sprites: para preview con captura
  de API hace falta un host con Node persistente.
