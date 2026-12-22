import crypto from 'node:crypto';
import path from 'node:path';
import type { AgentEvent, MessagePart, TokenUsage, TurnStreamEvent, UserInputQuestion } from '@coursedock/contracts';
import type { AppDeps } from '../deps.ts';
import type { Actor } from '../auth/actor.ts';
import { pricingFor, resolveRoute, upstreamEffort, type CourseConfig } from '../config/load.ts';
import { addUsage, costMicroUsd, snapshotPricing, ZERO_USAGE } from '../db/usage.ts';
import { allowancesFor, studentAllowances } from '../usage/allowances.ts';
import { harnessFor, type TurnContext } from '../harness/index.ts';
import { AGENT_HOME, WORKSPACE, runDockerSandbox, runHostProcess } from '../sandbox/process.ts';
import { attemptHomeDir, directoryBytes, removeAttemptDir, workspaceDirFor, writeFiles } from '../sandbox/workspace.ts';
import { createStreamFolder, foldPaths, redactSecrets } from '../sandbox/fold.ts';
import { courseInstructions } from './instructions.ts';
import { displayNameOf } from '../auth/actor.ts';
import { notifyThread, titleFromContent } from './threads.ts';
import type { ChatRow } from '../db/threads.ts';
import { logger } from '../util/log.ts';
import type { Route } from '@coursedock/contracts';
import type { TurnContribution } from '../connectors/index.ts';
import { libraryInstructions, stageLibrary, type StagedLibrary } from '../library/staging.ts';
import { announcementInstructions, stageAnnouncementFiles, type StagedAnnouncement } from '../announcements/staging.ts';
import { assignmentInstructions } from '../assignments/instructions.ts';
import { familyIds, familyRoot } from './branches.ts';
import { attachmentsRepo } from '../db/attachments.ts';
import { attachmentPath, attachmentRows, uploadsForPrompt, type StoredUpload } from './uploads.ts';

const log = logger('turn');

/** How many times one reply may be restarted in a different workspace (repository switches). */
export const MAX_RESTARTS_PER_TURN = 3;
/** Grace period between a tool asking for a restart and the harness being stopped, so the tool result reaches it. */
const RESTART_GRACE_MS = 250;
const QUESTION_TIMEOUT_MS = 15 * 60 * 1000;

export class TurnError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

export type StartTurnInput = {
  actor: Actor;
  thread: ChatRow;
  content: string;
  route: Route;
  effort: string;
  /** Files already placed in the workspace for this message; recorded against it once it is saved. */
  uploads?: StoredUpload[];
};

export type PendingQuestion = { attemptId: string; requestId: string; questions: UserInputQuestion[]; resolve: (a: Record<string, string[]>) => void; reject: (e: Error) => void };

/**
 * Runs one turn end to end: admission, ledger row, workspace, relay grant,
 * harness process, event normalisation (path folding, secret redaction),
 * persistence, and cleanup. The broker fans the events out to HTTP.
 *
 * A turn runs as one or more segments. A connector tool may ask for a restart
 * (the student's repository changed mid-reply); the harness is then stopped,
 * the connectors prepare the turn again, and a fresh process continues the same
 * reply in the new workspace with a receipt of what was already done.
 */
export class TurnRunner {
  private chatLocks = new Set<number>();
  private attachments: ReturnType<typeof attachmentsRepo>;
  readonly pendingQuestions = new Map<string, PendingQuestion>();

  constructor(private deps: AppDeps) { this.attachments = attachmentsRepo(deps.db); }

