<!-- MCPEE functional specification; validation and review evidence in lifecycle.json -->
# Autorizar acciones sin decisiones invisibles

> Especificacion trazable. La validacion estructural no demuestra aceptacion del producto; consulta lifecycle.json para validacion y revision actuales.

Resolver autorizaciones con resultados distinguibles y recuperacion visible.

## Alcance
- Mejorar autorizacion, routing, contexto, indices, recuperacion y evidencia de MCPEE.

## Fuera de alcance
- No autoaprobar acciones de riesgo ni modificar League.
- No instalar dependencias, desplegar, publicar ni borrar datos automaticamente.

## Actores
- **ACT-001 - Persona usuaria:** Completar tareas de forma segura y comprensible.

## Casos de uso

### UC-001 - Autorizar acciones sin decisiones invisibles

**Actor:** Persona usuaria
**Objetivo:** Resolver autorizaciones con resultados distinguibles y recuperacion visible.
**Base:** propuesto
**Inicio:** Una accion requiere autorizacion humana.

#### Precondiciones
- El cliente admite una solicitud interactiva de autorizacion.

#### Flujo principal
1. MCPEE solicita la autorizacion para la accion concreta.
2. MCPEE comunica la decision o el fallo del canal sin atribuir una decision no observada.

#### Alternativas y errores
- Si el canal falla o se cancela sin decision, la accion permanece sin autorizar y se informa como recuperar el estado.

#### Resultado
- Una accion de resultado incierto no se repite automaticamente.

#### Reglas de negocio
- No se autoaprueban comandos arbitrarios ni operaciones de riesgo.

#### Criterios de aceptacion
1. **Dado:** Una solicitud de autorizacion esta pendiente. **Cuando:** El canal devuelve cancelacion sin decision. **Entonces:** La accion no se autoriza y no se presenta la cancelacion como rechazo humano.
2. **Dado:** Una autorizacion se solicita en VS Code real. **Cuando:** La persona resuelve el dialogo visible. **Entonces:** Se registra el resultado observado y no se declara exito si el canal falla.

#### Fuentes
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:14](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L14): 1. **Aprobaciones y recuperacion.** Cuando una accion requiera autorizacion,
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:42](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L42): - No autoaprobar comandos arbitrarios, instalaciones ni operaciones de riesgo.
- [knowledge/sources/business/estabilizacion-flujos-mcpee.md:52](../../../../knowledge/sources/business/estabilizacion-flujos-mcpee.md#L52): - Reproducir aprobacion aceptada, rechazada, cancelada y canal no disponible;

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
