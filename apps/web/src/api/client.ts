import { UPLOAD_TIMEOUTS } from '@coursedock/contracts';
import type { Announcement, AnnouncementEdit, AnnouncementInput, AnnouncementPatch, AnnouncementReply, ApiKey, AssignmentInputPayload, AssignmentRecipient, AssignmentScore, AudienceOptions, ChatMessage, Classmate, CourseInfo, CourseSectionInput, CreateThreadInput, ExamBankFile, ExamBankQuestion, ExamEventType, ExamInputPayload, ExamSession, GeoPoint, Group, GroupInvitation, LibraryItem, LibraryPatch, Me, MessagePatch, MySpending, PasswordChange, Profile, ProfilePatch, RouteOption, StaffAssignment, StaffExam, StaffRegradeRequest, StudentAssignment, StudentExam, Submission, ThreadPatch, ThreadSummary, TurnStreamEvent } from '@coursedock/contracts';

export class ApiError extends Error {
  /** `body` is the whole JSON answer, for the routes that say more than a code and a message (an exam bank's list of problems). */
  constructor(public status: number, public code: string, message: string, public body: Record<string, unknown> = {}) {
    super(message);
  }
}

/** JSON unless the body is a FormData, whose boundary the browser must set itself. */
const bodyHeaders = (init: RequestInit): Record<string, string> => (init.body instanceof FormData ? {} : { 'content-type': 'application/json' });

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', headers: { ...bodyHeaders(init), ...(init.headers as Record<string, string> ?? {}) }, ...init });
  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    window.location.assign('/login');
    throw new ApiError(401, 'not_signed_in', 'Not signed in');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.error ?? 'error', body.message ?? res.statusText, body);
  return body as T;
}

/** A message's request body: JSON on its own, multipart when files travel with it (the server reads both). */
export function messageBody(fields: Record<string, unknown>, files: File[]): BodyInit {
  if (!files.length) return JSON.stringify(fields);
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  for (const f of files) form.append('files', f, f.name);
  return form;
}

const minutes = (ms: number) => `${Math.round(ms / 60_000)} minutes`;

/** What to tell the user when the server, or a proxy in front of it, answers without a JSON message. */
export function uploadFailureMessage(status: number): string {
  if (status === 413) return 'The server rejected the request as too large.';
  if (status === 408) return 'The server stopped waiting because the upload was too slow. Retry on a faster connection, or send fewer files at once.';
  if (status >= 500) return `The server did not answer properly (HTTP ${status}). Retry in a moment.`;
  return `Upload failed (${status}).`;
}

/**
 * Multipart POST, with upload progress when asked for (fetch has no progress
 * events). The bar measures bytes handed to the network, not bytes the server
 * has kept; the caller shows a separate "waiting for the server" state after 100%.
 *
 * A slow link is not a failure: the request may run for `UPLOAD_TIMEOUTS.totalMs`
 * (the server allows a little more) and is abandoned earlier only when nothing
 * has moved for `UPLOAD_TIMEOUTS.stallMs`, so a lecture deck from a poor
 * connection still lands while a dead connection is reported within minutes.
 */
export function uploadWithProgress<T>(path: string, form: FormData, onProgress?: (sent: number, total: number) => void, method: 'POST' | 'PUT' = 'POST'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, path);
    let why: 'stalled' | 'timeout' | null = null;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (reason: 'stalled' | 'timeout') => { why = reason; xhr.abort(); };
    const moved = () => { clearTimeout(stallTimer); stallTimer = setTimeout(() => stop('stalled'), UPLOAD_TIMEOUTS.stallMs); };
    const totalTimer = setTimeout(() => stop('timeout'), UPLOAD_TIMEOUTS.totalMs);
    const settle = () => { clearTimeout(stallTimer); clearTimeout(totalTimer); };
    let sent = -1;
    xhr.upload.onprogress = (e) => {
      if (e.loaded !== sent) { sent = e.loaded; moved(); }
      if (e.lengthComputable) onProgress?.(e.loaded, e.total);
    };
    xhr.onload = () => {
      settle();
      let body: any = {};
      try { body = JSON.parse(xhr.responseText || '{}'); } catch { /* gateway HTML */ }
      if (xhr.status === 401) { window.location.assign('/login'); return reject(new ApiError(401, 'not_signed_in', 'Not signed in')); }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(body as T);
      reject(new ApiError(xhr.status, body.error ?? 'error', body.message ?? uploadFailureMessage(xhr.status)));
    };
    xhr.onerror = () => { settle(); reject(new ApiError(0, 'network', 'The upload was interrupted. Check your connection and try again.')); };
    xhr.onabort = () => {
      settle();
      if (why === 'stalled') return reject(new ApiError(0, 'stalled', `Nothing reached the server for ${minutes(UPLOAD_TIMEOUTS.stallMs)}, so the upload was stopped. Check your connection and retry.`));
      if (why === 'timeout') return reject(new ApiError(0, 'timeout', `The upload took over ${minutes(UPLOAD_TIMEOUTS.totalMs)} and was stopped. Retry on a faster connection, or send fewer files at once.`));
      reject(new ApiError(0, 'aborted', 'The upload was cancelled.'));
    };
    moved();
    xhr.send(form);
  });
}

