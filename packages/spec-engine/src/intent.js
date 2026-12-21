"use strict";

// Imperative authoring verbs; nominal forms such as "generación" or "creation" describe, not request.
const AUTHORING_VERB = String.raw`(?:create|write|draft|generate|prepare|derive|produce|crear?|crea(?!cion)\w*|genera(?!cion)\w*|redacta(?!cion)\w*|prepara(?!cion)\w*|elabora(?!cion)\w*|define|definir|saca\w*)`;
// After a comma, noun lists, Spanish infinitives and disjunctive alternatives
// remain under negation. A contrast or a new imperative starts a new clause.
const CLAUSE_VERB = String.raw`(?:${AUTHORING_VERB}|implement\w*|programa\w*|build|fix|change|edit|update\w*|revise\w*|reconcile\w*|modify\w*|review\w*|inspect\w*|explain\w*|start|launch|run|deploy|verify|report|modifica\w*|cambia\w*|actualiza\w*|revisa\w*|inspecciona\w*|explica\w*|corrige\w*|analiza\w*|arranca\w*|inicia\w*|ejecuta\w*|despliega\w*|verifica\w*|informa\w*)`;
const SPANISH_INFINITIVE = String.raw`(?:crear|generar|redactar|preparar|elaborar|definir|sacar|implementar|programar|modificar|cambiar|actualizar|revisar|inspeccionar|explicar|corregir|analizar|arrancar|iniciar|ejecutar|desplegar|verificar|informar)`;
// English imperatives and infinitives coincide; a later "or"/"nor" signals
// a negative list unless a contrast intervenes.
const NEGATIVE_LIST_AHEAD = String.raw`(?:(?!,\s*(?:but|pero|sino)\b)[^.;:!?\n])*,\s*(?:or|nor)\b`;
const AFFIRMATIVE_CLAUSE = String.raw`(?:(?:but|pero|sino)\b|(?!(?:${NEGATIVE_LIST_AHEAD}))(?:(?:and|y|then|luego)\s+)?(?:(?:please|por\s+favor)\s+)?(?!${SPANISH_INFINITIVE}\b)${CLAUSE_VERB}\b)`;
const NEGATION = new RegExp(String.raw`\b(?:no|not|never|nunca|sin|ni|nor|without|avoid\w*|evita\w*|do\s+not|don'?t|dont)\b[^,.;:!?\n]*(?:,(?!\s*${AFFIRMATIVE_CLAUSE})[^,.;:!?\n]*)*,?`, "g");
const QUOTED = /«[^»]*»|“[^”]*”|‘[^’]*’|"[^"\n]*"|`[^`\n]*`|(?<![\p{L}\p{N}_])'[^\n]*?'(?![\p{L}\p{N}_])/gu;
const READ_ONLY = /\b(?:solo\s+lectura|solo-lectura|read[\s-]?only|readonly)\b/;
const WORK_REQUEST = new RegExp(String.raw`\b(?:${AUTHORING_VERB}|implement\w*|programa\w*|build|fix|change|edit|modifica\w*|cambia\w*)\b`);
// An infinitive/gerund constraint can precede a separate imperative without punctuation.
const PREPOSED_CONSTRAINT = new RegExp(String.raw`\b(?:sin\s+[a-z]+(?:ar|er|ir)(?:\s+(?:ni|y|o)\s+[a-z]+(?:ar|er|ir))*|without\s+[a-z]+ing(?:\s+(?:nor|and|or)\s+[a-z]+ing)*)\s+(?=(?![a-z]*(?:ar|er|ir)\b)(?:${AUTHORING_VERB}|implement|implementa|programa|build|fix|change|edit|modifica|cambia)\b)`, "g");

function normalizeTask(task) {
  return String(task).normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

// Affirmative sentences only: quotations and negated clauses never express what the user asks for.
function affirmativeSentences(task) {
  return normalizeTask(task).replace(QUOTED, " ").replace(PREPOSED_CONSTRAINT, " ").replace(NEGATION, " ")
    .split(/[.;:!?\n]+/).map(sentence => sentence.replace(/\s+/g, " ").trim()).filter(Boolean);
}

function affirmativeText(task) {
  return affirmativeSentences(task).join(". ");
}

function isReadOnlyTask(task) {
  return affirmativeSentences(task).some(sentence => {
    const marker = READ_ONLY.exec(sentence);
    return marker !== null && !WORK_REQUEST.test(sentence.slice(0, marker.index));
  });
}

function requestsArtifact(task, artifactPattern) {
  const verb = new RegExp(String.raw`\b${AUTHORING_VERB}\b`);
  return affirmativeSentences(task).some(sentence => artifactPattern.test(sentence) && verb.test(sentence));
}

module.exports = { AUTHORING_VERB, normalizeTask, affirmativeSentences, affirmativeText, isReadOnlyTask, requestsArtifact };
