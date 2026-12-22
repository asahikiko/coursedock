import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { serve } from '@hono/node-server';
import { openMemoryDatabase } from '../src/db/index.ts';
import { usersRepo } from '../src/db/users.ts';
import { tokensRepo } from '../src/db/tokens.ts';
import { threadsRepo } from '../src/db/threads.ts';
import { messagesRepo } from '../src/db/messages.ts';
import { usageRepo } from '../src/db/usage.ts';
import { courseInfoRepo } from '../src/db/course-info.ts';
import { libraryRepo } from '../src/db/library.ts';
import { announcementsRepo } from '../src/db/announcements.ts';
import { AttemptRegistry } from '../src/chat/attempts.ts';
import { assignmentsRepo } from '../src/assignments/repo.ts';
import { groupsRepo } from '../src/db/groups.ts';
import { apiKeysRepo } from '../src/db/api-keys.ts';
import { scoresRepo } from '../src/grading/repo.ts';
import { createAvatarStore } from '../src/profile/avatars.ts';
import { loadEnv } from '../src/env.ts';
import { loadCourseConfig, routeId, routesForActor, type CourseConfig } from '../src/config/load.ts';
import { RelayGrants } from '../src/relay/grants.ts';
import { createRelayApp } from '../src/relay/server.ts';
import { TurnBroker } from '../src/chat/broker.ts';
import { EventBus } from '../src/events/bus.ts';
import { ConnectorRegistry } from '../src/connectors/index.ts';
import { createApp } from '../src/app.ts';
import type { AppDeps } from '../src/deps.ts';
import { startFakeProvider } from './fake-provider.ts';
import { BankError, parseBank } from '../src/exams/bank.ts';
import { banksDir, listBanks, readBank, saveBank } from '../src/exams/banks.ts';
import { bankKeyFor, composition, drawPaper, letterFor } from '../src/exams/paper.ts';
import { parseChoice, parseProblemMessage } from '../src/exams/protocol.ts';
import { CLARIFIER_INSTRUCTIONS, buildCall, candidateRoutes, clarifierEffort, fullText, textDelta } from '../src/exams/clarifier.ts';
import { deliverDueExams, phaseOf } from '../src/exams/service.ts';
import { examsOf } from '../src/exams/repo.ts';

/**
 * A made-up bank in the format of the instructors' file: two sections, each with two
 * multiple-choice and two short-answer questions. The words KEY-, RUBRIC-, WHY-, SRC- and
 * CONCEPT- mark what must never reach a student or a model.
 */
const mcq = (id: string, stem: string, choices: [string, string, string, string], key: 'A' | 'B' | 'C' | 'D') => `### ${id} · MCQ
*Source — SRC-${id}*

**Concept.** CONCEPT-${id}

**Question.** ${stem}

A. ${choices[0]}
B. ${choices[1]}
C. ${choices[2]}
D. ${choices[3]}

**Answer.** ${key}. **Rubric.** RUBRIC-${id} 2 points for ${key}, otherwise 0.

**Explanation.** WHY-${id} because.
`;
const short = (id: string, stem: string) => `### ${id} · Short answer
*Source — SRC-${id}*

**Concept.** CONCEPT-${id}

**Question.** ${stem}

**Answer.** KEY-${id} the model answer.

**Rubric.** RUBRIC-${id} 1 point for each half.

**Explanation.** WHY-${id} because.
`;
const CORRECT: Record<string, string> = { Q01: 'two', Q03: 'blue', Q05: 'a square', Q07: 'north' };
const BANK_LETTER: Record<string, string> = { Q01: 'B', Q03: 'D', Q05: 'A', Q07: 'C' };
const SECRET = /KEY-|RUBRIC-|WHY-|SRC-|CONCEPT-|\*\*Answer/;
const BANK = `# Test bank

Instructor copy. Each question is worth **2 points**.

## Part 1 — Numbers (4 questions)

Assignment reference: [P1.pdf](</tmp/P1.pdf>)

${mcq('Q01', 'What is \\(1+1\\)?', ['one', 'two', 'three', 'four'], 'B')}
${short('Q02', 'Explain why \\(x^2\\ge0\\).')}
${mcq('Q03', 'Which colour is the sky?', ['red', 'green', 'yellow', 'blue'], 'D')}
${short('Q04', 'Compute the mean of 1, 2, 3 and say what it measures.')}
## Part 2 — Shapes (4 questions)

${mcq('Q05', 'Which shape has four equal sides?', ['a square', 'a circle', 'a line', 'a point'], 'A')}
${short('Q06', 'Define a triangle.')}
${mcq('Q07', 'Which way does a compass needle point?', ['east', 'south', 'north', 'west'], 'C')}
${short('Q08', 'State the Pythagorean theorem.')}
`;

