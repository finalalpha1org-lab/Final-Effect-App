import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import worker from '../worker.js';
import {server} from '../scripts/preview-server.mjs';

test('retired standalone URLs return 410 without invoking assets or SPA fallback',async()=>{
 for(const path of ['/Final-Effect-3D-Standalone.html','/download/Final-Effect-3D-Standalone.html']){
  for(const method of ['GET','HEAD']){
   let calls=0;const result=await worker.fetch(new Request('https://test.invalid'+path,{method,headers:{accept:'text/html'}}),{ASSETS:{fetch:()=>{calls++;throw Error('unexpected asset call')}}});
   assert.equal(result.status,410);assert.equal(calls,0);assert.equal(result.headers.get('cache-control'),'no-store');
  }
 }
});
test('preview server retires both URLs',async()=>{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try {const port=server.address().port;
  for(const path of ['/Final-Effect-3D-Standalone.html','/download/Final-Effect-3D-Standalone.html']){
   const result=await fetch('http://127.0.0.1:'+port+path);
   assert.equal(result.status,410);assert.equal(result.headers.get('cache-control'),'no-store');
  }
 } finally {await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()))}
});
