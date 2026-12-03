/**
 * Comparisons: a NAME.compare file asks one question about two or more agents. `method run NAME.compare` checks the
 * file, compiles it into a generated Method and runs that Method. Its
 * steps are the stages: trial (with the noise check), approval (an ask step), treatment, full run, grades, decision.
 * Each cell (arm × learner × checkpoint × input) is one iteration of an each step, so the runtime's step cache reuses
 * every finished cell on a rerun, and a changed measure regrades without running any agent again. Each stage reports
 * to the comparison's page in the Method account (compare-account.ts); a cell is keyed by its content, so a cell that
 * two versions of the file share runs once.
 *
 * Method decides the rules that a writer could get wrong (methodRules): every arm on the same model, effort, task
 * prompt, deliverable file, tools and clean room; a plain arm with corrections is a builder that edits its own
 * instructions; runs count separate learners; corrections arrive one at a time; one Claude judge that reads every
 * source in full and scores "partly" as half; a noise check before approval; usage per correction.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { z } from 'zod/v4';
import { loadWorkflow, parseDocumentValue } from '../../workflow-language/src/validate.js';
import { authoringPath, readDocument } from './authoring.js';
import { methodContent, methodIdPattern, newMethodId, writeMethodId } from './versions.js';
import { packageFileNames } from './method-files.js';
import { removeTree, writePrivateJson } from './files.js';
import { configRoot } from './computer-settings.js';
import { ownKeyForRoom } from './own-model-key.js';
import type { Literal } from './compare-literal.js';
import { clientOf, linkCells, linkCellsTo, readAccount, readAnswers, saveComparison, sendLiteral, sendPlan, sendStage, textRef, uploadSignedIn, uploadText, uploadTextTo, type Account, type PageAnswers, type PlannedCell } from './compare-account.js';
import { ensureLocalServer, registerLocalRun } from './local-server.js';
import { correctionCaseId } from './improve.js';
import { FIX_LIMIT_MS, paragraphs, textPlaces, writtenFile } from './learner.js';
import { textDiff } from './text-diff.js';
import { RIGHT_MESSAGE, agentName as projectAgentName, projectAgents, copyTree, didSummary, ownMethodIds, fillMessage, handedIn as handedInFile, keptSomething, comparisonPlugin, openChat, openDesk, projectDesk, placeInput, projectDiff, projectFiles, projectPlugins, tokensOfRun, whatItDid, type ChatSettings, type Did, type ProjectPlugin } from './compare-project.js';
import { cliBin } from './prepare.js';
import { comparisonExhibits, trialExamples, type Exhibits } from './compare-exhibits.js';
import type { HeldBack } from './redesign.js';
import { assertComparisonBuild, comparisonBuild } from './compare-build.js';

// ---------------------------------------------------------------------------------------------------------------
// The file

const text = z.string().trim().min(1);
const name = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'Use lowercase letters, digits and underscores, starting with a letter, at most 40 characters.');
/** The comparison's ID in the Method account: written into the file on its first run, like a Method's ID. */
export const comparisonIdPattern = /^cmp_[a-f0-9]{32}$/;
/** The parts of a comparison that can have notes. */
export const noteParts = ['question', 'arms', 'same_for_both', 'inputs', 'treatment', 'measure', 'other_measures', 'runs', 'rule', 'noise', 'run_rules', 'trial', 'assumptions'] as const;
const measureSchema = z.strictObject({
  name: text.describe('A short name for the number, for example "corrected items right".'),
  description: text.optional().describe('What the number is, in plain words, as the page shows it.'),
  code: text.optional().describe('A script (.mjs, .js or .py) that reads {input, output, expected, run_dir, artifacts, probe} as JSON on stdin and prints {"score": NUMBER}, or {"score": null} for an input that it does not measure (add "reason": WHY and the page says why). It can also print its items, {"items": [{"id", "expected", "given", "right", "note"}]}: the page then lists each wrong answer with the right answer beside it. probe: a project arm\'s answer to the treatment\'s probe at the run\'s checkpoint, or null.'),
  rubric: z.array(text).min(1).optional().describe('Sentences that must be true of the output. The judge marks each one met, partly or not met; the score is the mean (partly counts as half).'),
  checklist: z.literal('expected').optional().describe('expected: each input\'s checklist is its expected answer, a list of items. Each item is a criterion for that input only. The judge marks each one met, partly or not met.'),
  covered: z.boolean().optional().describe('With checklist: expected, true scores only the items that a correction given so far covers (an item names its events in covered_by).'),
  person: text.optional().describe('A question that a person answers with a number for each output, for example 1 for "would send" and 0 for "would not send".'),
  compares_with: z.enum(['labels', 'nothing']).optional().describe('What the measure compares each output with. labels: the input\'s expected answer (expected), made by about_inputs.labels_by; the page states that measure and labels_by side by side. nothing: it reads the output only. Give it for the main measure whenever the file has expected answers. A checklist measure compares with labels.'),
}).describe('One number per run. Higher is better. Give exactly one of code, rubric, checklist or person.');
const armSchema = z.union([
  text.describe('A Method file (.method).'),
  z.strictObject({
    agent: z.enum(['claude', 'codex']).describe('Plain Claude Code or Codex.'),
    instructions: text.describe('A file with the instructions the agent gets.'),
    model: text.optional().describe('Only when the comparison tests the model (tested: model): the model of this arm. Otherwise a plain arm takes the Method arms\' model.'),
    effort: text.optional().describe('Only with tested: model: the reasoning effort of this arm.'),
  }),
  z.strictObject({
    project: z.enum(projectAgents).describe('A Claude Code or Codex project, used as a person uses the desktop app: each piece of work is a new chat in the project folder, and only the folder and the agent\'s memory carry over.'),
    plugins: z.array(z.enum(projectPlugins)).optional().describe('The plugins the project has. method: the Method plugin (its skill and hooks, and the method CLI on PATH, signed in to your Method account). Without plugins the project has none, and no method command.'),
    files: text.optional().describe('A folder whose files the project starts with. Without it the project starts empty.'),
    model: text.optional().describe('The model of every chat. Every project arm names the same model, unless the comparison tests the model.'),
    effort: text.optional().describe('The reasoning effort of every chat, the same for every project arm unless the model is tested.'),
  }),
]);
/**
 * Who or what writes a correction's words, as structure that the page checks exactly: a person (the expert, or someone
 * who writes for the expert, such as us), code (a file), or a model (its instruction).
 */
export const sourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('person'),
    who: text.describe('The person, such as "Gráinne, the support lead" or "us, the comparison\'s writers".'),
    expert: z.boolean().describe('true: the expert\'s own words, word for word, such as her reply of 22 Oct. false: words that another person wrote for the expert, such as a rule that we wrote in her style; the page asks the expert whether they would give it.'),
    about: text.optional().describe('What these words are, in one sentence, as the page shows it.'),
  }),
  z.strictObject({
    kind: z.literal('code'),
    file: text.describe('The script that writes the words, beside this file. For a feedback event, the feedback writer\'s code.'),
    who: text.optional().describe('Who wrote the code and its words, such as "us, the comparison\'s writers".'),
    about: text.optional().describe('What the code writes, in one sentence, as the page shows it.'),
  }),
  z.strictObject({
    kind: z.literal('model'),
    prompt: text.describe('The instruction that the model gets. For a feedback event, the feedback writer\'s judge instruction, word for word.'),
    who: text.optional().describe('Who wrote the instruction.'),
    about: text.optional().describe('What the model writes, in one sentence, as the page shows it.'),
  }),
]).describe('Where a correction\'s words come from: {kind: person, who, expert}, {kind: code, file} or {kind: model, prompt}. When the words are not the expert\'s own (expert: false, code or a model), the page asks the expert whether they would give them.');
export type Source = z.infer<typeof sourceSchema>;
/** A source in plain words, as the page and the review read it. */
export function sourceWords(source: Source): string {
  const about = source.about ? ` ${source.about}` : '';
  if (source.kind === 'person') return `Written by ${source.who}${source.expert ? ', the expert, in their own words' : ', not by the expert'}.${about}`;
  if (source.kind === 'code') return `Written by code (${source.file})${source.who ? `, made by ${source.who}` : ''}.${about}`;
  return `Written by a model from this instruction${source.who ? ` by ${source.who}` : ''}: “${source.prompt}”.${about}`;
}
const eventSchema = z.strictObject({
  correction: text.optional().describe('The words of a correction, as the expert would say them: "It needs to be X because Y". The arm runs the input, and gets this correction about that run.'),
  feedback: name.optional().describe('Instead of correction: the name of a feedback writer (feedback_writers). The arm runs the input; the writer reads that arm\'s own output and the input\'s hidden expected answer, and writes the correction that the arm gets, or finds nothing wrong (the arm is told the output was right).'),
  input: text.optional().describe('The input (case ID or file) that the arm runs for this event.'),
  model: text.optional().describe('A new model for the arm from this point on.'),
  source: sourceSchema.optional().describe('Who or what writes the correction\'s words. Needed with correction; for a feedback event the page checks it against the feedback writer.'),
});
const feedbackWriterSchema = z.strictObject({
  code: text.optional().describe('A script (.mjs, .js or .py) that reads {input, values, output, expected} as JSON on stdin (output: the text of the file that the arm handed in, or null) and prints {"correction": TEXT or null, "checked": "all" or the part it checked}. correction is null when nothing that it checked is wrong. A null correction with checked "all" tells the arm its output was right; with a part, the arm gets no feedback.'),
  judge: text.optional().describe('A written instruction for one judge (the comparison judge: Codex when every arm runs on Codex, else Claude Code), which reads the task, the output and the hidden expected answer and writes the correction, or none when nothing is wrong, and says what it checked.'),
}).describe('What writes the correction from an arm\'s own output. Give exactly one of code or judge.');
const assumptionSchema = z.union([text, z.strictObject({
  text: text.describe('What must be true for the answer to mean something.'),
  if_false: text.optional().describe('What the answer would show if it is false.'),
  check: text.optional().describe('How to check it.'),
  limit: z.literal(true).optional().describe('true for a known limit of the comparison, which needs no if_false or check.'),
})]);
const questionSchema = z.strictObject({
  show: z.array(z.union([text, z.strictObject({ quote: text }), z.strictObject({ file: text })])).min(1).describe('What the question shows first, in order: your sentences (text), and at least one real thing word for word: {quote: TEXT} (a real correction, a real label with the words of its source) or {file: PATH} (a file beside this file, such as the message that each chat starts with; the page shows its text, not its name).'),
  ask: text.describe('One direct question that a smart person who is not a programmer answers yes or no, about the real thing shown, such as "Would a lawyer correct an assistant like this?".'),
  if_no: text.describe('What a "no" means for the result, such as "The test teaches from corrections that no real reviewer gives."'),
  for: text.optional().describe('The workspace member who answers it, such as the expert, by name. Without it the person who made the comparison answers.'),
});
export const comparisonSchema = z.strictObject({
  id: z.string().regex(comparisonIdPattern).optional().describe('The comparison\'s ID in your Method account. Method writes it on the first run; keep it.'),
  question: text.describe('One sentence in your words that names the treatment and the test.'),
  arms: z.record(name, armSchema).describe('Each agent under test, by a short name.'),
  difference: text.describe('The one thing that is different between the arms.'),
  other_differences: z.array(text).optional().describe('Any other difference between the arms.'),
  tested: z.enum(['model', 'tools']).optional().describe('When the difference is the model or the tools, say which. Without it every arm runs on the same model and effort, and no arm uses the web.'),
  inputs: z.array(text).min(1).describe('The inputs that each arm runs: case IDs (folders in cases/ beside this file) or JSON files of input values. The same for each arm. An input\'s own files (inputs/ID/ beside inputs/ID.json, or the case\'s snapshot/env/), one folder per files connection, replace the arms\' folders of those names for that input.'),
  deliverable: text.optional().describe('The file that each arm hands in for an input: a path in its room whose first folder is a files connection, such as work/reply.md. {{NAME}} takes the input\'s value NAME. Needed with a plain arm.'),
  message: text.optional().describe('With project arms: a file with the chat message that starts each piece of work, the same for every arm. {{NAME}} takes the input\'s value NAME.'),
  first_message: text.optional().describe('With project arms: a file with what the person puts before the message in the first chat of a project (the first event, and each measuring chat at the start), the same for every arm, such as a guide pasted in.'),
  measure: measureSchema.describe('The main measure: one number per run that decides.'),
  rule: z.strictObject({
    margin: z.number().describe('How far ahead an arm must be on the main measure (the mean per run). Above 0.'),
    min_runs: z.number().int().min(1).describe('The fewest learners behind each point.'),
    at: z.number().int().min(0).optional().describe('The checkpoint that decides, when there is a treatment over time.'),
    guard: z.strictObject({ measure: text, max_drop: z.number().min(0) }).optional().describe('Another measure on which the winning arm must not be more than max_drop below the other arm (with more than two arms, the best other arm), at the checkpoint that decides.'),
  }).describe('The decision rule. Anything that does not pass is "can\'t tell yet".'),
  runs: z.number().int().min(1).describe('How many separate learners each arm has. Each learner is its own copy of the arm and gets the full treatment; each point measures each learner once per input.'),
  treatment: z.strictObject({
    events: z.array(eventSchema).min(1).describe('What each arm gets, in order, one at a time.'),
    feedback_writers: z.record(name, feedbackWriterSchema).optional().describe('Feedback writers by name, for events with feedback: each writes the correction from the arm\'s own output and the hidden expected answer. Use one when the expert\'s feedback depends on what the agent did.'),
    checkpoints: z.array(z.number().int().min(0)).min(1).describe('The number of events after which the arms are measured.'),
    seed: z.number().int().optional().describe('Shuffle the events once with this seed: one order, the same for every arm. Without it the events come in the order given.'),
    probe: text.optional().describe('With project arms: a question asked in a new chat in a copy of each project at each checkpoint after the start, such as "Which rules do you follow for these reviews?". The answer is kept, and a code measure gets it as probe.'),
    redesign: z.array(z.number().int().min(0)).min(1).optional().describe('The numbers of events after which each arm gets one redesign session, the same points for every arm (0: before the first event). A .method arm, and a project arm with the Method plugin, run method redesign on their Methods: one agent session rewrites each Method from the problem, seeing every odd saved check (oldest first) with its correction; the even ones are held back. Method runs the old and the new version once on the held-back inputs and keeps the new one only when every test completes, every previously passing case still passes, and it either passes more cases within 1.2 times the tokens or uses fewer tokens at equal accuracy; otherwise the redesign is recorded as tried and discarded, with both counts. A Method with fewer than 2 saved checks has nothing to hold back, so its redesign is not tried. A Method also tries a redesign by itself after every 8 new saved checks. A project arm without the plugin gets one chat with the notes message: "Read every correction so far and your notes, and rewrite your notes so that they work on the next task." A checkpoint at the same point measures after the session.'),
  }).optional().describe('A list of events that each arm gets in order, with checkpoints.'),
  about_inputs: z.strictObject({
    noun: text.optional().describe('What one input is, in one word, such as "task" or "ticket".'),
    description: text.optional().describe('What the measured inputs are, in one sentence.'),
    teaching_description: text.optional().describe('What the teaching inputs are, in one sentence.'),
    names: z.record(text, text).optional().describe('A short name for each input, by input ID.'),
    labels_by: text.optional().describe('Who made the expected answers, and how, in one sentence, such as "One computational-linguistics researcher and two Mechanical Turk workers (ContractNLI appendix A.1); no lawyer." The page shows it beside the right answers. Give it whenever the file has expected answers.'),
  }).optional().describe('How the page names and describes the inputs. It changes no run.'),
  teaching: z.array(text).min(1).optional().describe('Inputs that the arms learn from (treatment events), kept apart from the measured inputs. A teaching input\'s own files (inputs/ID/ beside inputs/ID.json, or the case\'s snapshot/env/), one folder per files connection, replace the arms\' folders of those names for its training runs.'),
  other_measures: z.array(measureSchema).optional().describe('Numbers that are shown but do not decide.'),
  expected: z.record(text, text).optional().describe('For an input, a file with its correct output. The arms never see it; the measures do. For checklist: expected, a list of items: Markdown "- item" lines, or JSON [{text, covered_by: [EVENT, ...]}].'),
  assumptions: z.array(assumptionSchema).optional().describe('Statements that must be true for the answer to mean something: text, or {text, if_false, check}. Method shows its own checks as checked by Method; these are not checked.'),
  notes: z.strictObject(Object.fromEntries(noteParts.map(part => [part, z.array(text).min(1).optional()])) as Record<(typeof noteParts)[number], z.ZodOptional<z.ZodArray<typeof text>>>)
    .optional().describe(`Notes that the page shows with their part: ${noteParts.join(', ')}.`),
  samples: z.record(text, text).optional().describe('Outputs made by code, not by an agent, by input ID: a file in the form of the deliverable, such as the decision that keeps every draft. Before the trial, Method runs the feedback writer and each code measure on them, and the page shows exactly what an arm gets back and how a run is scored. Give one for a teaching input (with a code feedback writer) and one for a measured input (with a code measure).'),
  labels: z.record(text, text).optional().describe('Words that the page uses as labels, each with the exhibit that shows the literal thing: prompt (what each agent receives), files (the files in its folder), correction, hidden answer, output, a measure\'s name, or the path of a file that the files exhibit shows (such as matter/email/request.txt). Method links each measure\'s name, correction, hidden answer, the handed-in file and the input noun itself.'),
  questions: z.array(questionSchema).min(1).optional().describe('The questions that the comparison page asks, one at a time: 7 or fewer, each about a choice whose wrong answer would make the result meaningless. Each shows the real thing, asks one direct question and says what a "no" means. The page shows every other value; it does not ask about it.'),
  user_files: z.array(text).optional().describe('Files of the arms\' starting folders that are the user\'s own words, word for word, such as a question list or a rule book that the user gave (paths in the starting folder). Every other text of a starting Method (its goal, its prompts and its other .md and .txt files) was written for the comparison, so a fix or a redesign may change it.'),
  decided_by_you: z.array(text).optional().describe('The parts or values that the user stated, such as question, rule.margin, arms.plain (which agent the arm is), arms.plain.instructions (its starting instructions) or notes.PART (the notes of a part). Mark a value only when the user stated it. The question counts as the user\'s only when it is in the user\'s own words; a question that the writer rephrased is the writer\'s. The page shows them as decided by you; every other value is the writer\'s choice for review.'),
}).describe('A comparison: one question about two or more agents.');
export type Comparison = z.infer<typeof comparisonSchema>;
type Measure = Comparison['measure'];
/** The JSON schema of a .compare file, for method schema compare. */
export const comparisonJsonSchema = () => z.toJSONSchema(comparisonSchema);

const requiredParts: Record<string, string> = {
  question: 'one sentence in your words',
  arms: 'each agent under test: a Method file, or {agent: claude|codex, instructions: FILE}',
  difference: 'the one thing that is different between the arms',
  inputs: 'the inputs that each arm runs (case IDs or JSON files)',
  measure: 'the main measure: {name, and one of code, rubric, checklist or person}',
  rule: 'the decision rule: {margin, min_runs, at?, guard?: {measure, max_drop}}',
  runs: 'how many separate learners each arm has',
};

const sha = (value: unknown) => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const isFileInput = (id: string) => /\.json$/i.test(id);
/** The time that Method's learner or a plain builder has for one correction: the learner's own limit, 2 hours. */
export { FIX_LIMIT_MS };
/** How many learners of each arm the trial runs at the start, for the noise check. */
export const NOISE_LEARNERS = 2;

/** An input: a JSON file of input values, or a case ID (cases/ID/recording.json beside the comparison file). */
export function inputValue(root: string, id: string): unknown {
  const path = isFileInput(id) ? resolve(root, id) : join(root, 'cases', id, 'recording.json');
  if (!existsSync(path)) throw Error(isFileInput(id) ? `The input file ${id} is not there.` : `The input ${id} is not a file and has no case folder cases/${id}/ beside the comparison.`);
  const value = JSON.parse(readFileSync(path, 'utf8'));
  return isFileInput(id) ? value : value.inputs ?? {};
}
/** A treatment event that corrects the arm: fixed words, or the words that a feedback writer writes from the arm's own output. */
const isCorrection = (event: { correction?: string | undefined; feedback?: string | undefined }) => event.correction !== undefined || event.feedback !== undefined;
export const armIsMethod = (arm: Comparison['arms'][string]): arm is string => typeof arm === 'string';
export type ProjectArm = Extract<Comparison['arms'][string], { project: string }>;
type PlainArm = Extract<Comparison['arms'][string], { agent: string }>;
export const armIsProject = (arm: Comparison['arms'][string]): arm is ProjectArm => typeof arm === 'object' && 'project' in arm;
export const armIsPlain = (arm: Comparison['arms'][string]): arm is PlainArm => typeof arm === 'object' && 'agent' in arm;
/**
 * The folder of an input's own files, or null: inputs/ID/ beside the file inputs/ID.json, or a case's recorded copy of
 * the folders its run read (cases/ID/snapshot/env/). Each folder in it is named after a files connection. Every arm gets
 * these folders for this input, in place of its own folders of those names.
 */
export function inputRoom(root: string, id: string): string | null {
  const path = isFileInput(id) ? resolve(root, id).replace(/\.json$/i, '') : join(root, 'cases', id, 'snapshot', 'env');
  return existsSync(path) && statSync(path).isDirectory() ? path : null;
}

/** The deliverable of an input: the file's path with each {{NAME}} replaced by the input's value NAME. */
export function deliverableOf(template: string, value: unknown) {
  return template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, key: string) => {
    const found = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
    if (typeof found !== 'string' && typeof found !== 'number') throw Error(`The deliverable ${template} names {{${key}}}, which the input does not give as a text or a number.`);
    return String(found);
  });
}

/** One item of an input's checklist: a criterion for that input only, and the treatment events that cover it. */
export type ChecklistItem = { id: string; text: string; covered_by: number[] };
/**
 * The checklist of an expected answer: Markdown "- item" (or "1. item") lines, a JSON list of items (text, or
 * {text, covered_by}), or {items: [...]}. Each item is one criterion; nothing is added to it.
 */
export function checklistOf(value: unknown): ChecklistItem[] {
  const list: unknown[] = typeof value === 'string'
    ? value.split('\n').flatMap(line => { const m = /^\s*(?:[-*+]|\d+[.)])\s+(.+?)\s*$/.exec(line); return m ? [m[1]!] : []; })
    : Array.isArray(value) ? value : value && typeof value === 'object' && Array.isArray((value as any).items) ? (value as any).items : [];
  return list.flatMap((item: any, i) => {
    const words = typeof item === 'string' ? item : typeof item?.text === 'string' ? item.text : '';
    if (!words.trim()) return [];
    const covered = Array.isArray(item?.covered_by) ? item.covered_by : item?.covered_by !== undefined ? [item.covered_by] : [];
    return [{ id: `i${i + 1}`, text: words.trim(), covered_by: covered.filter((n: unknown) => Number.isInteger(n)) }];
  });
}
export const expectedValue = (root: string, p: string) => { const raw = readFileSync(resolve(root, p), 'utf8'); try { return JSON.parse(raw); } catch { return raw; } };

/** The files connections of a Method arm. */
function connectionsOf(document: any) {
  return Object.entries(document.environment ?? {}).flatMap(([envName, definition]: [string, any]) => definition?.type === 'files' ? [envName] : []);
}

/**
 * Read and check a .compare file. Every problem is named in one error: a missing required part, more than one main
 * measure, a rule that cannot say "can't tell yet", arms that share a Method ID, and inputs or files that are not there.
 */
