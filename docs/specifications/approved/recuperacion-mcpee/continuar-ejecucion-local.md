<!-- MCPEE functional specification; validation and review evidence in lifecycle.json -->
# Continuar una tarea con MCPEE local

> Especificacion trazable. La validacion estructural no demuestra aceptacion del producto; consulta lifecycle.json para validacion y revision actuales.

Continuar una tarea cuando el servidor MCPEE no esta disponible.

## Alcance
- Ofrecer una alternativa local para la consulta Git y la ejecucion con CLI cuando falla mcpee_run.

## Fuera de alcance
- No realizar push ni operaciones destructivas automaticamente.
- No incluir la importacion de borradores ni la optimizacion de sincronizacion.

## Actores
- **ACT-001 - Persona usuaria:** Continuar su tarea en el proyecto correcto sin perder protecciones.

## Casos de uso

### UC-001 - Continuar una tarea con MCPEE local

**Actor:** Persona usuaria
**Objetivo:** Continuar una tarea cuando el servidor MCPEE no esta disponible.
**Base:** documentado
**Inicio:** La herramienta mcpee_run no esta disponible en el proyecto.

#### Precondiciones
- La persona usuaria ha solicitado una tarea en un proyecto concreto.

#### Flujo principal
1. Identificar el proyecto correcto y explicar que mcpee_run no esta disponible.
2. Ofrecer la continuacion local explicita adecuada para la tarea.
3. Para consultar Git utilizar repo-status local; para ejecutar una tarea utilizar el CLI local disponible con sus protecciones.

#### Alternativas y errores
- Si la alternativa local tampoco funciona, mostrar el bloqueo real sin afirmar que se ejecuto la tarea.

#### Resultado
- La persona conoce el resultado observado o el bloqueo que impide continuar.

#### Reglas de negocio
- El CLI conserva la aprobacion de cambios sensibles y transferencias.
- No realizar push ni operaciones destructivas automaticamente.

#### Criterios de aceptacion
1. **Dado:** mcpee_run no esta disponible para una consulta Git. **Cuando:** Se identifica el proyecto de la tarea. **Entonces:** Se ofrece repo-status local y se informa su resultado real.
2. **Dado:** mcpee_run no esta disponible para una tarea de ejecucion. **Cuando:** Se usa el CLI local disponible. **Entonces:** Se mantienen las protecciones y aprobaciones requeridas.
3. **Dado:** No esta disponible ni la herramienta ni la alternativa local. **Cuando:** Se intenta continuar la tarea. **Entonces:** Se informa el fallo real sin afirmar que se ejecuto.

#### Fuentes
- [knowledge/sources/business/recuperacion-mcpee.md:5](../../../../knowledge/sources/business/recuperacion-mcpee.md#L5): Cuando `mcpee_run` no este disponible, MCPEE debe identificar el proyecto
- [knowledge/sources/business/recuperacion-mcpee.md:8](../../../../knowledge/sources/business/recuperacion-mcpee.md#L8): Para consultar Git utilizara el `repo-status` local existente.

#### Casos previos necesarios
Ningun caso previo necesario.

#### Decisiones pendientes del caso
Ninguna registrada.

## Decisiones pendientes
Ninguna registrada.

## Cobertura de fuentes
- [knowledge/sources/business/recuperacion-mcpee.md:3](../../../../knowledge/sources/business/recuperacion-mcpee.md#L3) - **covered** (UC-001): El caso cubre la continuacion local y sus protecciones.

## Trazabilidad
- knowledge/sources/business/recuperacion-mcpee.md: SHA-256 `63fe1f97239d7757370ebc9d1c188a1c3532f338be4e7f89f3a05f9b36b883ed`

[Indice del producto](spec.md)
