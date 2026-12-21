# Corregir evidencia automatica obsoleta

[Canonical specification](spec.md)
[Validated technical plan](plan.md)

Validation authorizes phase progression, not product acceptance or execution of risky commands.

## Dependency-ordered work

- [ ] **TASK-001**: Excluir artefactos .next y distinguir evidencia automatica obsoleta de objetivos explicitamente solicitados. | Cases: [UC-001](continuar-con-indice-obsoleto.md) | Paths: packages/source-engine/src/sync.js, packages/routing-engine/src/route.js, packages/knowledge-engine/src/unified.js, tests/source-sync-optimization.test.js, tests/workflow-catalog-routing.test.js | Depends on: none | Checks: CHECK-001
- [ ] **TASK-002**: Documentar la exclusion y la informacion de evidencia obsoleta. | Kind: documentation | Related cases (traceability only): [UC-001](continuar-con-indice-obsoleto.md) | Paths: docs/KNOWLEDGE.md | Depends on: TASK-001 | Checks: CHECK-001

## Open decisions
