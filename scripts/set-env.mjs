// Usage: node scripts/set-env.mjs <file> <template> KEY=value [KEY=keep:value ...]
// Creates <file> from <template> if it doesn't exist, then sets each KEY.
// A "keep:" value is only written when the key is empty, so secrets like the
// phone pepper survive re-deploys (changing it would orphan every linked phone).
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const [file, template, ...pairs] = process.argv.slice(2);
if (!file || !template || pairs.length === 0) {
  console.error('Usage: node scripts/set-env.mjs <file> <template> KEY=value ...');
  process.exit(1);
}
if (!existsSync(file)) copyFileSync(template, file);

let lines = readFileSync(file, 'utf8').split('\n');

for (const pair of pairs) {
  const eq = pair.indexOf('=');
  const key = pair.slice(0, eq);
  let value = pair.slice(eq + 1);
  const keep = value.startsWith('keep:');
  if (keep) value = value.slice('keep:'.length);

  const quoted = /[\s#;"']/.test(value) ? JSON.stringify(value) : value;
  const index = lines.findIndex((line) => line.startsWith(`${key}=`));
  if (index === -1) {
    lines.push(`${key}=${quoted}`);
    continue;
  }
  const current = lines[index].slice(key.length + 1).trim();
  if (keep && current) continue;
  lines[index] = `${key}=${quoted}`;
}

writeFileSync(file, lines.join('\n'));
console.log(`  updated ${file}`);
