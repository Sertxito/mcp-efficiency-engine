<!-- MCPEE specification workspace; generated navigation, not product approval -->
# Project specifications / Especificaciones del proyecto

**Start here / Empieza aqui.** The same product workspace for greenfield and brownfield. Internal extraction inventories are not functional specifications.

## Atomic specifications / Especificaciones atomicas

| Name / Nombre | Capability / Capacidad | State / Estado | Source of truth / Fuente de verdad | Implementation / Implementacion |
| --- | --- | --- | --- | --- |
| [aprobar-acciones](approved/estabilizacion-flujos-mcpee/aprobar-acciones.md) | Autorizar acciones sin decisiones invisibles | approved | yes / si | not verified / no verificada |
| [continuar-con-indice-obsoleto](approved/recuperacion-indices-obsoletos/continuar-con-indice-obsoleto.md) | Continuar una tarea local con evidencia obsoleta | approved | yes / si | not verified / no verificada |
| [continuar-ejecucion-local](approved/recuperacion-mcpee/continuar-ejecucion-local.md) | Continuar una tarea con MCPEE local | approved | yes / si | not verified / no verificada |
| [encaminar-tareas](approved/estabilizacion-flujos-mcpee/encaminar-tareas.md) | Encaminar tareas con contexto aplicable | approved | yes / si | not verified / no verificada |
| [informar-evidencia](approved/estabilizacion-flujos-mcpee/informar-evidencia.md) | Informar evidencia y cobertura reales | approved | yes / si | not verified / no verificada |
| [operar-sin-indice](approved/estabilizacion-flujos-mcpee/operar-sin-indice.md) | Operar con indice no disponible | approved | yes / si | not verified / no verificada |
| [recuperar-ejecuciones](approved/estabilizacion-flujos-mcpee/recuperar-ejecuciones.md) | Recuperar ejecuciones sin duplicar efectos | approved | yes / si | not verified / no verificada |

## Workflow / Flujo

proposed -> reviewed -> approved. Files move with their documentary state; feature and case names do not change.
Proposed and reviewed documents are NOT authoritative. Only explicit specification approval promotes them to approved, the project source of truth. Structural validation may move a proposal to reviewed; passing implementation checks never approves requirements.
Implementation verification covers the recorded checks, not untested behavior, visual acceptance or production deployment. Source drift and stale checks remain visible.
Run `mcpee specs status` for review hashes and the next step. No model is invoked by status or approval.

## Features / Funcionalidades

- [estabilizacion-flujos-mcpee](approved/estabilizacion-flujos-mcpee/spec.md) - **approved**; source of truth: yes; next: implement-and-verify; open decisions: 0; blocking source drift: 0; reviewed out-of-scope drift: 0. [Decisions](approved/estabilizacion-flujos-mcpee/decisions.md); [Plan](approved/estabilizacion-flujos-mcpee/plan.md); [Tasks](approved/estabilizacion-flujos-mcpee/tasks.md)
- [recuperacion-indices-obsoletos](approved/recuperacion-indices-obsoletos/spec.md) - **approved**; source of truth: yes; next: implement-and-verify; open decisions: 0; blocking source drift: 0; reviewed out-of-scope drift: 0. [Decisions](approved/recuperacion-indices-obsoletos/decisions.md); [Plan](approved/recuperacion-indices-obsoletos/plan.md); [Tasks](approved/recuperacion-indices-obsoletos/tasks.md)
- [recuperacion-mcpee](approved/recuperacion-mcpee/spec.md) - **approved**; source of truth: yes; next: implement-and-verify; open decisions: 0; blocking source drift: 0; reviewed out-of-scope drift: 0. [Decisions](approved/recuperacion-mcpee/decisions.md); [Plan](approved/recuperacion-mcpee/plan.md); [Tasks](approved/recuperacion-mcpee/tasks.md)

## Where things belong / Donde esta cada cosa

- docs/: all project-facing documentation. Start here for questions about the product, not in hidden MCPEE state.
- docs/specifications/{proposed,reviewed,approved}/&lt;feature&gt;/&lt;case-slug&gt;.md: one readable atomic capability per file, e.g. about-us-staff.md or about-us-ambassador.md. UC IDs are internal references, not public filenames.
- spec.md is the feature overview; decisions.md, plan.md and tasks.md track its decisions and delivery. JSON records keep the structured contract and provenance with the documents.
- [Generated documentation](../generated/): source-backed extraction inventories and maps, NOT approved requirements.
- [knowledge/sources](../../knowledge/sources/): original knowledge supplied by the project owners. Existing project-specific input locations remain valid.
- knowledge/normalized, extracted and traceability: derived local retrieval material, converted text and source hashes; embeddings/indexes remain engine-managed.
- .mcpee/: MCPEE tools, state, caches, execution and migration evidence ONLY. Agent/IDE integrations remain in their standard project locations.

Use `mcpee specs migrate` to relocate existing workspaces. Original review evidence is retained and relocation never grants authority.

## Validation evidence / Evidencia de validacion

- [.mcpee/reports/workflows](../../.mcpee/reports/workflows/): recorded execution evidence; inspect status and scope, not just file existence.
- [.mcpee/reports/runs](../../.mcpee/reports/runs/): recorded execution evidence; inspect status and scope, not just file existence.
Requirement approval and task readiness do not replace passing project checks or human product/visual acceptance.

## Automatic phases

Runtime-authored features retain proposed -> reviewed -> approved transition evidence. Validation permits technical planning, but tasks and implementation require explicit specification approval. A user instruction to approve selected specifications or a batch is sufficient; no per-proposal confirmation is required. Generating or implementing is not an approval instruction.
Use mcpee_specs_status to inspect current digests, then mcpee_specs_approve only when the user explicitly requests approval. Plan/task validation advances automatically after requirement approval.
Open decisions or risky actions remain explicit blockers. Read the structured JSON and Markdown together before changing a phase.

## Review and approval commands

1. `mcpee specs status --slug <id>` — inspect decisions, source drift, per-stage digest and next action.
   `mcpee specs review --slug <id> --reviewer "owner" --confirm-sha256 <digest>` records review without approval.
2. `mcpee specs decide --slug <id> --id Q-001 --answer "owner decision" --reviewer "owner"`.
3. `mcpee specs approve --slug <id> --stage specification --reviewer "owner" --confirm-sha256 <reviewed-digest>`.
   `mcpee specs approve --all-current --reviewer "owner" --reason "explicit user approval instruction"` approves the current canonical batch, without additional prompts. Unknown/stale digests, open requirements and active runs block batch approval.
4. Author plan.md against spec.md and UC IDs, then approve with `--stage plan`.
5. Author tasks.md against spec.md, plan.md and UC IDs, then approve with `--stage tasks`.
6. Implement and run the project's real validation checks. Ready-for-implementation is NOT verified or delivered.
