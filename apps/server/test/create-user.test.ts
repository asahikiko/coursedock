import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import bcrypt from 'bcryptjs';
import { openDatabase } from '../src/db/index.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8-create-user-')); dirs.push(dir); return dir; };
const create = (dir: string, flags: string[] = [], password = 'test-initial-password') => spawnSync(process.execPath, [
  '--import', 'tsx', 'src/tools/create-user.ts', 'audit@example.test', password, '--institute', 'demo', ...flags,
], { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, ENV_FILES: '/dev/null', DATA_DIR: dir, ADMIN_EMAILS: '' }, encoding: 'utf8' });

describe('create-user audit enrolment', () => {
  it.each([['--audit', 'audit'], [null, 'confirmed']])('creates the requested enrolment with %s', (flag, status) => {
    const dir = temp();
    const result = create(dir, flag ? [flag] : []);
    expect(result.status, result.stderr).toBe(0);
    const db = openDatabase(dir);
    try {
      const row = db.prepare('SELECT * FROM users WHERE email = ?').get('audit@example.test')!;
      expect(row).toMatchObject({ affiliation: 'demo', enrollment_status: status, staff_role: 'student', disabled: 0 });
      expect(bcrypt.compareSync('test-initial-password', String(row.password_hash))).toBe(true);
      expect(db.prepare('SELECT COUNT(*) AS n FROM platform_admins').get()).toMatchObject({ n: 0 });
    } finally { db.close(); }
  });

  it.each(['--ta', '--admin'])('rejects audit combined with %s before creating an account', (flag) => {
    const dir = temp();
    const result = create(dir, ['--audit', flag]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--audit cannot be combined');
    expect(fs.existsSync(path.join(dir, 'tabot.db'))).toBe(false);
  });

  it('refuses to change an existing account or its password with --audit', () => {
    const dir = temp();
    expect(create(dir, ['--ta']).status).toBe(0);
    const result = create(dir, ['--audit'], 'replacement-password');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('existing account was not changed');
    const db = openDatabase(dir);
    try {
      const row = db.prepare('SELECT * FROM users WHERE email = ?').get('audit@example.test')!;
      expect(row).toMatchObject({ enrollment_status: 'confirmed', staff_role: 'institute_ta' });
      expect(bcrypt.compareSync('test-initial-password', String(row.password_hash))).toBe(true);
    } finally { db.close(); }
  });
});
