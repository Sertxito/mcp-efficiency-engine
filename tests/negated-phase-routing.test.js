"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { initializeProject } = require("../packages/core/src/project");
const { routeTask } = require("../packages/routing-engine/src/route");
const { isSpecificationTask } = require("../packages/spec-engine/src/functional");
const { affirmativeText } = require("../packages/spec-engine/src/intent");

test("comma-separated negation respects list and clause boundaries", () => {
  for (const task of [
    "Do not create plans, tasks, or write use cases.",
    "No generes planes, tareas, ni redactes casos de uso.",
    "Don't create plans, tasks and functional specifications.",
    "No generes planes, tareas y especificaciones funcionales.",
    "No implementar código, generar plan ni tareas.",
    "Do not implement code, generate a plan, or create tasks.",
    "No implementar código, generar plan, redactar casos de uso ni tareas.",
    "Do not implement code, generate a plan, write use cases, or create tasks.",
  ]) assert.equal(affirmativeText(task), "", task);
  for (const [task, expected] of [
    ["No generes tareas, genera el plan técnico", "genera el plan tecnico"],
    ["Do not create tasks, please generate a plan", "please generate a plan"],
    ["No generes tareas, y genera el plan", "y genera el plan"],
    ["Do not create tasks, and generate a plan", "and generate a plan"],
    ["Do not create tasks, or write use cases, but update the functional specification proposal",
      "but update the functional specification proposal"],
    ["No generes tareas, ni redactes casos de uso, pero actualiza la propuesta funcional",
      "pero actualiza la propuesta funcional"],
    ["Do not create tasks, generate a plan, but do not implement code", "generate a plan, but"],
  ]) assert.equal(affirmativeText(task), expected, task);
});

test("negated phase enumerations do not hide separate affirmative requests", () => {
  // Keep the isolated fixture: this test must not delete project or test data.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-negated-routing-"));
  initializeProject(root);
  for (const [task, stage] of [
    ["Crear una especificación funcional. No implementar código, generar plan ni tareas.", "specification"],
    ["Create a functional specification. Do not implement code, generate a plan, or create tasks.", "specification"],
    ["Do not create functional specifications, plans, tasks or implement anything.", "review"],
    ["No generes especificaciones funcionales, planes, tareas ni implementes nada.", "review"],
    ["Do not create functional specifications, or write use cases for public-catalog", "review"],
    ["No crees especificaciones funcionales, ni redactes casos de uso para public-catalog", "review"],
    ["Do not create tasks, generate the technical plan.", "plan"],
    ["No generes tareas, genera el plan técnico", "plan"],
    ["Do not create tasks, but generate the technical plan.", "plan"],
    ["No generes tareas, pero genera el plan técnico.", "plan"],
    ["Do not create functional specifications, but update the functional specification proposal", "specification"],
    ["No crees especificaciones funcionales, pero actualiza la propuesta de especificación funcional", "specification"],
    ["Do not create tasks, and generate the technical plan.", "plan"],
    ["No generes tareas, y genera el plan técnico.", "plan"],
    ["Do not create tasks, or write use cases, but update the functional specification proposal.", "specification"],
    ["No generes tareas, ni redactes casos de uso, pero actualiza la propuesta funcional.", "specification"],
    ["No generes tareas, genera el plan técnico, y no implementes nada.", "plan"],
    ["Do not create tasks, generate a plan, and do not implement anything.", "plan"],
    ["Do not create tasks, generate a plan, but do not implement code.", "plan"],
    ["Do not create tasks, implement public-catalog.", "implementation"],
    ["No generes tareas, implementa public-catalog.", "implementation"],
    ["Don't implement; create tasks for public-catalog.", "tasks"],
    ["Without deploying or committing generate a plan for public-catalog.", "plan"],
  ]) {
    const route = routeTask(root, task);
    assert.equal(route.specification_workspace.requested_stage, stage, task);
    assert.equal(isSpecificationTask(task), stage === "specification", task);
    if (stage === "review") {
      assert.equal(route.workflow.id, "understand-project", task);
      assert.equal(route.functional_specification, undefined, task);
    }
  }
});
