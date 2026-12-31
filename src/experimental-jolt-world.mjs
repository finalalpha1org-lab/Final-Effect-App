// Experimental standalone WASM backend, not connected to the application UI.
// Uses jolt-physics 1.1.0 (MIT); filtering setup adapted from JoltPhysics.js examples.
import initJolt from 'jolt-physics';

export async function createJoltWorld() {
 const J=await initJolt();
 const settings=new J.JoltSettings();
 const pair=new J.ObjectLayerPairFilterTable(2);
 pair.EnableCollision(0,1);pair.EnableCollision(1,1);
 const broad=new J.BroadPhaseLayerInterfaceTable(2,2);
 broad.MapObjectToBroadPhaseLayer(0,new J.BroadPhaseLayer(0));
 broad.MapObjectToBroadPhaseLayer(1,new J.BroadPhaseLayer(1));
 settings.mObjectLayerPairFilter=pair;
 settings.mBroadPhaseLayerInterface=broad;
 settings.mObjectVsBroadPhaseLayerFilter=new J.ObjectVsBroadPhaseLayerFilterTable(broad,2,pair,2);
 const world=new J.JoltInterface(settings);J.destroy(settings);
 const bi=world.GetPhysicsSystem().GetBodyInterface(), bodies=new Map();
 let next=1,closed=false;
 function open(){if(closed)throw Error('Jolt world disposed')}
 function vec(v,n){if(!Array.isArray(v)||v.length!==n||v.some(x=>!Number.isFinite(x)))throw Error('Invalid vector');return v}
 function add({shape,position=[0,0,0],rotation=[0,0,0,1],dynamic=true}){
  open();vec(position,3);vec(rotation,4);
  const norm=Math.hypot(...rotation);if(norm<1e-8)throw Error('Invalid rotation');
  const motion=dynamic?J.EMotionType_Dynamic:J.EMotionType_Static,layer=dynamic?1:0;
  const config=new J.BodyCreationSettings(shape,new J.RVec3(...position),
   new J.Quat(...rotation.map(x=>x/norm)),motion,layer);
  let body;
  try {body=bi.CreateBody(config)} finally {J.destroy(config)}
  if(!body)throw Error('Jolt could not create body');
  bi.AddBody(body.GetID(),dynamic?J.EActivation_Activate:J.EActivation_DontActivate);
  const id=next++;bodies.set(id,body);return id;
 }
 return {
  addSphere({radius,...opts}){open();if(!Number.isFinite(radius)||radius<=0)throw Error('Invalid radius');return add({...opts,shape:new J.SphereShape(radius,null)})},
  addBox({halfExtents,...opts}){open();vec(halfExtents,3);if(halfExtents.some(x=>x<=0))throw Error('Invalid half extents');return add({...opts,shape:new J.BoxShape(new J.Vec3(...halfExtents),Math.min(.05,...halfExtents)*.5,null)})},
  step(dt,substeps=1){open();if(!Number.isFinite(dt)||dt<=0||dt>1/10||!Number.isInteger(substeps)||substeps<1||substeps>8)throw Error('Invalid step');world.Step(dt,substeps)},
  pose(id){open();const body=bodies.get(id);if(!body)throw Error('Unknown body');const p=body.GetPosition(),q=body.GetRotation();return {position:[p.GetX(),p.GetY(),p.GetZ()],rotation:[q.GetX(),q.GetY(),q.GetZ(),q.GetW()]}},
  remove(id){open();const body=bodies.get(id);if(!body)return false;const bodyId=body.GetID();bi.RemoveBody(bodyId);bi.DestroyBody(bodyId);bodies.delete(id);return true},
  dispose(){if(closed)return;for(const body of bodies.values()){const id=body.GetID();bi.RemoveBody(id);bi.DestroyBody(id)}bodies.clear();J.destroy(world);closed=true}
 };
}
