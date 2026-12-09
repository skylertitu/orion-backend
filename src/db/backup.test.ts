import fs from 'fs';
import path from 'path';
import { createDatabaseBackup, restoreDatabaseBackup } from './backup';
import sequelize from '../config/database';

describe('Database Backup & Restore Strategy', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('creates a JSON backup with table rows', async () => {
    const mockQuery = jest.spyOn(sequelize, 'query').mockImplementation((sql: any) => {
      if (String(sql).includes('users')) {
        return Promise.resolve([[{ id: 1, email: 'admin@test.com' }]] as any);
      }
      return Promise.resolve([[]] as any);
    });

    const mockWriteFileSync = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    const mockExistsSync = jest.spyOn(fs, 'existsSync').mockReturnValue(true);

    const filepath = await createDatabaseBackup();

    expect(filepath).toContain('backup_');
    expect(mockQuery).toHaveBeenCalled();
    expect(mockWriteFileSync).toHaveBeenCalled();
    const writtenContent = JSON.parse(mockWriteFileSync.mock.calls[0][1] as string);
    expect(writtenContent.tables.users).toHaveLength(1);
    expect(writtenContent.tables.users[0].email).toBe('admin@test.com');
  });

  it('restores rows from a valid backup file', async () => {
    const fakeBackup = {
      createdAt: new Date().toISOString(),
      tables: {
        users: [{ id: 1, email: 'restored@test.com' }],
      },
    };

    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    jest.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify(fakeBackup));
    const mockQuery = jest.spyOn(sequelize, 'query').mockResolvedValue([[]] as any);

    await restoreDatabaseBackup('fake_path.json');

    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO "users"'),
      expect.objectContaining({ bind: [1, 'restored@test.com'] })
    );
  });
});
