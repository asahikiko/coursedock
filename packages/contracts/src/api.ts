import { z } from 'zod';
import { AgentEventSchema, MessagePartsSchema, TokenUsageSchema } from './agent-events.ts';
import { ReasoningEffortSchema } from './config.ts';

export const RoleSchema = z.enum(['student', 'institute_ta', 'admin']);
export type Role = z.infer<typeof RoleSchema>;

export const MeSchema = z.object({
  id: z.number().int(),
  email: z.string(),
  displayName: z.string(),
  role: RoleSchema,
  institute: z.string().nullable(),
  instituteLabel: z.string().nullable(),
  enrollmentStatus: z.enum(['confirmed', 'audit']),
  /** Versioned URL of the account's photo (append `&s=<px>` for a size), or null for the initials avatar. */
  avatarUrl: z.string().nullable().default(null),
});
export type Me = z.infer<typeof MeSchema>;

export const RouteOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  /** Provider id, the key of its allowance in `MySpending.allowances`. */
  provider: z.string(),
  providerLabel: z.string(),
  harness: z.string(),
  efforts: z.array(ReasoningEffortSchema),
  defaultEffort: ReasoningEffortSchema,
  /** False when the provider key or endpoint is missing on this server. */
  available: z.boolean().default(true),
});
export type RouteOption = z.infer<typeof RouteOptionSchema>;

// ---------------------------------------------------------------- threads

/**
 * Who can see a thread. `private` is a student's own AI chat. `group` is a
 * chat shared by the members of one project group, where the AI answers every
 * message as in a private chat. `course` is a public post the whole course
 * reads; `institute` is a question for one institute's human TAs, read by that
 * institute and course admins. The last two are discussions: conversations
 * among people, where the AI TA answers only when a message summons it by name.
 */
export const ThreadVisibilitySchema = z.enum(['private', 'group', 'course', 'institute']);
export type ThreadVisibility = z.infer<typeof ThreadVisibilitySchema>;
export const isDiscussion = (visibility: ThreadVisibility) => visibility === 'course' || visibility === 'institute';
/** Several people read and write the thread (a group chat or a discussion), so user turns carry their writer's name. */
export const isShared = (visibility: ThreadVisibility) => visibility !== 'private';

/** The mentions that bring the AI TA into a discussion (`@ai`, `@ta`, `@bot`, `@tabot`), as v1 defined them. */
export const AI_MENTION = /(^|\W)@(ta)?bot\b|(^|\W)@(ai|ta)\b/i;
export const mentionsAi = (content: string) => AI_MENTION.test(content);

/** Authors may edit or delete their own discussion messages this long after posting. */
export const MESSAGE_EDIT_WINDOW_MS = 15 * 60 * 1000;

/** Who wrote a discussion message or opened a thread. */
export const AuthorSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
  /** Course admin or institute TA. */
  staff: z.boolean(),
  me: z.boolean(),
});
export type Author = z.infer<typeof AuthorSchema>;

/** What the signed-in user may do to a thread, decided by the server's policy. */
export const ThreadPermissionsSchema = z.object({
  /** Add a message. False while a discussion is locked, unless the viewer moderates it. */
  post: z.boolean(),
  rename: z.boolean(),
  /** Pin for everyone, lock, endorse replies. */
  moderate: z.boolean(),
  delete: z.boolean(),
  /** Fork the conversation at one of its AI replies into a new chat (private chats with an AI conversation only). */
  branch: z.boolean().default(false),
  /** Copy the conversation into one of the viewer's project groups as a new shared chat (private chats that are not course-delivered). */
  copyToGroup: z.boolean().default(false),
});
export type ThreadPermissions = z.infer<typeof ThreadPermissionsSchema>;

/** What the sidebar needs to place and label an assignment chat; the card fetches the rest. */
export const ThreadAssignmentSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  state: z.string(),
  /** This student's deadlines, extension included. */
  effectiveDueAt: z.string(),
  effectiveLateDueAt: z.string().nullable(),
  submissionStatus: z.enum(['not_submitted', 'submitted_on_time', 'submitted_late']),
  /** Whether a submission would be accepted right now. */
  canSubmit: z.boolean(),
  /** No further submission is possible: the deadline (or late cutoff) passed, or staff closed it. */
  closed: z.boolean(),
  /** Closed and already submitted (or archived by staff): the chat leaves the Assignments section on its own. */
  autoArchived: z.boolean(),
});
export type ThreadAssignment = z.infer<typeof ThreadAssignmentSchema>;

/**
 * Where an exam stands for everyone: `scheduled` until its opening time, `open`
 * while answers are taken, `closed` once the closing time passed or staff closed it.
 */
export const ExamPhaseSchema = z.enum(['scheduled', 'open', 'closed']);
export type ExamPhase = z.infer<typeof ExamPhaseSchema>;

/** What the sidebar and the chat page need to treat a chat as part of an exam; the exam's own endpoint has the rest. */
export const ThreadExamSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  phase: ExamPhaseSchema,
  opensAt: z.string(),
  closesAt: z.string(),
  /** The student started and has a paper. */
  started: z.boolean(),
  answered: z.number().int(),
  total: z.number().int(),
  /** The viewer's own chat for the exam: the rules and the list of problems. Each problem's session is a chat of its own, opened from there. */
  hubChatId: z.number().int(),
  /** On the session of one problem: that problem's id. Null on the exam's own chat. */
  problem: z.string().nullable(),
});
export type ThreadExam = z.infer<typeof ThreadExamSchema>;

export const ThreadSummarySchema = z.object({
  id: z.number().int(),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** The viewer's own sidebar pin and archive flags; archived is also true on its own for an auto-archived assignment chat or a staff-archived announcement. */
  pinned: z.boolean(),
  archived: z.boolean(),
  running: z.boolean(),
  visibility: ThreadVisibilitySchema,
  /** Institute code of a TA-queue question, else null. */
  institute: z.string().nullable(),
  instituteLabel: z.string().nullable(),
  /** Who opened a discussion; null for private chats. */
  author: AuthorSchema.nullable(),
  /** Pinned to the top of its board by course staff. */
  pinnedGlobal: z.boolean(),
  locked: z.boolean(),
  /** Messages after the opening post, people and AI alike. */
  replyCount: z.number().int(),
  /** The opening post's first characters, for the board. */
  excerpt: z.string().nullable(),
  permissions: ThreadPermissionsSchema,
  /** Set when the chat is a delivered course announcement (`chats.announcement_id`). */
  announcement: z.object({
    id: z.number().int(),
    deadline: z.string().nullable(),
    /** Snapshot of the reply mode: false means student replies are saved for staff without an AI turn. */
    aiEnabled: z.boolean(),
    /** Pinned at the top of every recipient's list by course staff (`pin_until`). */
    pinnedByStaff: z.boolean(),
    /** An attendance check: a student's first reply must carry their location (docs/announcements.md). */
    attendance: z.boolean().default(false),
  }).nullable().default(null),
  /** Set when this chat is the student's chat for an assignment; then `announcement` is null even for a v1-released one. */
  assignment: ThreadAssignmentSchema.nullable().optional(),
  /** Set when this chat is the student's paper for an exam (`chats.exam_id`, docs/exams.md). */
  exam: ThreadExamSchema.nullable().optional(),
  /**
   * Set on a branch: a chat forked from another at one of its AI replies. The
   * family is one level deep, so `rootId` is always a chat with no branch of
   * its own; the branch shares that root's workspace and repository.
   */
  branch: z.object({
    rootId: z.number().int(),
    rootTitle: z.string(),
    /** Messages copied in at the fork; they open the transcript and are flagged `inherited` on each message. */
    inheritedCount: z.number().int(),
    /** Title of the chat it was forked from: the root, or a sibling branch (null once that chat is gone). */
    inheritedFromTitle: z.string().nullable(),
  }).nullable().default(null),
  /** Branches under this chat; always 0 on a branch. */
  branchCount: z.number().int().default(0),
  /** Set on a group chat: the project group whose members share it (`chats.group_id`). */
  group: z.object({ id: z.number().int(), name: z.string() }).nullable().default(null),
});
export type ThreadSummary = z.infer<typeof ThreadSummarySchema>;

