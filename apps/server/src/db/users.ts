import type { Db } from './index.ts';

export type UserRow = {
  id: number;
  email: string;
  password_hash: string;
  nickname: string | null;
  legal_name: string | null;
  student_number: string | null;
  department: string | null;
  entrance_year: string | null;
  /** Academic role (undergrad | master | phd | staff), not the platform role. */
  role: string | null;
  github: string | null;
  /** File name of the photo under data/uploads (shared with v1), or null. */
  avatar: string | null;
  email_notifications: number;
  affiliation: string | null;
  staff_role: 'student' | 'institute_ta';
  enrollment_status: 'confirmed' | 'audit';
  disabled: number;
  created_at: string;
};

const COLS = 'id, email, password_hash, nickname, legal_name, student_number, department, entrance_year, role, github, avatar, email_notifications, affiliation, staff_role, enrollment_status, disabled, created_at';

/** The fields a user edits on their profile page; everything else is set by staff or the registration flow. */
export type ProfileUpdate = Partial<{
  nickname: string | null;
  legal_name: string | null;
  student_number: string | null;
  department: string | null;
  entrance_year: string | null;
  role: string | null;
  email_notifications: boolean;
}>;
const PROFILE_COLUMNS = ['nickname', 'legal_name', 'student_number', 'department', 'entrance_year', 'role', 'email_notifications'] as const;

export function usersRepo(db: Db) {
  const byEmail = db.prepare(`SELECT ${COLS} FROM users WHERE email = ?`);
  const byId = db.prepare(`SELECT ${COLS} FROM users WHERE id = ?`);
  const insert = db.prepare(
    `INSERT INTO users (email, password_hash, affiliation, staff_role, enrollment_status, nickname) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const isPlatformAdmin = db.prepare('SELECT 1 FROM platform_admins WHERE user_id = ?');
  const platformAdmins = db.prepare('SELECT user_id FROM platform_admins');
  const idsByEmail = (emails: string[]) =>
    emails.length ? (db.prepare(`SELECT id FROM users WHERE email IN (${emails.map(() => '?').join(',')})`).all(...emails) as Array<{ id: number }>) : [];
  const listByInstitute = db.prepare(
    `SELECT ${COLS} FROM users WHERE affiliation = ? AND disabled = 0 ORDER BY email`,
  );
  const listActive = db.prepare(`SELECT ${COLS} FROM users WHERE disabled = 0`);
  const groupsByUser = db.prepare(
    'SELECT gm.user_id, g.name FROM group_members gm JOIN groups g ON g.id = gm.group_id ORDER BY g.name',
  );
  const setAvatar = db.prepare('UPDATE users SET avatar = ? WHERE id = ?');
  const setPassword = db.prepare('UPDATE users SET password_hash = ? WHERE id = ?');
  const revokeTokens = db.prepare('DELETE FROM auth_tokens WHERE user_id = ?');
  return {
    findByEmail: (email: string) => (byEmail.get(email.toLowerCase()) as UserRow | undefined) ?? null,
    findById: (id: number) => (byId.get(id) as UserRow | undefined) ?? null,
    create: (u: {
      email: string;
      passwordHash: string;
      affiliation: string | null;
      staffRole?: 'student' | 'institute_ta';
      enrollmentStatus?: 'confirmed' | 'audit';
      nickname?: string | null;
    }) => {
      const r = insert.run(
        u.email.toLowerCase(),
        u.passwordHash,
        u.affiliation,
        u.staffRole ?? 'student',
        u.enrollmentStatus ?? 'confirmed',
        u.nickname ?? null,
      );
      return Number(r.lastInsertRowid);
    },
    isPlatformAdmin: (id: number) => Boolean(isPlatformAdmin.get(id)),
    platformAdminIds: () => new Set((platformAdmins.all() as Array<{ user_id: number }>).map((r) => r.user_id)),
    /** Every course admin by id: the ADMIN_EMAILS accounts that exist plus the platform_admins table. */
    adminIds: (adminEmails: Set<string>) => {
      const ids = new Set((platformAdmins.all() as Array<{ user_id: number }>).map((r) => r.user_id));
      for (const r of idsByEmail([...adminEmails].map((e) => e.toLowerCase()))) ids.add(r.id);
      return ids;
    },
    listByInstitute: (institute: string) => listByInstitute.all(institute) as UserRow[],
    /** Every active account, for the course-wide roster. Ordering is the caller's. */
    listActive: () => listActive.all() as UserRow[],
    /** Group names per user for the whole roster in one query. */
    groupNamesByUser: () => {
      const out = new Map<number, string[]>();
      for (const r of groupsByUser.all() as Array<{ user_id: number; name: string }>) {
        if (!out.has(r.user_id)) out.set(r.user_id, []);
        out.get(r.user_id)!.push(r.name);
      }
      return out;
    },
    updateProfile: (id: number, patch: ProfileUpdate) => {
      const sets: string[] = [];
      const vals: Array<string | number | null> = [];
      for (const col of PROFILE_COLUMNS) {
        if (!(col in patch)) continue;
        const v = patch[col];
        sets.push(`${col} = ?`);
        vals.push(col === 'email_notifications' ? (v ? 1 : 0) : ((v as string | null) ?? null));
      }
      if (!sets.length) return;
      db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    },
    setAvatar: (id: number, fileName: string | null) => setAvatar.run(fileName, id),
    /** Changes the password and signs every other session out, as v1's reset flow does. */
    setPasswordHash: (id: number, hash: string, opts: { keepTokenHash?: string } = {}) => {
      setPassword.run(hash, id);
      if (opts.keepTokenHash) db.prepare('DELETE FROM auth_tokens WHERE user_id = ? AND token_hash != ?').run(id, opts.keepTokenHash);
      else revokeTokens.run(id);
    },
  };
}
