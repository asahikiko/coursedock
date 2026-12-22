import type { Role } from '@coursedock/contracts';
import type { UserRow } from '../db/users.ts';
import type { CourseConfig } from '../config/load.ts';

export type Actor = {
  id: number;
  email: string;
  displayName: string;
  role: Role;
  /** Institute code from users.affiliation, only when it exists in institutes.yaml. */
  institute: string | null;
  instituteLabel: string | null;
  enrollmentStatus: 'confirmed' | 'audit';
  /** File name of the profile photo under data/uploads, or null. */
  avatar: string | null;
};

/** A nickname is the person's public choice, the legal name the registration default, the mailbox prefix the last resort (v1's rule). */
export function displayNameOf(u: { nickname?: string | null; legal_name?: string | null; email: string }): string {
  return u.nickname?.trim() || u.legal_name?.trim() || u.email.split('@')[0] || u.email;
}

export function deriveActor(
  user: UserRow,
  opts: { adminEmails: Set<string>; isPlatformAdmin: boolean; config: CourseConfig },
): Actor {
  const known = user.affiliation && opts.config.institutes[user.affiliation] ? user.affiliation : null;
  const role: Role =
    opts.adminEmails.has(user.email.toLowerCase()) || opts.isPlatformAdmin
      ? 'admin'
      : user.staff_role === 'institute_ta' && known
        ? 'institute_ta'
        : 'student';
  return {
    id: user.id,
    email: user.email,
    displayName: displayNameOf(user),
    role,
    institute: known,
    instituteLabel: known ? opts.config.institutes[known]!.label : null,
    enrollmentStatus: user.enrollment_status === 'audit' ? 'audit' : 'confirmed',
    avatar: user.avatar ?? null,
  };
}
