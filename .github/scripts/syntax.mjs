// Syntax check: compile every inline <script> in the repo's .html files, and every .gs file,
// without running any of it. Classic scripts go through vm.Script, module scripts through
// `node --check`, and JSON blocks (JSON-LD, import maps) through JSON.parse.
// Run: node .github/scripts/syntax.mjs   (Node 18+, no packages)
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { Script } from 'node:vm';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const files = [];
(function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(html|gs)$/.test(e.name)) files.push(p);
  }
})(root);

const tmp = mkdtempSync(join(tmpdir(), 'syntax-'));
let blocks = 0, failed = 0;
function fail(where, msg) { failed++; console.error(`✗ ${where}\n  ${msg.trim().split('\n').join('\n  ')}`); }

function check(code, file, line, kind) {
  blocks++;
  const name = relative(root, file), where = `${name}:${line} (${kind})`;
  if (kind === 'json') {
    try { JSON.parse(code); } catch (e) { fail(where, e.message); }
  } else if (kind === 'module') {
    const f = join(tmp, `m${blocks}.mjs`);
    writeFileSync(f, '\n'.repeat(line - 1) + code); // keep the page's line numbers
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
    if (r.status !== 0) fail(where, r.stderr.split(f).join(name).split('\n    at ')[0]);
  } else {
    try { new Script(code, { filename: name, lineOffset: line - 1 }); }
    catch (e) { fail(where, [...String(e.stack).split('\n').slice(0, 3), `${e.name}: ${e.message}`].join('\n')); }
  }
}

for (const file of files) {
  const src = readFileSync(file, 'utf8');
  if (file.endsWith('.gs')) { check(src, file, 1, 'script'); continue; }
  for (const m of src.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (/\bsrc\s*=/i.test(m[1])) continue;
    const type = ((m[1].match(/\btype\s*=\s*["']?([^"'\s>]+)/i) || [])[1] || '').toLowerCase();
    const kind = !type || /^(text|application)\/(java|ecma)script$/.test(type) ? 'script'
      : type === 'module' ? 'module'
      : /json$|^importmap$/.test(type) ? 'json' : null;
    if (!kind) continue; // templates and other non-script data
    const line = src.slice(0, m.index + m[0].indexOf('>') + 1).split('\n').length; // line the code starts on
    check(m[2], file, line, kind);
  }
}
rmSync(tmp, { recursive: true, force: true });
console.log(`${blocks} block(s) in ${files.length} file(s): ${failed ? `${failed} failed` : 'all parse'}`);
process.exit(failed ? 1 : 0);
