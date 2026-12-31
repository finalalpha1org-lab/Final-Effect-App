import test from 'node:test';
import assert from 'node:assert/strict';
import {bakeJoltScene} from '../src/jolt-scene-bake.mjs';
const box=(id,role,y,halfExtents=[.5,.5,.5])=>({id,role,shape:'box',position:[0,y,0],rotation:[0,0,0,1],halfExtents});
test('Jolt active boxes collide with each other and a passive scene box',async()=>{
 const cache=await bakeJoltScene({bodies:[box('floor','passive',-.5,[5,.5,5]),box('lower','active',2),box('upper','active',4)],startFrame:1,endFrame:181,fps:30});
 assert.equal(cache.frames.length,181);
 const frame=cache.frames.at(-1);
 assert.ok(frame.lower.position[1]>.45&&frame.lower.position[1]<.56,JSON.stringify(frame));
 assert.ok(frame.upper.position[1]>1.4&&frame.upper.position[1]<1.6,JSON.stringify(frame));
 assert.equal(frame.floor,undefined);
 assert.ok(Object.values(frame).every(p=>p.position.every(Number.isFinite)&&p.rotation.every(Number.isFinite)));
});
test('Jolt scene rejects ambiguous ids, roles and shapes',async()=>{
 const opts={startFrame:0,endFrame:1,fps:30};
 await assert.rejects(()=>bakeJoltScene({...opts,bodies:[box('a','active',1),box('a','passive',0)]}),/unique/);
 await assert.rejects(()=>bakeJoltScene({...opts,bodies:[box('a','kinematic',1)]}),/role/);
 await assert.rejects(()=>bakeJoltScene({...opts,bodies:[{...box('a','active',1),shape:'mesh'}]}),/shape/);
});
