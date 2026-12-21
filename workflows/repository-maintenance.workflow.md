# Repository maintenance

1. Establish the worktree, branch, staged changes, and tracked, untracked, and
   ignored paths using read-only Git inspection.
2. Read project instructions to identify authoritative sources and existing
   classification rules. Do not infer that a generated, evidence, knowledge,
   or specification directory is disposable from its name alone.
3. Keep repository-only classification, `.gitignore` maintenance, and
   contextual commits on this workflow. They do not require a product
   specification. If the requested change alters product behavior or a
   supported contract, route that part through specification authoring and stop
   at explicit owner review before planning or implementation.
4. Preserve unrelated and pre-existing changes. Propose the exact paths and
   effects before staging or committing; never stage the whole worktree, use
   `git add .`, or include files merely because they are untracked.
5. Do not delete, move, or broadly ignore files without explicit approval for
   the exact operation and scope. Do not push or publish unless separately
   requested.
6. Validate ignore rules and the resulting Git index/status. Report any
   unresolved classification instead of guessing.
