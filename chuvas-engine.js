/* CLOUDGOD CHUVAS · motor de previsão (nowcasting por radar + modelos + calibração por acerto medido) */
(function(root){'use strict';
const THR=0.2,BINS=5,clamp=(v,a,b)=>v<a?a:v>b?b:v;
function sad(A,B,W,H,dx,dy,w){let s=0;
 for(let y=w[1];y<w[3];y++){const ya=y-dy;for(let x=w[0];x<w[2];x++){const xa=x-dx;
  const a=(ya<0||ya>=H||xa<0||xa>=W)?0:A[ya*W+xa];s+=Math.abs(a-B[y*W+x]);}}return s;}
/* movimento dos ecos entre dois quadros (A antes, B depois). Devolve km/h leste/norte e qualidade 0..1 */
function estimateMotion(A,B,W,H,o){
 const R=clamp(Math.ceil((o.maxKmh||110)*o.dtMin/60/Math.min(o.kmX,o.kmY)),2,12),sc={};
 let best=Infinity,bx=0,by=0,zero=0;
 for(let dy=-R;dy<=R;dy++)for(let dx=-R;dx<=R;dx++){const s=sad(A,B,W,H,dx,dy,o.win);sc[dx+','+dy]=s;
  if(!dx&&!dy)zero=s;
  if(s<best||(s===best&&Math.hypot(dx,dy)<Math.hypot(bx,by))){best=s;bx=dx;by=dy;}}
 if(!(zero>2))return null;
 const sub=(m,p)=>{if(!isFinite(m)||!isFinite(p))return 0;const d=m-2*best+p;return d>0?clamp(.5*(m-p)/d,-.5,.5):0;};
 const g=(x,y)=>sc[x+','+y]===undefined?NaN:sc[x+','+y];
 const fx=bx+sub(g(bx-1,by),g(bx+1,by)),fy=by+sub(g(bx,by-1),g(bx,by+1)),h=o.dtMin/60;
 return {vE:fx*o.kmX/h,vN:-fy*o.kmY/h,q:clamp(1-best/zero,0,1)};
}
/* mistura vetores de vários pares de quadros, pesando pela qualidade */
function mergeMotion(ms){const u=ms.filter(m=>m&&m.q>=.12);if(!u.length)return null;
 let w=0,e=0,n=0,q=0;u.forEach(m=>{w+=m.q;e+=m.vE*m.q;n+=m.vN*m.q;q+=m.q;});
 return {vE:e/w,vN:n/w,q:q/u.length};}
/* probabilidade de vizinhança: projeta os ecos do quadro B para frente; o raio cresce com o tempo (incerteza) */
function nowcast(B,W,H,o){
 return o.leads.map(t=>{
  const sx=o.ux-o.vE*t/60/o.kmX,sy=o.uy+o.vN*t/60/o.kmY,rKm=o.r0+o.grow*t,sg=Math.max(rKm/2,.5);
  const rx=Math.ceil(rKm/o.kmX),ry=Math.ceil(rKm/o.kmY),cx=Math.round(sx),cy=Math.round(sy);
  let wt=0,wi=0,we=0,hit=false;
  for(let j=-ry;j<=ry;j++)for(let i=-rx;i<=rx;i++){
   const dkx=i*o.kmX,dky=j*o.kmY,d2=dkx*dkx+dky*dky;if(d2>rKm*rKm)continue;
   const w=Math.exp(-d2/(2*sg*sg));wt+=w;
   const x=cx+i,y=cy+j;if(x<0||y<0||x>=W||y>=H)continue;
   wi+=w;if(B[y*W+x]>THR){we+=w;hit=true;}}
  return {t:t,p:wi/wt<.5?null:we/wi,hit:hit};});}
const eta=(ps,th)=>{for(const x of ps)if(x.p!=null&&x.p>=th)return x.t;return null;};
const blend=(pr,pm,t)=>pr==null?pm:pm==null?pr:Math.exp(-t/75)*pr+(1-Math.exp(-t/75))*pm;
const bin=p=>Math.min(BINS-1,Math.floor(p*BINS)),key=(t,p)=>t+':'+bin(p);
function calibrate(p,t,tab){const b=tab&&tab[key(t,p)];return !b||b.n<8?p:clamp((b.hit+2*p)/(b.n+2),0,1);}
function addObs(tab,t,p,obs){const k=key(t,p),b=tab[k]||(tab[k]={n:0,hit:0});b.n++;b.hit+=obs?1:0;}
function score(r){if(!r.length)return null;let ok=0,br=0,o=0;
 r.forEach(x=>{ok+=((x.p>=.5)===!!x.obs)?1:0;br+=(x.p-x.obs)**2;o+=x.obs;});
 const n=r.length,m=o/n,bc=r.reduce((s,x)=>s+(m-x.obs)**2,0)/n;
 return {n:n,acc:ok/n,brier:br/n,skill:bc>0?1-br/n/bc:null};}
const api={estimateMotion,mergeMotion,nowcast,eta,blend,calibrate,addObs,score,THR};
if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.cgChuvasEngine=api;
})(typeof window!=='undefined'?window:globalThis);
