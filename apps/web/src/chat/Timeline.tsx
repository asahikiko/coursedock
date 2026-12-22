import { useEffect, useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { Brain, Check, ChevronRight, Eye, FileDiff, FileText, Globe, List, ListChecks, Search, Terminal, TriangleAlert, Wrench } from 'lucide-react';
import type { FileChange, ToolKind, ToolOutput } from '@coursedock/contracts';
import { Markdown } from './Markdown.tsx';

/**
 * The turn's activity, rendered the way the Codex app does it (ported from
 * lezi-fun/codex-webui): a plain summary line that shimmers with the current
 * step while the agent works and folds into "Edited a file and ran commands"
 * when it is done; command rows that open into a `$` shell block with output
 * and an exit footer; exploration rows (reads, searches, listings) that show
 * no output; inline diffs with signed lines; reasoning that is open while it
 * streams and collapses afterwards.
 */
export type TimelineStep =
  | { kind: 'thinking'; id: string; text: string; running: boolean }
  | { kind: 'tool'; id: string; tool: ToolKind; title: string; input: { command?: string; path?: string; query?: string; changes?: FileChange[]; args?: unknown }; output?: ToolOutput; status: 'running' | 'completed' | 'failed' | 'declined' };

type Summary = { label: string; detail: string; category: 'command' | 'read' | 'search' | 'list' | 'edit' | 'web' | 'image' | 'tool' | 'reasoning' | 'plan'; active: boolean; tone: 'active' | 'success' | 'error' };

function summarize(step: TimelineStep): Summary {
  if (step.kind === 'thinking') return { label: step.running ? 'Thinking' : 'Thought', detail: '', category: 'reasoning', active: step.running, tone: step.running ? 'active' : 'success' };
  const active = step.status === 'running';
  const failed = step.status === 'failed' || step.status === 'declined';
  const tone: Summary['tone'] = failed ? 'error' : active ? 'active' : 'success';
  switch (step.tool) {
    case 'read': return { label: active ? 'Reading' : 'Read', detail: step.title, category: 'read', active, tone };
    case 'search': return { label: active ? 'Searching' : 'Searched', detail: step.title, category: 'search', active, tone };
    case 'web_search': return { label: active ? 'Searching the web' : 'Searched the web', detail: step.title, category: 'web', active, tone };
    case 'file_change': {
      const n = step.input.changes?.length ?? 0;
      return { label: active ? 'Editing files' : failed ? 'File edit failed' : n === 1 ? 'Edited a file' : 'Edited files', detail: (step.input.changes ?? []).map((c) => c.path).join(', ') || step.title, category: 'edit', active, tone };
    }
    case 'image_view': return { label: active ? 'Viewing image' : 'Viewed image', detail: step.title, category: 'image', active, tone };
    case 'plan': case 'todo': return { label: active ? 'Planning' : 'Planned', detail: '', category: 'plan', active, tone };
    case 'mcp': case 'other': return { label: active ? `Using ${step.title}` : failed ? `${step.title} failed` : `Used ${step.title}`, detail: '', category: 'tool', active, tone };
    default: return { label: active ? 'Running command' : failed ? 'Command failed' : 'Ran command', detail: step.input.command ?? step.title, category: 'command', active, tone };
  }
}

const ICONS: Record<Summary['category'], typeof Terminal> = { command: Terminal, read: FileText, search: Search, list: List, edit: FileDiff, web: Globe, image: Eye, tool: Wrench, reasoning: Brain, plan: ListChecks };

function joinParts(parts: string[]) {
  return parts.length < 2 ? parts[0] ?? 'Worked' : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** "Edited a file, read files and ran commands", in the Codex app's word order. */
export function completedSummary(steps: TimelineStep[]): string {
  const s = steps.map((step) => ({ step, data: summarize(step) }));
  const edits = s.filter(({ step, data }) => step.kind === 'tool' && step.tool === 'file_change' && data.tone !== 'error').reduce((n, { step }) => n + Math.max(1, (step as Extract<TimelineStep, { kind: 'tool' }>).input.changes?.length ?? 0), 0);
  const explored = s.some(({ data }) => ['read', 'search', 'list'].includes(data.category) && data.tone !== 'error');
  const commands = s.filter(({ data }) => data.category === 'command').length;
  const web = s.some(({ data }) => data.category === 'web' && data.tone !== 'error');
  const images = s.some(({ data }) => data.category === 'image' && data.tone !== 'error');
  const tools = s.some(({ data }) => data.category === 'tool' && data.tone !== 'error');
  const thought = s.some(({ data }) => data.category === 'reasoning');
  const failed = s.some(({ data }) => data.tone === 'error');
  const parts: string[] = [];
  const add = (leading: string, following: string) => parts.push(parts.length ? following : leading);
  if (edits) add(edits === 1 ? 'Edited a file' : 'Edited files', edits === 1 ? 'edited a file' : 'edited files');
  if (explored) add('Read files', 'read files');
  if (commands) add(commands === 1 ? 'Ran a command' : 'Ran commands', commands === 1 ? 'ran a command' : 'ran commands');
  if (web) add('Searched the web', 'searched the web');
  if (images) add('Viewed images', 'viewed images');
  if (tools) add('Used tools', 'used tools');
  if (!parts.length) return failed ? 'Activity failed' : thought ? 'Thought about it' : 'Worked';
  return joinParts(parts);
}

function primaryStep(steps: TimelineStep[]): TimelineStep | undefined {
  const s = steps.map((step) => ({ step, data: summarize(step) }));
  const find = (p: (x: { step: TimelineStep; data: Summary }) => boolean) => s.find(p)?.step;
  return find(({ data }) => data.category === 'edit' && data.tone !== 'error') ?? find(({ data }) => ['read', 'search', 'list'].includes(data.category) && data.tone !== 'error')
    ?? find(({ data }) => data.category === 'command' && data.tone !== 'error') ?? find(({ data }) => data.category === 'web' && data.tone !== 'error')
    ?? find(({ data }) => data.tone === 'error') ?? steps[0];
}

export function formatWorked(ms: number | null | undefined): string | null {
  if (!Number.isFinite(ms as number) || (ms as number) < 1000) return null;
  const seconds = Math.max(1, Math.round((ms as number) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60), rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

/** Signed diff lines from a unified diff string, the way the Review panel shows them. */
export function DiffLines({ diff }: { diff: string }) {
  const lines = diff.split('\n');
  return (
    <div className="review-lines">
      {lines.map((line, i) => {
        if (line.startsWith('@@')) return <div key={i} className="review-hunk-head">{line}</div>;
        if (line.startsWith('+++') || line.startsWith('---')) return null;
        const type = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'delete' : 'context';
        const text = type === 'context' ? line.replace(/^ /, '') : line.slice(1);
        return <div key={i} className={`review-line ${type}`}><span className="review-sign">{type === 'add' ? '+' : type === 'delete' ? '−' : ' '}</span><code>{text || ' '}</code></div>;
      })}
    </div>
  );
}

function Row({ step, data, expandedByDefault, persistKey }: { step: TimelineStep; data: Summary; expandedByDefault: boolean; persistKey: string | null }) {
  const [expanded, setExpanded] = useState<boolean>(() => {
    if (persistKey) { try { const v = localStorage.getItem(persistKey); if (v === 'open') return true; if (v === 'closed') return false; } catch { /* ignore */ } }
    return expandedByDefault;
  });
  // A streaming reasoning row stays open; when it settles it folds unless the student opened it.
  const thinkingRunning = step.kind === 'thinking' ? step.running : null;
  useEffect(() => { if (thinkingRunning !== null) setExpanded(thinkingRunning); }, [thinkingRunning]);
  const toggle = () => { setExpanded((e) => { const next = !e; if (persistKey) { try { localStorage.setItem(persistKey, next ? 'open' : 'closed'); } catch { /* ignore */ } } return next; }); };
  const Icon = data.tone === 'error' ? TriangleAlert : ICONS[data.category];

  if (step.kind === 'thinking') {
    const text = step.text.trim();
    const expandable = !step.running && Boolean(text);
    return (
      <div className="activity-block">
        <button type="button" className={clsx('activity-item reasoning-activity', expanded && 'expanded', data.active && 'active')} onClick={expandable ? toggle : undefined} disabled={!expandable && !step.running} aria-expanded={expanded}>
          <span className={clsx('activity-name', data.active && 'loading-shimmer')}>{data.label}</span>
          {expandable && <ChevronRight size={14} className="activity-chevron" />}
        </button>
        {(expanded || step.running) && text ? <div className="activity-output reasoning-output"><Markdown text={text} className="text-[13.5px]" /></div> : null}
      </div>
    );
  }

  const out = step.output?.text ?? '';
  const changes = step.output?.changes?.length ? step.output.changes : step.input.changes ?? [];
  if (data.category === 'command') {
    // The adapter already stripped the `bash -lc "..."` wrapper into the title; show that, as the Codex app does.
    const command = step.title || step.input.command || 'command';
    const exit = step.output?.exitCode;
    const footer = data.active ? null : data.tone === 'error' ? (exit == null ? 'Failed' : `Exit code ${exit}`) : 'Success';
    return (
      <div className="activity-block">
        <button type="button" className={clsx('activity-item command-activity', expanded && 'expanded', data.tone, data.active && 'active')} onClick={toggle} aria-expanded={expanded}>
          <Terminal size={15} className="activity-icon" />
          <span className={clsx('activity-name', data.active && 'loading-shimmer')}>{data.active ? data.label : expanded ? 'Ran command' : `Ran ${command}`}</span>
          <ChevronRight size={14} className="activity-chevron" />
        </button>
        {expanded && (
          <div className="activity-output command-shell-wrap">
            <div className="command-shell">
              <div className="command-shell-command"><span aria-hidden>$</span><code>{command}</code></div>
              <div className="command-shell-output"><pre className={clsx(!out && 'empty')}>{out || (data.active ? '' : 'No output')}</pre></div>
              <div className="command-shell-footer">{footer === 'Success' && <Check size={12} />}<span>{footer ?? ''}</span></div>
            </div>
          </div>
        )}
      </div>
    );
  }

  const expandable = (data.category === 'edit' && changes.length > 0) || (['tool', 'web', 'plan', 'image'].includes(data.category) && Boolean(out || step.output?.error));
  return (
    <div className="activity-block">
      <button type="button" className={clsx('activity-item', expanded && 'expanded', data.tone, data.active ? 'active' : 'settled')} onClick={expandable ? toggle : undefined} disabled={!expandable} aria-expanded={expandable ? expanded : undefined}>
        <Icon size={15} className="activity-icon" />
        <span className={clsx('activity-name', data.active && 'loading-shimmer')}>
          <span>{data.label}</span>{data.detail ? <span className="activity-detail"> {data.detail}</span> : null}
        </span>
        {expandable && <ChevronRight size={14} className="activity-chevron" />}
      </button>
      {expanded && data.category === 'edit' && changes.length > 0 && (
        <div className="activity-output file-change-output">
          {changes.map((c, i) => (
            <section key={`${c.path}-${i}`} className="file-change-output-item">
              <div className="file-change-output-head"><FileDiff size={13} /><span>{c.path}</span><small>{c.kind}</small></div>
              {c.diff ? <div className="file-change-inline-diff"><DiffLines diff={c.diff} /></div> : null}
            </section>
          ))}
        </div>
      )}
      {expanded && data.category !== 'edit' && (out || step.output?.error) && (
        <div className="activity-output"><pre>{out}{step.output?.error ? `\n${step.output.error}` : ''}</pre></div>
      )}
    </div>
  );
}

export function Timeline({ steps, running, persistKey }: { steps: TimelineStep[]; running: boolean; persistKey: string | null }): ReactNode {
  const single = steps.length === 1;
  const activeStep = useMemo(() => [...steps].reverse().find((s) => summarize(s).active), [steps]);
  const [open, setOpen] = useState<boolean>(() => {
    if (persistKey) { try { const v = localStorage.getItem(persistKey); if (v === 'open') return true; if (v === 'closed') return false; } catch { /* ignore */ } }
    return running;
  });
  useEffect(() => { if (running) setOpen(true); }, [running]);
  useEffect(() => { if (!running && persistKey) { try { if (!localStorage.getItem(persistKey)) setOpen(false); } catch { setOpen(false); } } else if (!running) setOpen(false); }, [running, persistKey]);
  const toggle = () => setOpen((o) => { const next = !o; if (persistKey) { try { localStorage.setItem(persistKey, next ? 'open' : 'closed'); } catch { /* ignore */ } } return next; });

  const summaryStep = activeStep ?? primaryStep(steps);
  const summaryData = summaryStep ? summarize(summaryStep) : null;
  const SummaryIcon = summaryData && summaryData.category !== 'reasoning' ? (summaryData.tone === 'error' ? TriangleAlert : ICONS[summaryData.category]) : null;
  const label = activeStep ? summarize(activeStep).label + (summarize(activeStep).detail ? ` ${summarize(activeStep).detail}` : '') : completedSummary(steps);

  return (
    <div className={clsx('activity-group', running && 'active', single && 'single')}>
      {!single && (
        <button type="button" className={clsx('activity-summary', open && 'open')} onClick={toggle} aria-expanded={open}>
          {SummaryIcon && <span className="activity-summary-icon"><SummaryIcon size={15} /></span>}
          <span className={clsx('activity-summary-copy', running && 'loading-shimmer')}>{label}</span>
          <ChevronRight size={14} className="activity-chevron" />
        </button>
      )}
      {(open || single) && (
        <div className="activity-items">
          {steps.map((s, i) => <Row key={s.id} step={s} data={summarize(s)} expandedByDefault={s.kind === 'thinking' ? s.running : false} persistKey={persistKey ? `${persistKey}:${s.id}` : null} />)}
        </div>
      )}
    </div>
  );
}
