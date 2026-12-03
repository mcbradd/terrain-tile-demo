import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeTerrainSegment as analyze} from '../viewer/src/terrain_analysis.js';
const grid=values=>({version:1,diagonal:'ne-sw',sha256:'a'.repeat(64),width:3,height:3,cellM:10,originX:0,originZ:0,values});
const a={x:0,y:5,z:5},b={x:20,y:5,z:5};
test('analytic plane, ridge and valley have independently known clearances',()=>{
 assert.equal(analyze(grid(Array(9).fill(0)),a,b).minimumClearanceM,5);
 assert.equal(analyze(grid([0,8,0,0,8,0,0,8,0]),a,b).minimumClearanceM,-3);
 assert.equal(analyze(grid([0,-8,0,0,-8,0,0,-8,0]),a,b).minimumClearanceM,5);
 const slope=analyze(grid([0,10,20,0,10,20,0,10,20]),a,{...b,y:25});
 assert.equal(slope.minimumClearanceM,5);assert.equal(slope.assumptions.confidence,'unknown');
 for(let i=1;i<slope.samples.length;i++)assert.ok(slope.samples[i].distanceM-slope.samples[i-1].distanceM<=5);
});
test('exact ridge intersection catches narrow obstruction between uniform samples',()=>{
 const result=analyze(grid([0,8,0,0,8,0,0,8,0]),{x:1,y:7.99,z:2},{x:19,y:7.99,z:2});
 assert.equal(result.status,'blocked');assert.ok(Math.abs(result.minimumClearanceM+.01)<1e-10);
 assert.equal(analyze(grid([0,8,0,0,8,0,0,8,0]),{...a,y:8},{...b,y:8}).status,'indeterminate');
});
test('uncertainty interval and crossed NoData cannot assert clearance',()=>{
 const flat=grid(Array(9).fill(0));assert.equal(analyze(flat,a,b,{uncertaintyM:5}).status,'indeterminate');
 assert.equal(analyze(flat,a,b,{uncertaintyM:2,approximationM:1}).status,'clear');
 const missing=grid([0,0,0,0,null,0,0,0,0]);assert.equal(analyze(missing,a,b).reason,'nodata');
 assert.equal(analyze(flat,{...a,x:-1},b).reason,'outside_source');
 assert.throws(()=>analyze(flat,a,b,{uncertaintyM:-1}));
});
test('diagonal interpolation matches piecewise linear triangles, not bilinear saddle',()=>{
 const saddle={...grid([0,0,0,10]),width:2,height:2};
 const result=analyze(saddle,{x:5,y:9,z:5},{x:7,y:9,z:7});
 assert.equal(result.samples[0].terrainY,0);assert.ok(Math.abs(result.minimumClearanceM-5)<1e-10);
});

test('valid closed triangle owns its NoData boundary without hiding a crossed hole',()=>{
 const edge={...grid([null,0,0,0]),width:2,height:2};
 assert.equal(analyze(edge,{x:7.5,y:5,z:7.5},{x:5,y:5,z:5}).status,'clear');
 assert.equal(analyze(edge,{x:2,y:5,z:2},{x:8,y:5,z:8}).reason,'nodata');
});
