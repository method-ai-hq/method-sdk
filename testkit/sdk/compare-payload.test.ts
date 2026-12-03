import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// What a comparison sends to the account: the spec of each version and each stage, captured in place of the account.
const sent = vi.hoisted(() => ({ specs: [] as any[], stages: [] as any[], cells: [] as any[], plans: [] as any[][], linked: new Set<string>(),
  again: [] as any[], files: new Set<string>(), refuse: new Set<string>(), uploads: 0,
  save: null as null | ((folder: string) => unknown) }));
// Saving a run to the account: refused (as a frozen copy's save was before SDK 0.22.3) while saving.fail is true.
const saving = vi.hoisted(() => ({ fail: false, finished: [] as string[] }));
vi.mock('../../packages/sdk/src/versions.js', async original => ({ ...(await original() as any),
  prepareVersion: async (_client: unknown, _outbox: unknown, file: string) => {
    if (saving.fail) throw Object.assign(Error(`This Method is saved from ${file}. Make the change in that file and run it there; this copy was not run or saved.`), { code: 'other_home' });
    return { method_id: `wf_${'c'.repeat(32)}`, version_id: `v_${'d'.repeat(32)}`, url: '', unchanged: true, workflow: {} };
  } }));
vi.mock('../../packages/sdk/src/method-client.js', () => ({ MethodClient: class Client {
  constructor(readonly server: string, _fetcher?: unknown, _config?: unknown, readonly accountKey?: string) {}
  as(key: string) { return new Client(this.server, undefined, undefined, key); }
  account() { return this.accountKey ? { key: this.accountKey } : undefined; }
} }));
vi.mock('../../packages/sdk/src/outbox.js', () => ({ Outbox: class { async drain() {} } }));
vi.mock('../../packages/sdk/src/method-sync.js', async original => {
  const { writeFileSync: write } = await import('node:fs'), { join: joined } = await import('node:path'), { randomUUID } = await import('node:crypto');
  return { ...(await original() as any), MethodSync: class {
    device = false; outbox = { drain: async () => {} };
    constructor(_client: unknown, readonly dir: string) {}
    async start() {} snapshot() {}
    async finish() { saving.finished.push(this.dir); write(joined(this.dir, 'method-sync.json'), JSON.stringify({ id: randomUUID() })); return 'saved'; }
  } };
});
vi.mock('../../packages/sdk/src/compare-account.js', async original => {
  const real: any = await original();
  const hash = (text: string) => ({ sha256: createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text) });
  return { ...real,
    saveComparison: async (folder: string, _id: string, _name: string, spec: unknown) => { sent.specs.push(spec); return sent.save ? sent.save(folder) : null; },
    sendStage: async (_folder: string, update: unknown) => { sent.stages.push(update); },
    // The account answers the keys that it has not linked yet.
    sendPlan: async (folder: string, cells: any[]) => {
      sent.plans.push(cells);
      const { existsSync } = await import('node:fs'), { join: joined } = await import('node:path');
      return existsSync(joined(folder, 'account.json')) ? new Set(cells.filter(c => !sent.linked.has(c.key)).map(c => c.key)) : null;
    },
    linkCells: async (_folder: string, cells: any[]) => { sent.cells.push(...cells); for (const cell of cells) sent.linked.add(cell.key); },
    // method publish NAME.compare --records: the account refuses a cell that its version does not plan, and a file it lacks.
    linkCellsTo: async (_account: unknown, cells: any[]) => {
      for (const cell of cells) {
        if (sent.refuse.has(cell.key)) throw Object.assign(Error("409: Cell is not in this version's plan. Send the plan first."), { status: 409 });
        if (cell.transcript && !sent.files.has(cell.transcript.sha256)) throw Object.assign(Error('409: Upload the transcript, the result and what the grader saw as result files first.'), { status: 409 });
      }
      sent.again.push(...cells);
    },
    uploadTextTo: async (_account: unknown, text: string) => { sent.files.add(hash(text).sha256); sent.uploads++; return hash(text); },
    uploadSignedIn: async (text: string) => hash(text), uploadText: async (_folder: string, text: string) => hash(text) };
});
const { compareStage, compileComparison, delivery, fullChecking, gradeDetail, measureDetail, publishComparison } = await import('../../packages/sdk/src/compare.js');

