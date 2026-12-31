// Convert explicitly marked Collision modifiers to Jolt primitive descriptors.
// Root-level centered boxes only: reject unsupported inputs instead of silently
// approximating an arbitrary mesh. Does not mutate scene objects.
export function collectJoltCollisionBodies(scene) {
 if(!scene?.children) throw Error('A scene is required');
 const bodies=[],objects=new Map();
 for(const obj of scene.children){
  const mods=(obj.userData?.modStack||[]).filter(m=>m.enabled&&m.name==='Collision'&&m.values?.['Jolt Role']&&m.values['Jolt Role']!=='Off');
  if(!mods.length) continue;
  if(mods.length!==1) throw Error('Only one Jolt Collision modifier is allowed per object');
  const role=mods[0].values['Jolt Role'];
  if(!['Active','Passive'].includes(role)) throw Error('Invalid Jolt collision role');
  if(!obj.isMesh||!obj.geometry||!obj.uuid) throw Error('Jolt collisions require a mesh');
  if(obj.userData.clothSim||obj.userData.softBodySim||obj.userData.fluidSim) throw Error('A Jolt body cannot share another physics simulation');
  const geometry=obj.userData.baseGeometry||obj.geometry;
  if(!['BoxGeometry','BoxBufferGeometry'].includes(geometry.type)) throw Error('Jolt collision currently supports box geometry only');
  geometry.computeBoundingBox();
  const b=geometry.boundingBox;
  const s=obj.scale,p=obj.position,q=obj.quaternion;
  const values=[s.x,s.y,s.z,p.x,p.y,p.z,q.x,q.y,q.z,q.w,b.min.x,b.min.y,b.min.z,b.max.x,b.max.y,b.max.z];
  if(values.some(v=>!Number.isFinite(v))||s.x<=0||s.y<=0||s.z<=0) throw Error('Invalid Jolt box transform');
  const center=[b.min.x+b.max.x,b.min.y+b.max.y,b.min.z+b.max.z];
  if(center.some(v=>Math.abs(v)>1e-6)) throw Error('Jolt box geometry must be centered');
  const halfExtents=[(b.max.x-b.min.x)*s.x/2,(b.max.y-b.min.y)*s.y/2,(b.max.z-b.min.z)*s.z/2];
  if(halfExtents.some(v=>v<=0)) throw Error('Jolt box dimensions must be positive');
  bodies.push({id:obj.uuid,role:role.toLowerCase(),shape:'box',position:[p.x,p.y,p.z],rotation:[q.x,q.y,q.z,q.w],halfExtents});
  objects.set(obj.uuid,obj);
 }
 return {bodies,objects};
}