export const MessagePermissionsSchema = z.object({ edit: z.boolean(), delete: z.boolean(), endorse: z.boolean() });
export type MessagePermissions = z.infer<typeof MessagePermissionsSchema>;

/** A file a student sent with a chat message; `path` is where it sits in the chat workspace. */
export const MessageAttachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  mime: z.string(),
  size: z.number().int(),
  path: z.string(),
  url: z.string(),
});
export type MessageAttachment = z.infer<typeof MessageAttachmentSchema>;

/** Limits on files sent with one chat message, enforced by the server and checked by the composer. */
export const CHAT_UPLOAD_LIMITS = {
  files: 5,
  fileBytes: 20 * 1024 * 1024,
} as const;

export const ChatMessageSchema = z.object({
  id: z.number().int(),
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  parts: MessagePartsSchema.nullable(),
  /** Files sent with a user message, in the order they were attached. */
  attachments: z.array(MessageAttachmentSchema).optional(),
  createdAt: z.string(),
  status: z.enum(['complete', 'running', 'error']).default('complete'),
  /** Wall time of the turn that produced an assistant message, for the "Worked for" divider. */
  durationMs: z.number().int().nullable().optional(),
  /** Discussion fields; absent on messages the browser creates before the server confirms them. */
  author: AuthorSchema.nullable().optional(),
  /** Instructor endorsement, the "good answer" mark. */
  endorsed: z.boolean().optional(),
  editedAt: z.string().nullable().optional(),
  /** Soft-deleted: the row stays as a tombstone so the conversation still reads. */
  deleted: z.boolean().optional(),
  permissions: MessagePermissionsSchema.optional(),
  /** Copied from the chat this one was branched from; the inherited messages always open the transcript. */
  inherited: z.boolean().optional(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const CreateThreadRequestSchema = z.object({
  title: z.string().trim().max(120).optional(),
  visibility: ThreadVisibilitySchema.default('private'),
  /** The institute whose TAs are asked. Only admins may name one; everyone else asks their own. */
  institute: z.string().trim().toLowerCase().optional(),
  /** The project group a `group` chat is shared with; the caller must be a member. */
  groupId: z.number().int().positive().optional(),
  /** The opening post. Required for a discussion, so a board never lists an empty thread; ignored for private chats. */
  content: z.string().trim().max(50_000).optional(),
});
export type CreateThreadRequest = z.infer<typeof CreateThreadRequestSchema>;
/** What a client sends: every field optional, a private chat by default. */
export type CreateThreadInput = z.input<typeof CreateThreadRequestSchema>;

export const ThreadPatchSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  /** Moderation; needs `permissions.moderate`. */
  pinnedGlobal: z.boolean().optional(),
  locked: z.boolean().optional(),
});
export type ThreadPatch = z.infer<typeof ThreadPatchSchema>;

/** Copy a private chat into one of the caller's project groups as a new shared chat (v1's "Copy to <group>"); the original stays private. */
export const CopyThreadRequestSchema = z.object({ groupId: z.number().int().positive() });
export type CopyThreadRequest = z.infer<typeof CopyThreadRequestSchema>;

/** Fork a chat at one of its AI replies: the new chat inherits every message through `messageId`. */
export const BranchThreadRequestSchema = z.object({
  messageId: z.number().int().positive(),
  title: z.string().trim().min(1).max(120).optional(),
});
export type BranchThreadRequest = z.infer<typeof BranchThreadRequestSchema>;

export const MessagePatchSchema = z.object({
  content: z.string().trim().min(1, 'The message cannot be empty.').max(50_000).optional(),
  endorsed: z.boolean().optional(),
});
export type MessagePatch = z.infer<typeof MessagePatchSchema>;

/** A position as the browser's Geolocation API reports it. */
export const GeoPointSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  /** The radius, in metres, the browser is 95% confident the position lies within; null when it gave none. */
  accuracyM: z.number().nonnegative().finite().nullable().default(null),
});
export type GeoPoint = z.infer<typeof GeoPointSchema>;

export const SendMessageRequestSchema = z.object({
  content: z.string().trim().min(1).max(50_000),
  routeId: z.string().optional(),
  effort: ReasoningEffortSchema.optional(),
  /** Where the sender is, for a student's first reply to an attendance check; ignored everywhere else. */
  checkin: GeoPointSchema.optional(),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

/** Server-sent events on POST /api/threads/:id/messages. */
export const TurnStreamEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('accepted'), userMessageId: z.number().int(), assistantMessageId: z.number().int(), attemptId: z.string() }),
  z.object({ type: z.literal('agent'), event: AgentEventSchema }),
  z.object({ type: z.literal('quota'), usage: TokenUsageSchema.optional(), costUsd: z.number().optional(), remainingUsd: z.number().nullable().optional() }),
  z.object({ type: z.literal('done'), messageId: z.number().int(), content: z.string(), parts: MessagePartsSchema, durationMs: z.number().int().optional() }),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }),
]);
export type TurnStreamEvent = z.infer<typeof TurnStreamEventSchema>;

// ---------------------------------------------------------------- project groups

export const GROUP_NAME_MAX = 60;

/** One member of a project group, as the roster shows people. */
export const GroupMemberSchema = z.object({
  userId: z.number().int(),
  displayName: z.string(),
  email: z.string(),
  avatarUrl: z.string().nullable(),
  me: z.boolean(),
});
export type GroupMember = z.infer<typeof GroupMemberSchema>;

/**
 * A project group: a named set of students who share group chats. Groups stay
 * inside one institute (`institute`); `mixed` marks the ones formed before that
 * rule, which keep working but cannot grow. `mine` means the viewer created it
 * (and may delete it); `member` whether the viewer is in it.
 */
export const GroupSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  createdAt: z.string(),
  /** Null for a group course staff manage (admin-created, or its creator left and nobody remained). */
  createdBy: z.number().int().nullable(),
  mine: z.boolean(),
  member: z.boolean(),
  institute: z.string().nullable(),
  instituteLabel: z.string().nullable(),
  mixed: z.boolean(),
  members: z.array(GroupMemberSchema),
});
export type Group = z.infer<typeof GroupSchema>;

/** A pending invitation into a group, as its recipient sees it. */
export const GroupInvitationSchema = z.object({
  id: z.number().int(),
  group: z.object({ id: z.number().int(), name: z.string() }),
  from: z.object({ id: z.number().int(), displayName: z.string() }),
  createdAt: z.string(),
});
export type GroupInvitation = z.infer<typeof GroupInvitationSchema>;

export const CreateGroupRequestSchema = z.object({
  name: z.string().trim().min(1, 'The group needs a name.').max(GROUP_NAME_MAX, `Group names are at most ${GROUP_NAME_MAX} characters.`),
  /** Whether the creator joins the group; only course admins may create a group without joining it (v1's admin-managed groups). */
  join: z.boolean().default(true),
});
export type CreateGroupRequest = z.infer<typeof CreateGroupRequestSchema>;

