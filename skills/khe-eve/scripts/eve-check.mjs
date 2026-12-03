#!/usr/bin/env node
// eve-check: reads an eve project (agent/**, evals/**, package.json) without running it
// and names every fault it can prove as a line.
//
//   node scripts/eve-check.mjs <project-dir> [--gate] [--strict] [--offline] [--self-test] [--help]
//
// Zero dependencies. Node 20+. It reads text: it never builds, starts or calls the agent.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const GATE = 'eve-check';
const HERE = dirname(fileURLToPath(import.meta.url));
const DOCS = 'node_modules/eve/docs/';

// Lines that are never intentional: the gate fails on any of them.
const NEVER = {
  'placeholder-auth': 'placeholderAuth() still in a channel file',
  unmemoized: 'fetch() or getSandbox() inside defineDynamic and outside ctx.memo',
  'memo-definition': 'a define*() value built inside a ctx.memo callback',
  'bare-tool-name': 'a connection approval that compares toolName with a name that has no <connection>__ prefix',
  'reserved-name': 'a tool, skill, connection or subagent named eve or eve__*',
  'stale-api': 'an API name that eve 1.0 removed or renamed',
  'channel-kind': 'ctx.channel.kind compared with a string',
  'bare-succeeded': 'an eval that asserts nothing beyond t.succeeded()',
  'judge-no-threshold': 't.judge(...) with no .atLeast(n) or .gate(n)',
};

// Warnings: a pattern that can be intentional. Each one is answered in the handover.
const WARN = {
  'dynamic-await': 'an await inside defineDynamic and outside ctx.memo',
  'top-level-import': 'a package imported at the top of a tool file',
  'open-tool': 'a tool that looks side-effecting and has no approval',
  'twice-fired': 'a tool that looks side-effecting and carries no idempotency key',
  'open-connection': 'a connection with no approval and no allow list',
  'open-route': 'a channel that admits a caller with no identity (none() or auth: null)',
  'dev-only-auth': 'an eve channel whose only authenticator is localDev()',
  'hand-rolled': 'a hand-written channel for a service the registry ships',
  'no-evals': 'a project with no evals/**/*.eval.ts',
};

const NOT_CHECKED = [
  'whether the project typechecks, builds or starts: run `npm run typecheck`, `eve build`, `eve dev --no-ui`',
  'whether a turn completes: that needs a model credential and a request over HTTP',
  'I/O hidden behind a helper call inside defineDynamic (dynamic-await is the nearest warning)',
  'whether an idempotency key is stable, or a check-before-act is real: it only looks for the word',
  'whether an approval policy returns the right status for the right input',
  'whether an AuthFn verifies anything: it only sees which helpers are named',
  'sandbox network policy, secrets in environment, retention and telemetry settings',
  'renamed files, tools, state keys and schedules that orphan work in flight: that needs git',
  'code reached through agent/lib, extensions and node_modules',
  'a regular expression literal that contains // (the rest of that line reads as a comment)',
];

const HELP = `${GATE}: provable faults in an eve project, read from its files.

Usage:
  node scripts/eve-check.mjs <project-dir> [--gate] [--strict] [--offline] [--self-test] [--help]

<project-dir> holds agent/ (or agents/<name>/agent/ in a workspace), and usually evals/
and package.json. A folder with agent/ and no package.json is read as a slice: the
project-level lines (no-evals, eve-version) are skipped.

Each finding prints as  <line>: <file>:<n> <what> -> <the fix>

Never intentional (the gate fails on any):
${Object.entries(NEVER).map(([k, v]) => `  ${`${k}:`.padEnd(20)} ${v}`).join('\n')}

Warnings (answer each one in the handover):
${Object.entries(WARN).map(([k, v]) => `  ${`${k}:`.padEnd(20)} ${v}`).join('\n')}

Also printed, never failing the gate:
  eve-version:         the installed eve, the version this skill was written against,
                       and the latest on npm (inconclusive when it cannot ask)

Flags:
  --gate       exit 1 unless every never-intentional line is at 0
  --strict     with the gate, warnings fail it too
  --offline    do not ask npm for the latest eve version
  --self-test  prove the gate on examples/ and teaching/ beside this script
  --help       this text

The last line is "${GATE} passed", "${GATE} failed: ..." or "${GATE} inconclusive: ...".
Exit codes: 0 passed, 1 failed (with --gate), 2 inconclusive (no agent/ folder, no
source file under it, or a file it could not read). Inconclusive is never a pass.

Not checked by the gate:
${NOT_CHECKED.map((s) => `  - ${s}`).join('\n')}

passing is necessary, not sufficient`;

