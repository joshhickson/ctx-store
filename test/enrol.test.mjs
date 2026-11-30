// enrol.py and a repo that already has instructions (the preparation pass, item 5; a review of the move):
// every enrolled repo points sessions to its AGENTS.md, an existing CLAUDE.md keeps its own text below that line, and a
// named MCP server (one that no longer starts) can be removed. Python only, no store, no network.
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CTX = join(dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.platform === 'win32' ? 'python' : 'python3';
const tmp = mkdtempSync(join(tmpdir(), 'ctx-enrol-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function repoWith(name, files) {
  const repo = join(tmp, name);
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  for (const [f, text] of Object.entries(files)) writeFileSync(join(repo, f), text);
  return repo;
}
const enrol = (repo, ...extra) => execFileSync(PY, ['-X', 'utf8', join(CTX, 'scripts', 'enrol.py'), repo, '--project', 'EN',
  '--door', 'http://127.0.0.1:9/functions/v1/ctx', '--spool-dir', join(tmp, 'spool'), '--page', join(tmp, 'josh.html'), ...extra],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

describe('enrol.py with a repo that already has instructions', () => {
  it('puts @AGENTS.md first in an existing CLAUDE.md and keeps the rest byte for byte', () => {
    const own = '# The repo\r\nRead PLAN.md first.\r\n';
    const repo = repoWith('has-claude', { 'CLAUDE.md': own });
    const out = enrol(repo);
    assert.match(out, /@AGENTS\.md put first in its CLAUDE\.md/);
    assert.equal(readFileSync(join(repo, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\r\n\r\n' + own);
    enrol(repo, '--replace-hooks');   // enrolling again doesn't add a second line
    assert.equal(readFileSync(join(repo, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\r\n\r\n' + own);
  });

  it('leaves an existing CLAUDE.md alone when asked', () => {
    const repo = repoWith('keep-claude', { 'CLAUDE.md': 'Own text.\n' });
    assert.match(enrol(repo, '--keep-claude-md'), /left as it is/);
    assert.equal(readFileSync(join(repo, 'CLAUDE.md'), 'utf8'), 'Own text.\n');
  });

  it('writes the one-line CLAUDE.md where there is none', () => {
    const repo = repoWith('no-claude', {});
    enrol(repo);
    assert.equal(readFileSync(join(repo, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
  });

  it('keeps a byte-order mark at the very start, and stops on a CLAUDE.md that isn\'t UTF-8 with nothing written', () => {
    const bom = repoWith('bom', { 'CLAUDE.md': '﻿Own text.\n' });
    enrol(bom);
    assert.equal(readFileSync(join(bom, 'CLAUDE.md'), 'utf8'), '﻿@AGENTS.md\n\nOwn text.\n');
    const latin = join(tmp, 'latin');
    mkdirSync(latin);
    execFileSync('git', ['init', '-q', latin]);
    writeFileSync(join(latin, 'CLAUDE.md'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));   // "café" in Latin-1
    assert.throws(() => enrol(latin), /isn't UTF-8; nothing was written/);
    assert.ok(!existsSync(join(latin, '.claude')), 'no settings written');
    assert.ok(!existsSync(join(latin, '.mcp.json')), 'no .mcp.json written');
  });

  // The fix pass of 2026-11-28, item 1: on Windows Claude Code runs .mcp.json's headersHelper
  // through cmd.exe, from the folder that declares the server, without CLAUDE_PROJECT_DIR. A POSIX-only helper never ran
  // there, so no key was sent and Claude Code fell back to OAuth. Node's shell option uses the same shells: cmd.exe on
  // Windows, /bin/sh elsewhere. The key here is a test value.
  it('writes a headersHelper that runs in Windows\' cmd.exe and in sh, from the repo folder, without CLAUDE_PROJECT_DIR', () => {
    const repo = repoWith('helper', {});
    const keyDir = join(tmp, 'helper-keys');
    mkdirSync(keyDir);
    writeFileSync(join(keyDir, 'test.key'), 'ctx_test-helper-key-0001\n');
    enrol(repo, '--key-file', join(keyDir, 'test.key'), '--key-dir', keyDir);
    const helper = JSON.parse(readFileSync(join(repo, '.mcp.json'), 'utf8')).mcpServers.ctx.headersHelper;
    assert.doesNotMatch(helper, /\$\(|\$\{|\bcase\b|;/, 'no POSIX-only syntax: cmd.exe would not run it');
    const env = { ...process.env };
    delete env.CLAUDE_PROJECT_DIR;
    const want = { Authorization: 'Bearer ctx_test-helper-key-0001' };
    // The platform's own shell, as Claude Code uses it.
    assert.deepEqual(JSON.parse(execSync(helper, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })), want);
    // And sh where there is one (Git Bash on Windows; Linux and macOS cloud images).
    const sh = spawnSync('sh', ['-c', helper], { cwd: repo, env, encoding: 'utf8' });
    if (!sh.error) assert.deepEqual(JSON.parse(sh.stdout), want);
    // python3 missing, or the Store's stub (which exits non-zero): it falls back to python.
    const stubbed = helper.replace(/^python3 /, 'no-such-python3 ');
    assert.notEqual(stubbed, helper);
    assert.deepEqual(JSON.parse(execSync(stubbed, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })), want);
    // The hooks keep their POSIX line: Claude Code runs hook commands in a POSIX shell, with CLAUDE_PROJECT_DIR set.
    const settings = JSON.parse(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8'));
    assert.match(settings.hooks.Stop[0].hooks[0].command, /CLAUDE_PROJECT_DIR:-\.\}\/\.claude\/ctx\/ctx_hook\.py" Stop$/);
  });

  it('removes a named MCP server and keeps the others', () => {
    const mcp = { mcpServers: { 'broken-server': { command: 'python', args: ['server.py'] }, other: { command: 'node', args: ['x.js'] } } };
    const repo = repoWith('has-mcp', { '.mcp.json': JSON.stringify(mcp) });
    assert.match(enrol(repo, '--drop-mcp', 'broken-server'), /removed from it: broken-server/);
    const after_ = JSON.parse(readFileSync(join(repo, '.mcp.json'), 'utf8'));
    assert.deepEqual(Object.keys(after_.mcpServers).sort(), ['ctx', 'other']);
    const kept = repoWith('mcp-kept', { '.mcp.json': JSON.stringify(mcp) });
    enrol(kept);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(kept, '.mcp.json'), 'utf8')).mcpServers).sort(),
      ['broken-server', 'ctx', 'other']);
  });
});