export type MeResponse = { me: Me; routes: RouteOption[]; institutes: Array<{ code: string; label: string }>; aiEnabled: boolean };
export type ThreadDetail = { thread: ThreadSummary & { lastRouteId: string | null; lastEffort: string | null }; messages: ChatMessage[]; runningAttempt: string | null; /** The announcement this chat delivers; null for ordinary chats and retracted announcements. */ announcement: Announcement | null };
export type WorkspaceFile = { path: string; size: number; mtime: string; kind?: 'folder' };
/** For course staff: the student repositories their linked GitHub account reads for grading. */
export type StaffAccess = { role: 'admin' | 'institute_ta'; institute: string | null; repositories: number; orgOwner: boolean };
export type ConnectorInfo = { id: string; label: string; configured: boolean; detail?: string; account: { handle: string; state: string; avatarUrl: string | null; linkedAt: string; checkedAt: string | null; lastError: string | null; staffAccess?: StaffAccess | null } | null };
export type Repository = { id: number; name: string; full_name: string; html_url: string; kind: string; default_branch: string; permission: string; created_at: string; /** Created by this student, so they may delete it. */ mine: boolean; bindings: Array<{ chat_id: number; branch_name: string; last_sync_at: string | null }> };
export type RepoBinding = { id: number; full_name: string; html_url: string; branch_name: string; last_commit_sha: string | null; last_sync_at: string | null; last_error: string | null };

