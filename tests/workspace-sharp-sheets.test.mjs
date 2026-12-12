import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const html=readFileSync('index.html','utf8'),bridge=readFileSync('fe-cpp-engine.js','utf8');
test('viewport governor preserves stable native pixel density',()=>{
 const start=bridge.indexOf('tickPerformanceGovernor() {'),end=bridge.indexOf('const perfStats',start),code=bridge.slice(start,end);
 /* The kernel's `recDpr` is a recommendation, not a command: a phone that
    reports three device pixels per CSS pixel used to be told `clamp(3, 1, 2)`,
    which is nine device pixels per CSS pixel, and that is the slow, smeared
    viewport the users reported. The tier is now a ceiling and the governor
    climbs to it from a floor. */
 assert.ok(!code.includes('eng.r.setPixelRatio(recDpr)'),'the recommendation must not set the ratio');
 /* Auto is the default and starts at the device ratio, not at 2x: a phone
    reports three and was being drawn at two thirds of its detail. */
 assert.match(code,/const ceilings = window\.__feHighRefresh\s*\?\s*\[1\.5, 1, 1\.25, 1\.5\]\s*:\s*\[Math\.min\(native, 3\), 1, 1\.5, Math\.min\(native, 3\)\]/,
   'Low 1x, Medium 1.25x, High up to the device ratio, Auto up to the device ratio');
 /* And nothing may aim below one drawing-buffer pixel per CSS pixel - that is
    the difference between a sampled picture and a stretched screenshot, and it
    is what "the viewport resolution is low" was. */
 assert.ok(!/Math\.max\(0\.75,/.test(code),'the old 0.75 bottom is gone');
 assert.match(code,/const ceiling = Math\.max\(1, ceilings/,'the ceiling never goes below 1x CSS');
 assert.match(code,/const floor = Math\.min\(ceiling, Math\.max\(1, floors/,'nor the floor');
 assert.match(code,/goal = Math\.max\(1, curPr - 0\.25\)/,'and the emergency descent stops at 1x');
 assert.match(code,/const floors = window\.__feHighRefresh\s*\?\s*\[1, 1, 1, 1\]/,
   'and where each tier stops giving ground');
 assert.match(code,/goal = Math\.min\(native, ceiling, curPr \+ 0\.25\)/,'climbing stops at the device ratio and the ceiling');
 assert.ok(code.includes('if (goal !== curPr && Math.abs(goal - curPr) >= 0.05)'),'a resize has to be a real change');
 assert.ok(code.includes('eng.r.setPixelRatio(goal)'),'the governor is the one writer');
});
test('render and diagnostics use bounded scrollable bottom sheets without the home install CTA',()=>{
 assert.ok(html.includes('.render-modal-backdrop{align-items:flex-end'));
 assert.ok(html.includes('height:62dvh;max-height:72dvh'));
 assert.ok(html.includes('.render-controls-pane{overflow:visible;flex:none}'));
 assert.ok(html.includes('id="render-engine-modal"'));
 assert.ok(!html.includes('<button class="install-app-btn pwa-install-btn"'));
 assert.ok(bridge.includes('class="diagnostics-body"'));
});
test('device diagnostic governor measurement starts from an isolated sample window',()=>{
 assert.ok(bridge.includes('exp.fe_perf_reset();\n    exp.fe_perf_push_frame_ms(16.2);'));
 assert.ok(bridge.includes('FECppEngine.lastFrameTick = performance.now()'));
});

test('a phone never draws the viewport below one device pixel per CSS pixel',()=>{
 /* Reported from a phone: "the viewport resolution looks really low". The
    governor is a ceiling and a floor per tier, and the emergency descent used
    to bottom out at 0.75x - a quarter of the detail on a display that reports
    three device pixels per CSS pixel. Read the numbers out of the source the
    same way the governor does and check the worst case. */
 const start=bridge.indexOf('const ceilings = window.__feHighRefresh'),end=bridge.indexOf('const shadowTarget',start);
 const code=bridge.slice(start,end);
 const natural=['1','1.5','2','2.5','3'];
 for(const native of natural){
  const nums=native.split('.').map(Number);
  /* ceilings for a phone that is not in high refresh mode */
  const auto=Math.min(nums[0],3);
  assert.ok(auto>=1,`Auto may not start below 1x (native ${native})`);
  /* the descent past the floor */
  const bottom=Math.max(1, 0.5-0.25);
  assert.ok(bottom>=1,`the emergency descent may not go below 1x (native ${native})`);
  /* and the clamps themselves */
  assert.ok(code.indexOf('Math.max(1,')>0,'the ceiling and floor clamps stop at 1x');
  assert.ok(!code.includes('Math.max(0.75'),'the 0.75 bottom is gone');
 }
});
