<!-- MCPEE functional specification; validation and review evidence in lifecycle.json -->
# Recuperacion de ejecucion MCPEE

> Especificacion trazable. La validacion estructural no demuestra aceptacion del producto; consulta lifecycle.json para validacion y revision actuales.

Permitir continuar de forma explicita y segura cuando mcpee_run no esta disponible.

## Alcance
- Ofrecer una alternativa local para la consulta Git y la ejecucion con CLI cuando falla mcpee_run.

## Fuera de alcance
- No realizar push ni operaciones destructivas automaticamente.
- No incluir la importacion de borradores ni la optimizacion de sincronizacion.

## Actores
- **ACT-001 - Persona usuaria:** Continuar su tarea en el proyecto correcto sin perder protecciones.

## Casos de uso

- [continuar-ejecucion-local](continuar-ejecucion-local.md) - Continuar una tarea con MCPEE local

## Decisiones pendientes
Ninguna registrada.

## Cobertura de fuentes
- [knowledge/sources/business/recuperacion-mcpee.md:3](../../../../knowledge/sources/business/recuperacion-mcpee.md#L3) - **covered** (UC-001): El caso cubre la continuacion local y sus protecciones.
- [knowledge/sources/business/recuperacion-mcpee.md:18](../../../../knowledge/sources/business/recuperacion-mcpee.md#L18) - **out-of-scope** (-): Referencias al comportamiento existente, no requisitos adicionales.
- [knowledge/sources/business/recuperacion-mcpee.md:27](../../../../knowledge/sources/business/recuperacion-mcpee.md#L27) - **out-of-scope** (-): Relaciona expresamente trabajo que no pertenece a este corte.

## Trazabilidad
- knowledge/sources/business/recuperacion-mcpee.md: SHA-256 `63fe1f97239d7757370ebc9d1c188a1c3532f338be4e7f89f3a05f9b36b883ed`

[Decisions / Decisiones](decisions.md) · [Project workspace / Espacio del proyecto](../../README.md)