let dataDir: string;
let fake: Awaited<ReturnType<typeof startFakeProvider>>;
const servers: Array<ReturnType<typeof serve>> = [];
beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8exam-'));
  fake = await startFakeProvider({ port: 0, reply: 'A general explanation, nothing about the answer.' });
});
afterAll(async () => { await fake.close(); for (const s of servers) s.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const minute = 60 * 1000;
const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

type Item = { position: number; qid: string; kind: 'mcq' | 'short'; points: string; chatId: number; choices: number; answer: null | { choice: string | null; text: string; revisions: number }; asked: number };

async function makeApp(extra: Record<string, string> = {}, opts: { deadWires?: Array<'responses' | 'chat' | 'anthropic'>; providerPort?: number; examAssistant?: CourseConfig['examAssistant'] } = {}) {
  const configDir = path.join(import.meta.dirname, 'fixtures/config-fake');
  const config = loadCourseConfig(configDir, { FAKE_API_KEY: 'k' });
  // The fixture sets no exam assistant route; a test that wants the course's exception names one.
  if (opts.examAssistant) config.examAssistant = opts.examAssistant;
  // The fixture points at :3199 for the dev script; the test uses its own provider, and a dead port stands for a provider that is down.
  const live = `http://127.0.0.1:${opts.providerPort ?? fake.port}`;
  const dead = 'http://127.0.0.1:1';
  const wire = (w: 'responses' | 'chat' | 'anthropic', suffix: string) => `${opts.deadWires?.includes(w) ? dead : live}${suffix}`;
  config.providers.fake!.endpoints = { responses: wire('responses', '/v1'), chat: wire('chat', '/v1'), anthropic: wire('anthropic', '') };
  const grants = new RelayGrants();
  const relay = createRelayApp(config, grants);
  const relayPort = await new Promise<number>((resolve) => { servers.push(serve({ fetch: relay.fetch, port: 0, hostname: '127.0.0.1' }, (info) => resolve(info.port))); });
  const env = loadEnv({ DATA_DIR: dataDir, CONFIG_DIR: configDir, ADMIN_EMAILS: 'admin@example.com', SANDBOX_MODE: 'none', RELAY_PORT: String(relayPort), ...extra });
  const db = openMemoryDatabase();
  const deps: AppDeps = {
    env, config, db,
    users: usersRepo(db), tokens: tokensRepo(db), threads: threadsRepo(db), messages: messagesRepo(db), usage: usageRepo(db),
    courseInfo: courseInfoRepo(db), library: libraryRepo(db), announcements: announcementsRepo(db), assignments: assignmentsRepo(db), groups: groupsRepo(db), apiKeys: apiKeysRepo(db), scores: scoresRepo(db), avatars: createAvatarStore(dataDir),
    grants, broker: new TurnBroker(), bus: new EventBus(), connectors: new ConnectorRegistry(), attempts: new AttemptRegistry(),
  };
  const { app, clarifier } = createApp(deps);
  const hash = bcrypt.hashSync('pass1234', 4);
  const user = (email: string, over: Partial<{ affiliation: string | null; staffRole: 'student' | 'institute_ta'; enrollmentStatus: 'confirmed' | 'audit' }> = {}) => {
    const id = deps.users.create({ email, passwordHash: hash, affiliation: 'affiliation' in over ? over.affiliation! : 'demo', staffRole: over.staffRole, enrollmentStatus: over.enrollmentStatus });
    const cookie = `tabot_token=${deps.tokens.issue(id)}`;
    const call = (url: string, init: RequestInit = {}) => app.request(url, { ...init, headers: { cookie, ...(init.body && !(init.body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) } });
    const json = async (url: string, init: RequestInit = {}) => { const r = await call(url, init); return { status: r.status, body: await r.json().catch(() => ({})) as any }; };
    /** Sends a chat message and reads the turn's stream to its end: the reply text, or the refusal. */
    const say = async (chatId: number, content: string) => {
      const r = await call(`/api/threads/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ content }) });
      if (!(r.headers.get('content-type') ?? '').includes('text/event-stream')) return { status: r.status, body: await r.json().catch(() => ({})) as any, reply: '', events: [] as any[] };
      const events = (await r.text()).split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean).map((l) => JSON.parse(l));
      return { status: r.status, body: {} as any, reply: String(events.find((e) => e.type === 'done')?.content ?? ''), events };
    };
    /** Starts the exam and returns the problems of the paper, in this student's order. */
    const start = async (examId: number): Promise<Item[]> => {
      const r = await json(`/api/exams/${examId}/start`, { method: 'POST' });
      expect([200, 201]).toContain(r.status);
      return r.body.exam.items;
    };
    /** A problem as this student reads it: the first message of its session. */
    const read = async (item: Pick<Item, 'chatId'>) => shown((await json(`/api/threads/${item.chatId}`)).body.messages[0].content);
    const mine = async (examId: number) => (await json(`/api/exams/${examId}`)).body.exam;
    return { id, email, cookie, call, json, say, start, read, mine };
  };
  const admin = user('admin@example.com', { affiliation: null });
  const exam = (over: Record<string, unknown> = {}) => ({ title: 'Final exam', bank: BANK, opensAt: at(-minute), closesAt: at(60 * minute), audience: { type: 'institutes', institutes: ['demo'] }, clarificationLimit: 3, ...over });
  /** A published exam. Create its takers first: publishing delivers to whoever is in the audience then. */
  const publish = async (over: Record<string, unknown> = {}) => {
    const created = await admin.json('/api/exams/manage', { method: 'POST', body: JSON.stringify(exam(over)) });
    expect(created.status).toBe(201);
    const id = created.body.exam.id as number;
    const published = await admin.json(`/api/exams/manage/${id}/publish`, { method: 'POST' });
    expect(published.status).toBe(200);
    return id;
  };
  const hubOf = (examId: number, userId: number) => deps.threads.examChatFor(examId, userId)!.id;
  return { app, deps, clarifier, user, admin, exam, publish, hubOf };
}

/** What a problem's opening message shows: its id and kind, and the choices under the letters this student sees. */
function shown(text: string) {
  const h = /^### (Q\d+) · (Multiple choice|Short answer) · (.*)$/m.exec(text)!;
  const choices = [...text.matchAll(/^- \*\*([A-D])\.\*\* (.*)$/gm)].map((m) => ({ letter: m[1]!, text: m[2]! }));
  return { qid: h[1]!, kind: h[2] === 'Multiple choice' ? 'mcq' as const : 'short' as const, points: h[3]!, choices, text };
}

describe('the bank file', () => {
  it('reads sections, kinds, stems, choices, keys, rubrics and explanations, and takes the points from the preamble', () => {
    const bank = parseBank(BANK);
    expect(bank.map((q) => q.qid)).toEqual(['Q01', 'Q02', 'Q03', 'Q04', 'Q05', 'Q06', 'Q07', 'Q08']);
    expect(bank.map((q) => q.kind)).toEqual(['mcq', 'short', 'mcq', 'short', 'mcq', 'short', 'mcq', 'short']);
    expect(new Set(bank.slice(0, 4).map((q) => q.section))).toEqual(new Set(['Part 1 — Numbers']));
    expect(bank[4]!.section).toBe('Part 2 — Shapes');
    const q1 = bank[0]!;
    expect(q1).toMatchObject({ number: 1, concept: 'CONCEPT-Q01', source: 'SRC-Q01', prompt: 'What is \\(1+1\\)?', answerKey: 'B', pointsMilli: 2000 });
    expect(q1.choices).toEqual([{ key: 'A', text: 'one' }, { key: 'B', text: 'two' }, { key: 'C', text: 'three' }, { key: 'D', text: 'four' }]);
    expect(q1.rubric).toBe('RUBRIC-Q01 2 points for B, otherwise 0.');
    expect(q1.explanation).toBe('WHY-Q01 because.');
    // The answer, rubric, explanation and source never spill into what a student is shown.
    for (const q of bank) expect(`${q.prompt} ${q.choices.map((c) => c.text).join(' ')}`).not.toMatch(SECRET);
    expect(bank[1]).toMatchObject({ kind: 'short', answerKey: null, answer: 'KEY-Q02 the model answer.', choices: [] });
  });
  it('reads a bank without sections, with unpadded ids, a labelled source and plain "worth 2 points"', () => {
    const flat = `# Revised\n\nEach question is worth 3 points.\n\n### Q1 · Short answer\n\n**Source.** SRC-1\n\n**Concept.** CONCEPT-1\n\n**Question.** Why?\n\n**Answer.** KEY-1\n\n**Rubric.** RUBRIC-1\n\n**Explanation.** WHY-1\n\n### Q2 · MCQ\n*Source — SRC-2*\n\n**Concept.** CONCEPT-2\n\n**Question.** Which?\n\nA. this\nB. that\n\n**Answer.** B.\n\n**Rubric.** RUBRIC-2\n\n**Explanation.** WHY-2\n`;
    const bank = parseBank(flat);
    expect(bank.map((q) => [q.qid, q.number, q.section, q.kind, q.pointsMilli])).toEqual([['Q1', 1, '', 'short', 3000], ['Q2', 2, '', 'mcq', 3000]]);
    expect(bank[0]).toMatchObject({ source: 'SRC-1', concept: 'CONCEPT-1', prompt: 'Why?', answer: 'KEY-1' });
    expect(bank[1]).toMatchObject({ source: 'SRC-2', answerKey: 'B', rubric: 'RUBRIC-2', prompt: 'Which?' });
    // With no sections, a paper of the whole bank holds every problem of each kind.
    expect(composition(bank.map((q) => ({ section: q.section, kind: q.kind })), 2).map((s) => [s.kind, s.count])).toEqual([['short', 1], ['mcq', 1]]);
  });
  it('refuses a bank with a problem and names every one', () => {
    const broken = BANK.replace('**Answer.** B. **Rubric.**', '**Answer.** E. **Rubric.**').replace('### Q06 · Short answer', '### Q06 · Essay').replace('### Q08 · Short answer', '### Q07 · Short answer');
    let problems: string[] = [];
    try { parseBank(broken); } catch (err) { problems = (err as BankError).problems; }
    expect(problems).toHaveLength(3);
    expect(problems.join('\n')).toMatch(/Q01.*must be the letter of one choice/);
    expect(problems.join('\n')).toMatch(/Q06.*MCQ.*Short answer/);
    expect(problems.join('\n')).toMatch(/Q07.*used twice/);
    expect(() => parseBank('# nothing here')).toThrow(BankError);
  });
});

describe('the bank file, read strictly', () => {
  const problemsOf = (bank: string): string[] => { try { parseBank(bank); return []; } catch (err) { return (err as BankError).problems; } };
  it('never drops or merges a question it cannot read', () => {
    // A heading it does not recognise is a problem, not more text for the question above it.
    expect(problemsOf(BANK.replace('### Q06 · Short answer', '### Question six · Short answer')).join('\n')).toMatch(/line \d+: .*is not a question heading/);
    expect(problemsOf(BANK.replace('### Q06 · Short answer', '## Q06 · Short answer')).join('\n')).toMatch(/looks like a question but has two # signs/);
    // A section that says how many questions it holds is held to it.
    expect(problemsOf(BANK.replace('## Part 2 — Shapes (4 questions)', '## Part 2 — Shapes (5 questions)'))).toEqual([expect.stringMatching(/"Part 2 — Shapes" says 5 questions but 4 were found/)]);
    expect(problemsOf(BANK.replace('**Answer.** KEY-Q06 the model answer.', '**Answer.** KEY-Q06 the model answer.\n\n**Answer.** another'))).toEqual([expect.stringMatching(/Q06.*appears twice/)]);
  });
  it('takes a field label only as written, so bold words in a question do not cut it short', () => {
    const bank = parseBank(BANK
      .replace('Define a triangle.', 'Define a triangle and give a short **explanation** of why it has three **Answer** choices.')
      .replace('RUBRIC-Q06 1 point for each half.', 'RUBRIC-Q06 1 point for the definition. 1 point for the **explanation**.'));
    const q6 = bank.find((q) => q.qid === 'Q06')!;
    expect(q6.prompt).toBe('Define a triangle and give a short **explanation** of why it has three **Answer** choices.');
    expect(q6.rubric).toBe('RUBRIC-Q06 1 point for the definition. 1 point for the **explanation**.');
    expect(q6.explanation).toBe('WHY-Q06 because.');
  });
  it('keeps the source line out of what students see, wherever it stands', () => {
    const moved = BANK.replace('*Source — SRC-Q02*\n\n**Concept.** CONCEPT-Q02', '**Concept.** CONCEPT-Q02\n*Source — SRC-Q02*');
    expect(moved).not.toBe(BANK);
    expect(parseBank(moved).find((q) => q.qid === 'Q02')).toMatchObject({ concept: 'CONCEPT-Q02', source: 'SRC-Q02' });
  });
  it('reads the points whichever word is bold, and refuses a key that is not one letter', () => {
    expect(parseBank(BANK.replace('worth **2 points**', 'worth **3** points'))[0]!.pointsMilli).toBe(3000);
    expect(problemsOf(BANK.replace('**Answer.** B. **Rubric.**', '**Answer.** B or C. **Rubric.**')).join('\n')).toMatch(/Q01.*must be the letter of one choice/);
    expect(parseBank(BANK.replace('**Answer.** B. **Rubric.**', '**Answer.** B. two **Rubric.**'))[0]!.answerKey).toBe('B');
  });
  it('refuses a choice that points at other choices, unless the question keeps its order', () => {
    for (const text of ['None of the above', 'Both A and B', 'all of the above', 'A and C', 'Neither of these']) {
      const bank = BANK.replace('D. four\n', `D. ${text}  \n`);
      expect(bank, text).not.toBe(BANK);
      expect(problemsOf(bank), text).toEqual([expect.stringMatching(/Q01.*choice D.*refers to other choices.*fixed order/)]);
      const fixed = parseBank(bank.replace('### Q01 · MCQ', '### Q01 · MCQ · fixed order'));
      expect(fixed[0]).toMatchObject({ fixedOrder: true, answerKey: 'B' });
    }
    // Words that merely sound alike are fine.
    const alike = BANK.replace('D. four\n', 'D. Models A and B agree above the threshold\n');
    expect(alike).not.toBe(BANK);
    expect(problemsOf(alike)).toEqual([]);
    expect(parseBank(BANK)[0]!.fixedOrder).toBe(false);
    // A fixed-order question is lettered as in the bank on every paper; the others still are not.
    const drawn = parseBank(BANK.replace('### Q01 · MCQ', '### Q01 · MCQ · fixed order')).map((q, i) => ({ id: i + 1, section: q.section, kind: q.kind, choiceKeys: q.choices.map((c) => c.key), fixedOrder: q.fixedOrder }));
    const orders = new Set<string>();
    for (let n = 0; n < 30; n++) for (const item of drawPaper(drawn, 8, `f${n}`)) {
      if (item.questionId === 1) expect(item.choiceOrder).toEqual(['A', 'B', 'C', 'D']); else if (item.choiceOrder.length) orders.add(item.choiceOrder.join(''));
    }
    expect(orders.size).toBeGreaterThan(5);
  });
});

describe('base problem sets on the server', () => {
  it('are kept under the data folder, listed with how they parse, and read by plain name only', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8banks-'));
    try {
      expect(listBanks(dir)).toEqual([]);
      expect(saveBank(dir, 'final.md', BANK)).toBe(true);
      expect(saveBank(dir, 'broken.md', '# nothing here')).toBe(true);
      expect(fs.statSync(path.join(banksDir(dir), 'final.md')).mode & 0o777).toBe(0o600);
      fs.writeFileSync(path.join(banksDir(dir), 'notes.pdf'), 'x');
      const listed = listBanks(dir);
      expect(listed.map((b) => b.name).sort()).toEqual(['broken.md', 'final.md']);
      expect(listed.find((b) => b.name === 'final.md')).toMatchObject({ questions: 8, mcq: 4, short: 4, problems: [] });
      expect(listed.find((b) => b.name === 'broken.md')!.problems[0]).toMatch(/No question found/);
      expect(readBank(dir, 'final.md')).toBe(BANK);
      // A name is a file in that folder, nothing else.
      for (const name of ['../final.md', 'sub/final.md', '.hidden.md', 'final', '/etc/passwd', 'final.md/..']) {
        expect(readBank(dir, name), name).toBeNull();
        expect(saveBank(dir, name, BANK), name).toBe(false);
      }
      expect(readBank(dir, 'missing.md')).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('drawing a paper', () => {
  const bank = parseBank(BANK).map((q, i) => ({ id: i + 1, section: q.section, kind: q.kind, choiceKeys: q.choices.map((c) => c.key) }));
  it('gives every student the same mix, decided by the bank and the size alone', () => {
    expect(composition(bank, 4).map((s) => s.count)).toEqual([1, 1, 1, 1]);
    // Six of eight: the two extra go to fixed strata, never to chance.
    const six = composition(bank, 6);
    expect(six.reduce((n, s) => n + s.count, 0)).toBe(6);
    expect(composition(bank, 6)).toEqual(six);
    expect(composition(bank, 99).reduce((n, s) => n + s.count, 0)).toBe(8);
    for (let n = 0; n < 40; n++) {
      const paper = drawPaper(bank, 6, `seed-${n}`);
      const counts = six.map((s) => paper.filter((i) => { const q = bank.find((b) => b.id === i.questionId)!; return q.section === s.section && q.kind === s.kind; }).length);
      expect(counts).toEqual(six.map((s) => s.count));
      expect(new Set(paper.map((i) => i.questionId)).size).toBe(6);
    }
  });
  it('is reproducible from its seed, differs between seeds, and letters each multiple-choice question with a permutation of its choices', () => {
    expect(drawPaper(bank, 4, 'a')).toEqual(drawPaper(bank, 4, 'a'));
    const papers = Array.from({ length: 30 }, (_, n) => drawPaper(bank, 8, `s${n}`));
    expect(new Set(papers.map((p) => p.map((i) => i.questionId).join(','))).size).toBeGreaterThan(20);
    const orders = new Set<string>();
    for (const p of papers) for (const i of p) {
      const q = bank.find((b) => b.id === i.questionId)!;
      if (q.kind === 'short') { expect(i.choiceOrder).toEqual([]); continue; }
      expect([...i.choiceOrder].sort()).toEqual(['A', 'B', 'C', 'D']);
      orders.add(i.choiceOrder.join(''));
    }
    expect(orders.size).toBeGreaterThan(10);
  });
  it('maps a student letter to the bank choice and back', () => {
    const order = ['C', 'A', 'D', 'B'];
    expect(bankKeyFor(order, 'A')).toBe('C');
    expect(bankKeyFor(order, 'd')).toBe('B');
    expect(bankKeyFor(order, 'E')).toBeNull();
    expect(letterFor(order, 'B')).toBe('D');
    expect(letterFor(order, 'Z')).toBeNull();
  });
});

describe('a message in a problem session', () => {
  it('is an answer when it starts with Answer:, in any case and spacing', () => {
    expect(parseProblemMessage('Answer: B')).toEqual({ kind: 'answer', text: 'B' });
    expect(parseProblemMessage('  answer：  the mean is 2\nbecause it balances')).toEqual({ kind: 'answer', text: 'the mean is 2\nbecause it balances' });
    expect(parseProblemMessage('Answer:   ')).toEqual({ kind: 'empty' });
    // The form of the exam instructions still works: a correction is an answer, named or not.
    expect(parseProblemMessage('Correction: Q17, Answer: C')).toEqual({ kind: 'correction', number: 17, text: 'C' });
    expect(parseProblemMessage('correction: q03 answer: 1/2')).toEqual({ kind: 'correction', number: 3, text: '1/2' });
    expect(parseProblemMessage('Correction: B')).toEqual({ kind: 'answer', text: 'B' });
    expect(parseProblemMessage('Correction: Answer: B')).toEqual({ kind: 'answer', text: 'B' });
    expect(parseProblemMessage('Correction: Q4, Answer depends on the rank')).toEqual({ kind: 'correction', number: 4, text: 'Answer depends on the rank' });
    expect(parseProblemMessage('Correction: Q3, Answer:')).toEqual({ kind: 'empty' });
  });
  it('is for the assistant otherwise', () => {
    expect(parseProblemMessage('what does atom mean?')).toEqual({ kind: 'ask', text: 'what does atom mean?' });
    expect(parseProblemMessage('Clarification: what does atom mean?')).toEqual({ kind: 'ask', text: 'what does atom mean?' });
    expect(parseProblemMessage('I think the answer: B')).toEqual({ kind: 'ask', text: 'I think the answer: B' });
    expect(parseProblemMessage('B')).toEqual({ kind: 'ask', text: 'B' });
    expect(parseProblemMessage('Answer B')).toEqual({ kind: 'ask', text: 'Answer B' });
  });
  it('is neither when it could be both: nothing is guessed into an answer', () => {
    expect(parseProblemMessage('Is it B?\nAnswer: B')).toEqual({ kind: 'several' });
    expect(parseProblemMessage('Answer: C.\nCorrection: Q17, Answer: B')).toEqual({ kind: 'several' });
    expect(parseProblemMessage('Answer: C\n\nanswer: D')).toEqual({ kind: 'several' });
    // A second line that is not a command is just a longer answer.
    expect(parseProblemMessage('Answer: the mean is 2\nMy answer follows from the definition.')).toMatchObject({ kind: 'answer' });
  });
  it('reads a multiple-choice answer only when it is unmistakably one letter in range', () => {
    for (const ok of ['B', 'b', ' B. ', '(B)', '[b]', 'option B', 'Choice b', 'B. the initial iterate', 'B) because', 'B: yes']) expect(parseChoice(ok, 4), ok).toBe('B');
    for (const no of ['', 'E', 'AB', 'B and C', 'A warm start changes the iterate', 'Be', 'the second', '2', 'I. think', 'A) and C)', 'B. or D', 'A, C']) expect(parseChoice(no, 4), no).toBeNull();
    // The choice's own text may begin with a capital letter.
    expect(parseChoice('B. A warm start changes the iterate', 4)).toBe('B');
    expect(parseChoice('E', 5)).toBe('E');
  });
});

describe('the assistant request', () => {
  it('builds the body each wire expects and reads each wire back', () => {
    const r = buildCall('responses', 'm', 'low', 'SYS', 'USER');
    expect(r.path).toBe('/v1/responses');
    expect(r.body).toMatchObject({ model: 'm', instructions: 'SYS', stream: true, store: false, reasoning: { effort: 'low' }, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'USER' }] }] });
    expect(buildCall('chat', 'm', 'low', 'SYS', 'USER').body).toMatchObject({ messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'USER' }], stream: true });
    expect(buildCall('anthropic', 'm', null, 'SYS', 'USER')).toMatchObject({ path: '/v1/messages', body: { system: 'SYS', messages: [{ role: 'user', content: 'USER' }], stream: true } });
    expect(textDelta('responses', { type: 'response.output_text.delta', delta: 'hi' })).toBe('hi');
    expect(textDelta('responses', { type: 'response.reasoning_summary_text.delta', delta: 'thinking' })).toBe('');
    expect(textDelta('chat', { choices: [{ delta: { content: 'hi' } }] })).toBe('hi');
    expect(textDelta('chat', { choices: [{ delta: { reasoning_content: 'thinking' } }] })).toBe('');
    expect(textDelta('anthropic', { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } })).toBe('hi');
    expect(() => textDelta('anthropic', { type: 'error', error: { message: 'overloaded' } })).toThrow('overloaded');
    expect(() => textDelta('responses', { type: 'response.failed', response: { error: { message: 'boom' } } })).toThrow('boom');
    expect(fullText('responses', { output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text: 'a' }, { type: 'output_text', text: 'b' }] }] })).toBe('ab');
    expect(fullText('chat', { choices: [{ message: { content: 'c' } }] })).toBe('c');
    expect(fullText('anthropic', { content: [{ type: 'text', text: 'd' }] })).toBe('d');
  });
  it('tries the exam preferred routes first, then the institute own, one per model and wire, and never a route the institute does not offer', () => {
    const config = loadCourseConfig(path.join(import.meta.dirname, 'fixtures/config-fake'), { FAKE_API_KEY: 'k' });
    const demo = { role: 'student' as const, institute: 'demo' };
    expect(candidateRoutes(config, demo, []).map(routeId)).toEqual(['fake:gpt-fake', 'fake:claude-fake', 'fake:kimi-fake', 'fake:kimi-fake@codex']);
    expect(candidateRoutes(config, demo, ['fake:kimi-fake', 'nobody:nothing']).map(routeId)).toEqual(['fake:kimi-fake', 'fake:gpt-fake', 'fake:claude-fake', 'fake:kimi-fake@codex']);
    // NORTH offers the fake GPT only: a route preferred by the exam but not offered there is not used for its students.
    expect(candidateRoutes(config, { role: 'student', institute: 'north' }, ['fake:claude-fake']).map(routeId)).toEqual(['fake:gpt-fake']);
    expect(candidateRoutes(config, { role: 'student', institute: null }, [])).toEqual([]);
    // Without the provider key nothing is available.
    expect(candidateRoutes(loadCourseConfig(path.join(import.meta.dirname, 'fixtures/config-fake'), {}), demo, [])).toEqual([]);
  });
  it('puts the course exam assistant route before the institute own for every student, offered there or not, at the effort the course set', () => {
    const dir = path.join(import.meta.dirname, 'fixtures/config-fake');
    const config = loadCourseConfig(dir, { FAKE_API_KEY: 'k' });
    config.examAssistant = { route: { provider: 'fake', model: 'claude-fake' }, effort: 'medium' };
    const demo = { role: 'student' as const, institute: 'demo' };
    const north = { role: 'student' as const, institute: 'north' };
    // NORTH offers the fake GPT only; in an exam its students are answered by the course's route first, and by their own after it.
    expect(candidateRoutes(config, north, []).map(routeId)).toEqual(['fake:claude-fake', 'fake:gpt-fake']);
    // Where the institute offers the route too, it moves to the front and is listed once.
    expect(candidateRoutes(config, demo, []).map(routeId)).toEqual(['fake:claude-fake', 'fake:gpt-fake', 'fake:kimi-fake', 'fake:kimi-fake@codex']);
    // One exam's own choice still comes first, for the institutes that offer it.
    expect(candidateRoutes(config, demo, ['fake:kimi-fake']).map(routeId)).toEqual(['fake:kimi-fake', 'fake:claude-fake', 'fake:gpt-fake', 'fake:kimi-fake@codex']);
    expect(candidateRoutes(config, north, ['fake:kimi-fake']).map(routeId)).toEqual(['fake:claude-fake', 'fake:gpt-fake']);
    expect(candidateRoutes(config, { role: 'student', institute: null }, []).map(routeId)).toEqual(['fake:claude-fake']);
    // The course's effort is for its route alone; any other route is asked at the lowest its model offers.
    expect(clarifierEffort(config, { provider: 'fake', model: 'claude-fake' }).effort).toBe('medium');
    expect(clarifierEffort(config, { provider: 'fake', model: 'gpt-fake' }).effort).toBe('low');
    // The exception is the exam assistant's: what the institute may pick in a chat is unchanged.
    expect(routesForActor(config, north).map(routeId)).toEqual(['fake:gpt-fake']);
    // Without the provider key the course's route is as unavailable as any other.
    const keyless = loadCourseConfig(dir, {});
    keyless.examAssistant = config.examAssistant;
    expect(candidateRoutes(keyless, north, [])).toEqual([]);
  });
  it('tells the model what it may and must not do, and names no course', () => {
    expect(CLARIFIER_INSTRUCTIONS).toMatch(/must never/);
    expect(CLARIFIER_INSTRUCTIONS).toMatch(/which choice is right or wrong/);
    expect(CLARIFIER_INSTRUCTIONS).toMatch(/general background/);
    expect(CLARIFIER_INSTRUCTIONS).toMatch(/cannot record answers/);
    expect(CLARIFIER_INSTRUCTIONS).not.toMatch(/CourseDock|dictionary|diffusion/i);
  });
});

