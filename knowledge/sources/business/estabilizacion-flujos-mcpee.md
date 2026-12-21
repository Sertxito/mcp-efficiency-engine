# Propuesta: estabilizacion de flujos MCPEE

Estado: propuesta para revision; no constituye una especificacion aprobada.

## Objetivo y alcance

Permitir que las personas completen tareas en MCPEE sin bloqueos o solicitudes
innecesarias, manteniendo las autorizaciones y sin presentar resultados no
verificados como exitosos. El producto afectado es MCPEE; League es solamente
un proyecto de prueba.

## Resultados propuestos

1. **Aprobaciones y recuperacion.** Cuando una accion requiera autorizacion,
   mantener la accion detenida hasta una decision valida. Distinguir rechazo
   explicito de fallo, cancelacion o indisponibilidad del canal; no atribuir
   estos ultimos a la persona. Mostrar el estado y una via de recuperacion que
   no repita acciones de resultado incierto. Verificar la presentacion y el
   resultado en VS Code real; una respuesta de cancelacion por si sola no
   demuestra que el dialogo llego a mostrarse.
2. **Intencion y contexto.** Una solicitud de arrancar y verificar una
   aplicacion no debe convertirse en correccion de errores por mencionar que
   hay que comunicar posibles fallos. Seleccionar solo contratos y fuentes
   aplicables, conservando el contexto exigido para cambios de producto.
   Registrar el modo de contexto solicitado y el realmente utilizado.
3. **Indices y dependencias.** Una operacion que no necesite consultar codigo
   no debe fallar solo porque CodeGraph no este disponible. Comunicar la
   evidencia ausente y mantener las comprobaciones necesarias para objetivos
   explicitos, modificacion de codigo y contratos aplicables.
4. **Cierre y ejecuciones interrumpidas.** Explicar por que una ejecucion no
   puede completarse y como continuar sin repetir efectos inciertos. No
   recuperar automaticamente un bloqueo mientras su propietario pueda estar
   activo. Si no existen pruebas ejecutables, conservar la verificacion como
   pendiente y proporcionar pasos para configurarla. No confundir ausencia de
   cambios con verificacion de que una aplicacion responde.
5. **Evidencia y documentacion.** Corregir las discrepancias demostradas
   entre pruebas, telemetria, documentacion y comportamiento. Mantener
   diferenciadas seleccion de un workflow, ejecucion integral y aceptacion.

## Limites

- No autoaprobar comandos arbitrarios, instalaciones ni operaciones de riesgo.
- No borrar bloqueos, caches ni datos sin verificar titularidad y autorizacion.
- No instalar dependencias, desplegar, publicar ni modificar League como parte
  de esta propuesta. Las pruebas reales requieren autorizaciones propias cuando
  ejecuten acciones de riesgo o transfieran informacion fuera del entorno.
- No modificar ni invalidar especificaciones aprobadas sin su procedimiento de
  revision. Esta propuesta no autoriza cambios de implementacion por si sola.

## Criterios de validacion propuestos

- Reproducir aprobacion aceptada, rechazada, cancelada y canal no disponible;
  ninguna cancelacion se presenta como rechazo humano ni autoriza la accion.
- Probar en VS Code real que una solicitud de autorizacion se presenta y puede
  resolverse; si el host no lo permite, registrar el fallo y no declarar exito.
- Probar una solicitud de arranque con mencion incidental de errores y multiples
  especificaciones: el routing y el contexto excluyen contenido no aplicable.
- Probar CodeGraph ausente tanto para una operacion que no lo necesita como
  para una que si lo necesita, preservando los controles de esta ultima.
- Probar recuperacion de ejecucion activa, interrumpida y bloqueo abandonado,
  ademas de cierre con y sin verificaciones ejecutables.
- Comprobar resultados con pruebas focalizadas y recorridos completos por
  familia de workflow; informar cuales quedan sin verificar.

## Evidencia local

- [Aprobacion MCP](../../../packages/mcp-server/src/server.js): la respuesta
  `cancel` se trata como fallo sin decision; el caso real devolvio esa respuesta
  rapidamente, sin evidencia de presentacion visual.
- [Routing](../../../packages/routing-engine/src/route.js) y
  [reglas de routing](../../../catalog/routing/routing-rules.json): coincidencias
  lexicas explican la seleccion observada de correccion de errores.
- [Contexto aprobado](../../../packages/spec-engine/src/brownfield.js):
  construccion del contexto de especificaciones y su limite.
- [Cierre y telemetria](../../../packages/cli/src/cli.js):
  verificaciones posteriores a cambios y registro del modo de contexto.
- [Informe de ejecucion](../../../packages/execution-engine/src/run-report.js):
  una validacion puede ser no aplicable cuando no hubo cambios de archivos.
- [Arquitectura](../../../docs/ARCHITECTURE.md) y
  [hook de ejecucion](../../../packages/execution-engine/src/copilot.js):
  la descripcion de autorizaciones e impacto difiere del comportamiento actual.
- [Prueba del catalogo](../../../tests/workflow-health.test.js):
  la expectativa de 31 workflows no coincide con los 32 observados.

La causa raiz de la cancelacion de VS Code y la cobertura real de extremo a
extremo de todos los workflows siguen sin establecerse.