export const InviteToGroupRequestSchema = z.object({ email: z.string().trim().toLowerCase().min(3, 'Enter an email address.') });
export type InviteToGroupRequest = z.infer<typeof InviteToGroupRequestSchema>;

export const RespondToInvitationSchema = z.object({ accept: z.boolean() });

/** Admin: add accounts to a group by email; each address is checked against the single-institute rule on its own. */
export const AddGroupMembersRequestSchema = z.object({ emails: z.array(z.string().trim().toLowerCase().min(3)).min(1, 'Enter at least one email address.').max(200) });
export type AddGroupMembersRequest = z.infer<typeof AddGroupMembersRequestSchema>;

// ---------------------------------------------------------------- course pages

/** One tab of the Course info page (`course_sections` in tabot.db). */
export const CourseSectionSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  content: z.string(),
  updatedAt: z.string().nullable(),
});
export type CourseSection = z.infer<typeof CourseSectionSchema>;

export const CourseInfoSchema = z.object({
  sections: z.array(CourseSectionSchema),
  /** A course-site bundle (a shared Library item containing index.html) is published at /course/. */
  legacySite: z.boolean(),
});
export type CourseInfo = z.infer<typeof CourseInfoSchema>;

export const CourseSectionInputSchema = z.object({
  title: z.string().trim().min(1, 'The tab name is empty.').max(80, 'The tab name must be 80 characters or fewer.').refine((t) => !/[\r\n]/.test(t), 'The tab name must be a single line.'),
  content: z.string().trim().min(1, 'The section is empty.').max(200_000),
});
export type CourseSectionInput = z.infer<typeof CourseSectionInputSchema>;

/** Limits the server enforces and the web app checks before sending. */
export const LIBRARY_LIMITS = {
  fileBytes: 50 * 1024 * 1024,
  filesPerItem: 20,
  /** Largest PDF the inline reader route serves. */
  pdfReaderBytes: 20 * 1024 * 1024,
  slideExtensions: ['.pdf', '.ppt', '.pptx', '.key', '.odp'],
} as const;
export const AVATAR_MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

/**
 * How long one multipart upload (Library material, announcement attachments,
 * assignment submissions, photos) may take, shared so the browser and the HTTP
 * server agree. The browser gives up before `totalMs` only when nothing has
 * moved for `stallMs`: no more bytes accepted, or no reply after the last one.
 * `totalMs` admits one 50 MB file from a link of about 30 KB/s. Node's own
 * default would drop any request whose body took over five minutes to arrive.
 */
export const UPLOAD_TIMEOUTS = { totalMs: 30 * 60 * 1000, stallMs: 2 * 60 * 1000 } as const;

export const LibraryScopeSchema = z.enum(['course', 'personal']);
export const LibraryCategorySchema = z.enum(['material', 'slides', 'solutions']);
export const LibraryFileSchema = z.object({ name: z.string(), size: z.number().int(), mime: z.string(), pdf: z.boolean() });

/** A Library item: a named bundle of files or a cloned public repository, shared (course) or private. */
export const LibraryItemSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  scope: LibraryScopeSchema,
  category: LibraryCategorySchema,
  kind: z.enum(['files', 'repo']),
  sourceUrl: z.string().nullable(),
  size: z.number().int(),
  files: z.array(LibraryFileSchema),
  createdAt: z.string(),
  /** Whether this signed-in user has it switched on for AI turns. */
  active: z.boolean(),
  /** Whether this signed-in user may rename or delete it. */
  manageable: z.boolean(),
  /** Slides and solutions are handouts: every file is downloadable. Other items are AI context only (PDFs still open in the reader). */
  downloadable: z.boolean(),
});
export type LibraryItem = z.infer<typeof LibraryItemSchema>;

export const LibraryPatchSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  active: z.boolean().optional(),
});
export type LibraryPatch = z.infer<typeof LibraryPatchSchema>;

/** Where an upload or clone lands. `course`, `slides` and `solutions` are admin-only. */
export const LibraryDestinationSchema = z.enum(['personal', 'course', 'slides', 'solutions']);
export type LibraryDestination = z.infer<typeof LibraryDestinationSchema>;

/** The course-wide roster entry. Fields are what v1 showed classmates; nothing more. */
export const ClassmateSchema = z.object({
  userId: z.number().int(),
  email: z.string(),
  displayName: z.string(),
  institute: z.string().nullable(),
  instituteLabel: z.string().nullable(),
  department: z.string().nullable(),
  /** Academic role: undergrad | master | phd | staff, or null when unset. */
  role: z.string().nullable(),
  entranceYear: z.string().nullable(),
  github: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  groups: z.array(z.string()),
  isStaff: z.boolean(),
  isAudit: z.boolean(),
  me: z.boolean(),
});
export type Classmate = z.infer<typeof ClassmateSchema>;

export const AcademicRoleSchema = z.enum(['undergrad', 'master', 'phd', 'staff']);
export type AcademicRole = z.infer<typeof AcademicRoleSchema>;

export const ProfileSchema = z.object({
  email: z.string(),
  nickname: z.string().nullable(),
  legalName: z.string().nullable(),
  studentNumber: z.string().nullable(),
  institute: z.string().nullable(),
  instituteLabel: z.string().nullable(),
  department: z.string().nullable(),
  entranceYear: z.string().nullable(),
  role: AcademicRoleSchema.nullable(),
  github: z.string().nullable(),
  emailNotifications: z.boolean(),
  avatarUrl: z.string().nullable(),
  /** Course staff always carry the `staff` academic role; the field is read-only for them. */
  roleLocked: z.boolean(),
});
export type Profile = z.infer<typeof ProfileSchema>;

const optionalText = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable().optional();
export const ProfilePatchSchema = z.object({
  nickname: optionalText(200),
  legalName: optionalText(200),
  studentNumber: optionalText(200),
  department: optionalText(200),
  entranceYear: z.string().trim().max(4).regex(/^(\d{4})?$/, 'Enter a four-digit year.').transform((v) => v || null).nullable().optional(),
  role: z.union([AcademicRoleSchema, z.literal(''), z.null()]).transform((v) => v || null).optional(),
  emailNotifications: z.boolean().optional(),
});
export type ProfilePatch = z.infer<typeof ProfilePatchSchema>;

export const PasswordChangeSchema = z.object({
  current: z.string().min(1, 'Enter your current password.'),
  next: z.string().min(8, 'The new password must be at least 8 characters.').max(200),
});
export type PasswordChange = z.infer<typeof PasswordChangeSchema>;

// --------------------------------------------------------------- announcements

/** Limits the server enforces and the composer checks before sending. */
export const ANNOUNCEMENT_LIMITS = {
  files: 5,
  fileBytes: 20 * 1024 * 1024,
  titleChars: 200,
  contentChars: 50_000,
  instructionChars: 20_000,
} as const;

/** How far from the venue a check-in may be and still count as inside, in metres. */
export const ATTENDANCE_RADIUS = { min: 50, max: 5000, default: 250 } as const;

/**
 * Who receives an announcement. Persisted in v1's `announcements.audience`
 * JSON (institutes are stored under v1's `affiliations` key) so both apps read
 * the same rows.
 */
