// compute-providers D9 / task 1.5: normalisation of git remotes and the names of the folders they are cloned into.
import { describe, expect, it } from 'vitest';
import { checkRepoFolderName, gitRemoteFolder, gitRemoteHost, isRepoFolderName, normalizeGitRemote, repoFolderFor } from './gitRemote.js';

describe('normalizeGitRemote', () => {
  it('keeps an https remote and drops a trailing slash', () => {
    expect(normalizeGitRemote('https://gitlab.example.com/alice/notes.git')).toBe('https://gitlab.example.com/alice/notes.git');
    expect(normalizeGitRemote('https://gitlab.example.com/alice/notes/')).toBe('https://gitlab.example.com/alice/notes');
    expect(normalizeGitRemote('  https://gitlab.example.com:8443/team/app.git ')).toBe('https://gitlab.example.com:8443/team/app.git');
  });

  it('turns git@host:path into https with .git', () => {
    expect(normalizeGitRemote('git@gitlab.example.com:alice/notes.git')).toBe('https://gitlab.example.com/alice/notes.git');
    expect(normalizeGitRemote('git@gitlab.example.com:alice/notes')).toBe('https://gitlab.example.com/alice/notes.git');
    expect(normalizeGitRemote('git@gitlab.example.com:group/sub/app.git')).toBe('https://gitlab.example.com/group/sub/app.git');
  });

  it('refuses what is not https or git@host:path', () => {
    for (const bad of ['', '   ', 'http://gitlab.example.com/a/b.git', 'ssh://git@gitlab.example.com/a/b.git', 'file:///srv/repo.git', '/srv/repo.git', 'notes', 'git@host', 'a b']) {
      expect(() => normalizeGitRemote(bad), bad).toThrow();
    }
  });

  it('refuses a user name or password, a query and a fragment', () => {
    expect(() => normalizeGitRemote('https://alice:token@gitlab.example.com/a/b.git')).toThrow();
    expect(() => normalizeGitRemote('https://gitlab.example.com/a/b.git?x=1')).toThrow();
    expect(() => normalizeGitRemote('https://gitlab.example.com/a/b.git#x')).toThrow();
  });

  it('refuses a remote without a path or with . and .. in it', () => {
    expect(() => normalizeGitRemote('https://gitlab.example.com')).toThrow();
    expect(() => normalizeGitRemote('https://gitlab.example.com/')).toThrow();
    expect(() => normalizeGitRemote('git@gitlab.example.com:../etc/passwd')).toThrow();
    expect(() => normalizeGitRemote('git@gitlab.example.com:a//b.git')).toThrow();
  });
});

describe('gitRemoteHost and gitRemoteFolder', () => {
  it('names the host in lower case with the port', () => {
    expect(gitRemoteHost('git@GitLab.Example.com:a/b.git')).toBe('gitlab.example.com');
    expect(gitRemoteHost('https://gitlab.example.com:8443/a/b.git')).toBe('gitlab.example.com:8443');
    expect(gitRemoteHost('ftp://gitlab.example.com/a/b.git')).toBeNull();
  });

  it('takes the last segment of the path without .git', () => {
    expect(gitRemoteFolder('https://gitlab.example.com/alice/notes.git')).toBe('notes');
    expect(gitRemoteFolder('git@gitlab.example.com:alice/notes.git')).toBe('notes');
    expect(gitRemoteFolder('https://gitlab.example.com/alice/notes/')).toBe('notes');
    expect(gitRemoteFolder('https://gitlab.example.com/group/sub/app.GIT')).toBe('app');
  });

  it('has no folder for a remote that is unsupported or whose name is not a folder name', () => {
    expect(gitRemoteFolder('http://gitlab.example.com/alice/notes.git')).toBeNull();
    expect(gitRemoteFolder('https://gitlab.example.com/alice/.hidden.git')).toBeNull();
  });
});

describe('folder names', () => {
  it('accepts one plain segment', () => {
    for (const ok of ['notes', 'my-repo', 'my_repo', 'repo.v2', 'Репозиторий', 'a b']) expect(isRepoFolderName(ok), ok).toBe(true);
  });

  it('refuses separators, .., a leading dot, an empty name and reserved characters', () => {
    for (const bad of ['', '.', '..', '../etc', 'a/b', 'a\\b', '/abs', '.hidden', '.git', 'a:b', 'a|b', 'a?', 'a\u0000b', 'trailing.', ' lead', 'x'.repeat(201)]) {
      expect(isRepoFolderName(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('checkRepoFolderName throws what isRepoFolderName refuses', () => {
    expect(checkRepoFolderName('notes')).toBe('notes');
    expect(() => checkRepoFolderName('../etc')).toThrow();
  });

  it('repoFolderFor uses the given name first and the remote second', () => {
    expect(repoFolderFor('https://gitlab.example.com/alice/notes.git')).toBe('notes');
    expect(repoFolderFor('https://gitlab.example.com/alice/notes.git', 'work')).toBe('work');
    expect(repoFolderFor('https://gitlab.example.com/alice/notes.git', '  ')).toBe('notes');
    expect(() => repoFolderFor('https://gitlab.example.com/alice/notes.git', '../etc')).toThrow();
    expect(() => repoFolderFor('https://gitlab.example.com/alice/.git')).toThrow();
  });
});
