import { parse, compileScript, compileTemplate } from '@vue/compiler-sfc';
import fs from 'fs';
let bad = 0;
for (const f of process.argv.slice(2)) {
  const src = fs.readFileSync(f, 'utf8');
  const { descriptor, errors } = parse(src, { filename: f });
  if (errors.length) { bad++; console.log(f, errors.map(String)); continue; }
  try {
    const sc = compileScript(descriptor, { id: 'x', inlineTemplate: true });
    console.log('ok', f, sc.content.length);
  } catch (e) { bad++; console.log('FAIL', f, e.message); }
}
process.exit(bad);
