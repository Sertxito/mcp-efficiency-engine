# Implementacion de recuperacion local

[Canonical specification](spec.md)
[Validated technical plan](plan.md)

Validation authorizes phase progression, not product acceptance or execution of risky commands.

## Dependency-ordered work

- [ ] **TASK-001**: Ofrecer continuacion local explicita sin eludir autorizaciones y verificar las instrucciones generadas. | Kind: implementation | Cases: [UC-001](continuar-ejecucion-local.md) | Paths: packages/copilot-renderer/src/render.js, tests/project.test.js | Depends on: none | Checks: CHECK-001
- [ ] **TASK-002**: Documentar la recuperacion local y sus limitaciones observables. | Kind: documentation | Related cases (traceability only): [UC-001](continuar-ejecucion-local.md) | Paths: docs/COPILOT-EXECUTION.md | Depends on: TASK-001 | Checks: CHECK-001

## Open decisions