export const AnnouncementAudienceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('everyone') }),
  z.object({ type: z.literal('institutes'), institutes: z.array(z.string().trim().min(1)).min(1, 'Pick at least one institute.') }),
  z.object({ type: z.literal('groups'), groupIds: z.array(z.number().int().positive()).min(1, 'Pick at least one group.') }),
  z.object({ type: z.literal('users'), emails: z.array(z.string().trim().toLowerCase().min(3)).min(1, 'Pick at least one person.') }),
]);
export type AnnouncementAudience = z.infer<typeof AnnouncementAudienceSchema>;

const isoDateTime = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'Enter a valid date and time.');
/** `forever`, an ISO time, or null (not pinned). */
export const PinUntilSchema = z.union([z.literal('forever'), isoDateTime]).nullable();
export type PinUntil = z.infer<typeof PinUntilSchema>;

export const AnnouncementInputSchema = z.object({
  title: z.string().trim().min(1, 'Give the announcement a title.').max(ANNOUNCEMENT_LIMITS.titleChars, 'The title is too long.').refine((t) => !/[\r\n]/.test(t), 'The title must be a single line.'),
  content: z.string().trim().min(1, 'Write the announcement.').max(ANNOUNCEMENT_LIMITS.contentChars, 'The announcement is too long.'),
  audience: AnnouncementAudienceSchema,
  /** With AI, a student's reply gets an AI TA turn that sees `aiInstructions`; without, replies are saved for course staff only. */
  aiEnabled: z.boolean(),
  /** Confidential context for the AI TA; ignored (stored as null) when `aiEnabled` is false. */
  aiInstructions: z.string().trim().max(ANNOUNCEMENT_LIMITS.instructionChars, 'The AI instructions are too long.').transform((v) => v || null).nullable().default(null),
  deadline: isoDateTime.nullable().default(null),
  /** Until when the announcement stays at the top of every recipient's chat list. */
  pinUntil: PinUntilSchema.default(null),
  /** When the announcement moves to everyone's Archived section by itself. */
  autoArchiveAt: isoDateTime.nullable().default(null),
  /**
   * Makes replying an attendance check: a student must share their location to
   * reply, and it is recorded once, with their IP address, on their first reply.
   * Replies are saved for course staff, so it cannot be combined with `aiEnabled`.
   */
  attendance: z.object({
    /** Where the class meets, to measure each check-in against; null records positions without judging them. */
    venue: GeoPointSchema.nullable().default(null),
    radiusM: z.number().int().min(ATTENDANCE_RADIUS.min).max(ATTENDANCE_RADIUS.max).default(ATTENDANCE_RADIUS.default),
  }).nullable().default(null),
});
export type AnnouncementInput = z.infer<typeof AnnouncementInputSchema>;

export const AnnouncementPatchSchema = z.object({
  archived: z.boolean().optional(),
  pinUntil: PinUntilSchema.optional(),
});
export type AnnouncementPatch = z.infer<typeof AnnouncementPatchSchema>;

/** Editing a published announcement: its text, deadline, AI instructions and files. Audience and reply mode stay as published. */
export const AnnouncementEditSchema = AnnouncementInputSchema.pick({ title: true, content: true, aiInstructions: true, deadline: true }).extend({
  /** Attachments to keep, by id; the rest are removed. New files come in the request's `files`. */
  keepAttachmentIds: z.array(z.string()).default([]),
});
export type AnnouncementEdit = z.infer<typeof AnnouncementEditSchema>;

export const AnnouncementAttachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  mime: z.string(),
  size: z.number().int(),
  /** Authenticated download URL; recipients and course staff may open it. */
  url: z.string(),
});
export type AnnouncementAttachment = z.infer<typeof AnnouncementAttachmentSchema>;

export const AnnouncementSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  content: z.string(),
  aiEnabled: z.boolean(),
  /** Staff only. */
  aiInstructions: z.string().nullable().optional(),
  audience: AnnouncementAudienceSchema,
  audienceLabel: z.string(),
  deadline: z.string().nullable(),
  pinUntil: PinUntilSchema,
  /** True while `pinUntil` is in the future or forever. */
  pinned: z.boolean(),
  autoArchiveAt: z.string().nullable(),
  /** Archived by staff, or by the auto-archive time passing. Null while active. */
  archivedBy: z.enum(['staff', 'schedule']).nullable(),
  createdAt: z.string(),
  /** When staff last edited the text, deadline or files; null if never. */
  editedAt: z.string().nullable().default(null),
  author: z.object({ id: z.number().int(), displayName: z.string() }),
  attachments: z.array(AnnouncementAttachmentSchema),
  /** The caller's own delivery chat, when they received this announcement. */
  chatId: z.number().int().nullable(),
  /** Staff only: how many accounts it was delivered to and how many replied. */
  stats: z.object({ recipients: z.number().int(), replied: z.number().int() }).optional(),
  /** Whether the caller may pin, archive or delete it. */
  canManage: z.boolean(),
  /** Set when replying is an attendance check; null for every other announcement. */
  attendance: z.object({
    /** Whether the caller has to share their location to reply: students do, until they have checked in. */
    locationRequired: z.boolean(),
    /** When the caller checked in; null until their first reply. */
    checkedInAt: z.string().nullable(),
    /** Staff only: the venue check-ins are measured against, the radius that counts as inside, and how many checked in. */
    venue: GeoPointSchema.nullable().optional(),
    radiusM: z.number().int().optional(),
    checkedIn: z.number().int().optional(),
  }).nullable().default(null),
});
export type Announcement = z.infer<typeof AnnouncementSchema>;

/** Picker data for the composer: what a staff member may address, with recipient counts. */
export const AudienceOptionsSchema = z.object({
  everyone: z.number().int(),
  institutes: z.array(z.object({ code: z.string(), label: z.string(), count: z.number().int() })),
  groups: z.array(z.object({ id: z.number().int(), name: z.string(), count: z.number().int() })),
  people: z.array(z.object({ userId: z.number().int(), email: z.string(), displayName: z.string(), institute: z.string().nullable(), instituteLabel: z.string().nullable(), isStaff: z.boolean() })),
});
export type AudienceOptions = z.infer<typeof AudienceOptionsSchema>;

/** One recipient's replies to an announcement, for course staff. */
export const AnnouncementReplySchema = z.object({
  userId: z.number().int(),
  email: z.string(),
  displayName: z.string(),
  instituteLabel: z.string().nullable(),
  chatId: z.number().int(),
  firstReplyAt: z.string(),
  /** Whether the first reply came after the deadline; null without a deadline. */
  late: z.boolean().nullable(),
  messages: z.array(z.object({ content: z.string(), createdAt: z.string() })),
  /** The attendance check-in recorded with their first reply; null when the announcement is not an attendance check or none was taken (staff replies). */
  checkin: z.object({
    at: z.string(),
    latitude: z.number(),
    longitude: z.number(),
    accuracyM: z.number().nullable(),
    /** The address the reply came from, and the country Cloudflare placed it in; null when the server could not tell. */
    ip: z.string().nullable(),
    ipCountry: z.string().nullable(),
    /** Metres from the venue; null when the announcement names no venue. */
    distanceM: z.number().nullable(),
    /** Against the venue radius: `uncertain` when the point is outside but its accuracy circle reaches in. */
    venue: z.enum(['inside', 'uncertain', 'outside']).nullable(),
  }).nullable().default(null),
});
export type AnnouncementReply = z.infer<typeof AnnouncementReplySchema>;
export type AttendanceCheckin = NonNullable<AnnouncementReply['checkin']>;

