<!-- MCPEE functional specification; validation and review evidence in lifecycle.json -->
# Informar evidencia y cobertura reales

> Especificacion trazable. La validacion estructural no demuestra aceptacion del producto; consulta lifecycle.json para validacion y revision actuales.

Mantener coherentes la documentacion, la telemetria y la evidencia de ejecucion.

## Alcance
- Mejorar autorizacion, routing, contexto, indices, recuperacion y evidencia de MCPEE.

## Fuera de alcance
- No autoaprobar acciones de riesgo ni modificar League.
- No instalar dependencias, desplegar, publicar ni borrar datos automaticamente.

## Actores
- **ACT-001 - Persona usuaria:** Completar tareas de forma segura y comprensible.

## Casos de uso

### UC-005 - Informar evidencia y cobertura reales

**Actor:** Persona usuaria
**Objetivo:** Mantener coherentes la documentacion, la telemetria y la evidencia de ejecucion.
**Base:** propuesto
**Inicio:** MCPEE informa del resultado de un workflow o de su contexto.

#### Precondiciones
- Existen eventos o comprobaciones de la ejecucion.

#### Flujo principal
1. MCPEE registra el modo de contexto solicitado y el utilizado.
2. MCPEE distingue la seleccion de un workflow de su ejecucion integral y aceptacion.

#### Alternativas y errores
- Si una comprobacion no se ha ejecutado, MCPEE la comunica como no verificada.

#### Resultado
- La documentacion refleja el comportamiento verificado de autorizaciones e impacto.

#### Reglas de negocio
- No se presentan resultados no verificados como exitosos.

#### Criterios de aceptacion
1. **Dado:** Un workflow ha sido seleccionado pero no ejecutado integralmente. **Cuando:** Se informa su cobertura. **Entonces:** La seleccion no se presenta como ejecucion integral ni como aceptacion.

#### Fuentes
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:7](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L7): Permitir que las personas completen tareas en MCPEE sin bloqueos o solicitudes
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:36](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L36): 5. **Evidencia y documentacion.** Corregir las discrepancias demostradas
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:62](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L62): - Comprobar resultados con pruebas focalizadas y recorridos completos por

#### Casos previos necesarios
Ningun caso previo necesario.

#### Decisiones pendientes del caso
Ninguna registrada.

## Decisiones pendientes
Ninguna registrada.

## Cobertura de fuentes
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:5](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L5) - **covered** (UC-005): El objetivo exige evidencia de resultado verificable.
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:12](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L12) - **covered** (UC-001, UC-002, UC-003, UC-004, UC-005): Los casos cubren los resultados propuestos.
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:50](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L50) - **covered** (UC-001, UC-002, UC-003, UC-004, UC-005): Los criterios de los casos preservan la validacion propuesta.

## Trazabilidad
- knowledge/sources/business/estabilizacion-flujos-mcpee.md: SHA-256 `fd942665d022e889421d407d245385a26d8555c392deadc4571070fe05a9f916`

[Indice del producto](spec.md)
