# Daemon Organizador de Descargas (Windows 11)

![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)
![Platform Windows](https://img.shields.io/badge/platform-Windows%2010%2F11-0078D6)
![License MIT](https://img.shields.io/badge/license-MIT-blue)

Servicio local en **Node.js (ESM)** que vigila en tiempo real `%USERPROFILE%\Downloads` (y carpetas adicionales configurables como `Desktop` o `Pictures\Screenshots`), inspecciona archivos completados y los clasifica automáticamente según reglas declarativas en `rules.json`, con ícono en la bandeja del sistema, notificaciones nativas de Windows 11, detección de duplicados, cuarentena de seguridad e historial reversible.

---

## Características principales

- **Clasificación inteligente**: por extensión, palabras clave (`keywords`), expresiones regulares (`regex`), exclusiones (`excludeKeywords`, `excludeContentKeywords`) y modo `any` / `all`.
- **Inspección de contenido y metadatos**:
  - Lectura perezosa en memoria de las primeras páginas de archivos `.pdf` (`unpdf`) y vista previa de texto plano (`.txt`, `.md`, `.csv`, `.log`).
  - Extracción de fecha EXIF (`exifr`) en imágenes y etiquetas ID3/Vorbis (`music-metadata`) en audio.
  - Rutas destino dinámicas con plantillas `{YYYY}`, `{MM}`, `{DD}`, `{artist}`, `{album}`, `{genre}`, `{ext}` y sanitización estricta de segmentos para Windows.
- **Fallback opcional con IA**: soporte para **Ollama** local o **Google Gemini API** (desactivado por defecto) restringido a destinos permitidos y con renombrado opcional seguro.
- **Deduplicación por SHA-256**: compara tamaño y hash antes de renombrar colisiones, moviendo copias idénticas a `_Duplicados` (o eliminándolas).
- **Conversión automática de imágenes (`.webp` → `.png` / `.jpg`)**: convierte imágenes `.webp` usando `sharp` preservando orientación y metadatos, reemplazando el archivo original solo tras confirmar que la conversión fue exitosa.
- **Seguridad y cuarentena**: aísla extensiones riesgosas (`.bat`, `.cmd`, `.ps1`, `.vbs`, `.scr`, `.hta`, `.com`) y dobles extensiones disfrazadas (ej. `factura.pdf.exe`) en `_Cuarentena`, lee `Zone.Identifier` y soporta consulta opcional de hash en **VirusTotal v3**.
- **Limpieza automática por antigüedad (TTL)**: barrido periódico y manual hacia la Papelera de reciclaje de Windows o borrado permanente.
- **Integración nativa con Windows 11**:
  - Ícono personalizado en la bandeja del sistema (System Tray) con estado activo/pausado, organización manual, deshacer último movimiento, últimos destinos, recarga de reglas y acceso directo al log.
  - Notificaciones Toast nativas con botón **"Abrir carpeta"** y control anti-spam (`cooldownMs`).
- **Organización retroactiva e historial**: comandos CLI para organizar archivos existentes por lotes (`organize-now`), revertir movimientos (`undo`), consultar historial (`history`) y limpiar vencidos (`clean-ttl`).
- **Recarga en caliente**: editar `rules.json` aplica las reglas válidas al instante sin reiniciar el servicio.

---

## Arquitectura y flujo

```mermaid
flowchart TD
  W["Watcher multi-carpeta (chokidar)"] --> I{"Archivo temporal o ignorado"}
  I -- "Sí" --> S1["Omitir"]
  I -- "No" --> SEC["Escáner de seguridad"]
  SEC -- "Cuarentena" --> Q["Mover a _Cuarentena + Historial + Toast"]
  SEC -- "Seguro" --> CLS["Clasificador (Reglas -> Contenido -> IA opcional)"]
  CLS -- "Sin coincidencia" --> S2["Mantener en origen"]
  CLS -- "Coincidencia" --> TPL["Plantillas dinámicas (EXIF / Audio / Fecha)"]
  TPL --> MOV["FileMover (SHA-256 duplicados + reintentos Windows)"]
  MOV --> LOG["Historial JSON + Log rotativo + Bandeja / Toast"]
```

### Estructura del proyecto

- `src/index.js` — Punto de entrada del daemon, carga de `.env`, recarga en caliente de `rules.json`, PID file, bandeja del sistema, TTL y apagado controlado.
- `src/envLoader.js` — Carga automática y segura de variables desde `.env` al iniciar el daemon o el CLI (sin sobreescribir variables ya definidas en el entorno).
- `src/watcher.js` — Vigilancia multi-carpeta con `chokidar` (`awaitWriteFinish`, `depth: 0`), pausa/reanudación y pipeline por archivo.
- `src/classifier.js` — Motor de clasificación por extensión, `sourceDirs`, palabras clave, regex, exclusiones, contenido e IA opcional.
- `src/metadataExtractor.js` — Extracción en memoria de texto PDF (`unpdf`), texto plano, fechas EXIF (`exifr`) y etiquetas de audio (`music-metadata`).
- `src/templateResolver.js` — Resolución de plantillas dinámicas de destino y sanitización de nombres/segmentos para Windows.
- `src/aiClassifier.js` — Clasificador fallback opcional con Ollama o Gemini API.
- `src/duplicateDetector.js` — Comparación rápida por tamaño y digest SHA-256 por streaming.
- `src/imageConverter.js` — Conversión automática de imágenes (`.webp` a `.png` o `.jpg`) con `sharp`, manejo de colisiones y fallback seguro.
- `src/securityScanner.js` — Detección de dobles extensiones, extensiones riesgosas, `Zone.Identifier` y consulta de hash en VirusTotal v3.
- `src/historyStore.js` — Persistencia atómica en `logs/historial.json` y reversión (`undo`) individual o por lote.
- `src/ttlCleaner.js` — Políticas TTL de expiración hacia Papelera de reciclaje o borrado.
- `src/batchOrganizer.js` y `src/cli.js` — Organización retroactiva por lotes e interfaz CLI.
- `src/notifier.js` — Notificaciones Toast nativas de Windows 11.
- `src/trayManager.js` — Puente IPC (stdin/stdout JSON lines) con el host de bandeja en PowerShell.
- `src/fileMover.js` — Movimiento atómico, manejo de colisiones (`_YYYY-MM-DD_N`), soporte `EXDEV` y reintentos (`EBUSY`/`EPERM`/`EACCES`).
- `src/logger.js` — Logger secuencial rotativo en `logs/movimientos.log`.
- `src/config.js` — Validación de `rules.json` con `zod` (incluyendo anti-ReDoS y anti-traversal).
- `src/pathUtils.js` y `src/errors.js` — Validación segura de rutas y jerarquía de errores tipados.
- `scripts/tray-icon.ps1` y `assets/tray-*.ico` — Ícono de bandeja nativo Win32 (`ContextMenu`) con lector asíncrono no bloqueante.
- `scripts/launch-silent.vbs` — Lanzador oculto (`wscript.exe`) sin ventana de consola.
- `INSTALAR_SERVICIO.ps1` / `DESINSTALAR_SERVICIO.ps1` — Registro y eliminación de la tarea programada `DaemonDownloadsOrganizer`.

---

## Requisitos e instalación

- **Sistema operativo**: Windows 11 (o Windows 10 con PowerShell 5.1+ y .NET Framework 4.x).
- **Runtime**: Node.js `>= 20.0.0`.

1. Clonar el repositorio e instalar dependencias:
   ```powershell
   npm install
   ```
2. *(Opcional)* Si vas a usar Gemini o VirusTotal, copiá `.env.example` a `.env` (el daemon y el CLI lo cargan automáticamente al iniciar sin sobreescribir variables de entorno del sistema) o definí las variables en Windows (`GEMINI_API_KEY`, `VIRUSTOTAL_API_KEY`). Nunca guardes claves dentro de `rules.json`.
3. Instalar e iniciar el servicio en segundo plano (arranca automáticamente al iniciar sesión):
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\INSTALAR_SERVICIO.ps1
   ```
4. *(Opcional)* Ejecutar en primer plano para pruebas:
   ```powershell
   npm start
   ```

---

## Configuración (`rules.json`)

Las reglas se evalúan **de arriba hacia abajo** (la primera coincidencia gana).

### Reglas por defecto incluidas en `rules.json`

Las reglas se evalúan **de arriba hacia abajo** (la primera coincidencia gana). La configuración inicial organiza automáticamente 12 categorías dentro de `Downloads`:

| Orden | Regla | Destino | Alcance principal |
| --- | --- | --- | --- |
| 1 | `Estudios` | `Downloads\Estudios` | Documentos con palabras clave académicas (`universidad`, `parcial`, `guia`, `apunte`, etc.). |
| 2 | `Facturas y Comprobantes` | `Downloads\Facturas\{YYYY}-{MM}` | PDFs identificados por nombre o contenido fiscal (`CUIT`, `Factura A/B/C`, etc.). |
| 3 | `Instaladores y Comprimidos` | `Downloads\Instaladores` | `.exe`, `.msi`, `.msix`, `.zip`, `.rar`, `.7z`, `.tar`, `.gz`, `.iso`, `.apk`, etc. |
| 4 | `Videos` | `Downloads\Videos` | `.mp4`, `.mkv`, `.avi`, `.mov`, `.webm`, `.flv`, `.m4v`, subtítulos (`.srt`, `.vtt`, `.ass`, `.ssa`), etc. |
| 5 | `Imágenes` | `Downloads\Imagenes` | `.jpg`, `.png`, `.webp`, `.gif`, `.svg`, `.heic`, `.avif`, `.psd`, formatos RAW, etc. |
| 6 | `Audio` | `Downloads\Audio\{artist}` | `.mp3`, `.flac`, `.wav`, `.ogg`, `.m4a`, `.aac`, `.opus`, `.wma`, `.aiff`, etc. |
| 7 | `Libros y Ebooks` | `Downloads\Libros` | `.epub`, `.mobi`, `.azw`, `.azw3`, `.fb2`, `.djvu`, `.cbr`, `.cbz`. |
| 8 | `Fuentes` | `Downloads\Fuentes` | `.ttf`, `.otf`, `.woff`, `.woff2`, `.eot`, `.fon`. |
| 9 | `Documentos Generales` | `Downloads\Documentos` | `.pdf`, `.doc`, `.docx`, `.xls`, `.xlsx`, `.ppt`, `.pptx`, `.odt`, `.txt`, `.md`, `.csv`, etc. |
| 10 | `Código y Datos` | `Downloads\Codigo` | `.json`, `.xml`, `.yaml`, `.sql`, `.html`, `.css`, `.js`, `.ts`, `.py`, `.java`, `.go`, `.rs`, etc. |
| 11 | `Diseño 3D y CAD` | `Downloads\Diseno3D` | `.stl`, `.obj`, `.3mf`, `.fbx`, `.glb`, `.gltf`, `.blend`, `.dwg`, `.dxf`. |
| 12 | `Torrents` | `Downloads\Torrents` | `.torrent`. |

### Campos de cada regla (`rules[]`)

| Campo | Requerido | Descripción |
| --- | --- | --- |
| `name` | Sí | Nombre descriptivo de la regla (usado en logs, historial y notificaciones). |
| `destination` | Sí | Ruta relativa a `%USERPROFILE%` (admite plantillas como `Downloads\Imagenes\{YYYY}\{MM}`). |
| `extensions` | Sí | Lista de extensiones en minúscula con punto inicial (ej. `[".pdf", ".docx"]`). |
| `sourceDirs` | No | Lista de carpetas origen permitidas para la regla (útil con múltiples `watchDirs`). |
| `keywords` | No | Palabras clave que deben aparecer en el nombre del archivo (sin extensión). |
| `excludeKeywords` | No | Palabras que descartan la regla si aparecen en el nombre. |
| `regex` | No | Expresiones regulares evaluadas sobre el nombre del archivo (sin extensión). |
| `contentKeywords` | No | Palabras clave evaluadas sobre el texto extraído del archivo (PDF/texto plano). |
| `contentRegex` | No | Expresiones regulares evaluadas sobre el texto extraído del archivo. |
| `excludeContentKeywords` | No | Palabras que descartan la regla si aparecen en el contenido. |
| `matchMode` | No | `"any"` (por defecto, basta un criterio positivo) o `"all"` (todos los criterios definidos deben coincidir). |
| `caseSensitive` | No | `false` por defecto (ignora mayúsculas y tildes). |

### Variables soportadas en `destination`

`{YYYY}`, `{MM}`, `{DD}`, `{artist}`, `{album}`, `{genre}`, `{ext}`.

- En imágenes se prioriza la fecha EXIF (`DateTimeOriginal` / `CreateDate`) con fallback a la fecha de modificación del archivo.
- En audio se leen etiquetas ID3/Vorbis con `"Desconocido"` como valor por defecto.
- Todos los segmentos se sanitizan para Windows (caracteres prohibidos, puntos finales y nombres reservados como `CON` o `NUL`) y se validan contra *path traversal*.

### Secciones principales de `settings`

- `watchDirs`: lista de carpetas relativas a `%USERPROFILE%` a vigilar (ej. `["Downloads", "Desktop"]`).
- `contentInspection`: controla la lectura perezosa de PDFs y texto (`enabled`, `pdfMaxPages`, `maxFileSizeBytes`, `maxTextChars`, `textExtensions`).
- `aiFallback`: clasificación opcional con `ollama` o `gemini` cuando ninguna regla estática coincide (`enabled: false` por defecto).
- `deduplication`: detección de copias idénticas por SHA-256 (`action`: `"move"`, `"delete"` o `"rename"`).
- `ttlPolicies`: limpieza automática programada por antigüedad (`action`: `"recycle"` o `"delete"`).
- `history`: historial persistente para deshacer movimientos (`logs/historial.json`, `maxEntries`).
- `notifications` y `tray`: notificaciones Toast nativas y control desde la bandeja del sistema.
- `security`: cuarentena para extensiones riesgosas, doble extensión y consulta opcional de hash SHA-256 en VirusTotal v3.
- `imageConversion`: conversión automática de imágenes (`enabled`, `sourceExtensions`, `targetFormat`: `"png"` o `"jpg"`, `quality`, `deleteOriginal`, `maxFileSizeBytes`).

---

## Comandos CLI

```powershell
# Organizar archivos existentes en las carpetas vigiladas
npm run organize-now -- --dry-run   # Simula sin mover archivos
npm run organize-now                # Ejecuta la organización como un lote reversible

# Deshacer movimientos
npm run undo                        # Revierte el último movimiento
npm run undo -- --count 3           # Revierte los últimos 3 movimientos
npm run undo -- --batch             # Revierte todo el último lote completo

# Consultar historial reciente o ejecutar limpieza TTL bajo demanda
npm run history
npm run clean-ttl -- --dry-run
```

---

## Control del servicio en Windows

- **Bandeja del sistema**: clic derecho o clic izquierdo sobre el ícono azul en la barra de tareas para **Pausar/Reanudar**, **Organizar ahora**, **Deshacer último movimiento**, abrir **Últimos movimientos**, **Recargar reglas** o **Salir**.
- **Ver logs en tiempo real**:
  ```powershell
  Get-Content .\logs\movimientos.log -Wait -Tail 30
  ```
- **Estado / detener / iniciar tarea programada**:
  ```powershell
  Get-ScheduledTask -TaskName DaemonDownloadsOrganizer
  Stop-ScheduledTask -TaskName DaemonDownloadsOrganizer
  Start-ScheduledTask -TaskName DaemonDownloadsOrganizer
  ```
- **Desinstalar por completo** (detiene Node, el host de bandeja y elimina la tarea):
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\DESINSTALAR_SERVICIO.ps1
  ```

---

## Seguridad y privacidad

- Validación estricta de rutas relativas con `resolveSafePath` (bloquea rutas absolutas, bytes nulos y `..`).
- Validación de expresiones regulares contra patrones ReDoS de cuantificadores anidados.
- Invocaciones a PowerShell/Explorer mediante `execFile`/`spawn` con arreglos de argumentos y variables de entorno (sin interpolación de comandos).
- Las claves de API (`GEMINI_API_KEY`, `VIRUSTOTAL_API_KEY`) se leen exclusivamente desde variables de entorno y nunca se escriben en logs ni en `rules.json`. VirusTotal consulta únicamente el hash SHA-256 sin subir archivos.

---

## Pruebas y cobertura

```powershell
npm test
npm run verify
```

---

## Contribuir

Las contribuciones son bienvenidas. Revisá [CONTRIBUTING.md](CONTRIBUTING.md) para conocer los estándares del proyecto, cómo correr la suite de pruebas y las guías para Pull Requests.

---

## Licencia

Distribuido bajo licencia **MIT**. Consultá [LICENSE](LICENSE) para más detalles.