  private budgetRefusal(actor: Actor, config: CourseConfig, providerId: string): string | null {
    const inst = actor.institute ? config.institutes[actor.institute] : null;
    if (!inst || actor.role === 'admin') return null;
    const spent = allowancesFor(studentAllowances(this.deps, actor), providerId).find((a) => a.spentMicro >= a.limitMicro);
    if (spent?.provider) {
      const renewal = spent.renews === 'monthly' ? 'It renews next month; ask' : 'It is a one-off allowance for the course; ask';
      return `Your US$${spent.limitMicro / 1e6} ${spent.label} allowance is used up. ${renewal} your institute TA if you need more. Other providers in the model picker are unaffected.`;
    }
    if (spent) return `Your monthly AI budget (US$${spent.limitMicro / 1e6}) is used up. It renews next month; ask your institute TA if you need more.`;
    if (inst.budgets.monthlyUsd !== null) {
      const used = this.deps.usage.instituteMonthMicro(actor.institute!) / 1e6;
      if (used >= inst.budgets.monthlyUsd) return `${inst.label}'s monthly AI budget is exhausted. The course staff have been notified.`;
    }
    return null;
  }

  /** Validates and admits a turn, returning ids the HTTP layer streams against. */
  start(input: StartTurnInput): { attemptId: string; userMessageId: number; assistantMessageId: number } {
    const { actor, thread, content, route, effort, uploads = [] } = input;
    const chatId = thread.id;
    const { deps } = this;
    if (actor.enrollmentStatus === 'audit') throw new TurnError('audit_ai_access_pending', 'AI access is pending until your enrolment is confirmed.', 403);
    // A family (a chat and its branches) shares one workspace, so only one of its members answers at a time.
    const family = familyIds(deps, familyRoot(deps, thread));
    if (family.some((id) => this.chatLocks.has(id) || deps.broker.runningForChat(id))) {
      throw new TurnError('turn_in_progress', family.length > 1 ? 'This chat or one of its branches is already answering. Wait for it to finish or stop it.' : 'This chat is already answering. Wait for it to finish or stop it.', 409);
    }
    if (deps.broker.runningForUser(actor.id) >= deps.env.MAX_CONCURRENT_TURNS_PER_USER) throw new TurnError('too_many_turns', 'You already have chats answering. Wait for one to finish.', 429);
    if (deps.broker.runningTotal() >= deps.env.MAX_CONCURRENT_TURNS) throw new TurnError('busy', 'The AI TA is busy right now. Try again in a minute.', 503);
    const resolved = resolveRoute(deps.config, route);
    const refusal = this.budgetRefusal(actor, deps.config, resolved.provider);
    if (refusal) throw new TurnError('cost_budget_exhausted', refusal, 429);

    const provider = deps.config.providers[resolved.provider]!;
    if (!provider.apiKey || !provider.endpoints[resolved.wire]) throw new TurnError('provider_unavailable', `${provider.label} is not configured on this server.`, 503);
    const model = deps.config.models[resolved.model]!;
    const chosenEffort = (model.efforts as string[]).includes(effort) ? effort : model.defaultEffort;

    const attemptId = crypto.randomUUID();
    const userMessageId = deps.messages.insertUser(chatId, actor.id, content);
    for (const row of attachmentRows(uploads, userMessageId, actor.id)) this.attachments.insert(row);
    const assistantMessageId = deps.messages.insertAssistantPlaceholder(chatId, attemptId);
    const pricing = snapshotPricing(pricingFor(deps.config, resolved.provider, resolved.model), `${resolved.provider}:${resolved.model}:v2`);
    deps.usage.start({
      attemptId, userId: actor.id, chatId, canonicalModel: resolved.model, providerModel: resolved.upstreamModel,
      provider: resolved.provider, harness: resolved.harness, routeId: resolved.id, effort: chosenEffort,
      institute: actor.institute, pricing,
    });
    deps.threads.setLastRoute(chatId, resolved.id, chosenEffort);
    deps.threads.touch(chatId);
    const abort = new AbortController();
    deps.broker.create(attemptId, chatId, actor.id, abort);
    this.chatLocks.add(chatId);
    deps.broker.publish(attemptId, { type: 'accepted', userMessageId, assistantMessageId, attemptId });
    // Other readers of a discussion learn a reply is streaming and attach to it.
    notifyThread(deps, thread);

    void this.execute({ actor, thread, attemptId, assistantMessageId, content, uploads, resolved, chosenEffort, pricing, abort })
      .catch((err) => log.error('turn crashed', { attemptId, error: String(err?.stack ?? err) }))
      .finally(() => { this.chatLocks.delete(chatId); deps.broker.end(attemptId); notifyThread(deps, thread); });
    return { attemptId, userMessageId, assistantMessageId };
  }

