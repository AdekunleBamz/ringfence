// Runs the oracle (with its mock operator) and the web app together.
// Ctrl+C stops both.
import { spawn } from 'node:child_process';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const services = [
  { name: 'oracle', color: 36 },
  { name: 'app', color: 35 },
];

let stopping = false;
const children = services.map(({ name, color }) => {
  const tag = `\x1b[${color}m[${name}]\x1b[0m`;
  const child = spawn(npm, ['run', 'dev', '--workspace', name], {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      for (const line of chunk.toString().split('\n')) if (line.trim()) console.log(`${tag} ${line}`);
    });
  }
  child.on('exit', (code) => {
    if (!stopping) console.log(`${tag} exited with code ${code}`);
    stop(code ?? 0);
  });
  return child;
});

function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill('SIGTERM');
  process.exit(code);
}

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
