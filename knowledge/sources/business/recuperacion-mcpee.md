# Recuperacion cuando mcpee_run no esta disponible

## Alcance aprobado

Cuando `mcpee_run` no este disponible, MCPEE debe identificar el proyecto
correcto, explicar el fallo y ofrecer una continuacion local explicita.

Para consultar Git utilizara el `repo-status` local existente. Para ejecutar
una tarea utilizara el CLI local si esta disponible y conserva las mismas
protecciones, incluida la aprobacion de cambios sensibles y transferencias.
Si tampoco funciona, mostrara el bloqueo real sin afirmar que se ejecuto nada.
Nunca hara push ni operaciones destructivas automaticamente.

La aprobacion explicita del propietario para este primer alcance se dio el
2026-12-02. El registro y la validacion de la especificacion son pasos
separados; este documento no acredita que se hayan completado.

## Fuentes de comportamiento existente

- [Contrato de ejecucion generado](../../../packages/copilot-renderer/src/render.js):
  pide informar cuando `mcpee_run` no esta disponible.
- [Ejecucion de Copilot](../../../docs/COPILOT-EXECUTION.md): documenta
  inspeccion Git local, autorizaciones y recuperacion desde el terminal.
- [Comandos](../../../docs/COMMANDS.md): documenta `mcpee repo-status` y
  `mcpee run`.

## Fuera de alcance de este primer corte

La importacion de borradores, la optimizacion de sincronizacion y la
recuperacion de ejecuciones interrumpidas forman parte del plan mas amplio,
pero no se incluyen en esta aprobacion.
