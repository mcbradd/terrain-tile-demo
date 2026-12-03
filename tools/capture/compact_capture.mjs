import {parseArgs} from 'node:util';
import {createHash} from 'node:crypto';
import {readFile, stat, writeFile} from 'node:fs/promises';
import {compactCapture, MAX_UNCOMPRESSED_BYTES} from './performance/archive.mjs';

const {values} = parseArgs({options: {raw: {type: 'string'}, out: {type: 'string'}}});
if (!values.raw || !values.out) throw new Error('Require --raw and --out');
const input = await stat(values.raw);
if (!input.isFile() || input.size > MAX_UNCOMPRESSED_BYTES) throw new Error('Capture exceeds input size limit');
const bytes = await readFile(values.raw);
const archive = compactCapture(JSON.parse(bytes));
if (archive.samples.uncompressedSha256 !== createHash('sha256').update(bytes).digest('hex'))
  throw new Error('Use the original JSON from the capture runner');
await writeFile(values.out, JSON.stringify(archive) + '\n', {flag: 'wx'});
