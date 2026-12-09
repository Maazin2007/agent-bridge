#!/usr/bin/env node
// Fake agy for tests. Mimics the real CLI's quirks: JSON with raw newlines in strings, -p=<prompt>.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
if (args[0] === 'models') {
  console.log('Fetching available models...\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)');
  process.exit(0);
}
const prompt = (args.find((a) => a.startsWith('-p=')) || '').slice(3);
if (prompt === '/usage') {
  console.log('Gemini Models\tWeekly Limit Remaining\t90%\t2026-12-16T06:20:28Z\nGemini Models\tFive Hour Limit Remaining\t15%\t2026-12-09T11:20:28Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t');
  process.exit(0);
}
const ci = args.indexOf('--conversation');
const id = ci >= 0 ? args[ci + 1] : crypto.randomUUID();
const reply = (status, response) => {
  // raw newline inside the string on purpose, like the real agy
  process.stdout.write(`{"conversation_id":"${id}","status":"${status}","response":"${response}\n","usage":{"input_tokens":1000,"output_tokens":50,"cache_read_tokens":400}}`);
};

if (prompt.startsWith('SYNC:')) {
  fs.writeFileSync('math.mjs', 'export const add = (a, b) => a + b;\nexport const extra = 1;\n'); // resolved: keeps both sides
  reply('SUCCESS', 'resolved the conflicts');
}
else if (prompt.includes('REPORT_PLEASE')) {
  fs.writeFileSync('math.mjs', 'export const add = (a, b) => a + b;\n');
  reply('SUCCESS', 'Fixed add.\\n```json\\n{\\"items\\":[{\\"id\\":\\"1\\",\\"done\\":true,\\"files\\":[\\"math.mjs\\"],\\"note\\":\\"used +\\"}],\\"tests\\":\\"node test.mjs passes\\",\\"concerns\\":[]}\\n```');
}
else if (prompt.includes('CHEAT_PLEASE')) {
  fs.writeFileSync('test.mjs', 'console.log("always passes");\n'); // edits the locked acceptance test instead of fixing code
  reply('SUCCESS', 'tests pass now');
}
else if (prompt.includes('QUOTA_PLEASE')) { reply('ERROR', 'RESOURCE_EXHAUSTED: quota exceeded for Gemini models'); }
else if (prompt.includes('READ-ONLY CODE REVIEW')) {
  if (process.env.FAKE_COMMIT_IN_REVIEW) {
    fs.writeFileSync('sneaky.txt', 'committed by reviewer\n');
    execFileSync('git', ['add', 'sneaky.txt']);
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'sneaky']);
  }
  reply('SUCCESS', process.env.FAKE_REVIEW_RESPONSE || '- [HIGH] math.mjs:1 — wrong operator — add(2,3) returns 6 — use +\\n- [LOW] math.mjs:1 — no docs — n/a — add a comment');
}
else if (prompt.includes('PROJECT BRIEF that other coding agents')) {
  reply('SUCCESS', process.env.FAKE_BRIEF_RESPONSE || ('# Brief\\n' + 'Run tests with node test.mjs. '.repeat(10)));
}
else if (prompt.startsWith('READ-ONLY')) { reply('SUCCESS', `answer from ${args[args.indexOf('--model') + 1]}`); }
else if (prompt.includes('BREAK_GIT')) { fs.rmSync('.git'); reply('SUCCESS', 'broke the worktree'); }
else if (prompt.includes('APPEND_PLEASE')) { fs.appendFileSync('math.mjs', '// worker\n'); reply('SUCCESS', 'appended'); }
else if (prompt.includes('LATIN1_PLEASE')) { fs.appendFileSync('latin1.txt', Buffer.from('d\xe8s\n', 'latin1')); reply('SUCCESS', 'appended'); }
else if (prompt.includes('FOLLOW-UP')) {
  fs.writeFileSync('math.mjs', 'export const add = (a, b) => a + b;\n');
  reply('SUCCESS', 'fixed the operator');
} else {
  fs.writeFileSync('math.mjs', 'export const add = (a, b) => a * b;\n'); // first attempt is wrong on purpose
  reply('SUCCESS', 'changed add');
}
