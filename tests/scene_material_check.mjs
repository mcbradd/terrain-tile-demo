import assert from 'node:assert/strict';
import {launchBrowser} from './verification_browser.mjs';
const base=process.argv[2];
if(!base)throw new Error('Assembled site URL required');
const browser=await launchBrowser('chromium',{software:true});
if(!browser)throw new Error('Required browser unavailable');
try {
 const page=await browser.newPage({viewport:{width:1280,height:720},deviceScaleFactor:1});
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 for(const aoi of ['anza_borrego_01','st_helens_01']) {
  await page.goto(new URL(`?aoi=${aoi}&probe=1`,base).href);
  await page.waitForFunction(()=>window.tilepipe?.probe);
  for(const profile of ['workstation','mobile_ar','integrated_laptop']) {
   const result=await page.evaluate(async profile=>{
    const v=window.tilepipe;await v.setProfile(profile);
    const metadata=await Promise.all(v.tile.entities.map(async id=>(await fetch(`data/entities/${id}/entity.json`)).json()));
    const lod=v.tile.profiles[profile].entity_lod;
    const entityTriangles=v.scene.instances.reduce((total,item)=>total+
      metadata.find(meta=>meta.id===item.entity).lods.find(level=>level.n===lod).tris,0);
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const heroes=v.entitySubmissions.filter(item=>item.id==='ent_generator_portable_a');
    const before=v.renderer.info.memory.textures;
    v.measureOverdraw();
    const after=v.renderer.info.memory.textures;
    const disc=v.looks[v.look].mode==='opaque'&&v.groundDiscEnabled?v.groundDisc.tris:0;
    return {heroes,before,after,recipe:v.renderTargetRecipe,profile:v.profile,
      triangles:v.sceneInfo.triangles,expected:v.tile.profiles[profile].terrain_tris+entityTriangles+16+disc};
   },profile);
   assert.equal(result.heroes.length,1,`${aoi}/${profile}: authored hero submitted`);
   assert.equal(result.heroes[0].count,1);assert.equal(result.heroes[0].materialPath,'pbr');
   assert.match(result.heroes[0].payloadHash,/^[0-9a-f]{64}$/);
   assert.equal(result.recipe.depthFormat,'depth16');
   assert.equal(result.recipe.samples,profile==='mobile_ar'?0:4);
   assert.equal(result.after,result.before,'one-off overdraw target must be disposed');
   assert.ok(result.triangles>0);
   assert.equal(result.profile,profile);
   assert.equal(result.triangles,result.expected,`${aoi}/${profile}: source-derived actual scene count`);
   console.log(JSON.stringify({aoi,profile,triangles:result.triangles,expected:result.expected}));
  }
 }
 assert.deepEqual(errors,[]);
 console.log('PASS both AOIs/three profiles: actual PBR draw, depth recipe, overdraw disposal');
} finally {await browser.close();}
