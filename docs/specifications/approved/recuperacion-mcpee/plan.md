# Recuperacion local del transporte MCPEE

[Canonical specification](spec.md)

Validation authorizes phase progression, not product acceptance or execution of risky commands.

## Design

### DESIGN-001
Actualizar las instrucciones generadas para ofrecer una alternativa local explicita con proyecto y aprobaciones verificables, sin omitir los controles.
Use cases: [UC-001](continuar-ejecucion-local.md)
Paths: packages/copilot-renderer/src/render.js, tests/project.test.js, docs/COPILOT-EXECUTION.md

## Verification

- **CHECK-001** (automated): `node --test tests/project.test.js` — Las instrucciones generadas incluyen una recuperacion local segura y conservan sus controles.

## Risks


## Open decisions
