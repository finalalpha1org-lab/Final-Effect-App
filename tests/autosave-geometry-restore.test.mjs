import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import * as THREE from 'three';

test('autosave restore retains edited default cube geometry',()=>{
 const source=readFileSync('index.html','utf8');
 const match=source.match(/function feRestoreCubeGeometry\(cube, restored\) \{[\s\S]*?\n\}/);
 assert.ok(match,'autosave geometry restore helper must exist');
 const restore=vm.runInNewContext('('+match[0]+')');
 const original=new THREE.BoxGeometry(1,1,1);
 const edited=new THREE.BufferGeometry().copy(new THREE.BoxGeometry(1,1,1));
 edited.attributes.position.setX(0,3.5);
 const json=new THREE.Mesh(edited,new THREE.MeshBasicMaterial()).toJSON();
 const recovered=new THREE.ObjectLoader().parse(json);
 const cube=new THREE.Mesh(original,new THREE.MeshBasicMaterial());
 let disposed=false;recovered.geometry.addEventListener('dispose',()=>{disposed=true});
 restore(cube,recovered);
 assert.equal(cube.geometry,recovered.geometry);
 assert.equal(cube.geometry.attributes.position.getX(0),3.5);
 assert.equal(disposed,false);
 assert.match(source,/feRestoreCubeGeometry\(cube,restored\);cube\.material=restored\.material/);
});