const roots: string[] = [];
const deliver = delivery.deliver, fullCheck = fullChecking.check;
beforeEach(() => { fullChecking.check = async () => ({ ok: true, line: '' }); });
afterEach(() => { sent.save = null; delete process.env.METHOD_ACCOUNT; delivery.deliver = deliver; fullChecking.check = fullCheck; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('sends the account the spec with who decided each value, Method\'s rules and the judge, and each trial with what each learner received and the noise', async () => {
  const root = mkdtempSync(join(tmpdir(), 'method-compare-payload-'));
  roots.push(root);
  mkdirSync(join(root, 'a'));
  writeFileSync(join(root, 'a', 'agent.method'), JSON.stringify({ format: 'method/3.4', name: 'Agent', goal: 'Answer.', inputs: { n: { type: 'number' } },
    steps: { answer: { in: { n: 'inputs.n' }, do: { kind: 'run', runtime: 'node', entrypoint: 'answer.mjs' }, out: { value: { type: 'number' } } } }, result: 'value' }));
  writeFileSync(join(root, 'a', 'answer.mjs'), `import{readFileSync}from'node:fs';const{n}=JSON.parse(readFileSync(0,'utf8'));console.log(JSON.stringify({value:n}))`);
  mkdirSync(join(root, 'b'));
  writeFileSync(join(root, 'b', 'agent.method'), readFileSync(join(root, 'a', 'agent.method')));
  writeFileSync(join(root, 'b', 'answer.mjs'), readFileSync(join(root, 'a', 'answer.mjs')));
  writeFileSync(join(root, 'size.mjs'), `import{readFileSync}from'node:fs';const{output}=JSON.parse(readFileSync(0,'utf8'));console.log(JSON.stringify({score:output/10}))`);
  mkdirSync(join(root, 'inputs'));
  for (const [id, n] of [['one', 1], ['two', 2], ['teach', 3]] as const) writeFileSync(join(root, 'inputs', `${id}.json`), JSON.stringify({ n }));
  const file = join(root, 'numbers.compare');
  writeFileSync(file, JSON.stringify({ question: 'Which agent takes 2 corrections better?', arms: { a: 'a/agent.method', b: 'b/agent.method' }, difference: 'Nothing but the copy.',
    inputs: ['inputs/one.json', 'inputs/two.json'], teaching: ['inputs/teach.json'], about_inputs: { noun: 'number', description: 'Two small numbers.', names: { 'inputs/one.json': 'One' } },
    measure: { name: 'size', code: 'size.mjs', description: 'The number over ten.' }, rule: { margin: 0.1, min_runs: 1, at: 2 }, runs: 1,
    treatment: { events: [{ correction: 'It needs to be bigger because small is wrong.', input: 'inputs/teach.json' }, { correction: 'It needs a unit because readers ask.', input: 'inputs/teach.json' }], checkpoints: [0, 2] },
    assumptions: [{ text: 'The measure is fair.', if_false: 'The sizes say nothing.', check: 'Read 5 runs.' }], decided_by_you: ['question', 'rule'], notes: { treatment: ['Both corrections are about size.'] },
    samples: { 'inputs/one.json': 'samples/one.txt' }, labels: { 'small number': 'size' },
    questions: [{ show: ['A run hands in:', { file: 'samples/one.txt' }, { quote: 'It needs to be bigger because small is wrong.' }], ask: 'Is a bigger number better?', if_no: 'The measure rewards the wrong thing.', for: 'Gráinne' }] }));
  mkdirSync(join(root, 'samples'));
  writeFileSync(join(root, 'samples', 'one.txt'), '4');
  delivery.deliver = async (event: any) => ({ received: true, outcome: event.index === 1 ? 'fixed' : 'no_change_needed' });
  const { inputs } = await compileComparison(file);
  const spec = sent.specs.at(-1);
  expect(Object.keys(spec).sort()).toEqual(['arms', 'assumptions', 'decisions', 'difference', 'exhibits', 'inputs', 'judge', 'learners', 'main_measure', 'method_rules', 'notes', 'other_measures', 'question', 'questions', 'rule', 'runs_per_point', 'treatment']);
  // The exhibits: the literal correction each arm gets, the sample output, and the measure's code run on it, with the labels that link to them.
  expect(spec.exhibits.see.map((e: any) => e.id)).toEqual(['correction', 'output']);
  expect(spec.exhibits.see[0].blocks.map((b: any) => b.text)).toEqual(['It needs to be bigger because small is wrong.', 'It needs to be bigger because small is wrong.']);
  expect(spec.exhibits.see[1].blocks).toEqual([{ name: 'output', text: '4' }]);
  expect(spec.exhibits.scored).toEqual([{ id: 'scoring-size', title: 'How “size” scores one output', caption: expect.stringContaining('size.mjs run on the sample output for One'),
    blocks: [{ name: 'What size.mjs reads', text: JSON.stringify({ input: 'inputs/one.json', output: '4', expected: null, run_dir: '', artifacts: '', probe: null }, null, 2) }, { name: 'What size.mjs printed', text: '{"score":0.4}\n' }] }]);
  expect(spec.exhibits.labels).toEqual({ correction: 'correction', 'feedback writer': 'correction', size: 'scoring-size', 'small number': 'scoring-size' });
  expect(spec.inputs).toMatchObject({ checking: ['inputs/one.json', 'inputs/two.json'], teaching: ['inputs/teach.json'], noun: 'number', description: 'Two small numbers.',
    details: { 'inputs/one.json': { name: 'One', file: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/), bytes: 12 } }, 'inputs/teach.json': { name: 'teach' } } });
  expect(spec.treatment).toEqual({ kind: 'Corrections', items: 2, checkpoints: [0, 2], order: 'given', list: [{ input: 'inputs/teach.json', text: 'It needs to be bigger because small is wrong.' }, { input: 'inputs/teach.json', text: 'It needs a unit because readers ask.' }] });
  expect(spec.other_measures).toEqual([{ name: 'Usage per correction', how: 'usage', higher_is_better: false, description: expect.any(String) }]);
  expect(spec.judge).toEqual({ agent: 'claude', model: 'Claude Code\'s default model' });
  expect(spec.learners).toBe(1);
  // The questions that the page asks: a file shows its text, never its name.
  expect(spec.questions).toEqual([{ show: [{ said: 'A run hands in:' }, { quote: '4' }, { quote: 'It needs to be bigger because small is wrong.' }], ask: 'Is a bigger number better?', if_no: 'The measure rewards the wrong thing.', for: 'Gráinne' }]);
  // Each value says who decided it, with the decided_by_you entries that make it the person's.
  expect(spec.decisions).toEqual(expect.arrayContaining([{ part: 'rule', what: 'decision rule', value: expect.any(String), by: 'you', entries: ['rule'] },
    { part: 'treatment', what: 'note', value: 'Both corrections are about size.', by: 'writer', entries: ['notes.treatment'] }]));
  expect(spec.assumptions[0]).toEqual({ text: 'Each agent received its full treatment.', if_false: expect.any(String), check: expect.any(String), by: 'method', checked_by: 'treatment' });
  expect(new Set(spec.method_rules.map((r: any) => r.part))).toEqual(new Set(['arms', 'same_for_both', 'treatment', 'runs_per_point', 'main_measure', 'other_measures', 'rule', 'noise', 'run_rules', 'trial']));

  // The trial: the first learner gets the corrections before the first checkpoint after 0; 2 learners run at the start.
  const comparison = JSON.parse(readFileSync(inputs, 'utf8')).comparison;
  const treated = (await compareStage('trial_treat', { comparison })).trial_treatment as string;
  const planned = await compareStage('trial_plan', { comparison, treated });
  const runs: string[] = [];
  for (const cell of planned.trial_cells as string[]) runs.push((await compareStage('trial_cell', { cell })).trial_run as string);
  const items = (await compareStage('trial_gather', { comparison, treated, trial_runs: runs })).trial_graded as string[];
  const grades: string[] = [];
  for (const item of items) grades.push((await compareStage('trial_grade', { item })).trial_grade as string);
  await compareStage('check', { comparison, runs, grades, treated });
  const trial = sent.stages.find(s => s.stage === 'trial');
  expect(Object.keys(trial).sort()).toEqual(['cost_estimate', 'stage', 'trial']);
  // The trial's worked example from each arm's real runs: the words it received, what it handed in, and what the measure printed.
  expect(trial.trial.examples.filter((e: any) => e.arm === 'a').map((e: any) => [e.id, e.replaces ?? null, e.blocks.map((b: any) => b.text)])).toEqual([
    ['correction-a', 'correction', ['It needs to be bigger because small is wrong.']], ['output-a', 'output', ['1']], ['scoring-a', null, ['{"score":0.1}\n']]]);
  // The noise names each arm's start value per learner, and the estimate counts the runs as the page does (2 arms × 2 inputs × 1 learner × 2 checkpoints).
  expect(trial.trial.noise).toEqual({ spread: 0, margin: 0.1, start: { a: [0.15, 0.15], b: [0.15, 0.15] } });
  // The one learner got both corrections in the trial, so none is left to give.
  expect(trial.cost_estimate).toEqual({ minutes: 0, runs: 8, reused: 4, events: 0, usd: null, usage: { unit: 'minutes', values: { a: expect.any(Number), b: expect.any(Number) } } });
  expect(spec.arms.map((arm: any) => arm.name)).toEqual(['Agent (a)', 'Agent (b)']);
  expect(trial.trial.received.a.corrections).toEqual([
    { index: 1, input: 'inputs/teach.json', text: 'It needs to be bigger because small is wrong.', outcome: 'fixed', learner: 1 },
    { index: 2, input: 'inputs/teach.json', text: 'It needs a unit because readers ask.', outcome: 'no_change_needed', learner: 1 }]);
  // Received and changed are counted apart: no change needed is received and did not change the agent.
  expect(trial.trial.received.a.lines).toEqual([{ what: 'Inputs run', received: 4, planned: 4, missing: [] }, { what: 'Corrections received', received: 2, planned: 2, missing: [], changed: 1 }]);
}, 600_000);

