# Discover and plan

**Trigger:** New initiative, unclear feature request, roadmap item, or cross-team
delivery proposal.

**Lead roles:** Product owner; team lead; Scrum master.

## Inputs
- Request, user/business evidence, existing roadmap, constraints, and dependencies.

## Stages
1. Clarify user outcome, scope, non-goals, and acceptance criteria.
2. Inspect project knowledge and identify technical/security unknowns.
3. Open the domain index printed by `mcpee init` or `mcpee sync`; no second
   discovery pass is required. For a greenfield project, write requirements
   first and synchronize them rather than inventing existing behavior.
   Review candidate boundaries, proposals, implementation observations and
   test-case catalogs. Use the supplied source-freshness evidence and report
   gaps; the outer harness owns lifecycle verification. Distinguish observed
   product syntax, declared test automation and verified execution results.
   A candidate does not mean functionality or tests are missing. Neither syntax
   nor a test name proves approved requirements or a successful execution.
4. Draft work slices, dependencies, validation owners, and milestone assumptions.
5. Review scope and priority with the product owner and team.
6. Only when the request calls for a durable artifact, prepare the requested
   source-bound specification or plan using the current project-declared
   lifecycle. Record evidence, acceptance criteria, dependencies and open
   decisions. A project overview or bounded review does not itself require a
   new specification or delivery plan.
7. Leave product requirements for explicit owner review and approval. Machine
   validation, an inventory and a draft plan do not approve requirements.
   The outer MCPEE harness owns lifecycle transitions and verification; do not
   invoke nested MCPEE commands from a canonical implementation session.

## Outputs
Problem/acceptance brief, open decisions, and a reviewable delivery plan when
requested. Draft artifacts do not imply approval or write to an external tracker.
