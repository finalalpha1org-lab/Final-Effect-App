import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {collectJoltCollisionBodies} from '../src/jolt-collision-collect.mjs';
import {bakeJoltScene} from '../src/jolt-scene-bake.mjs';
function box(scene,role,y) {const obj=new THREE.Mesh(new THREE.BoxGeometry(1,1,1));obj.position.y=y;obj.userData.modStack=[{name:'Collision',enabled:true,values:{'Jolt Role':role}}];scene.add(obj);return obj}
test('collects explicit active and passive collision modifier boxes, then bakes them in Jolt',async()=>{
 const scene=new THREE.Scene(),a=box(scene,'Active',3),floor=box(scene,'Passive',-.5);
 floor.scale.set(10,1,10);
 const {bodies,objects}=collectJoltCollisionBodies(scene);
 assert.equal(bodies.length,2);assert.equal(objects.get(a.uuid),a);
 const baked=await bakeJoltScene({bodies,startFrame:0,endFrame:120,fps:30});
 assert.ok(baked.frames.at(-1)[a.uuid].position[1]>.45&&baked.frames.at(-1)[a.uuid].position[1]<.56);
 assert.equal(baked.frames.at(-1)[floor.uuid],undefined);
});
test('rejects unsupported meshes and duplicate physics modifiers',()=>{
 const scene=new THREE.Scene();const obj=box(scene,'Active',3);
 obj.geometry=new THREE.SphereGeometry(1);
 assert.throws(()=>collectJoltCollisionBodies(scene),/box geometry/);
 obj.geometry=new THREE.BoxGeometry(1,1,1);
 obj.userData.modStack.push({name:'Collision',enabled:true,values:{'Jolt Role':'Passive'}});
 assert.throws(()=>collectJoltCollisionBodies(scene),/one Jolt/);
});
