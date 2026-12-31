/* Delta transforms (as in Blender): final = base + delta. The base stays in
   position/rotation/scale; delta lives in userData.feDelta and is added to the matrix. */
addEventListener('load',()=>{
const O=THREE.Object3D.prototype, um=O.updateMatrix, tj=O.toJSON, D=Math.PI/180;
const fresh=()=>({move:[0,0,0],rotate:[0,0,0],scale:[1,1,1]});
O.updateMatrix=function(){const d=this.userData.feDelta;if(!d)return um.call(this);
  const p=this.position.clone().add(new THREE.Vector3(...d.move));
  const q=new THREE.Quaternion().setFromEuler(new THREE.Euler(...d.rotate.map(v=>v*D))).multiply(this.quaternion);
  this.matrix.compose(p,q,this.scale.clone().multiply(new THREE.Vector3(...d.scale)));this.matrixWorldNeedsUpdate=true};
/* Save the base matrix, or loading would add the delta twice. */
O.toJSON=function(m){if(!this.userData.feDelta)return tj.call(this,m);um.call(this);const j=tj.call(this,m);this.updateMatrix();return j};
const E=window.FECppEngine, AX=['x','y','z'], BASE={move:0,rotate:3,scale:6};
const id=()=>FE.getActiveObjectId?.()||'cube';
const target=()=>['camera','light'].includes(id())?null:E.resolveObjectById(id());
function key(kind,i){const o=target();if(!o||!E.ready)return;const d=o.userData.feDelta||=fresh();
  const slot=E.getSlotForObjectId(id()+'#delta'),f=Number(window.timelineConfig?.currentFrame||0);
  E.exports.fe_arena_reset();const r=E.allocF32(11);r.view.set([0,0,0,0,0,0,1,1,1,50,.5]);
  E.exports.fe_anim_ensure_object(slot,r.ptr);
  E.exports.fe_anim_insert_keyframe(slot,BASE[kind]+i,f,d[kind][i],E.currentInterp);
  window.renderTimelineRulerCanvas?.();FE.toast('◆ Delta '+kind+' '+AX[i].toUpperCase()+' @ '+f)}
const evalBase=E.evaluateSceneAtFrame;
E.evaluateSceneAtFrame=function(frame){const res=evalBase.call(this,frame);let any=false;
  for(const [k,slot] of this.objectSlots){if(!k.endsWith('#delta'))continue;const o=this.resolveObjectById(k.slice(0,-6));if(!o)continue;
    this.exports.fe_arena_reset();const b=this.allocF32(15);
    if(this.exports.fe_anim_evaluate_object(slot,frame,+window.timelineConfig?.startFrame||0,+window.timelineConfig?.endFrame||250,b.ptr)<=0)continue;
    const d=o.userData.feDelta||=fresh();
    for(const g in BASE)for(let i=0;i<3;i++)if(this.exports.fe_anim_get_keyframe_count(slot,BASE[g]+i)>0){d[g][i]=b.view[BASE[g]+i];any=true}}
  if(any)sync();return res||any};
const range={move:[-10,10,.01],rotate:[-180,180,1],scale:[.01,5,.01]},rows=[];
for(const kind in BASE){const body=document.querySelector('#panel-'+kind+' .panel-body');if(!body)continue;
  body.insertAdjacentHTML('beforeend','<div class="panel-field"><b>Delta '+kind+'</b></div>');const box=body.lastElementChild;
  AX.forEach((a,i)=>{const [min,max,step]=range[kind],row=document.createElement('div');row.className='panel-field-row axis-row';
    row.innerHTML=`<label>Δ${a.toUpperCase()}:</label><input type="range" class="axis-slider" min="${min}" max="${max}" step="${step}" aria-label="Delta ${kind} ${a}"><input type="number" step="${step}"><button type="button" class="axis-key-btn" title="Keyframe delta">◆</button>`;
    const [s,n,b]=row.querySelectorAll('input,button');
    const set=v=>{const o=target();if(!o||!Number.isFinite(v))return FE.toast('Delta: select a mesh object');
      (o.userData.feDelta||=fresh())[kind][i]=v;s.value=n.value=v};
    const done=()=>FE.engines.core.commitHistory?.('delta');s.oninput=()=>set(+s.value);s.onchange=done;n.onchange=()=>{set(+n.value);done()};b.onclick=()=>key(kind,i);
    box.appendChild(row);rows.push([kind,i,s,n])})}
function sync(){const d=target()?.userData.feDelta||fresh();for(const [k,i,s,n] of rows)if(document.activeElement!==n)s.value=n.value=+d[k][i].toFixed(3)}
document.addEventListener('pointerup',()=>setTimeout(sync,50));
});