// ---- Reading source ---------------------------------------------------------

const CODE = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const SKIP_DIR = new Set(['node_modules', '.eve', '.git', '.output', '.vercel', '__tests__']);

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) { if (!SKIP_DIR.has(name)) out.push(...walk(p)); } else out.push(p);
  }
  return out;
}

const isTest = (p) => /\.(test|spec)\.[a-z]+$/i.test(p);
const posix = (p) => p.split(sep).join('/');

// Blank out comments, keep every offset and newline, so matches report true line numbers.
function stripComments(src) {
  const out = src.split('');
  let i = 0;
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  while (i < src.length) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '"' || c === "'" || c === '`') {
      let e = i + 1;
      while (e < src.length && src[e] !== c) { if (src[e] === '\\') e++; if (c !== '`' && src[e] === '\n') break; e++; }
      i = e + 1;
    } else if (c === '/' && d === '/') {
      let e = i;
      while (e < src.length && src[e] !== '\n') e++;
      blank(i, e);
      i = e;
    } else if (c === '/' && d === '*') {
      const e = src.indexOf('*/', i + 2);
      const end = e === -1 ? src.length : e + 2;
      blank(i, end);
      i = end;
    } else i++;
  }
  return out.join('');
}

// The index of the bracket that closes the one at `open`, skipping strings.
function closing(code, open) {
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const want = pairs[code[open]];
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '"' || c === "'" || c === '`') {
      let e = i + 1;
      while (e < code.length && code[e] !== c) { if (code[e] === '\\') e++; e++; }
      i = e;
    } else if (c === code[open]) depth++;
    else if (c === want) { depth--; if (depth === 0) return i; }
  }
  return code.length - 1;
}

// Every [start, end] span of a call such as defineDynamic( ... ).
function spans(code, re) {
  const out = [];
  for (const m of code.matchAll(re)) {
    const open = m.index + m[0].length - 1;
    out.push([open, closing(code, open)]);
  }
  return out;
}

const inside = (ranges, i) => ranges.some(([a, b]) => i > a && i < b);
const lineAt = (text, offset) => {
  let n = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text[i] === '\n') n++;
  return n;
};

// ---- The lines --------------------------------------------------------------