/** Refusal code of `POST /api/threads/:id/messages` when an attendance check needs the sender's location. */
export const LOCATION_REQUIRED = 'location_required';

// ---------------------------------------------------------------- assignments

/** v1's lifecycle, unchanged in the database. v2 writes draft, published, closed and archived; grading and released are v1's. */
export const AssignmentStateSchema = z.enum(['draft', 'published', 'closed', 'grading', 'released', 'archived']);
export type AssignmentState = z.infer<typeof AssignmentStateSchema>;

/** Who receives the assignment chat. `everyone` and `users` are v1's; `institutes` is new in v2. */
export const AssignmentAudienceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('everyone') }),
  z.object({ type: z.literal('institutes'), institutes: z.array(z.string().trim().min(1)).min(1, 'Choose at least one institute.') }),
  z.object({ type: z.literal('users'), emails: z.array(z.string().trim().toLowerCase().regex(/^[^@\s]+@[^@\s]+$/, 'Every recipient must be an email address.')).min(1, 'Add at least one student.') }),
]);
export type AssignmentAudience = z.infer<typeof AssignmentAudienceSchema>;

/** Points with at most three decimals, as v1 stores them (milli-points). */
export const PointsSchema = z.union([z.number(), z.string()]).transform((v, ctx) => {
  const text = String(v).trim();
  const m = /^(0|[1-9]\d*)(?:\.(\d{1,3}))?$/.exec(text);
  if (!m) { ctx.addIssue({ code: 'custom', message: 'Points must be a non-negative number with at most three decimals.' }); return z.NEVER; }
  return Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0'));
});

export const AssignmentQuestionInputSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/).optional(),
  title: z.string().trim().min(1, 'Every question needs a title.').max(200),
  prompt: z.string().trim().max(100_000).default(''),
  /** Milli-points after parsing; the form sends "2.5". */
  maxPointsMilli: PointsSchema.default(0),
  /** Bonus points count toward a student's score but not toward the assignment's maximum. */
  bonus: z.boolean().default(false),
});
export type AssignmentQuestionInput = z.infer<typeof AssignmentQuestionInputSchema>;

const isoTime = z.string().trim().min(1).transform((v, ctx) => {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) { ctx.addIssue({ code: 'custom', message: 'Enter a valid date and time.' }); return z.NEVER; }
  return d.toISOString();
});

/** What course admins send to create or edit an assignment. */
export const AssignmentInputSchema = z.object({
  title: z.string().trim().min(1, 'A title is required.').max(200, 'The title must be 200 characters or fewer.'),
  instructions: z.string().trim().min(1, 'Student-facing instructions are required.').max(200_000),
  /** Confidential guidance for the AI TA; never shown to students. */
  aiInstructions: z.string().trim().max(100_000).default(''),
  releaseAt: isoTime,
  dueAt: isoTime,
  lateDueAt: isoTime.nullable().default(null),
  allowLate: z.boolean().default(false),
  allowResubmission: z.boolean().default(false),
  audience: AssignmentAudienceSchema.default({ type: 'everyone' }),
  questions: z.array(AssignmentQuestionInputSchema).max(50).default([]),
}).superRefine((a, ctx) => {
  if (new Date(a.dueAt) <= new Date(a.releaseAt)) ctx.addIssue({ code: 'custom', path: ['dueAt'], message: 'The due time must be after the release time.' });
  if (a.lateDueAt && new Date(a.lateDueAt) <= new Date(a.dueAt)) ctx.addIssue({ code: 'custom', path: ['lateDueAt'], message: 'The late due time must be after the due time.' });
  if (a.lateDueAt && !a.allowLate) ctx.addIssue({ code: 'custom', path: ['lateDueAt'], message: 'Enable late submissions or remove the late due time.' });
});
export type AssignmentInput = z.infer<typeof AssignmentInputSchema>;
/** What a client sends: points and times before parsing. */
export type AssignmentInputPayload = z.input<typeof AssignmentInputSchema>;

export const AssignmentQuestionSchema = z.object({
  id: z.string(),
  title: z.string(),
  prompt: z.string(),
  maxPoints: z.string(),
  maxPointsMilli: z.number().int(),
  bonus: z.boolean().default(false),
});
export type AssignmentQuestion = z.infer<typeof AssignmentQuestionSchema>;

/**
 * The report a student uploads with a submission: one file per version, any
 * format, bounded by size only. Checked in the browser and enforced on the
 * server. The code is not uploaded: the submission names a commit instead.
 */
export const SUBMISSION_UPLOAD = {
  maxFiles: 1,
  /** v1's default; a v1 admin setting in `submission_preprocessing_settings` overrides it when present. */
  defaultMaxBytes: 20 * 1024 * 1024,
} as const;

export const SubmissionArtifactSchema = z.object({
  id: z.string(),
  /** `repository_file` is a working-tree file captured by v1 or by v2 before October 2026; v2 no longer captures working trees, only reads such rows. */
  kind: z.enum(['attachment', 'repository_file', 'repository_commit']),
  name: z.string(),
  mime: z.string().nullable(),
  size: z.number().int(),
  sha256: z.string().nullable(),
  /** Path inside the working tree, on a legacy `repository_file` row. */
  repositoryPath: z.string().nullable(),
  /** `workspace` only on legacy working-tree rows. */
  source: z.enum(['direct_upload', 'assignment_chat', 'workspace', 'repository_commit']),
  /** Absent for a commit reference, which has no bytes of its own. */
  downloadUrl: z.string().nullable(),
});
export type SubmissionArtifact = z.infer<typeof SubmissionArtifactSchema>;

export const SubmissionRepositorySchema = z.object({ fullName: z.string(), commitSha: z.string(), branch: z.string().nullable(), captureMode: z.string() });

/** One immutable version of a student's work. */
export const SubmissionSchema = z.object({
  id: z.number().int(),
  assignmentId: z.number().int(),
  version: z.number().int(),
  status: z.enum(['on_time', 'late']),
  submittedAt: z.string(),
  supersededAt: z.string().nullable(),
  active: z.boolean(),
  note: z.string(),
  receipt: z.string(),
  repository: SubmissionRepositorySchema.nullable(),
  artifacts: z.array(SubmissionArtifactSchema),
  /** Chats (root first) and messages frozen at submission time. */
  transcript: z.array(z.object({ title: z.string(), messages: z.array(z.object({ role: z.string(), authorType: z.string(), content: z.string(), createdAt: z.string() })) })).optional(),
});
export type Submission = z.infer<typeof SubmissionSchema>;

export const SubmissionStatusSchema = z.enum(['not_submitted', 'submitted_on_time', 'submitted_late']);

/** A score as its student sees it after release: points per question and the staff's feedback. */
export const ReleasedGradeSchema = z.object({
  score: z.string(),
  maxPoints: z.string(),
  bonusPoints: z.string(),
  feedback: z.string(),
  questions: z.array(z.object({ questionId: z.string(), title: z.string(), score: z.string().nullable(), maxPoints: z.string(), bonus: z.boolean(), feedback: z.string() })),
  releasedAt: z.string(),
  updatedAt: z.string(),
});
export type ReleasedGrade = z.infer<typeof ReleasedGradeSchema>;

/** Institute code a grade release covers, or `*` for the whole course. */
export const GRADE_RELEASE_ALL = '*';

