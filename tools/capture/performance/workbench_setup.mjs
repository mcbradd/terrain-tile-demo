// Prepare the authored workload before measuring or taking a setup inventory.
export async function prepareWorkbench(page, address, {aoi, profile, workload}) {
  await page.goto(address.href);
  await page.bringToFront();
  await page.waitForFunction(({aoi,profile}) => {
    const viewer=window.tilepipe;
    return viewer?.coverage==='settled' && viewer.tile.tile_id===aoi && viewer.profile===profile;
  },{aoi,profile},{timeout:60000});
  // Both reference AOIs stage their authored replay even when the layer is hidden.
  await page.getByText('Synthetic replay',{exact:true}).waitFor({state:'attached',timeout:30_000});
  await page.evaluate(async workload => {
    const viewer=window.tilepipe;
    const {dispatch}=viewer.workbench;
    dispatch({type:'base-map/change',value:workload.baseMap});
    dispatch({type:'display/preview',value:workload.display==='opaque'?'flat-opaque':'optical-additive'});
    for(const overlay of ['contours','grid','entities','scatter','streams','state'])
      dispatch({type:'overlay/change',overlay,value:workload.overlays.includes(overlay)});
    if(!viewer.setBenchmarkHero(workload.heroCount?'ent_generator_portable_a':null))
      throw new Error('Required hero unavailable');
    if((workload.baseMap==='surface'||workload.overlays.includes('scatter')) && !await viewer.scatterReady)
      throw new Error('Authored workload scatter or surface classes unavailable');
    if(workload.overlays.includes('streams') && !await viewer.layersReady)
      throw new Error('Authored workload stream layers unavailable');
    viewer.resetCamera();
  },workload);
}
