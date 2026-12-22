import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { openMemoryDatabase, type Db } from '../src/db/index.ts';
import { instituteCodes, setStaffRole } from '../src/tools/set-staff-role.ts';
import { showAccount } from '../src/tools/show-account.ts';

const KNOWN = ['demo', 'north'];

function seed(db: Db, email: string, over: Partial<{ affiliation: string | null; staff_role: string; enrollment_status: string; role: string | null }> = {}) {
  const r = db
    .prepare("INSERT INTO users (email, password_hash, affiliation, staff_role, enrollment_status, role) VALUES (?, 'x', ?, ?, ?, ?)")
    .run(email, 'affiliation' in over ? (over.affiliation ?? null) : 'demo', over.staff_role ?? 'student', over.enrollment_status ?? 'confirmed', over.role ?? 'master');
  return Number(r.lastInsertRowid);
}
const row = (db: Db, email: string) =>
  db.prepare('SELECT affiliation, staff_role, enrollment_status, role FROM users WHERE email = ?').get(email) as {
    affiliation: string | null; staff_role: string; enrollment_status: string; role: string | null;
  };

describe('set-staff-role', () => {
  it('promotes a student to institute TA with v1 staff invariants', () => {
    const db = openMemoryDatabase();
    seed(db, 'ta@example.edu', { enrollment_status: 'audit' });
    const r = setStaffRole(db, 'TA@example.edu', 'institute_ta', { knownInstitutes: KNOWN });
    expect(r.previous).toEqual({ affiliation: 'demo', staffRole: 'student' });
    expect(row(db, 'ta@example.edu')).toEqual({ affiliation: 'demo', staff_role: 'institute_ta', enrollment_status: 'confirmed', role: 'staff' });
  });

  it('refuses a TA without an institute unless one is given, and only a known one', () => {
    const db = openMemoryDatabase();
    seed(db, 'nobody@example.com', { affiliation: null });
    expect(() => setStaffRole(db, 'nobody@example.com', 'institute_ta', { knownInstitutes: KNOWN })).toThrow(/--institute/);
    expect(() => setStaffRole(db, 'nobody@example.com', 'institute_ta', { institute: 'mit', knownInstitutes: KNOWN })).toThrow(/unknown institute "mit".*demo, north/);
    setStaffRole(db, 'nobody@example.com', 'institute_ta', { institute: 'NORTH', knownInstitutes: KNOWN });
    expect(row(db, 'nobody@example.com').affiliation).toBe('north');
    expect(row(db, 'nobody@example.com').staff_role).toBe('institute_ta');
  });

  it('refuses a TA whose stored affiliation is not configured', () => {
    const db = openMemoryDatabase();
    seed(db, 'old@example.com', { affiliation: 'retired' });
    expect(() => setStaffRole(db, 'old@example.com', 'institute_ta', { knownInstitutes: KNOWN })).toThrow(/"retired"/);
  });

  it('demotes without touching the academic role or enrolment', () => {
    const db = openMemoryDatabase();
    seed(db, 'ta@example.edu', { staff_role: 'institute_ta', role: 'staff' });
    const r = setStaffRole(db, 'ta@example.edu', 'student', { knownInstitutes: KNOWN });
    expect(r.staffRole).toBe('student');
    expect(row(db, 'ta@example.edu')).toEqual({ affiliation: 'demo', staff_role: 'student', enrollment_status: 'confirmed', role: 'staff' });
  });

  it('refuses course-wide admins from either source and unknown emails', () => {
    const db = openMemoryDatabase();
    const id = seed(db, 'table@example.edu');
    db.prepare('INSERT INTO platform_admins (user_id) VALUES (?)').run(id);
    seed(db, 'env@example.edu');
    expect(() => setStaffRole(db, 'table@example.edu', 'institute_ta', { knownInstitutes: KNOWN })).toThrow(/course-wide admin/);
    expect(() => setStaffRole(db, 'env@example.edu', 'institute_ta', { knownInstitutes: KNOWN, adminEmails: new Set(['env@example.edu']) })).toThrow(/course-wide admin/);
    expect(() => setStaffRole(db, 'ghost@example.edu', 'student', { knownInstitutes: KNOWN })).toThrow(/no account/);
  });

  it('reads institute codes from institutes.yaml', () => {
    expect(instituteCodes(path.join(import.meta.dirname, 'fixtures/config-fake'))).toEqual(['demo', 'north']);
  });
});

describe('show-account', () => {
  it('summarises rank, enrolment and access', () => {
    const db = openMemoryDatabase();
    const id = seed(db, 'a@example.edu', { enrollment_status: 'audit' });
    db.prepare('INSERT INTO platform_admins (user_id) VALUES (?)').run(id);
    db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(id);
    const a = showAccount(db, 'A@example.edu', new Set(['a@example.edu']));
    expect(a).toMatchObject({ id, email: 'a@example.edu', affiliation: 'demo', enrollmentStatus: 'audit', staffRole: 'student', admin: 'ADMIN_EMAILS + platform_admins', disabled: true });
    expect(showAccount(db, 'none@example.edu')).toBeNull();
  });
});