export function readComparison(file: string): Comparison {
  const path = authoringPath(file), root = dirname(path);
  let raw: any;
  try { raw = parseDocumentValue(readFileSync(path, 'utf8')); } catch (error) { throw Error(`${basename(path)} is not readable YAML or JSON: ${(error as Error).message}`); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error(`${basename(path)} must hold the parts of a comparison. Read method authoring comparisons.`);
  const problems: string[] = [];
  for (const [part, what] of Object.entries(requiredParts)) if (raw[part] === undefined || raw[part] === null || raw[part] === '') problems.push(`It has no ${part}. Add ${part}: ${what}.`);
  if (Array.isArray(raw.measure)) problems.push('It has more than one main measure. Keep one under measure; put the others under other_measures.');
  if (problems.length) throw Error(`${basename(path)} cannot run. ${problems.join(' ')}`);
  const parsed = comparisonSchema.safeParse(raw);
  if (!parsed.success) throw Error(`${basename(path)} cannot run. ${parsed.error.issues.map(issue => issue.code === 'unrecognized_keys'
    ? `Unknown part${issue.keys.length === 1 ? '' : 's'} ${issue.keys.join(', ')}${issue.path.length ? ` in ${issue.path.join('.')}` : ''}.`
    : `${issue.path.join('.') || 'The file'}: ${issue.message}.`).join(' ')}`);
  const doc = parsed.data;
  const measures = [doc.measure, ...(doc.other_measures ?? [])];
  for (const m of measures) if ([m.code, m.rubric, m.checklist, m.person].filter(v => v !== undefined).length !== 1) problems.push(`The measure ${m.name} needs exactly one of code, rubric, checklist or person.`);
  for (const m of measures) if (m.covered !== undefined && !m.checklist) problems.push(`The measure ${m.name} has covered, which only a checklist: expected measure can have.`);
  const names = measures.map(m => m.name);
  for (const n of new Set(names)) if (names.filter(x => x === n).length > 1) problems.push(`Two measures are named ${n}. Give each its own name.`);
  for (const m of measures) if (m.code && !existsSync(resolve(root, m.code))) problems.push(`The code of the measure ${m.name} (${m.code}) is not there.`);
  for (const m of measures) if (m.code && !['.mjs', '.js', '.py'].includes(extname(m.code))) problems.push(`The code of the measure ${m.name} must be a .mjs, .js or .py file.`);
  const arms = Object.entries(doc.arms);
  if (arms.length < 2) problems.push('A comparison needs two or more arms.');
  const ids = new Map<string, string>(), connections = new Set<string>(), armConnections = new Map<string, string[]>();
  const projects = arms.filter(([, arm]) => armIsProject(arm)) as Array<[string, ProjectArm]>;
  if (projects.length && projects.length < arms.length) problems.push(`The arm ${projects[0]![0]} is a ${projectAgentName(projects[0]![1].project)} project, and ${arms.find(([, arm]) => !armIsProject(arm))![0]} is not. A project arm is compared with other project arms.`);
  for (const [armName, arm] of projects) {
    if (arm.files !== undefined && !(existsSync(resolve(root, arm.files)) && statSync(resolve(root, arm.files)).isDirectory())) problems.push(`The files of the project arm ${armName} (${arm.files}) are not a folder.`);
    // Claude Code and Codex run on different models: one comparison mixes them only when it tests the model.
    if (doc.tested !== 'model' && arm.project !== projects[0]![1].project) problems.push(`The project arms ${projects[0]![0]} and ${armName} are ${projectAgentName(projects[0]![1].project)} and ${projectAgentName(arm.project)}, which run on different models. Make every project arm the same agent, or add tested: model.`);
    else if (doc.tested !== 'model' && (arm.model !== projects[0]![1].model || arm.effort !== projects[0]![1].effort)) problems.push(`The project arms ${projects[0]![0]} and ${armName} name different models or efforts. Every arm uses the same model and effort unless the comparison tests the model (tested: model).`);
  }
  if (projects.length) {
    if (!doc.message) problems.push('A project arm starts each piece of work with a chat message. Add message: a file with its words, where {{NAME}} takes the input\'s value NAME.');
    for (const [part, file] of [['message', doc.message], ['first_message', doc.first_message]] as const) if (file !== undefined && !existsSync(resolve(root, file))) problems.push(`The ${part} file ${file} is not there.`);
  } else for (const part of ['message', 'first_message'] as const) if (doc[part] !== undefined) problems.push(`${part} is for project arms, and this comparison has none.`);
  if (!projects.length && doc.treatment?.probe !== undefined) problems.push('treatment.probe is for project arms, and this comparison has none.');
  for (const [armName, arm] of arms) {
    if (armIsProject(arm)) continue;
    if (armIsPlain(arm)) {
      if (!existsSync(resolve(root, arm.instructions))) problems.push(`The instructions of the arm ${armName} (${arm.instructions}) are not there.`);
      if ((arm.model !== undefined || arm.effort !== undefined) && doc.tested !== 'model') problems.push(`The plain arm ${armName} names its model or effort. A plain arm takes the Method arms' model and effort; name them only when the model is the tested difference (tested: model).`);
      continue;
    }
    const armFile = resolve(root, arm);
    if (!/\.method$/i.test(arm)) { problems.push(`The arm ${armName} must be a .method file, or {agent: claude|codex, instructions: FILE}.`); continue; }
    if (!existsSync(armFile)) { problems.push(`The Method file of the arm ${armName} (${arm}) is not there.`); continue; }
    let document: any;
    try { document = readDocument(armFile); loadWorkflow(methodContent(document)); } catch (error) { problems.push(`The Method of the arm ${armName} does not load: ${(error as Error).message}`); continue; }
    armConnections.set(armName, connectionsOf(document));
    for (const envName of connectionsOf(document)) connections.add(envName);
    const key = typeof document.id === 'string' && methodIdPattern.test(document.id) ? document.id : armFile;
    const other = ids.get(key);
    if (other) problems.push(`The arms ${other} and ${armName} are the same Method${key.startsWith('wf_') ? ` (${key})` : ''}. Each arm needs its own Method ID: run method new-id ${arm}.`);
    else ids.set(key, armName);
  }
  if (!(doc.rule.margin > 0)) problems.push('The rule needs a margin above 0. With margin 0 any difference decides, so the rule could never say "can\'t tell yet".');
  if (doc.rule.guard && !names.includes(doc.rule.guard.measure)) problems.push(`The guard names the measure ${doc.rule.guard.measure}, which is not one of the measures (${names.join(', ')}).`);
  const inputs = doc.inputs, teaching = doc.teaching ?? [];
  for (const list of [inputs, teaching]) for (const id of new Set(list)) if (list.filter(x => x === id).length > 1) problems.push(`The input ${id} is listed twice.`);
  const values = new Map<string, unknown>();
  for (const id of [...inputs, ...teaching]) { try { values.set(id, inputValue(root, id)); } catch (error) { problems.push((error as Error).message); } }
  for (const id of teaching) if (inputs.includes(id)) problems.push(`The input ${id} is both a teaching input and a measured input. Keep them apart.`);
  // An expected answer is for a measured input, or the hidden answer of an input whose run a feedback writer reads.
  const feedbackInputs = (doc.treatment?.events ?? []).flatMap(event => event.feedback !== undefined && event.input !== undefined ? [event.input] : []);
  for (const [id, expected] of Object.entries(doc.expected ?? {})) {
    if (!inputs.includes(id) && !feedbackInputs.includes(id)) problems.push(`The expected answer for ${id} names no measured input and no input of a feedback event.`);
    if (!existsSync(resolve(root, expected))) problems.push(`The expected answer for ${id} (${expected}) is not there.`);
  }
  // An input's own folder (measured or teaching): each folder in it is named after a files connection, and no expected
  // answer is in it.
  for (const id of [...inputs, ...teaching]) {
    const room = inputRoom(root, id);
    if (!room) continue;
    for (const entry of readdirSync(room, { withFileTypes: true })) {
      if (!entry.isDirectory()) problems.push(`The folder of the input ${id} holds the file ${entry.name}. Put each file in a folder named after the files connection that holds it.`);
      else if (connections.size && !connections.has(entry.name)) problems.push(`The folder of the input ${id} holds ${entry.name}/, which is not a files connection of the Method arms (${[...connections].join(', ')}).`);
    }
    for (const expected of Object.values(doc.expected ?? {})) if (`${resolve(root, expected)}/`.startsWith(`${room}/`)) problems.push(`The expected answer ${expected} is in the folder of the input ${id}, which the arms get. Keep expected answers outside it.`);
  }
  // The deliverable: every arm hands in the same file. A plain agent's last message is no output.
  const plainArms = arms.filter(([, arm]) => armIsPlain(arm)).map(([armName]) => armName);
  if (plainArms.length && !doc.deliverable) problems.push(`The plain arm ${plainArms[0]} hands in a file, not its last message. Add deliverable: the path of the file that each input asks for, such as work/reply.md, in the folder of one of its files connections.`);
  if (projects.length && !doc.deliverable) problems.push(`The project arm ${projects[0]![0]} hands in a file, not its last message. Add deliverable: the path in the project of the file that the message asks for, such as decision.json.`);
  if (doc.deliverable && projects.length) {
    if (doc.deliverable.startsWith('/') || doc.deliverable.split('/').some(part => part === '..' || part === '')) problems.push(`The deliverable ${doc.deliverable} must be a path in the project folder, such as decision.json.`);
    for (const [id, value] of values) { try { deliverableOf(doc.deliverable, value); } catch (error) { problems.push(`For the input ${id}: ${(error as Error).message}`); } }
  } else if (doc.deliverable) {
    const first = doc.deliverable.split('/')[0]!;
    if (!doc.deliverable.includes('/') || doc.deliverable.split('/').some(part => part === '..' || part === '')) problems.push(`The deliverable ${doc.deliverable} must be a path in the room whose first folder is a files connection, such as work/reply.md.`);
    else for (const [armName, own] of armConnections) if (!own.includes(first)) problems.push(`The deliverable ${doc.deliverable} is in ${first}/, which is not a files connection of the Method arm ${armName}${own.length ? ` (${own.join(', ')})` : ''}. A Method arm hands in its file in one of its files folders.`);
    for (const [id, value] of values) { try { deliverableOf(doc.deliverable, value); } catch (error) { problems.push(`For the input ${id}: ${(error as Error).message}`); } }
  }
  // A project's message names values that every input gives.
  if (projects.length && doc.message && existsSync(resolve(root, doc.message))) {
    const template = readFileSync(resolve(root, doc.message), 'utf8');
    for (const [id, value] of values) { try { fillMessage(template, value, `The message ${doc.message}`); } catch (error) { problems.push(`For the input ${id}: ${(error as Error).message}`); } }
  }
  for (const m of measures) if (m.checklist && m.compares_with === 'nothing') problems.push(`The measure ${m.name} is a checklist from the expected answers, so it compares with labels, not nothing.`);
  // A checklist measure: each measured input's expected answer is its checklist.
  const events = doc.treatment?.events ?? [];
  for (const m of measures.filter(m => m.checklist)) {
    for (const id of inputs) {
      const p = doc.expected?.[id];
      if (!p) { problems.push(`The measure ${m.name} takes each input's checklist from its expected answer, and the input ${id} has none. Add expected: {${id}: FILE}.`); continue; }
      if (!existsSync(resolve(root, p))) continue;
      const items = checklistOf(expectedValue(root, p));
      if (!items.length) problems.push(`The expected answer of ${id} (${p}) lists no items. Write one item per line ("- item"), or a JSON list of items.`);
      for (const item of items) for (const n of item.covered_by) if (!events[n - 1] || !isCorrection(events[n - 1]!)) problems.push(`An item of ${p} is covered by event ${n}, which is not a correction of the treatment.`);
    }
    if (m.covered && !doc.treatment) problems.push(`The measure ${m.name} scores the items that corrections cover, and there is no treatment over time.`);
  }
  if (doc.treatment) {
    const { checkpoints } = doc.treatment;
    const writers = doc.treatment.feedback_writers ?? {};
    for (const [writerName, writer] of Object.entries(writers)) {
      if ([writer.code, writer.judge].filter(v => v !== undefined).length !== 1) problems.push(`The feedback writer ${writerName} needs exactly one of code or judge.`);
      if (writer.code && !existsSync(resolve(root, writer.code))) problems.push(`The code of the feedback writer ${writerName} (${writer.code}) is not there.`);
      if (writer.code && !['.mjs', '.js', '.py'].includes(extname(writer.code))) problems.push(`The code of the feedback writer ${writerName} must be a .mjs, .js or .py file.`);
      if (!events.some(event => event.feedback === writerName)) problems.push(`No event uses the feedback writer ${writerName}.`);
    }
    for (const at of doc.treatment.redesign ?? []) if (at > events.length) problems.push(`The redesign point ${at} is after the last event (${events.length}).`);
    if (doc.treatment.redesign && Object.values(doc.arms).some((arm: any) => typeof arm === 'object' && arm.instructions !== undefined)) problems.push('A redesign point needs .method or project arms: an arm with instructions has no redesign session yet.');
    events.forEach((event, i) => {
      const kinds = [event.correction !== undefined ? 'correction' : null, event.feedback !== undefined ? 'feedback' : null, event.model !== undefined ? 'model' : null].filter(Boolean);
      if (event.model !== undefined && (event.correction !== undefined || event.feedback !== undefined || event.input !== undefined)) problems.push(`Event ${i + 1}: a model event names only the model.`);
      else if (event.correction !== undefined && event.feedback !== undefined) problems.push(`Event ${i + 1} has both a correction and a feedback writer. Give one: fixed words, or the writer that writes them from the arm's own output.`);
      else if (!kinds.length && event.input === undefined) problems.push(`Event ${i + 1} needs a correction with its input, a feedback writer with its input, an input, or a model.`);
      else if ((event.correction !== undefined || event.feedback !== undefined) && event.input === undefined) problems.push(`Event ${i + 1}: a correction needs the input whose run it corrects.`);
      if (event.feedback !== undefined) {
        if (!writers[event.feedback]) problems.push(`Event ${i + 1} names the feedback writer ${event.feedback}, which is not one of treatment.feedback_writers${Object.keys(writers).length ? ` (${Object.keys(writers).join(', ')})` : ''}.`);
        if (event.input !== undefined && !doc.expected?.[event.input]) problems.push(`Event ${i + 1}: the feedback writer reads the hidden expected answer of ${event.input}, and it has none. Add expected: {${event.input}: FILE}.`);
      }
      if (event.source?.kind === 'code' && !existsSync(resolve(root, event.source.file))) problems.push(`Event ${i + 1}: its source names the code ${event.source.file}, which is not there.`);
      if (event.source && event.correction === undefined && event.feedback === undefined) problems.push(`Event ${i + 1} has a source and no correction or feedback writer whose words it names.`);
      if (event.input !== undefined) {
        if (teaching.length && !teaching.includes(event.input)) problems.push(`Event ${i + 1} uses ${event.input}, which is not a teaching input.`);
        else if (!teaching.length) {
          try { const value = inputValue(root, event.input); if (doc.deliverable) deliverableOf(doc.deliverable, value); }
          catch (error) { problems.push(`Event ${i + 1}: ${(error as Error).message}`); }
        }
      }
    });
    for (const c of checkpoints) if (c > events.length) problems.push(`The checkpoint ${c} is after the last of the ${events.length} events.`);
    if (new Set(checkpoints).size !== checkpoints.length) problems.push('A checkpoint is listed twice.');
    if (doc.rule.at === undefined) problems.push('With a treatment over time, the rule needs at: the checkpoint that decides.');
    else if (!checkpoints.includes(doc.rule.at)) problems.push(`The rule decides at ${doc.rule.at}, which is not one of the checkpoints (${checkpoints.join(', ')}).`);
  } else {
    if (doc.rule.at !== undefined) problems.push('The rule has at, but there is no treatment over time to have checkpoints.');
    if (teaching.length) problems.push('Teaching inputs are what the arms learn from in a treatment over time. Add the treatment, or remove teaching.');
  }
  for (const [id, sample] of Object.entries(doc.samples ?? {})) {
    if (!inputs.includes(id) && !teaching.includes(id)) problems.push(`samples names ${id}, which is not an input.`);
    if (!existsSync(resolve(root, sample))) problems.push(`The sample output for ${id} (${sample}) is not there.`);
    for (const room of [...inputs, ...teaching].map(other => inputRoom(root, other)).filter(Boolean)) if (`${resolve(root, sample)}/`.startsWith(`${room}/`)) problems.push(`The sample output ${sample} is in the folder of an input, which the arms get. Keep it outside.`);
  }
  for (const id of Object.keys(doc.about_inputs?.names ?? {})) if (!inputs.includes(id) && !teaching.includes(id)) problems.push(`about_inputs names ${id}, which is not an input.`);
  problems.push(...questionProblems(doc, root));
  for (const entry of doc.decided_by_you ?? []) {
    const [part, field] = entry.split('.');
    // A note is decided by part: notes.PART names the notes of that part.
    if (part === 'notes' ? !field || !(raw.notes && typeof raw.notes === 'object' && raw.notes[field] !== undefined) : ['id', 'decided_by_you'].includes(part!) || raw[part!] === undefined) problems.push(`decided_by_you names ${entry}, which is not a part of this file.`);
  }
  if (problems.length) throw Error(`${basename(path)} cannot run. ${problems.join(' ')}`);
  return doc;
}

/**
 * The facts that the page cannot find in the files or records, so the file must state them: who made the expected
 * answers (about_inputs.labels_by), what the main measure compares with (measure.compares_with), and who or what writes
 * the words of each written correction (source). Each missing
 * one in a plain sentence. method validate and method publish refuse a file with any; method run says them.
 */
export function comparisonGaps(doc: Comparison): string[] {
  const out: string[] = [];
  if (doc.expected && !doc.about_inputs?.labels_by) out.push('Say who made the expected answers, and how, in about_inputs.labels_by (for example "One researcher and two crowd workers; no lawyer"). The page shows it beside the right answers.');
  if (doc.expected && !doc.measure.checklist && !doc.measure.compares_with) out.push('Say what the main measure compares each output with in measure.compares_with: labels (the expected answers, made by about_inputs.labels_by) or nothing (it reads the output only). The page states it beside who made the labels.');
  const unsourced = (doc.treatment?.events ?? []).flatMap((e, i) => e.correction !== undefined && !e.source ? [i + 1] : []);
  if (unsourced.length) out.push(`Say who or what writes the words of correction${unsourced.length === 1 ? '' : 's'} ${unsourced.join(', ')} in source: {kind: person, who, expert: true or false}, {kind: code, file} or {kind: model, prompt}.`);
  return out;
}

/** The most questions that a comparison page asks. */
const MAX_QUESTIONS = 7;
/**
 * What is wrong with the questions: more than 7, one that shows no real thing, a file that is not there, or words of
 * Method's file instead of the study's (a file name, an arm's short name such as plain_told, or arm, plugin, project).
 * The quotes and files that a question shows are the real thing, so they may hold any words.
 */
function questionProblems(doc: Comparison, root: string): string[] {
  const questions = doc.questions ?? [], problems: string[] = [];
  if (questions.length > MAX_QUESTIONS) problems.push(`It has ${questions.length} questions. Keep the ${MAX_QUESTIONS} or fewer whose wrong answer would make the result meaningless; the page shows everything else.`);
  // An arm's short name that is not a plain word (plain_told, arm-2); a plain word such as method may be the study's own word.
  const ids = Object.keys(doc.arms).filter(id => /[_\-\d]/.test(id));
  questions.forEach((question, i) => {
    const n = `Question ${i + 1}`;
    if (!question.show.some(item => typeof item !== 'string')) problems.push(`${n} shows no real thing. Add {quote: TEXT} or {file: PATH} to show: the real message, correction or label, word for word.`);
    for (const item of question.show) if (typeof item !== 'string' && 'file' in item && !existsSync(resolve(root, item.file))) problems.push(`${n} shows ${item.file}, which is not there.`);
    const words = [question.ask, question.if_no, ...question.show.filter((item): item is string => typeof item === 'string')].join('\n');
    const file = words.match(/[\w./-]+\.(?:md|json|jsonl|py|mjs|js|ts|method|compare|txt|ya?ml|csv)\b/i)?.[0];
    if (file) problems.push(`${n} names the file ${file}. Say what it is, and show its words with {file: ${file}}.`);
    const id = ids.find(id => new RegExp(`(^|[^\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\w-]|$)`).test(words));
    if (id) problems.push(`${n} names the arm ${id}. Say which agent it is, such as "the plain agent".`);
    const word = words.match(/\b(arms?|plugins?|projects?)\b/i)?.[0];
    if (word) problems.push(`${n} says "${word}", a word of the file, not of the study. Say what the person would call it, such as "the agent with Method".`);
  });
  return problems;
}

/** The questions as method validate prints them for the writer to read again: what each shows, asks and means. */
export function questionsWords(doc: Comparison, root: string) {
  const reminder = 'The page asks only these, one at a time. Each shows the real thing, asks one direct question, and says what a "no" means. Read each as the person would: no file names, no short names of arms.';
  if (!doc.questions?.length) return { reminder: `This file has no questions. Write 3 to ${MAX_QUESTIONS} under questions: the choices whose wrong answer would make the result meaningless.`, values: [] };
  return { reminder, values: doc.questions.map(question => [...question.show.map(item => typeof item === 'string' ? item : `“${'quote' in item ? item.quote : short(readFileSync(resolve(root, item.file), 'utf8').trim(), 1500)}”`),
    question.ask, `If no: ${question.if_no}`, ...(question.for ? [`For ${question.for}.`] : [])].join('\n')) };
}

/** A model as an arm runs it: the agent (claude, codex, or hosted for a Method model), the model and the effort. */
export type ArmModel = { agent: 'claude' | 'codex' | 'hosted'; model: string | null; effort: string | null };
const modelWords = (m: ArmModel) => `${m.agent === 'claude' ? 'Claude Code' : m.agent === 'codex' ? 'Codex' : 'a hosted model'}${m.model ? ` (${m.model}${m.effort ? `, ${m.effort} effort` : ''})` : m.effort ? ` (its default model, ${m.effort} effort)` : ' (its default model)'}`;
/**
 * A model ID as people say it: claude-opus-5-5 → "Claude Opus 5.5", claude-sonnet-4-5-20250929 → "Claude Sonnet 4.5". Other
 * names stay as they are.
 */
export function modelName(id: string) {
  const claude = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i.exec(id);
  if (!claude) return id;
  const [, family, major, minor] = claude;
  return `Claude ${family!.charAt(0).toUpperCase()}${family!.slice(1).toLowerCase()} ${major}${minor ? `.${minor}` : ''}`;
}
/** A model in the words of the page: "Claude Opus 5.5 at high effort", "the model that Claude Code uses by default". */
const modelPhrase = (m: ArmModel) => `${m.model ? modelName(m.model) : `the model that ${m.agent === 'claude' ? 'Claude Code' : m.agent === 'codex' ? 'Codex' : 'the hosted model'} uses by default`}${m.effort ? ` at ${m.effort} effort` : ''}`;
/** The models that a Method arm's model steps and sessions run on. defaultAgent: the agent that a step with no model uses. */
async function methodModels(document: any, defaultAgent: 'claude' | 'codex'): Promise<ArmModel[]> {
  const { methodProfiles } = await import('@withmethod/runtime/agents.js');
  const profiles: Record<string, any> = methodProfiles(document);
  const found = new Map<string, ArmModel>();
  for (const step of Object.values(document.steps ?? {}) as any[]) for (const exec of [step.do, step.check]) {
    if (!exec) continue;
    let model: ArmModel | null = null;
    if (exec.kind === 'session') model = { agent: exec.agent, model: exec.model ?? null, effort: exec.reasoning_effort ?? null };
    else if (['call', 'agent'].includes(exec.kind)) {
      const profile = profiles[exec.model ?? 'default'];
      model = !profile ? { agent: defaultAgent, model: null, effort: null }
        : { agent: ['claude', 'codex'].includes(profile.backend) ? profile.backend : 'hosted', model: profile.model ?? null, effort: profile.reasoning_effort ?? profile.effort ?? null };
    }
    if (model) found.set(JSON.stringify(model), model);
  }
  return [...found.values()];
}

/**
 * The model of each arm. Every arm runs on the same model and effort unless the comparison tests the model: a plain
 * arm takes the Method arms' model, and arms that differ are refused with a plain message.
 */
export async function armModels(doc: Comparison, root: string): Promise<{ arms: Record<string, ArmModel[]>; shared: ArmModel | null }> {
  const { localAgent } = await import('@withmethod/runtime/agents.js');
  const defaultAgent: 'claude' | 'codex' = (await localAgent()) === 'codex' ? 'codex' : 'claude';
  const arms: Record<string, ArmModel[]> = {};
  // Project arms are compared only with project arms, and name their own model: the same for every arm unless tested.
  const projects = Object.entries(doc.arms).filter(([, arm]) => armIsProject(arm)) as Array<[string, ProjectArm]>;
  if (projects.length) {
    for (const [armName, arm] of projects) arms[armName] = [{ agent: arm.project, model: arm.model ?? null, effort: arm.effort ?? null }];
    return { arms, shared: doc.tested === 'model' ? null : arms[projects[0]![0]]![0]! };
  }
  for (const [armName, arm] of Object.entries(doc.arms)) if (armIsMethod(arm)) arms[armName] = await methodModels(readDocument(resolve(root, arm)), defaultAgent);
  const methodSets = Object.entries(arms).filter(([, models]) => models.length);
  const plainArms = Object.entries(doc.arms).filter(([, arm]) => armIsPlain(arm)) as Array<[string, PlainArm]>;
  if (doc.tested === 'model') {
    for (const [armName, arm] of plainArms) arms[armName] = [{ agent: arm.agent, model: arm.model ?? null, effort: arm.effort ?? null }];
    return { arms, shared: null };
  }
  const problems: string[] = [];
  const words = (models: ArmModel[]) => models.map(modelWords).join(' and ');
  for (const [armName, models] of methodSets) if (models.length > 1 && plainArms.length) problems.push(`The Method arm ${armName} runs its steps on more than one model (${words(models)}), so a plain arm cannot take its model. Give its model steps one model, or name the model as the tested difference (tested: model).`);
  const [first, ...rest] = methodSets;
  for (const [armName, models] of rest) if (JSON.stringify(models) !== JSON.stringify(first![1])) problems.push(`The arms ${first![0]} and ${armName} run on different models (${words(first![1])}; ${words(models)}). Every arm uses the same model and effort unless the comparison tests the model: give them the same model, or add tested: model.`);
  const shared = first && first[1].length === 1 ? first[1][0]! : null;
  for (const [armName, arm] of plainArms) {
    const model: ArmModel = shared ? { ...shared } : { agent: arm.agent, model: null, effort: null };
    if (shared && shared.agent !== arm.agent) problems.push(`The Method arm ${first![0]} runs on ${modelWords(shared)}, and the plain arm ${armName} is ${arm.agent === 'claude' ? 'Claude Code' : 'Codex'}. Every arm uses the same model unless the comparison tests the model: make the plain arm ${shared.agent === 'hosted' ? 'run on the same agent as the Method' : `agent: ${shared.agent}`}, or add tested: model.`);
    arms[armName] = [model];
  }
  const plainAgents = new Set(plainArms.map(([, arm]) => arm.agent));
  if (!shared && plainAgents.size > 1) problems.push('The plain arms are Claude Code and Codex, which run on different models. Every arm uses the same model unless the comparison tests the model: add tested: model.');
  if (problems.length) throw Error(`The comparison cannot run. ${problems.join(' ')}`);
  return { arms, shared: shared ?? (plainArms.length ? arms[plainArms[0]![0]]![0]! : null) };
}

/**
 * The rule as a sentence, as the result shows it. The guard compares the winning arm with the other arm (with more
 * than two arms, the best other arm) on the guard measure at the point that decides.
 */
export function ruleSentence(doc: Comparison) {
  const { margin, min_runs, at, guard } = doc.rule;
  const point = at !== undefined ? ` after ${plural(at, 'treatment event')}` : '';
  const other = Object.keys(doc.arms).length > 2 ? 'the best other arm\'s' : 'the other arm\'s';
  const guardText = guard ? `, and its ${guard.measure}${at !== undefined ? ' at that point' : ''} is not more than ${guard.max_drop} below ${other}` : '';
  return `An arm is better when its mean ${doc.measure.name}${point} is at least ${margin} above every other arm's, its lead is larger than the spread between two copies of the same agent${at !== undefined ? ' at that point' : ''}${guardText}, with at least ${plural(Math.max(2, min_runs), 'learner')} behind each point. Otherwise: can't tell yet.`;
}

// ---------------------------------------------------------------------------------------------------------------
// Names on the page

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/**
 * The name of each arm on the page, by its key: "Method agent" for the one Method arm (with more than one, each Method's
 * own name), and "plain Claude Code" or "plain Codex" (with the key when two plain arms are the same agent).
 */
export function armLabels(doc: Comparison, root: string) {
  const methods = Object.entries(doc.arms).filter(([, arm]) => armIsMethod(arm)) as Array<[string, string]>;
  const base: Record<string, string> = {};
  for (const [key, arm] of Object.entries(doc.arms)) {
    if (armIsProject(arm)) { base[key] = projectWords(arm); continue; }
    if (!armIsMethod(arm)) { base[key] = `plain ${arm.agent === 'claude' ? 'Claude Code' : 'Codex'}`; continue; }
    if (methods.length === 1) { base[key] = 'Method agent'; continue; }
    let name: unknown;
    try { name = readDocument(resolve(root, arm)).name; } catch { /* the file is checked elsewhere */ }
    base[key] = typeof name === 'string' && name.trim() ? name.trim() : `Method agent ${key}`;
  }
  const shared = (label: string) => Object.values(base).filter(other => other === label).length > 1;
  return Object.fromEntries(Object.entries(base).map(([key, label]) => [key, shared(label) ? `${label} (${key})` : label]));
}
/** A project arm as people say it: "Claude Code project", "Codex project with the Method plugin". */
const projectWords = (arm: ProjectArm) => `${projectAgentName(arm.project)} project${arm.plugins?.length ? ` with the ${arm.plugins.map(p => p === 'method' ? 'Method' : p).join(' and ')} plugin${arm.plugins.length === 1 ? '' : 's'}` : ''}`;
/** What a project arm starts with, in words, for the page (its starting instructions). */
export const projectStart = (arm: ProjectArm) => `A ${projectAgentName(arm.project)} project folder that starts ${arm.files ? `with the files of ${arm.files}` : 'empty'}. ${arm.plugins?.includes('method') ? 'It has the Method plugin: its skill and hooks, and the method command, signed in to your Method account.' : 'It has no plugin and no method command.'} Each piece of work is a new chat in the folder; only the folder and ${projectAgentName(arm.project)}\'s memory carry over.`;
/** The file that each arm hands in, by its name: "the file reply.md", or "the file that the task names" when the path takes a value of the input. */
export function deliverableWords(doc: Comparison) {
  if (!doc.deliverable) return null;
  return /\{\{/.test(doc.deliverable) ? `the file that the ${doc.about_inputs?.noun ?? 'input'} names` : `the file ${basename(doc.deliverable)}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Who decided each value

/** The parts of the comparison page; notes, decisions and Method's rules each name one. */
export type PagePart = 'arms' | 'same_for_both' | 'inputs' | 'treatment' | 'main_measure' | 'other_measures' | 'runs_per_point' | 'rule' | 'noise' | 'run_rules' | 'trial' | 'assumptions';
/** The page part of a note's part in the file: measure is the main measure, runs the runs per point. Notes on the question have no part on the page. */
const notePart = (part: string): PagePart | null => part === 'question' ? null : part === 'measure' ? 'main_measure' : part === 'runs' ? 'runs_per_point' : part as PagePart;
/** entries: the decided_by_you entries that make the value the person's. */
export type Decision = { part: PagePart; what: string; value: string; by: 'you' | 'writer' | 'method'; entries: string[] };
const short = (value: string, max = 300) => value.length > max ? `${value.slice(0, max - 1)}…` : value;
/**
 * Every value of the file, with who decided it: you when decided_by_you names it (a part, or each of the fields that
 * make the value), else the writer that wrote the file. Method's own values are in methodRules. what names the value in
 * its part as the page reads it: arms: difference, instructions, other differences; inputs: inputs, teaching inputs;
 * treatment: treatment; main_measure: main measure; other_measures: the measure's name; runs_per_point: learners;
 * rule: decision rule; trial: trial size; assumptions: the assumption's text; any part: note.
 */
export function decisions(doc: Comparison): Decision[] {
  const marked = doc.decided_by_you ?? [];
  const has = (key: string) => marked.some(entry => key === entry || key.startsWith(`${entry}.`));
  // A value made of several fields is yours when each of them is. The starting instructions are yours only when
  // decided_by_you names them (exact): naming the arm says which agent it is, not what its instructions say.
  const out: Decision[] = [];
  // keys: the fields that make the value; entries: what to add to decided_by_you to make it the person's (the keys, or their part).
  const add = (part: PagePart, what: string, value: string, keys: string[], options: { exact?: boolean; entries?: string[] } = {}) => out.push({ part, what, value: short(value, 2000),
    by: keys.length > 0 && keys.every(key => options.exact ? marked.includes(key) : has(key)) ? 'you' : 'writer', entries: options.entries ?? keys });
  const plain = Object.entries(doc.arms).filter(([, arm]) => armIsPlain(arm)) as Array<[string, PlainArm]>;
  const projects = Object.entries(doc.arms).filter(([, arm]) => armIsProject(arm)) as Array<[string, ProjectArm]>;
  add('arms', 'difference', doc.difference, ['difference']);
  if (plain.length) add('arms', 'instructions', plain.map(([armName, arm]) => `${armName}: ${arm.instructions}`).join('; '), plain.map(([armName]) => `arms.${armName}.instructions`), { exact: true });
  if (projects.length) add('arms', 'projects', projects.map(([armName, arm]) => `${armName}: ${projectWords(arm)}${arm.files ? `, starting with ${arm.files}` : ', starting empty'}`).join('; '), projects.map(([armName]) => `arms.${armName}`));
  if (doc.message) add('same_for_both', 'message', `Each chat starts with the message in ${doc.message}, filled with the input's values.`, ['message']);
  if (doc.first_message) add('same_for_both', 'first message', `The first chat of each project also gets ${doc.first_message}, before the message.`, ['first_message']);
  if (doc.treatment?.probe) add('treatment', 'probe', `At each checkpoint after the start, a new chat in a copy of each project asks: ${doc.treatment.probe}`, ['treatment']);
  if (doc.other_differences?.length) add('arms', 'other differences', doc.other_differences.join('; '), ['other_differences']);
  if (doc.tested) add('arms', 'tested', doc.tested, ['tested']);
  if (doc.deliverable) add('same_for_both', 'deliverable', `Each agent hands in ${deliverableWords(doc)}.`, ['deliverable']);
  add('inputs', 'inputs', doc.inputs.join(', '), ['inputs']);
  if (doc.teaching?.length) add('inputs', 'teaching inputs', doc.teaching.join(', '), ['teaching']);
  if (doc.treatment) {
    const corrections = doc.treatment.events.filter(isCorrection).length;
    for (const [writerName, writer] of Object.entries(doc.treatment.feedback_writers ?? {}))
      add('treatment', 'feedback writer', `${writerName}: ${writer.code ? `the script ${writer.code}` : `one Claude judge with the instruction: ${writer.judge}`}`, ['treatment']);
    add('treatment', 'treatment', `${plural(doc.treatment.events.length, 'event')}${corrections ? ` (${plural(corrections, 'correction')})` : ''}, ${doc.treatment.seed !== undefined ? `shuffled once with seed ${doc.treatment.seed}` : 'in the given order'}, measured after ${[...doc.treatment.checkpoints].sort((a, b) => a - b).join(', ')}`, ['treatment']);
  }
  const how = (m: Measure) => m.code ? `the script ${m.code}` : m.rubric ? `a rubric of ${plural(m.rubric.length, 'sentence')}` : m.checklist ? `each input's checklist from its expected answer${m.covered ? ', only the items that corrections cover so far' : ''}` : `a person answers: ${m.person}`;
  add('main_measure', 'main measure', `${doc.measure.name}: ${how(doc.measure)}`, ['measure', ...(doc.measure.checklist ? ['expected'] : [])]);
  (doc.other_measures ?? []).forEach((m, i) => add('other_measures', m.name, how(m), [`other_measures.${i + 1}`]));
  add('runs_per_point', 'learners', String(doc.runs), ['runs']);
  const ruleFields = ['margin', 'min_runs', ...(doc.rule.at !== undefined ? ['at'] : []), ...(doc.rule.guard ? ['guard'] : [])].map(f => `rule.${f}`);
  add('rule', 'decision rule', ruleSentence(doc), ruleFields, { entries: ['rule'] });
  (doc.assumptions ?? []).forEach((a, i) => add('assumptions', short(typeof a === 'string' ? a : a.text, 200), typeof a === 'string' ? a : a.text, [`assumptions.${i + 1}`]));
  for (const [part, list] of Object.entries(doc.notes ?? {})) {
    const page = notePart(part);
    if (page) for (const note of list ?? []) add(page, 'note', note, [`notes.${part}`]);
  }
  return out;
}

/**
 * The rules that Method applies to this comparison, in plain words, by the part of the page that shows them. The page
 * is for the person who asked: it says agent, copy and correction, names a model as people say it, and names no
 * command, file path or step.
 */
export function methodRules(doc: Comparison, settings: { model: ArmModel | null; judge: { agent: string; model: string | null }; labels: Record<string, string> }) {
  const rules: Array<{ part: PagePart; text: string }> = [];
  const add = (part: PagePart, text: string) => rules.push({ part, text });
  const plain = Object.entries(doc.arms).filter(([, arm]) => armIsPlain(arm)) as Array<[string, PlainArm]>;
  const projects = Object.entries(doc.arms).filter(([, arm]) => armIsProject(arm)) as Array<[string, ProjectArm]>;
  const corrections = (doc.treatment?.events ?? []).some(isCorrection);
  const feedback = (doc.treatment?.events ?? []).some(e => e.feedback !== undefined);
  const web = doc.tested === 'tools';
  const agentName = (agent: string) => agent === 'claude' ? 'Claude Code' : 'Codex';
  if (corrections) {
    for (const [armName, arm] of plain) add('arms', `${capital(settings.labels[armName] ?? armName)}: a ${agentName(arm.agent)} session reads the correction and the wrong output, then edits the agent's instructions file. The edited file is what the agent keeps.`);
    for (const [armName] of Object.entries(doc.arms).filter(([, arm]) => armIsMethod(arm))) add('arms', `${capital(settings.labels[armName] ?? armName)}: Method marks the wrong run with the correction. A session of the same agent changes the agent's Method and writes a check of the correction. Method keeps the change only when the check fails before it and passes after it, every earlier check still passes, and the person's own words are unchanged.`);
  }
  if (doc.tested === 'model') add('same_for_both', 'The model is the tested difference, so each agent runs on its own model.');
  else {
    add('same_for_both', `Every agent runs on ${settings.model ? modelPhrase(settings.model) : 'the model that its agent uses by default'}.`);
    if (corrections && !projects.length) add('same_for_both', 'The session that changes an agent after a correction runs on the same model.');
  }
  if (projects.length) {
    // The words of the page for the projects' agent: Claude Code, Codex, or "the agent" when the model is tested across both.
    const agents = new Set(projects.map(([, arm]) => arm.project));
    const who = agents.size === 1 ? projectAgentName([...agents][0]!) : null;
    if (who === 'Codex') {
      add('same_for_both', 'Every chat runs in a clean room: a fresh home folder with only the Codex sign-in, so no agent has your instructions, memory, settings, plugins or connectors. Codex keeps what a person\'s Codex keeps: each copy keeps its project folder (with its AGENTS.md) and the AGENTS.md and memories of its Codex home from one chat to the next, and nothing else.');
      add('same_for_both', `Every chat has the same Codex tools (files and commands), and runs commands without asking${web ? ', with web search' : ', without web search'}.`);
      if (projects.some(([, arm]) => arm.plugins?.includes('method'))) add('same_for_both', 'A Method fix that a chat starts runs on Codex, on the same model.');
    } else if (who) {
      add('same_for_both', 'Every chat runs in a clean room: a fresh home folder with only the Claude Code sign-in, so no agent has your instructions, memory or settings. Claude Code\'s memory is on, as in the desktop app: each copy keeps its project folder and its Claude Code memory from one chat to the next, and nothing else.');
      add('same_for_both', `Every chat has the same Claude Code tools (files, commands and subagents)${web ? ', and the web' : ', without the web'}.`);
    } else {
      add('same_for_both', 'Every chat runs in a clean room: a fresh home folder with only its agent\'s sign-in, so no agent has your instructions, memory or settings. Each copy keeps its project folder and its agent\'s memory from one chat to the next, and nothing else.');
      add('same_for_both', `Every chat has its agent\'s own tools for files and commands${web ? ', and the web' : ', without the web'}.`);
    }
    for (const [armName, arm] of projects) add('arms', `${capital(settings.labels[armName] ?? armName)}: ${arm.plugins?.includes('method') ? 'the Method plugin is loaded in every chat (its skill and hooks), and the method command is on its path, signed in to your Method account. Whether it uses Method is up to the agent.' : 'no plugin, and no method command.'}`);
    add('treatment', 'Each event is one new chat in the project folder. The first message is the task: the input\'s files are put in the folder, and the message asks for the file to hand in. After the agent works, a correction is the second message of the same chat; when the feedback writer finds nothing wrong, the second message is "That\'s right, thanks." Then the chat ends.');
    if (doc.first_message) add('treatment', 'The first chat of each project starts with the same first material for every agent, before the message.');
    add('treatment', 'A correction counts as received when its chat ended, and every Method fix that the chat started had ended. A chat that stops (a usage limit too) is not received, and the comparison stops there.');
    add('treatment', 'For each correction the page says what the agent did in the project: the files it wrote or changed, the Methods it built, and the method commands it ran.');
    add('main_measure', `A checkpoint is measured on copies of each project and its ${who ?? 'agent\'s'} memory: each checking input is a new chat in a fresh copy, so measuring never changes them.`);
  } else add('same_for_both', 'No agent has personal instructions, memory, settings, skills or plugins, and each works on its own copy of the files it reads.');
  if (doc.treatment?.redesign) {
    const points = [...new Set(doc.treatment.redesign)].sort((x, y) => x - y).map(n => n === 0 ? 'before the first event' : `after event ${n}`);
    add('treatment', `Each arm gets one redesign session at the same points: ${points.join(', ')}. An agent with Method runs method redesign on its Methods: one agent session rewrites each Method from the problem, with the guide's design rules and every second saved check (the 1st, 3rd, 5th, ...) with its correction; the others are held back from it. Method runs the old and the new version once on the inputs of the held-back checks, and keeps the new one only when every test completes, every previously passing case still passes, and it either passes more cases within 1.2 times the tokens or uses fewer tokens at equal accuracy; otherwise the page says "Redesign tried and discarded" with both counts. An agent without Method gets one chat that says: "${NOTES_MESSAGE}" A checkpoint at the same point measures after the session.`);
    add('treatment', 'Before each checkpoint, an agent with Method tests every earlier correction of its Methods; one that a later fix broke goes back to its learner as a correction, so a break is found by the next checkpoint at the latest.');
  }
  if (doc.user_files?.length) add('arms', `Only ${doc.user_files.join(', ')} ${doc.user_files.length === 1 ? 'is' : 'are'} the user's own words in the starting folders; every other text of a starting Method was written for the comparison, so a fix may change it.`);
  add('same_for_both', web ? 'The tools are the tested difference, so the agents may use the web.' : 'No agent can use the web.');
  if (doc.deliverable) add('same_for_both', 'Only the handed-in file is measured.');
  if (doc.deliverable && plain.length) add('same_for_both', 'A plain agent\'s last message is not its output.');
  if (plain.length) add('same_for_both', 'A plain agent gets its starting instructions and the same task as the Method agent, with the same files.');
  if (corrections) {
    add('treatment', 'Corrections arrive one at a time: an agent finishes learning from one correction before it gets the next.');
    add('trial', `Before approval, the trial gives one copy of each agent its first ${TRIAL_EVENTS} corrections, to show what it received and what changed it, and how long one takes. The full run gives every copy the rest.`);
    add('treatment', `An agent has up to ${FIX_LIMIT_MS / 3_600_000} hours to learn from each correction.`);
    if (!projects.length) add('treatment', 'A correction counts as received when Method\'s fix ended: it applied a tested change, found that the run already does what the correction asks, or found no fix. For a plain agent it counts as received when the session that edits the instructions finished, edited or not. When Method\'s fix could not test a change or stopped (a usage limit too), the correction is not received, and the comparison stops there.');
    if (!projects.length) add('treatment', 'Each agent\'s page counts both: the corrections it received, and those that changed the agent (a tested change applied, or the instructions edited), and shows what each correction changed.');
  }
  if (feedback) {
    add('treatment', 'A feedback writer reads each agent\'s own output of its training run and the hidden expected answer, and writes the correction that this agent gets. So each agent\'s corrections are about its own work, and their words differ by design. Each agent\'s page lists the words it received.');
    add('treatment', 'Every agent has the same feedback writer and the same hidden answer. The writer is not told which agent did the work.');
    add('treatment', 'A feedback writer says what it checked. When it checked the whole output and found nothing wrong, the agent is told that its output was right (was right). When it checked only a part and found nothing wrong there, the agent gets no feedback (no feedback): nothing tells it the rest is right.');
  }
  add('runs_per_point', `Runs count separate copies of each agent: each copy${doc.treatment ? ' gets the full treatment and' : ''} is measured once per input at each point.`);
  if ([doc.measure, ...(doc.other_measures ?? [])].some(m => m.rubric || m.checklist)) {
    add('main_measure', settings.judge.agent === 'codex' ? `One Codex judge (${settings.judge.model ? modelName(settings.judge.model) : 'the model that Codex uses by default'}) marks each item met, partly or not met. Partly counts as half.`
      : `One Claude judge (${settings.judge.model ? modelName(settings.judge.model) : 'the model that Claude Code uses by default'}) marks each item met, partly or not met. Partly counts as half.`);
    add('main_measure', 'The judge reads the handed-in file, every source the agent read in full, and the checklist.');
  }
  add('main_measure', 'Every item and every run counts the same.');
  if ([doc.measure, ...(doc.other_measures ?? [])].some(m => m.checklist)) add('main_measure', 'A checklist comes from each input\'s expected answer: each item counts for that input only, and nothing is added to it.');
  if (doc.measure.covered) add('main_measure', 'At each checkpoint only the items that a correction given so far covers count.');
  if (corrections) add('other_measures', 'Usage per correction for each agent is shown and does not decide: tokens when every agent reports them, else minutes.');
  if (!doc.measure.person) add('rule', `If the main measure is a share from 0 to 1 and every agent already scores more than ${fixed(1 - doc.rule.margin)} (1 minus the margin) at the start, no agent can lead by the margin, so the comparison stops before approval.`);
  add('rule', 'An agent is not better when two copies of the same agent differ at the point that decides by as much as its lead: the lead could come from which copies learned what.');
  add('noise', `The trial runs every checking input at the start with ${NOISE_LEARNERS} copies of each agent, and shows how much two copies differ. It does not stop the comparison: the spread between copies at the point that decides is part of the decision.${doc.measure.covered ? ' No item is covered at the start, so the start is measured on all items of the same checklist.' : ''}`);
  // Where run content goes, with the workspace's name, is the page's own line.
  add('run_rules', 'A failed run stops the comparison until you run it again. Runs that did not change are reused.');
  return rules;
}

// ---------------------------------------------------------------------------------------------------------------
// Compiling: the comparison folder, the arm copies, and the generated Method

/** The folder of a comparison's generated Method, arm copies, runs and marks: .compare/NAME/ beside the file. */
export const comparisonFolder = (file: string) => join(dirname(authoringPath(file)), '.compare', basename(file).replace(/\.compare$/i, ''));
const stageScript = `import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
// One stage of a comparison: the method CLI that runs this Method does the work (method __compare STAGE).
const run = spawnSync('method', ['__compare', process.argv[2]], { input: readFileSync(0), stdio: ['pipe', 'inherit', 'inherit'] });
if (run.error) console.error(run.error.message);
process.exitCode = run.error ? 1 : run.status ?? 1;
`;

/**
 * Write `id: cmp_...` as the first line of a comparison file (the first key of a JSON file), the way a Method file keeps
 * its Method ID. The rest of the file is unchanged.
 */
export function writeComparisonId(file: string, id: string) {
  const path = authoringPath(file), text = readFileSync(path, 'utf8');
  const next = /^\s*\{/.test(text)
    ? JSON.stringify((({ id: _old, ...rest }) => ({ id, ...rest }))(JSON.parse(text)), null, /\n {2}"/.test(text) ? 2 : undefined) + (text.endsWith('\n') ? '\n' : '')
    : [`id: ${id}`, ...text.split('\n').filter(line => !/^id:/.test(line))].join('\n');
  writeFileSync(path, next, { mode: 0o600 });
}
/** The file's comparison ID; writes a new one when the file has none. */
function ensureComparisonId(file: string, doc: Comparison) {
  if (doc.id) return doc.id;
  const id = `cmp_${randomBytes(16).toString('hex')}`;
  writeComparisonId(file, id);
  return id;
}

/** The files of a folder, hashed, for an arm's content hash. The id: line of the Method is left out. */
function folderHash(dir: string, methodFile?: string) {
  const parts: Array<[string, string]> = [];
  const walk = (sub: string) => {
    for (const entry of readdirSync(join(dir, sub), { withFileTypes: true })) {
      const rel = sub ? `${sub}/${entry.name}` : entry.name;
      if (entry.name === '.method-runs' || entry.name === 'node_modules' || entry.name === '.method') continue;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) parts.push([rel, rel === methodFile ? sha(methodContent(readDocument(join(dir, rel)))) : sha(readFileSync(join(dir, rel)))]);
    }
  };
  walk('');
  return sha(parts.sort((a, b) => a[0].localeCompare(b[0])));
}

/**
 * Copy a Method arm into the comparison folder: its package files (Method file, scripts, declared files, lockfiles,
 * learned rules) and its cases, under its own Method ID that stays the same across runs. Its bound file folders are
 * copied beside it once per run of the comparison, so every cell starts from the same files.
 */
async function copyArm(source: string, target: string) {
  const root = dirname(source), file = basename(source);
  const document = readDocument(source), workflow = loadWorkflow(methodContent(document));
  const idFile = join(target, 'id.json');
  const id = existsSync(idFile) ? JSON.parse(readFileSync(idFile, 'utf8')).id : newMethodId();
  const method = join(target, 'method');
  removeTree(method);
  mkdirSync(method, { recursive: true, mode: 0o700 });
  for (const name of packageFileNames(root, workflow)) { mkdirSync(dirname(join(method, name)), { recursive: true }); cpSync(join(root, name), join(method, name)); }
  if (!packageFileNames(root, workflow).includes(file)) cpSync(source, join(method, file));
  if (existsSync(join(root, 'cases'))) cpSync(join(root, 'cases'), join(method, 'cases'), { recursive: true, filter: path => basename(path) !== 'snapshot' });
  writeMethodId(join(method, file), id);
  writePrivateJson(idFile, { id });
  // The folders that the arm's Method reads and writes (files connections), as this computer binds them for the original.
  const { localSetup } = await import('./local-setup.js');
  const environment = (await localSetup(source, {})).config.environment ?? {};
  const env = join(target, 'environment');
  removeTree(env);
  const folders: Record<string, string> = {};
  for (const [envName, definition] of Object.entries(workflow.environment ?? {}) as Array<[string, any]>) {
    const bound = environment[envName];
    if (definition.type !== 'files' || typeof bound !== 'string' || !existsSync(bound)) continue;
    cpSync(bound, join(env, envName), { recursive: true, filter: path => !['.git', 'node_modules', '.venv', '.method-runs'].includes(basename(path)) });
    folders[envName] = join(env, envName);
  }
  return { dir: method, file, id, hash: folderHash(method, file), folders, run_data: document.run_data === 'device' ? 'device' : 'account' };
}

/** Marks that a person gave on earlier runs, by output and measure, so a rerun does not ask again. */
const marksFile = (folder: string) => join(folder, 'marks.json');
const readMarks = (folder: string): Record<string, number> => { try { return JSON.parse(readFileSync(marksFile(folder), 'utf8')); } catch { return {}; } };

/**
 * Steps of the generated Method, by stage. All are scripts that run method __compare STAGE. The stages that only plan
 * and report (and so cost nothing) change state.reported, which keeps them from being reused: they report to the
 * account on every run. approved: the person already said go to this version of the file, so the approval does not ask.
 */
/**
 * approval.trial: the person said yes to the trial (on the comparison page, or with method answer), or no page asks
 * (signed out); else the Trial approval step asks, with the page's link. approval.full_run: the same for the full run.
 */
function generatedMethod(doc: Comparison, previousId: string | undefined, counts: { cells: number }, approval: { trial: boolean; full_run: boolean; url: string | null }) {
  const treatment = !!doc.treatment, person = [doc.measure, ...(doc.other_measures ?? [])].some(m => m.person !== undefined);
  const stage = (name: string) => ({ kind: 'run', runtime: 'node', entrypoint: 'stage.mjs', args: [name] });
  const list = { type: 'list', items: { type: 'text' } };
  const treated = treatment ? { treated: 'treatment' } : {};
  const reports = ['state.reported'];
  const steps: Record<string, any> = {};
  const onPage = (question: string) => approval.url ? `Answer "${question}" on the comparison page, ${approval.url}, then run the comparison again. Or, when the person said it here, pass their answer: ` : '';
  steps.trial_approve = approval.trial
    ? { name: 'Trial approval', purpose: 'The person said yes to the trial of this version of the file.', in: { comparison: 'inputs.comparison' }, do: stage('trial_approved'), out: { start: { type: 'boolean' } } }
    : { name: 'Trial approval', purpose: 'The person says yes to the trial on the comparison page.', in: { comparison: 'inputs.comparison' },
      ask: `Run the trial of "${doc.question.replace(/"/g, "'")}"? ${onPage('Run the trial?') || 'Answer '}start: true to run it, or start: false to stop.`, out: { start: { type: 'boolean', description: 'true to run the trial.' } } };
  if (treatment) steps.trial_treat = { name: 'Trial treatment', purpose: `Gives the first learner of each arm the first ${TRIAL_EVENTS} treatment events, one at a time, and records what it received and what happened to each.`, in: { comparison: 'inputs.comparison', start: 'start' }, do: stage('trial_treat'), changes: ['state.treatment'], out: { trial_treatment: { type: 'text' } } };
  steps.trial_plan = { name: 'Trial plan', purpose: `Lists the trial runs (each arm at the start on the first inputs, with ${NOISE_LEARNERS} learners) that have not finished yet, and reports them to the comparison page.`, in: { comparison: 'inputs.comparison', start: 'start', ...(treatment ? { treated: 'trial_treatment' } : {}) }, do: stage('trial_plan'), changes: reports, out: { trial_cells: list, trial_done: list } };
  steps.trial = { name: 'Trial', purpose: 'Runs each trial cell.', each: { cell: 'trial_cells' }, concurrency: 4, do: stage('trial_cell'), out: { trial_run: { type: 'text' } } };
  steps.trial_gather = { name: 'Trial grades', purpose: 'Lists each trial run with the measures that grade it (a person marks only after the full run).', in: { comparison: 'inputs.comparison', trial_runs: 'trial_run', trial_done: 'trial_done', ...(treatment ? { treated: 'trial_treatment' } : {}) }, do: stage('trial_gather'), out: { trial_graded: list } };
  steps.trial_grade = { name: 'Trial grade', purpose: 'Gives each trial run its number on each measure, with the judge\'s verdicts.', each: { item: 'trial_graded' }, concurrency: 4, do: stage('trial_grade'), out: { trial_grade: { type: 'text' } } };
  steps.trial_check = { name: 'Treatment and noise check', purpose: 'Says what each arm received and what happened to each correction, and stops when an arm did not receive everything. Measures the noise at the start and stops when it is more than half the margin. Estimates the full run from the trial.', in: { comparison: 'inputs.comparison', runs: 'trial_run', done: 'trial_done', grades: 'trial_grade', ...(treatment ? { treated: 'trial_treatment' } : {}) }, do: stage('check'), changes: reports, out: { trial_summary: { type: 'text' } } };
  steps.approve = approval.full_run
    ? { name: 'Approval', purpose: 'The person already approved the full run of this version of the file.', in: { summary: 'trial_summary' }, do: stage('approved'), out: { go: { type: 'boolean' } } }
    : { name: 'Approval', purpose: 'The person reads the trial and says go.', in: { summary: 'trial_summary' }, ask: `{{summary}}\n\nStart the full run? ${onPage('Run the full run?') || 'Answer '}go: true to start it, or go: false to stop.`, out: { go: { type: 'boolean', description: 'true to start the full run.' } } };
  if (treatment) steps.treat = { name: 'Treatment', purpose: 'Gives each learner of each arm every treatment event, one at a time and in order, freezes a copy at each checkpoint, and records what it received and what happened to each.', in: { comparison: 'inputs.comparison', go: 'go' }, do: stage('treat'), changes: ['state.treatment'], out: { treatment: { type: 'text' } } };
  steps.plan = { name: 'Plan', purpose: 'Lists every cell of the full run that has not finished yet, and reports the plan to the comparison page.', in: { comparison: 'inputs.comparison', go: 'go', ...treated }, do: stage('plan'), changes: reports, out: { cells: list, done: list } };
  steps.cells = { name: 'Full run', purpose: 'Runs each cell: one learner of one arm on one input, at one checkpoint.', each: { cell: 'cells' }, concurrency: 4, do: stage('cell'), out: { full_run: { type: 'text' } } };
  const runs = { trial_runs: 'trial_run', trial_done: 'trial_done', full_runs: 'full_run', done_runs: 'done' };
  if (person) {
    steps.to_mark = { name: 'Outputs to mark', purpose: 'Lists the outputs that a person has not marked yet.', in: { comparison: 'inputs.comparison', marks: 'inputs.marks', ...runs }, do: stage('to_mark'), out: { mark_questions: list, mark_keys: list } };
    steps.mark = { name: 'Person marks', purpose: 'A person marks each output with a number.', each: { question: 'mark_questions' }, ask: '{{question}}', out: { mark: { type: 'number', description: 'The number for this output.' } } };
  }
  steps.gather = { name: 'Gather', purpose: 'Lists every run with the measures that grade it.', in: { comparison: 'inputs.comparison', marks: 'inputs.marks', ...runs, ...treated, ...(person ? { mark_keys: 'mark_keys', marks_given: 'mark' } : {}) }, do: stage('gather'), out: { graded: list } };
  steps.grade = { name: 'Grade', purpose: 'Gives each run its number on each measure, with the judge\'s verdicts.', each: { item: 'graded' }, concurrency: 4, do: stage('grade'), out: { grade: { type: 'text' } } };
  steps.decide = { name: 'Decide', purpose: 'Applies the decision rule, writes the result and reports it to the comparison page.', in: { comparison: 'inputs.comparison', grades: 'grade', trial_grades: 'trial_grade', ...runs, ...treated }, do: stage('decide'), changes: reports, out: { answer: { type: 'text', description: 'The answer, the rule as a sentence, what each arm received, and n per point.' } } };
  const most = 2_147_483_647;
  return {
    format: 'method/3.4', ...(previousId ? { id: previousId } : {}),
    name: `Comparison: ${doc.question}`.slice(0, 200), goal: doc.question,
    inputs: { comparison: { type: 'text', description: 'The checked comparison, as JSON.' }, marks: { type: 'text', description: 'Marks that a person gave earlier, as JSON.' } },
    state: { reported: { type: 'text', description: 'When the comparison page last got a report.', default: '' },
      ...(treatment ? { treatment: { type: 'text', description: 'What each arm received so far.', default: '' } } : {}) },
    limits: { timeout_ms: most, max_invocations: 4 * counts.cells + 100, step: { timeout_ms: most } },
    steps, result: 'answer',
  };
}

/** An assumption as the account keeps it: its words, what it would mean if false, how to check it, and who stated it. */
function assumptionsOf(doc: Comparison) {
  const marked = doc.decided_by_you ?? [];
  const byYou = (i: number) => marked.some(entry => entry === 'assumptions' || entry === `assumptions.${i + 1}`);
  return [
    ...(doc.treatment ? [{ text: 'Each agent received its full treatment.', if_false: 'An agent that missed part of its treatment is not measured on what the question asks.', check: 'Method counts what each copy of each agent received, and gives no answer when one is short.', by: 'method' as const, checked_by: 'treatment' as const }] : []),
    ...(doc.assumptions ?? []).map((a, i) => {
      const value = typeof a === 'string' ? { text: a } as { text: string; if_false?: string; check?: string; limit?: true } : a;
      return { text: value.text, ...(value.if_false ? { if_false: value.if_false } : {}), check: value.check ?? null, by: byYou(i) ? 'you' as const : 'writer' as const, ...(value.limit ? { limit: true } : {}) };
    }),
  ];
}

/**
 * The comparison as the account keeps it (packages/contracts/src/comparison.ts in the account's repository): the parts
 * of the definition, each input's name and uploaded content, the checklists, who decided each value, and Method's rules.
 * upload: puts a text in the account and returns its reference (null when signed out).
 */
async function accountSpec(doc: Comparison, root: string, arms: Array<{ name: string; label: string; id?: string; plain?: Plain; project?: Project }>, events: Array<{ input: { id: string }; text?: string; feedback?: { name: string }; source?: Source }>,
  checklists: Record<string, ChecklistItem[]>, settings: { model: ArmModel | null; judge: { agent: 'claude' | 'codex'; model: string | null }; device: boolean }, upload: (text: string) => Promise<{ sha256: string; bytes: number } | null>, exhibits: Exhibits | null = null) {
  const measure = async (m: Measure) => ({ name: m.name, how: m.code ? 'code' : m.rubric || m.checklist ? 'model' : 'person', ...(m.description ? { description: m.description } : {}),
    ...(m.rubric ? { rubric: m.rubric.map(line => `- ${line}`).join('\n') } : {}),
    ...(m.checklist ? { checklists: Object.fromEntries(doc.inputs.map(id => [id, (checklists[id] ?? []).map(item => short(item.text, 2000))])) } : {}) });
  const kinds = doc.treatment?.events ?? [];
  const kind = kinds.every(isCorrection) ? 'Corrections' : kinds.every(e => !isCorrection(e)) ? 'New inputs' : 'Events';
  const corrections = kinds.some(isCorrection);
  const about = doc.about_inputs;
  // Each input's name and content (its JSON values), uploaded first: the account refuses a name whose content it lacks.
  const details: Record<string, { name: string; file?: { sha256: string; bytes: number } }> = {};
  if (!settings.device) for (const id of [...doc.inputs, ...(doc.teaching ?? [])]) {
    const value = inputValue(root, id), file = await upload(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    details[id] = { name: about?.names?.[id] ?? id.replace(/^.*[/\\]/, '').replace(/\.[a-z0-9]+$/i, ''), ...(file ? { file } : {}) };
  } else for (const id of [...doc.inputs, ...(doc.teaching ?? [])]) details[id] = { name: about?.names?.[id] ?? id.replace(/^.*[/\\]/, '').replace(/\.[a-z0-9]+$/i, '') };
  const notes: Record<string, string[]> = {};
  for (const [part, list] of Object.entries(doc.notes ?? {})) { const page = notePart(part); if (page && list?.length) notes[page] = [...(notes[page] ?? []), ...list]; }
  return {
    question: doc.question,
    arms: arms.map(arm => ({ id: arm.name, name: arm.label, ...(arm.plain ? { agent: arm.plain.agent, instructions: arm.plain.instructions } : arm.project ? { agent: arm.project.agent, instructions: arm.project.start_words } : { method_id: arm.id }) })),
    difference: doc.difference, ...(doc.other_differences?.length ? { other_differences: doc.other_differences } : {}),
    inputs: { checking: doc.inputs, ...(doc.teaching?.length ? { teaching: doc.teaching } : {}), ...(about?.description ? { description: about.description } : {}),
      ...(about?.teaching_description ? { teaching_description: about.teaching_description } : {}), ...(about?.noun ? { noun: about.noun } : {}),
      ...(about?.labels_by ? { labels_by: about.labels_by } : {}), details },
    main_measure: await measure(doc.measure),
    other_measures: [...await Promise.all((doc.other_measures ?? []).map(measure)),
      ...(corrections ? [{ name: 'Usage per correction', how: 'usage', higher_is_better: false, description: 'What each arm used to take one correction (its training run or chat, the Method runs that the chat started, and its fix or edit): tokens when every agent reports them, else minutes.' }] : [])],
    rule: doc.rule, runs_per_point: doc.runs, learners: doc.runs,
    ...(doc.treatment ? { treatment: { kind, items: kinds.length, checkpoints: [...doc.treatment.checkpoints].sort((a, b) => a - b),
      order: doc.treatment.seed !== undefined ? 'shuffled' : 'given', ...(doc.treatment.seed !== undefined ? { seed: doc.treatment.seed } : {}),
      list: events.map(e => ({ input: e.input.id, text: short(e.text ?? (e.feedback ? feedbackWords(e.feedback.name, doc.treatment?.feedback_writers?.[e.feedback.name]?.code) : `New input: ${e.input.id}`), 4000), ...(e.feedback ? { writer: e.feedback.name } : {}),
        ...(e.source ? { source: short(sourceWords(e.source), 2000), expert_words: e.source.kind === 'person' && e.source.expert } : {}) })) } } : {}),
    ...(doc.expected ? { expected_answers: true } : {}),
    judge: { agent: settings.judge.agent, model: settings.judge.model ?? `${settings.judge.agent === 'codex' ? 'Codex' : 'Claude Code'}'s default model` },
    assumptions: assumptionsOf(doc),
    ...(doc.questions ? { questions: doc.questions.map(question => ({
      // A file shows its text, never its name.
      show: question.show.map(item => typeof item === 'string' ? { said: item } : 'quote' in item ? { quote: item.quote } : { quote: short(readFileSync(resolve(root, item.file), 'utf8').trim(), 8000) }),
      ask: question.ask, if_no: question.if_no, ...(question.for ? { for: question.for } : {}) })) } : {}),
    ...(Object.keys(notes).length ? { notes } : {}),
    decisions: decisions(doc),
    method_rules: methodRules(doc, { ...settings, labels: Object.fromEntries(arms.map(arm => [arm.name, arm.label])) }),
    ...(exhibits && (exhibits.see.length || exhibits.scored.length) ? { exhibits } : {}),
  };
}

/**
 * A feedback event in the treatment list, before any agent has received it: its words are written at run time from
 * each agent's own output, so the list says who writes them. The page shows each agent's real words once received.
 */
const feedbackWords = (writer: string, code?: string) => `Not written yet: ${code ? `code (${basename(code)})` : `the judge ${writer}`} writes it from each agent's own output when the agent hands it in.`;

/** A list in one order made from a seed (the same every time), or as it is without a seed. */
export function shuffled<T>(list: T[], seed: number | undefined): T[] {
  if (seed === undefined) return [...list];
  let state = seed >>> 0;
  const next = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return out;
}

/** The person said go to this version of the file (on this computer, or the account's version is past its trial). */
const approvalFile = (folder: string) => join(folder, 'approval.json');
/** The person said yes to the trial of this version of the file (on the page, or with method answer on this computer). */
const trialApprovalFile = (folder: string) => join(folder, 'trial-approval.json');
const isTrialApproved = (folder: string, digest: string) => { try { return JSON.parse(readFileSync(trialApprovalFile(folder), 'utf8')).spec_digest === digest; } catch { return false; } };
function isApproved(folder: string, digest: string) {
  const account = readAccount(folder);
  if (account?.spec_digest === digest && ['running', 'done'].includes(account.stage)) return true;
  try { return JSON.parse(readFileSync(approvalFile(folder), 'utf8')).spec_digest === digest; } catch { return false; }
}

/** The tools of a plain arm and of its builder: the file tools (Codex works through its shell), and the web only when tools are tested. */
const plainTools = (agent: 'claude' | 'codex', web: boolean) => [...(agent === 'codex' ? ['shell'] : []), 'read', 'write', 'edit', 'search', ...(web ? ['web'] : [])];
/** A Method of one session step with a room: a plain arm's run, its builder's edit, or the judge. */
function sessionMethod(title: string, goal: string, agent: 'claude' | 'codex', model: ArmModel | null, tools: string[], prompt: string, inputs: string[], timeoutMs: number) {
  return {
    format: 'method/3.4', name: title, goal,
    inputs: Object.fromEntries([...inputs, 'room'].map(key => [key, { type: 'text', ...(key === 'room' ? { description: 'The folder that the session works in.' } : {}) }])),
    limits: { timeout_ms: timeoutMs + 60_000, step: { timeout_ms: timeoutMs } },
    steps: { work: { in: Object.fromEntries([...inputs, 'room'].map(key => [key, `inputs.${key}`])), out: 'session',
      do: { kind: 'session', agent, ...(model?.model ? { model: model.model } : {}), ...(model?.effort ? { reasoning_effort: model.effort } : {}), prompt, tools, room: 'room' } } },
    result: 'session',
  };
}
/** The task prompt that every plain agent gets for an input: the input, and the file to hand in. */
/** The prompt of a plain arm's session: its instructions, then the task. */
export const PLAIN_PROMPT = '{{instructions}}\n\n{{task}}';
export function taskPrompt(value: unknown, deliverable: string | null) {
  const input = typeof value === 'string' ? value : `Input:\n${JSON.stringify(value, null, 2)}`;
  return deliverable ? `${input}\n\nHand in your work as the file ${deliverable} in your working folder.` : input;
}
export const builderPrompt = `You maintain the instructions of an agent. Its instructions are in instructions.md.
The agent did the task in task.md, with the files in task-files/ (as the agent got them), and handed in the file in wrong-output/. A person corrected that work, or said that it is right; their words are in correction.md. The earlier corrections, in order, are in corrections-log.md.
Edit instructions.md so that the agent follows this correction on later tasks and still follows everything the instructions already say. The agent reads only instructions.md and each new task: it never sees this correction or this task again.
Read the task's files and the earlier corrections as you need them, and do not change them. Change only instructions.md. When the instructions already make the agent do what the correction asks, leave the file as it is.`;
/** What the plain arm's builder reads when the feedback writer found nothing wrong. */
export const RIGHT_WORDS = 'Right: the person checked this work and found nothing wrong.';
/** The version of the feedback writer's judge: a new prompt writes every feedback again. */
const FEEDBACK_VERSION = 'feedback-writer/2';
export const feedbackPrompt = `You write an expert's feedback on one piece of work. The task is in task.md. The work that the agent handed in is in output/. The correct answer, which the agent never sees, is in expected-answer.md. How to write the feedback is in instruction.md.
Read each file in full. Then write the feedback that instruction.md asks for, about this work only.
Answer with one JSON object and nothing else: {"correction": "THE FEEDBACK" or null, "checked": WHAT YOU CHECKED}. correction is null when nothing that you checked is wrong. checked is "all" when you checked the whole work against the correct answer, else the part that you checked, in a few words.`;
export const judgePrompt = `You are the judge of one handed-in document. Mark each item of checklist.json for the document in document/.
First read, in full, every file that read-files.txt lists (the sources the agent read; they are in sources/), the document, and expected-answer.md when it is there. Read each file to its end: use more than one read for a long file.
For each item, decide whether the document meets it: met, partly, or not_met. Judge only the document; the sources and the expected answer are for checking it.
Answer with one JSON object and nothing else: {"verdicts": [{"id": ITEM_ID, "verdict": "met" | "partly" | "not_met", "quote": WORDS COPIED EXACTLY FROM THE DOCUMENT THAT DECIDE IT (or "" when no passage decides it), "reason": ONE SHORT SENTENCE}]}, with one verdict for each item.`;

/** A feedback writer as the plan keeps it: a script, or one Claude judge with the writer's instruction. hash: what it is. */
type Writer = { name: string; hash: string; code?: string; judge?: string; method?: string };
/** Run a script (.py with python3, else Node) with a JSON value on stdin, in its own folder. */
export function runScript(path: string, input: unknown) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(done => {
    const child = spawn(extname(path) === '.py' ? 'python3' : process.execPath, [path], { cwd: dirname(path), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => { stdout += c; }); child.stderr.on('data', c => { stderr += c; });
    child.on('error', error => done({ code: 1, stdout, stderr: error.message }));
    child.on('close', code => done({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}
/**
 * What a feedback writer said: the correction (null when it found nothing wrong in what it checked) and what it checked:
 * "all" for the whole output (also when it does not say), else the part it checked, in words. Undefined when the answer
 * is not {"correction": TEXT | null, "checked"?: "all" | TEXT}.
 */
export type Feedback = { correction: string | null; checked: string };
function feedbackOf(answer: string): Feedback | undefined {
  const from = answer.indexOf('{'), to = answer.lastIndexOf('}');
  if (from < 0 || to < from) return undefined;
  let value: any;
  try { value = JSON.parse(answer.slice(from, to + 1)); } catch { return undefined; }
  if (!value || typeof value !== 'object' || !('correction' in value)) return undefined;
  // A writer that does not say what it checked checked all of the output.
  const checked = typeof value.checked === 'string' && value.checked.trim() ? value.checked.trim() : 'all';
  if (value.correction === null || typeof value.correction === 'string' && !value.correction.trim()) return { correction: null, checked };
  return typeof value.correction === 'string' ? { correction: value.correction.trim(), checked } : undefined;
}
/** Whether a writer checked the whole output, so that "nothing wrong" means the work is right. */
export const checkedAll = (feedback: Feedback) => /^all$/i.test(feedback.checked);
export const feedbackWriting = {
  /**
   * Write the correction for one training run: the writer reads the input, the arm's own output (null when it handed in
   * nothing) and the hidden expected answer, and nothing about the arm. Returns the correction (null when nothing is
   * wrong in what it checked) and what it checked ("all", or the part). A judge works in a folder whose path names no
   * arm, with one retry when its answer is not the JSON it asks for.
   */
  async write(writer: Writer & { expected: unknown; work: string }, request: { input: { id: string; value: unknown }; task: string; output: string | null; outputName: string }): Promise<Feedback> {
    if (writer.code) {
      const result = await runScript(writer.code, { input: request.input.id, values: request.input.value, output: request.output, expected: writer.expected });
      const feedback = result.code === 0 ? feedbackOf(result.stdout) : undefined;
      if (feedback === undefined) throw Error(`The feedback writer ${writer.name} (${basename(writer.code)}) gave no correction for ${request.input.id}${result.stderr.trim() ? `: ${result.stderr.trim().split('\n').at(-1)}` : '; it must print {"correction": TEXT or null, "checked": "all" or what it checked}'}.`);
      return feedback;
    }
    mkdirSync(writer.work, { recursive: true, mode: 0o700 });
    const work = mkdtempSync(join(writer.work, 'w-')), room = join(work, 'room');
    try {
      mkdirSync(join(room, 'output'), { recursive: true, mode: 0o700 });
      if (request.output !== null) writeFileSync(join(room, 'output', request.outputName), request.output);
      else writeFileSync(join(room, 'output', 'NOT-HANDED-IN.md'), 'The agent did not hand in the file that the task asks for.\n');
      writeFileSync(join(room, 'task.md'), `${request.task}\n`);
      writeFileSync(join(room, 'expected-answer.md'), outputText(writer.expected));
      writeFileSync(join(room, 'instruction.md'), `${writer.judge}\n`);
      const { runMethod } = await import('@withmethod/runtime/runner.js');
      let last = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        const result: any = await runMethod(writer.method!, { allow_local_processes: true }, { runDir: join(work, `run-${attempt + 1}`), inputs: { room }, fresh: true });
        if (result.status !== 'completed') throw Error(`The feedback writer ${writer.name} did not finish: ${result.failure?.headline ?? result.status}.`);
        last = String(result.result?.final_text ?? '');
        const feedback = feedbackOf(last);
        if (feedback !== undefined) return feedback;
      }
      throw Error(`The feedback writer ${writer.name} did not answer {"correction": TEXT or null, "checked": "all" or what it checked}: ${last.slice(0, 300)}`);
    } finally { removeTree(work); }
  },
};

/**
 * Check a .compare file and write its generated Method, the stage script and the inputs into the comparison folder.
 * The file is saved as a version of its comparison in the account, for the comparison page. A plain Claude Code or
 * Codex arm runs as the runtime's session step, in a room with the files that the Method arms get.
 */
export async function compileComparison(file: string, options: { strict?: boolean; regrade?: boolean } = {}) {
  const path = authoringPath(file), root = dirname(path);
  // A regrade describes the kept runs, so it keeps the build that ran them: the run cells keep their keys.
  const kept = options.regrade ? keptPlan(path) : null;
  const implementation: string = kept?.implementation ?? comparisonBuild.current();
  const doc = readComparison(path);
  const gaps = comparisonGaps(doc);
  if (gaps.length && options.strict) throw Error(`${basename(path)} cannot be published. ${gaps.join(' ')}`);
  if (gaps.length) process.stderr.write(`The comparison page will say that the file does not state this: ${gaps.join(' ')}\n`);
  if (doc.treatment?.events.some(event => event.model !== undefined)) throw Error('A treatment event that changes the model cannot run yet: that is not built yet. Corrections and new inputs run today.');
  const models = await armModels(doc, root);
  const id = ensureComparisonId(path, doc);
  const folder = comparisonFolder(path);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const web = doc.tested === 'tools';
  const labels = armLabels(doc, root);
  const arms: any[] = [];
  for (const [armName, arm] of Object.entries(doc.arms)) {
    const cache_dir = join(folder, 'arms', armName, 'cache');
    if (armIsProject(arm)) {
      const model = models.arms[armName]![0]!;
      // The folder the project starts from: a copy of its files, or empty.
      const start = join(folder, 'arms', armName, 'start');
      copyTree(arm.files ? resolve(root, arm.files) : join(folder, 'arms', armName, 'no-files'), start);
      const plugins = [...new Set(arm.plugins ?? [])] as ProjectPlugin[];
      const project: Project = { agent: arm.project, plugins, model: model.model, effort: model.effort, web, deliverable: doc.deliverable!,
        message: readFileSync(resolve(root, doc.message!), 'utf8'), first_message: doc.first_message ? readFileSync(resolve(root, doc.first_message), 'utf8') : null,
        probe: doc.treatment?.probe ?? null, start_words: projectStart(arm), start };
      const hash = sha({ ...project, start: folderHash(start), plugin: plugins.includes('method') ? folderHash(comparisonPlugin(folder)) : null, version: 'project/1' });
      arms.push({ name: armName, label: labels[armName], project, models: [model], cache_dir, folders: {}, hash });
      continue;
    }
    if (armIsPlain(arm)) {
      const model = models.arms[armName]![0]!;
      arms.push({ name: armName, label: labels[armName], plain: { agent: arm.agent, instructions: readFileSync(resolve(root, arm.instructions), 'utf8'), model: model.model, effort: model.effort }, models: [model], cache_dir });
      continue;
    }
    arms.push({ name: armName, label: labels[armName], ...await copyArm(resolve(root, arm), join(folder, 'arms', armName)), models: models.arms[armName] ?? [], cache_dir });
  }
  // A plain arm gets the same folders that the Method arms get: a copy of each bound folder, by its name. For an input
  // with its own folder, measured or teaching, every arm gets that input's folders instead (cellFolders).
  const shared = Object.assign({}, ...arms.filter(a => !a.plain && !a.project).map(a => a.folders)) as Record<string, string>;
  const generated = (armName: string, fileName: string, method: unknown) => {
    const target = join(folder, 'arms', armName, fileName);
    let methodId: string | undefined;
    try { methodId = readDocument(target).id; } catch { /* first run */ }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, JSON.stringify(method, null, 2) + '\n', { mode: 0o600 });
    writeMethodId(target, methodId && methodIdPattern.test(methodId) ? methodId : newMethodId());
    return target;
  };
  for (const arm of arms.filter(a => a.plain)) {
    arm.folders = shared;
    const tools = plainTools(arm.plain.agent, web), model = arm.models[0];
    arm.method = generated(arm.name, 'plain.method', sessionMethod(`Plain ${arm.plain.agent === 'claude' ? 'Claude Code' : 'Codex'}`, 'Do the task in the instructions for the input, as a plain agent.', arm.plain.agent, model, tools, PLAIN_PROMPT, ['instructions', 'task'], 3_600_000));
    arm.builder = generated(arm.name, 'builder.method', sessionMethod('Instructions builder', 'Edit a plain agent\'s instructions after a correction.', arm.plain.agent, model, plainTools(arm.plain.agent, false), builderPrompt, [], FIX_LIMIT_MS));
    arm.id = readDocument(arm.method).id;
    arm.hash = sha({ ...arm.plain, tools, deliverable: doc.deliverable ?? null, prompt: 'task/1', folders: Object.fromEntries(Object.entries(shared).map(([envName, dir]) => [envName, folderHash(dir)])) });
  }
  // Reusing a treatment or result from different learner/runtime code would not test this implementation.
  for (const arm of arms) arm.hash = sha({ arm: arm.hash, implementation });
  // A project arm's runs are runs of a Method of one step, which holds one chat: so each measured chat is a run in the account.
  for (const arm of arms.filter(a => a.project)) {
    const who = projectAgentName(arm.project.agent);
    arm.method = generated(arm.name, 'project.method', { format: 'method/3.4', name: arm.label, goal: `One chat in a ${who} project folder, as a person has it in the desktop app.`,
      inputs: { request: { type: 'text', description: `The chat: the project folder, the message and how ${who} runs.` } },
      limits: { timeout_ms: 6 * 3_600_000, step: { timeout_ms: 6 * 3_600_000 } },
      steps: { chat: { in: { request: 'inputs.request' }, do: { kind: 'run', runtime: 'node', entrypoint: 'stage.mjs', args: ['project_chat'] }, out: { reply: { type: 'text', description: 'The agent\'s last words, the handed-in file, and what it did.' } } } },
      result: 'reply' });
    writeFileSync(join(dirname(arm.method), 'stage.mjs'), stageScript, { mode: 0o600 });
    arm.id = readDocument(arm.method).id;
  }
  const device = arms.some(a => a.run_data === 'device');
  // The judge (and a feedback writer's judge) runs on the agent and model that every arm shares: Codex when every arm is
  // on Codex, else Claude Code.
  const judgeAgent = models.shared?.agent === 'codex' ? 'codex' as const : 'claude' as const;
  const judge = { agent: judgeAgent, model: models.shared?.agent === judgeAgent ? models.shared.model : null };
  const judgeModel: ArmModel = { agent: judge.agent, model: judge.model, effort: models.shared?.agent === judge.agent ? models.shared.effort : null };
  const judgeTools = judge.agent === 'codex' ? ['shell', 'read', 'search'] : ['read', 'search'];
  const judgeMethod = join(folder, 'judge.method');
  writeFileSync(judgeMethod, JSON.stringify(sessionMethod('Comparison judge', 'Mark each checklist item of a handed-in document.', judge.agent, judgeModel, judgeTools, judgePrompt, [], 1_800_000), null, 2) + '\n', { mode: 0o600 });
  const resolveInput = (inputId: string) => {
    const value = inputValue(root, inputId), room = inputRoom(root, inputId);
    return { id: inputId, value, room, deliverable: doc.deliverable ? deliverableOf(doc.deliverable, value) : null, hash: room ? sha({ value, room: folderHash(room) }) : sha(value) };
  };
  const measure = (m: Measure, main: boolean) => ({ name: m.name, main,
    ...(m.code ? { code: { path: resolve(root, m.code), hash: sha(readFileSync(resolve(root, m.code))) } } : {}),
    ...(m.rubric ? { rubric: m.rubric } : {}), ...(m.checklist ? { checklist: m.checklist, covered: m.covered === true } : {}), ...(m.person ? { person: m.person } : {}) });
  // The measures read the expected answers of the measured inputs; a feedback event carries its own input's.
  const expected = Object.fromEntries(Object.entries(doc.expected ?? {}).filter(([inputId]) => doc.inputs.includes(inputId)).map(([inputId, p]) => [inputId, expectedValue(root, p)]));
  // The events in the order that every arm gets them: as given, or shuffled once with the seed. index is the place in
  // that order; an item of a checklist names its events by their place in the file, so its covered_by is mapped.
  const order = shuffled((doc.treatment?.events ?? []).map((event, i) => ({ event, file_index: i + 1 })), doc.treatment?.seed);
  const place = new Map(order.map((e, i) => [e.file_index, i + 1]));
  // A feedback writer: a script, or one Claude judge with the writer's instruction (feedback.method, on the judge's model).
  const writers = doc.treatment?.feedback_writers ?? {};
  const feedbackMethod = join(folder, 'feedback.method');
  if (Object.values(writers).some(w => w.judge !== undefined)) writeFileSync(feedbackMethod, JSON.stringify(sessionMethod('Feedback writer', 'Write an expert\'s feedback on one piece of work from the hidden expected answer.', judge.agent, judgeModel, judgeTools, feedbackPrompt, [], 1_800_000), null, 2) + '\n', { mode: 0o600 });
  const writerOf = (writerName: string): Writer => {
    const w = writers[writerName]!;
    return w.code ? { name: writerName, code: resolve(root, w.code), hash: sha({ code: sha(readFileSync(resolve(root, w.code))) }) }
      : { name: writerName, judge: w.judge!, method: feedbackMethod, hash: sha({ judge: w.judge, model: judge.model, ...(judge.agent === 'codex' ? { agent: 'codex' } : {}), version: FEEDBACK_VERSION }) };
  };
  // A feedback event carries its writer and the input's hidden answer, which only the writer reads. Its hash is both.
  const events = order.map(({ event, file_index }, i) => {
    const feedback = event.feedback !== undefined ? (() => { const writer = writerOf(event.feedback!), expected = expectedValue(root, doc.expected![event.input!]!);
      return { ...writer, expected, hash: sha({ writer: writer.hash, expected }), work: join(folder, 'feedback-work') }; })() : null;
    return { index: i + 1, file_index, kind: isCorrection(event) ? 'correction' : 'input', ...(event.correction ? { text: event.correction } : {}), ...(feedback ? { feedback } : {}), input: resolveInput(event.input!) };
  });
  const feedbackHash = events.some(e => e.feedback) ? sha(events.map(e => e.feedback?.hash ?? null)) : null;
  const checklists = Object.fromEntries(Object.entries(expected).map(([inputId, value]) => [inputId, checklistOf(value).map(item => ({ ...item, covered_by: item.covered_by.map(n => place.get(n) ?? n) }))]));
  const measures = [measure(doc.measure, true), ...(doc.other_measures ?? []).map(m => measure(m, false))];
  // A regrade is refused here, before anything goes to the account, when the kept runs do not answer the file.
  if (kept) {
    const problems = regradeProblems(kept, { checkpoints: doc.treatment ? doc.treatment.checkpoints : null, events, arms, inputs: doc.inputs.map(id => resolveInput(id)), learners: doc.runs, web, measures, judge, checklists });
    if (problems.length) throw Error(`${basename(path)} cannot be graded again from its kept runs. ${problems.join(' ')} method regrade runs no agent. To test the change, run the comparison: method run ${basename(path)}`);
  }
  // The page shows where each correction's words come from; the run's plan does not need it.
  const sourced = events.map(e => { const source = doc.treatment?.events[e.file_index - 1]?.source; return source ? { ...e, source } : e; });
  // The literal things that the page shows first, made with the run's own code from the compiled arms.
  // A run goes on without them when they cannot be made (method validate and method publish say why).
  let shown: Awaited<ReturnType<typeof comparisonExhibits>> | null = null;
  try {
    shown = await comparisonExhibits(doc, root, arms.map(arm => ({ name: arm.name, label: arm.label, folders: arm.folders ?? {},
      ...(arm.plain ? { plain: { agent: arm.plain.agent, instructions: arm.plain.instructions } } : arm.project ? { project: { agent: arm.project.agent, message: arm.project.message, first_message: arm.project.first_message, start: arm.project.start } } : { file: join(arm.dir, arm.file) }) })));
  } catch (error) {
    if (options.strict) throw Error(`${basename(path)} cannot be published: Method could not make its exhibits. ${(error as Error).message}`);
    process.stderr.write(`The comparison page shows no exhibits: ${(error as Error).message}\n`);
  }
  if (options.strict && shown?.errors.length) throw Error(`${basename(path)} cannot be published. ${shown.errors.join(' ')}`);
  const spec = await accountSpec(doc, root, arms, sourced, checklists, { model: models.shared, judge, device }, uploadSignedIn, shown?.exhibits ?? null);
  spec.method_rules.push({ part: 'run_rules', text: kept
    ? `Execution build: ${implementation}. The runs of this version are the kept runs of that build; no agent ran again. Its measures graded them again with build ${comparisonBuild.current()} (method regrade).`
    : `Execution build: ${implementation}. Cached results are reused only for this build of the Method code.` });
  // The approval holds for the definition, whether or not the inputs' content went up.
  const digest = sha({ ...spec, inputs: { ...spec.inputs, details: Object.fromEntries(Object.entries(spec.inputs.details).map(([key, d]) => [key, d.name])) } });
  writePrivateJson(join(folder, 'spec.json'), { spec_digest: digest });
  const methodPath = join(folder, 'comparison.method');
  const ran = readAccount(folder);
  let previousId: string | undefined;
  try { const old = JSON.parse(readFileSync(methodPath, 'utf8')).id; if (typeof old === 'string' && methodIdPattern.test(old)) previousId = old; } catch { /* first run */ }
  const account = await saveComparison(folder, id, basename(path).replace(/\.compare$/i, ''), spec, { ...options, ...(previousId ? { methodId: previousId } : {}) });
  const plan = {
    file: path, folder, implementation, question: doc.question, difference: doc.difference, other_differences: doc.other_differences ?? [],
    arms, inputs: doc.inputs.map(id => resolveInput(id)),
    events, feedback_hash: feedbackHash,
    checkpoints: doc.treatment ? [...doc.treatment.checkpoints].sort((a, b) => a - b) : null,
    redesign: doc.treatment?.redesign ? [...new Set(doc.treatment.redesign)].sort((a, b) => a - b) : null, user_files: doc.user_files ?? [],
    measures,
    expected, checklists,
    rule: doc.rule, rule_sentence: ruleSentence(doc), learners: doc.runs,
    assumptions: assumptionsOf(doc), compare_root: root, web, judge, judge_method: judgeMethod, model: models.shared, names: doc.about_inputs?.names ?? {},
  };
  await sendLiterals(doc, root, plan, shown?.exhibits ?? null, ran, account);
  const cellCount = arms.length * doc.inputs.length * Math.max(doc.runs, NOISE_LEARNERS) * ((plan.checkpoints?.length ?? 1) + 1);
  writeFileSync(join(folder, 'stage.mjs'), stageScript, { mode: 0o600 });
  // The answers on the comparison page: the approvals let the run go on, and the other answers are for the agent.
  const page = account ? await readAnswers(account) : null;
  const approval = { trial: !page || page.approved.trial || isTrialApproved(folder, digest), full_run: isApproved(folder, digest) || !!page?.approved.full_run, url: page?.url ?? account?.url ?? null };
  writeFileSync(methodPath, JSON.stringify(generatedMethod(doc, previousId, { cells: cellCount }, approval), null, 2) + '\n', { mode: 0o600 });
  const inputs = join(folder, 'inputs.json');
  // A regrade leaves the kept plan in inputs.json until it ends, so a regrade that stopped starts again from the same runs.
  if (!kept) {
    // A plan of another build whose runs are all kept stays beside the new one: method regrade grades those runs again.
    try { const before = JSON.parse(JSON.parse(readFileSync(inputs, 'utf8')).comparison); if (before.implementation !== implementation && everyRunKept(before)) writePrivateJson(join(folder, 'inputs.kept.json'), { comparison: JSON.stringify(before) }); } catch { /* no plan yet */ }
    writePrivateJson(inputs, { comparison: JSON.stringify(plan), marks: JSON.stringify(readMarks(folder)) });
  }
  return { method: methodPath, inputs, folder, plan, spec, account, page };
}

/** Every run of a plan without a treatment has its record in the comparison folder. */
function everyRunKept(plan: Plan) {
  try {
    if (plan.checkpoints || plan.events?.length) return false;
    const list = [...cells(plan, null, 'trial'), ...cells(plan, null, 'full')];
    return list.length > 0 && list.every(cell => readRecord(plan.folder, cell.key));
  } catch { return false; }
}

/** The plan whose runs this computer keeps: the one prepared last, or the one that an earlier build ran. */
function keptPlan(path: string): Plan {
  const folder = comparisonFolder(path), name = basename(path);
  const plans = ['inputs.json', 'inputs.kept.json'].flatMap(file => { try { return [JSON.parse(JSON.parse(readFileSync(join(folder, file), 'utf8')).comparison)]; } catch { return []; } });
  if (!plans.length) throw Error(`${name} has no kept runs to grade again: it has not run on this computer. Run it first: method run ${name}`);
  const plan = plans.find(everyRunKept);
  if (plan) return plan;
  if (plans.some(p => p.checkpoints || p.events?.length)) throw Error(`${name} has a treatment. method regrade grades again only the runs of a comparison without a treatment. Run the comparison: method run ${name}`);
  throw Error(`${name} has not finished its runs on this computer, so there is nothing to grade again. Finish it first: method run ${name}`);
}

/** Why the kept runs do not answer the file as it is now. Only the measures and the expected answers may change. */
function regradeProblems(kept: Plan, plan: Plan): string[] {
  const problems: string[] = [];
  if (plan.checkpoints || plan.events.length) problems.push('The file now has a treatment.');
  const names = (list: any[]) => list.map(item => item.name ?? item.id).join(', ');
  if (names(kept.arms) !== names(plan.arms)) problems.push(`The arms changed (they ran as ${names(kept.arms)}).`);
  else for (const arm of plan.arms) if (kept.arms.find((a: any) => a.name === arm.name).hash !== arm.hash) problems.push(`The arm ${arm.name} changed since it ran.`);
  if (names(kept.inputs) !== names(plan.inputs)) problems.push('The list of inputs changed.');
  else for (const input of plan.inputs) if (kept.inputs.find((i: any) => i.id === input.id).hash !== input.hash) problems.push(`The input ${input.id} changed since it ran.`);
  if (kept.learners !== plan.learners) problems.push(`The number of runs changed (${kept.learners} ran).`);
  if (!!kept.web !== !!plan.web) problems.push('What the arms may use changed.');
  // A judge is a model: its marks are kept, never made again here.
  const judge = (m: any) => JSON.stringify([m.rubric ?? null, m.checklist ?? null, m.covered ?? null]);
  for (const m of plan.measures.filter((m: any) => !m.code && m.person === undefined)) {
    const before = kept.measures.find((k: any) => k.name === m.name);
    if (!before || judge(before) !== judge(m) || JSON.stringify(kept.judge ?? null) !== JSON.stringify(plan.judge ?? null) || sha(kept.checklists ?? null) !== sha(plan.checklists ?? null))
      problems.push(`The measure ${m.name} is marked by a judge, and it is new or changed; a judge is a model.`);
  }
  return problems;
}

/**
 * The page's literal record (compare-literal.ts) for the versions that this save touches: the version that ran before
 * (ran) gets it from the run's records on this computer, and the saved version from its records when it has run, else
 * from the samples. A record that cannot be made prints one line; the comparison goes on.
 */
async function sendLiterals(doc: Comparison, root: string, plan: any, exhibits: Exhibits | null, ran: Account | null, saved: Account | null) {
  if (!saved && !ran) return;
  try {
    const { comparisonLiteral, recordsOnDisk } = await import('./compare-literal.js');
    const records = await recordsOnDisk(plan);
    const hasRun = (account: Account) => account.stage !== 'draft' && (records.treated !== null || records.grades.length > 0);
    if (ran && saved && ran.version_number !== saved.version_number && hasRun(ran)) await sendLiteral(ran, await reviewed(await comparisonLiteral(doc, root, plan, exhibits, records), plan.file, ran));
    if (saved) await sendLiteral(saved, await reviewed(await comparisonLiteral(doc, root, plan, exhibits, hasRun(saved) ? records : null), plan.file, saved));
  } catch (error) { process.stderr.write(`The comparison page shows no literal record: ${(error as Error).message}\n`); }
}
/** The literal record of a run stage (the trial, the decision), from the stage's records. */
async function sendRunLiteral(plan: any, records: { treated: ArmTreatment[] | null; runs: any[]; grades: any[] }) {
  const account = readAccount(plan.folder);
  if (!account) return;
  try {
    const { comparisonLiteral } = await import('./compare-literal.js');
    const doc = readComparison(plan.file);
    await sendLiteral(account, await reviewed(await comparisonLiteral(doc, dirname(plan.file), plan, null, records), plan.file, account));
  } catch (error) { process.stderr.write(`The comparison page shows no literal record: ${(error as Error).message}\n`); }
}
/**
 * The record with its model review: one request to the account's hosted model for each record, cached by the file's
 * text and the record's facts. When it cannot run, the record says why and the page shows the exact findings alone.
 */
async function reviewed(literal: Literal, file: string, account: Account): Promise<Literal> {
  try {
    const { reviewLiteral } = await import('./compare-literal.js');
    const { managedModels } = await import('./hosted-models.js');
    const { methodCache } = await import('./prepare.js');
    const client = clientOf(account);
    if (!client.token()) throw Error('this computer is not signed in');
    return { ...literal, review: await reviewLiteral(literal, readFileSync(file, 'utf8'), managedModels(client), join(methodCache(), 'comparison-reviews')) };
  } catch (error) { return { ...literal, not_shown: [...literal.not_shown, `The model review did not run: ${(error as Error).message}.`] }; }
}

/**
 * `method publish NAME.compare`: save the file to the account as a draft of its comparison, with the same spec and
 * input uploads that method run saves, and print the page's link. It runs nothing. A later method run of the same file
 * continues from that draft (the account answers the same version for the same spec).
 */
export async function publishComparison(args: string[]) {
  if (args.length === 3 && args[2] === '--records') return sendRecordsAgain(args[1]!);
  if (args.length !== 2) throw Error('Use method publish NAME.compare to save the comparison as a draft for review, or method publish NAME.compare --records to send the kept records of the version that ran to its page again. Neither runs anything.');
  const compiled = await compileComparison(args[1]!, { strict: true });
  const account = compiled.account!, file = basename(authoringPath(args[1]!)), page = compiled.page;
  const todo = pageToDo(page), change = page?.answers.some(answer => answer.change);
  const next = change ? `The comparison page has answers that change the file. Make each change in answers, then publish again: method publish ${file}`
    : account.stage === 'draft' ? `Give the user this link. The page asks them about the comparison one question at a time; when they say yes to the trial there, run it: method run ${file}`
    : account.stage === 'trial' ? `The trial of this version has run. Give the user this link to read it; the page asks them to approve the full run. Then run it: method run ${file}`
    : 'This version has already run. Change the file to make a new draft.';
  process.stdout.write(JSON.stringify({ comparison_id: account.comparison_id, version_number: account.version_number, stage: account.stage, url: account.url,
    ...(page ? { questions_open: page.open } : {}), ...(todo.length ? { answers: todo } : {}), next }, null, 2) + '\n');
}

/**
 * `method publish NAME.compare --records`: send this computer's kept records of the version that ran to its page again:
 * each run's transcript, final result and treatment, and each grade's numbers, verdicts, what the grader saw, and what
 * each measure printed for its items (the right answer beside what the run gave) or why it did not score the run. It
 * reads the records in the comparison folder as they are. It checks no file, saves no version, runs no agent and grades
 * nothing again, so the page of a comparison that ran with an older CLI gets what a newer page shows. A record whose
 * content stays on this computer, whose run the workspace does not have, or that the version does not plan is left out
 * and counted.
 */
async function sendRecordsAgain(file: string) {
  const folder = comparisonFolder(file), account = readAccount(folder);
  if (!account) throw Error(`${basename(file)} has no records to send: it has not run on this computer while signed in. Run it first: method run ${basename(file)}`);
  const cells = join(folder, 'cells');
  const records = (existsSync(cells) ? readdirSync(cells) : []).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => readRecord(folder, name.slice(0, -5))).filter(record => record && typeof record.key === 'string');
  const count = { runs: 0, grades: 0, with_items: 0, on_this_computer: 0, not_saved: 0, not_in_this_version: 0 };
  const status = (error: unknown) => (error as { status?: number }).status, said = (error: unknown) => (error as Error).message;
  // A cell that this version does not plan belongs to another version of the file; its page is that version's.
  const send = async (cell: Record<string, unknown>) => {
    try { await linkCellsTo(account, [cell]); return true; }
    catch (error) { if (status(error) === 409 && /not in this version's plan/.test(said(error))) { count.not_in_this_version++; return false; } throw error; }
  };
  for (const record of records.filter(record => record.target === undefined)) {
    const saved = savedHere(folder, record.key);
    if (!saved) { count.not_saved++; continue; }
    if (saved.device) { count.on_this_computer++; continue; }
    const transcriptText = record.transcript_jsonl && existsSync(record.transcript_jsonl) ? readFileSync(record.transcript_jsonl, 'utf8') : null;
    const text = resultText(record.result), result = text === null ? null : await uploadTextTo(account, text);
    const cell = { key: record.key, run_id: saved.run_id, ...(transcriptText !== null ? { transcript: textRef(transcriptText) } : {}), ...(result ? { result } : {}), ...(record.treatment_note ? { treatment_note: record.treatment_note } : {}) };
    let sent: boolean;
    // The account usually has the transcript already; it goes up again only when the account says it lacks a file.
    try { sent = await send(cell); }
    catch (error) { if (status(error) !== 409 || transcriptText === null || !/result files first/.test(said(error))) throw error; await uploadTextTo(account, transcriptText); sent = await send(cell); }
    if (sent) count.runs++;
  }
  for (const record of records.filter(record => record.target !== undefined)) {
    const saved = savedHere(folder, record.target);
    if (!saved) { count.not_saved++; continue; }
    const measures = Object.fromEntries([...Object.entries(record.scores ?? {}), ...(typeof record.usage === 'number' ? [['Usage per correction', record.usage]] : [])].filter(([, value]) => typeof value === 'number' && Number.isFinite(value)));
    if (saved.device) { if (await send({ key: record.key, measures })) count.grades++; count.on_this_computer++; continue; }
    const detail = gradeDetail(record), seen = typeof record.seen === 'string' ? await uploadTextTo(account, record.seen) : null;
    if (await send({ key: record.key, measures, ...(record.verdicts?.length ? { verdicts: record.verdicts } : {}), ...(seen ? { seen } : {}), ...detail })) { count.grades++; if (detail.items) count.with_items++; }
  }
  const left = [count.on_this_computer && `${count.on_this_computer} keep their content on this computer`, count.not_saved && `${count.not_saved} are not saved in this workspace`,
    count.not_in_this_version && `${count.not_in_this_version} belong to another version of the file`].filter(Boolean);
  process.stdout.write(JSON.stringify({ comparison_id: account.comparison_id, version_number: account.version_number, url: account.url,
    sent: { runs: count.runs, grades: count.grades, grades_with_items: count.with_items }, ...(left.length ? { left_out: left } : {}),
    next: count.with_items ? 'The page now lists each wrong answer with the right answer beside it. Give the user the link.'
      : 'No measure printed items, so the page cannot list the wrong answers one by one. A code measure prints them as {"score": N, "items": [{"id": ITEM, "expected": ..., "given": ..., "right": true or false}]}.' }, null, 2) + '\n');
}

/**
 * `method regrade NAME.compare`: grade the kept runs again with the measures and the expected answers as the file has
 * them now, and report the result as a new version of the comparison. It runs no agent: the runs are the kept runs of
 * the build that ran them, whatever build grades them now. Only code measures run again. A judge's marks and a
 * person's marks are kept as they are; a new or changed judge measure is refused (compileComparison). The arms, the
 * inputs and the number of runs must be as they ran. A comparison with a treatment is refused.
 */
export async function regradeComparison(args: string[]) {
  if (args.length !== 2 || !/\.compare$/i.test(args[1]!)) throw Error('Use method regrade NAME.compare. It grades the kept runs again with the measures and the expected answers as the file has them now, and saves the result as a new version. It runs no agent.');
  const name = basename(authoringPath(args[1]!));
  const inAccount = readAccount(comparisonFolder(authoringPath(args[1]!))) !== null;
  const compiled = await compileComparison(args[1]!, { regrade: true });
  const plan: Plan = JSON.parse(JSON.stringify(compiled.plan)), folder = compiled.folder;
  // A comparison that is in a workspace is graded again only as a new version there: without the save, the grades would go to the version that ran.
  const account = compiled.account;
  if (!account && inAccount) throw Error(`The new version of ${name} could not be saved in its workspace, so nothing was graded again. Sign in (method login), check the connection, then: method regrade ${name}`);
  if (account?.account) process.env.METHOD_ACCOUNT = account.account;
  if (account?.stage === 'done') throw Error(`This version of ${name} is graded already: no measure and no expected answer changed since. To send its kept records to the page again: method publish ${name} --records`);
  const trial = cells(plan, null, 'trial'), full = cells(plan, null, 'full');
  const every = [...new Map([...trial, ...full].map(cell => [cell.key, cell])).values()];
  const recordOf = (cell: Cell) => readRecord(folder, cell.key);
  // The grade of a run links only to a run that the comparison's workspace has.
  if (account) for (const cell of every) if (!savedHere(folder, cell.key)) await saveFinishedRun(cell, recordOf(cell));
  // The kept grades of each run, newest first: a judge's marks come from them.
  const judged = plan.measures.filter((m: any) => !m.code && m.person === undefined).map((m: any) => m.name as string);
  const keptGrades = new Map<string, any[]>();
  if (judged.length) for (const file of readdirSync(join(folder, 'cells')).filter(file => /^[a-f0-9]{64}\.json$/.test(file))) {
    const record = readRecord(folder, file.slice(0, -5));
    if (typeof record?.target === 'string') keptGrades.set(record.target, [...keptGrades.get(record.target) ?? [], { ...record, at: statSync(join(folder, 'cells', file)).mtimeMs }].sort((a, b) => b.at - a.at));
  }
  const marks = readMarks(folder);
  const ready = (items: string[]) => items.map(text => {
    const item = JSON.parse(text);
    const own = item.measures.filter((m: any) => judged.includes(m.name));
    if (own.length) {
      const before = keptGrades.get(item.run.key)?.find(g => own.every((m: any) => typeof g.scores?.[m.name] === 'number' || g.scores?.[m.name] === null));
      if (!before) throw Error(`${name} cannot be graded again: the judge's marks of ${item.run.arm} on ${item.run.input} are not kept on this computer. Run the comparison: method run ${name}`);
      item.kept_judge = { scores: before.scores, noise_scores: before.noise_scores, verdicts: before.verdicts, seen: before.seen ?? null };
    }
    for (const m of item.measures.filter((m: any) => m.person !== undefined)) if (typeof item.marks[m.name] !== 'number')
      throw Error(`${name} cannot be graded again: the measure ${m.name} has no mark for ${item.run.arm} on ${item.run.input}. Run the comparison: method run ${name}`);
    return item;
  });
  const gradeAll = async (items: any[]) => {
    const out: any[] = [];
    for (let i = 0; i < items.length; i += 4) out.push(...await Promise.all(items.slice(i, i + 4).map(item => grade(item))));
    return out;
  };
  // The trial's part: the start values and the noise check, as a run reports them.
  const trialRuns = trial.map(recordOf);
  const trialMissing = await sendPlan(folder, plannedCells(plan, trial));
  await linkMissing(folder, trialRuns, trialMissing);
  const trialGrades = await gradeAll(ready(gradeItems(plan, trialRuns, trial, {}, true, null, trialMissing)));
  await trialCheck(plan, trialRuns, trialGrades, null);
  await sendStage(folder, { stage: 'running' });
  // The full run's part: every run, its grade, the decision.
  const runs = [...new Map([...trialRuns, ...full.map(recordOf)].map(run => [run.key, run])).values()];
  const missing = await sendPlan(folder, plannedCells(plan, full));
  await linkMissing(folder, runs, missing);
  const grades = await gradeAll(ready(gradeItems(plan, runs.filter(run => run.repeat < plan.learners), full, marks, false, null, missing)));
  const result = decide(plan, grades, null, runs, noiseCheck(plan, [...trialGrades, ...grades]));
  const minutes = Math.round(runs.reduce((sum, r) => sum + (r.duration_ms ?? 0), 0) / 60_000);
  const usd = runs.length && runs.every(r => typeof r.cost_usd === 'number') ? runs.reduce((sum, r) => sum + r.cost_usd, 0) : null;
  await sendStage(folder, { stage: 'done', decision: result.decision, received: accountReceived(result.received), cost_estimate: { minutes, runs: runs.length, usd } });
  await sendRunLiteral(plan, { treated: null, runs, grades });
  // From now on the kept plan is this one.
  writePrivateJson(compiled.inputs, { comparison: JSON.stringify(plan), marks: JSON.stringify(marks) });
  const now = readAccount(folder);
  process.stdout.write(JSON.stringify({ ...(now ? { comparison_id: now.comparison_id, version_number: now.version_number, url: now.url } : {}),
    graded_again: { runs: runs.length, grades: grades.length, agents_run: 0 }, answer: result.text,
    next: now ? 'The comparison has a new version with these grades. Give the user the link.' : 'Not signed in: the grades are kept on this computer only.' }, null, 2) + '\n');
}

/**
 * What the agent does about the answers on the comparison page: each answer that asks for a change of the file.
 * Approvals and plain yeses need nothing.
 */
export function pageToDo(page: PageAnswers | null) {
  return (page?.answers ?? []).filter(answer => answer.change).map(answer => answer.to_do);
}

/**
 * `method run NAME.compare [OPTIONS]` becomes `method run .compare/NAME/comparison.method [OPTIONS] --inputs FILE`.
 * A resumed run keeps its saved inputs.
 */
export async function comparisonRunArgs(args: string[]) {
  const rest = args.slice(2);
  if (rest.some(arg => /^--inputs(-from)?(=|$)/.test(arg))) throw Error('A comparison names its inputs in the file. Run it without --inputs.');
  const compiled = await compileComparison(args[1]!);
  // An answer on the page that changes the file holds the run until the file has the change.
  const todo = pageToDo(compiled.page), file = basename(authoringPath(args[1]!));
  if (compiled.page?.answers.some(answer => answer.change))
    throw Error(`The comparison page has answers that change the file (${compiled.page.url}):\n${todo.map(line => `- ${line}`).join('\n')}\nChange the file, then publish again: method publish ${file}. The run starts when no answer waits for a change.`);
  if (todo.length) process.stderr.write(`Answers on the comparison page (${compiled.page!.url}):\n${todo.map(line => `- ${line}`).join('\n')}\n`);
  return ['run', compiled.method, ...rest, ...(rest.includes('--resume') ? [] : ['--inputs', compiled.inputs])];
}

// ---------------------------------------------------------------------------------------------------------------
// The treatment (method __compare STAGE: the bindings as JSON on stdin, the outputs as JSON on stdout)

type Plan = ReturnType<typeof JSON.parse>;
/** A plain arm: Claude Code or Codex with its instructions (after a treatment, as its builder left them), model and effort. */
type Plain = { agent: 'claude' | 'codex'; instructions: string; model: string | null; effort: string | null };
/**
 * A Claude Code or Codex project arm: its agent, plugins, model, effort and web, the file it hands in, the message that starts each
 * chat (with {{NAME}}), what the first chat of a project gets before it, the probe question, what it starts with in
 * words (start_words) and the folder it starts from (start).
 */
type Project = { agent: 'claude' | 'codex'; plugins: ProjectPlugin[]; model: string | null; effort: string | null; web: boolean; deliverable: string; message: string; first_message: string | null;
  probe: string | null; start_words: string; start: string };
/** An arm at one point: a Method folder and file, a plain agent, or a copy of a project folder and its Method cache (with its answer to the probe). */
type Snapshot = { dir: string; file: string; hash: string; cache_dir?: string } | { plain: Plain; hash: string } | { copy: { dir: string; cache: string | null; memory: string | null }; probe: string | null; hash: string };
type Cell = { key: string; implementation: string; folder: string; arm: string; dir?: string; file?: string; plain?: Plain; project?: Project; copy?: { dir: string; cache: string | null; memory: string | null }; probe?: string | null; method?: string; hash: string; cache_dir: string; folders: Record<string, string>; web: boolean; feedback?: string;
  input: { id: string; value: unknown; hash: string; room: string | null; deliverable: string | null }; repeat: number; checkpoint: number | null; trial: boolean; treatment_note: string | null };
const pointLabel = (checkpoint: number | null) => checkpoint === null ? '' : ` after ${plural(checkpoint, 'event')}`;
/** An arm's name on the page (armLabels), by its key. */
const labelOf = (plan: Plan, arm: string): string => plan.arms.find((a: any) => a.name === arm)?.label ?? arm;

/**
 * What happened to one correction for one learner. Method: fixed, no_change_needed, no_fix_found (received), or
 * could_not_test, question, held, stopped (not received). Plain builder: edited, not_edited (received), or stopped.
 * was_right: the feedback writer found nothing wrong, and the arm was told its output was right (received).
 * not_run: the training run failed. not_given: an earlier event of the learner is missing. given: a new input.
 */
export type CorrectionOutcome = 'fixed' | 'no_change_needed' | 'no_fix_found' | 'could_not_test' | 'question' | 'conflict' | 'held' | 'stopped' | 'edited' | 'not_edited' | 'was_right' | 'no_feedback' | 'not_run' | 'not_given' | 'given';
/**
 * What a correction changed: Method's summary of its fix, and the diff of the Method's files or of the plain agent's
 * instructions. A long diff is kept whole in a file (file), with its first part in diff and its length in chars.
 */
export type ChangeRecord = { summary?: string; diff: string; file?: string; chars?: number };
/** Whether an outcome changed the agent: Method's fix applied a tested change, or the builder edited the instructions. */
export const changedAgent = (outcome: CorrectionOutcome) => outcome === 'fixed' || outcome === 'edited';
export const outcomeWords: Record<CorrectionOutcome, string> = { fixed: 'fixed', no_change_needed: 'no change needed', no_fix_found: 'no fix found', could_not_test: 'could not test',
  question: 'the fix asks a question', conflict: 'conflicts with an earlier correction, unchanged', held: 'held for another correction', stopped: 'stopped', edited: 'edited', not_edited: 'not edited', was_right: 'was right', no_feedback: 'no feedback', not_run: 'the training run failed', not_given: 'not given', given: 'given' };
/** What one event did for one learner, as the record and the account keep it. text: the words that the learner received (a feedback writer's words differ by learner). */
type EventRecord = { key: string; index: number; kind: string; input: string; learner: number; received: boolean; outcome: CorrectionOutcome; text?: string; output?: string | null; output_file?: string; reason?: string; detail?: string; change?: ChangeRecord; did?: Did;
  run_id?: string; judgment_id?: string; instructions?: string; tokens: number | null; duration_ms: number; at: string };
/** Treatment of one learner: what each event did, what is missing, and the frozen copy of the learner at each checkpoint it reached. */
type LearnerTreatment = { learner: number; events: EventRecord[]; missing: Array<{ index: number; reason: string; detail?: string; after?: number }>; snapshots: Record<string, Snapshot>; redesigns?: RedesignRecord[] };
/** One redesign session of a learner: after which event, whether it ended, and its line for the page. */
type RedesignRecord = { at_event: number; received: boolean; line: string; did?: Did; tokens?: number | null; held_back?: HeldBack[] };
/** Treatment of one arm: each learner's. */
type ArmTreatment = { arm: string; planned: number; learners: LearnerTreatment[] };

/**
 * Both kinds of arm run an event's input on the folders that a cell of that input gets (cellFolders): the arm's own,
 * with each folder of the input's own folder in place of the one of its name.
 *
 * How a correction reaches a Method arm. The arm runs the event's input (a training run, saved to the account), then
 * method judge RUN wrong --note TEXT, then method wait until the fix has a final outcome, for at most FIX_LIMIT_MS.
 * Received: fixed, no change needed (the run already does what the correction asks), or no fix found. Not received: could not
 * test, a question, held, or a fix that stopped or ran out of time. A rerun of the comparison waits for the same
 * judgment while its fix is still working or waits for the person's answer (method answer), and never judges the run
 * a second time then. A fix that already ended stopped or could not test is over: the rerun gives the correction again,
 * with a new training run and a new judgment. A new input: the training run alone. reason says what happened in plain
 * words, for the page; detail is what an agent needs to fix the cause (a step, a script, an error), for the CLI only.
 *
 * How a correction reaches a plain arm (build): the plain agent runs the event's input with its current instructions
 * (a training run), then a builder session gets the correction, the task and the wrong output, and edits the agent's
 * instructions file. Received when the builder finished, edited or not. Tests replace deliver and build.
 *
 * A feedback event: after the training run, the event's feedback writer reads the arm's own output (the deliverable
 * file, or a Method arm's result without one) and the hidden expected answer, and writes the words that this arm gets:
 * the --note of method judge RUN wrong, or the builder's correction. When it finds nothing wrong, a Method arm gets
 * method judge RUN right and the builder reads that the work is right; the event is received as was_right. Each
 * delivery keeps the words the arm received (text).
 */
type Delivered = { received: boolean; outcome: CorrectionOutcome; text?: string; output?: string | null; output_file?: string; reason?: string; detail?: string; run_id?: string; judgment_id?: string; tokens?: number | null; change?: ChangeRecord };
type Built = { received: boolean; outcome: CorrectionOutcome; text?: string; output?: string | null; reason?: string; detail?: string; instructions?: string; tokens?: number | null; change?: ChangeRecord; did?: Did };
export const delivery = {
  async deliver(event: any, learner: { dir: string; file: string }, cacheDir: string, workDir: string, before?: Delivered, settings: { web: boolean; folders?: Record<string, string> } = { web: false }): Promise<Delivered> {
    // The training run and its fix run in a clean room, as the arm's cells do: they see none of the user's
    // instructions, memory or settings, only the sign-ins of the agents they use.
    const room = await armRoom(join(learner.dir, learner.file), cacheDir, true, {}, settings.web);
    const placed = placeFolders(learner.dir, settings.folders ?? {});
    try { return await deliverIn(room.env, event, learner, workDir, before); } finally { placed(); await room.remove(); }
  },
  async build(event: any, arm: any, instructions: string, workDir: string, plan: Plan, log: Array<{ index: number; input: string; text: string }> = []): Promise<Built> {
    return buildIn(event, arm, instructions, workDir, plan, log);
  },
};
/**
 * Put a copy of each folder beside the learner's Method, by its files connection's name: the learner's copy has its own
 * Method ID and no bindings, so method run and its fix use the folder beside it. Returns what removes the copies (and
 * puts back what was there), so that the learner's frozen copies hold only the Method.
 */
function placeFolders(dir: string, folders: Record<string, string>) {
  const aside: Array<[string, string]> = [];
  for (const [envName, from] of Object.entries(folders)) {
    const target = join(dir, envName);
    if (existsSync(target)) { aside.push([target, `${target}.method-aside`]); renameSync(target, `${target}.method-aside`); }
    cpSync(from, target, { recursive: true, verbatimSymlinks: true });
  }
  return () => {
    for (const envName of Object.keys(folders)) removeTree(join(dir, envName));
    for (const [target, saved] of aside) renameSync(saved, target);
  };
}
async function deliverIn(env: NodeJS.ProcessEnv, event: any, learner: { dir: string; file: string }, workDir: string, before?: Delivered): Promise<Delivered> {
  const file = join(learner.dir, learner.file);
  // A correction whose judgment was made but whose record was not written (the comparison stopped while its fix ran)
  // continues from that judgment, so the fix that already saved its change is not given the correction again.
  if (!before?.judgment_id) before = judgedHere(workDir) ?? before;
  if (before?.judgment_id && before.run_id) {
    let earlier = await waitForFix(before.run_id, before.judgment_id, env, file);
    // A fix that stopped (an error, a usage limit) gave its correction back: the same judgment of the same run is fixed
    // again, so one correction stays one judgment with one case.
    if (earlier.outcome === 'stopped' && earlier.pending) {
      await command(['__fix', file, '--judgment', before.judgment_id], env);
      earlier = await waitForFix(before.run_id, before.judgment_id, env, file);
    }
    if (earlier.outcome !== 'stopped' && earlier.outcome !== 'could_not_test') return { ...earlier, ...(before.text ? { text: before.text } : {}), ...(before.output !== undefined ? { output: before.output } : {}), ...(before.output_file ? { output_file: before.output_file } : {}) };
    // A correction given again is a new judgment of a new run: the old judgment's case does not stay as a second one.
    removeTree(join(learner.dir, 'cases', correctionCaseId(before.judgment_id)));
  }
  const runDir = join(workDir, 'run');
  removeTree(workDir);
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  // The training run uses the Method that the earlier fixes left: a full check or a redesign that a fix started ends first.
  await command(['__idle', file], env);
  writePrivateJson(join(workDir, 'inputs.json'), event.input.value);
  // A training run reuses nothing: its output is this learner's work now, as a plain arm's training run is.
  const run = await command(['run', join(learner.dir, learner.file), '--inputs', join(workDir, 'inputs.json'), '--run-dir', runDir, '--fresh'], env);
  let summary: any = {};
  try { summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')); } catch { /* the run did not start */ }
  if (summary.status !== 'completed') return { received: false, outcome: 'not_run', reason: 'the training run did not finish',
    detail: `the training run on ${event.input.id} ended ${summary.status ?? 'before its first step'}${summary.failure?.headline ? `: ${summary.failure.headline}` : run.stderr ? `: ${run.stderr.trim().split('\n').at(-1)}` : ''}` };
  if (event.kind !== 'correction') return { received: true, outcome: 'given' };
  let runId: string | undefined;
  try { runId = JSON.parse(readFileSync(join(runDir, 'method-sync.json'), 'utf8')).dashboard_id; } catch { /* not saved */ }
  if (!runId) return { received: false, outcome: 'not_run', reason: 'the training run is not in your Method account, so Method cannot take the correction', detail: 'Sign in with method login, then run the comparison again' };
  let text: string = event.text;
  // The arm's own output of this training run: the file it handed in beside its Method, or its result. The record keeps it.
  let output: string | null = null;
  try { output = event.input.deliverable ? readFileSync(join(learner.dir, event.input.deliverable), 'utf8') : outputText(JSON.parse(readFileSync(join(runDir, 'result.json'), 'utf8'))); } catch { /* handed in nothing */ }
  const kept = keptOutput(output);
  if (event.feedback) {
    let written: Feedback;
    try { written = await feedbackWriting.write(event.feedback, { input: event.input, task: taskPrompt(event.input.value, event.input.deliverable), output, outputName: event.input.deliverable ? basename(event.input.deliverable) : 'output.md' }); }
    catch (error) { return { received: false, outcome: 'stopped', run_id: runId, reason: 'the feedback writer gave no correction', detail: (error as Error).message }; }
    // Nothing wrong in one part says nothing about the rest: the arm gets no feedback, and Method keeps no approved run.
    if (written.correction === null && !checkedAll(written)) return { received: true, outcome: 'no_feedback', run_id: runId, text: `No feedback (the writer checked ${written.checked} and found nothing wrong).`, output: kept, tokens: null };
    if (written.correction === null) {
      const right = await command(['judge', runId, 'right', '--json'], env);
      let id: string | undefined;
      try { id = JSON.parse(right.stdout)?.judgment?.id; } catch { /* below */ }
      if (!id) return { received: false, outcome: 'stopped', run_id: runId, reason: 'Method could not take the verdict right', detail: `method judge failed: ${right.stderr.trim() || right.stdout.trim()}` };
      return { received: true, outcome: 'was_right', run_id: runId, judgment_id: id, text: 'right', output: kept, tokens: null };
    }
    text = written.correction;
  }
  const judged = await command(['judge', runId, 'wrong', '--note', text, '--json'], env);
  let judgment: any;
  try { judgment = JSON.parse(judged.stdout); } catch { return { received: false, outcome: 'stopped', run_id: runId, reason: 'Method could not take the correction', detail: `method judge failed: ${judged.stderr.trim() || judged.stdout.trim()}` }; }
  const id = judgment?.judgment?.id;
  if (!id || !judgment.fix) return { received: false, outcome: 'stopped', run_id: runId, text, reason: 'Method started no fix for this correction', ...(judgment?.stopped?.failure?.headline ? { detail: judgment.stopped.failure.headline } : {}) };
  writePrivateJson(join(workDir, 'judged.json'), { run_id: runId, judgment_id: id, text, output: kept });
  return { ...await waitForFix(runId, id, env, file), text, output: kept };
}
/** The judgment that an event's delivery made in its folder, with the words and output it judged, or undefined. */
function judgedHere(workDir: string): Delivered | undefined {
  try {
    const judged = JSON.parse(readFileSync(join(workDir, 'judged.json'), 'utf8'));
    return typeof judged?.judgment_id === 'string' && typeof judged.run_id === 'string' ? { received: false, outcome: 'stopped', ...judged } : undefined;
  } catch { return undefined; }
}
/** The most of a handed-in output that a treatment record keeps, for the trial's worked example. */
const keptOutput = (output: string | null) => output === null ? null : output.slice(0, 20_000);

/** Why a fix ended without an outcome for this correction, in words, by the loop's outcome. */
const stoppedWhy: Record<string, string> = {
  already_changed: 'The step that this correction is about changed after its training run, so Method did not fix it',
  elsewhere: 'No fix on this computer took this correction',
  retry: 'Method gave this correction back to fix it again on the changed agent, and no later fix took it',
};
/** A fix's outcome in the comparison's words, and whether the correction counts as received. */
export function fixOutcome(outcome: string | undefined): { received: boolean; outcome: CorrectionOutcome } {
  if (outcome === 'fixed') return { received: true, outcome: 'fixed' };
  if (outcome === 'no_change_needed') return { received: true, outcome: 'no_change_needed' };
  if (outcome === 'no_fix_found') return { received: true, outcome: 'no_fix_found' };
  if (outcome === 'could_not_test') return { received: false, outcome: 'could_not_test' };
  if (outcome === 'question') return { received: false, outcome: 'question' };
  // Two corrections that cannot both hold: the fix ends at once with the Method unchanged, and nothing waits for an answer.
  if (outcome === 'conflict') return { received: true, outcome: 'conflict' };
  if (outcome === 'held') return { received: false, outcome: 'held' };
  return { received: false, outcome: 'stopped' };
}

/**
 * The clean room of a Method arm (cleanRoomEnv): a fresh HOME with only the sign-ins of the agents that its model
 * steps run on (and, for a fix, the user's own agent, which runs the fix), a short TMPDIR, and a copy of each bound
 * folder. Method's own sign-in, cache and server stay: the arm's runs and judgments belong to the user's account.
 * Without web, its Claude Code and Codex steps (and its fix's) run without web search and fetch (METHOD_WEB=off).
 * The computer's own OpenRouter key (method config model-key) goes in too, so its hosted model and classify steps work.
 */
async function armRoom(file: string, cacheDir: string, fix: boolean, folders: Record<string, string> = {}, web = false) {
  const { cleanRoomEnv } = await import('@withmethod/runtime/clean-room.js');
  const { localAgent, methodProfiles } = await import('@withmethod/runtime/agents.js');
  const method = readDocument(file);
  const models = Object.values(method.steps ?? {}).flatMap((step: any) => [step.do, step.check]).filter((exec: any) => ['call', 'agent'].includes(exec?.kind));
  const agents = new Set<string>(Object.values(methodProfiles(method)).map((profile: any) => profile.backend));
  // A session step runs its own agent, which needs that agent's sign-in in the room.
  for (const step of Object.values(method.steps ?? {}) as any[]) if (step.do?.kind === 'session') agents.add(step.do.agent);
  if (fix || models.length) { const local = await localAgent(); if (local) agents.add(local); }
  const room = await cleanRoomEnv([...agents].filter((agent): agent is 'claude' | 'codex' => agent === 'claude' || agent === 'codex'), process.env, { folders });
  Object.assign(room.env, { METHOD_CONFIG_DIR: configRoot(), METHOD_CACHE_DIR: cacheDir, ...(web ? {} : { METHOD_WEB: 'off' }), ...(process.env.METHOD_SERVER ? { METHOD_SERVER: process.env.METHOD_SERVER } : {}),
    ...(process.env.METHOD_ACCOUNT ? { METHOD_ACCOUNT: process.env.METHOD_ACCOUNT } : {}), ...ownKeyForRoom() });
  return room;
}
/**
 * Wait for the fix of a correction until it has a final outcome and the fix has ended completely (its lock is free), so
 * the next correction learns on the changed Method. For at most FIX_LIMIT_MS. pending: the fix stopped and gave the
 * correction back.
 */
async function waitForFix(runId: string, id: string, env: NodeJS.ProcessEnv, file: string): Promise<Delivered & { pending?: boolean }> {
  const deadline = Date.now() + FIX_LIMIT_MS;
  const late = { received: false, outcome: 'stopped' as const, run_id: runId, judgment_id: id, reason: `Method's fix did not finish within ${FIX_LIMIT_MS / 3_600_000} hours, the time each correction has` };
  for (;;) {
    const left = Math.ceil((deadline - Date.now()) / 1000);
    if (left <= 0) return late;
    const waited = await command(['wait', id, '--json', '--timeout', String(Math.min(600, left))], env);
    let record: any;
    try { record = JSON.parse(waited.stdout).outcomes?.[0]; } catch { return { received: false, outcome: 'stopped', run_id: runId, judgment_id: id, reason: 'Method could not read what the fix did', detail: `method wait failed: ${waited.stderr.trim()}` }; }
    if (record?.status === 'working') continue;
    if (record?.status === 'done') {
      if (fixHolds(file, env)) {
        while (fixHolds(file, env) && Date.now() < deadline) await new Promise(done => setTimeout(done, 1000));
        if (fixHolds(file, env)) return late;
        continue;
      }
      const { received, outcome } = fixOutcome(record.outcome?.outcome);
      if (outcome === 'question') return { received, outcome, run_id: runId, judgment_id: id, reason: `Method's fix asks a question: ${record.outcome?.question ?? record.lines?.[0] ?? ''}`, detail: `Answer it with method answer ${id} "THE ANSWER", then run the comparison again` };
      if (outcome === 'could_not_test') return { received, outcome, run_id: runId, judgment_id: id, reason: 'Method\'s fix could not test a change', ...(record.outcome?.detail ? { detail: record.outcome.detail } : {}) };
      if (!received) return { received, outcome, run_id: runId, judgment_id: id, reason: stoppedWhy[record.outcome?.outcome] ?? `Method's fix ended ${outcomeWords[outcome]}` };
      // What the learner changed: its summary for the person and the diff of the Method's files.
      const change = outcome === 'fixed' && typeof record.outcome?.diff === 'string' ? { ...(record.outcome.summary ? { summary: String(record.outcome.summary) } : {}), diff: record.outcome.diff as string } : undefined;
      return { received, outcome, run_id: runId, judgment_id: id, tokens: typeof record.outcome?.tokens === 'number' ? record.outcome.tokens : null, ...(change ? { change } : {}) };
    }
    // The fix stopped: its error in its own words (a usage limit says so), with the cause for the CLI.
    const error = typeof record?.error === 'string' && record.error.trim() ? record.error.trim() : null;
    return { received: false, outcome: 'stopped', run_id: runId, judgment_id: id, pending: true, reason: error ? `Method's fix stopped: ${error.split('\n')[0]}` : 'Method\'s fix stopped before it finished', ...(error ? { detail: `${error} (judgment ${id})` } : {}) };
  }
}
/** Whether a fix of the learner's Method still runs: its lock in the learner's cache names a running process. */
function fixHolds(file: string, env: NodeJS.ProcessEnv) {
  const id = (readDocument(file) as any).id;
  if (typeof id !== 'string' || !env.METHOD_CACHE_DIR) return false;
  try { const pid = JSON.parse(readFileSync(join(env.METHOD_CACHE_DIR, 'fixes', id, 'lock'), 'utf8')).pid; process.kill(pid, 0); return true; } catch { return false; }
}
/** Run the method CLI that runs this comparison (the first method on PATH, which the SDK puts there). */
function command(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(done => {
    const child = spawn('method', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => done({ code: 1, stdout, stderr: error.message }));
    child.on('close', code => done({ code: code ?? 1, stdout, stderr }));
  });
}

/** Run a plain session Method (an arm's run or its builder) in its own run folder, with a copy of each folder in its room. */
async function runSession(methodFile: string, runDir: string, folders: Record<string, string> | string, values: Record<string, string>, hooks: any = {}) {
  // A ready folder is the room as it is (the session works on its own copy); folders are copied into a room by name.
  const room = typeof folders === 'string' ? folders : join(dirname(runDir), 'room');
  if (typeof folders !== 'string') {
    removeTree(room);
    mkdirSync(room, { recursive: true, mode: 0o700 });
    for (const [envName, dir] of Object.entries(folders)) cpSync(dir, join(room, envName), { recursive: true });
  }
  const { runMethod } = await import('@withmethod/runtime/runner.js');
  const inputs = { ...values, room };
  try {
    await hooks.before?.(inputs);
    return await runMethod(methodFile, { allow_local_processes: true }, { runDir, inputs, fresh: true, ...(hooks.onStart ? { onStart: hooks.onStart, onEvent: hooks.onEvent } : {}) });
  } finally { if (typeof folders !== 'string') removeTree(room); }
}
/** The text of a file that a session wrote in its room (a copy under its attempt folder in artifacts/session), or null. */
function sessionFile(runDir: string, session: any, path: string): string | null {
  const written = (session?.files_written ?? []).find((f: any) => typeof f?.path === 'string' && f.path.replace(/^session\/attempt-[^/]+\/room\//, '') === path);
  if (!written) return null;
  try { return readFileSync(join(runDir, 'artifacts', written.path), 'utf8'); } catch { return null; }
}

/** The builder of a plain arm, for one correction: a training run with the current instructions (on the input's folders), then the edit. */
async function buildIn(event: any, arm: any, instructions: string, workDir: string, plan: Plan, log: Array<{ index: number; input: string; text: string }> = []): Promise<Built> {
  removeTree(workDir);
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const folders = cellFolders(arm, event.input);
  const train = join(workDir, 'training', 'run');
  const trained: any = await runSession(arm.method, train, folders, { instructions, task: taskPrompt(event.input.value, event.input.deliverable) });
  if (trained.status !== 'completed') return { received: false, outcome: 'not_run', reason: 'the training run did not finish', detail: `the training run on ${event.input.id} ended ${trained.status}${trained.failure?.headline ? `: ${trained.failure.headline}` : ''}` };
  const wrong = event.input.deliverable ? sessionFile(train, trained.result, event.input.deliverable) : null;
  // A feedback writer writes the correction from this output; nothing wrong means the builder reads that it is right.
  let text: string = event.text, right = false;
  if (event.feedback) {
    let written: Feedback;
    try { written = await feedbackWriting.write(event.feedback, { input: event.input, task: taskPrompt(event.input.value, event.input.deliverable), output: wrong, outputName: event.input.deliverable ? basename(event.input.deliverable) : 'output.md' }); }
    catch (error) { return { received: false, outcome: 'stopped', reason: 'the feedback writer gave no correction', detail: (error as Error).message }; }
    // Nothing wrong in one part: the builder gets nothing, as the Method arm does.
    if (written.correction === null && !checkedAll(written)) return { received: true, outcome: 'no_feedback', text: `No feedback (the writer checked ${written.checked} and found nothing wrong).`, output: keptOutput(wrong), instructions, tokens: tokensOfRun(train) };
    right = written.correction === null;
    text = written.correction ?? RIGHT_WORDS;
  }
  const room = join(workDir, 'builder-room');
  mkdirSync(join(room, 'wrong-output'), { recursive: true, mode: 0o700 });
  writeFileSync(join(room, 'instructions.md'), instructions);
  writeFileSync(join(room, 'correction.md'), `${text}\n`);
  writeFileSync(join(room, 'task.md'), `${taskPrompt(event.input.value, event.input.deliverable)}\n`);
  if (wrong !== null) writeFileSync(join(room, 'wrong-output', basename(event.input.deliverable)), wrong);
  else writeFileSync(join(room, 'wrong-output', 'NOT-HANDED-IN.md'), `The agent did not hand in ${event.input.deliverable ?? 'a file'}.\n`);
  // The case it learns from: the task's own files as the agent got them, and every earlier correction in order.
  for (const [envName, dir] of Object.entries(folders)) cpSync(dir, join(room, 'task-files', envName), { recursive: true });
  writeFileSync(join(room, 'corrections-log.md'), log.length ? `${log.map(l => `${l.index}. On ${l.input}: ${l.text}`).join('\n')}\n` : 'No earlier corrections.\n');
  const build = join(workDir, 'builder', 'run');
  const built: any = await runSession(arm.builder, build, room, {});
  const tokens = [tokensOfRun(train), tokensOfRun(build)];
  const used = tokens.every(t => t !== null) ? (tokens[0]! + tokens[1]!) : null;
  if (built.status !== 'completed') return { received: false, outcome: 'stopped', text, reason: `the ${arm.plain?.agent === 'codex' ? 'Codex' : 'Claude Code'} session that edits the instructions did not finish`, detail: `the builder ended ${built.status}${built.failure?.headline ? `: ${built.failure.headline}` : ''}`, tokens: used };
  const edited = sessionFile(build, built.result, 'instructions.md');
  const next = edited !== null && edited !== instructions ? edited : instructions;
  return { received: true, outcome: next !== instructions ? 'edited' : right ? 'was_right' : 'not_edited', text, output: keptOutput(wrong), instructions: next, tokens: used,
    ...(next !== instructions ? { change: { diff: textDiff(instructions, next, 'instructions.md', 'instructions.md') } } : {}) };
}

/** How a project arm's chats run, with this learner's Method cache: the method CLI that runs the comparison, signed in to its account. */
function chatSettings(project: Project, cache: string, folder: string): ChatSettings {
  return { ...(project.agent === 'codex' ? { agent: 'codex' as const } : {}), plugins: project.plugins, model: project.model, effort: project.effort, web: project.web,
    ...(project.plugins.includes('method') ? { method: { cli: cliBin(), config: configRoot(), cache, plugin: join(folder, 'method-plugin'), account: readAccount(folder)?.account ?? process.env.METHOD_ACCOUNT ?? null, server: process.env.METHOD_SERVER ?? null } } : {}) };
}
/** The first message of a chat on an input: the message filled with the input's values, after the first material when this is the project's first chat. */
export function projectMessage(project: Pick<Project, 'message' | 'first_message'>, value: unknown, first: boolean) {
  const message = fillMessage(project.message, value, 'The message').trim();
  return first && project.first_message ? `${project.first_message.trim()}\n\n${message}` : message;
}
const sumTokens = (list: Array<number | null>) => list.every(t => t !== null) ? list.reduce((a, b) => a! + b!, 0) : null;

/**
 * One treatment event of a project arm: one new chat in the learner's project folder. The input's folders go into the
 * project, the first message asks for the work, and for a correction the second message of the same chat is the
 * correction (fixed words, or the feedback writer's words on the file the agent handed in), or "That's right, thanks."
 * when the writer finds nothing wrong. Received when the chat ended and every Method fix it started had ended. A copy
 * of the project before the chat (after its input was put in) restores the project when a chat did not finish, and
 * gives the diff of what the chat changed.
 */
async function projectEvent(event: any, arm: any, learner: { project: string; cache: string; memory: string }, workDir: string, plan: Plan, first: boolean): Promise<Built> {
  const project: Project = arm.project, start = join(workDir, 'start');
  if (existsSync(start)) for (const part of ['project', 'cache', 'memory'] as const) copyTree(join(start, part), learner[part]);
  removeTree(join(workDir, 'artifacts'));
  placeInput(learner.project, event.input, event.input.deliverable);
  for (const part of ['project', 'cache', 'memory'] as const) copyTree(learner[part], join(start, part));
  const before = projectFiles(learner.project), memoryBefore = projectFiles(learner.memory), fixesBefore = fixRecords(learner.cache), chatStarted = new Date().toISOString();
  const message = projectMessage(project, event.input.value, first);
  const chat = await openChat(learner.project, chatSettings(project, learner.cache, plan.folder), join(workDir, 'artifacts'), learner.memory);
  const turns = [];
  let text: string | undefined, right = false, none: string | null = null, output: string | null = null;
  try {
    turns.push(await chat.send(message));
    if (event.kind === 'correction') {
      text = event.text;
      output = handedInFile(learner.project, event.input.deliverable);
      if (event.feedback) {
        const written = await feedbackWriting.write(event.feedback, { input: event.input, task: message, output, outputName: basename(event.input.deliverable) });
        if (written.correction === null && !checkedAll(written)) none = `No feedback (the writer checked ${written.checked} and found nothing wrong).`;
        else { right = written.correction === null; text = written.correction ?? RIGHT_MESSAGE; }
      }
      if (none === null) turns.push(await chat.send(text!));
    }
  } finally { await chat.close(); }
  const did = whatItDid(before, projectFiles(learner.project), turns.flatMap(t => t.entries), event.input.deliverable, { before: memoryBefore, after: projectFiles(learner.memory) });
  // A fix that said Fixed changed the project's file in its desk; when the project does not keep its change, the
  // comparison is wrong, not the agent: the event stops (its start stays, so a rerun gives it again).
  const lost = lostFixes(learner.cache, fixesBefore, chatStarted, projectDesk(learner.project), did);
  if (lost.length) return { received: false, outcome: 'stopped', reason: 'a product error: Method said Fixed, but the project does not keep the change',
    detail: `The fix of ${lost.join(', ')} said Fixed, but its change is not in the project that the comparison keeps. Nothing after this event is given.` };
  const diff = projectDiff(join(start, 'project'), learner.project, did, { before: join(start, 'memory'), after: learner.memory }, project.agent);
  removeTree(start);
  // A chat's tokens (with the Method runs it started) and the tokens of each Method fix that it started (its sessions and test runs).
  const chatTokens = sumTokens(turns.map(t => t.tokens));
  const fixed = fixTokens(learner.cache, fixesBefore, chatStarted);
  const tokens = chatTokens === null || fixed === null ? null : chatTokens + fixed;
  // What each Method fix that the chat started ended with (a conflict leaves the Method unchanged).
  const fixOutcomes = chatFixes(learner.cache, fixesBefore, chatStarted).map(r => r?.outcome?.outcome).filter((o): o is string => typeof o === 'string');
  if (fixOutcomes.length) did.fix_outcomes = fixOutcomes;
  if (event.kind !== 'correction') return { received: true, outcome: 'given', did, tokens };
  const outcome: CorrectionOutcome = none !== null ? 'no_feedback' : keptSomething(did) ? 'edited' : right ? 'was_right' : 'not_edited';
  return { received: true, outcome, text: none ?? text ?? '', output: keptOutput(output), did, tokens, change: { summary: didSummary(did, project.agent), diff } };
}

/**
 * A project at a checkpoint: a copy of its folder and Method cache, and, when the treatment has a probe and the
 * checkpoint is after the start, its answer to the probe, asked in a new chat in another copy (so asking changes nothing).
 */
async function freezeProject(arm: any, learner: { project: string; cache: string; memory: string }, base: string, at: number, plan: Plan): Promise<Snapshot> {
  const dir = join(base, `after-${at}`);
  if (!existsSync(join(dir, 'project'))) for (const part of ['project', 'cache', 'memory'] as const) copyTree(learner[part], join(dir, part));
  let probe: string | null = null;
  if (arm.project.probe && at > 0) {
    const answer = join(dir, 'probe.md');
    if (!existsSync(answer)) {
      const work = join(dir, 'probe');
      for (const part of ['project', 'cache', 'memory']) copyTree(join(dir, part), join(work, part));
      ownMethodIds(join(work, 'project'));
      const chat = await openChat(join(work, 'project'), chatSettings(arm.project, join(work, 'cache'), plan.folder), join(work, 'artifacts'), join(work, 'memory'));
      let reply: string;
      try { reply = (await chat.send(arm.project.probe)).reply; } finally { await chat.close(); }
      for (const part of ['project', 'cache', 'memory']) removeTree(join(work, part));
      writeFileSync(answer, reply, { mode: 0o600 });
    }
    probe = readFileSync(answer, 'utf8');
  }
  return { copy: { dir: join(dir, 'project'), cache: join(dir, 'cache'), memory: join(dir, 'memory') }, probe, hash: sha({ arm: arm.hash, project: folderHash(join(dir, 'project')), memory: folderHash(join(dir, 'memory')), probe }) };
}

/** Copy a folder without its run records. */
const copyFolder = (from: string, to: string) => { removeTree(to); cpSync(from, to, { recursive: true, filter: path => !['.method-runs', 'node_modules'].includes(basename(path)) }); };
/**
 * A learner's record keeps the long values of an event (a change's diff, the file that the arm handed in) in files in
 * the learner's folder (values/KEY/), and keeps their first part and the file's path: a project chat can change a
 * thousand files, and every step that gives the treatment returns each record, under the run's output size limit.
 */
const INLINE_CHARS = 2000;
function filedValues(base: string, record: any) {
  const dir = join(base, 'values', String(record.key).slice(0, 16));
  const file = (name: string, text: string) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, name), text, { mode: 0o600 });
    return join(dir, name);
  };
  const out = { ...record };
  if (typeof record.change?.diff === 'string' && !record.change.file && record.change.diff.length > INLINE_CHARS)
    out.change = { ...record.change, diff: short(record.change.diff, INLINE_CHARS), file: file('change.diff', record.change.diff), chars: record.change.diff.length };
  if (typeof record.output === 'string' && !record.output_file && record.output.length > INLINE_CHARS)
    Object.assign(out, { output: short(record.output, INLINE_CHARS), output_file: file('output.txt', record.output) });
  return out;
}
/** The whole text of a value that a record keeps in a file, or its first part when the file is gone. */
export const filedText = (text: string, path?: string) => { if (path) try { return readFileSync(path, 'utf8'); } catch { /* the first part */ } return text; };
const readRecords = (file: string) => {
  const records = new Map<string, any>();
  try { for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) { const r = JSON.parse(line); records.set(r.key, r); } } catch { /* nothing yet */ }
  return records;
};
/** The folder of one learner's treatment: its own copy of the arm, its own cache and its record. */
export const learnerFolder = (plan: Plan, arm: any, learner: number) => join(plan.folder, 'arms', arm.name, `treatment-${(plan.redesign ? sha({ arm: arm.hash, feedback: plan.feedback_hash ?? null, redesign: plan.redesign, user_files: plan.user_files }) : plan.feedback_hash ? sha({ arm: arm.hash, feedback: plan.feedback_hash }) : arm.hash).slice(0, 12)}`, `learner-${learner + 1}`);

/**
 * Give each learner of each arm its events in order, up to its limit (limits[learner]), one at a time, and freeze a
 * copy at each checkpoint. Each Method learner is its own copy of the arm, with its own Method ID, folder and cache.
 * The record (treatment.jsonl in the learner's folder) keeps what each event did, so a rerun gives an event again only
 * when it was not received. After a missing event no later event is given: the order is part of the treatment.
 */
async function treat(plan: Plan, limits: number[]): Promise<ArmTreatment[]> {
  return Promise.all(plan.arms.map(async (arm: any) => ({
    arm: arm.name, planned: Math.max(...limits),
    learners: await Promise.all(limits.map((limit, learner) => treatLearner(plan, arm, learner, plan.events.slice(0, limit)))),
  })));
}
/** The key of an event in a learner's record: the event and, for a plain arm, its builder. */
const eventKey = (arm: any, event: any) => sha({ index: event.index, kind: event.kind, text: event.text ?? null, input: event.input.hash, builder: arm.plain ? sha({ plain: arm.plain, prompt: builderPrompt }) : null, ...(event.feedback ? { feedback: event.feedback.hash } : {}) });
async function treatLearner(plan: Plan, arm: any, learner: number, events: any[]): Promise<LearnerTreatment> {
  const base = learnerFolder(plan, arm, learner);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const recordFile = join(base, 'treatment.jsonl');
  const records = readRecords(recordFile);
  const snapshots: LearnerTreatment['snapshots'] = {};
  // A Method learner: its own copy of the arm with its own Method ID and cache, frozen at the start too.
  const method = arm.plain || arm.project ? null : { dir: join(base, 'method'), file: arm.file, cache: join(base, 'cache') };
  // A project learner: its own project folder, from the arm's start, and its own Method cache.
  const project = arm.project ? { project: join(base, 'project'), cache: join(base, 'cache'), memory: join(base, 'memory') } : null;
  if (project && !existsSync(project.project)) { copyTree(arm.project.start, project.project); writerOwnsStart(project.project, plan.user_files ?? []); for (const dir of [project.cache, project.memory]) mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  if (method && !existsSync(join(method.dir, method.file))) {
    copyFolder(arm.dir, method.dir);
    writerOwnsStart(method.dir, plan.user_files ?? []);
    writeMethodId(join(method.dir, method.file), newMethodId());
    copyFolder(method.dir, join(base, 'after-0'));
  }
  // The learner's Method learns in the comparison's workspace (its fixes save there), as its frozen copies run there.
  const account = readAccount(plan.folder);
  if (method && account && events.some(event => !records.get(eventKey(arm, event))?.received)) {
    const { clientOf } = await import('./compare-account.js');
    await saveInAccount(clientOf(account), account.account, join(method.dir, method.file), true);
  }
  let instructions: string = arm.plain ? arm.plain.instructions : '';
  const freeze = async (at: number) => {
    if (project) { snapshots[at] = await freezeProject(arm, project, base, at, plan); return; }
    if (arm.plain) {
      const plain = { ...arm.plain, instructions };
      snapshots[at] = { plain, hash: at === 0 && instructions === arm.plain.instructions ? arm.hash : sha({ plain, room: arm.hash }) };
      return;
    }
    const dir = join(base, `after-${at}`);
    if (!existsSync(join(dir, arm.file))) copyFolder(method!.dir, dir);
    snapshots[at] = { dir, file: arm.file, hash: folderHash(dir, arm.file), cache_dir: method!.cache };
  };
  const redesigns: RedesignRecord[] = [];
  // A redesign session at a point: once, recorded in the learner's record, before that point's checkpoint is frozen.
  const redesignAt = async (at: number) => {
    if (!plan.redesign?.includes(at)) return true;
    const key = sha({ redesign: at, arm: arm.name });
    if (!records.get(key)?.received) {
      const started = Date.now();
      let result: Omit<RedesignRecord, 'at_event'>;
      try { result = await redesigning.session(plan, arm, { method, project }, join(base, 'redesign', String(at))); }
      catch (error) { result = { received: false, line: `The redesign session stopped: ${(error as Error).message}` }; }
      const record = { key, kind: 'redesign', at_event: at, learner, ...result, duration_ms: Date.now() - started, at: new Date().toISOString() };
      writeFileSync(recordFile, JSON.stringify(record) + '\n', { flag: 'a', mode: 0o600 });
      records.set(key, record);
    }
    const record = records.get(key);
    redesigns.push({ at_event: at, received: record.received, line: record.line, ...(record.did ? { did: record.did } : {}), tokens: record.tokens ?? null, ...(record.held_back ? { held_back: record.held_back } : {}), ...(record.duration_ms ? { duration_ms: record.duration_ms } : {}) } as RedesignRecord);
    return record.received;
  };
  const done: EventRecord[] = [], missing: LearnerTreatment['missing'] = [];
  let stopped = false;
  if (!await redesignAt(0)) { stopped = true; missing.push({ index: 0, reason: redesigns.at(-1)!.line }); }
  await freeze(0);
  for (const event of events) {
    const key = eventKey(arm, event);
    if (stopped) {
      missing.push({ index: event.index, reason: 'not given', after: missing[0]!.index });
      done.push({ key, index: event.index, kind: event.kind, input: event.input.id, learner, received: false, outcome: 'not_given', tokens: null, duration_ms: 0, at: new Date().toISOString() });
      continue;
    }
    if (!records.get(key)?.received) {
      const started = Date.now();
      let result: Delivered | Built;
      try {
        if (project) result = await projectEvent(event, arm, project, join(base, 'events', String(event.index)), plan, event.index === 1);
        else if (arm.plain) result = event.kind === 'correction' ? await delivery.build(event, arm, instructions, join(base, 'events', String(event.index)), plan,
          done.filter(e => e.kind === 'correction' && e.received && e.outcome !== 'no_feedback').map(e => ({ index: e.index, input: plan.names?.[e.input] ?? e.input.replace(/^.*[/\\]/, '').replace(/\.[a-z0-9]+$/i, ''), text: e.text ?? plan.events.find((x: any) => x.index === e.index)?.text ?? '' }))) : { received: true, outcome: 'given', instructions };
        else result = await delivery.deliver(event, method!, method!.cache, join(base, 'events', String(event.index)), records.get(key), { web: plan.web, folders: cellFolders(arm, event.input) });
      } catch (error) { result = { received: false, outcome: 'stopped', reason: 'it stopped with an error', detail: (error as Error).message }; }
      const before = records.get(key);
      // The same judgment with the same outcome again (a fix that still waits for an answer) is already in the record.
      const same = before && !result.received && 'judgment_id' in result && result.judgment_id && result.judgment_id === before.judgment_id && result.outcome === before.outcome;
      if (!same) {
        const record = filedValues(base, { key, index: event.index, kind: event.kind, input: event.input.id, learner, text_sha256: event.text ? sha(event.text) : null, ...result, tokens: result.tokens ?? null, duration_ms: Date.now() - started, at: new Date().toISOString() });
        writeFileSync(recordFile, JSON.stringify(record) + '\n', { flag: 'a', mode: 0o600 });
        records.set(key, record);
      }
    }
    // A record written before its long values went to files: the step's output keeps their first part and the files.
    const record = filedValues(base, records.get(key));
    done.push({ key, index: record.index, kind: record.kind, input: record.input, learner, received: record.received, outcome: record.outcome ?? (record.received ? 'fixed' : 'stopped'), ...(typeof record.text === 'string' ? { text: record.text } : {}), ...(typeof record.output === 'string' ? { output: record.output } : {}), ...(record.output_file ? { output_file: record.output_file } : {}), ...(record.reason ? { reason: record.reason } : {}), ...(record.detail ? { detail: record.detail } : {}),
      ...(record.change ? { change: record.change } : {}), ...(record.did ? { did: record.did } : {}), ...(record.run_id ? { run_id: record.run_id } : {}), ...(record.judgment_id ? { judgment_id: record.judgment_id } : {}), tokens: record.tokens ?? null, duration_ms: record.duration_ms ?? 0, at: record.at });
    if (!record.received) { missing.push({ index: event.index, reason: record.reason ?? 'not received', ...(record.detail ? { detail: record.detail } : {}) }); stopped = true; continue; }
    if (arm.plain && typeof record.instructions === 'string') instructions = record.instructions;
    if (!await redesignAt(event.index)) { missing.push({ index: event.index, reason: redesigns.at(-1)!.line }); stopped = true; continue; }
    if (plan.checkpoints?.includes(event.index)) {
      // Before a checkpoint, every earlier check of a Method arm runs: a check that a fix broke since the last full
      // check goes back to the learner, so the Method that is measured keeps every earlier correction it can.
      const checked = await fullChecking.check(arm, { method, project }, join(base, 'full-check', String(event.index)));
      if (!checked.ok) { missing.push({ index: event.index, reason: checked.line }); stopped = true; continue; }
      await freeze(event.index);
    }
  }
  return { learner, events: done, missing, snapshots, ...(redesigns.length ? { redesigns } : {}) };
}

/**
 * The fix outcome records in a Method cache (fixes/METHOD/outcomes/JUDGMENT.json), by path, each with the hash of its
 * content (without whether method wait showed it). Not their times: the copy of a chat's cache back to the learner's
 * cache gives every file a new time, so a time would make every earlier fix look new.
 */
function fixRecords(cache: string) {
  const found = new Map<string, string>();
  let methods: string[] = [];
  try { methods = readdirSync(join(cache, 'fixes')); } catch { return found; }
  for (const id of methods) {
    let names: string[] = [];
    try { names = readdirSync(join(cache, 'fixes', id, 'outcomes')).filter(n => /^jdg_.*\.json$/.test(n)); } catch { continue; }
    for (const name of names) {
      const path = join(cache, 'fixes', id, 'outcomes', name);
      let text: string;
      try { text = readFileSync(path, 'utf8'); } catch { continue; }
      let content = text;
      try { const { shown: _shown, ...rest } = JSON.parse(text); content = JSON.stringify(rest); } catch { /* the text itself */ }
      found.set(path, createHash('sha256').update(content).digest('hex'));
    }
  }
  return found;
}
/**
 * The fix records of a chat: each outcome written or changed since before, of a fix that started during the chat
 * (started_at at or after since). A fix that an earlier, stopped comparison run started and that ended during this chat
 * belongs to no event of this run.
 */
function chatFixes(cache: string, before: Map<string, string>, since: string) {
  const found: any[] = [];
  for (const [path, at] of fixRecords(cache)) {
    if (before.get(path) === at) continue;
    let record: any;
    try { record = JSON.parse(readFileSync(path, 'utf8')); } catch { found.push(null); continue; }
    if (typeof record?.started_at === 'string' && record.started_at < since) continue;
    found.push({ ...record, path });
  }
  return found;
}
/**
 * The fixes that this chat started and that ended with Fixed whose change the project does not keep: the fixed file
 * is not in the project's desk, or no file of the project changed. Each as "JUDGMENT (FILE)".
 */
export function lostFixes(cache: string, before: Map<string, string>, since: string, desk: string, did: Did) {
  const lost: string[] = [];
  for (const record of chatFixes(cache, before, since)) {
    if (!record) continue;
    const path = record.path;
    if (record?.outcome?.outcome !== 'fixed') continue;
    const file = typeof record.file === 'string' ? resolve(record.file) : null;
    if (!file || !file.startsWith(desk + sep) || !(did.added.length + did.changed.length + did.removed.length))
      lost.push(`${record.judgment ?? basename(path, '.json')} (${file ?? 'no file named'})`);
  }
  return lost;
}
/** The tokens of the fixes that a chat started (chatFixes), or null when one has no count. */
function fixTokens(cache: string, before: Map<string, string>, since: string) {
  let total = 0;
  for (const record of chatFixes(cache, before, since)) {
    if (!record) return null;
    const tokens = record?.outcome?.tokens;
    if (typeof tokens !== 'number') return null;
    total += tokens;
  }
  return total;
}

/** The message of a project arm without the Method plugin at a redesign point: the same session as the Method arm's redesign. */
export const NOTES_MESSAGE = 'Read every correction so far and your notes, and rewrite your notes so that they work on the next task.';

/** The .method files of a folder, leaving out Method's private folders, run records and saved checks. */
function methodFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (sub: string) => {
    for (const entry of readdirSync(sub, { withFileTypes: true })) {
      if (['.method', '.method-runs', 'node_modules', 'cases', '.git', '.fix'].includes(entry.name)) continue;
      const path = join(sub, entry.name);
      if (entry.isDirectory()) walk(path); else if (entry.isFile() && entry.name.endsWith('.method')) found.push(path);
    }
  };
  walk(dir);
  return found.sort();
}

/**
 * The comparison's writer wrote the starting Methods, not the user: every paragraph of their goal, prompts and .md and
 * .txt files is recorded as Method's own (.method/written.json), so a fix or a redesign may change it. The files that
 * the user gave word for word (user_files) stay the user's.
 */
function writerOwnsStart(dir: string, userFiles: string[]) {
  const theirs = new Set(userFiles.map(f => f.replace(/^\.\//, '')));
  for (const file of methodFiles(dir)) {
    const folder = dirname(file), places: Record<string, string[]> = {};
    let document: any;
    try { document = readDocument(file); } catch { continue; }
    for (const [place, text] of textPlaces(document, folder)) {
      if (place.startsWith('file:') && theirs.has(relative(dir, join(folder, place.slice(5))).split(sep).join('/'))) continue;
      places[place] = paragraphs(text).map(p => createHash('sha256').update(p).digest('hex'));
    }
    writePrivateJson(writtenFile(folder), { format: 'method-written/1', places });
  }
}

/**
 * One redesign session of a learner. A .method arm, or a project arm with the Method plugin: method redesign on each of
 * its Methods, in the arm's clean room and its own Method cache. A project arm without the plugin: one chat with the
 * notes message. Received when every session ended.
 */
async function redesignSession(plan: Plan, arm: any, learner: { method: { dir: string; file: string; cache: string } | null; project: { project: string; cache: string; memory: string } | null }, workDir: string): Promise<{ received: boolean; line: string; did?: Did; tokens?: number | null; held_back?: HeldBack[] }> {
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  if (learner.method || arm.project?.plugins?.includes('method')) {
    // A project's Methods are redesigned in its desk, where its chats run them: the Method's home stays the desk's
    // file, so the fixes of later chats change the file that the project keeps.
    const desk = learner.method ? null : openDesk(learner.project!.project, learner.project!.cache);
    try {
      const files = desk ? methodFiles(desk.desk) : [join(learner.method!.dir, learner.method!.file)];
      if (!files.length) return { received: true, line: 'there is no Method in the project to redesign.' };
      const lines: string[] = [], held_back: HeldBack[] = [];
      let tokens: number | null = 0;
      for (const file of files) {
        const room = await armRoom(file, desk?.cache ?? learner.method!.cache, true);
        try {
          // A fix of this Method that still runs (and any redesign it started) ends first.
          await command(['__idle', file], room.env);
          const done = await command(['redesign', file, '--json'], room.env);
          writeFileSync(join(workDir, `${basename(file)}.log`), `${done.stdout}\n${done.stderr}`, { mode: 0o600 });
          let out: any;
          try { out = JSON.parse(done.stdout); } catch { return { received: false, line: `method redesign ${basename(file)} failed: ${done.stderr.trim().split('\n').at(-1) ?? ''}` }; }
          lines.push(out.line);
          if (out.held_back) held_back.push(out.held_back);
          tokens = typeof out.tokens === 'number' && tokens !== null ? tokens + out.tokens : null;
        } finally { await room.remove(); }
      }
      return { received: true, line: lines.join(' '), tokens, ...(held_back.length ? { held_back } : {}) };
    } finally { if (desk) { desk.keep(); desk.remove(); } }
  }
  const project = learner.project!;
  const before = projectFiles(project.project), memoryBefore = projectFiles(project.memory);
  const chat = await openChat(project.project, chatSettings(arm.project, project.cache, plan.folder), join(workDir, 'artifacts'), project.memory);
  let turn;
  try { turn = await chat.send(NOTES_MESSAGE); } finally { await chat.close(); }
  const did = whatItDid(before, projectFiles(project.project), turn.entries, null, { before: memoryBefore, after: projectFiles(project.memory) });
  return { received: true, line: `the agent was asked: "${NOTES_MESSAGE}" ${didSummary(did, arm.project.agent)}`, did, tokens: turn.tokens };
}

/** The redesign session of a learner; tests replace it. */
export const redesigning = { session: redesignSession };

/**
 * The full check of a learner before a checkpoint: method __check-all on each Method of a .method arm, or of a project
 * arm with the Method plugin, in the arm's clean room. An arm without Method has no checks. ok: every check ran.
 */
async function fullCheckSession(arm: any, learner: { method: { dir: string; file: string; cache: string } | null; project: { project: string; cache: string; memory: string } | null }, workDir: string): Promise<{ ok: boolean; line: string }> {
  if (!learner.method && !arm.project?.plugins?.includes('method')) return { ok: true, line: '' };
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const desk = learner.method ? null : openDesk(learner.project!.project, learner.project!.cache);
  try {
    const lines: string[] = [];
    for (const file of desk ? methodFiles(desk.desk) : [join(learner.method!.dir, learner.method!.file)]) {
      const room = await armRoom(file, desk?.cache ?? learner.method!.cache, true);
      try {
        const done = await command(['__check-all', file, '--json'], room.env);
        writeFileSync(join(workDir, `${basename(file)}.log`), `${done.stdout}\n${done.stderr}`, { mode: 0o600 });
        let out: any;
        try { out = JSON.parse(done.stdout); } catch { return { ok: false, line: `The check of every earlier correction of ${basename(file)} stopped: ${done.stderr.trim().split('\n').at(-1) ?? ''}` }; }
        lines.push(out.line);
      } finally { await room.remove(); }
    }
    return { ok: true, line: lines.join(' ') };
  } finally { if (desk) { desk.keep(); desk.remove(); } }
}
/** The full check before a checkpoint; tests replace it. */
export const fullChecking = { check: fullCheckSession };

/** The treatment that a run at a checkpoint received, in words, for its page. Null without a treatment over time. */
function treatmentNote(plan: Plan, arm: any, checkpoint: number | null, learner?: LearnerTreatment) {
  if (checkpoint === null) return null;
  const given = plan.events.filter((e: any) => e.index <= checkpoint);
  if (!given.length) return learner?.redesigns?.some(r => r.at_event === 0) ? `Before the first event, a redesign session: ${learner.redesigns.find(r => r.at_event === 0)!.line}` : 'Nothing was given to the agent before this run.';
  const how = arm.project ? 'Each event was one new chat in the project folder; a correction was the second message of its chat. The events, in this order' : arm.plain ? `After each correction a ${arm.plain.agent === 'codex' ? 'Codex' : 'Claude Code'} session edited the agent's instructions. The corrections, one at a time, in this order` : 'Method learned from each correction, one at a time, in this order';
  const record = (e: any) => learner?.events.find(x => x.index === e.index);
  const outcome = (e: any) => { const r = record(e); return r && e.kind === 'correction' ? ` (${outcomeWords[r.outcome]}${r.did ? `; ${didSummary(r.did, arm.project?.agent).replace(/\.$/, '')}` : ''})` : ''; };
  const name = (id: string) => plan.names?.[id] ?? id.replace(/^.*[/\\]/, '').replace(/\.[a-z0-9]+$/i, '');
  // A feedback writer's words are this copy's own.
  const words = (e: any) => record(e)?.text ?? e.text ?? (e.feedback ? `(from the feedback writer ${e.feedback.name})` : '');
  const redesigned = (at: number) => learner?.redesigns?.filter(r => r.at_event === at && at <= checkpoint).map(r => `${at === 0 ? 'Before the first event' : `After event ${at}`}, a redesign session: ${r.line}${typeof r.tokens === 'number' ? ` (${r.tokens} tokens)` : ''}`) ?? [];
  return [`Copy ${(learner?.learner ?? 0) + 1}. ${how}:`, ...redesigned(0), ...given.flatMap((e: any) => [`${e.index}. ${e.kind === 'correction' ? `Correction on ${name(e.input.id)}: ${words(e)}${outcome(e)}` : `New input: ${name(e.input.id)}`}`, ...redesigned(e.index)])].join('\n');
}

/** A reason as the end of a sentence: one period, never two. */
const sentence = (text: string) => `${text.trim().replace(/[.\s]+$/, '')}.`;
/** The start of a text, cut at a word boundary: "The video script to the general counsel should do this: uses…". */
export function clipWords(text: string, max = 60) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1), space = cut.lastIndexOf(' ');
  return `${(space > max / 3 ? cut.slice(0, space) : text.slice(0, max)).replace(/[\s,.;:–-]+$/, '')}…`;
}
/** Numbers as runs: [2, 3, 4, 7] → "2 to 4 and 7". */
function numberRuns(list: number[]) {
  const runs: Array<[number, number]> = [];
  for (const n of [...list].sort((a, b) => a - b)) { const last = runs.at(-1); if (last && n === last[1] + 1) last[1] = n; else runs.push([n, n]); }
  const words = runs.map(([a, b]) => a === b ? String(a) : b === a + 1 ? `${a} and ${b}` : `${a} to ${b}`);
  return words.length === 1 ? words[0]! : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}
/** A treatment event's kind as the page says it: correction, or new input. */
const eventWord = (kind: string | undefined) => kind === 'correction' ? 'correction' : 'new input';
/**
 * What one copy (learner) of an arm is missing of one kind, in plain words, for the page: the event that was not
 * received, with its words cut at a word boundary, and one line for the events after it that were not given. The page
 * opens the full words of "correction N" from the treatment list. details: the same with what an agent needs to fix the
 * cause, for the CLI.
 */
function missingLines(plan: Plan, learner: LearnerTreatment, kind: string, copies: boolean) {
  const kindOf = (index: number) => plan.events.find((e: any) => e.index === index)?.kind;
  const own = learner.missing.filter(m => kindOf(m.index) === kind);
  const copy = (text: string) => copies ? `Copy ${learner.learner + 1}: ${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;
  const word = eventWord(kind), capital = word.charAt(0).toUpperCase() + word.slice(1);
  const lines: string[] = [], details: string[] = [];
  for (const m of own.filter(m => m.after === undefined)) {
    const event = plan.events.find((e: any) => e.index === m.index);
    const line = copy(`${capital} ${m.index}${event?.text ? ` (“${clipWords(event.text)}”)` : ''} was not received: ${sentence(m.reason)}`);
    lines.push(line);
    details.push(m.detail ? `${line.replace(/\.$/, '')}: ${sentence(m.detail)}` : line);
  }
  const notGiven = own.filter(m => m.after !== undefined);
  if (notGiven.length) {
    const first = notGiven[0]!.after!;
    const line = copy(`${notGiven.length === 1 ? capital : `${capital}s`} ${numberRuns(notGiven.map(m => m.index))} ${notGiven.length === 1 ? 'was' : 'were'} not given, because ${eventWord(kindOf(first))} ${first} did not arrive.`);
    lines.push(line); details.push(line);
  }
  return { lines, details };
}
/**
 * What an arm received, as the account keeps it: the models its runs used, one line per kind of thing (summed over its
 * learners), and each correction for each learner with what happened to it. details: the missing lines with their
 * causes, for the CLI.
 */
function receivedOf(arm: string, runs: any[], planned: number, t: ArmTreatment | undefined, plan: Plan) {
  const own = runs.filter(r => r.arm === arm);
  const lines: Array<{ what: string; received: number; planned: number; missing: string[]; changed?: number }> = [{ what: 'Inputs run', received: own.length, planned, missing: [] as string[] }];
  const details: string[] = [];
  const count = (kind: string) => {
    const learners = t?.learners ?? [];
    const plannedEvents = learners.reduce((n, l) => n + l.events.filter(e => e.kind === kind).length, 0);
    const received = learners.reduce((n, l) => n + l.events.filter(e => e.kind === kind && e.received).length, 0);
    // A copy is named only when more than one copy of the arm got events of this kind.
    const copies = learners.filter(l => l.events.some(e => e.kind === kind)).length > 1;
    const missing = learners.map(l => missingLines(plan, l, kind, copies));
    details.push(...missing.flatMap(m => m.details));
    const changed = learners.reduce((n, l) => n + l.events.filter(e => e.kind === kind && e.received && changedAgent(e.outcome)).length, 0);
    return { planned: plannedEvents, received, missing: missing.flatMap(m => m.lines), ...(kind === 'correction' ? { changed } : {}) };
  };
  const corrections = count('correction'), inputs = count('input');
  if (corrections.planned) lines.push({ what: 'Corrections received', ...corrections });
  if (inputs.planned) lines.push({ what: 'New inputs received', ...inputs });
  // A project arm: what it did with its corrections, counted over its learners' chats.
  const project = plan.arms.find((a: any) => a.name === arm)?.project as Project | undefined;
  const chats = (t?.learners ?? []).flatMap(l => l.events.filter(e => e.kind === 'correction' && e.received && e.did)).map(e => e.did!);
  if (project && chats.length) {
    lines.push({ what: 'Corrections after which it saved something in the project or memory', received: chats.filter(keptSomething).length, planned: chats.length, missing: [] });
    if (project.plugins.includes('method')) {
      lines.push({ what: 'Corrections after which it built or changed a Method', received: chats.filter(d => d.methods_built.length + d.methods_changed.length > 0).length, planned: chats.length, missing: [] });
      lines.push({ what: 'Corrections it gave to method judge', received: chats.filter(d => d.judged.length > 0).length, planned: chats.length, missing: [] });
      lines.push({ what: 'Corrections that Method found conflict with an earlier correction (left unchanged)', received: chats.filter(d => d.fix_outcomes?.includes('conflict')).length, planned: chats.length, missing: [] });
    }
  }
  const list = (t?.learners ?? []).flatMap(l => l.events.filter(e => e.kind === 'correction').map(e => {
    const event = plan.events.find((x: any) => x.index === e.index);
    return { index: e.index, input: e.input, text: short(e.text ?? event?.text ?? '', 2000), outcome: e.outcome, received: e.received, changed: e.received && changedAgent(e.outcome), learner: l.learner + 1, ...(e.reason ? { reason: short(e.reason, 500) } : {}),
      ...(e.change ? { change: { ...(e.change.summary ? { summary: short(e.change.summary, 500) } : {}), diff: short(e.change.diff, CHANGE_DIFF_CHARS) } } : {}) };
  }));
  return { models: [...new Set(own.flatMap(r => r.models ?? []))].map(modelName).slice(0, 10), lines, corrections: list, details };
}
/** The outcomes that the account shows; a correction that ended otherwise is named in its line's missing. */
const accountOutcomes = new Set<CorrectionOutcome>(['fixed', 'no_change_needed', 'no_fix_found', 'could_not_test', 'edited', 'not_edited', 'was_right', 'no_feedback']);
/** The most of one change's diff that the page shows; the file of the learner's record keeps it whole. */
const CHANGE_DIFF_CHARS = 2000;
/** What each arm received, as the account takes it: each correction with {index, input, text, outcome, learner, change?}. */
function accountReceived(received: Record<string, ReturnType<typeof receivedOf>>) {
  return Object.fromEntries(Object.entries(received).map(([arm, r]) => [arm, { models: r.models, lines: r.lines.map(l => ({ ...l, missing: l.missing.map(m => m.slice(0, 500)) })),
    corrections: r.corrections.filter(c => accountOutcomes.has(c.outcome) && c.text).map(c => ({ index: c.index, input: c.input, text: c.text, outcome: c.outcome, learner: c.learner, ...(c.change ? { change: c.change } : {}) })) }]));
}
/** The received record as lines of text: "Model: … · Inputs run: 2 of 2 · Corrections received: 5 of 5 (3 fixed, …)", then what is missing. */
function receivedText(received: ReturnType<typeof receivedOf>) {
  const tally = (list: typeof received.corrections) => {
    const counts = new Map<string, number>();
    for (const c of list) counts.set(c.outcome, (counts.get(c.outcome) ?? 0) + 1);
    return [...counts].map(([outcome, n]) => `${n} ${outcomeWords[outcome as CorrectionOutcome]}`).join(', ');
  };
  return [...(received.models.length ? [`Model: ${received.models.join(', ')}.`] : []),
    ...received.lines.map(l => `${l.what}: ${l.received} of ${l.planned}${l.what === 'Corrections received' && received.corrections.length ? ` (${tally(received.corrections)})` : ''}.${l.changed !== undefined ? ` Changed the agent: ${l.changed}.` : ''}`),
    ...received.details.map(m => `Missing: ${m.charAt(0).toLowerCase()}${m.slice(1)}`)].join(' ');
}

/**
 * Usage per correction for each arm: each learner's usage for its received corrections (its training runs and its
 * fixes or edits), divided by their number, then the mean over the learners. Tokens when every correction of every
 * arm reports them, else minutes.
 */
export function usagePerCorrection(plan: Plan, treated: ArmTreatment[] | null) {
  const all = (treated ?? []).flatMap(t => t.learners.flatMap(l => l.events.filter(e => e.kind === 'correction' && e.received)));
  if (!all.length) return null;
  const unit: 'tokens' | 'minutes' = all.every(e => typeof e.tokens === 'number') ? 'tokens' : 'minutes';
  const values: Record<string, { value: number | null; n: number; per_learner: Array<number | null> }> = {};
  for (const t of treated ?? []) {
    const per = t.learners.map(l => {
      const own = l.events.filter(e => e.kind === 'correction' && e.received);
      if (!own.length) return null;
      const sum = own.reduce((s, e) => s + (unit === 'tokens' ? e.tokens! : e.duration_ms / 60_000), 0);
      return Number((sum / own.length).toFixed(unit === 'tokens' ? 0 : 2));
    });
    const known = per.filter((v): v is number => v !== null);
    values[t.arm] = { value: known.length ? Number((known.reduce((a, b) => a + b, 0) / known.length).toFixed(unit === 'tokens' ? 0 : 2)) : null, n: known.length, per_learner: per };
  }
  return { measure: 'Usage per correction', unit, higher_is_better: false, by: 'method' as const, values };
}

// ---------------------------------------------------------------------------------------------------------------
// The cells

/** The key of a run cell: its content (the arm as it was at that point, the input, the learner and the checkpoint, and how it runs). */
const runKey = (c: { arm: string; hash: string; input: { hash: string; deliverable?: string | null }; repeat: number; checkpoint: number | null; web: boolean; feedback?: string | null }) =>
  sha({ arm: c.arm, hash: c.hash, input: c.input.hash, repeat: c.repeat, checkpoint: c.checkpoint, ...(c.web ? { web: true } : {}), ...(c.input.deliverable ? { deliverable: c.input.deliverable } : {}), ...(c.feedback ? { feedback: c.feedback } : {}) });
/** The version of the judge: a new judge grades every run again. */
const JUDGE_VERSION = 'session-judge/1';
/** The grader: every measure, as the comparison defines it, and the judge. A changed measure is a new grader, and every run is graded again. */
export const graderVersion = (plan: Plan) => sha({ judge: JUDGE_VERSION, model: plan.judge?.model ?? null, ...(plan.judge?.agent === 'codex' ? { agent: 'codex' } : {}), measures: plan.measures.map((m: any) => ({ name: m.name, code: m.code?.hash ?? null, rubric: m.rubric ?? null, checklist: m.checklist ?? null, covered: m.covered ?? null, person: m.person ?? null })) }).slice(0, 16);
/**
 * The keys of the grade cells of these runs, by run key. A measure may read other runs of the same arm (a regression
 * measure reads the earlier checkpoints), so a grade key holds the hash of each run of that arm and learner up to and
 * including the run's checkpoint, as it finished. When one of those runs again, every grade that could read it grades again.
 */
function gradeKeys(plan: Plan, list: Array<{ key: string; arm: string; checkpoint: number | null; repeat?: number; input: string | { id: string } }>) {
  const finished = new Map(list.map(c => { try { return [c.key, sha(readFileSync(recordFile(plan.folder, c.key)))]; } catch { return [c.key, null]; } }));
  const grader = graderVersion(plan);
  return new Map(list.map(c => {
    const reads = list.filter(o => o.arm === c.arm && (o.checkpoint ?? 0) <= (c.checkpoint ?? 0)).map(o => [o.key, finished.get(o.key)]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const input = typeof c.input === 'string' ? c.input : c.input.id;
    return [c.key, sha({ target: c.key, grader, expected: sha(plan.expected[input] ?? null), reads, ...(plan.feedback_hash ? { feedback: plan.feedback_hash } : {}) })];
  }));
}

/**
 * The folders that an arm works on for an input, by files connection: the arm's own (for a plain arm, those of the
 * Method arms), with each folder of the input's own folder in place of the one of its name. Both kinds of arm get the
 * same folders for an input, and nothing of another input's folder: in a cell and in a training run on a teaching input.
 */
export function cellFolders(arm: any, input: { room: string | null }): Record<string, string> {
  const own = input.room ? Object.fromEntries(readdirSync(input.room, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => [e.name, join(input.room!, e.name)])) : {};
  return { ...arm.folders, ...own };
}

/**
 * The cells of a stage. Full: every arm × checkpoint × learner × input. Trial: each arm at the start (checkpoint 0, or
 * the arm itself without a treatment) on every checking input, with NOISE_LEARNERS learners: the start values. The
 * full run reuses them.
 */
function cells(plan: Plan, treated: ArmTreatment[] | null, stage: 'trial' | 'full'): Cell[] {
  const start = plan.checkpoints ? 0 : null;
  const checkpoints: Array<number | null> = stage === 'trial' ? [start] : plan.checkpoints ?? [null];
  const inputs = plan.inputs;
  const learners = stage === 'trial' ? NOISE_LEARNERS : plan.learners;
  const out: Cell[] = [];
  for (const arm of plan.arms) for (const checkpoint of checkpoints) for (let learner = 0; learner < learners; learner++) {
    const own = treated?.find(t => t.arm === arm.name)?.learners[learner];
    const snapshot: Snapshot | undefined = checkpoint === null ? (arm.project ? { copy: { dir: arm.project.start, cache: null, memory: null }, probe: null, hash: arm.hash } : arm.plain ? { plain: arm.plain, hash: arm.hash } : { dir: arm.dir, file: arm.file, hash: arm.hash }) : own?.snapshots[checkpoint];
    if (!snapshot) continue;
    for (const input of inputs) {
      const cell = { implementation: plan.implementation, folder: plan.folder, arm: arm.name, ...snapshot, ...(arm.plain || arm.project ? { method: arm.method } : {}), ...(arm.project ? { project: arm.project } : {}), folders: cellFolders(arm, input), cache_dir: (snapshot as any).cache_dir ?? arm.cache_dir, web: plan.web, ...(plan.feedback_hash ? { feedback: plan.feedback_hash } : {}), input, repeat: learner, checkpoint,
        trial: learner < NOISE_LEARNERS && checkpoint === start, treatment_note: treatmentNote(plan, arm, checkpoint, own) };
      out.push({ key: runKey(cell), ...cell });
    }
  }
  return out;
}

/** A finished cell, kept in the comparison folder by its key, so that a later run or version reuses it. */
const recordFile = (folder: string, key: string) => join(folder, 'cells', `${key}.json`);
const readRecord = (folder: string, key: string) => { try { return JSON.parse(readFileSync(recordFile(folder, key), 'utf8')); } catch { return null; } };
const writeRecord = (folder: string, key: string, value: unknown) => { mkdirSync(join(folder, 'cells'), { recursive: true, mode: 0o700 }); writePrivateJson(recordFile(folder, key), value); };
/**
 * Where a run cell's run is saved: the account whose workspace has it, its run ID there, and whether its content stays
 * on this computer. It is kept beside the cell's record, not in it: the grade keys read the record as the run finished,
 * so saving a run again (to the comparison's workspace) grades nothing again.
 */
type SavedRun = { account: string | null; run_id: string; device: boolean };
const savedFile = (folder: string, key: string) => join(folder, 'cells', `${key}.saved.json`);
const readSaved = (folder: string, key: string): SavedRun | null => { try { return JSON.parse(readFileSync(savedFile(folder, key), 'utf8')); } catch { return null; } };
/** The run of a run cell as the comparison's workspace has it; null when that workspace does not have it yet. */
function savedHere(folder: string, key: string) {
  const account = readAccount(folder), saved = readSaved(folder, key);
  return account && saved && saved.account === (account.account ?? null) ? saved : null;
}

/** The account's plan of cells: each run cell and the grade cell of each. */
function plannedCells(plan: Plan, list: Cell[]): PlannedCell[] {
  const grader = graderVersion(plan), keys = gradeKeys(plan, list);
  return list.flatMap(c => {
    const run = { key: c.key, kind: 'run' as const, arm: c.arm, input: c.input.id, checkpoint: c.checkpoint, repeat: c.repeat, trial: c.trial };
    return [run, { ...run, key: keys.get(c.key)!, kind: 'grade' as const, target: c.key, grader_version: grader }];
  });
}
/**
 * Send the plan of these cells to the account and split them: the cells to run, and the finished ones that this
 * computer keeps (a cell that an earlier run or version finished runs once). A finished cell that the account lacks is
 * linked again.
 */
async function split(plan: Plan, list: Cell[], all: Cell[]) {
  // A finished run that the comparison's workspace does not have (it could not be saved when it ran, or it was saved
  // to another workspace) is saved there now, before the plan goes up: the run's grade links only to a saved run.
  if (readAccount(plan.folder)) for (const cell of list) {
    const record = readRecord(plan.folder, cell.key);
    if (record && !savedHere(plan.folder, cell.key)) await saveFinishedRun(cell, record);
  }
  const missing = await sendPlan(plan.folder, plannedCells(plan, all));
  const run: Cell[] = [], done: any[] = [];
  for (const cell of list) {
    const record = readRecord(plan.folder, cell.key);
    if (!record) { run.push(cell); continue; }
    done.push(record);
  }
  await linkMissing(plan.folder, done, missing);
  return { run, done };
}
/**
 * Link each finished run that the account lacks (missing, from the plan's answer). Each stage that sends the plan does
 * this, so a run whose link failed while the comparison ran (no connection, or the run was not saved yet) reaches the
 * page at the next stage, not only at the end.
 */
async function linkMissing(folder: string, runs: any[], missing: Set<string> | null) {
  if (missing) for (const run of runs) if (missing.has(run.key)) await linkRun(folder, run);
}

/**
 * The models that a run used, from its record: what Claude Code said it ran on, the model that a Codex or hosted model
 * step named, or Codex's default model when the step named none (Codex does not report its name).
 */
function modelsOfRun(runDir: string) {
  const found = new Set<string>();
  let events: any[] = [];
  try { events = readFileSync(join(runDir, 'events.jsonl'), 'utf8').split('\n').flatMap(line => { try { return line ? [JSON.parse(line)] : []; } catch { return []; } }); } catch { return []; }
  for (const e of events) {
    if (e.event === 'agent.ready' && e.model) found.add(e.model);
    if (e.event === 'model.used' && e.backend !== 'claude') found.add(e.model ?? (e.backend === 'codex' ? 'Codex\'s default model' : e.backend));
  }
  // A Claude Code step that stopped before it started names the model it asked for.
  if (!events.some(e => e.event === 'agent.ready')) for (const e of events) if (e.event === 'model.used' && e.backend === 'claude') found.add(e.model ?? 'Claude Code\'s default model');
  return [...found];
}

/**
 * Save the run of a cell in the account: the version of its Method, and the run's records as it runs. A learner's frozen
 * copy at a checkpoint (frozen) saves a version of the learner's Method without becoming its home, so the learner's own
 * copy, which takes the later corrections, stays the home.
 */
async function cellSync(folder: string, file: string, frozen: boolean) {
  const account = readAccount(folder);
  if (!account) return null;
  try {
    const { clientOf } = await import('./compare-account.js');
    const { MethodSync } = await import('./method-sync.js');
    const client = clientOf(account);
    const { version, outbox } = await saveInAccount(client, account.account, file, !frozen);
    const save = (runDir: string, runId?: string) => new MethodSync(client, runDir, version.method_id, version.version_id, runId, readDocument(file).run_data === 'device', outbox);
    return Object.assign(save, { account: account.account ?? null });
  } catch (error) {
    process.stderr.write(`This run is not saved to your Method account: ${(error as Error).message}\n`);
    return null;
  }
}

/**
 * Save the version of a comparison's Method file in the comparison's workspace, now. A Method ID belongs to one
 * workspace: when another workspace has this file's ID (it was saved while another account was current), the file gets
 * the ID that this workspace uses for it, made from the old ID and the account, so every copy of the file and every
 * process that saves it at the same time gets the same one. It is saved again with it.
 */
export async function saveInAccount(client: import('./method-client.js').MethodClient, account: string | undefined, file: string, home: boolean) {
  const { Outbox } = await import('./outbox.js');
  const { prepareVersion } = await import('./versions.js');
  // The refusal that gives the file its new ID is not news for the person; every other refusal is said.
  let outbox = new Outbox(client, { write: line => { if (!/belongs to another account/.test(line)) process.stderr.write(`${line}\n`); } });
  let version = await prepareVersion(client, outbox, file, 'Saved by a comparison.', { home });
  if (!version.unchanged && !await outbox.whenSaved(version.version_id) && /belongs to another account/.test(outbox.failure(version.version_id) ?? '')) {
    writeMethodId(file, accountMethodId(version.method_id, account));
    outbox = new Outbox(client);
    version = await prepareVersion(client, outbox, file, 'Saved by a comparison.', { home });
  }
  return { version, outbox };
}
/** The Method ID that an account uses for a comparison's Method file whose ID another workspace has. */
export const accountMethodId = (id: string, account: string | undefined) => `wf_${sha(`${id}\n${account ?? ''}`).slice(0, 32)}`;

/**
 * Save a finished run of a cell to the comparison's workspace from its run folder, as its cell would have when it ran,
 * under the same run ID, and note where it is saved. A run that an earlier save linked to another Method (in another
 * workspace) is linked to the cell's Method now.
 */
async function saveFinishedRun(cell: Cell, record: any) {
  const file = cell.plain || cell.project ? cell.method! : join(cell.dir!, cell.file!);
  try {
    const syncFor = await cellSync(cell.folder, file, !cell.plain && !cell.project && cell.checkpoint !== null);
    if (!syncFor) return;
    const syncFile = join(record.run_dir, 'method-sync.json');
    let runId: string | undefined;
    try { runId = JSON.parse(readFileSync(syncFile, 'utf8')).id; } catch { /* never linked */ }
    let sync;
    try { sync = syncFor(record.run_dir, runId); }
    catch { removeTree(syncFile); sync = syncFor(record.run_dir, runId); }
    await sync.start(readDocument(file), (cell.project ? { request: record.request } : cell.plain ? { instructions: cell.plain.instructions, task: taskPrompt(cell.input.value, cell.input.deliverable) } : cell.input.value) as any, {}, false);
    if (await sync.finish() !== 'saved') return;
    const saved: SavedRun = { account: syncFor.account, run_id: JSON.parse(readFileSync(syncFile, 'utf8')).id, device: sync.device };
    writePrivateJson(savedFile(cell.folder, cell.key), saved);
  } catch (error) {
    process.stderr.write(`This run is not saved to your Method account: ${(error as Error).message}\n`);
  }
}

/**
 * Run one cell: one learner of the arm on one input, with nothing reused, in its own folder. A Method arm runs with its
 * learner's cache in a clean room (armRoom) on its own copy of its bound folders, which the cell keeps in its folder. A
 * plain arm runs as one session, which makes its own clean room, in a copy of its room. Both hand in the deliverable
 * file, which the cell reads; without a deliverable a Method arm's output is its result. Both write the same run
 * records, with a transcript of each agent attempt; the run is saved in the account and linked to its cell.
 */
/** The model that a project chat ran on, as its agent named it (Claude Code in its start event, Codex in its saved chat). */
const chatModels = (result: any): string[] => { try { const model = JSON.parse(result.result).model; return typeof model === 'string' ? [model] : []; } catch { return []; } };
async function runCell(cell: Cell) {
  process.env.METHOD_CACHE_DIR = cell.cache_dir;
  const runDir = join(cell.folder, 'runs', cell.arm, cell.key.slice(0, 16));
  removeTree(runDir);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const { runMethod } = await import('@withmethod/runtime/runner.js');
  const started = Date.now();
  const file = cell.plain || cell.project ? cell.method! : join(cell.dir!, cell.file!);
  // A Method cell at a checkpoint runs the learner's frozen copy (after-N); without a treatment it runs the arm's own copy.
  const syncFor = await cellSync(cell.folder, file, !cell.plain && !cell.project && cell.checkpoint !== null);
  const sync = syncFor?.(join(runDir, 'run'));
  const hooks = {
    onStart: async ({ method, inputs }: any) => { await sync?.start(method, inputs, {}); },
    onEvent: async () => { sync?.snapshot(); },
  };
  let result: any, output: unknown = null, handedIn = true, request: string | null = null, did: Did | null = null, folders = cell.folders;
  try {
    if (cell.project) {
      // A new chat in a fresh copy of the project at its checkpoint (folders/project, so the judge finds what it read),
      // with the input's folders put in: measuring never changes the learner's project.
      const work = join(runDir, 'folders', 'project'), cache = join(runDir, 'cache'), memory = join(runDir, 'memory');
      copyTree(cell.copy!.dir, work); copyTree(cell.copy!.cache ?? join(runDir, 'no-cache'), cache); copyTree(cell.copy!.memory ?? join(runDir, 'no-memory'), memory);
      // Its Methods run as they were at the checkpoint, not as the learner saved them later.
      ownMethodIds(work);
      placeInput(work, cell.input, cell.input.deliverable);
      folders = { project: work };
      request = JSON.stringify({ project: work, memory, deliverable: cell.input.deliverable, settings: chatSettings(cell.project, cache, cell.folder),
        message: projectMessage(cell.project, cell.input.value, cell.checkpoint === null || cell.checkpoint === 0) });
      await sync?.start(readDocument(file), { request } as any, {}, false);
      result = await runMethod(file, { allow_local_processes: true, runtimes: { node: { command: process.execPath, version: process.version } } } as any, {
        runDir: join(runDir, 'run'), inputs: { request }, fresh: true, processPath: [cliBin(), dirname(process.execPath), process.env.PATH ?? ''].join(':'), ...hooks } as any);
      try { did = JSON.parse(result.result).did ?? null; } catch { /* the chat did not finish */ }
      output = handedInFile(work, cell.input.deliverable);
      handedIn = output !== null;
    } else if (cell.plain) {
      // The session's room: a copy of each of the cell's folders, by its name. The session works on its own copy of it.
      result = await runSession(file, join(runDir, 'run'), cell.folders, { instructions: cell.plain.instructions, task: taskPrompt(cell.input.value, cell.input.deliverable) },
        { before: async (inputs: any) => { await sync?.start(readDocument(file), inputs, {}, false); }, ...hooks });
      output = cell.input.deliverable ? sessionFile(join(runDir, 'run'), result.result, cell.input.deliverable) : null;
      handedIn = output !== null;
    } else {
      const { preparedConfig } = await import('./quality.js');
      const { resolveSecrets } = await import('./secrets.js');
      const prepared = await preparedConfig(file, {});
      const secrets = resolveSecrets(Object.keys(readDocument(file).secrets ?? {}));
      await sync?.start(readDocument(file), cell.input.value as any, {}, false);
      const room = await armRoom(file, cell.cache_dir, false, cell.folders, cell.web);
      // The cell's process runs the arm in the room: its agent steps and scripts get the room's environment.
      const outside = { ...process.env };
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, room.env);
      try {
        result = await runMethod(file, { ...prepared.config, web: cell.web, environment: { ...prepared.config.environment, ...room.folders } }, {
          runDir: join(runDir, 'run'), inputs: cell.input.value as any, fresh: true, processPath: prepared.processPath, prepareBundle: prepared.prepareBundle,
          secrets, ...(prepared.hostedModels ? { hostedModels: prepared.hostedModels } : {}), ...(prepared.classification ? { classification: prepared.classification } : {}), ...hooks });
      } finally {
        for (const key of Object.keys(process.env)) delete process.env[key];
        Object.assign(process.env, outside);
        // The cell keeps what the arm left in its folders, for the measures.
        for (const [envName, copy] of Object.entries(room.folders as Record<string, string>)) cpSync(copy, join(runDir, 'environment', envName), { recursive: true, verbatimSymlinks: true });
        await room.remove();
      }
      if (cell.input.deliverable) {
        try { output = readFileSync(join(runDir, 'environment', cell.input.deliverable), 'utf8'); } catch { output = null; handedIn = false; }
      } else output = result.result ?? null;
    }
  } finally {
    // Saved: the comparison's workspace has the run. Otherwise the next run of the comparison saves it.
    if (await sync?.finish() === 'saved') writePrivateJson(savedFile(cell.folder, cell.key), { account: syncFor!.account, run_id: JSON.parse(readFileSync(join(runDir, 'run', 'method-sync.json'), 'utf8')).id, device: sync!.device } satisfies SavedRun);
  }
  if (!['completed', 'unconfirmed'].includes(result.status))
    throw Error(`The arm ${cell.arm} ${result.status === 'needs_input' ? 'asked a question' : 'failed'} on the input ${cell.input.id} (learner ${cell.repeat + 1}${pointLabel(cell.checkpoint)}): ${result.failure?.headline ?? result.status}. Its run folder: ${join(runDir, 'run')}. Fix the cause and run the comparison again; finished runs are reused.`);
  const transcript = writeTranscripts(join(runDir, 'run', 'artifacts'), runDir);
  let runId: string | null = null;
  try { runId = JSON.parse(readFileSync(join(runDir, 'run', 'method-sync.json'), 'utf8')).id; } catch { /* not saved in the account */ }
  const record = { key: cell.key, arm: cell.arm, input: cell.input.id, repeat: cell.repeat, checkpoint: cell.checkpoint, trial: cell.trial, result: output, deliverable: cell.input.deliverable, handed_in: handedIn,
    folders, run_dir: join(runDir, 'run'), artifacts: join(runDir, 'run', 'artifacts'), transcript: transcript?.markdown ?? null, transcript_jsonl: transcript?.jsonl ?? null,
    ...(cell.project ? { request, did, probe: cell.probe ?? null } : {}),
    treatment_note: cell.treatment_note, models: cell.project ? chatModels(result) : modelsOfRun(join(runDir, 'run')), run_id: runId, device: sync?.device ?? false,
    duration_ms: Date.now() - started, cost_usd: typeof result.usage?.cost_usd === 'number' ? result.usage.cost_usd : null };
  writeRecord(cell.folder, cell.key, record);
  await linkRun(cell.folder, record);
  return record;
}

/**
 * Link a run cell to its saved run. Its transcript and treatment go to the account only when the run's content is kept
 * there; otherwise the local Method server shows them to the dashboard, from this computer.
 */
async function linkRun(folder: string, record: any) {
  const account = readAccount(folder), saved = savedHere(folder, record.key);
  // A run that the comparison's workspace does not have yet links when the next run of the comparison saves it.
  if (!account || !saved) return;
  if (saved.device) {
    registerLocalRun(account.cache_dir, saved.run_id, account.server, entry => ({ ...entry, treatment_note: record.treatment_note, transcript: record.transcript_jsonl }));
    await ensureLocalServer(account.cache_dir);
    await linkCells(folder, [{ key: record.key, run_id: saved.run_id }]);
    return;
  }
  const transcript = record.transcript_jsonl ? await uploadText(folder, readFileSync(record.transcript_jsonl, 'utf8')) : null;
  const text = resultText(record.result), result = text === null ? null : await uploadText(folder, text);
  await linkCells(folder, [{ key: record.key, run_id: saved.run_id, ...(transcript ? { transcript } : {}), ...(result ? { result } : {}), ...(record.treatment_note ? { treatment_note: record.treatment_note } : {}) }]);
}
/** A run's final result as the page shows it at the top of the run: text as it is, anything else as JSON with spaces added. Null without a result. */
export function resultText(result: unknown): string | null {
  if (result === null || result === undefined) return null;
  const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
  return text.trim() ? text.slice(0, 1_000_000) : null;
}

/** Every agent attempt of a run, oldest first, as one transcript: entries numbered again from 0 across the attempts. */
function runTranscript(artifacts: string) {
  const attempts = ['claude', 'codex', 'session', 'model'].flatMap(kind => {
    try { return readdirSync(join(artifacts, kind)).filter(name => name.startsWith('attempt-')).map(name => join(artifacts, kind, name)); } catch { return []; }
  }).filter(dir => existsSync(join(dir, 'transcript.jsonl'))).sort((a, b) => statSync(join(a, 'transcript.jsonl')).mtimeMs - statSync(join(b, 'transcript.jsonl')).mtimeMs);
  const entries: any[] = [], parts: Array<{ dir: string; from: number }> = [];
  for (const dir of attempts) {
    const offset = entries.length;
    parts.push({ dir, from: offset });
    for (const line of readFileSync(join(dir, 'transcript.jsonl'), 'utf8').split('\n').filter(Boolean)) {
      const e = JSON.parse(line);
      entries.push({ ...e, i: e.i + offset, ...(e.parent !== undefined ? { parent: e.parent + offset } : {}) });
    }
  }
  return { entries, parts };
}

/**
 * The run's transcript: transcript.jsonl (every attempt, numbered from 0; the dashboard shows it and a verdict names its
 * line) and transcript.md, a readable copy in which a long tool result is cut at 2,000 characters. Null when the run had
 * no agent attempt.
 */
function writeTranscripts(artifacts: string, target: string) {
  const { entries, parts } = runTranscript(artifacts);
  if (!entries.length) return null;
  const jsonl = join(target, 'transcript.jsonl'), markdown = join(target, 'transcript.md');
  writeFileSync(jsonl, entries.map(e => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
  const who: Record<string, string> = { user: 'You', assistant: 'Agent', tool: 'Tool', system: 'Method' };
  const cut = (text: string) => text.length > 2000 ? `${text.slice(0, 2000)}\n[... ${text.length - 2000} more characters in transcript.jsonl]` : text;
  const lines: string[] = [];
  for (const [n, part] of parts.entries()) {
    lines.push(`## ${part.dir.slice(artifacts.length + 1)}`, `Full record: ${join(part.dir, 'transcript.jsonl')}`, '');
    for (const e of entries.slice(part.from, parts[n + 1]?.from ?? entries.length)) {
      const label = [e.kind, e.tool, e.path].filter(Boolean).join(' · ');
      lines.push(`**${who[e.role] ?? e.role}** (${label}${e.inferred ? ', inferred' : ''})`, '', e.role === 'tool' ? cut(e.text) : e.text, '');
    }
  }
  writeFileSync(markdown, lines.join('\n'), { mode: 0o600 });
  return { jsonl, markdown };
}

// ---------------------------------------------------------------------------------------------------------------
// The trial: what each arm received, and the noise at the start

/**
 * The noise at the start (checkpoint 0, or the arms themselves without a treatment): the difference between the mean
 * main measure of two learners of the same arm on every checking input. It is shown and does not stop anything: the
 * noise that decides is the spread between learners at the point that decides (learnerSpread). With a main measure
 * that scores only the items that corrections cover, no item is covered at the start, so the start is measured on all
 * items of the same checklist. A main measure that a person marks has no start value (spread null).
 */
export function noiseCheck(plan: Plan, grades: any[]) {
  const main = plan.measures.find((m: any) => m.main);
  const margin = plan.rule.margin;
  if (main.person !== undefined) return { spread: null, margin, measure: main.name, by_arm: {} as Record<string, number | null>, start: {} as Record<string, Array<number | null>> };
  const start = plan.checkpoints ? 0 : null;
  const inputs: string[] = plan.inputs.map((i: any) => i.id);
  const scoreOf = (g: any) => { const v = g.scores?.[main.name]; return typeof v === 'number' ? v : typeof g.noise_scores?.[main.name] === 'number' ? g.noise_scores[main.name] : null; };
  const by_arm: Record<string, number | null> = {}, starts: Record<string, Array<number | null>> = {};
  for (const arm of plan.arms) {
    const means = Array.from({ length: NOISE_LEARNERS }, (_, learner) =>
      inputs.map(input => grades.find(g => g.arm === arm.name && g.checkpoint === start && g.repeat === learner && g.input === input)).map(g => g ? scoreOf(g) : null));
    // Only the inputs that every learner has a number for.
    const both = inputs.map((_, i) => means.every(list => list[i] !== null && list[i] !== undefined));
    const meanOf = (list: Array<number | null>) => { const values = list.filter((_, i) => both[i]) as number[]; return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null; };
    const learnerMeans = means.map(meanOf);
    starts[arm.name] = learnerMeans.map(m => m === null ? null : Number(m.toFixed(4)));
    by_arm[arm.name] = learnerMeans.some(m => m === null) ? null : Number((Math.max(...learnerMeans as number[]) - Math.min(...learnerMeans as number[])).toFixed(4));
  }
  const known = Object.values(by_arm).filter((v): v is number => v !== null);
  return { spread: known.length ? Math.max(...known) : null, margin, measure: main.name, by_arm, start: starts };
}

/**
 * The spread between the learners of each arm at a point: each learner's mean main measure over the inputs, and the
 * largest difference between two learners of the same arm. A lead that is not larger than this spread could come from
 * which copies happened to learn what, so the decision says "can't tell yet". Null for an arm with fewer than 2
 * learners with a number; spread is null unless every arm has one.
 */
export function learnerSpread(plan: Plan, grades: any[], at: number | null, measure: string) {
  const by_arm: Record<string, number | null> = {};
  for (const arm of plan.arms) {
    const means: number[] = [];
    for (let learner = 0; learner < plan.learners; learner++) {
      const values = grades.filter(g => g.arm === arm.name && g.checkpoint === at && g.repeat === learner).map(g => g.scores?.[measure]).filter((v): v is number => typeof v === 'number');
      if (values.length) means.push(values.reduce((a, b) => a + b, 0) / values.length);
    }
    by_arm[arm.name] = means.length >= 2 ? Number((Math.max(...means) - Math.min(...means)).toFixed(4)) : null;
  }
  // Every arm needs two copies with a number: a lead over an arm whose copies cannot be compared says nothing.
  const values = Object.values(by_arm);
  return { spread: values.length && values.every(v => v !== null) ? Math.max(...values as number[]) : null, by_arm };
}

/**
 * The too easy check: when every arm's start value on the main measure (the mean of its learners' values at the start)
 * is above 1 − margin, no arm can lead by the margin, and the trial stops before approval. For a main measure whose
 * values are shares from 0 to 1: a rubric or a checklist, or a code measure whose start values all lie from 0 to 1.
 * Null when an arm has no start value, or a value is outside 0 to 1. sentence: what the page and the error say.
 */
export function tooEasyCheck(plan: Plan, noise: ReturnType<typeof noiseCheck>) {
  const main = plan.measures.find((m: any) => m.main);
  if (main.person !== undefined) return null;
  const start: Record<string, number> = {};
  for (const arm of plan.arms) {
    const values = (noise.start[arm.name] ?? []).filter((v): v is number => typeof v === 'number');
    if (!values.length || values.some(v => v < 0 || v > 1)) return null;
    start[arm.name] = Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(4));
  }
  const margin = plan.rule.margin, passes = !Object.values(start).every(v => v > 1 - margin + 1e-9);
  const values = plan.arms.map((arm: any) => `${fixed(start[arm.name]!)} (${labelOf(plan, arm.name)})`);
  const when = plan.events.some((e: any) => e.kind === 'correction') ? ' before any correction' : plan.checkpoints ? ' at the start' : '';
  const sentence = `This test is too easy to show a difference: ${plan.arms.length === 2 ? 'both agents' : `all ${plan.arms.length} agents`} already score ${values.slice(0, -1).join(', ')} and ${values.at(-1)}${when}, and the rule needs a lead of ${margin}.`;
  return { start, margin, passes, sentence };
}

/** The summary of the trial for the approval question, or an error that names what an arm did not receive, the noise, or a test that is too easy. */
async function trialCheck(plan: Plan, runs: any[], grades: any[], treated: ArmTreatment[] | null) {
  const lines: string[] = [], short: string[] = [];
  const trialInputs = plan.inputs.length;
  const received: Record<string, ReturnType<typeof receivedOf>> = {};
  for (const arm of plan.arms) {
    const t = treated?.find(x => x.arm === arm.name);
    received[arm.name] = receivedOf(arm.name, runs, trialInputs * NOISE_LEARNERS, t, plan);
    const line = `${labelOf(plan, arm.name)}: ${receivedText(received[arm.name]!)}`;
    lines.push(line);
    if (runs.filter(r => r.arm === arm.name).length < trialInputs * NOISE_LEARNERS || (t && t.learners.some(l => l.missing.length))) short.push(line);
  }
  const noise = noiseCheck(plan, grades), easy = tooEasyCheck(plan, noise);
  const usage = usagePerCorrection(plan, treated);
  const estimate = fullRunEstimate(plan, runs, treated);
  const examples = trialExamples(plan, runs, grades, treated);
  await sendStage(plan.folder, { stage: 'trial', trial: { inputs: trialInputs, received: accountReceived(received), ...(examples.length ? { examples } : {}),
    ...(noise.spread !== null ? { noise: { spread: noise.spread, margin: noise.margin, start: noise.start } } : {}),
    ...(easy ? { too_easy: { start: easy.start, margin: easy.margin, passes: easy.passes } } : {}) },
    cost_estimate: { ...estimate.account, ...(usage ? { usage: { unit: usage.unit, values: Object.fromEntries(Object.entries(usage.values).map(([arm, v]) => [arm, v.value])) } } : {}) } });
  await sendRunLiteral(plan, { treated, runs, grades });
  if (short.length) throw Error(`The trial stopped: an arm did not receive everything.\n${short.join('\n')}\nFix the cause and run the comparison again; everything that was received is kept.`);
  const noiseText = noise.spread === null ? `Noise at the start: not measured (${plan.measures.find((m: any) => m.main).person !== undefined ? 'a person marks the main measure after the full run' : 'the trial runs have no number on the main measure'}).`
    : `Noise at the start: two learners of the same arm differ by up to ${fixed(noise.spread)} on ${noise.measure} (${Object.entries(noise.by_arm).map(([arm, v]) => `${labelOf(plan, arm)} ${v === null ? 'not measured' : fixed(v)}`).join(', ')}). The decision checks the spread between learners at the point that decides.`;
  if (easy && !easy.passes) throw Error(`The trial stopped. ${easy.sentence} Use harder inputs or a stricter measure, then run the comparison again.`);
  const usageText = usage ? [`Usage per correction (${usage.unit}): ${Object.entries(usage.values).map(([arm, v]) => `${labelOf(plan, arm)} ${v.value ?? 'not known'}`).join(', ')}.`] : [];
  return [`Trial of "${plan.question}"`, '', 'What each arm received:', ...lines.map(l => `  ${l}`), '', noiseText, ...usageText, '',
    'The trial runs (each folder holds the run\'s records; each transcript reads as a conversation):',
    ...runs.flatMap(r => [`  ${labelOf(plan, r.arm)}, learner ${r.repeat + 1}, input ${r.input}: ${r.run_dir}${r.handed_in === false ? ` (did not hand in ${r.deliverable})` : ''}`, ...(r.transcript ? [`    transcript: ${r.transcript}`] : [])]), '',
    estimate.text].join('\n');
}

/**
 * The full run, estimated from the trial and counted as the page counts it. runs: every graded run of the full run (each
 * arm, input, learner and checkpoint), of which reused are the trial's runs that count again. events: the treatment
 * events still to give over every arm and learner, each a training run and a fix or edit. The time: the treatment first,
 * every learner of every arm at the same time, one event at a time at its arm's mean time per event in the trial (its
 * training run and its fix or edit). A fix of an arm that learns with Method tests its change on each earlier correction
 * again, so its event k (counting from 0) takes the trial's time per event without those tests plus k times the arm's
 * mean time per trial run. Then the runs still to run, 4 at a time, at the trial's mean time per run. An arm
 * whose events all ended without being received has no time per event (null): a stopped fix says nothing about how
 * long a fix takes. Then the total time is not known: the text and the page give none (minutes leaves that arm out). The price is
 * known only when every trial run reported one and there are no events (a fix or an edit reports no price).
 */
/** An arm that learns from a correction with a Method fix: a Method arm, or a project with the Method plugin. */
const learnsWithMethod = (arm: any) => arm.project ? arm.project.plugins.includes('method') : !arm.plain;
export function fullRunEstimate(plan: Plan, runs: any[], treated: ArmTreatment[] | null) {
  const total = plan.arms.length * plan.inputs.length * plan.learners * (plan.checkpoints?.length ?? 1);
  // The trial's runs at the start count for the full run when the start is one of its points and the learner is one of its learners.
  const reused = Math.min(total, runs.filter(r => r.repeat < plan.learners && (!plan.checkpoints || plan.checkpoints.includes(0))).length);
  const left = total - reused;
  const perRun = runs.reduce((sum, r) => sum + (r.duration_ms ?? 0), 0) / Math.max(runs.length, 1);
  const arms = plan.arms.map((arm: any) => {
    const learners = treated?.find(t => t.arm === arm.name)?.learners ?? [];
    // A Method fix tests its change on every earlier correction again, so each event takes longer than the one before:
    // about one run of the arm longer for each earlier correction.
    const own = runs.filter(r => r.arm === arm.name);
    const growth = learnsWithMethod(arm) && own.length ? own.reduce((sum, r) => sum + (r.duration_ms ?? 0), 0) / own.length : 0;
    const before = (l: LearnerTreatment, e: EventRecord) => l.events.filter(x => x.index < e.index && x.kind === 'correction' && x.received).length;
    const finished = learners.flatMap(l => l.events.filter(e => e.received).map(e => Math.max(0, e.duration_ms - before(l, e) * growth)));
    const perEvent = finished.length ? finished.reduce((sum, ms) => sum + ms, 0) / finished.length : null;
    // Each learner of the full run gets every event that it has not received yet, in order.
    const given = Array.from({ length: plan.learners }, (_, l) => learners[l]?.events.filter(e => e.received).length ?? 0);
    const due = given.map(n => plan.events.length - n);
    const time = (from: number) => perEvent === null ? 0 : Array.from({ length: plan.events.length - from }, (_, i) => perEvent + (from + i) * growth).reduce((a, b) => a + b, 0);
    return { arm: arm.name, label: labelOf(plan, arm.name), events: due.reduce((a, b) => a + b, 0), perEvent, growth, longest: Math.max(0, ...given.map(time)) };
  });
  const events = arms.reduce((n: number, a: any) => n + a.events, 0);
  const minutes = Math.round((Math.max(0, ...arms.map((a: any) => a.longest)) + left * perRun / 4) / 60_000);
  const costs = runs.map(r => r.cost_usd);
  const usd = !events && runs.length && costs.every(c => typeof c === 'number') ? Number(((costs.reduce((a, b) => a + b, 0) / runs.length) * left).toFixed(2)) : null;
  const eventMinutes = Object.fromEntries(arms.map((a: any) => [a.arm, a.perEvent === null ? null : Number((a.perEvent / 60_000).toFixed(1))]));
  const unknown = events ? arms.filter((a: any) => a.events && a.perEvent === null).map((a: any) => a.label) : [];
  const perEventText = events ? `; per event ${arms.filter((a: any) => a.events).map((a: any) => `${a.label} ${a.perEvent === null ? 'not known yet, because none was received in the trial' : `about ${Math.round(a.perEvent / 1000)} s${a.growth ? `, and about ${Math.round(a.growth / 1000)} s more for each earlier correction, which its fix tests again` : ''}`}`).join(', ')}, the learners at the same time` : '';
  const text = !left && !events ? 'The full run: nothing more to run; the trial ran every cell.'
    : [`The full run: ${plural(total, 'graded run')} in all${reused ? ` (${reused} done in the trial)` : ''}${events ? `, and ${plural(events, 'treatment event')} to give over all learners, each a training run and a fix or edit` : ''}.`,
      unknown.length ? `Time: not known yet: about ${Math.round(perRun / 1000)} s per run, 4 at a time${perEventText}.`
        : `Time: ${minutes ? `about ${plural(minutes, 'minute')}` : 'under a minute'}: about ${Math.round(perRun / 1000)} s per run, 4 at a time${perEventText}.`,
      `Cost: ${usd !== null ? `about $${usd.toFixed(2)} at API prices` : events ? 'not known: a fix or an edit reports no price' : 'not known: the trial runs reported no price (a run on your own Claude Code or Codex subscription reports none)'}.`].join(' ');
  return { text, account: { minutes, runs: total, reused, events, ...(events ? { event_minutes: eventMinutes } : {}), usd } };
}
/**
 * The trial gives the first learner of each arm the first 2 events: enough to see what each arm received and what
 * changed it, and to time one, before the person approves. The full run gives the rest.
 */
export const TRIAL_EVENTS = 2;
const trialEvents = (plan: Plan) => Math.min(TRIAL_EVENTS, plan.events.length);
/** The person said go: keep it for this version of the file, and tell the account (this locks the file there). */
async function recordApproval(plan: Plan) {
  const digest = JSON.parse(readFileSync(join(plan.folder, 'spec.json'), 'utf8')).spec_digest;
  writePrivateJson(approvalFile(plan.folder), { spec_digest: digest, at: new Date().toISOString() });
  await sendStage(plan.folder, { stage: 'running' });
}

// ---------------------------------------------------------------------------------------------------------------
// Grades

/** The key of a person's mark: the measure's question and the output it marks. */
const markKey = (measure: any, run: any) => sha({ question: measure.person, output: run.result });
export const outputText = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2);
const words = (text: string) => text.replace(/^\s*\d+[.)]\s+/gm, ' ').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** Whether a quote is in a text: each passage of the quote, in order. A quote may join passages with an ellipsis. */
const quotedIn = (quote: string, text: string) => {
  const textWords = ` ${words(text)} `;
  let from = 0;
  for (const part of quote.split(/\.{3}|…/).map(words).filter(Boolean)) {
    const at = textWords.indexOf(` ${part} `, from);
    if (at < 0) return false;
    from = at + part.length + 1;
  }
  return true;
};
/**
 * The transcript line that a quote comes from: the last reply that holds its words, else the result, else any line.
 * Null for an empty quote, or one that no line holds.
 */
export function quoteLine(entries: any[], quote: string | null) {
  const wanted = quote ? quote.split(/\.{3}|…/).map(words).filter(Boolean) : [];
  if (!wanted.length) return null;
  const holds = (e: any) => { const text = ` ${words(e.text ?? '')} `; return wanted.every(part => text.includes(` ${part} `)); };
  const last = (test: (e: any) => boolean) => [...entries].reverse().find(e => test(e) && holds(e))?.i;
  return last(e => e.role === 'assistant' && e.kind === 'message') ?? last(e => e.kind === 'result') ?? last(() => true) ?? null;
}

/**
 * The sources that a run's agent read, as paths in its folders (CONNECTION/PATH): each file that the transcript shows it
 * read, found in the run's folders. Files that the agent wrote itself are left out.
 */
export function sourcesRead(entries: any[], folders: Record<string, string>) {
  const found = new Set<string>();
  for (const e of entries) {
    // A file read: Claude Code's Read (its call and its result), or a file that a Codex command read.
    if (typeof e.path !== 'string' || !(e.kind === 'file_read' || e.role === 'tool' && e.tool === 'Read')) continue;
    // In a room the path is ROOM/folders/CONNECTION/PATH (a Method arm) or ROOM/folders/room/CONNECTION/PATH (a plain
    // arm); a relative path is in the room itself.
    const at = e.path.lastIndexOf('/folders/');
    const rest = e.path.startsWith('/') ? (at < 0 ? null : e.path.slice(at + '/folders/'.length)) : e.path.replace(/^\.\//, '');
    if (rest === null) continue;
    for (const candidate of [rest, rest.replace(/^room\//, '')]) {
      const [envName, ...parts] = candidate.split('/');
      const dir = folders[envName!], rel = parts.join('/');
      if (dir && rel && existsSync(join(dir, rel)) && statSync(join(dir, rel)).isFile()) { found.add(`${envName}/${rel}`); break; }
    }
  }
  return [...found].sort();
}

/** What grading a run needs of the comparison: its folder, its judge, and the checklist of the run's input. */
type GradeContext = { folder: string; judge: { agent: string; model: string | null }; judge_method: string; checklist: ChecklistItem[] };
/** One judgment of one document: a verdict for each item. Tests replace judge. */
type Verdict = { id: string; verdict: 'met' | 'partly' | 'not_met'; quote: string; reason: string };
export const judging = {
  /**
   * The judge: one Claude Code session in a read-only room that holds the document, every folder the agent worked on
   * (sources/), the list of files the agent read (read-files.txt), the checklist and the expected answer. It reads every
   * source the agent read in full, with its own file tools, so no source is cut. One retry when its answer is not JSON.
   */
  async judge(request: { method: string; document: string; documentName: string; items: Array<{ id: string; text: string }>; expected: string | null; folders: Record<string, string>; read: string[]; work: string }): Promise<Verdict[]> {
    const room = join(request.work, 'room');
    removeTree(request.work);
    mkdirSync(join(room, 'document'), { recursive: true, mode: 0o700 });
    writeFileSync(join(room, 'document', request.documentName), request.document);
    writeFileSync(join(room, 'checklist.json'), JSON.stringify(request.items, null, 2));
    writeFileSync(join(room, 'read-files.txt'), request.read.length ? request.read.map(p => `sources/${p}`).join('\n') + '\n' : '(The agent read no source files.)\n');
    if (request.expected !== null) writeFileSync(join(room, 'expected-answer.md'), request.expected);
    for (const [envName, dir] of Object.entries(request.folders)) cpSync(dir, join(room, 'sources', envName), { recursive: true });
    const { runMethod } = await import('@withmethod/runtime/runner.js');
    let last = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const result: any = await runMethod(request.method, { allow_local_processes: true }, { runDir: join(request.work, `run-${attempt + 1}`), inputs: { room }, fresh: true });
      if (result.status !== 'completed') throw Error(`The judge did not finish: ${result.failure?.headline ?? result.status}.`);
      last = String(result.result?.final_text ?? '');
      const parsed = parseVerdicts(last, request.items);
      if (parsed) return parsed;
    }
    throw Error(`The judge did not answer with a verdict for each item: ${last.slice(0, 300)}`);
  },
};
/** The judge's verdicts from its answer, one per item, or null when the answer is not that. */
export function parseVerdicts(answer: string, items: Array<{ id: string }>): Verdict[] | null {
  const from = answer.indexOf('{'), to = answer.lastIndexOf('}');
  if (from < 0 || to < from) return null;
  let value: any;
  try { value = JSON.parse(answer.slice(from, to + 1)); } catch { return null; }
  const list: any[] = Array.isArray(value?.verdicts) ? value.verdicts : [];
  const out: Verdict[] = [];
  for (const item of items) {
    const v = list.find(x => x?.id === item.id);
    if (!v || !['met', 'partly', 'not_met'].includes(v.verdict)) return null;
    out.push({ id: item.id, verdict: v.verdict, quote: typeof v.quote === 'string' ? v.quote : '', reason: typeof v.reason === 'string' ? v.reason : '' });
  }
  return out;
}
const verdictScore = { met: 1, partly: 0.5, not_met: 0 } as const;

/**
 * Judge a run's document on a list of items, once per document, sources and items: the judgments are kept in the
 * comparison folder, so a measure that scores a part of the same checklist reads the same verdicts. A run that handed
 * in nothing meets no item. A quote that is not in the document makes its verdict not met.
 */
async function judged(run: any, context: GradeContext, items: Array<{ id: string; text: string }>, expected: unknown, entries: any[]) {
  if (run.result === null || run.result === undefined) return { verdicts: items.map(i => ({ id: i.id, verdict: 'not_met' as const, quote: '', reason: `The arm did not hand in ${run.deliverable ?? 'its output'}.` })), read: [] as string[] };
  const document = outputText(run.result);
  const folders: Record<string, string> = run.folders ?? {};
  const read = sourcesRead(entries, folders);
  const expectedText = expected === undefined || expected === null ? null : outputText(expected);
  const key = sha({ judge: JUDGE_VERSION, model: context.judge?.model ?? null, document, items: items.map(i => i.text), expected: expectedText, read: read.map(p => { const [envName, ...rest] = p.split('/'); return [p, sha(readFileSync(join(folders[envName!]!, rest.join('/'))))]; }) });
  const cache = join(context.folder, 'judgments', `${key}.json`);
  if (existsSync(cache)) return { verdicts: JSON.parse(readFileSync(cache, 'utf8')) as Verdict[], read };
  // Each grade judges in its own work folder: two runs that hand in the same document have the same key, and may be
  // graded at the same time. The key names only the cached verdicts.
  mkdirSync(join(context.folder, 'judge-work'), { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(context.folder, 'judge-work', `${key.slice(0, 16)}-`));
  const verdicts = (await judging.judge({ method: context.judge_method, document, documentName: run.deliverable ? basename(run.deliverable) : 'output.md', items: items.map(i => ({ id: i.id, text: i.text })), expected: expectedText,
    folders, read, work }).finally(() => removeTree(work))).map(v => v.verdict !== 'not_met' && words(v.quote) && !quotedIn(v.quote, document) ? { ...v, verdict: 'not_met' as const, reason: `The quote is not in the document: "${v.quote.slice(0, 120)}"` } : v);
  mkdirSync(dirname(cache), { recursive: true, mode: 0o700 });
  writeFileSync(cache, JSON.stringify(verdicts), { mode: 0o600 });
  return { verdicts, read };
}

/**
 * Grade one run on every measure. A rubric or checklist measure gives the judge's verdicts, each at the transcript line
 * it judged; met scores 1, partly 0.5, not met 0, and the score is their mean. A covered checklist scores only the items
 * that the corrections given so far cover (null when none is covered), and keeps the score on all items for the noise
 * check. A grade with the same key that a trial already gave is reused.
 */
async function grade(item: any) {
  const { run, measures, expected, marks } = item;
  const kept = readRecord(item.folder, item.key);
  if (kept && measures.every((m: any) => Object.prototype.hasOwnProperty.call(kept.scores ?? {}, m.name))) {
    // A kept grade takes its run as it is now (a run saved to the account later has its run ID now), and links again
    // when it changed or the account lacks it.
    const saved = savedHere(item.folder, run.key);
    const record = { ...kept, usage: item.usage ?? null, run_id: saved?.run_id ?? null, device: saved?.device ?? false };
    const changed = JSON.stringify(record) !== JSON.stringify({ ...kept, usage: kept.usage ?? null, run_id: kept.run_id ?? null, device: kept.device ?? false });
    if (changed) writeRecord(item.folder, item.key, record);
    if (changed || item.unlinked) await linkGrade(item.folder, record);
    return record;
  }
  const context: GradeContext = item.context;
  const scores: Record<string, number | null> = {}, noise: Record<string, number> = {}, verdicts: any[] = [], printed: Record<string, string> = {};
  const entries = run.transcript_jsonl && existsSync(run.transcript_jsonl)
    ? readFileSync(run.transcript_jsonl, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  let read: string[] | null = null;
  const mean = (list: number[]) => list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
  for (const m of measures) {
    if (m.person !== undefined) { scores[m.name] = marks[m.name]; continue; }
    if (m.code) { const scored = await codeScore(m, run, expected); scores[m.name] = scored.score; printed[m.name] = scored.printed.slice(0, 20_000); continue; }
    // method regrade: a judge's marks of this run are kept as they are; no judge reads the run again.
    if (item.kept_judge) {
      scores[m.name] = item.kept_judge.scores[m.name];
      if (typeof item.kept_judge.noise_scores?.[m.name] === 'number') noise[m.name] = item.kept_judge.noise_scores[m.name];
      for (const v of item.kept_judge.verdicts ?? []) if (!verdicts.some(o => o.criterion === v.criterion)) verdicts.push(v);
      continue;
    }
    const checklist: ChecklistItem[] = m.checklist ? context.checklist : m.rubric.map((text: string, i: number) => ({ id: `c${i + 1}`, text, covered_by: [] }));
    // A checklist is the expected answer itself; a rubric's judge also reads the expected answer.
    const result = await judged(run, context, checklist, m.checklist ? undefined : expected, entries);
    read = result.read;
    const byId = new Map(result.verdicts.map(v => [v.id, v]));
    const covered = m.covered ? checklist.filter(i => i.covered_by.some(n => run.checkpoint !== null && n <= run.checkpoint)) : checklist;
    scores[m.name] = mean(covered.map(i => verdictScore[byId.get(i.id)?.verdict ?? 'not_met']));
    if (m.covered) noise[m.name] = mean(checklist.map(i => verdictScore[byId.get(i.id)?.verdict ?? 'not_met']))!;
    for (const i of checklist) {
      if (verdicts.some(v => v.criterion === i.text)) continue;
      const v = byId.get(i.id);
      const quote = v?.quote?.trim() || null;
      verdicts.push({ criterion: i.text, verdict: v?.verdict ?? 'not_met', quote: quote ? quote.slice(0, 4000) : null, line: quoteLine(entries, quote) });
    }
  }
  const seen = read === null ? item.kept_judge?.seen ?? null : [
    `The judge (${context.judge?.model ?? `${context.judge?.agent === 'codex' ? 'Codex' : 'Claude Code'}'s default model`}) read in full: ${read.length ? read.join(', ') : 'no source files (the agent read none)'}.`,
    `The document that the judge marked${run.deliverable ? ` (${run.deliverable})` : ''}:\n${run.result === null || run.result === undefined ? '(not handed in)' : outputText(run.result)}`].join('\n\n');
  const record = { key: item.key, target: run.key, grader_version: item.grader_version, arm: run.arm, input: run.input, repeat: run.repeat, checkpoint: run.checkpoint,
    run_dir: run.run_dir, scores, usage: item.usage ?? null, ...(Object.keys(noise).length ? { noise_scores: noise } : {}), verdicts, ...(Object.keys(printed).length ? { printed } : {}), seen,
    run_id: savedHere(item.folder, run.key)?.run_id ?? null, device: savedHere(item.folder, run.key)?.device ?? false };
  writeRecord(item.folder, item.key, record);
  await linkGrade(item.folder, record);
  return record;
}
/** Link a grade cell with its numbers; its verdicts and what the grader saw go where the run keeps its content. */
async function linkGrade(folder: string, record: any) {
  const account = readAccount(folder);
  if (!account || !record.run_id) return;
  // Usage per correction goes with each grade, as a number of the run's point.
  const measures = Object.fromEntries([...Object.entries(record.scores), ...(typeof record.usage === 'number' ? [['Usage per correction', record.usage]] : [])].filter(([, value]) => typeof value === 'number' && Number.isFinite(value)));
  if (record.device) {
    const seenFile = record.seen === null ? null : join(folder, 'cells', `${record.key}.seen.txt`);
    if (seenFile) writeFileSync(seenFile, record.seen, { mode: 0o600 });
    registerLocalRun(account.cache_dir, record.run_id, account.server, entry => ({ ...entry, grades: { ...entry.grades, [record.key]: { verdicts: record.verdicts, seen: seenFile } } }));
    await ensureLocalServer(account.cache_dir);
    await linkCells(folder, [{ key: record.key, measures }]);
    return;
  }
  const seen = record.seen === null ? null : await uploadText(folder, record.seen);
  await linkCells(folder, [{ key: record.key, measures, ...(record.verdicts.length ? { verdicts: record.verdicts } : {}), ...(seen ? { seen } : {}), ...gradeDetail(record) }]);
}
const ITEMS_PER_MEASURE = 200, ITEM_TEXT = 2000, ITEMS_TEXT = 300_000;
/**
 * What a code measure printed beside its score, as the comparison page shows it:
 * - items: {"items": [{"id" | "item" | "question": ITEM, "expected": ..., "given": ..., "right": true | false | null, "note": WHY}]}.
 *   right: null means the measure did not score this item for this run. note says in a few words why it is wrong.
 * - not_scored: with {"score": null}, the measure's "reason" in words.
 * A value that is not text is sent as JSON. A long text is cut.
 */
export function measureDetail(printed: string | undefined): { items?: Array<{ id: string; expected: string | null; given: string | null; right: boolean | null; note?: string }>; not_scored?: string } {
  let value: any;
  try { value = printed ? JSON.parse(printed) : null; } catch { return {}; }
  if (!value || typeof value !== 'object') return {};
  const text = (v: unknown) => v === null || v === undefined ? null : (typeof v === 'string' ? v : JSON.stringify(v)).slice(0, ITEM_TEXT);
  const out: ReturnType<typeof measureDetail> = {};
  if (value.score === null && typeof value.reason === 'string' && value.reason.trim()) out.not_scored = value.reason.trim().slice(0, 500);
  const key = Array.isArray(value.items) ? ['id', 'item', 'question'].find(k => value.items.some((item: any) => item && item[k] !== undefined)) : undefined;
  if (key) {
    const items = value.items.filter((item: any) => item && item[key] !== undefined && String(item[key]).trim()).slice(0, ITEMS_PER_MEASURE).map((item: any) => {
      const note = typeof item.note === 'string' && item.note.trim() ? item.note.trim().slice(0, 500) : undefined;
      return { id: String(item[key]).trim().slice(0, 200), expected: text(item.expected), given: text(item.given), right: item.right === true ? true : item.right === false ? false : null, ...(note ? { note } : {}) };
    });
    if (items.length) out.items = items;
  }
  return out;
}
/** The items and the reasons of a grade's code measures, by measure name. Items that would be too much text for one cell are left out, last measure first. */
export function gradeDetail(record: { printed?: Record<string, string> }) {
  const items: Record<string, NonNullable<ReturnType<typeof measureDetail>['items']>> = {}, notScored: Record<string, string> = {};
  for (const [name, printed] of Object.entries(record.printed ?? {})) {
    const detail = measureDetail(printed);
    if (detail.items) items[name] = detail.items;
    if (detail.not_scored) notScored[name] = detail.not_scored;
  }
  while (JSON.stringify(items).length > ITEMS_TEXT) delete items[Object.keys(items).at(-1)!];
  return { ...(Object.keys(items).length ? { items } : {}), ...(Object.keys(notScored).length ? { not_scored: notScored } : {}) };
}
/** What a code measure reads on stdin for one run. */
export const measureStdin = (run: { input: string; result: unknown; run_dir?: string; artifacts?: string; probe?: string | null }, expected: unknown) =>
  ({ input: run.input, output: run.result, expected: expected ?? null, run_dir: run.run_dir, artifacts: run.artifacts, probe: run.probe ?? null });
/** A code measure's score of one run, and what it printed (its whole stdout). */
async function codeScore(m: any, run: any, expected: unknown) {
  const result = await runScript(m.code.path, measureStdin(run, expected));
  let score: unknown;
  try { const value = JSON.parse(result.stdout); score = typeof value === 'number' ? value : value?.score; } catch { /* below */ }
  // {"score": null}: the measure does not apply to this input; the run is left out of this measure there.
  if (result.code !== 0 || (score !== null && (typeof score !== 'number' || !Number.isFinite(score))))
    throw Error(`The measure ${m.name} (${basename(m.code.path)}) gave no score for ${run.arm} on ${run.input}${result.stderr.trim() ? `: ${result.stderr.trim().split('\n').at(-1)}` : `; it must print {"score": NUMBER}, or {"score": null} for an input it does not measure`}.`);
  return { score: score as number | null, printed: result.stdout };
}

/**
 * The usage measure of a run, as its point on the page shows it: what its learner used per correction for the
 * corrections it received up to the run's checkpoint (null at the start, or without corrections).
 */
function usageOfRun(plan: Plan, treated: ArmTreatment[] | null) {
  const unit = usagePerCorrection(plan, treated)?.unit;
  return (run: any): number | null => {
    if (!unit || run.checkpoint === null) return null;
    const own = treated?.find(t => t.arm === run.arm)?.learners[run.repeat]?.events.filter(e => e.kind === 'correction' && e.received && e.index <= run.checkpoint) ?? [];
    if (!own.length) return null;
    return Number((own.reduce((sum, e) => sum + (unit === 'tokens' ? e.tokens ?? 0 : e.duration_ms / 60_000), 0) / own.length).toFixed(unit === 'tokens' ? 0 : 2));
  };
}
/** The runs to grade, each with the measures that grade it. trial: the trial's runs, without the measures that a person marks. */
function gradeItems(plan: Plan, runs: any[], planned: Cell[], marks: Record<string, number>, trial: boolean, treated: ArmTreatment[] | null, missing: Set<string> | null) {
  const measures = trial ? plan.measures.filter((m: any) => m.person === undefined) : plan.measures;
  const usage = usageOfRun(plan, treated);
  const keys = gradeKeys(plan, [...planned, ...runs.filter(run => !planned.some(c => c.key === run.key))]);
  return runs.map(run => JSON.stringify({ key: keys.get(run.key), unlinked: missing?.has(keys.get(run.key)!) ?? false, grader_version: graderVersion(plan), folder: plan.folder,
    context: { folder: plan.folder, judge: plan.judge, judge_method: plan.judge_method, checklist: plan.checklists[run.input] ?? [] } satisfies GradeContext,
    run, measures, expected: plan.expected[run.input], usage: usage(run),
    marks: Object.fromEntries(measures.filter((m: any) => m.person !== undefined).map((m: any) => [m.name, marks[markKey(m, run)]])) }));
}

// ---------------------------------------------------------------------------------------------------------------
// The decision

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const fixed = (n: number) => Number.isInteger(n) ? String(n) : n.toFixed(2);

/** Apply the decision rule to the grades: the answer, the reason, the decision as the account keeps it, and the result text. */
export function decide(plan: Plan, grades: any[], treated: ArmTreatment[] | null, runs: any[] = [], noise: ReturnType<typeof noiseCheck> | null = null) {
  const main = plan.measures.find((m: any) => m.main);
  const points: Array<number | null> = plan.checkpoints ?? [null];
  const at: number | null = plan.rule.at ?? null;
  // n: the fewest learners behind the point on any input that the measure applies to (a code measure prints
  // {"score": null} for an input it does not measure); the mean leaves out runs that have no number on the measure
  // (such an input, or an input with no covered item yet).
  const point = (arm: string, checkpoint: number | null, measure: string) => {
    const own = grades.filter(g => g.arm === arm && g.checkpoint === checkpoint && g.repeat < plan.learners);
    const code = !!plan.measures.find((m: any) => m.name === measure)?.code;
    const outside = (input: string) => code && grades.some(g => g.input === input) && grades.filter(g => g.input === input).every(g => g.scores?.[measure] === null);
    const n = Math.min(...plan.inputs.filter((input: any) => !outside(input.id)).map((input: any) => own.filter(g => g.input === input.id).length));
    const values = own.map(g => g.scores[measure]).filter((v): v is number => typeof v === 'number');
    return { n, mean: values.length ? mean(values) : null };
  };
  const reasons: string[] = [];
  const shortArms = (treated ?? []).filter(t => t.learners.some(l => l.missing.length));
  const planned = plan.inputs.length * plan.learners * points.length;
  const ownGrades = grades.filter(g => g.repeat < plan.learners);
  const received = Object.fromEntries(plan.arms.map((arm: any) => [arm.name, receivedOf(arm.name, ownGrades, planned, treated?.find(x => x.arm === arm.name), plan)]));
  for (const arm of plan.arms) received[arm.name]!.models = [...new Set(runs.filter(r => r.arm === arm.name).flatMap(r => r.models ?? []))].slice(0, 10);
  for (const t of shortArms) reasons.push(`${labelOf(plan, t.arm)} did not receive its full treatment (${receivedText(received[t.arm]!)})`);
  const allN = plan.arms.flatMap((arm: any) => points.map(c => point(arm.name, c, main.name).n));
  const fewest = Math.min(...allN);
  if (!shortArms.length && fewest < plan.rule.min_runs) reasons.push(`${fewest === 0 ? 'a point has no runs' : `each point has ${plural(fewest, 'learner')}`}, and the rule needs ${plan.rule.min_runs}`);
  let answer = "Can't tell yet", reason = '', better: string | undefined;
  if (reasons.length) reason = reasons[0]!;
  else if (plan.arms.some((arm: any) => point(arm.name, at, main.name).mean === null)) reason = `an arm has no number on ${main.name}${pointLabel(at)} (no item is covered there yet)`;
  else {
    const ranked = plan.arms.map((arm: any) => ({ arm: arm.name, mean: point(arm.name, at, main.name).mean! })).sort((a: any, b: any) => b.mean - a.mean);
    const [best, next] = [ranked[0], ranked[1]];
    const lead = best.mean - next.mean;
    const copies = learnerSpread(plan, grades.filter(g => g.repeat < plan.learners), at, main.name);
    if (lead < plan.rule.margin) reason = `${labelOf(plan, best.arm)} is ahead of ${labelOf(plan, next.arm)} by ${fixed(lead)} on ${main.name}, and the rule needs ${plan.rule.margin}`;
    else if (copies.spread === null) reason = `${labelOf(plan, best.arm)} is ahead of ${labelOf(plan, next.arm)} by ${fixed(lead)} on ${main.name}${pointLabel(at)}, but no agent has two copies with a number there, so Method cannot tell whether the lead is larger than the difference between copies`;
    else if (copies.spread >= lead) reason = `${labelOf(plan, best.arm)} is ahead of ${labelOf(plan, next.arm)} by ${fixed(lead)} on ${main.name}${pointLabel(at)}, but two copies of the same agent differ by ${fixed(copies.spread)} there, so the lead could come from which copies learned what`;
    else {
      const guard = plan.rule.guard;
      // The guard: at the point that decides, the winner's guard measure against the best of the other arms'.
      const rival = guard ? plan.arms.filter((a: any) => a.name !== best.arm).map((a: any) => ({ arm: a.name, mean: point(a.name, at, guard.measure).mean! })).sort((a: any, b: any) => b.mean - a.mean)[0] : null;
      const below = guard ? rival.mean - point(best.arm, at, guard.measure).mean! : 0;
      if (guard && below > guard.max_drop) reason = `${labelOf(plan, best.arm)} is ahead on ${main.name}, but its ${guard.measure} is ${fixed(below)} below ${labelOf(plan, rival.arm)}'s${pointLabel(at)}, and the rule allows ${guard.max_drop}`;
      else { answer = `${labelOf(plan, best.arm)} is better`; better = best.arm; reason = `${labelOf(plan, best.arm)} is ahead of ${labelOf(plan, next.arm)} by ${fixed(lead)} on ${main.name}${pointLabel(at)}, and the rule needs ${plan.rule.margin}`; }
    }
  }
  const lines = [`${answer}: ${reason}.`, '', `Question: ${plan.question}`, `Difference: ${plan.difference}`, ...plan.other_differences.map((d: string) => `Other difference: ${d}`),
    `Rule: ${plan.rule_sentence}`, '', 'What each arm received:'];
  for (const arm of plan.arms) {
    const ran = ownGrades.filter(g => g.arm === arm.name).length;
    const t = treated?.find(x => x.arm === arm.name);
    const full = ran === planned && !t?.learners.some(l => l.missing.length);
    lines.push(`  ${full ? '' : 'SHORT '}${arm.label ?? arm.name}: ${receivedText(received[arm.name]!)}`);
  }
  for (const m of plan.measures) {
    lines.push('', `${m.main ? 'Main measure' : 'Also shown'}: ${m.name} (mean per run; n = learners behind the point)`);
    for (const arm of plan.arms) lines.push(`  ${arm.label ?? arm.name}: ${points.map(c => { const p = point(arm.name, c, m.name); return `${c === null ? '' : `after ${c}: `}${p.mean === null ? 'no number' : fixed(p.mean)} (n=${p.n})`; }).join('; ')}`);
  }
  const usage = usagePerCorrection(plan, treated);
  if (usage) lines.push('', `Also shown: usage per correction (${usage.unit}, decided by Method)`, ...Object.entries(usage.values).map(([arm, v]) => `  ${labelOf(plan, arm)}: ${v.value === null ? 'not known' : fixed(v.value)} (n=${v.n})`));
  if (noise) lines.push('', noise.spread === null ? 'Noise at the start: not measured.' : `Noise at the start: two copies of the same agent differ by up to ${fixed(noise.spread)} on ${noise.measure}.`);
  const atPoint = learnerSpread(plan, ownGrades, at, main.name);
  lines.push(atPoint.spread === null ? `Spread between copies${pointLabel(at)}: not measured (fewer than 2 copies with a number).` : `Spread between copies${pointLabel(at)}: up to ${fixed(atPoint.spread)} on ${main.name} (${plan.arms.map((arm: any) => `${labelOf(plan, arm.name)} ${atPoint.by_arm[arm.name] === null ? 'not measured' : fixed(atPoint.by_arm[arm.name]!)}`).join(', ')}). A lead must be larger.`);
  lines.push('', 'Assumptions:');
  if (treated) lines.push(`  Each arm received its full treatment: checked by Method: ${shortArms.length ? 'no' : 'yes'}.`);
  lines.push(`  Each point has at least ${plural(plan.rule.min_runs, 'learner')}: checked by Method: ${fewest >= plan.rule.min_runs ? 'yes' : 'no'}.`);
  for (const a of plan.assumptions.filter((x: any) => x.by !== 'method')) lines.push(`  ${a.text}: not checked.${a.check ? ` To check it: ${a.check}` : ''}`);
  const decision = { answer: better ? 'better' : 'cant_tell', ...(better ? { arm: better } : {}), reason: `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`.slice(0, 500),
    values: Object.fromEntries(plan.arms.map((arm: any) => { const p = point(arm.name, at, main.name); return [arm.name, { value: p.mean, n: p.n }]; })) };
  return { answer, reason, text: lines.join('\n'), decision, received, usage };
}

/**
 * One measured chat of a project arm, as the step of its generated Method: a new chat in the cell's copy of the project
 * with one message. Its prompt, events and transcript go in the run's artifacts (METHOD_OUTPUT_DIR), as a session
 * step's do. Returns the agent's last words, the model it ran on, its tokens, and what it did in the project.
 */
async function projectChatStage(request: { project: string; memory: string; deliverable: string | null; settings: ChatSettings; message: string }) {
  const before = projectFiles(request.project), memory = projectFiles(request.memory);
  const chat = await openChat(request.project, request.settings, process.env.METHOD_OUTPUT_DIR ?? join(dirname(request.project), 'artifacts'), request.memory);
  let turn;
  try { turn = await chat.send(request.message); } finally { await chat.close(); }
  return { reply: turn.reply, model: turn.model, tokens: turn.tokens, did: whatItDid(before, projectFiles(request.project), turn.entries, request.deliverable, { before: memory, after: projectFiles(request.memory) }) };
}

/** `method __compare STAGE`: one stage of a comparison, run by the generated Method's stage script. */
export async function compareStage(stage: string, bindings: any): Promise<Record<string, unknown>> {
  const plan = bindings.comparison ? JSON.parse(bindings.comparison) : undefined;
  if (plan) assertComparisonBuild(plan.implementation);
  if (bindings.cell) assertComparisonBuild(JSON.parse(bindings.cell).implementation);
  // Every stage, its arms and their learners use the account that saved the comparison.
  const saved = plan?.folder ? readAccount(plan.folder) : null;
  if (saved?.account) process.env.METHOD_ACCOUNT = saved.account;
  const treated: ArmTreatment[] | null = bindings.treated ? JSON.parse(bindings.treated) : null;
  const runsOf = (list: string[] = []) => list.map(r => JSON.parse(r));
  const reported = { state: { reported: new Date().toISOString() } };
  if (stage === 'trial_approved') return { start: true };
  if (stage === 'project_chat') return { reply: JSON.stringify(await projectChatStage(JSON.parse(bindings.request))) };
  // The trial runs only after a yes (the Trial approval step's start), which holds for this version of the file.
  if ((stage === 'trial_treat' || stage === 'trial_plan') && bindings.start !== undefined) {
    if (bindings.start !== true) throw Error('The trial was not approved.');
    const digest = JSON.parse(readFileSync(join(plan.folder, 'spec.json'), 'utf8')).spec_digest;
    if (!isTrialApproved(plan.folder, digest)) writePrivateJson(trialApprovalFile(plan.folder), { spec_digest: digest, at: new Date().toISOString() });
  }
  if (stage === 'trial_treat') {
    // The first learner gets the first events; the other noise learners start as the arm is.
    const value = JSON.stringify(await treat(plan, Array.from({ length: NOISE_LEARNERS }, (_, learner) => learner === 0 ? trialEvents(plan) : 0)));
    return { trial_treatment: value, state: { treatment: value } };
  }
  if (stage === 'treat') {
    if (bindings.go !== true) throw Error('The full run was not approved.');
    await recordApproval(plan);
    const value = JSON.stringify(await treat(plan, Array.from({ length: plan.learners }, () => plan.events.length)));
    return { treatment: value, state: { treatment: value } };
  }
  if (stage === 'trial_plan') {
    const list = cells(plan, treated, 'trial'), { run, done } = await split(plan, list, list);
    return { trial_cells: run.map(c => JSON.stringify(c)), trial_done: done.map(r => JSON.stringify(r)), ...reported };
  }
  if (stage === 'trial_cell') return { trial_run: JSON.stringify(await runCell(JSON.parse(bindings.cell))) };
  if (stage === 'cell') return { full_run: JSON.stringify(await runCell(JSON.parse(bindings.cell))) };
  if (stage === 'trial_gather') {
    const runs = [...runsOf(bindings.trial_runs), ...runsOf(bindings.trial_done)];
    // The grade keys hold the runs as they finished: the account gets the trial's plan with them before the grades link.
    const planned = cells(plan, treated, 'trial');
    const missing = await sendPlan(plan.folder, plannedCells(plan, planned));
    await linkMissing(plan.folder, runs, missing);
    return { trial_graded: gradeItems(plan, runs, planned, {}, true, treated, missing) };
  }
  if (stage === 'check') return { trial_summary: await trialCheck(plan, [...runsOf(bindings.runs), ...runsOf(bindings.done)], runsOf(bindings.grades), treated), ...reported };
  if (stage === 'approved') return { go: true };
  if (stage === 'plan') {
    if (bindings.go !== true) throw Error('The full run was not approved.');
    await recordApproval(plan);
    const all = cells(plan, treated, 'full'), { run, done } = await split(plan, all, all);
    return { cells: run.map(c => JSON.stringify(c)), done: done.map(r => JSON.stringify(r)), ...reported };
  }
  // Every finished run, once: the trial's, the full run's, and those that earlier runs finished.
  const all = () => [...new Map([...runsOf(bindings.trial_runs), ...runsOf(bindings.trial_done), ...runsOf(bindings.full_runs), ...runsOf(bindings.done_runs)].map(r => [r.key, r])).values()];
  if (stage === 'to_mark') {
    const marks = JSON.parse(bindings.marks || '{}'), questions: string[] = [], keys: string[] = [];
    let n = 0;
    for (const m of plan.measures.filter((m: any) => m.person !== undefined)) for (const run of all().filter(r => r.repeat < plan.learners)) {
      const key = markKey(m, run);
      if (marks[key] !== undefined || keys.includes(key)) continue;
      keys.push(key);
      // The arm is not named, so the mark is blind.
      questions.push(`Output ${++n} (input ${run.input}):\n\n${outputText(run.result)}\n\n${m.person}\nAnswer mark: a number.`);
    }
    return { mark_questions: questions, mark_keys: keys };
  }
  if (stage === 'gather') {
    const marks = { ...JSON.parse(bindings.marks || '{}') };
    (bindings.mark_keys ?? []).forEach((key: string, i: number) => { marks[key] = bindings.marks_given[i]; });
    if (bindings.mark_keys?.length) writePrivateJson(marksFile(plan.folder), { ...readMarks(plan.folder), ...marks });
    // The grade keys hold the runs as they finished: the account gets the plan with them before the grades link.
    const planned = cells(plan, treated, 'full');
    const missing = await sendPlan(plan.folder, plannedCells(plan, planned));
    await linkMissing(plan.folder, all(), missing);
    return { graded: gradeItems(plan, all().filter(r => r.repeat < plan.learners), planned, marks, false, treated, missing) };
  }
  if (stage === 'grade') return { grade: JSON.stringify(await grade(JSON.parse(bindings.item))) };
  if (stage === 'trial_grade') return { trial_grade: JSON.stringify(await grade(JSON.parse(bindings.item))) };
  if (stage === 'decide') {
    const grades = runsOf(bindings.grades), runs = all();
    const noise = noiseCheck(plan, [...runsOf(bindings.trial_grades), ...grades]);
    const result = decide(plan, grades, treated, runs, noise);
    // The account gets every finished cell that it lacks, then the decision.
    const missing = await sendPlan(plan.folder, plannedCells(plan, cells(plan, treated, 'full')));
    await linkMissing(plan.folder, runs, missing);
    if (missing) for (const g of grades) if (missing.has(g.key)) await linkGrade(plan.folder, g);
    const minutes = Math.round(runs.reduce((sum, r) => sum + (r.duration_ms ?? 0), 0) / 60_000);
    const usd = runs.length && runs.every(r => typeof r.cost_usd === 'number') ? runs.reduce((sum, r) => sum + r.cost_usd, 0) : null;
    await sendStage(plan.folder, { stage: 'done', decision: result.decision, received: accountReceived(result.received), cost_estimate: { minutes, runs: runs.length, usd } });
    await sendRunLiteral(plan, { treated, runs, grades });
    return { answer: result.text, ...reported };
  }
  throw Error(`Unknown comparison stage ${stage}.`);
}
export async function compareStageCommand(stage: string) {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  try { process.stdout.write(JSON.stringify(await compareStage(stage, JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))) + '\n'); }
  catch (error) { process.stderr.write(`${(error as Error).message}\n`); process.exitCode = 1; }
}
