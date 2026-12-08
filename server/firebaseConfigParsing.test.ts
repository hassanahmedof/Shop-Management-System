// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFirebaseConfigFromFile, resolveServerFirebaseConfig } from '../server';

describe('server Firebase config parsing', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caremart-fb-cfg-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('falls back gracefully on malformed JSON without logging sensitive contents', () => {
    const cfgPath = path.join(tempDir, 'firebase-applet-config.json');
    fs.writeFileSync(cfgPath, '{ "apiKey": "SECRET_AIza_TEST", broken_json', 'utf8');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const fileCfg = loadFirebaseConfigFromFile(cfgPath);
    expect(fileCfg).toEqual({});
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = String(warnSpy.mock.calls[0]?.[0] || '');
    expect(logged).toContain('firebase-applet-config.json');
    expect(logged).toContain('malformed JSON');
    expect(logged).not.toContain('SECRET_AIza_TEST');
  });

  it('rejects empty or non-object JSON safely and falls back to env vars', () => {
    const cfgPath = path.join(tempDir, 'firebase-applet-config.json');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    fs.writeFileSync(cfgPath, '   ', 'utf8');
    expect(loadFirebaseConfigFromFile(cfgPath)).toEqual({});

    fs.writeFileSync(cfgPath, 'null', 'utf8');
    expect(loadFirebaseConfigFromFile(cfgPath)).toEqual({});

    fs.writeFileSync(cfgPath, '["array-value"]', 'utf8');
    expect(loadFirebaseConfigFromFile(cfgPath)).toEqual({});
    expect(warnSpy).toHaveBeenCalledTimes(3);

    const resolved = resolveServerFirebaseConfig({
      configPath: cfgPath,
      env: {
        FIREBASE_PROJECT_ID: '"proj-from-env"',
        FIREBASE_DATABASE_ID: "'db-from-env'",
        VITE_FIREBASE_API_KEY: 'public-api-key',
      },
    });
    expect(resolved.projectId).toBe('proj-from-env');
    expect(resolved.firestoreDatabaseId).toBe('db-from-env');
    expect(resolved.apiKey).toBe('public-api-key');
  });

  it('applies env precedence over file config and defaults firestoreDatabaseId to (default)', () => {
    const cfgPath = path.join(tempDir, 'firebase-applet-config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        projectId: 'proj-file',
        appId: 'app-file',
        apiKey: 'key-file',
        authDomain: 'proj-file.firebaseapp.com',
        firestoreDatabaseId: 'db-file',
      }),
      'utf8'
    );

    const fromFileOnly = resolveServerFirebaseConfig({ configPath: cfgPath, env: {} });
    expect(fromFileOnly).toEqual({
      projectId: 'proj-file',
      appId: 'app-file',
      apiKey: 'key-file',
      authDomain: 'proj-file.firebaseapp.com',
      firestoreDatabaseId: 'db-file',
    });

    const envOverride = resolveServerFirebaseConfig({
      configPath: cfgPath,
      env: {
        FIREBASE_PROJECT_ID: 'proj-override',
      },
    });
    expect(envOverride.projectId).toBe('proj-override');
    expect(envOverride.firestoreDatabaseId).toBe('db-file');

    const missingAll = resolveServerFirebaseConfig({
      configPath: path.join(tempDir, 'missing.json'),
      env: {},
    });
    expect(missingAll.projectId).toBe('');
    expect(missingAll.firestoreDatabaseId).toBe('(default)');
  });
});
