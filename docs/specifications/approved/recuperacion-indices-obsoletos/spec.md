<!-- MCPEE functional specification; validation and review evidence in lifecycle.json -->
# Recuperacion de indices obsoletos

> Especificacion trazable. La validacion estructural no demuestra aceptacion del producto; consulta lifecycle.json para validacion y revision actuales.

Evitar que evidencia automatica obsoleta impida iniciar tareas sin modificar archivos, conservando controles.

## Alcance
- Excluir directorios generados .next de futuras indexaciones.
- Informar de evidencia automatica obsoleta y permitir continuar tareas sin cambios en archivos, conservando las verificaciones explicitas.

## Fuera de alcance
- No modificar proyectos de prueba ni borrar archivos o caches.
- No relajar aprobaciones, instalar, desplegar o publicar automaticamente.
- La visibilidad de aprobaciones en VS Code requiere una prueba independiente.

## Actores
- **ACT-001 - Persona usuaria:** Iniciar tareas locales sin bloqueos causados por evidencia automatica obsoleta.

## Casos de uso

- [continuar-con-indice-obsoleto](continuar-con-indice-obsoleto.md) - Continuar una tarea local con evidencia obsoleta

## Decisiones pendientes
Ninguna registrada.

## Cobertura de fuentes
- [knowledge/sources/business/recuperacion-indices-obsoletos.md:3](../../../../knowledge/sources/business/recuperacion-indices-obsoletos.md#L3) - **covered** (UC-001): Define la recuperacion y sus controles.
- [knowledge/sources/business/recuperacion-indices-obsoletos.md:12](../../../../knowledge/sources/business/recuperacion-indices-obsoletos.md#L12) - **out-of-scope** (-): Describe limites y fuentes; no agrega requisitos.
- [knowledge/sources/business/recuperacion-indices-obsoletos.md:18](../../../../knowledge/sources/business/recuperacion-indices-obsoletos.md#L18) - **out-of-scope** (-): Describe limites y fuentes; no agrega requisitos.

## Trazabilidad
- knowledge/sources/business/recuperacion-indices-obsoletos.md: SHA-256 `f7ac85764ba40e79a36e29a06f6343740b4d18d6ec61402e879f54ec91aaf20c`

[Decisions / Decisiones](decisions.md) · [Project workspace / Espacio del proyecto](../../README.md)