// What eve 1.0 removed or renamed, each with what replaced it and the bundled page that says so.
const STALE = [
  [/\bthresholdPercent\b/, '`thresholdPercent`', '`compaction: { threshold }`, a 0 to 1 fraction', 'guides/upgrade/agent-files.md'],
  [/\bcredentialOwner\b/, '`credentialOwner`', '`principalType: "app" | "user"` on the connection auth', 'guides/upgrade/agent-files.md'],
  [/\bagentWithModel\b/, '`agentWithModel`', '`agent({ models })` from `eve/tools/agent`', 'guides/upgrade/agent-files.md'],
  [/\bapprovalKey\b/, '`approvalKey`', 'an `approval` policy; `once()` from `eve/tools/approval` remembers per tool', 'guides/upgrade/agent-files.md'],
  [/\bdefineDurableCallback\b/, '`defineDurableCallback`', '`defineDynamic((ctx) => value)` with `ctx.memo(key, fn)`', 'guides/upgrade/agent-files.md'],
  [/from\s+["']workflow(\/[^"']*)?["']/, 'a bare `workflow` import', '`eve/workflow` (and `eve/workflow/api`)', 'guides/upgrade/agent-files.md'],
  [/["']eve\/tools\/agent-router["']/, '`eve/tools/agent-router`', '`eve/tools/agent_router`', 'guides/upgrade/agent-files.md'],
  [/["']eve\/computer-use["']/, '`eve/computer-use`', '`eve/extensions/computer-use`', 'guides/upgrade/agent-files.md'],
  [/\.loadedSkill\s*\(/, '`loadedSkill`', '`calledSkill`', 'guides/upgrade/evals-and-cli.md'],
  [/\.calledSubagent\s*\(/, '`calledSubagent`', '`calledAgent`', 'guides/upgrade/evals-and-cli.md'],
  [/\.noFailedActions\s*\(/, '`noFailedActions`', '`noFailedCalls`', 'guides/upgrade/evals-and-cli.md'],
  [/\.parked\s*\(/, '`parked()`', '`awaitingInput()`', 'guides/upgrade/evals-and-cli.md'],
  [/\brequireInputRequest\s*\(/, '`requireInputRequest`', '`requireInteraction`', 'guides/upgrade/evals-and-cli.md'],
  [/\binputResponses\b/, '`inputResponses`', '`answers`', 'guides/upgrade/session-events.md'],
  [/["'](message\.completed|action\.result|actions\.requested|authorization\.required|turn\.completed|turn\.failed)["']/, 'a v26 event name', 'the v27 name: `content.completed`, `call.settled`, `call.requested`, `interaction.opened`, `turn.settled`', 'guides/upgrade/session-events.md'],
];

// Channels `eve registry search channel` listed as native on 2026-12-03. A snapshot: the registry is the truth.
const SHIPPED_CHANNELS = ['slack', 'discord', 'teams', 'telegram', 'twilio', 'linear', 'github', 'linq', 'recall', 'blooio', 'photon'];

const SIDE_EFFECT_NAME = /^(create|delete|remove|send|email|post|publish|pay|charge|refund|transfer|deploy|merge|update|cancel|write|purchase|book|invite|archive|close|issue)(_|$)/i;
const MUTATING_FETCH = /method\s*:\s*["'`](POST|PUT|PATCH|DELETE)["'`]/i;
const LIGHT_IMPORT = /^(eve(\/.*)?|zod(\/.*)?|ai|@vercel\/connect(\/.*)?|node:.*|[.#].*)$/;
const ASSERTS = /\.(calledTool|notCalledTool|calledSkill|calledAgent|toolOrder|usedNoTools|maxToolCalls|noFailedCalls|messageIncludes|outputEquals|outputMatches|awaitingInput|event|notEvent|eventOrder|eventsSatisfy|check|require|judge|score|requireToolCall|requireInteraction)\s*\(/;

function checkProject(root, { offline = true, shown = posix(root) } = {}) {
  const findings = [];
  const add = (line, file, n, what, fix) => findings.push({ line, file: posix(relative(root, file)), n, what, fix });

  const roots = [];
  if (existsSync(join(root, 'agent')) && statSync(join(root, 'agent')).isDirectory()) roots.push(join(root, 'agent'));
  else if (existsSync(join(root, 'agents'))) {
    for (const d of readdirSync(join(root, 'agents'))) {
      const a = join(root, 'agents', d, 'agent');
      if (existsSync(a) && statSync(a).isDirectory()) roots.push(a);
    }
  }
  if (!roots.length) return { inconclusive: `no agent/ folder in ${shown}; run it on the project root that \`eve init\` wrote`, findings };

  let files;
  try {
    files = roots.flatMap(walk);
    if (existsSync(join(root, 'evals'))) files.push(...walk(join(root, 'evals')));
  } catch (e) {
    return { inconclusive: `could not read the project: ${e.message}`, findings };
  }
  const code = files.filter((f) => CODE.has(extname(f)) && !isTest(f));
  if (!roots.flatMap(walk).some((f) => CODE.has(extname(f)) || extname(f) === '.md')) return { inconclusive: 'agent/ holds no source file', findings };

  const whole = existsSync(join(root, 'package.json'));
  const agentApproval = roots.some((r) => {
    const f = join(r, 'agent.ts');
    return existsSync(f) && /\bapproval\s*:/.test(stripComments(readFileSync(f, 'utf8')));
  });

  // reserved-name: the slot name comes from the path, so the path is the fault.
  for (const f of files) {
    const rel = posix(relative(root, f));
    const m = rel.match(/(?:^|\/)(tools|skills|connections|subagents)\/([^/]+)/);
    if (!m) continue;
    const name = m[2].replace(/\.[a-z]+$/i, '');
    if (name === 'eve' || name.startsWith('eve__')) {
      if (!findings.some((x) => x.line === 'reserved-name' && x.what.includes(`\`${name}\``))) add('reserved-name', f, 1, `\`${name}\` is reserved for eve's own tools`, `rename the file or folder to a name that is not \`eve\` and does not start with \`eve__\`; ${DOCS}concepts/built-in-tools.md, Reserved eve names`);
    }
  }

  for (const f of code) {
    let raw;
    try { raw = readFileSync(f, 'utf8').replace(/\r\n/g, '\n'); } catch (e) { return { inconclusive: `could not read ${posix(relative(root, f))}: ${e.message}`, findings }; }
    const src = stripComments(raw);
    const rel = posix(relative(root, f));
    const at = (i) => lineAt(src, i);
    const inSlot = (slot) => new RegExp(`(^|/)${slot}/`).test(rel);
    const isEval = /\.eval\.[a-z]+$/.test(rel);

    // stale-api
    for (const [re, what, instead, page] of STALE) {
      const m = src.match(re);
      if (m) add('stale-api', f, at(m.index), `${what} was removed in eve 1.0`, `use ${instead}; ${DOCS}${page}`);
    }

    // channel-kind
    for (const m of src.matchAll(/channel\??\.kind\s*[!=]==?\s*["'`]/g)) add('channel-kind', f, at(m.index), 'the kind is `channel:<file name>`, so a compare with a short name is never true', `use \`isChannel(ctx.channel, <the channel's default export>)\` from \`eve/channels\`; ${DOCS}guides/hooks.md`);

    // placeholder-auth, open-route, dev-only-auth, hand-rolled
    if (inSlot('channels')) {
      for (const m of src.matchAll(/\bplaceholderAuth\s*\(/g)) add('placeholder-auth', f, at(m.index), 'the scaffold placeholder answers every production browser request with 401', `put an \`AuthFn\` for your sign-in (or \`jwtHmac()\`, \`jwtEcdsa()\`, \`oidc()\`, \`httpBasic()\`) first in \`auth\` and delete \`placeholderAuth()\`; ${DOCS}guides/auth-and-route-protection.md`);
      for (const m of src.matchAll(/\bauth\s*:\s*null\b/g)) add('open-route', f, at(m.index), '`auth: null` starts the session with no caller', `verify the request and pass its \`SessionAuthContext\`, or run \`routeAuth(request, auth)\` from \`eve/channels/auth\`; ${DOCS}channels/custom.mdx`);
      for (const m of src.matchAll(/(?<![.\w])none\s*\(\s*\)/g)) add('open-route', f, at(m.index), '`none()` admits anonymous callers in production', `keep it only for a public demo with no side-effecting tool, else replace it with an authenticator; ${DOCS}guides/auth-and-route-protection.md`);
      for (const [a, b] of spans(src, /\beveChannel\s*\(/g)) {
        const body = src.slice(a, b);
        const m = body.match(/\bauth\s*:\s*/);
        if (!m) continue;
        let i = a + m.index + m[0].length;
        const value = src[i] === '[' ? src.slice(i + 1, closing(src, i)) : src.slice(i, src.indexOf('\n', i));
        const entries = value.split(',').map((s) => s.trim()).filter(Boolean);
        if (entries.length && entries.every((s) => /^localDev\s*\(\s*\)\s*,?$/.test(s))) add('dev-only-auth', f, at(i), '`localDev()` accepts nothing outside `eve dev`, so every deployed request gets 401', `add the authenticator production callers use ahead of it; ${DOCS}guides/auth-and-route-protection.md`);
      }
      const name = basename(rel).replace(/\.[a-z]+$/i, '');
      const hand = src.match(/\bdefineChannel\s*\(/);
      if (hand && SHIPPED_CHANNELS.includes(name)) add('hand-rolled', f, at(hand.index), `the registry ships a ${name} channel`, `run \`eve registry search ${name} --json\`, then \`eve add channel/${name} --non-interactive\`; ${DOCS}install-integrations.mdx`);
    }

    // unmemoized, memo-definition, dynamic-await
    const dyn = spans(src, /\bdefineDynamic\s*\(/g);
    if (dyn.length) {
      const memo = spans(src, /\.memo\s*\(/g);
      for (const m of src.matchAll(/(?<![.\w])fetch\s*\(|\.getSandbox\s*\(/g)) {
        if (inside(dyn, m.index) && !inside(memo, m.index)) add('unmemoized', f, at(m.index), `\`${m[0].replace(/\s*\($/, '').replace(/^\./, 'ctx.')}()\` runs before every model call`, `wrap it in \`await ctx.memo(key, fn)\` and pick the key for its lifetime (\`ctx.session.id\`, \`ctx.turn?.id ?? null\`, a caller id); ${DOCS}guides/dynamic-capabilities/index.md`);
      }
      for (const m of src.matchAll(/\bdefine[A-Z]\w*\s*\(/g)) {
        if (inside(memo, m.index) && inside(dyn, m.index)) add('memo-definition', f, at(m.index), `\`${m[0].replace(/\s*\($/, '')}()\` is built inside a memo, which saves plain JSON only`, `memoize the data and call the define function outside the memo; ${DOCS}guides/dynamic-capabilities/index.md, Memo rules`);
      }
      for (const m of src.matchAll(/\bawait\s+([\w.$?]+)/g)) {
        if (!inside(dyn, m.index) || inside(memo, m.index)) continue;
        if (/^(ctx\.memo|ctx\.messages|Promise\.all|ctx\.getSandbox|fetch)$/.test(m[1].replace(/\?/g, ''))) continue;
        add('dynamic-await', f, at(m.index), `\`await ${m[1]}(...)\` runs before every model call`, `if it reaches a network, a database or the sandbox, move it into \`ctx.memo(key, fn)\`; ${DOCS}guides/dynamic-capabilities/index.md`);
      }
    }

    // bare-tool-name, open-connection
    if (inSlot('connections')) {
      for (const m of src.matchAll(/toolName\s*[!=]==?\s*(["'`])([^"'`]*)\1|(["'`])([^"'`]*)\3\s*[!=]==?\s*toolName\b/g)) {
        const lit = m[2] ?? m[4];
        if (!lit.includes('__')) add('bare-tool-name', f, at(m.index), `\`toolName\` arrives as \`<connection>__<tool>\`, so a compare with "${lit}" is never true and the gate never fires`, `use \`toolName.endsWith("__${lit}")\` or the full qualified name; ${DOCS}connections/mcp.mdx`);
      }
      const def = src.match(/\bdefine(McpClient|OpenAPI)Connection\s*\(/);
      if (def && !/\bapproval\s*[:,]/.test(src) && !/\ballow\s*:/.test(src)) add('open-connection', f, at(def.index), 'every tool the server offers can run with no person asked', `add \`tools: { allow: [...] }\` (\`operations\` for OpenAPI) and an \`approval\` policy for the writes; ${DOCS}connections/index.mdx`);
    }

    // top-level-import, open-tool, twice-fired
    if (inSlot('tools')) {
      for (const m of src.matchAll(/^import\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']/gm)) {
        if (!LIGHT_IMPORT.test(m[1])) add('top-level-import', f, at(m.index), `\`${m[1]}\` ships in the function and loads at every instance start`, `load it inside \`execute\` with \`await import("${m[1]}")\`; ${DOCS}guides/deployment/index.md, Keep the bundle small`);
      }
      const def = src.match(/\bdefine(Workflow)?Tool\s*\(/);
      const name = basename(rel).replace(/\.[a-z]+$/i, '');
      const acts = SIDE_EFFECT_NAME.test(name) || MUTATING_FETCH.test(src);
      if (def && acts) {
        if (!/\bapproval\s*[:,]/.test(src) && !agentApproval) add('open-tool', f, at(def.index), `\`${name}\` looks side-effecting and runs with no person asked (an omitted \`approval\` is \`never()\`)`, `add \`approval: always()\` (or \`once()\`, \`auto()\`, a policy) from \`eve/tools/approval\`; ${DOCS}human-in-the-loop.md`);
        if (!/idempoten/i.test(src)) add('twice-fired', f, at(def.index), `\`${name}\` looks side-effecting and sends no idempotency key, so a replayed step or a second model call does it again`, `pass the upstream API a stable key built from the operation, or record the operation and check it first; ${DOCS}tools/index.mdx, When a tool throws`);
      }
    }

    // bare-succeeded, judge-no-threshold
    if (isEval) {
      if (!ASSERTS.test(src)) {
        const m = src.match(/\.succeeded\s*\(/);
        add('bare-succeeded', f, m ? at(m.index) : 1, 'the eval passes whatever the agent replied', `add a behaviour check (\`t.calledTool\`, \`t.notCalledTool\`, \`t.awaitingInput\`) and a content check (\`t.check(turn.reply, includes(...))\`); ${DOCS}evals/assertions.mdx`);
      }
      for (const m of src.matchAll(/\.judge\s*\(/g)) {
        const open = m.index + m[0].length - 1;
        if (/^\(\s*\{/.test(src.slice(open, open + 40))) continue;
        let i = closing(src, open) + 1;
        let chain = '';
        for (;;) {
          const next = src.slice(i).match(/^\s*\.\s*(\w+)\s*\(/);
          if (!next) break;
          const o = i + next[0].length - 1;
          const c = closing(src, o);
          chain += `.${next[1]}(${src.slice(o + 1, c).trim()})`;
          i = c + 1;
        }
        if (!/\.(atLeast|soft)\(\s*[^)\s]|\.gate\(/.test(chain)) add('judge-no-threshold', f, at(m.index), 'a soft judgment with no bar never fails, even under `--strict`', `chain \`.atLeast(0.8)\` or \`.gate(0.9)\` with a number you set against your own examples; ${DOCS}evals/judge.mdx`);
      }
    }
  }

  if (whole && !files.some((f) => /\.eval\.[a-z]+$/.test(f))) add('no-evals', join(root, 'package.json'), 1, 'nothing replays a turn after the next change', `add \`evals/evals.config.ts\` and one \`evals/<name>.eval.ts\`, then run \`eve eval --strict\`; ${DOCS}evals/index.mdx`);

  return { inconclusive: null, findings, version: whole ? versionLine(root, offline) : null };
}

// The installed eve, the version in references/sources.md, and the latest on npm. Never fails the gate.
function versionLine(root, offline) {
  let written = null;
  try { written = readFileSync(join(HERE, '..', 'references', 'sources.md'), 'utf8').match(/Written against:\s*eve\s+(\d+\.\d+\.\d+)/)?.[1] ?? null; } catch { /* the skill folder was moved */ }
  let installed = null;
  try { installed = JSON.parse(readFileSync(join(root, 'node_modules', 'eve', 'package.json'), 'utf8')).version; } catch { /* not installed */ }
  if (!installed) return `eve-version: inconclusive (no node_modules/eve/package.json; run the project's install, then check again)`;
  let latest = null;
  if (!offline) {
    const r = spawnSync('npm view eve version', { shell: true, encoding: 'utf8', timeout: 20000, cwd: root });
    if (r.status === 0 && /^\d+\.\d+\.\d+/.test(r.stdout.trim())) latest = r.stdout.trim();
  }
  const parts = [`installed ${installed}`, `skill written against ${written ?? 'unknown'}`, latest ? `latest ${latest}` : 'latest inconclusive (npm did not answer)'];
  const notes = [];
  if (latest && latest !== installed) notes.push(`behind npm: read ${DOCS}guides/upgrade/ and ask before upgrading`);
  if (written && written !== installed) notes.push(`not the version the skill was written against: where ${DOCS} and the skill disagree, the docs win`);
  return `eve-version: ${parts.join(', ')}${notes.length ? ` -> ${notes.join('; ')}` : ''}`;
}

// ---- Output -----------------------------------------------------------------

const fmt = (x) => `${x.line}${x.line in WARN ? ' (warning)' : ''}: ${x.file}:${x.n} ${x.what} -> ${x.fix}`;

function main(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('--') || a === '-h'));
  const paths = argv.filter((a) => !a.startsWith('--') && a !== '-h');
  if (flags.has('--help') || flags.has('-h')) { console.log(HELP); return 0; }
  if (flags.has('--self-test')) return selfTest();
  for (const f of flags) if (!['--gate', '--strict', '--offline'].includes(f)) { console.error(`unknown flag ${f}; see --help`); return 2; }
  if (paths.length !== 1) { console.log(`${GATE} inconclusive: give one project folder (the one that holds agent/); see --help`); return 2; }
  const root = resolve(paths[0]);
  if (!existsSync(root) || !statSync(root).isDirectory()) { console.log(`${GATE} inconclusive: ${paths[0]} is not a folder`); return 2; }

  const strict = flags.has('--strict');
  const gate = flags.has('--gate') || strict;
  const r = checkProject(root, { offline: flags.has('--offline'), shown: paths[0] });
  for (const x of r.findings) console.log(fmt(x));
  if (r.version) console.log(r.version);
  if (r.inconclusive) { console.log(`${GATE} inconclusive: ${r.inconclusive}`); return 2; }

  const never = r.findings.filter((x) => x.line in NEVER);
  const warn = r.findings.filter((x) => x.line in WARN);
  const failed = never.length > 0 || (strict && warn.length > 0);
  if (warn.length) console.log(`${warn.length} warning(s): answer each one in the handover, or fix it`);
  if (failed) {
    console.log(`${GATE} failed: ${never.length} never-intentional line(s)${strict ? `, ${warn.length} warning(s) under --strict` : ''}`);
    return gate ? 1 : 0;
  }
  console.log(`${GATE} passed`);
  return 0;
}

function selfTest() {
  let count = 0;
  let failed = 0;
  const ok = (cond, label) => { count++; if (!cond) { failed++; console.log(`FAIL ${label}`); } };
  const names = (r) => [...new Set(r.findings.map((x) => x.line))].sort().join(', ') || 'nothing';

  const examples = join(HERE, '..', 'examples');
  const gold = existsSync(examples) ? readdirSync(examples).filter((d) => existsSync(join(examples, d, 'agent'))) : [];
  ok(gold.length >= 3, `examples/ holds at least three gold projects (found ${gold.length})`);
  for (const d of gold) {
    const r = checkProject(join(examples, d));
    ok(!r.inconclusive && r.findings.length === 0, `examples/${d} passes with no line (raised: ${r.inconclusive ?? names(r)})`);
  }

  const teaching = join(HERE, '..', 'teaching');
  const pairs = existsSync(teaching) ? readdirSync(teaching).filter((d) => statSync(join(teaching, d)).isDirectory()) : [];
  for (const line of [...Object.keys(NEVER), ...Object.keys(WARN)]) ok(pairs.includes(line), `teaching/${line} exists`);
  for (const d of pairs) {
    ok(d in NEVER || d in WARN, `teaching/${d} is named for a gate line`);
    for (const half of ['bad', 'good']) {
      const dir = join(teaching, d, half);
      if (!existsSync(dir)) { ok(false, `teaching/${d}/${half} exists`); continue; }
      const r = checkProject(dir);
      if (half === 'bad') ok(!r.inconclusive && names(r) === d, `teaching/${d}/bad raises exactly ${d} (raised: ${r.inconclusive ?? names(r)})`);
      else ok(!r.inconclusive && r.findings.length === 0, `teaching/${d}/good raises nothing (raised: ${r.inconclusive ?? names(r)})`);
    }
  }

  const none = checkProject(join(HERE), { shown: 'scripts' });
  ok(Boolean(none.inconclusive), 'a folder with no agent/ is inconclusive, never passed');

  console.log(`${count - failed} of ${count} assertions passed`);
  console.log(failed ? `${GATE} self-test failed` : `${GATE} self-test passed`);
  return failed ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
