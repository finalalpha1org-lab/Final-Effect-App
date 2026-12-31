import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
test('Collision card provides Jolt roles, bake/clear and timeline cache playback',()=>{
 const html=readFileSync('index.html','utf8');
 assert.match(html, /\["Jolt Role","select",\["Off","Active","Passive"\]\]/);
 assert.match(html, /bake\.onclick = bakeJoltCollisionScene/);
 assert.match(html, /applyJoltCollisionFrame\(timelineConfig\.currentFrame\)/);
 assert.match(html, /api\.collectJoltCollisionBodies\(scene\)/);
 assert.match(html, /api\.bakeJoltScene\(/);
 assert.match(html, /clearJoltCollisionCache\(false\)/);
 const build=readFileSync('scripts/build.mjs','utf8');
 assert.match(build,/src\/jolt-collision-entry\.mjs/);
});
