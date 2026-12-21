# Recuperacion de contexto obsoleto

[Canonical specification](spec.md)

Validation authorizes phase progression, not product acceptance or execution of risky commands.

## Design

### DESIGN-001
Excluir .next y comunicar la evidencia automatica obsoleta sin ocultar errores de rutas explicitas ni alterar las verificaciones por objetivo.
Use cases: [UC-001](continuar-con-indice-obsoleto.md)
Paths: packages/source-engine/src/sync.js, packages/routing-engine/src/route.js, packages/knowledge-engine/src/unified.js, tests/source-sync-optimization.test.js, tests/workflow-catalog-routing.test.js, docs/KNOWLEDGE.md

## Verification

- **CHECK-001**: `node --test tests/source-sync-optimization.test.js tests/workflow-catalog-routing.test.js` — Los indices excluyen .next y el enrutamiento informa los resultados obsoletos sin perder comprobaciones estrictas.

## Risks


## Open decisions