it('saves a finished trial run that its cell could not save, and links every trial grade to the plan that the account has', async () => {
  const root = mkdtempSync(join(tmpdir(), 'method-compare-saving-'));
  roots.push(root);
  for (const [arm, factor] of [['a', 1], ['b', 2]] as const) {
    mkdirSync(join(root, arm));
    writeFileSync(join(root, arm, 'agent.method'), JSON.stringify({ format: 'method/3.4', name: `Agent ${arm}`, goal: 'Answer.', inputs: { n: { type: 'number' } },
      steps: { answer: { in: { n: 'inputs.n' }, do: { kind: 'run', runtime: 'node', entrypoint: 'answer.mjs' }, out: { value: { type: 'number' } } } }, result: 'value' }));
    writeFileSync(join(root, arm, 'answer.mjs'), `import{readFileSync}from'node:fs';const{n}=JSON.parse(readFileSync(0,'utf8'));console.log(JSON.stringify({value:n*${factor}}))`);
  }
  writeFileSync(join(root, 'size.mjs'), `import{readFileSync}from'node:fs';const{output}=JSON.parse(readFileSync(0,'utf8'));console.log(JSON.stringify({score:output/10}))`);
  mkdirSync(join(root, 'inputs'));
  for (const [id, n] of [['one', 1], ['two', 2]] as const) writeFileSync(join(root, 'inputs', `${id}.json`), JSON.stringify({ n }));
  const file = join(root, 'numbers.compare');
  writeFileSync(file, JSON.stringify({ question: 'Which agent gives the larger number?', arms: { a: 'a/agent.method', b: 'b/agent.method' }, difference: 'The factor.',
    inputs: ['inputs/one.json', 'inputs/two.json'], measure: { name: 'size', code: 'size.mjs' }, rule: { margin: 0.1, min_runs: 1 }, runs: 1 }));
  const { inputs, folder } = await compileComparison(file);
  writeFileSync(join(folder, 'account.json'), JSON.stringify({ server: 'https://app.example.test', config_dir: root, cache_dir: root, comparison_id: `cmp_${'e'.repeat(32)}`, version_number: 1, stage: 'draft', url: '', spec_digest: '' }));
  const comparison = JSON.parse(readFileSync(inputs, 'utf8')).comparison;
  const trial = async () => {
    const planned = await compareStage('trial_plan', { comparison });
    const runs: string[] = [];
    for (const cell of planned.trial_cells as string[]) runs.push((await compareStage('trial_cell', { cell })).trial_run as string);
    const items = (await compareStage('trial_gather', { comparison, trial_runs: runs, trial_done: planned.trial_done })).trial_graded as string[];
    for (const item of items) await compareStage('trial_grade', { item });
  };
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    // The first trial: no run could be saved, so nothing links.
    saving.fail = true;
    await trial();
    expect(sent.cells).toEqual([]);
    expect(stderr.mock.calls.map(c => String(c[0])).join('')).toContain('This run is not saved to your Method account');
    // The rerun saves each finished run from its folder, without running it again, and links it and its grade.
    saving.fail = false;
    await trial();
    const plan = sent.plans.at(-1)!;
    const runs = plan.filter(c => c.kind === 'run'), grades = plan.filter(c => c.kind === 'grade');
    expect(runs).toHaveLength(8);
    for (const cell of runs) expect(sent.cells.find(c => c.key === cell.key)).toMatchObject({ run_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    for (const cell of grades) expect(sent.cells.find(c => c.key === cell.key)).toMatchObject({ measures: { size: expect.any(Number) } });
    // A kept grade that the account lacks links again.
    sent.linked.clear(); sent.cells.length = 0;
    await trial();
    for (const cell of grades) expect(sent.cells.find(c => c.key === cell.key)).toMatchObject({ measures: { size: expect.any(Number) } });
  } finally { stderr.mockRestore(); }
}, 600_000);

it('a finished run that another workspace has is saved to the comparison\'s workspace on the next run and linked there, and nothing runs or is graded again', async () => {
  const root = mkdtempSync(join(tmpdir(), 'method-compare-workspace-'));
  roots.push(root);
  for (const [arm, factor] of [['a', 1], ['b', 2]] as const) {
    mkdirSync(join(root, arm));
    writeFileSync(join(root, arm, 'agent.method'), JSON.stringify({ format: 'method/3.4', name: `Agent ${arm}`, goal: 'Answer.', inputs: { n: { type: 'number' } },
      steps: { answer: { in: { n: 'inputs.n' }, do: { kind: 'run', runtime: 'node', entrypoint: 'answer.mjs' }, out: { value: { type: 'number' } } } }, result: 'value' }));
    writeFileSync(join(root, arm, 'answer.mjs'), `import{readFileSync,appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(join(root, 'ran'))},'x');const{n}=JSON.parse(readFileSync(0,'utf8'));console.log(JSON.stringify({value:n*${factor}}))`);
  }
  writeFileSync(join(root, 'size.mjs'), `import{readFileSync,appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(join(root, 'graded'))},'x');const{output}=JSON.parse(readFileSync(0,'utf8'));console.log(JSON.stringify({score:output/10}))`);
  mkdirSync(join(root, 'inputs'));
  for (const [id, n] of [['one', 1], ['two', 2]] as const) writeFileSync(join(root, 'inputs', `${id}.json`), JSON.stringify({ n }));
  const file = join(root, 'numbers.compare');
  writeFileSync(file, JSON.stringify({ question: 'Which agent gives the larger number?', arms: { a: 'a/agent.method', b: 'b/agent.method' }, difference: 'The factor.',
    inputs: ['inputs/one.json', 'inputs/two.json'], measure: { name: 'size', code: 'size.mjs' }, rule: { margin: 0.1, min_runs: 1 }, runs: 1 }));
  const { inputs, folder } = await compileComparison(file);
  const account = (key: string) => writeFileSync(join(folder, 'account.json'), JSON.stringify({ server: 'https://app.example.test', config_dir: root, account: key, cache_dir: root, comparison_id: `cmp_${'e'.repeat(32)}`, version_number: 1, stage: 'draft', url: '', spec_digest: '' }));
  const comparison = JSON.parse(readFileSync(inputs, 'utf8')).comparison;
  const trial = async () => {
    const planned = await compareStage('trial_plan', { comparison });
    const runs: string[] = [];
    for (const cell of planned.trial_cells as string[]) runs.push((await compareStage('trial_cell', { cell })).trial_run as string);
    const items = (await compareStage('trial_gather', { comparison, trial_runs: runs, trial_done: planned.trial_done })).trial_graded as string[];
    for (const item of items) await compareStage('trial_grade', { item });
  };
  const records = () => Object.fromEntries((sent.plans.at(-1) ?? []).filter(c => c.kind === 'run').map(c => [c.key, readFileSync(join(folder, 'cells', `${c.key}.json`), 'utf8')]));
  // The trial ran while another account was current: its runs are saved in that workspace.
  sent.linked.clear(); sent.cells.length = 0; saving.finished.length = 0;
  account('user_other:org_other');
  await trial();
  const before = { plan: sent.plans.at(-1)!.map(c => c.key), records: records(), ran: readFileSync(join(root, 'ran'), 'utf8'), graded: readFileSync(join(root, 'graded'), 'utf8') };
  expect(saving.finished).toHaveLength(8);
  // The comparison is in another workspace, which has none of them. The next run saves each run there, from its folder.
  account('user_legal:org_legal');
  sent.linked.clear(); sent.cells.length = 0; saving.finished.length = 0;
  await trial();
  expect(saving.finished).toHaveLength(8);
  const plan = sent.plans.at(-1)!;
  for (const cell of plan.filter(c => c.kind === 'run')) expect(sent.cells.find(c => c.key === cell.key)).toMatchObject({ run_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  for (const cell of plan.filter(c => c.kind === 'grade')) expect(sent.cells.find(c => c.key === cell.key)).toMatchObject({ measures: { size: expect.any(Number) } });
  // The same cells and grade keys: no run ran again, no grade was made again, and each run's record is as it finished.
  expect(plan.map(c => c.key)).toEqual(before.plan);
  expect(records()).toEqual(before.records);
  expect(readFileSync(join(root, 'ran'), 'utf8')).toBe(before.ran);
  expect(readFileSync(join(root, 'graded'), 'utf8')).toBe(before.graded);
  // The next run finds every run saved there: nothing is saved again.
  saving.finished.length = 0;
  await trial();
  expect(saving.finished).toHaveLength(0);
}, 600_000);

it('reads what a measure printed beside its score: its items with the right answer, the answer given and a reason, and why it did not score a run', () => {
  expect(measureDetail(JSON.stringify({ score: 0.5, items: [
    { id: 'Invoice 7', expected: 'ACME: 10.00', given: 'ACME: 12.00', right: false, note: ' amount includes the old balance ' },
    { question: 2, expected: { vendor: 'ACME' }, given: null, right: true }, { id: 'Due date', expected: '2026-11-30', given: null, right: null }, { expected: 'no ID' }] }))).toEqual({ items: [
    { id: 'Invoice 7', expected: 'ACME: 10.00', given: 'ACME: 12.00', right: false, note: 'amount includes the old balance' },
    { id: 'Due date', expected: '2026-11-30', given: null, right: null }] });
  // The ID is the first of id, item and question that any item has; a value that is not text is sent as JSON.
  expect(measureDetail(JSON.stringify({ score: 1, items: [{ question: 2, expected: { vendor: 'ACME' }, given: 3, right: true }] }))).toEqual({ items: [{ id: '2', expected: '{"vendor":"ACME"}', given: '3', right: true }] });
  expect(measureDetail(JSON.stringify({ score: null, reason: 'The record has no due date.' }))).toEqual({ not_scored: 'The record has no due date.' });
  expect(measureDetail('0.5')).toEqual({});
  expect(measureDetail('not JSON')).toEqual({});
  expect(measureDetail(undefined)).toEqual({});
  // Long answers are cut, and a grade whose items are too much text for one cell leaves out its last measures.
  const long = JSON.stringify({ score: 0, items: Array.from({ length: 300 }, (_, i) => ({ id: `i${i}`, expected: 'x'.repeat(5000), given: 'y', right: false })) });
  expect(measureDetail(long).items).toHaveLength(200);
  expect(measureDetail(long).items![0]!.expected).toHaveLength(2000);
  expect(Object.keys(gradeDetail({ printed: { first: JSON.stringify({ score: 0, items: [{ id: 'a', expected: 'b', given: 'c', right: false }] }), second: long } }).items!)).toEqual(['first']);
});

it('sends each grade with its measures\' items and each run with its final result, and method publish NAME.compare --records sends the kept records again without running or grading', async () => {
  const root = mkdtempSync(join(tmpdir(), 'method-compare-records-'));
  roots.push(root);
  for (const [arm, factor] of [['a', 1], ['b', 2]] as const) {
    mkdirSync(join(root, arm));
    writeFileSync(join(root, arm, 'agent.method'), JSON.stringify({ format: 'method/3.4', name: `Agent ${arm}`, goal: 'Answer.', inputs: { n: { type: 'number' } },
      steps: { answer: { in: { n: 'inputs.n' }, do: { kind: 'run', runtime: 'node', entrypoint: 'answer.mjs' }, out: { value: { type: 'number' } } } }, result: 'value' }));
    writeFileSync(join(root, arm, 'answer.mjs'), `import{readFileSync,appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(join(root, 'ran'))},'x');const{n}=JSON.parse(readFileSync(0,'utf8'));console.log(JSON.stringify({value:n*${factor}}))`);
  }
  // The right answer is 2 times the input. "double" prints its item; "even" does not score an odd answer, and says why.
  writeFileSync(join(root, 'double.mjs'), `import{readFileSync,appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(join(root, 'graded'))},'x');const{input,output}=JSON.parse(readFileSync(0,'utf8'));
const n=JSON.parse(readFileSync(input,'utf8')).n,right=output===n*2;console.log(JSON.stringify({score:right?1:0,items:[{id:'Number '+n,expected:String(n*2),given:String(output),right,...(right?{}:{note:'not doubled'})}]}))`);
  writeFileSync(join(root, 'even.mjs'), `import{readFileSync}from'node:fs';const{output}=JSON.parse(readFileSync(0,'utf8'));console.log(JSON.stringify(output%2?{score:null,reason:'The answer is odd.'}:{score:1}))`);
  mkdirSync(join(root, 'inputs'));
  for (const [id, n] of [['one', 1], ['two', 2]] as const) writeFileSync(join(root, 'inputs', `${id}.json`), JSON.stringify({ n }));
  const file = join(root, 'numbers.compare');
  writeFileSync(file, JSON.stringify({ question: 'Which agent doubles the number?', arms: { a: 'a/agent.method', b: 'b/agent.method' }, difference: 'The factor.',
    inputs: ['inputs/one.json', 'inputs/two.json'], measure: { name: 'double', code: 'double.mjs' }, other_measures: [{ name: 'even', description: 'The answer is even.', code: 'even.mjs' }],
    rule: { margin: 0.1, min_runs: 1 }, runs: 1 }));
  const { inputs, folder } = await compileComparison(file);
  writeFileSync(join(folder, 'account.json'), JSON.stringify({ server: 'https://app.example.test', config_dir: root, account: 'user_legal:org_legal', cache_dir: root, comparison_id: `cmp_${'e'.repeat(32)}`, version_number: 1, stage: 'done', url: 'https://app.example.test/comparisons/cmp', spec_digest: '' }));
  const comparison = JSON.parse(readFileSync(inputs, 'utf8')).comparison;
  sent.linked.clear(); sent.cells.length = 0; sent.again.length = 0; sent.files.clear(); sent.refuse.clear(); sent.uploads = 0;
  const planned = await compareStage('trial_plan', { comparison });
  const runs: string[] = [];
  for (const cell of planned.trial_cells as string[]) runs.push((await compareStage('trial_cell', { cell })).trial_run as string);
  for (const item of (await compareStage('trial_gather', { comparison, trial_runs: runs, trial_done: planned.trial_done })).trial_graded as string[]) await compareStage('trial_grade', { item });
  const plan = sent.plans.at(-1)!, cellOf = (arm: string, input: string, kind: string, list: any[]) => list.find(c => c.key === plan.find(p => p.arm === arm && p.input === `inputs/${input}.json` && p.kind === kind && p.repeat === 0)!.key);
  const text = (value: string) => ({ sha256: createHash('sha256').update(value).digest('hex'), bytes: Buffer.byteLength(value) });
  // As the comparison runs: a run goes up with its final result, and a grade with each measure's items and reasons.
  expect(cellOf('a', 'one', 'run', sent.cells)).toMatchObject({ result: text('1') });
  expect(cellOf('a', 'one', 'grade', sent.cells)).toEqual({ key: expect.any(String), measures: { double: 0 }, not_scored: { even: 'The answer is odd.' },
    items: { double: [{ id: 'Number 1', expected: '2', given: '1', right: false, note: 'not doubled' }] } });
  expect(cellOf('b', 'two', 'grade', sent.cells)).toEqual({ key: expect.any(String), measures: { double: 1, even: 1 }, items: { double: [{ id: 'Number 2', expected: '4', given: '4', right: true }] } });

  // The records again, later: every run and grade of this computer, from the kept records. The account has no
  // transcript yet, so each goes up when the account asks for it; a cell of another version is left out.
  const ran = readFileSync(join(root, 'ran'), 'utf8'), graded = readFileSync(join(root, 'graded'), 'utf8');
  const other = plan.find(p => p.arm === 'b' && p.kind === 'grade' && p.repeat === 1)!.key;
  sent.refuse.add(other);
  // These agents are scripts, which leave no transcript. One run gets one, as an agent's run has.
  const withTranscript = join(folder, 'cells', `${cellOf('a', 'one', 'run', plan).key}.json`);
  writeFileSync(join(root, 'transcript.jsonl'), '{"i":0,"role":"user","kind":"prompt","text":"Double 1."}\n');
  writeFileSync(withTranscript, JSON.stringify({ ...JSON.parse(readFileSync(withTranscript, 'utf8')), transcript_jsonl: join(root, 'transcript.jsonl') }));
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  let printed = '';
  try { await publishComparison(['publish', file, '--records']); printed = out.mock.calls.map(call => String(call[0])).join(''); } finally { out.mockRestore(); }
  const said = JSON.parse(printed);
  const runCells = plan.filter(p => p.kind === 'run'), gradeCells = plan.filter(p => p.kind === 'grade');
  expect(said).toMatchObject({ version_number: 1, sent: { runs: runCells.length, grades: gradeCells.length - 1, grades_with_items: gradeCells.length - 1 }, left_out: ['1 belong to another version of the file'] });
  expect(said.next).toMatch(/^The page now lists each wrong answer/);
  expect(cellOf('a', 'one', 'run', sent.again)).toMatchObject({ run_id: expect.stringMatching(/^[0-9a-f-]{36}$/), result: text('1'), transcript: { sha256: expect.any(String) } });
  expect(cellOf('a', 'one', 'grade', sent.again)).toEqual(cellOf('a', 'one', 'grade', sent.cells));
  expect(sent.again.map(c => c.key).sort()).toEqual(plan.map(p => p.key).filter(key => key !== other).sort());
  // A second time the account has every transcript: only the small results go up.
  const uploads = sent.uploads;
  sent.again.length = 0; sent.uploads = 0;
  const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try { await publishComparison(['publish', file, '--records']); } finally { quiet.mockRestore(); }
  expect(uploads).toBe(runCells.length + 1);
  expect(sent.uploads).toBe(runCells.length);
  expect(readFileSync(join(root, 'ran'), 'utf8')).toBe(ran);
  expect(readFileSync(join(root, 'graded'), 'utf8')).toBe(graded);
  // A comparison that never ran here has nothing to send.
  writeFileSync(join(root, 'new.compare'), readFileSync(file, 'utf8'));
  await expect(publishComparison(['publish', join(root, 'new.compare'), '--records'])).rejects.toThrow(/has no records to send/);
}, 600_000);

it('method regrade NAME.compare grades the kept runs again with a changed measure under another build, as a new version, and runs no agent', async () => {
  const { comparisonBuild } = await import('../../packages/sdk/src/compare-build.js');
  const { regradeComparison } = await import('../../packages/sdk/src/compare.js');
  const build = comparisonBuild.current;
  const root = mkdtempSync(join(tmpdir(), 'method-compare-regrade-'));
  roots.push(root);
  for (const [arm, factor] of [['a', 1], ['b', 2]] as const) {
    mkdirSync(join(root, arm));
    writeFileSync(join(root, arm, 'agent.method'), JSON.stringify({ format: 'method/3.4', name: `Agent ${arm}`, goal: 'Answer.', inputs: { n: { type: 'number' } },
      steps: { answer: { in: { n: 'inputs.n' }, do: { kind: 'run', runtime: 'node', entrypoint: 'answer.mjs' }, out: { value: { type: 'number' } } } }, result: 'value' }));
    writeFileSync(join(root, arm, 'answer.mjs'), `import{readFileSync,appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(join(root, 'ran'))},'x');const{n}=JSON.parse(readFileSync(0,'utf8'));console.log(JSON.stringify({value:n*${factor}}))`);
  }
  const measure = (answer: string) => `import{readFileSync,appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(join(root, 'graded'))},'x');const{input,output}=JSON.parse(readFileSync(0,'utf8'));
const n=JSON.parse(readFileSync(input,'utf8')).n,right=output===n*2,answer=${answer};console.log(JSON.stringify({score:right?1:0,items:[{id:'Number '+n,expected:answer(n*2),given:answer(output),right}]}))`;
  writeFileSync(join(root, 'double.mjs'), measure('v=>String(v)'));
  mkdirSync(join(root, 'inputs'));
  for (const [id, n] of [['one', 1], ['two', 2]] as const) writeFileSync(join(root, 'inputs', `${id}.json`), JSON.stringify({ n }));
  const file = join(root, 'numbers.compare');
  writeFileSync(file, JSON.stringify({ question: 'Which agent doubles the number?', arms: { a: 'a/agent.method', b: 'b/agent.method' }, difference: 'The factor.',
    inputs: ['inputs/one.json', 'inputs/two.json'], measure: { name: 'double', code: 'double.mjs' }, rule: { margin: 0.1, min_runs: 1 }, runs: 2 }));
  try {
    // The comparison runs with one build: two runs of each arm on each input, graded with answers as text.
    const { inputs, folder } = await compileComparison(file);
    writeFileSync(join(folder, 'account.json'), JSON.stringify({ server: 'https://app.example.test', config_dir: root, account: 'user_legal:org_legal', cache_dir: root, comparison_id: `cmp_${'e'.repeat(32)}`, version_number: 1, stage: 'draft', url: 'https://app.example.test/comparisons/cmp', spec_digest: '' }));
    const comparison = JSON.parse(readFileSync(inputs, 'utf8')).comparison;
    sent.linked.clear(); sent.cells.length = 0; sent.stages.length = 0;
    const planned = await compareStage('trial_plan', { comparison });
    const runs: string[] = [];
    for (const cell of planned.trial_cells as string[]) runs.push((await compareStage('trial_cell', { cell })).trial_run as string);
    for (const item of (await compareStage('trial_gather', { comparison, trial_runs: runs, trial_done: planned.trial_done })).trial_graded as string[]) await compareStage('trial_grade', { item });
    const first = sent.plans.at(-1)!, keys = (plan: any[], kind: string) => plan.filter(p => p.kind === kind).map(p => p.key).sort();
    expect(keys(first, 'run')).toHaveLength(8);
    const ran = readFileSync(join(root, 'ran'), 'utf8'), graded = readFileSync(join(root, 'graded'), 'utf8'), specs = sent.specs.length;

    // Later, a newer build of the Method code, and the measure now prints each answer as a table.
    comparisonBuild.current = () => 'a-newer-build';
    // The account saves a changed file as a new draft version, and answers the same version for the same file.
    const account = JSON.parse(readFileSync(join(folder, 'account.json'), 'utf8')), versions: string[] = [];
    const save = (stage?: string) => (target: string) => {
      const spec = JSON.stringify(sent.specs.at(-1));
      if (!versions.includes(spec)) versions.push(spec);
      const saved = { ...account, version_number: versions.indexOf(spec) + 2, stage: stage ?? 'draft' };
      writeFileSync(join(target, 'account.json'), JSON.stringify(saved));
      return saved;
    };
    // Without the save, nothing is graded: the grades would go to the version that ran.
    await expect(regradeComparison(['regrade', file])).rejects.toThrow(/could not be saved in its workspace, so nothing was graded again/);
    expect(readFileSync(join(root, 'graded'), 'utf8')).toBe(graded);
    sent.specs.pop();
    sent.save = save();
    writeFileSync(join(root, 'double.mjs'), measure('v=>({columns:["Number"],rows:[[v]]})'));
    sent.cells.length = 0; sent.stages.length = 0;
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let printed = '';
    try { await regradeComparison(['regrade', file]); printed = out.mock.calls.map(call => String(call[0])).join(''); } finally { out.mockRestore(); }
    expect(JSON.parse(printed)).toMatchObject({ version_number: 2, graded_again: { runs: 8, grades: 8, agents_run: 0 }, answer: expect.stringContaining('Agent b') });
    // No agent ran. Each run was graded once more.
    expect(readFileSync(join(root, 'ran'), 'utf8')).toBe(ran);
    expect(readFileSync(join(root, 'graded'), 'utf8')).toHaveLength(graded.length + 8);
    // The new version plans the same run cells and new grade cells, and says which build ran and which graded.
    const second = sent.plans.at(-1)!;
    expect(keys(second, 'run')).toEqual(keys(first, 'run'));
    expect(keys(second, 'grade').some(key => keys(first, 'grade').includes(key))).toBe(false);
    expect(sent.specs).toHaveLength(specs + 1);
    expect(sent.specs.at(-1).method_rules.at(-1).text).toMatch(/^Execution build: (?!a-newer-build)\w+\. The runs of this version are the kept runs of that build; no agent ran again\. Its measures graded them again with build a-newer-build \(method regrade\)\.$/);
    expect(sent.stages.map(stage => stage.stage)).toEqual(['trial', 'running', 'done']);
    expect(sent.stages.at(-1).decision).toMatchObject({ arm: 'b' });
    const grade = sent.cells.find(cell => cell.key === second.find(p => p.kind === 'grade' && p.arm === 'a' && p.input === 'inputs/one.json' && p.repeat === 0)!.key);
    expect(grade).toMatchObject({ measures: { double: 0 }, items: { double: [{ id: 'Number 1', expected: '{"columns":["Number"],"rows":[[2]]}', given: '{"columns":["Number"],"rows":[[1]]}', right: false }] } });

    // The same file again: the account answers the version that is done, and nothing is graded.
    sent.save = save('done');
    await expect(regradeComparison(['regrade', file])).rejects.toThrow(/is graded already: no measure and no expected answer changed since/);
    expect(readFileSync(join(root, 'graded'), 'utf8')).toHaveLength(graded.length + 8);
    sent.specs.pop();
    sent.save = save();
    // A changed arm is refused before anything is saved: its kept runs are runs of another agent.
    const answer = readFileSync(join(root, 'a', 'answer.mjs'), 'utf8');
    writeFileSync(join(root, 'a', 'answer.mjs'), `${answer}\n// changed`);
    await expect(regradeComparison(['regrade', file])).rejects.toThrow(/cannot be graded again from its kept runs\. The arm a changed since it ran\. method regrade runs no agent\. To test the change, run the comparison: method run numbers\.compare/);
    expect(sent.specs).toHaveLength(specs + 1);
    writeFileSync(join(root, 'a', 'answer.mjs'), answer);

    // The file is prepared under the newer build (a publish, or a run that has not finished): the plan of the kept runs stays, and a regrade still finds them.
    await compileComparison(file);
    expect(JSON.parse(JSON.parse(readFileSync(inputs, 'utf8')).comparison).implementation).toBe('a-newer-build');
    writeFileSync(join(root, 'double.mjs'), measure('v=>({columns:["Value"],rows:[[v]]})'));
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try { await regradeComparison(['regrade', file]); } finally { quiet.mockRestore(); }
    expect(keys(sent.plans.at(-1)!, 'run')).toEqual(keys(first, 'run'));
    expect(readFileSync(join(root, 'ran'), 'utf8')).toBe(ran);
    // A comparison that never ran here has nothing to grade again.
    writeFileSync(join(root, 'new.compare'), readFileSync(file, 'utf8'));
    await expect(regradeComparison(['regrade', join(root, 'new.compare')])).rejects.toThrow(/has no kept runs to grade again/);
  } finally { comparisonBuild.current = build; }
}, 600_000);
