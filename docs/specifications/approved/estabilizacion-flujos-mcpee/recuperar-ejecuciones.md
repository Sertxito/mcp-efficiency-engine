<!-- MCPEE functional specification; validation and review evidence in lifecycle.json -->
# Recuperar ejecuciones sin duplicar efectos

> Especificacion trazable. La validacion estructural no demuestra aceptacion del producto; consulta lifecycle.json para validacion y revision actuales.

Explicar bloqueos y conservar verificacion pendiente sin repetir efectos inciertos.

## Alcance
- Mejorar autorizacion, routing, contexto, indices, recuperacion y evidencia de MCPEE.

## Fuera de alcance
- No autoaprobar acciones de riesgo ni modificar League.
- No instalar dependencias, desplegar, publicar ni borrar datos automaticamente.

## Actores
- **ACT-001 - Persona usuaria:** Completar tareas de forma segura y comprensible.

## Casos de uso

### UC-004 - Recuperar ejecuciones sin duplicar efectos

**Actor:** Persona usuaria
**Objetivo:** Explicar bloqueos y conservar verificacion pendiente sin repetir efectos inciertos.
**Base:** propuesto
**Inicio:** Una ejecucion queda interrumpida o no puede completar su validacion.

#### Precondiciones
- Existe evidencia local del estado o del bloqueo de la ejecucion.

#### Flujo principal
1. MCPEE comunica el motivo y los pasos de recuperacion.
2. MCPEE conserva como pendiente cualquier verificacion que no se haya ejecutado.

#### Alternativas y errores
- Si el propietario de un bloqueo puede seguir activo, MCPEE no lo recupera automaticamente.

#### Resultado
- No se presenta la ausencia de cambios como prueba de disponibilidad de una aplicacion.

#### Reglas de negocio
- No se borran bloqueos, caches ni datos sin verificar titularidad y autorizacion.

#### Criterios de aceptacion
1. **Dado:** Una ejecucion activa o interrumpida tiene un resultado incierto. **Cuando:** Se solicita recuperar el trabajo. **Entonces:** MCPEE informa el estado y evita repetir automaticamente sus efectos.
2. **Dado:** No existen pruebas ejecutables para una modificacion. **Cuando:** MCPEE intenta cerrar la ejecucion. **Entonces:** La verificacion queda pendiente y se explican pasos para configurarla.

#### Fuentes
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:30](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L30): 4. **Cierre y ejecuciones interrumpidas.** Explicar por que una ejecucion no
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:43](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L43): - No borrar bloqueos, caches ni datos sin verificar titularidad y autorizacion.
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:60](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L60): - Probar recuperacion de ejecucion activa, interrumpida y bloqueo abandonado,

#### Casos previos necesarios
Ningun caso previo necesario.

#### Decisiones pendientes del caso
Ninguna registrada.

## Decisiones pendientes
Ninguna registrada.

## Cobertura de fuentes
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:12](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L12) - **covered** (UC-001, UC-002, UC-003, UC-004, UC-005): Los casos cubren los resultados propuestos.
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:40](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L40) - **covered** (UC-001, UC-004): Los casos conservan los limites de autorizacion y recuperacion.
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:50](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L50) - **covered** (UC-001, UC-002, UC-003, UC-004, UC-005): Los criterios de los casos preservan la validacion propuesta.

## Trazabilidad
- knowledge/sources/business/estabilizacion-flujos-mcpee.md: SHA-256 `fd942665d022e889421d407d245385a26d8555c392deadc4571070fe05a9f916`

[Indice del producto](spec.md)
