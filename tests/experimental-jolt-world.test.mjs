import test from 'node:test';
import assert from 'node:assert/strict';
import {createJoltWorld} from '../src/experimental-jolt-world.mjs';
test('experimental Jolt world creates bodies, steps, removes and disposes',async()=>{
 const w=await createJoltWorld();
 try {
  w.addBox({halfExtents:[5,.5,5],position:[0,-.5,0],dynamic:false});
  const ball=w.addSphere({radius:.5,position:[0,3,0]});
  for(let i=0;i<240;i++)w.step(1/60);
  const pose=w.pose(ball);console.log('JOLT_ADAPTER_METRIC',JSON.stringify(pose));
  assert.ok(pose.position[1]>.47&&pose.position[1]<.56);
  assert.ok(pose.rotation.every(Number.isFinite));
  assert.throws(()=>w.addSphere({radius:0}),/Invalid radius/);
  assert.throws(()=>w.step(.5),/Invalid step/);
  assert.equal(w.remove(ball),true);assert.equal(w.remove(ball),false);
  assert.throws(()=>w.pose(ball),/Unknown body/);
 } finally {w.dispose();w.dispose()}
 assert.throws(()=>w.step(1/60),/disposed/);
});
