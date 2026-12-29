import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import * as THREE from 'three';
import {appPath} from './app-paths.mjs';

test('opt-in full collision mesh retains faces omitted by default sampling',()=>{
 const document={baseURI:'https://fixture.test/',addEventListener(){},getElementById(){return null}};
 const window={document,FE:{}};
 vm.runInNewContext(readFileSync(appPath('simulationCore.js'),'utf8'),{window,document,THREE,WebAssembly,URL,console:{log(){},warn(){},error(){}},fetch:async()=>{throw Error('offline fixture')}});
 const engine=Object.create(window.SimulationEngine.prototype);
 engine.collisionSurfaceCache=new Map();
 const geometry=new THREE.BufferGeometry(),vertices=[];
 for(let i=0;i<300;i++){const x=i*3;vertices.push(x,0,0,x+1,0,0,x,0,1)}
 geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));
 const collider=new THREE.Mesh(geometry,new THREE.MeshBasicMaterial());collider.updateMatrixWorld(true);
 const settings={'Collision Quality':1,'Outer Thickness':.05,'Inner Thickness':.05};
 const sparse=engine.buildCollisionSurface(collider,settings);
 assert.equal(sparse.triangles.length,150);
 assert.equal(engine.nearestCollisionHit(sparse,3.2,.01,.2,.05,settings),null);
 const full={...settings,'Full Collision Mesh':true};
 const complete=engine.buildCollisionSurface(collider,full);
 assert.notEqual(complete,sparse);assert.equal(complete.triangles.length,300);
 assert.ok(engine.nearestCollisionHit(complete,3.2,.01,.2,.05,full));
 assert.equal(engine.buildCollisionSurface(collider,full),complete);
 assert.equal(engine.buildCollisionSurface(collider,settings).triangles.length,150);
});