export const api = {
  me: () => request<MeResponse>('/api/auth/me'),
  login: (email: string, password: string) => request<{ ok: true }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  logout: () => request<{ ok: true }>('/api/auth/logout', { method: 'POST' }),
  /** The signed-in user's private chats, or one discussion board when `visibility` is given. */
  threads: (board?: { visibility: 'course' | 'institute'; institute?: string | null }) =>
    request<{ threads: ThreadSummary[] }>(board ? `/api/threads?visibility=${board.visibility}${board.institute ? `&institute=${encodeURIComponent(board.institute)}` : ''}` : '/api/threads'),
  createThread: (input: CreateThreadInput = {}) => request<{ thread: ThreadSummary }>('/api/threads', { method: 'POST', body: JSON.stringify(input) }),
  thread: (id: number) => request<ThreadDetail>(`/api/threads/${id}`),
  patchThread: (id: number, patch: ThreadPatch) => request<{ thread: ThreadSummary }>(`/api/threads/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteThread: (id: number) => request<{ ok: true }>(`/api/threads/${id}`, { method: 'DELETE' }),
  /** Fork a private chat at one of its AI replies into a new chat that inherits the conversation through it. */
  branchThread: (id: number, messageId: number, title?: string) => request<{ thread: ThreadSummary }>(`/api/threads/${id}/branches`, { method: 'POST', body: JSON.stringify({ messageId, ...(title ? { title } : {}) }) }),
  /** Copy a private chat into one of the caller's project groups as a new shared chat (the original stays private). */
  copyThread: (id: number, groupId: number) => request<{ thread: ThreadSummary }>(`/api/threads/${id}/copy`, { method: 'POST', body: JSON.stringify({ groupId }) }),
  /** A human post in a discussion (no AI mention); the AI path streams through `streamTurn` instead. `checkin` is the sender's position, for a reply to an attendance check. */
  postMessage: (id: number, content: string, checkin?: GeoPoint, files: File[] = []) => request<{ message: ChatMessage }>(`/api/threads/${id}/messages`, { method: 'POST', body: messageBody({ content, ...(checkin ? { checkin } : {}) }, files) }),
  patchMessage: (id: number, messageId: number, patch: MessagePatch) => request<{ message: ChatMessage }>(`/api/threads/${id}/messages/${messageId}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteMessage: (id: number, messageId: number) => request<{ ok: true }>(`/api/threads/${id}/messages/${messageId}`, { method: 'DELETE' }),
  stop: (id: number) => request<{ ok: true }>(`/api/threads/${id}/stop`, { method: 'POST' }),
  answer: (id: number, requestId: string, answers: Record<string, string[]>) => request<{ ok: true }>(`/api/threads/${id}/answer`, { method: 'POST', body: JSON.stringify({ requestId, answers }) }),
  files: (id: number) => request<{ files: WorkspaceFile[]; bytes: number; limitBytes: number; repository?: boolean }>(`/api/threads/${id}/files`),
  deleteFile: (id: number, path: string) => request<{ ok: true; removed: number; bytes: number }>(`/api/threads/${id}/files?path=${encodeURIComponent(path)}`, { method: 'DELETE' }),
  clearFiles: (id: number) => request<{ ok: true; removed: number; bytes: number }>(`/api/threads/${id}/files`, { method: 'DELETE' }),
  /** The signed-in user's own spending and allowances; there is no way to ask for anyone else's. */
  usageMe: () => request<MySpending>('/api/usage/me'),
  usageInstitute: (code: string) => request<any>(`/api/usage/institute/${code}`),
  usageOverview: () => request<any>('/api/usage/overview'),
  connectors: () => request<{ connectors: ConnectorInfo[] }>('/api/connectors'),
  connectorRefresh: (id: string) => request<{ account: ConnectorInfo['account'] }>(`/api/connectors/${id}/refresh`, { method: 'POST' }),
  connectorDisconnect: (id: string) => request<{ ok: true }>(`/api/connectors/${id}/disconnect`, { method: 'POST' }),
  repositories: () => request<{ repositories: Repository[] }>('/api/connectors/github/repositories'),
  createRepository: (name: string, kind: 'project' | 'homework') => request<{ repository: Repository }>('/api/connectors/github/repositories', { method: 'POST', body: JSON.stringify({ name, kind }) }),
  deleteRepository: (id: number) => request<{ ok: true; full_name: string; unboundChats: number[] }>(`/api/connectors/github/repositories/${id}`, { method: 'DELETE' }),
  threadRepository: (id: number) => request<{ repository: RepoBinding | null; available: boolean; busy?: boolean }>(`/api/threads/${id}/repository`),
  bindRepository: (id: number, repositoryId: number | null) => request<{ repository: RepoBinding | null }>(`/api/threads/${id}/repository`, repositoryId === null ? { method: 'DELETE' } : { method: 'POST', body: JSON.stringify({ repositoryId }) }),

  // Course pages
  courseInfo: () => request<CourseInfo>('/api/course-info'),
  createCourseSection: (input: CourseSectionInput) => request<{ id: number }>('/api/course-info', { method: 'POST', body: JSON.stringify(input) }),
  updateCourseSection: (id: number, input: CourseSectionInput) => request<{ ok: true }>(`/api/course-info/${id}`, { method: 'PUT', body: JSON.stringify(input) }),
  deleteCourseSection: (id: number) => request<{ ok: true }>(`/api/course-info/${id}`, { method: 'DELETE' }),
  classmates: () => request<{ classmates: Classmate[] }>('/api/classmates'),

  // Project groups: mine and my pending invitations; every group for admins.
  groups: () => request<{ groups: Group[]; invitations: GroupInvitation[] }>('/api/groups'),
  allGroups: () => request<{ groups: Group[] }>('/api/groups/all'),
  createGroup: (name: string, join = true) => request<{ group: Group }>('/api/groups', { method: 'POST', body: JSON.stringify({ name, join }) }),
  deleteGroup: (id: number) => request<{ ok: true; deletedChats: number }>(`/api/groups/${id}`, { method: 'DELETE' }),
  leaveGroup: (id: number) => request<{ ok: true; ownershipTransferred: boolean }>(`/api/groups/${id}/membership`, { method: 'DELETE' }),
  inviteToGroup: (id: number, email: string) => request<{ ok: true }>(`/api/groups/${id}/invitations`, { method: 'POST', body: JSON.stringify({ email }) }),
  respondToInvitation: (id: number, accept: boolean) => request<{ ok: true; accepted: boolean; group: Group | null }>(`/api/groups/invitations/${id}`, { method: 'POST', body: JSON.stringify({ accept }) }),
  addGroupMembers: (id: number, emails: string[]) => request<{ added: string[]; unknown: string[]; rejected: Array<{ email: string; message: string }>; group: Group }>(`/api/groups/${id}/members`, { method: 'POST', body: JSON.stringify({ emails }) }),
  removeGroupMember: (id: number, userId: number) => request<{ ok: true; removed: boolean; group: Group }>(`/api/groups/${id}/members/${userId}`, { method: 'DELETE' }),
  library: () => request<{ items: LibraryItem[] }>('/api/library'),
  uploadLibrary: (form: FormData, onProgress?: (sent: number, total: number) => void) => uploadWithProgress<{ item: LibraryItem }>('/api/library', form, onProgress),
  cloneLibraryRepo: (input: { url: string; name?: string; destination: string }) => request<{ item: LibraryItem }>('/api/library/repo', { method: 'POST', body: JSON.stringify(input) }),
  patchLibrary: (id: number, patch: LibraryPatch) => request<{ item: LibraryItem }>(`/api/library/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteLibrary: (id: number) => request<{ ok: true }>(`/api/library/${id}`, { method: 'DELETE' }),
  /** URL of one file of an item: the browser's PDF reader inline, or a download for slides. */
  libraryFileUrl: (id: number, index: number, download = false) => `/api/library/${id}/files/${index}${download ? '?download=1' : ''}`,
  profile: () => request<{ profile: Profile }>('/api/profile'),
  patchProfile: (patch: ProfilePatch) => request<{ profile: Profile }>('/api/profile', { method: 'PATCH', body: JSON.stringify(patch) }),
  uploadAvatar: (file: File) => { const form = new FormData(); form.append('avatar', file); return uploadWithProgress<{ avatarUrl: string | null }>('/api/profile/avatar', form); },
  removeAvatar: () => request<{ avatarUrl: null }>('/api/profile/avatar', { method: 'DELETE' }),
  changePassword: (input: PasswordChange) => request<{ ok: true }>('/api/profile/password', { method: 'POST', body: JSON.stringify(input) }),

  // Announcements
  announcements: () => request<{ announcements: Announcement[] }>('/api/announcements'),
  audienceOptions: () => request<AudienceOptions>('/api/announcements/audience'),
  publishAnnouncement: (input: AnnouncementInput, files: File[], onProgress?: (sent: number, total: number) => void) => {
    const form = new FormData();
    form.append('payload', JSON.stringify(input));
    for (const f of files) form.append('files', f, f.name);
    return uploadWithProgress<{ announcement: Announcement }>('/api/announcements', form, onProgress);
  },
  editAnnouncement: (id: number, edit: AnnouncementEdit, files: File[], onProgress?: (sent: number, total: number) => void) => {
    const form = new FormData();
    form.append('payload', JSON.stringify(edit));
    for (const f of files) form.append('files', f, f.name);
    return uploadWithProgress<{ announcement: Announcement }>(`/api/announcements/${id}`, form, onProgress, 'PUT');
  },
  patchAnnouncement: (id: number, patch: AnnouncementPatch) => request<{ announcement: Announcement }>(`/api/announcements/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteAnnouncement: (id: number) => request<{ ok: true; removedChats: number; retainedChats: number }>(`/api/announcements/${id}`, { method: 'DELETE' }),
  announcementReplies: (id: number) => request<{ replies: AnnouncementReply[] }>(`/api/announcements/${id}/replies`),

  // Assignments: the student's side through their own chat, the staff side under /manage.
  assignment: (id: number) => request<{ assignment: StudentAssignment }>(`/api/assignments/${id}`),
  assignments: () => request<{ assignments: StudentAssignment[] }>('/api/assignments'),
  requestRegrade: (id: number, body: string) => request<{ assignment: StudentAssignment }>(`/api/assignments/${id}/regrade`, { method: 'PUT', body: JSON.stringify({ body }) }),
  withdrawRegrade: (id: number) => request<{ assignment: StudentAssignment }>(`/api/assignments/${id}/regrade`, { method: 'DELETE' }),
  submissions: (id: number) => request<{ submissions: Submission[] }>(`/api/assignments/${id}/submissions`),
  submission: (id: number, submissionId: number) => request<{ submission: Submission }>(`/api/assignments/${id}/submissions/${submissionId}`),
  submit: (id: number, form: FormData, onProgress?: (sent: number, total: number) => void) => uploadWithProgress<{ submission: Submission }>(`/api/assignments/${id}/submissions`, form, onProgress),
  staffAssignments: () => request<{ assignments: StaffAssignment[]; institutes: Array<{ code: string; label: string }> }>('/api/assignments/manage'),
  staffAssignment: (id: number) => request<{ assignment: StaffAssignment; recipients: AssignmentRecipient[]; regrades: StaffRegradeRequest[] }>(`/api/assignments/manage/${id}`),
  createAssignment: (input: AssignmentInputPayload) => request<{ assignment: StaffAssignment }>('/api/assignments/manage', { method: 'POST', body: JSON.stringify(input) }),
  updateAssignment: (id: number, input: AssignmentInputPayload) => request<{ assignment: StaffAssignment }>(`/api/assignments/manage/${id}`, { method: 'PUT', body: JSON.stringify(input) }),
  deleteAssignment: (id: number) => request<{ ok: true }>(`/api/assignments/manage/${id}`, { method: 'DELETE' }),
  assignmentAction: (id: number, action: 'publish' | 'close' | 'archive') => request<{ assignment: StaffAssignment; delivered?: number }>(`/api/assignments/manage/${id}/${action}`, { method: 'POST' }),
  /** Let students of these institutes (`*`: everyone) see their scores, or take that back. */
  regradeWindow: (id: number, institute: string, dueAt: string | null) => request<{ assignment: StaffAssignment }>(`/api/assignments/manage/${id}/grades/regrade-window`, { method: 'PUT', body: JSON.stringify({ institute, dueAt }) }),
  resolveRegrade: (id: number, requestId: number, response: string, resolved: boolean) => request<{ regrade: StaffRegradeRequest }>(`/api/assignments/manage/${id}/regrades/${requestId}`, { method: 'PUT', body: JSON.stringify({ response, resolved }) }),
  gradeRelease: (id: number, action: 'release' | 'withdraw', institutes: string[]) => request<{ assignment: StaffAssignment; changed: string[] }>(`/api/assignments/manage/${id}/grades/${action}`, { method: 'POST', body: JSON.stringify({ institutes }) }),
  setExtension: (id: number, userId: number, extensionMillis: number) => request<{ ok: true }>(`/api/assignments/manage/${id}/extensions/${userId}`, { method: 'PUT', body: JSON.stringify({ extensionMillis }) }),

  // Exams (docs/exams.md): the student's own exam through their chat for it, the staff side under /manage.
  exam: (id: number) => request<{ exam: StudentExam }>(`/api/exams/${id}`),
  /** Draws the viewer's paper and opens one session per problem. */
  startExam: (id: number) => request<{ exam: StudentExam }>(`/api/exams/${id}/start`, { method: 'POST' }),
  /** The base problem sets kept on the server, and saving one there under a name. */
  examBanks: () => request<{ banks: ExamBankFile[] }>('/api/exams/manage/banks'),
  saveExamBank: (name: string, bank: string) => request<{ banks: ExamBankFile[] }>('/api/exams/manage/banks', { method: 'POST', body: JSON.stringify({ name, bank }) }),
  /** Tells the server the exam page was left or returned to. `keepalive` lets it outlive a closing tab. */
  examEvent: (id: number, type: ExamEventType) => request<{ ok: true; awayEvents: number }>(`/api/exams/${id}/events`, { method: 'POST', body: JSON.stringify({ type }), keepalive: true }),
  staffExams: () => request<{ exams: StaffExam[]; institutes: Array<{ code: string; label: string }> }>('/api/exams/manage'),
  staffExam: (id: number) => request<{ exam: StaffExam; sessions: ExamSession[]; questions: ExamBankQuestion[] | null }>(`/api/exams/manage/${id}`),
  createExam: (input: ExamInputPayload) => request<{ exam: StaffExam }>('/api/exams/manage', { method: 'POST', body: JSON.stringify(input) }),
  updateExam: (id: number, input: ExamInputPayload) => request<{ exam: StaffExam }>(`/api/exams/manage/${id}`, { method: 'PUT', body: JSON.stringify(input) }),
  deleteExam: (id: number) => request<{ ok: true }>(`/api/exams/manage/${id}`, { method: 'DELETE' }),
  examAction: (id: number, action: 'publish' | 'open' | 'close') => request<{ exam: StaffExam; delivered?: number }>(`/api/exams/manage/${id}/${action}`, { method: 'POST' }),
  extendExam: (id: number, closesAt: string) => request<{ exam: StaffExam }>(`/api/exams/manage/${id}/extend`, { method: 'POST', body: JSON.stringify({ closesAt }) }),
  resetExamSession: (id: number, userId: number) => request<{ ok: true }>(`/api/exams/manage/${id}/sessions/${userId}/reset`, { method: 'POST' }),
  examResultsUrl: (id: number, format: 'json' | 'csv') => `/api/exams/manage/${id}/results?${format === 'csv' ? 'format=csv' : 'download'}`,

  // Grading API (docs/grading.md): personal keys, the agent's instructions, bundles and scores. The same routes take a key from an agent.
  apiKeys: () => request<{ keys: ApiKey[] }>('/api/grading/keys'),
  createApiKey: (label: string) => request<{ key: ApiKey; secret: string }>('/api/grading/keys', { method: 'POST', body: JSON.stringify({ label }) }),
  revokeApiKey: (id: number) => request<{ ok: true }>(`/api/grading/keys/${id}`, { method: 'DELETE' }),
  gradingInstructions: async () => {
    const res = await fetch('/api/grading/instructions', { credentials: 'same-origin' });
    if (res.status === 401) { window.location.assign('/login'); throw new ApiError(401, 'not_signed_in', 'Not signed in'); }
    if (!res.ok) throw new ApiError(res.status, 'error', res.statusText);
    return res.text();
  },
  gradingScores: (id: number) => request<{ maxPoints: string; scores: AssignmentScore[] }>(`/api/grading/assignments/${id}/scores`),
  /** The tar.gz of an assignment's submissions: everyone in the viewer's scope, one institute, or one student. */
  gradingDownloadUrl: (id: number, scope: { institute?: string | null; userId?: number | null } = {}) => {
    const q = new URLSearchParams();
    if (scope.institute) q.set('institute', scope.institute);
    if (scope.userId) q.set('user', String(scope.userId));
    const qs = q.toString();
    return `/api/grading/assignments/${id}/download${qs ? `?${qs}` : ''}`;
  },
};

/**
 * Reads the SSE body of a POST (fetch cannot use EventSource) and yields parsed
 * events. `lastIndex` lets a reconnect resume from the broker's buffer.
 */
export async function* streamTurn(url: string, init: RequestInit, signal: AbortSignal): AsyncGenerator<{ index: number; event: TurnStreamEvent }> {
  const res = await fetch(url, { ...init, credentials: 'same-origin', signal, headers: { ...bodyHeaders(init), accept: 'text/event-stream', ...(init.headers as Record<string, string> ?? {}) } });
  if (!res.ok || !res.body) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body.error ?? 'error', body.message ?? res.statusText);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep: number;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      let data = '';
      let id = -1;
      for (const line of frame.split('\n')) {
        if (line.startsWith('data:')) data += line.slice(5).trimStart();
        else if (line.startsWith('id:')) id = Number(line.slice(3).trim());
      }
      if (!data) continue;
      try { yield { index: id, event: JSON.parse(data) as TurnStreamEvent }; } catch { /* skip malformed frame */ }
    }
  }
}