/** One release on the staff page: who may now see their grades. */
export const GradeReleaseSchema = z.object({
  institute: z.string(), label: z.string(), releasedAt: z.string(), releasedBy: z.string().nullable(),
  /** Until when this release's students may ask for a regrade; null: regrade requests are not open. */
  regradeDueAt: z.string().nullable().default(null),
});
export type GradeRelease = z.infer<typeof GradeReleaseSchema>;

/** Release or withdraw grades: `*` for everyone (admins), or institute codes (a TA: their own). */
export const GradeReleaseRequestSchema = z.object({ institutes: z.array(z.string().trim().min(1)).min(1, 'Choose who sees the grades.').max(50) });

/** Open or close regrade requests for one release (`*` or an institute code); `dueAt: null` closes them. */
export const RegradeWindowRequestSchema = z.object({
  institute: z.string().trim().min(1),
  dueAt: z.string().trim().min(1).nullable().transform((v, ctx) => {
    if (v === null) return null;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) { ctx.addIssue({ code: 'custom', message: 'Enter a valid date and time.' }); return z.NEVER; }
    return d.toISOString();
  }),
});

export const REGRADE_BODY_MAX = 5000;
/** What a student writes: which part they believe should be regraded, and why. */
export const RegradeRequestInputSchema = z.object({ body: z.string().trim().min(1, 'Say which part should be regraded and why.').max(REGRADE_BODY_MAX, `Keep it under ${REGRADE_BODY_MAX} characters.`) });

/** A student's regrade request; `response` is the staff's reply once they handle it. */
export const RegradeRequestSchema = z.object({
  id: z.number().int(),
  body: z.string(),
  status: z.enum(['open', 'resolved']),
  response: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type RegradeRequest = z.infer<typeof RegradeRequestSchema>;

/** A regrade request on the staff page and in the grading API, with its student. */
export const StaffRegradeRequestSchema = RegradeRequestSchema.extend({
  userId: z.number().int(), email: z.string(), displayName: z.string(), institute: z.string().nullable(), resolvedBy: z.string().nullable(),
});
export type StaffRegradeRequest = z.infer<typeof StaffRegradeRequestSchema>;

/** Staff handling a request: a reply to the student, and whether it is done. */
export const RegradeResolveSchema = z.object({ response: z.string().trim().max(REGRADE_BODY_MAX).default(''), resolved: z.boolean() });

/** An assignment as its recipient sees it. */
export const StudentAssignmentSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  instructions: z.string(),
  state: AssignmentStateSchema,
  releaseAt: z.string(),
  dueAt: z.string(),
  lateDueAt: z.string().nullable(),
  allowLate: z.boolean(),
  allowResubmission: z.boolean(),
  /** The regular questions' points; bonus questions are on top (`bonusPoints`). */
  maxPoints: z.string(),
  bonusPoints: z.string().default('0'),
  questions: z.array(AssignmentQuestionSchema),
  rootChatId: z.number().int(),
  extensionMillis: z.number().int(),
  effectiveDueAt: z.string(),
  effectiveLateDueAt: z.string().nullable(),
  submissionStatus: SubmissionStatusSchema,
  canSubmit: z.boolean(),
  closed: z.boolean(),
  closedReason: z.enum(['deadline_passed', 'late_cutoff_passed', 'closed_by_staff', 'archived']).nullable(),
  autoArchived: z.boolean(),
  /** The chat is answering; submitting waits for the reply to finish. */
  running: z.boolean(),
  latestSubmission: z.object({
    id: z.number().int(), version: z.number().int(), status: z.enum(['on_time', 'late']), submittedAt: z.string(), note: z.string(), receipt: z.string(), repository: SubmissionRepositorySchema.nullable(),
  }).nullable(),
  /** The repository this chat works in; its last pushed commit pre-fills the submit dialog. */
  repository: z.object({ fullName: z.string(), branch: z.string(), lastCommitSha: z.string().nullable() }).nullable(),
  /** The report: one file of any format, at most `maxBytes`. */
  uploadPolicy: z.object({ maxFiles: z.number().int(), maxBytes: z.number().int() }),
  /** The student's score and feedback, once staff have released grades to them; null before that or when they have no score. */
  grade: ReleasedGradeSchema.nullable().default(null),
  /** Regrade requests for a released grade: the deadline, whether the student may write or change one now, and theirs. Null without a released grade. */
  regrade: z.object({ dueAt: z.string().nullable(), open: z.boolean(), request: RegradeRequestSchema.nullable() }).nullable().default(null),
});
export type StudentAssignment = z.infer<typeof StudentAssignmentSchema>;

/** One recipient row on the staff page, scoped to what the viewer may see. */
export const AssignmentRecipientSchema = z.object({
  userId: z.number().int(),
  email: z.string(),
  displayName: z.string(),
  institute: z.string().nullable(),
  instituteLabel: z.string().nullable(),
  chatId: z.number().int(),
  extensionMillis: z.number().int(),
  effectiveDueAt: z.string(),
  effectiveLateDueAt: z.string().nullable(),
  latest: z.object({ id: z.number().int(), version: z.number().int(), status: z.enum(['on_time', 'late']), submittedAt: z.string(), note: z.string(), receipt: z.string(), artifactCount: z.number().int() }).nullable(),
  /** The score staff uploaded through the grading API (docs/grading.md), if any. */
  score: z.object({ points: z.string(), updatedAt: z.string(), gradedBy: z.string().nullable(), submissionId: z.number().int().nullable() }).nullable().default(null),
  /** Whether a grade release covers this student, so a score here is visible to them. */
  released: z.boolean().default(false),
});
export type AssignmentRecipient = z.infer<typeof AssignmentRecipientSchema>;

export const AssignmentCountsSchema = z.object({ recipients: z.number().int(), submitted: z.number().int(), onTime: z.number().int(), late: z.number().int(), missing: z.number().int(), scored: z.number().int().default(0), regradesOpen: z.number().int().default(0) });

/** An assignment on the staff page. Admins get every field; institute TAs get no audience or confidential guidance. */
export const StaffAssignmentSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  instructions: z.string(),
  aiInstructions: z.string().nullable(),
  state: AssignmentStateSchema,
  releaseAt: z.string(),
  dueAt: z.string(),
  lateDueAt: z.string().nullable(),
  allowLate: z.boolean(),
  allowResubmission: z.boolean(),
  audience: AssignmentAudienceSchema.nullable(),
  maxPoints: z.string(),
  bonusPoints: z.string().default('0'),
  questions: z.array(AssignmentQuestionSchema),
  definitionVersion: z.number().int(),
  publishedAt: z.string().nullable(),
  closedAt: z.string().nullable(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Whether at least one recipient has a chat yet (release time reached and delivered). */
  delivered: z.boolean(),
  /** Set by v1 for assignments it delivered through an announcement. */
  legacyAnnouncementId: z.number().int().nullable(),
  counts: AssignmentCountsSchema,
  /** Whether this viewer may edit, publish, close, archive and grant extensions. */
  manageable: z.boolean(),
  /** This staff member's own copy of the assignment chat, when the audience includes them. */
  myChatId: z.number().int().nullable(),
  /** Grade releases that reach the viewer's students: a TA sees their institute's and the course-wide one. */
  gradeReleases: z.array(GradeReleaseSchema).default([]),
  /** What this viewer may release or withdraw: `*` and every institute for admins, their own institute for a TA. */
  releasableInstitutes: z.array(z.string()).default([]),
});
export type StaffAssignment = z.infer<typeof StaffAssignmentSchema>;

// ---------------------------------------------------------------- grading API

