import fs from 'node:fs';
import path from 'node:path';

let total = 0;
for (const file of fs.readdirSync('src', { recursive: true, encoding: 'utf8' })) {
  const fp = path.join('src', file);
  if (fp.endsWith('.ts')) {
    const lines = fs.readFileSync(fp, 'utf8').split(/\r?\n/).length;
    total += lines;
    console.log(`${lines}\t${fp}`);
  }
}
console.log(`TOTAL\t${total}`);
