// Shared scene bake for the Collision modifier adapter (not yet wired to the UI).
// All positions, rotations and primitive dimensions are in world space.
import {createJoltWorld} from './experimental-jolt-world.mjs';

export async function bakeJoltScene({bodies,startFrame,endFrame,fps}) {
 if(!Array.isArray(bodies)||!bodies.length) throw Error('At least one body is required');
 if(!Number.isInteger(startFrame)||!Number.isInteger(endFrame)||endFrame<startFrame||endFrame-startFrame>600) throw Error('Timeline range must contain at most 601 frames');
 if(!Number.isFinite(fps)||fps<1||fps>120) throw Error('FPS must be between 1 and 120');
 const ids=new Set();
 for(const body of bodies){
  if(!body||typeof body.id!=='string'||!body.id||ids.has(body.id)) throw Error('Bodies must have unique non-empty ids');
  ids.add(body.id);
  if(!['active','passive'].includes(body.role)) throw Error('Body role must be active or passive');
  if(!['box','sphere'].includes(body.shape)) throw Error('Unsupported collision shape');
 }
 const world=await createJoltWorld();
 try {
  const entries=bodies.map(body=>{
   const opts={position:body.position,rotation:body.rotation,dynamic:body.role==='active'};
   const handle=body.shape==='box' ? world.addBox({...opts,halfExtents:body.halfExtents}) : world.addSphere({...opts,radius:body.radius});
   return {id:body.id,handle,role:body.role};
  });
  const frames=[];
  function record(){return Object.fromEntries(entries.filter(b=>b.role==='active').map(b=>[b.id,world.pose(b.handle)]))}
  frames.push(record());
  const substeps=Math.ceil(120/fps),dt=1/fps/substeps;
  for(let f=startFrame;f<endFrame;f++){
   for(let i=0;i<substeps;i++) world.step(dt);
   frames.push(record());
   if((f-startFrame)%32===31) await new Promise(resolve=>setTimeout(resolve,0));
  }
  return {startFrame,endFrame,fps,frames};
 } finally {world.dispose()}
}
