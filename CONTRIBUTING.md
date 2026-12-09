# Guía de Contribución

¡Gracias por contribuir a **daemon-downloads**!

## Requisitos del entorno

- **Windows 10 / 11** (los módulos de bandeja, notificaciones Toast y papelera usan APIs nativas de Windows).
- **Node.js `>= 20.0.0`** (`npm ci` para instalar dependencias).

## Cómo ejecutar pruebas

```powershell
npm test
npm run verify
```

Los tests usan el runner nativo `node:test` (`node --test`) y no requieren servicios externos ni permisos de administrador.

## Estándares de código y seguridad

- **ESM puro** (`"type": "module"`), formateo consistente según `.editorconfig` (2 espacios, sin punto y coma en JS, LF en archivos de código y CRLF en `.ps1`/`.vbs`).
- **Seguridad ante todo**:
  - Validar rutas relativas con `resolveSafePath` (`src/pathUtils.js`).
  - No interpolar variables de usuario en comandos PowerShell (`execFile`/`spawn` con argumentos en arreglo o variables de entorno).
  - Nunca subir claves de API, archivos `.env`, archivos de `logs/` ni rutas o keywords personales al repositorio.
- **Cobertura**: cualquier cambio funcional o nueva regla debe incluir o actualizar tests en `test/*.test.js` y pasar `npm run verify`.

## Convención de commits y Pull Requests

Usá mensajes claros con prefijos tipo Conventional Commits (`feat:`, `fix:`, `refactor:`, `docs:`, `test:`, `chore:`) y completá la plantilla de Pull Request al abrir un PR hacia `main`.
