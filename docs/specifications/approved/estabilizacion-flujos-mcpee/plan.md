# Estabilizar autorizacion y continuidad de flujos

[Canonical specification](spec.md)

Validation authorizes phase progression, not product acceptance or execution of risky commands.

## Design

### DESIGN-001
Reproducir la cancelacion de aprobacion en VS Code, corregir la causa demostrada y ofrecer recuperacion visible sin autorizar acciones ni repetir efectos inciertos.
Use cases: [UC-001](aprobar-acciones.md), [UC-004](recuperar-ejecuciones.md)
Paths: packages/mcp-server/src/server.js, packages/execution-engine/src/recoverable-sessions.js, tests/mcp-server.test.js, tests/recoverable-sessions.test.js, docs/COPILOT-EXECUTION.md

### DESIGN-002
Identificar solicitudes operativas por su intencion principal, seleccionar contratos aplicables y prescindir de CodeGraph solo donde no sea necesario.
Use cases: [UC-002](encaminar-tareas.md), [UC-003](operar-sin-indice.md)
Paths: packages/routing-engine/src/route.js, packages/spec-engine/src/intent.js, packages/cli/src/cli.js, tests/workflow-catalog-routing.test.js, tests/project.test.js, docs/KNOWLEDGE.md

### DESIGN-003
Distinguir evidencia solicitada, usada y no verificada en telemetria, cierre y documentacion, manteniendo las validaciones reales pendientes.
Use cases: [UC-004](recuperar-ejecuciones.md), [UC-005](informar-evidencia.md)
Paths: packages/cli/src/cli.js, packages/execution-engine/src/run-report.js, tests/project.test.js, tests/workflow-health.test.js, tests/unified-specification-workflow.test.js, docs/ARCHITECTURE.md, docs/OBSERVABILITY.md

## Verification

- **CHECK-001**: `node --test --test-concurrency=2 tests/mcp-server.test.js tests/recoverable-sessions.test.js tests/workflow-catalog-routing.test.js tests/workflow-health.test.js` — Las regresiones locales de autorizacion, recuperacion, routing y catalogo pasan sin autorizar acciones indebidamente.
- **CHECK-002**: `node --test --test-concurrency=2 tests/project.test.js tests/unified-specification-workflow.test.js` — Las comprobaciones de integracion, cierre y ciclo canonico pasan; cualquier fallo o prueba omitida se comunica.
- **CHECK-003** (manual): `Comprobar el flujo de autorizacion en VS Code real con una accion local segura y aprobacion explicita.` — Se observa la presentacion y el resultado del dialogo; si no es posible observarlo, la validacion permanece pendiente.

## Risks

- La causa de la cancelacion observada en VS Code no esta identificada; reproducirla antes de cambiar el protocolo y no afirmar exito sin prueba real.
- Un bloqueo de admision puede pertenecer a un proceso activo; no retirar bloqueos ni repetir acciones cuando exista incertidumbre.

## Open decisions