describe('an exam, end to end', () => {
  it('is created as a draft from a file or from a problem set kept on the server, and shown to nobody until published', async () => {
    const { admin, user, exam, deps } = await makeApp();
    const student = user('s1@example.edu');
    expect((await student.json('/api/exams/manage', { method: 'POST', body: JSON.stringify(exam()) })).status).toBe(403);
    expect((await student.json('/api/exams/manage/banks')).status).toBe(403);
    expect((await admin.json('/api/exams/manage', { method: 'POST', body: JSON.stringify(exam({ bank: undefined })) })).body.error).toBe('bank_required');
    const broken = await admin.json('/api/exams/manage', { method: 'POST', body: JSON.stringify(exam({ bank: BANK.replace('**Answer.** B.', '**Answer.** Z.') })) });
    expect(broken.status).toBe(400);
    expect(broken.body).toMatchObject({ error: 'invalid_bank' });
    expect(broken.body.problems[0]).toMatch(/Q01/);
    expect((await admin.json('/api/exams/manage', { method: 'POST', body: JSON.stringify(exam({ questionCount: 9 })) })).status).toBe(400);
    expect((await admin.json('/api/exams/manage', { method: 'POST', body: JSON.stringify(exam({ audience: { type: 'institutes', institutes: ['nowhere'] } })) })).status).toBe(400);

    // A problem set saved on the server is a base any number of exams can be made from.
    expect((await admin.json('/api/exams/manage/banks', { method: 'POST', body: JSON.stringify({ name: '../escape.md', bank: BANK }) })).status).toBe(400);
    expect((await admin.json('/api/exams/manage/banks', { method: 'POST', body: JSON.stringify({ name: 'bad.md', bank: '# nothing' }) })).body.error).toBe('invalid_bank');
    const saved = await admin.json('/api/exams/manage/banks', { method: 'POST', body: JSON.stringify({ name: 'base-set.md', bank: BANK }) });
    expect(saved.status).toBe(201);
    expect((await admin.json('/api/exams/manage/banks')).body.banks.find((b: any) => b.name === 'base-set.md')).toMatchObject({ questions: 8, mcq: 4, short: 4, problems: [] });
    expect((await admin.json('/api/exams/manage', { method: 'POST', body: JSON.stringify(exam({ bank: undefined, bankName: 'missing.md' })) })).body.error).toBe('bank_not_found');
    const created = await admin.json('/api/exams/manage', { method: 'POST', body: JSON.stringify(exam({ bank: undefined, bankName: 'base-set.md' })) });
    expect(created.status).toBe(201);
    // No number of problems given: a paper is the whole bank.
    expect(created.body.exam).toMatchObject({ state: 'draft', phase: 'draft', questionCount: 8, bank: { questions: 8, mcq: 4, short: 4, paperPoints: '16' }, counts: { recipients: 0 } });
    expect((await admin.json('/api/exams/manage', { method: 'POST', body: JSON.stringify(exam({ questionCount: 4 })) })).body.exam).toMatchObject({ questionCount: 4, bank: { paperPoints: '8' } });
    const id = created.body.exam.id;
    deliverDueExams(deps);
    expect((await student.json('/api/threads')).body.threads).toHaveLength(0);
    expect((await student.json(`/api/exams/${id}`)).status).toBe(404);
    expect((await student.json(`/api/exams/${id}/start`, { method: 'POST' })).status).toBe(404);
    // The bank with its keys is the admins' alone.
    const detail = await admin.json(`/api/exams/manage/${id}`);
    expect(detail.body.questions).toHaveLength(8);
    expect(detail.body.questions[0]).toMatchObject({ qid: 'Q01', answerKey: 'B', concept: 'CONCEPT-Q01' });
    expect((await admin.json(`/api/exams/manage/${id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await admin.json(`/api/exams/manage/${id}`)).status).toBe(404);
  });

  it('gives each problem a session of its own: the problem, the answer, and nothing of the bank beyond the problem', async () => {
    const { admin, user, publish, hubOf, deps } = await makeApp();
    const student = user('s1@example.edu');
    const outsider = user('o1@north.example.edu', { affiliation: 'north' });
    const requests = fake.requests.length;
    const id = await publish({ opensAt: at(30 * minute), questionCount: 4 });
    // Only the audience received it; a late joiner is picked up by the sweep.
    expect(deps.threads.examChatFor(id, outsider.id)).toBeNull();
    const late = user('s2@example.edu');
    deliverDueExams(deps);
    expect(deps.threads.examChatFor(id, late.id)).not.toBeNull();

    const hub = hubOf(id, student.id);
    const before = await student.json(`/api/threads/${hub}`);
    expect(before.body.thread.exam).toMatchObject({ id, phase: 'scheduled', started: false, answered: 0, total: 4, hubChatId: hub, problem: null });
    expect(before.body.thread.permissions).toMatchObject({ branch: false, copyToGroup: false });
    expect(before.body.messages[0].content).toMatch(/One session per problem/);
    expect((await student.json(`/api/exams/${id}/start`, { method: 'POST' })).body).toMatchObject({ error: 'exam_not_open' });
    expect((await student.mine(id))).toMatchObject({ phase: 'scheduled', started: false, items: [] });
    expect((await outsider.json(`/api/exams/${id}`)).status).toBe(404);
    expect((await outsider.json(`/api/exams/${id}/start`, { method: 'POST' })).status).toBe(404);

    expect((await admin.json(`/api/exams/manage/${id}/open`, { method: 'POST' })).body.exam.phase).toBe('open');
    const items = await student.start(id);
    expect(items.map((i) => i.position)).toEqual([1, 2, 3, 4]);
    expect(new Set(items.map((i) => i.chatId)).size).toBe(4);
    for (const i of items) expect(i).toMatchObject({ answer: null, asked: 0, points: '2', choices: i.kind === 'mcq' ? 4 : 0 });
    // Starting again, from another tab say, changes nothing.
    expect((await student.start(id)).map((i) => i.chatId)).toEqual(items.map((i) => i.chatId));
    expect((await student.json(`/api/threads/${hub}`)).body.messages.at(-1).content).toMatch(/Your paper is ready: \*\*4 problems\*\* \(2 multiple choice, 2 short answer\), 8 points in all/);

    // The sidebar lists the exam once; the problems' sessions are reached through it.
    const listed = (await student.json('/api/threads')).body.threads;
    expect(listed.map((t: any) => t.id)).toEqual([hub]);
    expect(listed[0].exam).toMatchObject({ started: true, answered: 0, total: 4 });

    // Each session opens with its problem, as this student sees it, and nothing else of the bank.
    const qids = new Set<string>();
    for (const item of items) {
      const detail = (await student.json(`/api/threads/${item.chatId}`)).body;
      expect(detail.thread.exam).toMatchObject({ id, hubChatId: hub, problem: item.qid });
      expect(detail.messages).toHaveLength(1);
      const q = shown(detail.messages[0].content);
      expect(q).toMatchObject({ qid: item.qid, kind: item.kind, points: '2 points' });
      expect(q.choices).toHaveLength(item.choices);
      expect(q.text).not.toMatch(SECRET);
      qids.add(q.qid);
    }
    expect(qids.size).toBe(4);
    expect((await outsider.json(`/api/threads/${items[0]!.chatId}`)).status).toBe(404);

    // Problems are answered in any order, each in its own session.
    const mcqItem = items.findLast((i) => i.kind === 'mcq')!;
    const shortItem = items.find((i) => i.kind === 'short')!;
    const letters = (await student.read(mcqItem)).choices;
    const notALetter = await student.say(mcqItem.chatId, 'Answer: the second one');
    expect(notALetter.reply).toMatch(/multiple choice: an answer is one letter from A to D\. \*\*Nothing was recorded\.\*\*/);
    const first = await student.say(mcqItem.chatId, `Answer: ${letters[0]!.letter}`);
    expect(first.events.map((e) => e.type)).toEqual(['accepted', 'agent', 'done']);
    expect(first.reply).toBe(`Recorded your answer to **${mcqItem.qid}**: **${letters[0]!.letter}**. You can change it until the exam closes.`);
    // Answering again replaces the answer; so does the form of the exam instructions.
    expect((await student.say(mcqItem.chatId, `answer: (${letters[2]!.letter.toLowerCase()})`)).reply).toContain(`Replaced your answer to **${mcqItem.qid}**: **${letters[2]!.letter}**`);
    expect((await student.say(mcqItem.chatId, `Correction: ${mcqItem.qid}, Answer: ${letters[1]!.letter}`)).reply).toContain(`Replaced your answer to **${mcqItem.qid}**: **${letters[1]!.letter}**`);
    expect((await student.say(shortItem.chatId, 'Answer: my first answer')).reply).toBe(`Recorded your answer to **${shortItem.qid}**. You can change it until the exam closes.`);
    // A correction that names another problem is not taken here, and a message that could be two things is neither.
    const elsewhere = await student.say(shortItem.chatId, `Correction: ${mcqItem.qid}, Answer: A`);
    expect(elsewhere.reply).toMatch(/This is the session of \*\*Q\d+\*\*; \*\*nothing was recorded\*\*/);
    expect((await student.say(shortItem.chatId, 'Is this right?\nAnswer: a second answer')).reply).toMatch(/mixed an `Answer:` line with other lines, so \*\*nothing was recorded\*\*/);
    expect((await student.say(shortItem.chatId, 'Answer:')).reply).toMatch(/nothing after the colon/);
    // Nothing in any reply says whether an answer is right.
    for (const m of (await student.json(`/api/threads/${mcqItem.chatId}`)).body.messages.slice(1)) expect(m.content).not.toMatch(/\b(correct|incorrect|wrong)\b|right answer/i);
    // The exam's own chat records nothing.
    expect((await student.say(hub, 'Answer: B')).reply).toMatch(/Nothing is recorded from this chat/);

    const mine = await student.mine(id);
    expect(mine).toMatchObject({ phase: 'open', started: true, answered: 2, total: 4, paperPoints: '8', clarificationsUsed: 0, clarificationLimit: 3 });
    expect(mine.items.find((i: Item) => i.qid === mcqItem.qid).answer).toMatchObject({ choice: letters[1]!.letter, revisions: 2 });
    expect(mine.items.find((i: Item) => i.qid === shortItem.qid).answer).toMatchObject({ choice: null, text: 'my first answer', revisions: 0 });
    expect(JSON.stringify(mine)).not.toMatch(/KEY-|RUBRIC-|WHY-|SRC-|CONCEPT-|answerKey|bankKey/);
    expect((await student.json('/api/threads')).body.threads[0].exam).toMatchObject({ answered: 2, total: 4 });
    // None of this reached a model or took a sandbox slot.
    expect(fake.requests.length).toBe(requests);
    expect(deps.broker.runningTotal()).toBe(0);

    // A session is a record: it cannot be deleted, and it takes no files.
    expect((await student.json(`/api/threads/${mcqItem.chatId}`, { method: 'DELETE' })).body.error).toBe('exam_chat');
    expect((await student.json(`/api/threads/${hub}`, { method: 'DELETE' })).body.error).toBe('exam_chat');
    const form = new FormData();
    form.append('content', 'Answer: see file');
    form.append('files', new File(['x'], 'notes.txt'));
    expect(await student.json(`/api/threads/${shortItem.chatId}/messages`, { method: 'POST', body: form })).toMatchObject({ status: 400, body: { error: 'exam_no_files' } });

    expect((await admin.json(`/api/exams/manage/${id}/close`, { method: 'POST' })).body.exam.phase).toBe('closed');
    expect((await student.say(shortItem.chatId, 'Answer: too late')).reply).toMatch(/The exam is closed/);
    expect((await student.mine(id)).items.find((i: Item) => i.qid === shortItem.qid).answer.text).toBe('my first answer');
    expect((await late.json(`/api/exams/${id}/start`, { method: 'POST' })).body.error).toBe('exam_not_open');
    // Extending takes answers again.
    expect((await admin.json(`/api/exams/manage/${id}/extend`, { method: 'POST', body: JSON.stringify({ closesAt: at(-minute) }) })).status).toBe(400);
    expect((await admin.json(`/api/exams/manage/${id}/extend`, { method: 'POST', body: JSON.stringify({ closesAt: at(30 * minute) }) })).body.exam.phase).toBe('open');
    expect((await student.say(shortItem.chatId, 'Answer: in time after all')).reply).toContain('Replaced your answer');
  });

  it('grades every student against the bank choice their own letter stood for, whatever their order and lettering', async () => {
    const { admin, user, publish } = await makeApp();
    const students = Array.from({ length: 10 }, (_, i) => user(`g${i}@example.edu`));
    const id = await publish();
    const expected = new Map<number, { correct: number; picks: Record<string, string> }>();
    const orders = new Set<string>();
    let relettered = 0;
    for (const [n, s] of students.entries()) {
      const items = await s.start(id);
      expect(items).toHaveLength(8);
      orders.add(items.map((i) => i.qid).join(','));
      const picks: Record<string, string> = {};
      let correct = 0;
      // Answered back to front, to show the order of answering is nobody's business.
      for (const [k, item] of [...items].reverse().entries()) {
        const q = await s.read(item);
        let answer = `short answer by ${n}`;
        if (q.kind === 'mcq') {
          // Every other multiple-choice problem is answered right, by its text; the rest are answered with a wrong text.
          const right = q.choices.find((c) => c.text === CORRECT[q.qid])!;
          const wrong = q.choices.find((c) => c.text !== CORRECT[q.qid])!;
          const pick = (k + n) % 2 === 0 ? right : wrong;
          if (pick === right) correct++;
          picks[q.qid] = pick.text;
          answer = pick.letter;
          if (right.letter !== BANK_LETTER[q.qid]) relettered++;
        }
        expect((await s.say(item.chatId, `Answer: ${answer}`)).reply).toContain(`Recorded your answer to **${q.qid}**`);
      }
      expected.set(s.id, { correct, picks });
    }
    // The papers really differ: in order, and in where the keyed choice sits.
    expect(orders.size).toBeGreaterThan(5);
    expect(relettered).toBeGreaterThan(10);

    const results = (await admin.json(`/api/exams/manage/${id}/results`)).body;
    const bank = new Map<string, any>(results.questions.map((q: any) => [q.qid, q]));
    expect(results.students.filter((s: any) => !s.staff)).toHaveLength(10);
    for (const s of results.students.filter((x: any) => !x.staff)) {
      const want = expected.get(s.userId)!;
      expect(s.summary).toMatchObject({ questions: 8, answered: 8, mcqTotal: 4, mcqAnswered: 4, mcqCorrect: want.correct, mcqPoints: String(want.correct * 2), shortTotal: 4, shortAnswered: 4, maxPoints: '16' });
      for (const item of s.items) {
        const q = bank.get(item.qid);
        if (item.kind === 'short') { expect(item.correct).toBeNull(); expect(item.autoPoints).toBeNull(); continue; }
        // What was recorded is the bank choice whose text the student picked, and it is right exactly when that text is the keyed one.
        const pickedText = want.picks[item.qid];
        expect(q.choices.find((c: any) => c.key === item.answer.bankKey).text).toBe(pickedText);
        expect(item.correct).toBe(pickedText === CORRECT[item.qid]);
        expect(item.autoPoints).toBe(item.correct ? '2' : '0');
        // The lettering in the results is the student's own: their letter stands for that bank choice, and keyLetter is where the key sat for them.
        expect(item.lettering.find((l: any) => l.letter === item.answer.letter).bankKey).toBe(item.answer.bankKey);
        expect(item.lettering.find((l: any) => l.letter === item.keyLetter).bankKey).toBe(q.answerKey);
        // The session is in the results too: the answer the student sent, and the server's acknowledgement.
        expect(item.session.map((m: any) => m.role)).toEqual(['user', 'assistant']);
        expect(item.session[0].content).toBe(`Answer: ${item.answer.letter}`);
      }
    }
    const monitor = (await admin.json(`/api/exams/manage/${id}`)).body;
    expect(monitor.exam.counts).toEqual({ recipients: 10, started: 10, completed: 10 });
    for (const row of monitor.sessions.filter((r: any) => !r.staff)) expect(row.mcq).toEqual({ correct: expected.get(row.userId)!.correct, answered: 4, total: 4 });

    const csv = await admin.call(`/api/exams/manage/${id}/results?format=csv`);
    expect(csv.headers.get('content-type')).toMatch(/text\/csv/);
    const lines = (await csv.text()).trim().split('\n');
    expect(lines[0]).toContain('email,name,student_number,institute,position,qid,kind');
    expect(lines).toHaveLength(1 + 10 * 8);
  });

  it('keeps every answer that was replaced, and keeps a spreadsheet from running an answer that starts like a formula', async () => {
    const { admin, user, publish } = await makeApp();
    const s = user('f1@example.edu');
    const id = await publish();
    const items = await s.start(id);
    const item = items.find((i) => i.kind === 'short')!;
    await s.say(item.chatId, 'Answer: first try');
    await s.say(item.chatId, 'Answer: =1/2, because "half"');
    const me = (await admin.json(`/api/exams/manage/${id}/results`)).body.students.find((x: any) => x.userId === s.id);
    expect(me.history.map((h: any) => [h.kind, h.qid, h.text])).toEqual([['answer', item.qid, 'first try'], ['correction', item.qid, '=1/2, because "half"']]);
    expect(me.items.find((i: any) => i.qid === item.qid).answer).toMatchObject({ text: '=1/2, because "half"', revisions: 1 });
    const csv = await (await admin.call(`/api/exams/manage/${id}/results?format=csv`)).text();
    // Quoted because of the comma and the quotes, with the apostrophe in front of the "=".
    expect(csv).toContain(`"'=1/2, because ""half"""`);
  });

  it('closes every other chat to a student while their exam is open, and to nobody else', async () => {
    const { admin, user, publish } = await makeApp();
    const student = user('s1@example.edu');
    const other = user('o1@north.example.edu', { affiliation: 'north' });
    const ta = user('ta@example.edu', { staffRole: 'institute_ta' });
    const ordinary = (await student.json('/api/threads', { method: 'POST', body: '{}' })).body.thread.id;
    const id = await publish({ opensAt: at(30 * minute) });
    // Before it opens, nothing is closed.
    expect((await student.json('/api/threads', { method: 'POST', body: JSON.stringify({ visibility: 'course', content: 'a question for everyone' }) })).status).toBe(201);
    await admin.json(`/api/exams/manage/${id}/open`, { method: 'POST' });
    const refused = await student.say(ordinary, 'what is the answer to the question about the compass?');
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: 'exam_in_progress' });
    expect(refused.body.message).toMatch(/Final exam/);
    expect((await student.json('/api/threads', { method: 'POST', body: JSON.stringify({ visibility: 'course', content: 'anyone know Q7?' }) })).body.error).toBe('exam_in_progress');
    // A student who did not receive the exam, and staff who did, are not held.
    expect((await other.json('/api/threads', { method: 'POST', body: JSON.stringify({ visibility: 'course', content: 'unrelated post' }) })).status).toBe(201);
    expect((await ta.json('/api/threads', { method: 'POST', body: JSON.stringify({ visibility: 'course', content: 'staff notice' }) })).status).toBe(201);
    // The exam itself works: its sessions are the one place the student can write.
    const items = await student.start(id);
    expect((await student.say(items[0]!.chatId, `Answer: ${items[0]!.kind === 'mcq' ? 'A' : 'an answer'}`)).reply).toMatch(/Recorded your answer/);
    await admin.json(`/api/exams/manage/${id}/close`, { method: 'POST' });
    expect((await student.json('/api/threads', { method: 'POST', body: JSON.stringify({ visibility: 'course', content: 'that was hard' }) })).status).toBe(201);
  });

  it('records what the exam page reports about being left, only while the exam is open', async () => {
    const { admin, user, publish } = await makeApp();
    const student = user('s1@example.edu');
    const id = await publish({ opensAt: at(30 * minute) });
    const report = (type: string) => student.json(`/api/exams/${id}/events`, { method: 'POST', body: JSON.stringify({ type }) });
    expect((await report('hidden')).body.awayEvents).toBe(0);
    await admin.json(`/api/exams/manage/${id}/open`, { method: 'POST' });
    for (const type of ['hidden', 'visible', 'blur', 'focus', 'leave', 'enter']) expect((await report(type)).status).toBe(200);
    expect((await report('screenshot')).status).toBe(400);
    expect((await student.mine(id)).awayEvents).toBe(3);
    const row = (await admin.json(`/api/exams/manage/${id}`)).body.sessions.find((r: any) => r.userId === student.id);
    expect(row).toMatchObject({ awayEvents: 3, started: false });
    const results = (await admin.json(`/api/exams/manage/${id}/results`)).body.students.find((r: any) => r.userId === student.id);
    expect(results.events.map((e: any) => e.type)).toEqual(['hidden', 'visible', 'blur', 'focus', 'leave', 'enter']);
  });

  it('shows an institute TA their own students only, and lets an admin reset an attempt or delete an exam nobody sat', async () => {
    const { admin, user, publish, hubOf, exam, deps } = await makeApp();
    const demo = user('s1@example.edu');
    const north = user('s2@north.example.edu', { affiliation: 'north' });
    const ta = user('ta@example.edu', { staffRole: 'institute_ta' });
    const northTa = user('ta@north.example.edu', { affiliation: 'north', staffRole: 'institute_ta' });
    const id = await publish({ audience: { type: 'everyone' } });
    const first = await demo.start(id);
    await north.start(id);

    const forTa = (await ta.json(`/api/exams/manage/${id}`)).body;
    expect(forTa.sessions.map((r: any) => r.email)).toEqual(['s1@example.edu']);
    expect(forTa.questions).toBeNull();
    expect(forTa.exam.audience).toBeNull();
    // The marks and the keys stay with the admins while students can still answer.
    expect(forTa.sessions[0].mcq.correct).toBeNull();
    expect((await northTa.json(`/api/exams/manage/${id}/results`)).body).toMatchObject({ error: 'exam_open' });
    expect((await admin.json(`/api/exams/manage/${id}/results`)).body.students.length).toBe(5);
    expect((await ta.json('/api/exams/manage')).body.exams).toHaveLength(1);
    expect((await ta.json('/api/exams/manage/banks')).status).toBe(403);
    for (const action of ['publish', 'open', 'close']) expect((await ta.json(`/api/exams/manage/${id}/${action}`, { method: 'POST' })).status).toBe(403);
    expect((await ta.json(`/api/exams/manage/${id}`, { method: 'PUT', body: JSON.stringify(exam({ bank: undefined })) })).status).toBe(403);
    expect((await demo.json('/api/exams/manage')).status).toBe(403);
    expect((await demo.json(`/api/exams/manage/${id}/results`)).status).toBe(403);
    // Admins see everyone, staff who received a paper included (marked as such, and outside the counts).
    const forAdmin = (await admin.json(`/api/exams/manage/${id}`)).body;
    expect(forAdmin.sessions.filter((r: any) => r.staff).map((r: any) => r.email).sort()).toEqual(['admin@example.com', 'ta@example.edu', 'ta@north.example.edu']);
    expect(forAdmin.exam.counts).toEqual({ recipients: 2, started: 2, completed: 0 });

    // Once a student holds a paper, the bank and the paper size are frozen; the window and the audience are not.
    expect((await admin.json(`/api/exams/manage/${id}`, { method: 'PUT', body: JSON.stringify(exam({ audience: { type: 'everyone' } })) })).body.error).toBe('exam_started');
    expect((await admin.json(`/api/exams/manage/${id}`, { method: 'PUT', body: JSON.stringify(exam({ bank: undefined, questionCount: 6, audience: { type: 'everyone' } })) })).body.error).toBe('exam_started');
    expect((await admin.json(`/api/exams/manage/${id}`, { method: 'PUT', body: JSON.stringify(exam({ bank: undefined, title: 'Final exam (room 2)', closesAt: at(90 * minute), audience: { type: 'everyone' } })) })).body.exam).toMatchObject({ title: 'Final exam (room 2)', questionCount: 8 });
    expect((await admin.json(`/api/exams/manage/${id}`, { method: 'DELETE' })).body.error).toBe('exam_started');

    // A reset discards the paper, its answers and its sessions; the student starts again with a new one.
    await demo.say(first[0]!.chatId, `Answer: ${first[0]!.kind === 'mcq' ? 'A' : 'an answer'}`);
    expect((await admin.json(`/api/exams/manage/${id}/sessions/${demo.id}/reset`, { method: 'POST' })).status).toBe(200);
    expect((await admin.json(`/api/exams/manage/${id}/sessions/${demo.id}/reset`, { method: 'POST' })).status).toBe(404);
    expect(await demo.mine(id)).toMatchObject({ started: false, answered: 0, items: [] });
    expect((await demo.json(`/api/threads/${first[0]!.chatId}`)).status).toBe(404);
    expect((await demo.json(`/api/threads/${hubOf(id, demo.id)}`)).body.messages.at(-1).content).toMatch(/reset your attempt/);
    const second = await demo.start(id);
    expect(second).toHaveLength(8);
    expect(second.some((i) => first.some((f) => f.chatId === i.chatId))).toBe(false);
    expect((await demo.json('/api/threads')).body.threads.map((t: any) => t.id)).toEqual([hubOf(id, demo.id)]);

    // Once the exam is closed, an institute TA gets the results and the marks, for their own students.
    await admin.json(`/api/exams/manage/${id}/close`, { method: 'POST' });
    expect((await northTa.json(`/api/exams/manage/${id}/results`)).body.students.map((r: any) => r.email)).toEqual(['s2@north.example.edu']);
    expect((await ta.json(`/api/exams/manage/${id}`)).body.sessions[0].mcq.correct).toBe(0);
    expect((await northTa.call(`/api/exams/manage/${id}/results?format=csv`)).status).toBe(200);

    // An exam only staff have tried can be deleted: the problems' sessions go, and each taker's own exam chat becomes an ordinary chat.
    const trial = await publish({ title: 'Trial', audience: { type: 'users', emails: ['admin@example.com'] } });
    const trialHub = hubOf(trial, admin.id);
    const trialItems = await admin.start(trial);
    expect((await admin.json(`/api/exams/manage/${trial}`, { method: 'DELETE' })).status).toBe(200);
    expect((await admin.json(`/api/threads/${trialHub}`)).body.thread.exam).toBeNull();
    expect((await admin.json(`/api/threads/${trialItems[0]!.chatId}`)).status).toBe(404);
    expect(deps.db.prepare('SELECT COUNT(*) AS n FROM chats WHERE exam_item IS NOT NULL AND exam_id = ?').get(trial)).toEqual({ n: 0 });
  });

  it('follows the clock: scheduled, open, closed', () => {
    const e = { state: 'published' as const, opens_at: '2026-12-01T06:00:00.000Z', closes_at: '2026-12-01T08:00:00.000Z' };
    expect(phaseOf(e, new Date('2026-12-01T05:59:59Z'))).toBe('scheduled');
    expect(phaseOf(e, new Date('2026-12-01T06:00:00Z'))).toBe('open');
    expect(phaseOf(e, new Date('2026-12-01T08:00:00Z'))).toBe('closed');
    expect(phaseOf({ ...e, state: 'draft' }, new Date('2026-12-01T07:00:00Z'))).toBe('draft');
    expect(phaseOf({ ...e, state: 'closed' }, new Date('2026-12-01T07:00:00Z'))).toBe('closed');
  });
});

describe('the assistant in a problem session', () => {
  it('answers through the relay without a sandbox, sees the problem and never the key, bills the reply, and counts it', async () => {
    const { user, publish, deps, clarifier } = await makeApp();
    const student = user('s1@example.edu');
    const id = await publish();
    const items = await student.start(id);
    const item = items.find((i) => i.kind === 'mcq')!;
    const other = items.find((i) => i.qid !== item.qid)!;
    const q = await student.read(item);
    const before = fake.requests.length;
    // Anything that is not an answer is for the assistant: no prefix is needed.
    const r = await student.say(item.chatId, 'what does this problem want from me?');
    expect(r.events[0]).toMatchObject({ type: 'accepted' });
    expect(r.reply).toBe('A general explanation, nothing about the answer.');
    expect(r.events.at(-1).type).toBe('done');
    expect(fake.requests.length).toBe(before + 1);
    const sent = fake.requests.at(-1)!;
    // DEMO's first route is the fake GPT on the responses wire; the grant was exchanged for the provider key on the way.
    expect(sent.path).toBe('/v1/responses');
    expect(sent.headers.authorization).toBe('Bearer k');
    expect(sent.body.model).toBe('gpt-fake-upstream');
    expect(sent.body.instructions).toBe(CLARIFIER_INSTRUCTIONS);
    expect(sent.body.tools).toBeUndefined();
    const prompt = sent.body.input[0].content[0].text as string;
    expect(prompt).toContain(`### ${q.qid} · Multiple choice`);
    expect(prompt).toContain('what does this problem want from me?');
    for (const c of q.choices) expect(prompt).toContain(`**${c.letter}.** ${c.text}`);
    // The model is shown this problem and nothing else of the bank or the paper.
    expect(JSON.stringify(sent.body)).not.toMatch(SECRET);
    for (const i of items) if (i.qid !== item.qid) expect(prompt).not.toContain(i.qid);

    // The reply is a message of the session and a row of the ledger, marked as the exam's.
    const messages = (await student.json(`/api/threads/${item.chatId}`)).body.messages;
    expect(messages.at(-1)).toMatchObject({ role: 'assistant', status: 'complete', content: 'A general explanation, nothing about the answer.' });
    const ledger = deps.db.prepare(`SELECT source, harness, provider, status, cost_microusd, input_tokens FROM usage_log WHERE chat_id = ?`).all(item.chatId) as any[];
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ source: 'exam', harness: 'direct', provider: 'fake', status: 'completed', input_tokens: 120 });
    expect(ledger[0].cost_microusd).toBeGreaterThan(0);
    expect(deps.grants.size()).toBe(0);
    expect(clarifier.load()).toEqual({ active: 0, waiting: 0 });
    expect(clarifier.busyFor(student.id)).toBe(false);

    // A follow-up carries what was said in this session; another problem's session starts clean.
    await student.say(item.chatId, 'Clarification: and what does "mean" mean here?');
    const followUp = fake.requests.at(-1)!.body.input[0].content[0].text as string;
    expect(followUp).toContain('Earlier in this session');
    expect(followUp).toContain('Student: what does this problem want from me?');
    expect(followUp).toMatch(/## The student's message\n\nand what does "mean" mean here\?$/);
    await student.say(other.chatId, 'and this one?');
    const elsewhere = fake.requests.at(-1)!.body.input[0].content[0].text as string;
    expect(elsewhere).toContain(`### ${other.qid} ·`);
    expect(elsewhere).not.toContain('Earlier in this session');
    expect(elsewhere).not.toContain(item.qid);

    // Talking to the assistant records nothing; the limit is for the whole exam.
    const mine = await student.mine(id);
    expect(mine).toMatchObject({ answered: 0, clarificationsUsed: 3, clarificationLimit: 3 });
    expect(mine.items.find((i: Item) => i.qid === item.qid).asked).toBe(2);
    expect(mine.items.find((i: Item) => i.qid === other.qid).asked).toBe(1);
    const over = await student.say(item.chatId, 'one more?');
    expect(over.reply).toMatch(/used all 3 of your messages to the assistant.*start your message with `Answer:`/);
    expect(fake.requests.length).toBe(before + 3);
    expect((await student.say(item.chatId, `Answer: ${q.choices[0]!.letter}`)).reply).toContain(`Recorded your answer to **${item.qid}**`);
  });

  it('answers a student of any institute through the course exam assistant route, at its effort, and falls back to their own', async () => {
    // Kimi driving the responses wire is on DEMO's list alone; NORTH offers the fake GPT only.
    const examAssistant = { route: { provider: 'fake', model: 'kimi-fake', harness: 'codex' as const }, effort: 'high' as const };
    const { admin, user, publish, deps } = await makeApp({}, { examAssistant });
    const guest = user('g1@north.example.edu', { affiliation: 'north' });
    const id = await publish({ audience: { type: 'institutes', institutes: ['north'] } });
    const [item] = await guest.start(id);
    expect((await guest.say(item!.chatId, 'what is being asked?')).reply).toBe('A general explanation, nothing about the answer.');
    const sent = fake.requests.at(-1)!;
    expect(sent.path).toBe('/v1/responses');
    expect(sent.body.model).toBe('kimi-fake-upstream');
    expect(sent.body.reasoning).toEqual({ effort: 'high' });
    // The ledger names the credential that paid and the institute of the student who asked.
    const ledger = deps.db.prepare(`SELECT source, harness, provider, route_id, effort, affiliation FROM usage_log WHERE chat_id = ?`).all(item!.chatId) as any[];
    expect(ledger).toEqual([{ source: 'exam', harness: 'direct', provider: 'fake', route_id: 'fake:kimi-fake@codex', effort: 'high', affiliation: 'north' }]);
    // Staff read which route answers; outside an exam the student still has their institute's routes and no other.
    expect((await admin.json(`/api/exams/manage/${id}`)).body.exam.assistantDefault).toBe('fake:kimi-fake@codex · high');
    expect((await guest.json('/api/auth/me')).body.routes.map((r: { id: string }) => r.id)).toEqual(['fake:gpt-fake']);

    // The course's route down (its wire is dead): the student's own institute route answers, at the lowest effort as before.
    const down = await makeApp({}, { examAssistant: { route: { provider: 'fake', model: 'claude-fake' }, effort: 'medium' }, deadWires: ['anthropic'] });
    const other = down.user('g2@north.example.edu', { affiliation: 'north' });
    const id2 = await down.publish({ audience: { type: 'institutes', institutes: ['north'] } });
    const [item2] = await other.start(id2);
    expect((await other.say(item2!.chatId, 'what is being asked?')).reply).toBe('A general explanation, nothing about the answer.');
    expect(fake.requests.at(-1)!.body.model).toBe('gpt-fake-upstream');
    expect(fake.requests.at(-1)!.body.reasoning).toEqual({ effort: 'low' });
  });

  it('moves to the next of the student institute routes when a provider is down, and says so plainly when none answers', async () => {
    const down = await makeApp({}, { deadWires: ['responses'] });
    const s = down.user('s1@example.edu');
    const id = await down.publish();
    const [item] = await s.start(id);
    const before = fake.requests.length;
    const r = await s.say(item!.chatId, 'what is a mean?');
    expect(r.reply).toBe('A general explanation, nothing about the answer.');
    // The responses endpoint is dead, so DEMO's second route (the fake Claude, on the anthropic wire) answered.
    expect(fake.requests.length).toBe(before + 1);
    expect(fake.requests.at(-1)!.path).toBe('/v1/messages');
    expect((down.deps.db.prepare(`SELECT route_id FROM usage_log WHERE chat_id = ?`).get(item!.chatId) as any).route_id).toBe('fake:claude-fake');
    // The dead endpoint is left alone for a while: the next request goes straight to the one that works.
    expect(down.clarifier.candidates(examsOf(down.deps).get(id)!, { role: 'student', institute: 'demo' })[0]).toMatchObject({ model: 'claude-fake' });

    const dark = await makeApp({}, { deadWires: ['responses', 'chat', 'anthropic'] });
    const t = dark.user('s1@example.edu');
    const id2 = await dark.publish({ clarificationLimit: 1 });
    const [first] = await t.start(id2);
    const failed = await t.say(first!.chatId, 'anything?');
    expect(failed.reply).toMatch(/could not answer just now\. Your answers are not affected/);
    expect(failed.events.at(-1)).toMatchObject({ type: 'error', code: 'failed' });
    // A message that got no answer is not charged against the student's allowance, and the exam goes on.
    expect((await t.mine(id2)).clarificationsUsed).toBe(0);
    expect(dark.deps.db.prepare(`SELECT COUNT(*) AS n FROM usage_log`).get()).toEqual({ n: 0 });
    expect((await t.say(first!.chatId, `Answer: ${first!.kind === 'mcq' ? 'A' : 'an answer'}`)).reply).toContain(`Recorded your answer to **${first!.qid}**`);
  });

  it('fails over when a provider connects and then fails before writing anything, and opens one ledger row for the request', async () => {
    // On the responses wire: 200, then an error event and nothing else. On the anthropic wire: a normal reply.
    const flaky = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if ((req.url ?? '').endsWith('/responses')) {
          res.write(`data: ${JSON.stringify({ type: 'response.created' })}\n\n`);
          res.end(`data: ${JSON.stringify({ type: 'response.failed', response: { error: { message: 'overloaded' }, usage: { input_tokens: 50, output_tokens: 0 } } })}\n\n`);
          return;
        }
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 70, output_tokens: 1 } } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'From the second route.' } })}\n\n`);
        res.end(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 9 } })}\n\n`);
      });
    });
    const port = await new Promise<number>((resolve) => flaky.listen(0, '127.0.0.1', () => resolve((flaky.address() as { port: number }).port)));
    try {
      const { user, publish, deps, clarifier } = await makeApp({}, { providerPort: port });
      const s = user('s1@example.edu');
      const id = await publish();
      const [item] = await s.start(id);
      const r = await s.say(item!.chatId, 'what is being asked?');
      expect(r.reply).toBe('From the second route.');
      expect(r.events.at(-1).type).toBe('done');
      // The failed call reported tokens, so the row was opened by it and carries both calls' usage; there is exactly one.
      const rows = deps.db.prepare(`SELECT route_id, status, input_tokens FROM usage_log WHERE chat_id = ?`).all(item!.chatId) as any[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'completed', input_tokens: 120 });
      expect(deps.grants.size()).toBe(0);
      expect(clarifier.load()).toEqual({ active: 0, waiting: 0 });
      expect((await s.mine(id)).clarificationsUsed).toBe(1);
    } finally {
      await new Promise<void>((resolve) => flaky.close(() => resolve()));
    }
  });

  it('does not take a place among the turns that need a sandbox', () => {
    const broker = new TurnBroker();
    broker.create('turn', 1, 7, new AbortController());
    broker.create('reply', 2, 7, new AbortController(), { sandboxed: false });
    // Ordinary turns are admitted against these two counts (chat/turn-runner.ts); the assistant's reply is in neither.
    expect(broker.runningTotal()).toBe(1);
    expect(broker.runningForUser(7)).toBe(1);
    // It is still a running reply of its chat: it streams, can be stopped, and holds the next message back.
    expect(broker.runningForChat(2)).toBe('reply');
    broker.end('reply');
    expect(broker.runningForChat(2)).toBeNull();
  });

  it('can be switched off for an exam, and is refused to accounts without AI access; answers are still taken', async () => {
    const off = await makeApp();
    const s = off.user('s1@example.edu');
    const audit = off.user('a1@example.edu', { enrollmentStatus: 'audit' });
    const id = await off.publish({ clarificationLimit: 0 });
    expect((await s.json(`/api/threads/${off.hubOf(id, s.id)}`)).body.messages[0].content).toMatch(/There is no assistant in this exam/);
    const [item] = await s.start(id);
    const before = fake.requests.length;
    expect((await s.say(item!.chatId, 'help')).reply).toMatch(/There is no assistant in this exam.*start your message with `Answer:`/);
    expect((await s.say(item!.chatId, `Answer: ${item!.kind === 'mcq' ? 'A' : 'an answer'}`)).reply).toMatch(/Recorded your answer/);
    const id2 = await off.publish({ title: 'Second exam' });
    const [auditItem] = await audit.start(id2);
    expect((await audit.say(auditItem!.chatId, 'help')).reply).toMatch(/needs AI access/);
    expect((await audit.say(auditItem!.chatId, `Answer: ${auditItem!.kind === 'mcq' ? 'A' : 'an answer'}`)).reply).toMatch(/Recorded your answer/);
    expect(fake.requests.length).toBe(before);
  });

  it('answers many students at once within its bound, and holds one student to a few replies at a time', async () => {
    const { user, publish, clarifier, deps } = await makeApp({ EXAM_MAX_CONCURRENT_CLARIFICATIONS: '3', EXAM_MAX_CLARIFICATIONS_PER_USER: '2' });
    const students = Array.from({ length: 12 }, (_, i) => user(`c${i}@example.edu`));
    const id = await publish({ clarificationLimit: 20 });
    const papers = await Promise.all(students.map((s) => s.start(id)));
    const before = fake.requests.length;
    const replies = await Promise.all(students.map((s, n) => s.say(papers[n]![0]!.chatId, 'what is being asked?')));
    for (const r of replies) expect(r.reply).toBe('A general explanation, nothing about the answer.');
    expect(fake.requests.length).toBe(before + 12);
    expect(clarifier.load()).toEqual({ active: 0, waiting: 0 });
    expect(deps.broker.runningTotal()).toBe(0);

    // One student asking in every problem at once: two replies are made, the rest are told to wait and cost nothing.
    const eager = students[0]!;
    const burst = await Promise.all(papers[0]!.slice(0, 5).map((item) => eager.say(item.chatId, 'and here?')));
    const answered = burst.filter((r) => r.reply === 'A general explanation, nothing about the answer.');
    const held = burst.filter((r) => /still answering you in other problems/.test(r.reply));
    expect(answered).toHaveLength(2);
    expect(held).toHaveLength(3);
    expect((await eager.mine(id)).clarificationsUsed).toBe(3);
    expect(clarifier.busyFor(eager.id)).toBe(false);
  });
});
