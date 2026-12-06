import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createMapContext} from '../viewer/src/map_context.js';
import {decodeTravel,rasterizeTravel} from '../viewer/src/travel_render.js';
import {placeTravelLabels,travelAnchorVisible} from '../viewer/src/travel_labels.js';

function terrain(id = 'example') {
  const bounds = [20000,39000,21000,40000];
  const shared = {epsg:32610,bounds,bytes:333,sha256:'a'.repeat(64)};
  return {tile_id:id,extent_m:1000,origin:{E0:20000,N_top:40000},crs:{epsg:32610},map_context:{schemaVersion:1,
    imagery:{...shared,url:'imagery.jpg',width:100,height:100,resolution_m:10},
    travel:{...shared,url:'travel.json',counts:{road:2,trail:1,rail:1}}}};
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('map requests are lazy and dispose a late result after AOI switch',async () => {
  const calls = [];
  const notifications = [];
  const context = createMapContext((kind,tile,_descriptor,signal) => new Promise(resolve => {
    calls.push({kind,aoi:tile.tile_id,signal,resolve});
  }),snapshot => notifications.push(snapshot));
  const first = new AbortController();
  context.setContext(terrain(),1,first.signal);
  context.update({});
  assert.equal(calls.length,0);
  context.update({imagery:true});
  assert.equal(context.snapshot().imagery.status,'loading');
  first.abort();
  assert.ok(calls[0].signal.aborted);
  context.setContext(terrain('other'),2,new AbortController().signal);
  context.update({imagery:true});
  const disposed = [];
  calls[0].resolve({dispose:() => disposed.push('stale')});
  calls[1].resolve({dispose:() => disposed.push('current')});
  await flush();
  assert.deepEqual(disposed,['stale']);
  assert.equal(context.snapshot().aoi,'other');
  assert.equal(context.snapshot().generation,2);
  assert.equal(context.snapshot().imagery.status,'ready');
  assert.equal(context.encodedBytes,333);
  context.update({imagery:false});
  assert.deepEqual(disposed,['stale','current']);
  assert.equal(context.encodedBytes,0);
  assert.ok(notifications.every(snapshot => snapshot.aoi !== 'example' || snapshot.imagery.status !== 'ready'));
});

test('map errors preserve other resources and can retry after switching off',async () => {
  let imageryLoads = 0;
  const context = createMapContext(async kind => {
    if (kind === 'imagery' && imageryLoads++ === 0) throw new Error('Incorrect photograph hash');
    return {};
  },() => {});
  const tile = terrain();
  context.setContext(tile,1,new AbortController().signal);
  context.update({imagery:true,travel:true});
  await flush();
  assert.equal(context.snapshot().imagery.status,'error');
  assert.equal(context.snapshot().travel.status,'ready');
  assert.equal(context.resource('imagery'),null);
  assert.match(context.snapshot().imagery.error,/hash/);
  context.update({imagery:true,travel:true});
  assert.equal(imageryLoads,1);
  context.update({travel:true});
  context.update({imagery:true,travel:true});
  await flush();
  assert.equal(context.snapshot().imagery.status,'ready');
  const resource = context.resource('imagery');
  context.setContext(terrain(),2,new AbortController().signal);
  assert.equal(context.resource('imagery'),resource);
});

test('foreign URLs and misregistered bounds fail before fetch; old tiles remain available',async () => {
  const tile = terrain();
  tile.map_context.imagery.url = 'https://another.example/imagery.jpg';
  tile.map_context.travel.bounds = tile.map_context.travel.bounds.map(value => value + 1);
  let requests = 0;
  const context = createMapContext(() => {requests++;},() => {});
  context.setContext(tile,1);
  context.update({imagery:true,travel:true});
  await flush();
  assert.equal(requests,0);
  assert.equal(context.snapshot().imagery.status,'error');
  assert.equal(context.snapshot().travel.status,'error');
  context.setContext({...tile,map_context:undefined},2);
  context.update({imagery:true,travel:true});
  assert.equal(context.snapshot().imagery.status,'unavailable');
  assert.equal(context.snapshot().travel.status,'unavailable');
});

const feature = (kind,parts,name = null,anchor = null) => ({sourceId:kind,kind,parts,name,labelAnchor:anchor});

test('north-first route fixture produces distinct road, trail, and rail coverage at the finer sampling rate',() => {
  const rows = [feature('road',[[[0,34],[1000,34]]],'Boundary road'),
    feature('trail',[[[0,467],[1000,467]]]),feature('rail',[[[0,893],[1000,893]]])];
  const payload = new TextEncoder().encode(JSON.stringify({schemaVersion:1,features:rows}));
  assert.deepEqual(decodeTravel(payload,1000,{road:1,trail:1,rail:1}),rows);
  assert.throws(() => decodeTravel(payload,1000,{road:1,trail:1,rail:0}),/counts/);
  const size = 200;
  const mask = rasterizeTravel(rows,size,1000);
  const read = (x,z) => Array.from(mask.slice((z * size + x) * 2,(z * size + x) * 2 + 2));
  assert.deepEqual(read(1,6),[255,128]);
  assert.deepEqual(read(199,6),[255,128]);
  assert.ok(read(1,5)[0] > 128 && read(1,5)[0] < 255);
  assert.equal(read(1,4)[0],0);
  assert.ok(read(1,93)[1] > 220);
  assert.deepEqual(read(14,93),[0,128]);
  assert.ok(read(1,178)[1] < 40);
  assert.ok(read(8,178)[1] > 64 && read(8,178)[1] < 128);
  assert.deepEqual(read(1,192),[0,128]);
});

test('travel labels reject distant, clipped, overlapping, and terrain-occluded anchors',() => {
  const rows = [
    {kind:'road',name:'Road',x:80,y:100,metresPerPixel:23},
    {kind:'trail',name:'Overlap',x:100,y:100,metresPerPixel:23},
    {kind:'rail',name:'Clipped',x:11,y:75,metresPerPixel:23},
    {kind:'trail',name:'Behind ridge',x:280,y:145,metresPerPixel:23,hidden:true},
    {kind:'trail',name:'Far',x:200,y:60,metresPerPixel:37},
    {kind:'trail',name:'Visible',x:190,y:130,metresPerPixel:30},
  ];
  const labels = placeTravelLabels(rows,{left:0,top:0,width:320,height:300},{
    project:row => row,measure:()=>70,visible:row => !row.hidden,
  });
  assert.deepEqual(labels.map(row => row.candidate.name),['Road','Visible']);
  const ridge = x => x >= 240 && x <= 300 ? 70 : 0;
  assert.equal(travelAnchorVisible([0,0,33],{x:880,y:120,z:50},1000,ridge),false);
  assert.equal(travelAnchorVisible([0,0,33],{x:880,y:350,z:50},1000,ridge),true);
  assert.equal(travelAnchorVisible([0,30,33],{x:880,y:350,z:50},1000,() => 30),true);
});