/** A personal API key as its owner sees it in Settings; the secret is returned once, on creation. */
export const ApiKeySchema = z.object({
  id: z.number().int(),
  label: z.string(),
  /** The first characters of the secret, to tell keys apart. */
  prefix: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});
export type ApiKey = z.infer<typeof ApiKeySchema>;

export const API_KEY_LABEL_MAX = 60;
export const CreateApiKeyRequestSchema = z.object({ label: z.string().trim().min(1, 'Give the key a label.').max(API_KEY_LABEL_MAX) });

/**
 * What a grader uploads for one assignment: one entry per student, named by id
 * or email. `score` is the total; with per-question scores it may be left out
 * (the total is their sum) or given (it must match). `submissionId`, when
 * present, must still be the student's active submission, so a score prepared
 * against a version the student has since replaced is refused.
 */
export const ScoreEntrySchema = z.object({
  userId: z.number().int().positive().optional(),
  email: z.string().trim().toLowerCase().optional(),
  submissionId: z.number().int().positive().nullable().optional(),
  score: PointsSchema.nullable().optional(),
  feedback: z.string().max(20_000).default(''),
  questions: z.array(z.object({
    questionId: z.string().min(1),
    score: PointsSchema.nullable().optional(),
    feedback: z.string().max(20_000).default(''),
  })).max(50).default([]),
});
export const ScoreUploadSchema = z.object({ scores: z.array(ScoreEntrySchema).min(1, 'Upload at least one score.').max(2000) });
export type ScoreUpload = z.infer<typeof ScoreUploadSchema>;
export type ScoreUploadPayload = z.input<typeof ScoreUploadSchema>;

/** One student's score on an assignment, as the grading API and the staff page report it. */
export const AssignmentScoreSchema = z.object({
  userId: z.number().int(),
  email: z.string(),
  displayName: z.string(),
  institute: z.string().nullable(),
  submissionId: z.number().int().nullable(),
  /** The active submission's receipt at the time of reading, or null when the student has none. */
  receipt: z.string().nullable(),
  score: z.string(),
  scoreMilli: z.number().int(),
  maxPoints: z.string(),
  feedback: z.string(),
  questions: z.array(z.object({ questionId: z.string(), title: z.string(), score: z.string().nullable(), maxPoints: z.string(), bonus: z.boolean().default(false), feedback: z.string() })),
  /** Whether the student can see this score (a grade release covers them). */
  released: z.boolean().default(false),
  gradedBy: z.string().nullable(),
  /** The label of the API key that uploaded it, or null when it came from a signed-in browser. */
  apiKeyLabel: z.string().nullable(),
  revision: z.number().int(),
  updatedAt: z.string(),
});
export type AssignmentScore = z.infer<typeof AssignmentScoreSchema>;

// ---------------------------------------------------------------- AI spending

/** One personal limit on what a student may spend (GET /api/usage/me). */
export const SpendingAllowanceSchema = z.object({
  /** The provider whose routes it covers; null when it counts every provider. */
  provider: z.string().nullable(),
  label: z.string(),
  limitUsd: z.number(),
  spentUsd: z.number(),
  remainingUsd: z.number(),
  /** `never` is one allowance for the whole course. */
  renews: z.enum(['monthly', 'never']),
  /** Start of the counted window (ISO); null when every past reply counts. */
  since: z.string().nullable(),
  /** When it refills (ISO); null when it never does. */
  renewsAt: z.string().nullable(),
  /** Where course staff set it: the course configuration, or v1's Admin → AI spending. */
  source: z.enum(['config', 'v1']),
});
export type SpendingAllowance = z.infer<typeof SpendingAllowanceSchema>;

/** One AI reply (a ledger attempt) the viewer paid for. */
export const SpendingRunSchema = z.object({
  attemptId: z.string().nullable(),
  /** ISO time the reply started. */
  at: z.string(),
  model: z.string(),
  provider: z.string().nullable(),
  harness: z.string().nullable(),
  /** `completed`, `cancelled`, `failed`, `timed_out`, `quota_interrupted`, `running`, or null on a v1 row. */
  status: z.string().nullable(),
  /** Null when the reply could not be priced. */
  costUsd: z.number().nullable(),
  totalTokens: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  /** The chat it answered in, while it exists and the viewer may still open it. */
  chat: z.object({ id: z.number().int(), title: z.string(), visibility: ThreadVisibilitySchema }).nullable(),
});
export type SpendingRun = z.infer<typeof SpendingRunSchema>;

/** The signed-in user's own AI spending. It takes no user id, so nobody can read a classmate's. */
export const MySpendingSchema = z.object({
  /** The billing month the totals cover (ISO): the calendar month in Hong Kong. */
  periodStart: z.string(),
  periodEnd: z.string(),
  spentUsd: z.number(),
  runs: z.number().int(),
  /** Every personal limit that binds the viewer, provider allowances first. Empty for staff and for institutes without one. */
  allowances: z.array(SpendingAllowanceSchema),
  byModel: z.array(z.object({ provider: z.string().nullable(), model: z.string(), usd: z.number(), runs: z.number().int(), totalTokens: z.number().int() })),
  recent: z.array(SpendingRunSchema),
});
export type MySpending = z.infer<typeof MySpendingSchema>;

// ---------------------------------------------------------------- exams

/**
 * Exams (docs/exams.md): a closed-book paper sat inside a chat. The server
 * draws each student's questions, shuffles their order and the choices of
 * every multiple-choice question, and records answers itself; a model is
 * reached only for clarification requests.
 */
export const EXAM_LIMITS = {
  titleChars: 200,
  bankChars: 1_000_000,
  /** One answer, as sent after `Answer:`. */
  answerChars: 4000,
  /** One clarification request, as sent after `Clarification:`. */
  clarificationChars: 2000,
  /** Messages one student may send to the exam assistant in one exam, over all its problems; 0 turns the assistant off for the exam. */
  defaultClarificationLimit: 100,
  /** A base problem set's file name on the server (DATA_DIR/exam-banks). */
  bankName: /^[A-Za-z0-9][A-Za-z0-9._ -]{0,120}\.(md|markdown|txt)$/,
} as const;

export const ExamStateSchema = z.enum(['draft', 'published', 'closed']);
export type ExamState = z.infer<typeof ExamStateSchema>;

export const ExamQuestionKindSchema = z.enum(['mcq', 'short']);
export type ExamQuestionKind = z.infer<typeof ExamQuestionKindSchema>;

/** What course admins send to create or edit an exam. */
export const ExamInputSchema = z.object({
  title: z.string().trim().min(1, 'A title is required.').max(EXAM_LIMITS.titleChars),
  /**
   * The question bank: `bankName` names a base problem set kept on the server (DATA_DIR/exam-banks), or `bank` carries
   * the Markdown itself (docs/exams.md, "The bank file"). One of them is required to create; with neither on an edit,
   * the stored bank stays.
   */
  bankName: z.string().trim().regex(EXAM_LIMITS.bankName, 'Not a problem set name.').optional(),
  bank: z.string().max(EXAM_LIMITS.bankChars, 'The bank file is too large.').optional(),
  /** Problems on each student's paper, drawn from the bank; null means every problem of the bank. */
  questionCount: z.number().int().min(1, 'A paper needs at least one problem.').max(500).nullable().default(null),
  opensAt: isoTime,
  closesAt: isoTime,
  audience: AssignmentAudienceSchema.default({ type: 'everyone' }),
  clarificationLimit: z.number().int().min(0).max(500).default(EXAM_LIMITS.defaultClarificationLimit),
  /** Route ids (`provider:model`) tried first for the exam assistant, in order, for the institutes that offer them; the course's exam assistant route and the student's institute routes follow. */
  clarificationRoutes: z.array(z.string().trim().min(1)).max(20).default([]),
}).superRefine((e, ctx) => {
  if (new Date(e.closesAt) <= new Date(e.opensAt)) ctx.addIssue({ code: 'custom', path: ['closesAt'], message: 'The closing time must be after the opening time.' });
});
export type ExamInput = z.infer<typeof ExamInputSchema>;
export type ExamInputPayload = z.input<typeof ExamInputSchema>;