  /** Ask the student something in the browser; resolves with their answer. Shared by harness question cards and connector tools. */
  private ask(attemptId: string, questions: UserInputQuestion[]): Promise<Record<string, string[]>> {
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      this.pendingQuestions.set(requestId, { attemptId, requestId, questions, resolve, reject });
      this.deps.broker.publish(attemptId, { type: 'agent', event: { type: 'user_input_request', requestId, questions } });
      setTimeout(() => { if (this.pendingQuestions.delete(requestId)) reject(new Error('no answer within 15 minutes')); }, QUESTION_TIMEOUT_MS).unref();
    });
  }

  private dropQuestions(attemptId: string, reason: string) {
    for (const [id, p] of this.pendingQuestions) {
      if (p.attemptId !== attemptId) continue;
      this.pendingQuestions.delete(id);
      p.reject(new Error(reason));
    }
  }

  private async execute(a: {
    actor: Actor; thread: ChatRow; attemptId: string; assistantMessageId: number; content: string; uploads: StoredUpload[];
    resolved: ReturnType<typeof resolveRoute>; chosenEffort: string; pricing: ReturnType<typeof snapshotPricing>; abort: AbortController;
  }) {
    const { deps } = this;
    const { actor, thread, attemptId, assistantMessageId, content, uploads, resolved, chosenEffort, pricing, abort } = a;
    const chatId = thread.id;
    const discussion = thread.visibility === 'course' || thread.visibility === 'institute';
    // Several people write a discussion or a group chat, so user turns carry their writer's name and each writer has their own folder.
    const shared = thread.visibility !== 'private';
    const startedAt = Date.now();
    const model = deps.config.models[resolved.model]!;
    const harness = harnessFor(resolved.harness);
    const isDocker = deps.env.SANDBOX_MODE === 'docker';
    const hostHome = attemptHomeDir(deps.env.dataDir, attemptId);
    const homePath = isDocker ? AGENT_HOME : hostHome;
    const relayBaseUrl = isDocker
      ? (deps.env.RELAY_URL_FROM_SANDBOX || `http://host.docker.internal:${deps.env.RELAY_PORT}`)
      : `http://127.0.0.1:${deps.env.RELAY_PORT}`;

    // Usage is accumulated across every upstream call the relay sees for this attempt.
    let usageTotal: TokenUsage = { ...ZERO_USAGE };
    let harnessUsage: TokenUsage | null = null;
    /** The limit that stopped this reply mid-way, as the student should read it; null while none has. */
    let quotaHit: string | null = null;
    const inst = actor.institute ? deps.config.institutes[actor.institute] : null;
    // What the student had spent against each allowance this turn draws from, before it started.
    const allowances = allowancesFor(studentAllowances(deps, actor), resolved.provider);
    const instSpentBefore = actor.institute ? deps.usage.instituteMonthMicro(actor.institute) : 0;
    const recordUsage = (u: TokenUsage) => {
      usageTotal = addUsage(usageTotal, u);
      const cost = costMicroUsd(usageTotal, pricing);
      deps.usage.updateUsage(attemptId, usageTotal, cost);
      deps.broker.publish(attemptId, { type: 'quota', usage: usageTotal, costUsd: cost / 1e6, remainingUsd: remaining(cost) });
    };
    // What the student has left, across every allowance that binds them: the tightest one is what they can still spend.
    const remaining = (costMicro: number): number | null =>
      allowances.length ? Math.max(0, Math.min(...allowances.map((a) => a.limitMicro - a.spentMicro - costMicro))) / 1e6 : null;
    const grant = deps.grants.issue({
      attemptId, userId: actor.id, providerId: resolved.provider, canonicalModel: resolved.model,
      upstreamModel: resolved.upstreamModel, wire: resolved.wire,
      onUsage: recordUsage,
      checkBudget: () => {
        if (!inst || actor.role === 'admin') return null;
        const cost = costMicroUsd(usageTotal, pricing);
        const hit = allowances.find((a) => a.spentMicro + cost >= a.limitMicro);
        if (hit) { quotaHit = hit.provider ? `your ${hit.label} allowance` : 'your monthly AI budget'; return hit.provider ? `${hit.label} allowance exhausted` : 'monthly student budget exhausted'; }
        if (inst.budgets.monthlyUsd !== null && (instSpentBefore + cost) / 1e6 >= inst.budgets.monthlyUsd) { quotaHit = `${inst.label}'s monthly AI budget`; return 'institute budget exhausted'; }
        return null;
      },
    });

    // A branch works in its root's workspace (and repository) and gets the root's context; everything below keys on `root`.
    const root = familyRoot(deps, thread);
    const familySize = root.branch_count + 1;
    // Inside an announcement chat the model gets the announcement as context and its files read-only under announcement/.
    // An assignment chat gets the brief and the staff's confidential guidance instead (v1 delivered assignments through
    // announcements, so such a chat carries both ids; the assignment wins).
    const assignment = root.assignment_id ? deps.assignments.get(root.assignment_id) : null;
    const announcement = assignment ? null : deps.announcements.forChat(root.id);
    const assignmentBlock = assignment ? [assignmentInstructions(assignment, deps.assignments.questionsOf(assignment.id))] : [];
    // In a discussion or a group chat several people share the thread, so user turns carry the writer's name.
    const speakerOf = (m: { author_nickname: string | null; author_legal_name: string | null; author_email: string | null }) =>
      m.author_email ? displayNameOf({ nickname: m.author_nickname, legal_name: m.author_legal_name, email: m.author_email }) : 'a participant';
    const transcript = deps.messages.listForChat(chatId)
      .filter((m) => m.id !== assistantMessageId && m.status === 'complete' && m.content.trim())
      .slice(0, -1) // the just-inserted user message is the prompt itself
      .slice(-40)
      // Earlier uploads are named so a later question about "the CSV I sent" still resolves.
      .map((m) => ({ role: m.role, content: m.content + (m.role === 'user' ? uploadsForPrompt(this.attachments.ofMessage(m.id).map((r) => ({ ...r, relPath: attachmentPath(r) })), '').note : ''), speaker: shared && m.role === 'user' ? speakerOf(m) : undefined }));

    const parts: MessagePart[] = [];
    let text = '';
    // Every workspace root this turn has used (a restart may change it) is folded out of what the student sees.
    const roots: string[] = ['/workspace'];
    let hostWorkspace = workspaceDirFor(deps.env.dataDir, root.id, actor.id);
    let folder = createStreamFolder(roots);
    const secrets = [grant.token];
    const clean = (s: string) => redactSecrets(foldPaths(s, roots), secrets);
    const pushText = (delta: string) => {
      if (!delta) return;
      text += delta;
      const last = parts[parts.length - 1];
      if (last?.type === 'text') last.text += delta; else parts.push({ type: 'text', text: delta });
      deps.broker.publish(attemptId, { type: 'agent', event: { type: 'text_delta', delta } });
    };
    let endStatus: AgentEvent extends { type: 'turn_completed' } ? never : 'completed' | 'cancelled' | 'failed' | 'timed_out' | 'quota_interrupted' = 'failed';
    let endError: string | undefined;
    const timeout = setTimeout(() => { endStatus = 'timed_out'; abort.abort(); }, deps.env.TURN_TIMEOUT_MS);
    // Over the limit, the sandbox is killed, which the harness reports as a bare
    // exit code. The student needs the real reason and the way out, so the size
    // message is set here and kept over whatever the harness says afterwards.
    let sizeExceeded = false;
    const mb = (n: number) => { const m = n / 1024 / 1024; return `${m >= 10 ? Math.round(m) : m.toFixed(1)} MB`; };
    const overLimit = () => {
      const bytes = directoryBytes(hostWorkspace);
      if (bytes <= deps.env.SANDBOX_WORKSPACE_MAX_BYTES) return false;
      sizeExceeded = true;
      endError = `the workspace is over its size limit (${mb(bytes)} of ${mb(deps.env.SANDBOX_WORKSPACE_MAX_BYTES)}). Delete files from the Workspace panel, then ask again`;
      return true;
    };
    // Checked before the sandbox starts: a folder already over the limit would only be killed seconds in.
    if (overLimit()) abort.abort();
    const sizeWatch = setInterval(() => { if (overLimit()) abort.abort(); }, 2000);

    // Restarts: a connector tool (repository create/switch/delete) asks for one; the segment loop below honours it.
    const receipts: string[] = [];
    let restarts = 0;
    let restartRequested: string | null = null;
    let segmentAbort = new AbortController();
    // Tools reached through the relay act on the family root: its repository binding is the branch's too.
    deps.attempts.register({
      attemptId, actor, chatId: root.id, prompt: content,
      askUser: (questions) => this.ask(attemptId, questions),
      requestRestart: (receipt) => {
        if (abort.signal.aborted || restartRequested !== null || restarts >= MAX_RESTARTS_PER_TURN) return false;
        restartRequested = receipt;
        const current = segmentAbort;
        setTimeout(() => current.abort(), RESTART_GRACE_MS).unref();
        return true;
      },
    });

    try {
      for (;;) {
        restartRequested = null;
        segmentAbort = new AbortController();
        const onTurnAbort = () => segmentAbort.abort();
        abort.signal.addEventListener('abort', onTurnAbort, { once: true });
        if (abort.signal.aborted) segmentAbort.abort();
        const contributions: TurnContribution[] = [];
        let proc: ReturnType<typeof runDockerSandbox> | null = null;
        let staged: StagedLibrary | null = null;
        let stagedAnnouncement: StagedAnnouncement | null = null;
        try {
          // Connectors may swap the workspace (a repository checkout), add MCP servers and instructions.
          for (const k of deps.connectors.list()) {
            try {
              const contribution = await k.prepareTurn({ actor, chatId: root.id, relay: { baseUrl: relayBaseUrl, token: grant.token } });
              if (contribution) contributions.push(contribution);
            } catch (err) {
              throw new Error(`${k.label}: ${String((err as Error).message ?? err)}`);
            }
          }
          hostWorkspace = contributions.find((k) => k.workspaceDir)?.workspaceDir ?? workspaceDirFor(deps.env.dataDir, root.id, actor.id);
          // A swapped-in checkout is measured too, before its sandbox starts.
          if (overLimit()) abort.abort();
          const workspacePath = isDocker ? WORKSPACE : hostWorkspace;
          const attached = uploadsForPrompt(uploads, workspacePath);
          for (const r of [workspacePath, hostWorkspace]) if (!roots.includes(r)) roots.push(r);
          folder = createStreamFolder(roots);

          // Active Library items appear read-only under library/ for this segment only.
          try {
            staged = stageLibrary({
              dataDir: deps.env.dataDir, attemptId, hostWorkspace, docker: isDocker,
              items: deps.library.activeFor(actor.id).map((item) => ({ item, files: deps.library.filesOf(item.id) })),
            });
          } catch (err) {
            const libraryNotice = `Library material was not attached to this turn: ${String((err as Error).message ?? err)}.`;
            log.warn('library staging failed', { attemptId, error: libraryNotice });
            deps.broker.publish(attemptId, { type: 'agent', event: { type: 'notice', level: 'warning', message: libraryNotice } });
          }
          if (announcement) {
            try {
              stagedAnnouncement = stageAnnouncementFiles({ dataDir: deps.env.dataDir, attemptId, hostWorkspace, docker: isDocker, files: deps.announcements.attachmentsOf(announcement.id) });
            } catch (err) {
              const notice = `The announcement's files were not attached to this turn: ${String((err as Error).message ?? err)}.`;
              log.warn('announcement staging failed', { attemptId, error: notice });
              deps.broker.publish(attemptId, { type: 'agent', event: { type: 'notice', level: 'warning', message: notice } });
            }
          }

          const ctx: TurnContext = {
            attemptId, workspacePath, homePath, relayBaseUrl, relayToken: grant.token,
            model: { canonical: resolved.model, upstream: resolved.upstreamModel, contextWindow: model.contextWindow, effort: chosenEffort as never, upstreamEffort: upstreamEffort(model, chosenEffort as never), wire: resolved.wire },
            instructions: [
              courseInstructions(actor, {
                instituteLabel: actor.instituteLabel,
                workspaceNote: discussion
                  ? `Files you create persist between your turns here, but only ${actor.displayName} can see them: the working directory is theirs, not the thread's.`
                  : thread.visibility === 'group'
                  ? `Files you create persist between turns, but each member of the group has their own working directory here: what you save now is visible to ${actor.displayName} only, not to the rest of the group. Put anything the group needs in the chat itself.`
                  : familySize > 1
                    ? `Files you create persist between turns. This chat is one of ${familySize} branches of the same conversation${thread.parent_chat_id !== null ? ' (it continues from an earlier point of the original chat)' : ''}, and all of them share this working directory: look at what is already there before creating files, and do not overwrite work from another branch without reason.`
                    : 'Files you create persist between turns of this chat.',
                discussion: discussion ? { visibility: thread.visibility as 'course' | 'institute', instituteLabel: thread.institute ? deps.config.institutes[thread.institute]?.label ?? thread.institute : null } : undefined,
                group: thread.group_id !== null ? { name: thread.group_name ?? 'your group', members: deps.groups.memberIds(thread.group_id).length } : undefined,
              }),
              ...assignmentBlock,
              ...(announcement ? [announcementInstructions(announcement, stagedAnnouncement?.entries ?? [])] : []),
              ...(staged ? [libraryInstructions(staged.entries)] : []),
              ...contributions.map((k) => k.instructions).filter(Boolean),
            ].join('\n'),
            transcript, prompt: receipts.length ? continuationPrompt(content, receipts, text) : content + attached.note, speaker: shared ? actor.displayName : undefined, imagePaths: attached.imagePaths,
            mcpServers: Object.assign({}, ...contributions.map((k) => k.mcpServers ?? {})),
            askUser: (questions) => this.ask(attemptId, questions),
            signal: segmentAbort.signal,
          };
          const launch = harness.prepare(ctx);
          writeFiles(hostHome, launch.homeFiles);
          writeFiles(hostWorkspace, launch.workspaceFiles.map((f) => ({ ...f, mode: 0o644 })));
          proc = isDocker
            ? runDockerSandbox(
                { name: `d8-${attemptId.slice(0, 12)}-${restarts}`, workspaceDir: hostWorkspace, homeDir: hostHome, mounts: [staged?.mount, stagedAnnouncement?.mount].filter((m): m is NonNullable<typeof m> => Boolean(m)), env: launch.env, argv: launch.argv },
                { image: deps.env.SANDBOX_IMAGE, network: deps.env.SANDBOX_NETWORK, memory: deps.env.SANDBOX_MEMORY, cpus: deps.env.SANDBOX_CPUS, pidsLimit: deps.env.SANDBOX_PIDS_LIMIT, tmpfsSize: deps.env.SANDBOX_TMPFS_SIZE },
                deps.env.RELAY_URL_FROM_SANDBOX ? [] : ['--add-host', 'host.docker.internal:host-gateway'],
              )
            : runHostProcess({ name: attemptId, workspaceDir: hostWorkspace, homeDir: hostHome, mounts: [], env: launch.env, argv: launch.argv, hostWorkspaceDir: hostWorkspace, hostHomeDir: hostHome });

          for await (const raw of harness.run(ctx, proc)) {
            const event = raw;
            switch (event.type) {
              case 'text_delta':
                pushText(redactSecrets(folder.push(event.delta), secrets));
                break;
              case 'reasoning_delta': {
                const delta = clean(event.delta);
                const last = parts[parts.length - 1];
                if (last?.type === 'reasoning') last.text += delta; else parts.push({ type: 'reasoning', text: delta });
                deps.broker.publish(attemptId, { type: 'agent', event: { type: 'reasoning_delta', delta } });
                break;
              }
              case 'tool_started': {
                pushText(folder.flush());
                const input = { ...event.input, command: event.input.command && clean(event.input.command), path: event.input.path && clean(event.input.path), cwd: event.input.cwd && clean(event.input.cwd), changes: event.input.changes?.map((c) => ({ ...c, path: clean(c.path), diff: clean(c.diff) })) };
                const started = { ...event, title: clean(event.title), input };
                parts.push({ type: 'tool', toolCallId: event.toolCallId, kind: event.kind, title: started.title, input, status: 'running' });
                deps.broker.publish(attemptId, { type: 'agent', event: started });
                break;
              }
              case 'tool_delta': {
                const delta = { ...event, outputDelta: event.outputDelta && clean(event.outputDelta), changes: event.changes?.map((c) => ({ ...c, path: clean(c.path), diff: clean(c.diff) })) };
                const part = parts.find((p) => p.type === 'tool' && p.toolCallId === event.toolCallId);
                if (part?.type === 'tool') {
                  if (delta.outputDelta) part.output = { ...(part.output ?? {}), text: ((part.output?.text ?? '') + delta.outputDelta).slice(-12_000) };
                  if (delta.changes) part.input = { ...part.input, changes: delta.changes };
                }
                deps.broker.publish(attemptId, { type: 'agent', event: delta });
                break;
              }
              case 'tool_completed': {
                const output = event.output && { ...event.output, text: event.output.text && clean(event.output.text).slice(0, 12_000), changes: event.output.changes?.map((c) => ({ ...c, path: clean(c.path), diff: clean(c.diff) })) };
                const part = parts.find((p) => p.type === 'tool' && p.toolCallId === event.toolCallId);
                if (part?.type === 'tool') { part.status = event.status; if (output) part.output = { ...(part.output ?? {}), ...output }; }
                deps.broker.publish(attemptId, { type: 'agent', event: { ...event, output } });
                break;
              }
              case 'usage':
                harnessUsage = event.usage;
                break;
              case 'turn_started':
              case 'notice':
                deps.broker.publish(attemptId, { type: 'agent', event });
                break;
              case 'user_input_request':
                // Already published from askUser with the server-side request id.
                break;
              case 'turn_completed':
                pushText(folder.flush());
                // A segment that ends because a restart was requested is not the end of the reply.
                if (restartRequested) break;
                if (endStatus !== 'timed_out') endStatus = quotaHit !== null ? 'quota_interrupted' : event.status;
                if (!sizeExceeded) endError = event.error ?? endError;
                deps.broker.publish(attemptId, { type: 'agent', event: { ...event, status: endStatus, error: endError && clean(endError) } });
                break;
            }
          }
          pushText(folder.flush());
        } catch (err) {
          endError = String((err as Error)?.message ?? err);
          log.error('turn failed', { attemptId, error: endError });
        } finally {
          abort.signal.removeEventListener('abort', onTurnAbort);
          if (proc) await proc.kill().catch(() => {});
          staged?.cleanup(); // before any connector sync-back so library links never reach a commit
          stagedAnnouncement?.cleanup();
          // Any tool still waiting on the process is now orphaned (a mid-turn tool cannot outlive its segment).
          this.dropQuestions(attemptId, restartRequested ? 'the reply restarted in a new workspace' : 'the reply ended');
          for (const k of contributions) {
            if (!k.afterTurn) continue;
            try {
              const result = await k.afterTurn({ status: restartRequested ? 'restarting' : endStatus });
              if (result?.notice) deps.broker.publish(attemptId, { type: 'agent', event: { type: 'notice', level: 'info', message: result.notice } });
            } catch (err) {
              log.warn('connector afterTurn failed', { attemptId, error: String((err as Error).message ?? err) });
            }
          }
        }
        if (restartRequested && !abort.signal.aborted) {
          restarts++;
          receipts.push(restartRequested);
          // The harness was stopped right after the tool result; any tool it had not closed did complete.
          for (const p of parts) {
            if (p.type !== 'tool' || p.status !== 'running') continue;
            p.status = 'completed';
            deps.broker.publish(attemptId, { type: 'agent', event: { type: 'tool_completed', toolCallId: p.toolCallId, status: 'completed' } });
          }
          endStatus = 'failed';
          endError = undefined;
          log.info('turn restarting', { attemptId, restarts, receipt: restartRequested });
          continue;
        }
        break;
      }
    } finally {
      clearTimeout(timeout);
      clearInterval(sizeWatch);
      deps.attempts.unregister(attemptId);
      deps.grants.revoke(grant.token);
      // The relay saw nothing (e.g. host mode against a harness that reports its own usage): fall back to the harness figure.
      if (usageTotal.inputTokens === 0 && usageTotal.outputTokens === 0 && harnessUsage) recordUsage(harnessUsage);
      if (abort.signal.aborted && endStatus !== 'timed_out' && endStatus !== 'quota_interrupted') endStatus = sizeExceeded ? 'failed' : 'cancelled';
      if (endStatus === 'quota_interrupted') pushText(`\n\n> AI spending stopped: ${quotaHit ?? 'a budget'} ran out during this reply.`);
      if (endStatus === 'timed_out') pushText('\n\n> The reply was stopped because it exceeded the time limit.');
      if (endStatus === 'failed' && endError && !text.trim()) pushText(`> The AI TA could not answer: ${briefError(clean(endError))}`);
      const finalStatus = endStatus === 'completed' ? 'complete' : 'error';
      deps.messages.finalizeAssistant(assistantMessageId, text, parts, finalStatus);
      deps.usage.finalize(attemptId, { status: endStatus, durationMs: Date.now() - startedAt, replyChars: text.length, quotaInterrupted: endStatus === 'quota_interrupted', countsAsReply: endStatus === 'completed' });
      deps.threads.touch(chatId);
      this.maybeTitle(chatId, content);
      deps.broker.publish(attemptId, { type: 'done', messageId: assistantMessageId, content: text, parts, durationMs: Date.now() - startedAt });
      if (endStatus !== 'completed') deps.broker.publish(attemptId, { type: 'error', code: endStatus, message: endError ? briefError(clean(endError)) : endStatus });
      removeAttemptDir(deps.env.dataDir, attemptId);
      log.info('turn finished', { attemptId, status: endStatus, ms: Date.now() - startedAt, tokens: usageTotal.totalTokens, restarts });
    }
  }

  /** A private chat is named after its first message; a discussion was titled when it was opened. */
  private maybeTitle(chatId: number, firstUserContent: string) {
    const chat = this.deps.threads.get(chatId);
    if (!chat || chat.title !== 'New chat') return;
    this.deps.threads.setTitle(chatId, titleFromContent(firstUserContent, 'New chat'), true);
  }

  answer(requestId: string, answers: Record<string, string[]>): boolean {
    const p = this.pendingQuestions.get(requestId);
    if (!p) return false;
    this.pendingQuestions.delete(requestId);
    p.resolve(answers);
    return true;
  }

  stop(attemptId: string) {
    this.deps.broker.cancel(attemptId);
  }
}

/**
 * The prompt for a restarted segment: the student's message plus what this
 * reply already did, so the model continues instead of repeating itself.
 */
export function continuationPrompt(content: string, receipts: string[], replySoFar: string): string {
  const tail = replySoFar.trim().slice(-2000);
  return [
    content.trim(),
    '',
    '[Platform note, not written by the student] This reply was restarted after a repository change. Already completed earlier in this same reply:',
    ...receipts.map((r, i) => `${i + 1}. ${r}`),
    'Your working directory now reflects that. Continue the student\'s request from here; do not repeat these operations or claim they are still pending.',
    ...(tail ? ['Your reply so far (already shown to the student):', tail] : []),
  ].join('\n');
}

export const relativeWorkspacePath = (p: string) => path.posix.normalize(p).replace(/^\/+/, '');

/** Provider errors arrive as multi-line SSE dumps; students get the first sentence, operators get the journal. */
export function briefError(message: string): string {
  const first = message.split(/\r?\n/)[0]?.trim() ?? message;
  const json = first.match(/"message"\s*:\s*"([^"]{1,200})"/);
  const core = json?.[1] ?? first;
  return core.length > 240 ? `${core.slice(0, 237)}…` : core;
}
