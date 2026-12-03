import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {validateBinding,verifyServedRuntime} from '../tools/capture/performance/content_binding.mjs';
const fixture=JSON.parse(await readFile(new URL('./fixtures/evidence/v1/contract.json',import.meta.url)));
const checker='a'.repeat(64);
test('capture binds all served runtime bytes to the independent manifest',async()=>{
  const binding=validateBinding(fixture.content,fixture.content.content_id,checker);
  const fetchBytes=async url=>Buffer.from(url.pathname.endsWith('content-manifest.json')?
    JSON.stringify(fixture.content):fixture.runtime[url.pathname.slice('/demo/'.length)]);
  const result=await verifyServedRuntime('https://example.test/demo/',binding,fetchBytes);
  assert.equal(result.verifiedRuntimeFiles,binding.runtime.length);
  await assert.rejects(verifyServedRuntime('https://example.test/demo/',binding,
    async(url,limit)=>url.pathname.endsWith('content-manifest.json')?fetchBytes(url,limit):Buffer.from('tampered')),/changed/);
});
test('capture rejects mismatched content and checker identities',()=>{
  assert.throws(()=>validateBinding(fixture.content,'0'.repeat(64),checker),/binding/);
  assert.throws(()=>validateBinding(fixture.content,fixture.content.content_id,'not-a-digest'),/binding/);
});
