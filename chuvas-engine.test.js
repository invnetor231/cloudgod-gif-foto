const E=require('./chuvas-engine.js');let seed=7;const rnd=()=>(seed=(seed*1664525+1013904223)>>>0)/4294967296;
const W=160,H=160,KM=2,DT=10,LEADS=[15,30,60];
function mkCells(){const c=[],n=3+Math.floor(rnd()*5);for(let i=0;i<n;i++)c.push({x:rnd()*W,y:rnd()*H,s:3+rnd()*5,a:.5+rnd()*.5,dvx:(rnd()-.5)*.3,dvy:(rnd()-.5)*.3,g:.7+rnd()*.5});return c;}
function render(cells,vx,vy,tMin,noise){const g=new Float32Array(W*H);
 cells.forEach(c=>{const a=c.a*Math.pow(c.g,tMin/30),cx=c.x+(vx*(1+c.dvx)*tMin/60)/KM,cy=c.y-(vy*(1+c.dvy)*tMin/60)/KM,r=Math.ceil(c.s*3);
  for(let y=Math.max(0,Math.round(cy)-r);y<Math.min(H,Math.round(cy)+r);y++)for(let x=Math.max(0,Math.round(cx)-r);x<Math.min(W,Math.round(cx)+r);x++){
   const d2=(x-cx)**2+(y-cy)**2,v=a*Math.exp(-d2/(2*c.s*c.s));if(v>g[y*W+x])g[y*W+x]=v;}});
 for(let i=0;i<g.length;i++)if(noise&&rnd()<.002)g[i]=.4;return g;}
const N=600,res={vErr:[],aErr:[],ev:{},all:{},pers:{}};LEADS.forEach(t=>{res.ev[t]=[0,0];res.all[t]=[0,0];res.pers[t]=[0,0];});
for(let k=0;k<N;k++){
 const sp=10+rnd()*70,dir=rnd()*2*Math.PI,vx=sp*Math.sin(dir),vy=sp*Math.cos(dir),cells=mkCells();
 const A=render(cells,vx,vy,-DT,1),B=render(cells,vx,vy,0,1),ux=20+rnd()*120,uy=20+rnd()*120;
 const m=E.mergeMotion([E.estimateMotion(A,B,W,H,{dtMin:DT,kmX:KM,kmY:KM,win:[0,0,W,H]})]);
 const e=m||{vE:0,vN:0};
 if(m){res.vErr.push(Math.hypot(e.vE-vx,e.vN-vy));let da=Math.abs(Math.atan2(e.vE,e.vN)-dir)*180/Math.PI;da=da>180?360-da:da;if(sp>20)res.aErr.push(da);}
 const ps=E.nowcast(B,W,H,{ux:Math.round(ux),uy:Math.round(uy),kmX:KM,kmY:KM,vE:e.vE,vN:e.vN,leads:LEADS,r0:2,grow:.1});
 const p0=E.nowcast(B,W,H,{ux:Math.round(ux),uy:Math.round(uy),kmX:KM,kmY:KM,vE:0,vN:0,leads:LEADS,r0:2,grow:.1});
 LEADS.forEach((t,i)=>{const T=render(cells,vx,vy,t,0);
  const tr=E.nowcast(T,W,H,{ux:Math.round(ux),uy:Math.round(uy),kmX:KM,kmY:KM,vE:0,vN:0,leads:[0],r0:2.5,grow:0})[0].hit;
  const near=E.nowcast(B,W,H,{ux:Math.round(ux),uy:Math.round(uy),kmX:KM,kmY:KM,vE:0,vN:0,leads:[0],r0:50,grow:0})[0].hit||tr;
  const ok=(ps[i].p!=null&&ps[i].p>=.5)===tr,okp=(p0[i].p!=null&&p0[i].p>=.5)===tr;
  res.all[t][0]+=ok;res.all[t][1]++;res.pers[t][0]+=okp;res.pers[t][1]++;
  if(near){res.ev[t][0]+=ok;res.ev[t][1]++;}});}
const med=a=>a.slice().sort((x,y)=>x-y)[Math.floor(a.length/2)],pc=a=>(100*a[0]/a[1]).toFixed(1)+'% ('+a[1]+')';
console.log('cenários:',N,'| vetor estimado: erro mediano',med(res.vErr).toFixed(1),'km/h, erro de direção mediano',med(res.aErr).toFixed(1),'°');
LEADS.forEach(t=>console.log('+'+t+' min | acerto total',pc(res.all[t]),'| só dias com chuva por perto',pc(res.ev[t]),'| sem movimento (persistência)',pc(res.pers[t])));
let fail=0;const chk=(n,c)=>{console.log((c?'OK  ':'FALHA ')+n);if(!c)fail++;};
chk('erro mediano do vetor < 8 km/h',med(res.vErr)<8);chk('erro mediano de direção < 15°',med(res.aErr)<15);
chk('+30 min só com chuva por perto > persistência',res.ev[30][0]/res.ev[30][1]>res.pers[30][0]/res.pers[30][1]);
const tab={};for(let i=0;i<40;i++)E.addObs(tab,30,.7,i<20);
chk('calibração corrige 0,70 para ~0,5',Math.abs(E.calibrate(.7,30,tab)-.5)<.08);
const s=E.score([{p:.9,obs:1},{p:.1,obs:0},{p:.8,obs:0},{p:.2,obs:0}]);chk('placar: acerto 75%',Math.abs(s.acc-.75)<1e-9);
chk('mistura: radar domina no começo e modelo no fim',E.blend(1,0,0)>.99&&E.blend(1,0,150)<.2);
const stat=E.estimateMotion(new Float32Array(W*H),new Float32Array(W*H),W,H,{dtMin:10,kmX:2,kmY:2,win:[0,0,W,H]});chk('sem eco → sem vetor inventado',stat===null);
process.exit(fail?1:0);
