// Where `ctx export` may write: the owner's choice (2026-11-26) is that exports go into private repos, the project's own
// repo when it is private, or a private repo paired with a public one (which may be shared with other people).
// Never into a public repo.
//
// The setting is per project, in export-targets.json at the root of ctx (format ctx-export-targets/1):
//
//   { "format": "ctx-export-targets/1",
//     "root": "C:\\work",                       // where a repo's folder is when its entry gives no path
//     "subdir": "ctx-exports",                 // the folder inside each target repo
//     "projects": {
//       "TS": [ { "repo": "your-account/test-shop" },
//               { "repo": "owner/public-one", "export_repo": "owner/public-one-private", "export_path": "C:\\work\\x" } ] } }
//
// Each entry is one repo of the project. Its export goes into export_repo when one is named, otherwise into the repo
// itself. Before writing, the target must be shown private (by GitHub) and its local folder's origin must be that
// repo. Nothing here commits, pushes, creates a repo or changes a repo's visibility.

import { existsSync, readFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { spawnSync } from 'node:child_process';

export const TARGETS_FORMAT = 'ctx-export-targets/1';
const NAME = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

export function readTargets(file) {
  if (!existsSync(file)) throw new Error(`no export settings at ${file}`);
  const t = JSON.parse(readFileSync(file, 'utf8'));
  if (t.format !== TARGETS_FORMAT) throw new Error(`${file} is not a ${TARGETS_FORMAT} file`);
  return t;
}

// The repo name a git remote URL points at (https or ssh, GitHub), or null.
export function repoFromRemote(url) {
  const m = /github\.com[/:]([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(\.git)?\/?$/.exec(String(url || '').trim());
  return m ? m[1] : null;
}

function originOf(dir) {
  const r = spawnSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
  return r.status === 0 ? repoFromRemote(r.stdout) : null;
}

// Is this GitHub repo private? Returns true, false, or null when it can't tell. Asks `gh` (signed in, so it sees
// his private repos) and falls back to GitHub's public API without sign-in, where a public repo answers and a
// private one doesn't (404); a 404 counts as private only alongside a local clone whose origin is that repo.
// CTX_EXPORT_VISIBILITY_FILE (tests only) gives the answers from a JSON file instead.
export async function isPrivate(repo) {
  const fixture = process.env.CTX_EXPORT_VISIBILITY_FILE;
  if (fixture) {
    const v = JSON.parse(readFileSync(fixture, 'utf8'))[repo];
    return v === undefined ? null : v === 'private';
  }
  const gh = spawnSync('gh', ['api', `repos/${repo}`, '--jq', '.private'], { encoding: 'utf8', timeout: 20000 });
  if (gh.status === 0 && /^(true|false)$/.test(gh.stdout.trim())) return gh.stdout.trim() === 'true';
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}`, { headers: { accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(20000) });
    if (r.status === 200) return (await r.json()).private === true;
    if (r.status === 404) return 'not-public';
  } catch { /* offline: can't tell */ }
  return null;
}

const pathFor = (targets, repo, given) => given || join(targets.root || '.', repo.split('/')[1]);

// For one project: where each of its repos' exports would go, and why not where one can't. Writes nothing.
// Returns [{ repo, target, dir, ok, reason }].
export async function resolveTargets(targets, project, { visibility = isPrivate } = {}) {
  const entries = targets.projects?.[project];
  if (!Array.isArray(entries) || !entries.length) {
    throw new Error(`export-targets.json lists no repos for ${project}: add them (see scripts/lib/export_targets.mjs)`);
  }
  const subdir = targets.subdir || 'ctx-exports';
  if (isAbsolute(subdir) || subdir.split(/[\\/]/).includes('..')) throw new Error('subdir must be a folder inside the repo');
  const out = [];
  for (const e of entries) {
    const res = { repo: e.repo, target: e.export_repo || e.repo, ok: false };
    if (!NAME.test(e.repo || '') || (e.export_repo && !NAME.test(e.export_repo))) { res.reason = 'not an owner/name repo'; out.push(res); continue; }
    const folder = e.export_repo ? pathFor(targets, e.export_repo, e.export_path) : pathFor(targets, e.repo, e.path);
    res.dir = join(folder, subdir);
    const v = await visibility(res.target);
    const origin = existsSync(folder) ? originOf(folder) : null;
    if (v === false) {
      res.reason = e.export_repo
        ? `${res.target} is public: an export never goes into a public repo`
        : `${res.target} is public: it needs a paired private repo (export_repo) for its exports`;
    } else if (v === null) {
      res.reason = `couldn't tell whether ${res.target} is private (offline, or gh not signed in); nothing written`;
    } else if (!existsSync(folder)) {
      res.reason = `no local folder for ${res.target} at ${folder} (give its path)`;
    } else if (origin !== res.target) {
      res.reason = `${folder} is not a clone of ${res.target} (its origin is ${origin || 'not set'})`;
    } else {
      res.ok = true;
      res.private_by = v === true ? 'GitHub says private' : 'not visible without sign-in, and the local clone is that repo';
    }
    out.push(res);
  }
  return out;
}
