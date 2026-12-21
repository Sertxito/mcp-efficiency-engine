<!-- MCPEE functional specification; validation and review evidence in lifecycle.json -->
# Continuar una tarea local con evidencia obsoleta

> Especificacion trazable. La validacion estructural no demuestra aceptacion del producto; consulta lifecycle.json para validacion y revision actuales.

Continuar una tarea sin cambios en archivos y conocer la evidencia no disponible.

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

### UC-001 - Continuar una tarea local con evidencia obsoleta

**Actor:** Persona usuaria
**Objetivo:** Continuar una tarea sin cambios en archivos y conocer la evidencia no disponible.
**Base:** documentado
**Inicio:** La persona solicita arrancar una aplicacion local.

#### Precondiciones
- El indice contiene un resultado automatico que ya no existe.

#### Flujo principal
1. MCPEE identifica la evidencia automatica obsoleta y comunica su indisponibilidad.
2. MCPEE permite continuar la tarea sin alterar archivos.
3. La siguiente indexacion excluye los directorios generados .next.

#### Alternativas y errores
- Si se solicita explicitamente un archivo inexistente, MCPEE mantiene la comprobacion estricta y comunica el error.

#### Resultado
- La evidencia obsoleta no se presenta como verificada.

#### Reglas de negocio
- Las verificaciones de objetivos de modificacion y las aprobaciones no se eluden.

#### Criterios de aceptacion
1. **Dado:** El indice contiene archivos generados .next desaparecidos. **Cuando:** Se solicita arrancar una aplicacion sin editar archivos. **Entonces:** La evidencia no disponible se comunica y no impide continuar la tarea.
2. **Dado:** Se requiere modificar un objetivo existente o comprobar un archivo solicitado explicitamente. **Cuando:** Su evidencia no es valida. **Entonces:** Las comprobaciones y autorizaciones existentes permanecen vigentes.
3. **Dado:** Se sincronizan fuentes con un directorio .next. **Cuando:** Se construye el inventario. **Entonces:** Los archivos generados de .next no se incluyen.

#### Fuentes
- [knowledge/sources/business/recuperacion-indices-obsoletos.md:5](../../../../knowledge/sources/business/recuperacion-indices-obsoletos.md#L5): MCPEE excluye los directorios generados `.next` de futuras indexaciones.
- [knowledge/sources/business/recuperacion-indices-obsoletos.md:10](../../../../knowledge/sources/business/recuperacion-indices-obsoletos.md#L10): modificacion conserva sus controles; no se ocultan errores de integridad.

#### Casos previos necesarios
Ningun caso previo necesario.

#### Decisiones pendientes del caso
Ninguna registrada.

## Decisiones pendientes
Ninguna registrada.

## Cobertura de fuentes
- [knowledge/sources/business/recuperacion-indices-obsoletos.md:3](../../../../knowledge/sources/business/recuperacion-indices-obsoletos.md#L3) - **covered** (UC-001): Define la recuperacion y sus controles.

## Trazabilidad
- knowledge/sources/business/recuperacion-indices-obsoletos.md: SHA-256 `f7ac85764ba40e79a36e29a06f6343740b4d18d6ec61402e879f54ec91aaf20c`

[Indice del producto](spec.md)
