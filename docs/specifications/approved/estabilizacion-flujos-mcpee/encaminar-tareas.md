<!-- MCPEE functional specification; validation and review evidence in lifecycle.json -->
# Encaminar tareas con contexto aplicable

> Especificacion trazable. La validacion estructural no demuestra aceptacion del producto; consulta lifecycle.json para validacion y revision actuales.

Seleccionar la intencion y el contexto necesarios para la tarea solicitada.

## Alcance
- Mejorar autorizacion, routing, contexto, indices, recuperacion y evidencia de MCPEE.

## Fuera de alcance
- No autoaprobar acciones de riesgo ni modificar League.
- No instalar dependencias, desplegar, publicar ni borrar datos automaticamente.

## Actores
- **ACT-001 - Persona usuaria:** Completar tareas de forma segura y comprensible.

## Casos de uso

### UC-002 - Encaminar tareas con contexto aplicable

**Actor:** Persona usuaria
**Objetivo:** Seleccionar la intencion y el contexto necesarios para la tarea solicitada.
**Base:** propuesto
**Inicio:** La persona solicita arrancar y verificar una aplicacion.

#### Precondiciones
- La solicitud menciona como comunicar posibles errores.

#### Flujo principal
1. MCPEE determina la intencion principal de la solicitud.
2. MCPEE selecciona los contratos y fuentes aplicables y registra el modo de contexto.

#### Alternativas y errores
- Las tareas de cambios de producto conservan los contratos requeridos.

#### Resultado
- El contexto no incluye contratos ajenos a la tarea.

#### Reglas de negocio
- Mencionar posibles fallos no convierte por si solo un arranque en correccion de errores.

#### Criterios de aceptacion
1. **Dado:** Existen multiples especificaciones y se solicita arrancar una aplicacion. **Cuando:** La solicitud menciona posibles errores de arranque. **Entonces:** El routing y el contexto excluyen contenido no aplicable sin omitir contratos necesarios.

#### Fuentes
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:21](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L21): 2. **Intencion y contexto.** Una solicitud de arrancar y verificar una
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:56](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L56): - Probar una solicitud de arranque con mencion incidental de errores y multiples

#### Casos previos necesarios
Ningun caso previo necesario.

#### Decisiones pendientes del caso
Ninguna registrada.

## Decisiones pendientes
Ninguna registrada.

## Cobertura de fuentes
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:12](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L12) - **covered** (UC-001, UC-002, UC-003, UC-004, UC-005): Los casos cubren los resultados propuestos.
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:50](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L50) - **covered** (UC-001, UC-002, UC-003, UC-004, UC-005): Los criterios de los casos preservan la validacion propuesta.

## Trazabilidad
- knowledge/sources/business/estabilizacion-flujos-mcpee.md: SHA-256 `fd942665d022e889421d407d245385a26d8555c392deadc4571070fe05a9f916`

[Indice del producto](spec.md)
