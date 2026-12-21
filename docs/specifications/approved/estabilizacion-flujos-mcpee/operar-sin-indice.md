<!-- MCPEE functional specification; validation and review evidence in lifecycle.json -->
# Operar con indice no disponible

> Especificacion trazable. La validacion estructural no demuestra aceptacion del producto; consulta lifecycle.json para validacion y revision actuales.

Continuar operaciones que no necesitan consultar codigo cuando CodeGraph no esta disponible.

## Alcance
- Mejorar autorizacion, routing, contexto, indices, recuperacion y evidencia de MCPEE.

## Fuera de alcance
- No autoaprobar acciones de riesgo ni modificar League.
- No instalar dependencias, desplegar, publicar ni borrar datos automaticamente.

## Actores
- **ACT-001 - Persona usuaria:** Completar tareas de forma segura y comprensible.

## Casos de uso

### UC-003 - Operar con indice no disponible

**Actor:** Persona usuaria
**Objetivo:** Continuar operaciones que no necesitan consultar codigo cuando CodeGraph no esta disponible.
**Base:** propuesto
**Inicio:** La persona solicita una operacion local que no requiere consultar codigo.

#### Precondiciones
- El indice CodeGraph local no esta disponible.

#### Flujo principal
1. MCPEE determina si la operacion necesita el indice de codigo.
2. Si no lo necesita, comunica la evidencia ausente y continua sin inventarla.

#### Alternativas y errores
- Si la operacion requiere el indice, MCPEE conserva su comprobacion y comunica el bloqueo.

#### Resultado
- La evidencia no disponible no se presenta como verificada.

#### Reglas de negocio
- Se mantienen las comprobaciones necesarias para objetivos explicitos y cambios de codigo.

#### Criterios de aceptacion
1. **Dado:** CodeGraph no esta disponible. **Cuando:** La operacion no requiere consultar codigo. **Entonces:** La ausencia del indice se comunica sin impedir esa operacion.
2. **Dado:** CodeGraph no esta disponible. **Cuando:** La operacion requiere el indice de codigo. **Entonces:** La comprobacion requerida permanece activa y el bloqueo se informa.

#### Fuentes
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:26](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L26): 3. **Indices y dependencias.** Una operacion que no necesite consultar codigo
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:58](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L58): - Probar CodeGraph ausente tanto para una operacion que no lo necesita como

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
