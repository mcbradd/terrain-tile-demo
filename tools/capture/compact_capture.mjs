import {parseArgs} from 'node:util';
import {readFile, stat, writeFile} from 'node:fs/promises';
import {compactCapture} from './performance/archive.mjs';

const {values} = parseArgs({options: {raw: {type: 'string'}, out: {type: 'string'}}});
if (!values.raw || !values.out) throw new Error('Require --raw and --out');
const input = await stat(values.raw);
if (!input.isFile() || input.size > 128 * 1024 * 1024) throw new Error('Capture exceeds input size limit');
const raw = JSON.parse(await readFile(values.raw, 'utf8'));
await writeFile(values.out, JSON.stringify(compactCapture(raw)) + '\n', {flag: 'wx'});
