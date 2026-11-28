// B2 on an output project's main (the owner's choice, 2026-11-26): a push that changes no published path needs no yes;
// anything else, or anything unknown, still waits for his approval. Runs b2_action itself, in Python, on a real git repo.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const PY = process.platform === 'win32' ? 'python' : 'python3';
const HOOKS = new URL('../hooks/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const PUBLISHED = ['index.html', 'survey', 'park', 'process', 'contractors', 'explore', 'privacy', 'assets'];

// b2_action's answer for one Bash command in `repo`, as the hook would give it in an output project.
function b2(repo, command, published = PUBLISHED) {
  const code = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import ctx_hook as h',
    'h.session_map = lambda cfg: {"project": {"kind": "output"}}',
    'cfg = {"project": "SITE", "repo": sys.argv[2], "published_paths": json.loads(sys.argv[4])}',
    'print(json.dumps(h.b2_action(cfg, "Bash", {"command": sys.argv[3]}, sys.argv[2])))',
  ].join('\n');
  return JSON.parse(execFileSync(PY, ['-X', 'utf8', '-c', code, HOOKS, repo, command, JSON.stringify(published)], { encoding: 'utf8' }));
}

describe('B2 on the site\'s main: only pushes that change published paths wait for his yes (C1)', () => {
  let tmp, repo;
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a],
                                     { cwd: repo, encoding: 'utf8' }).trim();
  const commit = (file, text) => {
    mkdirSync(join(repo, file, '..'), { recursive: true });
    writeFileSync(join(repo, file), text);
    git('add', file);
    git('commit', '-q', '-m', `change ${file}`);
  };

  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ctx-c1-'));
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(tmp, 'origin.git')]);
    repo = join(tmp, 'repo');
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    git('remote', 'add', 'origin', join(tmp, 'origin.git'));
    commit('index.html', 'home');
    commit('.github/workflows/pages.yml', 'publish');
    git('push', '-q', 'origin', 'main');
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  it('lets through a push to main that changes only files that are never published (AGENTS.md, docs/)', () => {
    commit('AGENTS.md', 'generated');
    commit('docs/notes.md', 'private');
    assert.equal(b2(repo, 'git push origin main'), null);
    assert.equal(b2(repo, 'git push'), null);
    assert.equal(b2(repo, 'git push origin HEAD:main'), null);
    git('push', '-q', 'origin', 'main');
  });
  it('still waits for his yes when a published file or folder changes, or the workflow that publishes', () => {
    commit('survey/index.html', 'a new question');
    assert.match(b2(repo, 'git push origin main'), /^git push to main in SITE at \w+$/);
    git('reset', '-q', '--hard', 'HEAD~1');
    commit('index.html', 'home, changed');
    assert.match(b2(repo, 'git push origin main'), /^git push to main in SITE/);
    git('reset', '-q', '--hard', 'HEAD~1');
    commit('.github/workflows/pages.yml', 'publish more');
    assert.match(b2(repo, 'git push origin main'), /^git push to main in SITE/);
    git('reset', '-q', '--hard', 'HEAD~1');
  });
  it('fails closed when it can\'t tell: no published paths configured, no remote-tracking main, an unknown source, two sources', () => {
    commit('AGENTS.md', 'generated again');
    assert.match(b2(repo, 'git push origin main', []), /^git push to main/);
    assert.match(b2(repo, 'git push origin no-such-branch:main'), /^git push to main/);
    assert.match(b2(repo, 'git push origin HEAD:main HEAD:master'), /^git push to main/);
    git('update-ref', '-d', 'refs/remotes/origin/main');
    assert.match(b2(repo, 'git push origin main'), /^git push to main/);
    git('fetch', '-q', 'origin');
  });
  it('keeps the rest of B2 as it was: a branch push is free, a force push to main still waits', () => {
    assert.equal(b2(repo, 'git push origin main:feature'), null);
    assert.match(b2(repo, 'git push --force origin main'), /^git push --force in SITE/);
  });
});