/** The bank in numbers, and what every paper drawn from it holds. */
export const ExamBankSummarySchema = z.object({
  questions: z.number().int(),
  mcq: z.number().int(),
  short: z.number().int(),
  sections: z.array(z.object({ section: z.string(), mcq: z.number().int(), short: z.number().int() })),
  /** Every student gets this many questions of each kind from each section; only which ones, and their order, differ. */
  composition: z.array(z.object({ section: z.string(), kind: ExamQuestionKindSchema, count: z.number().int() })),
  /** Points of one paper. */
  paperPoints: z.string(),
});
export type ExamBankSummary = z.infer<typeof ExamBankSummarySchema>;

export const StaffExamSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  state: ExamStateSchema,
  /** `draft` until published; then the phase students see. */
  phase: z.enum(['draft', 'scheduled', 'open', 'closed']),
  opensAt: z.string(),
  closesAt: z.string(),
  questionCount: z.number().int(),
  clarificationLimit: z.number().int(),
  clarificationRoutes: z.array(z.string()),
  /** The course's exam assistant route and effort (`examAssistant` in institutes.yaml), which answers every institute's students; null when none is set. */
  assistantDefault: z.string().nullable(),
  /** Null for institute TAs, who see their own students only. */
  audience: AssignmentAudienceSchema.nullable(),
  bank: ExamBankSummarySchema,
  counts: z.object({ recipients: z.number().int(), started: z.number().int(), completed: z.number().int() }),
  createdAt: z.string(),
  publishedAt: z.string().nullable(),
  closedAt: z.string().nullable(),
});
export type StaffExam = z.infer<typeof StaffExamSchema>;

/** One recipient on the staff monitor. */
export const ExamSessionSchema = z.object({
  userId: z.number().int(),
  email: z.string(),
  name: z.string(),
  institute: z.string().nullable(),
  /** Course staff who received the paper (to try it); listed for admins only. */
  staff: z.boolean(),
  chatId: z.number().int(),
  started: z.boolean(),
  startedAt: z.string().nullable(),
  answered: z.number().int(),
  total: z.number().int(),
  lastActivityAt: z.string().nullable(),
  clarifications: z.number().int(),
  /** Times the student's browser reported leaving the exam page (tab hidden, window unfocused, or another page of the app). */
  awayEvents: z.number().int(),
  /** Multiple-choice questions, graded by the server; short answers are graded afterwards. `correct` is null for an institute TA until the exam is closed. */
  mcq: z.object({ correct: z.number().int().nullable(), answered: z.number().int(), total: z.number().int() }),
});
export type ExamSession = z.infer<typeof ExamSessionSchema>;

/** One question of the bank as course admins see it, with its key. Never sent to a student or a model. */
export const ExamBankQuestionSchema = z.object({
  qid: z.string(),
  section: z.string(),
  kind: ExamQuestionKindSchema,
  concept: z.string(),
  source: z.string(),
  prompt: z.string(),
  choices: z.array(z.object({ key: z.string(), text: z.string() })),
  /** The keyed choice of a multiple-choice question, in the bank's own lettering. */
  answerKey: z.string().nullable(),
  /** The choices are shown in the bank's order on every paper instead of being shuffled. */
  fixedOrder: z.boolean().default(false),
  answer: z.string(),
  rubric: z.string(),
  explanation: z.string(),
  points: z.string(),
});
export type ExamBankQuestion = z.infer<typeof ExamBankQuestionSchema>;

/** One problem of the viewer's own paper: where its session is and what the server holds for it. Nothing here says whether an answer is right. */
export const StudentExamItemSchema = z.object({
  /** Its place on this student's paper; the list is shown in this order. */
  position: z.number().int(),
  qid: z.string(),
  kind: ExamQuestionKindSchema,
  points: z.string(),
  /** The chat that is this problem's session: the problem, the student's talk with the assistant, and their answers. */
  chatId: z.number().int(),
  /** How many choices a multiple-choice problem offers (lettered A, B, ... on this student's paper); 0 for a short answer. */
  choices: z.number().int(),
  answer: z.object({
    /** The letter the student chose, as their paper letters the choices; null for a short answer. */
    choice: z.string().nullable(),
    text: z.string(),
    answeredAt: z.string(),
    /** How many times the answer was replaced. */
    revisions: z.number().int(),
  }).nullable(),
  /** Messages the student sent to the assistant in this problem's session. */
  asked: z.number().int(),
});
export type StudentExamItem = z.infer<typeof StudentExamItemSchema>;

/** The student's view of their exam (GET /api/exams/:id): timing, progress and what the server has recorded for them. */
export const StudentExamSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  phase: ExamPhaseSchema,
  opensAt: z.string(),
  closesAt: z.string(),
  /** The server's clock when this was answered, so the countdown does not depend on the device's. */
  serverNow: z.string(),
  questionCount: z.number().int(),
  paperPoints: z.string(),
  started: z.boolean(),
  startedAt: z.string().nullable(),
  answered: z.number().int(),
  total: z.number().int(),
  clarificationsUsed: z.number().int(),
  clarificationLimit: z.number().int(),
  awayEvents: z.number().int(),
  /** The problems of the paper, in this student's order; empty until they start. */
  items: z.array(StudentExamItemSchema),
});
export type StudentExam = z.infer<typeof StudentExamSchema>;

/** What the exam page reports about itself; recorded for the invigilators, never acted on by the server. */
export const ExamEventTypeSchema = z.enum(['hidden', 'visible', 'blur', 'focus', 'leave', 'enter']);
export type ExamEventType = z.infer<typeof ExamEventTypeSchema>;
export const ExamEventInputSchema = z.object({ type: ExamEventTypeSchema });
/** The event types that count as leaving the exam page. */
export const EXAM_AWAY_EVENTS: readonly ExamEventType[] = ['hidden', 'blur', 'leave'];

/** Refusal code of `POST /api/threads/:id/messages` outside the exam while the sender's exam is open. */
export const EXAM_IN_PROGRESS = 'exam_in_progress';

/** A base problem set kept on the server (DATA_DIR/exam-banks), as the Exams page lists it. */
export const ExamBankFileSchema = z.object({
  name: z.string(),
  bytes: z.number().int(),
  modifiedAt: z.string(),
  /** How it parses: the problems it holds, or why it cannot be used. */
  questions: z.number().int(),
  mcq: z.number().int(),
  short: z.number().int(),
  problems: z.array(z.string()),
});
export type ExamBankFile = z.infer<typeof ExamBankFileSchema>;

/** Saving a problem set on the server under a name (POST /api/exams/manage/banks). */
export const ExamBankSaveSchema = z.object({
  name: z.string().trim().regex(EXAM_LIMITS.bankName, 'Use a file name ending in .md, with letters, digits, dots, dashes, underscores or spaces.'),
  bank: z.string().min(1).max(EXAM_LIMITS.bankChars, 'The file is too large.'),
});
