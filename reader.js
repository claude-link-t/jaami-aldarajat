'use strict';
/* Reads handwritten marks on the phone itself: no photo leaves the device.
   Reader.read({data,width,height}, {digits:'west'|'arab'}) -> {ink, items:[{v, sure, box:[x,y,w,h], text}]}  top to bottom, whole numbers only.
   A number that was crossed out and written again beside it, also in green, counts once: the new one. A cell with writing that gave no number has v null. */
const Reader=(()=>{
  let net=null;
  const SURE=.86; // below this a number is shown in yellow

  /* ---- the small network: three 3x3 convolutions with pooling, then two dense layers ---- */
  function init(buf){ // header: JSON length (u32), JSON {layers:[{n,shape,scale}]}, then int8 weights
    const dv=new DataView(buf),n=dv.getUint32(0,true),h=JSON.parse(new TextDecoder().decode(new Uint8Array(buf,4,n)));let o=4+n;
    net={};
    for(const l of h.layers){
      const size=l.shape.reduce((a,b)=>a*b,1),w=new Float32Array(size);
      if(l.type==='i8'){const q=new Int8Array(buf,o,size),row=size/l.shape[0];for(let i=0;i<size;i++)w[i]=q[i]*l.scale[i/row|0];o+=size}
      else{for(let i=0;i<size;i++)w[i]=dv.getFloat32(o+4*i,true);o+=4*size}
      net[l.n]={w,shape:l.shape};
    }
  }
  function conv(x,s,ci,k){ // same-size 3x3 convolution, ReLU, 2x2 max pooling
    const{w,shape:[co]}=net['c'+k],b=net['b'+k].w,p=s+2,pad=new Float32Array(ci*p*p),full=new Float32Array(s*s),t=s>>1,out=new Float32Array(co*t*t);
    for(let c=0;c<ci;c++)for(let y=0;y<s;y++)pad.set(x.subarray((c*s+y)*s,(c*s+y+1)*s),(c*p+y+1)*p+1);
    for(let o=0;o<co;o++){
      full.fill(b[o]);
      for(let c=0;c<ci;c++){
        const q=(o*ci+c)*9,a0=w[q],a1=w[q+1],a2=w[q+2],a3=w[q+3],a4=w[q+4],a5=w[q+5],a6=w[q+6],a7=w[q+7],a8=w[q+8],base=c*p*p;
        for(let y=0;y<s;y++){
          let i=base+y*p,j=i+p,l=j+p,f=y*s;
          for(let e=f+s;f<e;f++,i++,j++,l++)full[f]+=a0*pad[i]+a1*pad[i+1]+a2*pad[i+2]+a3*pad[j]+a4*pad[j+1]+a5*pad[j+2]+a6*pad[l]+a7*pad[l+1]+a8*pad[l+2];
        }
      }
      for(let y=0;y<t;y++)for(let v=0;v<t;v++){const i=(2*y*s)+2*v;out[(o*t+y)*t+v]=Math.max(0,full[i],full[i+1],full[i+s],full[i+s+1])}
    }
    return out;
  }
  function dense(x,k,relu){
    const{w,shape:[n,m]}=net['f'+k],b=net['g'+k].w,o=new Float32Array(n);
    for(let i=0;i<n;i++){let s=b[i];for(let j=0,q=i*m;j<m;j++)s+=w[q+j]*x[j];o[i]=relu&&s<0?0:s}
    return o;
  }
  const SETS={west:[0,1,2,3,4,5,6,7,8,9,20,21],arab:[11,12,13,14,15,16,17,18,19,20,21]};
  function classify(img,set){ // img: Float32Array 28*28, 0..1 -> {c, p, second}
    let x=conv(img,28,1,1);x=conv(x,14,net.c1.shape[0],2);x=conv(x,7,net.c2.shape[0],3);
    const z=dense(dense(x,1,true),2,false);let top=-1,sum=0,m=-Infinity;const K=SETS[set];
    for(const c of K)m=Math.max(m,z[c]);
    const p={};for(const c of K){p[c]=Math.exp(z[c]-m);sum+=p[c]}
    let a=-1,b=-1;for(const c of K){p[c]/=sum;if(a<0||p[c]>p[a]){b=a;a=c}else if(b<0||p[c]>p[b])b=c}
    return{c:a,p:p[a],c2:b,p2:p[b],all:p};
  }

  function turn(g,a,k){ // rotate by a and shear by k around the centre
    const o=new Float32Array(784),c=Math.cos(a),s=Math.sin(a);
    for(let y=0;y<28;y++)for(let x=0;x<28;x++){
      const u=x-13.5+k*(y-13.5),v=y-13.5,p=c*u+s*v+13.5,q=-s*u+c*v+13.5,i=Math.floor(p),j=Math.floor(q);if(i<0||j<0||i>26||j>26)continue;
      const f=p-i,e=q-j,t=j*28+i;o[y*28+x]=(g[t]*(1-f)+g[t+1]*f)*(1-e)+(g[t+28]*(1-f)+g[t+29]*f)*e;
    }
    return o;
  }
  function look(g,set){
    const R=[classify(g,set),classify(turn(g,.12,0),set),classify(turn(g,-.1,.12),set)],all={};let a=-1,b=-1;
    for(const c of SETS[set]){all[c]=(R[0].all[c]*2+R[1].all[c]+R[2].all[c])/4;if(a<0||all[c]>all[a]){b=a;a=c}else if(b<0||all[c]>all[b])b=c}
    return{c:a,p:all[a],c2:b,p2:all[b],all,same:R.every(q=>q.c===a)};
  }

  /* ---- ink ---- */
  function blur(src,w,h,r){ // box mean through an integral image
    const I=new Float64Array((w+1)*(h+1)),o=new Float32Array(w*h);
    for(let y=0;y<h;y++){let s=0;for(let x=0;x<w;x++){s+=src[y*w+x];I[(y+1)*(w+1)+x+1]=I[y*(w+1)+x+1]+s}}
    for(let y=0;y<h;y++){const a=Math.max(0,y-r),b=Math.min(h,y+r+1);for(let x=0;x<w;x++){const c=Math.max(0,x-r),d=Math.min(w,x+r+1);o[y*w+x]=(I[b*(w+1)+d]-I[a*(w+1)+d]-I[b*(w+1)+c]+I[a*(w+1)+c])/((b-a)*(d-c))}}
    return o;
  }
  /* paper brightness per channel: mean of the pixels that are not clearly darker than their surroundings */
  function paper(ch,w,h){
    const r=Math.max(12,Math.round(w/9)),m=blur(ch,w,h,r),n=new Float32Array(w*h),k=new Float32Array(w*h);
    for(let i=0;i<n.length;i++){const ok=ch[i]>m[i]*.94;k[i]=ok?1:0;n[i]=ok?ch[i]:0}
    const a=blur(n,w,h,r),b=blur(k,w,h,r),o=new Float32Array(w*h);for(let i=0;i<o.length;i++)o[i]=b[i]>.02?a[i]/b[i]:m[i];
    return o;
  }
  /* a finger on the sheet, or the desk beside it: large areas whose own colour is far warmer than the paper's */
  function skin(R,G,B,pr,pg,pb,w,h){
    const n=w*h,q=[];for(let i=0;i<n;i+=37)q.push(pr[i]/(pb[i]+1));q.sort((a,b)=>a-b);const k=q[q.length*.4|0],m=new Float32Array(n);let c=0;
    for(let i=0;i<n;i++){const v=R[i]/(B[i]+1)/k;if(v>1.2&&v<3.2&&G[i]>B[i]*.92&&R[i]>45){m[i]=1;c++}} // a red pen has as little green as blue or less, skin has more
    if(c<n*.004)return null;
    const e=Math.round(w*.06),f=blur(m,w,h,e),core=new Float32Array(n);let z=0;for(let i=0;i<n;i++)if(f[i]>.82){core[i]=1;z++} // no pen is that broad
    if(z<n*.0008)return null;
    const g=blur(core,w,h,e+Math.round(w*.012)),o=new Uint8Array(n);for(let i=0;i<n;i++)o[i]=g[i]>.004?1:0;
    return o;
  }
  function inks(im){
    const{data:d,width:w,height:h}=im,n=w*h,R=new Float32Array(n),G=new Float32Array(n),B=new Float32Array(n);
    for(let i=0;i<n;i++){R[i]=d[4*i];G[i]=d[4*i+1];B[i]=d[4*i+2]}
    const pr=paper(R,w,h),pg=paper(G,w,h),pb=paper(B,w,h),away=skin(R,G,B,pr,pg,pb,w,h),red=new Float32Array(n),blue=new Float32Array(n),green=new Float32Array(n),dark=new Float32Array(n),print=new Float32Array(n);
    for(let i=0;i<n;i++){
      if(away&&away[i])continue;
      const r=Math.min(1.15,R[i]/(pr[i]+1)),g=Math.min(1.15,G[i]/(pg[i]+1)),b=Math.min(1.15,B[i]/(pb[i]+1));
      red[i]=Math.max(0,r-Math.max(g,b));   // red pen: red stays, green and blue drop
      blue[i]=Math.max(0,b-r);              // blue pen: blue stays, red drops
      dark[i]=Math.max(0,1-Math.max(r,g,b)*.5-(r+g+b)/6);
      if(Math.max(r,g,b)-Math.min(r,g,b)<.2)print[i]=dark[i]; // printed lines have no colour of their own
      if(g>r){ // green pen: red drops most, blue not less than green; the greenish edge of a black line does not count
        const c=(g-r)/(1.02-r),k=Math.min(1,Math.max(0,(c-.14)/.16))*Math.min(1,Math.max(0,(g-b+.1)/.08));green[i]=(1.02-r)*k;if(k>.3)print[i]=0;if(k>.1)blue[i]=0} // its colour only says that it is green; how strong it is, the red channel shows more sharply
    }
    return{red,blue,green,dark,print,w,h,pr,pb,away};
  }
  function level(a,part=.0012){ // strength of a pen: its strongest pixels, and how many there are
    const H=new Uint32Array(256);for(let i=0;i<a.length;i++)H[Math.min(255,a[i]*255|0)]++;
    let c=0,q=255;const want=Math.max(25,a.length*part);while(q>0&&c<want)c+=H[q--];return q/255;
  }
  /* ---- connected pieces ---- */
  function pieces(a,w,h,lo,hi){
    const id=new Int32Array(w*h),st=new Int32Array(w*h),out=[];let k=0;
    for(let s=0;s<a.length;s++){
      if(id[s]||a[s]<=lo)continue;k++;let n=0,x0=w,x1=0,y0=h,y1=0,area=0,max=0;st[n++]=s;id[s]=k;
      while(n){const i=st[--n],x=i%w,y=(i-x)/w;area++;if(a[i]>max)max=a[i];if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y;
        for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){const u=x+dx,v=y+dy;if(u<0||v<0||u>=w||v>=h)continue;const j=v*w+u;if(!id[j]&&a[j]>lo){id[j]=k;st[n++]=j}}}
      if(max>hi)out.push({ids:[k],x0,x1,y0,y1,area});
    }
    return{id,list:out};
  }
  /* the printed table is one big connected piece: take its long straight runs away and see what writing is left */
  function offTable(a,w,h,lo,hi){
    const P=pieces(a,w,h,lo,hi),grid=new Set(P.list.filter(p=>p.x1-p.x0>w*.45||p.y1-p.y0>h*.4).map(p=>p.ids[0]));if(!grid.size)return a;
    const o=Float32Array.from(a),on=i=>grid.has(P.id[i]),kill=new Uint8Array(w*h);
    const run=(n,m,at,L)=>{for(let k=0;k<n;k++)for(let i=0;i<m;){if(!on(at(k,i))){i++;continue}let j=i;while(j<m&&on(at(k,j)))j++;if(j-i>=L)for(let q=i;q<j;q++)kill[at(k,q)]=1;i=j}};
    run(h,w,(y,x)=>y*w+x,Math.round(w*.13));run(w,h,(x,y)=>y*w+x,Math.round(w*.21));
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){const i=y*w+x;if(!on(i))continue;let k=0;for(let d=-3;d<=3&&!k;d++){const v=y+d,u=x+d;if(v>=0&&v<h&&kill[v*w+x]||u>=0&&u<w&&kill[y*w+u])k=1}if(k)o[i]=0}
    return o;
  }
  const W=p=>p.x1-p.x0+1,Hh=p=>p.y1-p.y0+1;
  const join=(p,q)=>({ids:[...p.ids,...q.ids],x0:Math.min(p.x0,q.x0),x1:Math.max(p.x1,q.x1),y0:Math.min(p.y0,q.y0),y1:Math.max(p.y1,q.y1),area:p.area+q.area,dot:p.dot||q.dot,...(p.n?{n:p.n+q.n,g:p.g+q.g,e:p.e+q.e,cx:(p.cx*p.n+q.cx*q.n)/(p.n+q.n),cy:(p.cy*p.n+q.cy*q.n)/(p.n+q.n),row:(p.n>=q.n?p:q).row,touch:p.touch||q.touch,two:p.two||q.two}:{})});

  /* Lines drawn by hand between the numbers, in the same ink: find long, thin, nearly level strokes and take them away,
     also where a digit stands on one. A stroke that belongs to a digit (the foot of a 2) starts at the digit, so it stays. */
  function offRules(a,w,h,lo,printed,hi){
    const o=Float32Array.from(a),rules=[];
    const cols=()=>{const C=[];for(let x=0;x<w;x++){const R=[];for(let y=0;y<h;){if(o[y*w+x]<=lo){y++;continue}let e=y;while(e<h&&o[e*w+x]>lo)e++;R.push([y,e-1]);y=e}C.push(R)}return C};
    let C=cols();
    // pen width: the shorter of the two runs through each ink pixel, middle value
    const N=[];for(let y=0;y<h;y++)for(let x=0;x<w;){if(o[y*w+x]<=lo){x++;continue}let e=x,k=0;while(e<w&&o[y*w+e]>lo){if(o[y*w+e]>k)k=o[y*w+e];e++}if(k<hi){x=e;continue}const m=(x+e)>>1,v=C[m].find(q=>q[0]<=y&&q[1]>=y);N.push(Math.min(e-x,v?v[1]-v[0]+1:99));x=e}
    if(N.length<20)return{a:o,rules,T:3};
    N.sort((x,y)=>x-y);const T=Math.max(2,N[N.length>>1]);if(printed)return{a:o,rules,T};const thin=T*2.4,least=w*.17,skip=new Set;
    for(let turn=0;turn<40;turn++){
      let best={n:0};
      for(let k=-14;k<=14;k++){ // vote for level strokes, allowing a tilt
        const m=k*.01,V=new Uint16Array(h+w),seen=new Int16Array(h+w).fill(-1),z=w*.15|0;
        for(let x=0;x<w;x++)for(const[p,q]of C[x]){if(q-p+1>thin)continue;const c=Math.round((p+q)/2-m*x)+z;for(let d=-1;d<=1;d++)if(c+d>=0&&c+d<V.length&&seen[c+d]!==x){seen[c+d]=x;V[c+d]++}}
        for(let c=0;c<V.length;c++)if(V[c]>best.n&&!skip.has(k+':'+c))best={n:V[c],k,m,c:c-z,id:k+':'+c};
      }
      if(best.n<least)break;
      // follow it, bridging the places where a digit is in the way
      const at=[];let y0=null;
      for(let x=0;x<w;x++){const y=best.m*x+best.c;let g=null;for(const q of C[x]){if(q[0]-T*1.2>y||q[1]+T*1.2<y)continue;const thick=q[1]-q[0]+1>thin,d=Math.abs((q[0]+q[1])/2-y);if(!g||(!thick&&g.thick)||(thick===g.thick&&d<g.d))g={q,thick,d}}at.push(g)}
      let xa=-1,xb=-1,s=-1,last=-1,len=0;
      for(let x=0;x<=w;x++){const ok=x<w&&at[x];if(ok){if(s<0)s=x;last=x}if(s>=0&&(x===w||x-last>T*3)){if(last-s>len){len=last-s;xa=s;xb=last}s=-1}}
      while(xa<xb&&at[xa]?.thick)xa++;while(xb>xa&&at[xb]?.thick)xb--;len=xb-xa+1;
      let used=0,near=0;for(let x=xa;x<=xb;x++)if(at[x]&&!at[x].thick){used++;if(at[x].d<Math.max(1.5,T*.4))near++}
      // a short one must be straight: the word for zero and a flat ring are not lines
      if(len<least||used<len*.45||(len<w*.42&&near<used*.86)){skip.add(best.id);for(let d=-2;d<=2;d++)skip.add(best.k+':'+(best.c+(w*.15|0)+d));continue}
      // the line's own width: where the ink is wider, something else touches it (the foot of a 1, a second line)
      const tl=[];for(let x=xa;x<=xb;x++)if(at[x]&&!at[x].thick)tl.push(at[x].q[1]-at[x].q[0]+1);tl.sort((x,y)=>x-y);const own1=tl[tl.length>>1]||T;
      for(let x=xa;x<=xb;x++)if(at[x]&&at[x].q[1]-at[x].q[0]+1>Math.max(own1*1.5,own1+2))at[x].thick=true;
      // the line without its digits
      const cut=[],mid=x=>{let u=x,v=x;while(u>xa&&(!at[u]||at[u].thick))u--;while(v<xb&&(!at[v]||at[v].thick))v++;const f=i=>at[i]&&!at[i].thick?(at[i].q[0]+at[i].q[1])/2:best.m*i+best.c;return u===v?f(u):f(u)+(f(v)-f(u))*(x-u)/(v-u||1)};
      for(let x=xa;x<=xb;x++){const g=at[x];if(!g)continue;let[p,q]=g.q;const y=mid(x);
        if(g.thick){const up=y-p,dn=q-y;p=up>own1*1.1?Math.round(y-own1*.62):p;q=dn>own1*1.1?Math.round(y+own1*.62):q}
        for(let v=p;v<=q;v++){const i=v*w+x;cut.push([i,o[i]]);o[i]=0}}
      // whose stroke is it? a separator has nothing joined to it, or passes under a digit; a digit's own stroke has the digit at its end
      const P=pieces(o,w,h,lo,lo),touch=new Map;
      for(const[i]of cut)for(const d of[-w,w,-2*w,2*w]){const k=P.id[i+d];if(k){const x=i%w,t=touch.get(k);if(t){if(x<t[0])t[0]=x;if(x>t[1])t[1]=x}else touch.set(k,[x,x])}}
      let own=false;const xm=(xa+xb)/2,twin=rules.some(u=>u.xa<xb&&u.xb>xa&&Math.abs(u.m*xm+u.c-best.m*xm-best.c)<T*3.2); // a line gone over twice
      if(!twin)for(const p of P.list){const t=touch.get(p.ids[0]),n=p.y1-p.y0+1;if(!t||n<T*2.6)continue;
        const both=xa<p.x0-n*.14&&xb>p.x1+n*.14,atEnd=t[0]-xa<n*.3||xb-t[1]<n*.3;if(!both&&atEnd&&len<n*3.8)own=true}
      if(own){for(const[i,v]of cut)o[i]=v;for(let d=-3;d<=3;d++)for(let k=-14;k<=14;k++)skip.add(k+':'+(Math.round(best.c+(best.m-k*.01)*(xa+xb)/2)+(w*.15|0)+d));continue}
      rules.push({m:best.m,c:best.c,xa,xb});C=cols();
    }
    return{a:o,rules,T};
  }

  /* a group of pieces -> the 28x28 picture the network was trained on */
  function shape(P,a,w,p,from=p.x0,to=p.x1){
    const ids=new Set(p.ids);let x0=1e9,x1=-1,y0=1e9,y1=-1,peak=0;
    for(let y=p.y0;y<=p.y1;y++)for(let x=from;x<=to;x++){const i=y*w+x;if(ids.has(P.id[i])){if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y;if(a[i]>peak)peak=a[i]}}
    if(x1<0)return null;
    const bw=x1-x0+1,bh=y1-y0+1,k=20/Math.max(bw,bh),nw=Math.max(1,Math.round(bw*k)),nh=Math.max(1,Math.round(bh*k)),s=new Float32Array(nw*nh);
    const get=(x,y)=>{const i=y*w+x;return ids.has(P.id[i])?Math.min(1,a[i]/(peak*.8)):0};
    for(let v=0;v<nh;v++)for(let u=0;u<nw;u++){ // area average (or bilinear when enlarging)
      const ax=x0+u*bw/nw,bx=x0+(u+1)*bw/nw,ay=y0+v*bh/nh,by=y0+(v+1)*bh/nh;let t=0,z=0;
      for(let y=Math.floor(ay);y<by-1e-6;y++)for(let x=Math.floor(ax);x<bx-1e-6;x++){const c=(Math.min(bx,x+1)-Math.max(ax,x))*(Math.min(by,y+1)-Math.max(ay,y));t+=c*get(Math.min(x,x1),Math.min(y,y1));z+=c}
      s[v*nw+u]=t/z;
    }
    let t=0,cx=0,cy=0,m=0;for(let v=0;v<nh;v++)for(let u=0;u<nw;u++){const q=s[v*nw+u];t+=q;cx+=q*u;cy+=q*v;if(q>m)m=q}
    const ox=Math.min(28-nw,Math.max(0,Math.round(13.5-cx/t))),oy=Math.min(28-nh,Math.max(0,Math.round(13.5-cy/t))),o=new Float32Array(784);
    for(let v=0;v<nh;v++)for(let u=0;u<nw;u++)o[(v+oy)*28+u+ox]=s[v*nw+u]/m;
    return o;
  }

  /* A long level stroke (the foot of a 2 or 3, the bar of a 7, the roof of a 5) shrinks the digit itself: keep only its beginning.
     On the left only a foot may be shortened, because the roof of a 7 starts there. */
  function tail(P,w,p){
    const ids=new Set(p.ids),n=W(p),h=Hh(p);if(n<h)return[p.x0,p.x1];
    const cut=(from,d)=>{
      let e=from,mid=null;const stop=from-d*(n-h*.5);
      for(let x=from;d>0?x>stop:x<stop;x-=d){let a=-1,b=-1;for(let y=p.y0;y<=p.y1;y++)if(ids.has(P.id[y*w+x])){if(a<0)a=y;b=y}
        if(a<0)continue;const c=(a+b)/2;if(b-a>h*.26||(d<0&&c<p.y0+h*.6)||(mid!=null&&Math.abs(c-mid)>h*.24))break;mid??=c;e=x}
      return Math.abs(from-e)>h*.3?e+d*Math.round(h*.14):from;
    };
    return[Math.max(p.x0,cut(p.x0,-1)),Math.min(p.x1,cut(p.x1,1))];
  }
  /* one digit, a word, or two digits written as one stroke */
  function name(P,a,w,p,set,T,whole){ // whole: do not try to cut it in two
    const ink=(x0,x1)=>{const ids=new Set(p.ids);let n=0;for(let y=p.y0;y<=p.y1;y++)for(let x=x0;x<=x1;x++)if(ids.has(P.id[y*w+x]))n++;return n/T/Hh(p)}; // length of the pen's way, in heights of the digit
    const[start,end]=tail(P,w,p),g=shape(P,a,w,p,start,end);if(!g)return null;
    const dense=()=>{const n=ink(p.x0,p.x1);return n>2.8&&n*T/W(p)>.42}; // too much ink for a word: a crossing-out
    let r=look(g,set);if(r.c===20&&dense())r={...r,c:21,p:Math.max(r.p,r.all[21]||0)};const ratio=(end-start+1)/Hh(p);
    if(start>p.x0||end<p.x1){ // with and without its long stroke it must be the same digit
      const z=look(shape(P,a,w,p),set);
      if(z.c===20&&z.p>(r.p<.6?.22:.4)&&!dense())return[{word:0,p:z.p,x0:p.x0,x1:p.x1}];
      if(z.c!==r.c&&z.c<20&&(r.c>=20||z.p>r.p))r={...z,p:Math.min(z.p,.8)};else if(z.c!==r.c&&z.p>.6)r.p=Math.min(r.p,.8);
    }
    if(r.c<20&&r.p>.55&&ratio<(r.p>.8?2.2:1.6))return[{d:r.c%10,p:r.same?r.p:r.p*.9,x0:p.x0,x1:p.x1,alt:r.c2<20?r.c2%10:r.c2===20?0:null}];
    if(r.c===20&&ratio>.8)return[{word:0,p:r.p,x0:p.x0,x1:p.x1}];
    if(ratio>.75&&!whole){ // try to cut it in two where the ink is thinnest; such a reading always asks for a look
      const ids=new Set(p.ids),n=W(p),col=new Float32Array(n);for(let x=0;x<n;x++)for(let y=p.y0;y<=p.y1;y++)if(ids.has(P.id[y*w+p.x0+x]))col[x]++;
      let best=null,struck=null;
      for(let x=Math.round(n*.22);x<=n*.78;x+=Math.max(1,Math.round(n/40))){
        if(col[x]>Hh(p)*.4)continue;const A=shape(P,a,w,p,p.x0,p.x0+x),B=shape(P,a,w,p,p.x0+x+1,p.x1);if(!A||!B)continue;
        const q=classify(A,set),z=classify(B,set);
        if((q.c===21)!==(z.c===21)&&(q.c<20||z.c<20)&&ink(...(q.c<20?[p.x0+x+1,p.x1]:[p.x0,p.x0+x]))>2.6){ // a digit that touches a crossed-out one
          const[u,v,x0,x1]=q.c<20?[q,z,p.x0,p.x0+x]:[z,q,p.x0+x+1,p.x1],far=ink(...(q.c<20?[p.x0+x+1,p.x1]:[p.x0,p.x0+x])),s=u.p*(far>3.4?1:v.p);if(!struck||s>struck.s)struck={s,v:[{d:u.c%10,p:u.p,x0,x1,beside:true}]};continue}
        if(q.c>=20||z.c>=20)continue;const s=Math.min(q.p,z.p);
        if(!best||s>best.s)best={s,v:[{d:q.c%10,p:q.p,x0:p.x0,x1:p.x0+x},{d:z.c%10,p:z.p,x0:p.x0+x+1,x1:p.x1}]};
      }
      if(struck&&struck.s>.7&&struck.s>(best?.s||0))return struck.v;
      if(best&&best.s>.8)return best.v.map(v=>({...v,p:Math.min(v.p,.85)}));
    }
    if(r.c<20)return[{d:r.c%10,p:r.p*.6,x0:p.x0,x1:p.x1,alt:r.c2<20?r.c2%10:r.c2===20?0:null}];
    let c=-1;for(const k of SETS[set])if(k<20&&(c<0||r.all[k]>r.all[c]))c=k; // neither a digit nor "zero": the best digit is only a guess
    return[{bad:true,junk:r.c===21?r.p:0,d:c%10,p:0,x0:p.x0,x1:p.x1}];
  }

  /* The printed rows of the table. The student's total stands in the last row, which is taller than the others: it is not a mark. */
  function hlines(dark,w,h,run){
    const m=new Uint8Array(w*h),L=run||Math.max(18,w*.075|0),lo=Math.max(.2,level(dark)*.5);
    for(let y=0;y<h;y++)for(let x=0;x<w;){if(dark[y*w+x]<=lo){x++;continue}let e=x,gap=0,q=x;while(e<w&&gap<3){if(dark[y*w+e]>lo){gap=0;q=e+1}else gap++;e++}if(q-x>=L)m.fill(1,y*w+x,y*w+q);x=e}
    return m;
  }
  function printedLines(print,w,h,run,part=.8,thick=h*.012){ // every line that crosses most of the frame, as its height at each column
    const m=hlines(print,w,h,run),out=[];
    for(const f of[.5,.25,.75,.08,.92]){const x=f*w|0;
      for(let y=0;y<h;y++){if(!m[y*w+x])continue;let e=y;while(e<h&&m[e*w+x])e++;const c=(y+e-1)/2;y=e;
        if(out.some(l=>Math.abs(l[x]-c)<5))continue;
        const l=new Float32Array(w);let k=0;
        for(const d of[-1,1]){let q=c,t=0,miss=0;for(let u=x+(d>0?1:0);u>=0&&u<w;u+=d){let hit=false;
          for(const e of[0,-1,1,-2,2,-3,3]){const v=Math.round(q+t)+e;if(v>=0&&v<h&&m[v*w+u]){let a=v,b=v;while(a>0&&m[(a-1)*w+u])a--;while(b<h-1&&m[(b+1)*w+u])b++;
            if(b-a<thick){const n=(a+b)/2;t+=((n-q)-t)*.06;q=n;hit=true}break}}
          if(hit){k++;miss=0}else{q+=t;miss++}
          l[u]=q}}
        if(k>w*part)out.push(l)}}
    return out.sort((a,b)=>a[w>>1]-b[w>>1]);
  }
  function row(m,w,h,b){ // the lines above and below a number, looked for on both sides of it
    const[x,y,bw,bh]=b,at=[];
    for(const[u,v]of[[Math.max(0,x-w*.2|0),x-3],[x+bw+3,Math.min(w,x+bw+w*.2|0)]]){
      const n=v-u;if(n<w*.05)continue;const c=y+bh/2|0,R=[];
      for(const d of[-1,1]){let hit=null;for(let j=c;j>=0&&j<h;j+=d){let k=0;for(const e of[-2,-1,0,1,2]){const z=(j+e);if(z<0||z>=h)continue;let t=0;for(let i=u;i<v;i++)t+=m[z*w+i];k=Math.max(k,t)}if(k>=n*.6){hit=j;break}}R.push(hit)}
      at.push(R);
    }
    const f=i=>{const q=at.map(a=>a[i]).filter(v=>v!=null);return q.length?q.reduce((a,b)=>a+b,0)/q.length:null};
    return[f(0),f(1)];
  }
  function reach(m,w,h,x,y){ // how much of the width a line covers, following its tilt: printed lines cross the frame, hand-drawn ones do not
    let c=0;for(const d of[-1,1]){let q=y,miss=0;for(let u=x+(d>0?1:0);u>=0&&u<w;u+=d){let hit=0;for(const e of[0,-1,1,-2,2,-3,3]){const v=Math.round(q)+e;if(v>=0&&v<h&&m[v*w+u]){q+=e*.34;hit=1;break}}if(hit){c++;miss=0}else if(++miss>w*.12)break}}
    return c/w;
  }
  function total(items,dark,w,h,drawn,under,H0){ // under.ok: the row below the last mark is the total's
    if(items.length<3)return-1;
    // A last number of two digits that agrees with the sum of the others is the total; numbers that asked for a look leave room.
    // Below it only bits of it may follow, where its strokes run on into the next row.
    const bitOf=i=>!i.sure||i.v===1;
    for(let n=items.length-1;n>=4&&n>=items.length-3;n--){
      const t=items[n],up=items.slice(0,n),rest=items.slice(n+1),small=up.every(i=>i.v<10||!i.sure);if(t.v==null)continue;
      const s=up.reduce((a,i)=>a+(i.v||0),0),low=up.reduce((a,i)=>a+(i.sure?i.v:0),0),u=up.filter(i=>!i.sure).length,near=Math.max(3,low*.12);
      if(t.v>=10&&!t.bad&&(t.v===s||(n>=8&&small&&rest.every(bitOf)&&t.v>=low-near&&t.v<=low+9*u+near))){if(t.v===s)t.sure=true;return n} // read on its own and equal to the sum: no doubt is left
      // written so that it cannot be read, but plainly wider than one digit: still no mark
      if(n>=8&&small&&!t.sure&&!t.word&&rest.every(bitOf)&&t.box[2]>H0*1.35&&(t.text.length>1||t.bad||t.box[3]>H0*1.3)){t.sure=false;t.v=null;t.text='؟';return n}
    }
    if(!drawn){ // rows of a printed table are all alike, and only what stands below them may be a total
      const m=hlines(dark,w,h),R=items.map(i=>row(m,w,h,i.box)),H=R.map(([a,b])=>a!=null&&b!=null?b-a:null),all=H.filter(v=>v!=null).sort((a,b)=>a-b);
      const wide=R.map(([a],i)=>a==null?0:reach(m,w,h,Math.max(2,items[i].box[0]-8),Math.round(a))).sort((a,b)=>a-b);
      if(all.length>=3&&all.length>=items.length*.6&&wide[wide.length>>1]>.78){
        const mid=all[(all.length-1)>>1],tall=k=>R[k][0]!=null&&(R[k][1]!=null?R[k][1]-R[k][0]>mid*1.42:h-R[k][0]>mid*1.28&&items[k].box[1]+items[k].box[3]/2-R[k][0]>mid*.74); // where the lower line is hidden, by a finger or by the edge, a number that stands where an ordinary row would hold it is a mark
        let e=items.length;while(e>3&&items[e-1].bad&&!tall(e-1))e--; // unreadable bits below the total
        if(!tall(e-1))e=items.length;
        let i=e;while(i>0&&tall(i-1))i--;
        const up=H.slice(0,i).filter(v=>v!=null);
        const even=up.length>=i*.6&&up.filter(v=>v>mid*.75&&v<mid*1.3).length>=up.length*.8;
        if(i<e&&e-i<=3&&i>=2&&even){const t=items[i];if(e-i===1&&t.v!=null&&!t.bad&&t.p>.7&&t.v===items.slice(0,i).reduce((a,q)=>a+(q.v||0),0))t.sure=true;return i}
        const b=R[items.length-1][1];if(even&&b!=null){const x=items[items.length-1].box,c=[x[0],b+5,x[2],2],n=row(m,w,h,c)[1];if((n!=null?n-b>mid*1.42:h-b>mid*1.28))under.ok=true}
      }
    }
    return-1;
  }

  /* A pen presses unevenly: where the strongest ink nearby is faint, faint strokes count for more. Bare paper stays far below the limit. */
  function even(a,w,h,s){
    const B=24,cw=Math.ceil(w/B),ch=Math.ceil(h/B),m=new Float32Array(cw*ch),d=new Float32Array(cw*ch),o=new Float32Array(w*h);
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){const k=(y/B|0)*cw+(x/B|0),v=a[y*w+x];if(v>m[k])m[k]=v}
    for(let y=0;y<ch;y++)for(let x=0;x<cw;x++){let v=0;for(let j=Math.max(0,y-1);j<=Math.min(ch-1,y+1);j++)for(let i=Math.max(0,x-1);i<=Math.min(cw-1,x+1);i++)v=Math.max(v,m[j*cw+i]);d[y*cw+x]=.8*s/Math.min(.8*s,Math.max(.3*s,v))}
    for(let y=0;y<h;y++){const fy=Math.min(ch-1,Math.max(0,(y+.5)/B-.5)),y0=fy|0,y1=Math.min(ch-1,y0+1),ty=fy-y0;
      for(let x=0;x<w;x++){const v=a[y*w+x];if(v<.12*s){o[y*w+x]=v;continue}const fx=Math.min(cw-1,Math.max(0,(x+.5)/B-.5)),x0=fx|0,x1=Math.min(cw-1,x0+1),tx=fx-x0;
        o[y*w+x]=v*((d[y0*cw+x0]*(1-tx)+d[y0*cw+x1]*tx)*(1-ty)+(d[y1*cw+x0]*(1-tx)+d[y1*cw+x1]*tx)*ty)}}
    return o;
  }

  function read(im,{digits='west',debug}={}){
    const{red,blue,green,dark,print,w,h,pr,pb,away}=inks(im),lr=level(red),lb=level(blue),ld=level(dark),lg=level(green,.0004),G2=lg>.24;
    let a,ink,raw=null;
    if(lr>.16&&lr>=lb*.8){a=red;ink='red'}else if(lb>.13&&!(G2&&lb<lg*.3)){a=blue;ink='blue'}else if(G2){a=green;ink='green'}else if(ld>.22){a=dark;ink='dark'}else return{ink:'none',items:[]};
    const s=ink==='red'?lr:ink==='blue'?lb:ink==='green'?lg:ld,main=a;
    if(G2&&(ink==='red'||ink==='blue')){a=Float32Array.from(a);const k=s/lg;for(let i=0;i<a.length;i++)if(green[i]*k>a[i])a[i]=green[i]*k} // corrections in green stand in the same column
    const table=printedLines(print,w,h),printed=table.length>=4,gaps=table.slice(1).map((l,i)=>l[w>>1]-table[i][w>>1]).sort((x,y)=>x-y),rowH=gaps[gaps.length>>1]||0,at=(x,y)=>{let n=0;for(const l of table)if(l[x]<y)n++;return n};
    const lo=s*(ink==='dark'?.34:.27),hi=s*.42;
    if(ink==='dark')a=offTable(a,w,h,lo,hi);else{raw=a;a=even(a,w,h,s)}
    const rule=offRules(a,w,h,lo,printed,hi);a=rule.a;
    const P=pieces(a,w,h,lo,hi);let L=P.list.filter(p=>p.area>=6),T=rule.T;
    if(printed){ // the pen's width, measured on the writing itself and not on specks
      const big=new Set(L.filter(p=>Math.max(W(p),Hh(p))>h*.018).flatMap(p=>p.ids)),N=[];
      for(let y=0;y<h;y+=2)for(let x=0;x<w;){const k=P.id[y*w+x];if(!k||!big.has(k)){x++;continue}let e=x;while(e<w&&P.id[y*w+e]===k)e++;const m=(x+e)>>1;let t=y,b=y;while(t>0&&P.id[(t-1)*w+m]===k)t--;while(b<h-1&&P.id[(b+1)*w+m]===k)b++;N.push(Math.min(e-x,b-t+1));x=e}
      if(N.length>20){N.sort((x,y)=>x-y);T=Math.max(2,N[N.length>>1])}
    }
    // crumbs of a removed line
    if(rule.rules.length)L=L.filter(p=>!(Hh(p)<=T*2.4&&rule.rules.some(u=>{const x=(p.x0+p.x1)/2;return x>u.xa-T*3&&x<u.xb+T*3&&Math.abs((p.y0+p.y1)/2-(u.m*x+u.c))<T*3.2})));
    // writing that runs out of the frame belongs to the neighbouring column
    // (but the long bar of a 7 may reach the edge: what counts is where the bulk of the stroke is)
    const mass=new Map;for(let i=0;i<a.length;i++){const k=P.id[i];if(!k)continue;let t=mass.get(k);if(!t)mass.set(k,t={x:0,y:0,n:0,e:0,g:0,k:0});const x=i%w;t.x+=x;t.y+=(i-x)/w;t.n++;if(raw&&raw[i]>t.k)t.k=raw[i];if(x<=1||x>=w-2)t.e++;if(G2&&(ink==='green'||green[i]*s/lg>main[i]))t.g++}
    if(raw)L=L.filter(p=>p.ids.some(k=>mass.get(k).k>s*.22)); // coloured edges of black print, not ink
    for(const p of L){const t=p.ids.reduce((o,k)=>{const q=mass.get(k);o.x+=q.x;o.y+=q.y;o.n+=q.n;o.e+=q.e;o.g+=q.g;return o},{x:0,y:0,n:0,e:0,g:0});p.cx=t.x/t.n;p.cy=t.y/t.n;p.n=t.n;p.e=t.e;p.g=t.g;p.row=printed?at(Math.round(p.cx),p.cy):0}
    // the printed sides of the column: writing in the columns beside it is not a mark
    if(printed){
      const t=new Float32Array(w*h);for(let y=0;y<h;y++)for(let x=0;x<w;x++)t[x*h+y]=print[y*w+x];
      const V=printedLines(t,h,w,Math.max(24,rowH*.7|0),.5,T+9);
      if(V.length){const col=p=>{let n=0;for(const v of V)if(v[Math.min(h-1,Math.round(p.cy))]<p.cx)n++;return n},sum={};for(const p of L){p.col=col(p);sum[p.col]=(sum[p.col]||0)+p.n}
        const c=+Object.entries(sum).sort((x,y)=>y[1]-x[1])[0]?.[0];L=L.filter(p=>p.col===c)}
    }
    // a stroke that crosses a printed line is broken there: a short end beyond the line belongs to the writing it continues
    if(printed){
      const ink_=a;
      const ends=(p,low)=>{const ids=new Set(p.ids),y=low?p.y1:p.y0;let a=1e9,b=-1;for(let j=0;j<3;j++){const v=y+(low?-j:j);for(let x=p.x0;x<=p.x1;x++)if(ids.has(P.id[v*w+x])){if(x<a)a=x;if(x>b)b=x}}return[a,b]};
      for(let again=true;again;){again=false;
        for(let i=0;i<L.length&&!again;i++)for(let j=0;j<L.length;j++){const p=L[i],q=L[j];if(i===j||q.y0<=p.y1-3||Math.abs(p.g/p.n-q.g/q.n)>.5||q.y0-p.y1>T+6||q.y1-p.y0>rowH*2.3)continue;const whole=Math.min(Hh(p),Hh(q))>rowH*.5;if(whole&&q.touch)continue;
          const m=(p.x0+p.x1+q.x0+q.x1)/4|0,y=(p.y1+q.y0)/2;if(!table.some(l=>{const v=l[Math.min(w-1,m)];return v-p.y1<T*.5+4&&q.y0-v<T*.5+4&&Math.abs(v-y)<T+4}))continue;
          const[a,b]=ends(p,true),[c,d]=ends(q,false);if(Math.max(a,c)-Math.min(b,d)>T+3)continue;
          if(whole){q.touch=true;continue} // two whole digits that meet at the line: the end of the upper one may be stuck to the lower one
          const u=Hh(p)<Hh(q)?p:q,z=Hh(u)>rowH*.3&&look(shape(P,ink_,w,u),digits);if(z&&z.c<20&&z.c%10!==1&&z.p>.85)continue; // a small whole digit of its own
          L[i]=join(p,q);L.splice(j,1);again=true;break}
      }
    }
    const side=p=>(p.x0<=1||p.x1>=w-2)&&!(printed&&p.e<=T*5&&Math.min(p.cx,w-p.cx)>w*.22&&!(p.x0<=1&&p.x1>=w-2)),end=p=>p.y0<=1||p.y1>=h-2,cuts=L.filter(p=>end(p)&&!side(p)&&Hh(p)>h*.012),cut=cuts.length>0,cutTop=cuts.some(p=>p.y0<=1);
    L=L.filter(p=>!side(p)&&!end(p));
    if(!L.length)return{ink,items:[]};
    const tall=L.map(Hh).filter(v=>v>h*.02).sort((x,y)=>x-y),H=tall.length?tall[Math.floor(tall.length*.6)]:0;
    if(H<9)return{ink,items:[],small:true};
    L=L.filter(p=>Math.max(W(p),Hh(p))>H*.1&&p.area>H*H*.006);
    // a dry pen leaves a stroke in bits, one under the other: put them back together
    for(let again=true;again;){again=false;
      for(let i=0;i<L.length&&!again;i++)for(let j=i+1;j<L.length;j++){const p=L[i],q=L[j];if(Math.min(Hh(p),Hh(q))>H*.34)continue;
        const o=Math.min(p.x1,q.x1)-Math.max(p.x0,q.x0)+1,gap=Math.max(p.y0,q.y0)-Math.min(p.y1,q.y1);
        if(o>=-H*.06&&gap<H*.2&&Math.max(p.y1,q.y1)-Math.min(p.y0,q.y0)<H*1.25&&Math.max(W(p),W(q))<H*.4){L[i]=join(p,q);L.splice(j,1);again=true;break}}
    }
    for(const p of L)p.dot=Math.max(W(p),Hh(p))<H*.34;
    // pieces -> lines of writing: join what overlaps in height
    const dots=L.filter(p=>p.dot);let lines=L.filter(p=>!p.dot).map(p=>({...p,parts:[p]}));
    const same=(l,p)=>{if(printed){const k=p.parts[0].row;if(l.parts[0].row!==k)return false;if(k>0&&k<table.length&&table[k][w>>1]-table[k-1][w>>1]<rowH*1.4)return true}const o=Math.min(l.y1,p.y1)-Math.max(l.y0,p.y0)+1,gap=Math.max(l.x0,p.x0)-Math.min(l.x1,p.x1),m=Math.min(Hh(l),Hh(p));
      return(o>.45*m&&gap<H*(printed?6:1.6))||(o>-H*.22&&m<H*.45&&gap<H*.15)};
    for(let again=true;again;){again=false;
      for(let i=0;i<lines.length&&!again;i++)for(let j=i+1;j<lines.length;j++)if(same(lines[i],lines[j])){const p=lines[i],q=lines[j];lines[i]={...join(p,q),parts:[...p.parts,...q.parts]};lines.splice(j,1);again=true;break}
    }
    const items=[],struck=[];
    for(const l of lines.sort((x,y)=>(x.y0+x.y1)-(y.y0+y.y1))){
      // pieces that sit above each other are strokes of the same digit (the bar of a 5, an open 4)
      let G=[];for(const p of l.parts.sort((x,y)=>x.x0-y.x0)){const q=G[G.length-1];
        if(q){const o=Math.min(q.x1,p.x1)-Math.max(q.x0,p.x0)+1,m=Math.min(W(q),W(p));
          if(o>.35*m||(G2&&o>.25*m&&((q.g/q.n>.5)!==(p.g/p.n>.5)||q.two)&&(q.two=true))||(Math.min(Hh(q),Hh(p))<H*.5&&p.x0-q.x1<H*.12)){G[G.length-1]=join(q,p);continue}}
        G.push(p)}
      // a solid spot to the right of a digit is the zero of ١٠ and ٢٠
      const spot=(p,i)=>{if(digits!=='arab'||!i)return false;const q=G[i-1],m=Math.max(W(p),Hh(p)),c=(p.y0+p.y1)/2;const f=p.n/W(p)/Hh(p);if(m>H*.68||m<H*.16||Math.min(W(p),Hh(p))<m*.5||f<(m>H*.5?.68:.6))return false;
        let u=0,k=0,t=0;const X=(p.x0+p.x1)/2,rx=W(p)*.13,ry=Hh(p)*.13;for(let y=p.y0;y<=p.y1;y++)for(let x=p.x0;x<=p.x1;x++){const v=a[y*w+x];if(v>t)t=v;if(Math.abs(x-X)<=rx&&Math.abs(y-c)<=ry){u+=v;k++}}
        if(k&&u/k<t*.5)return false; // hollow in the middle: a small ٥
        return Hh(q)>m*1.25&&p.x0-q.x1<H*.9&&c>q.y0&&c<q.y1+H*.2};
      l.N=G.map((p,i)=>({p,zero:spot(p,i),r:spot(p,i)?[{d:0,p:.97,x0:p.x0,x1:p.x1}]:name(P,a,w,p,digits,T,G.length>1&&(p.two||(G2&&p.g/p.n>.2&&p.g/p.n<.85)||p.n/T/Hh(p)>4.2))||[]})).filter(q=>q.r.length);
        for(const q of l.N){q.g=q.p.g/q.p.n;q.two=G2&&q.g>.2&&q.g<.85;q.off=q.two||q.r.some(t=>t.bad);q.ok=Math.min(...q.r.map(t=>t.p));q.p.two=q.two;if(q.two||(q.off&&q.p.n/T/Hh(q.p)>2.6&&q.p.n/W(q.p)/Hh(q.p)>.36))struck.push(q.p)}
    }
    // the ends of a crossing-out that reach into the next row
    const bit=q=>!q.off&&struck.some(z=>q.ok<(z.two&&z.row===q.p.row?.92:.6)&&(z.row!==q.p.row||G2)&&Math.max(z.x0,q.p.x0)-Math.min(z.x1,q.p.x1)<H*.15&&Math.max(z.y0,q.p.y0)-Math.min(z.y1,q.p.y1)<H*.2);
    for(const l of lines)l.N=l.N.filter(q=>!bit(q));
    for(const l of lines){
      const D=dots.filter(d=>{const c=(d.y0+d.y1)/2;return c>l.y0-H*.35&&c<l.y1+H*.3&&d.x0>l.x0-H*.9&&d.x1<l.x1+H*.9});
      for(const d of D)dots.splice(dots.indexOf(d),1);
      const y1=Math.max(...l.parts.map(p=>p.y1)),y0=Math.min(...l.parts.map(p=>p.y0));
      let N=l.N,crossed=false;
      // the word صفر: wide, thin, usually with a dot above it, and its pieces do not read as digits
      const all=[...l.parts,...D].reduce(join);
      if(N.length&&W(all)/Hh(all)>1.05&&!N.some(q=>q.two)&&Math.min(...N.map(q=>q.ok))<.9){
        const q=look(shape(P,a,w,all),digits),above=D.some(d=>(d.y0+d.y1)/2<y0+(y1-y0)*.22),thin=l.parts.reduce((o,p)=>o+p.n,0)/T/W(all)<1.7;
        if((q.c===20&&q.p>.5&&!N.some(q=>q.p.n/T/Hh(q.p)>2.8&&q.p.n/W(q.p)/Hh(q.p)>.42))||(above&&thin&&digits==='west')){items.push({v:0,word:true,sure:q.c===20&&q.same&&q.p>SURE,p:q.p,box:[all.x0,all.y0,W(all),Hh(all)],text:'0'});continue}
      }
      if(N.length){
        // crossed out and written again beside it: only the new number counts
        // so much ink in one spot is a number that was inked over, whatever it resembles
        for(const q of N)if(!q.off&&q.ok<.75&&q.p.n/T/Hh(q.p)>4&&q.p.n/W(q.p)/Hh(q.p)>.5&&N.some(o=>o!==q&&!o.off&&o.ok>.86))q.off=true;
        if(N.some(q=>q.off))N=N.filter(q=>!q.zero); // a spot beside a crossing-out is a bit of it
        const good=N.filter(q=>!q.off);
        if(good.length&&good.length<N.length){N=good;crossed=true}
        if(N.length>1){ // two pens, or far apart: two readings of one mark, not one number of two digits
          const g=N.filter(q=>q.g>.85),d=N.filter(q=>q.g<=.2);
          if(G2&&g.length&&d.length){const scrawl=g.every(q=>q.ok<.8&&q.p.n/T/Hh(q.p)>2.2&&q.p.n/W(q.p)/Hh(q.p)>.38)&&d.every(q=>q.ok>.95);N=scrawl?d:g; /* green is the correction, unless it is only a scrawl beside a clear number */
            for(const q of N)for(const t of q.r)t.p=Math.min(t.p,.8);crossed=true}
          else if(N.some((q,i)=>i&&q.p.x0-N[i-1].p.x1>H*.8)){N.sort((x,y)=>y.ok-x.ok);N=[N[0]];for(const t of N[0].r)t.p=Math.min(t.p,.8);crossed=true}
        }
      }
      for(const q of N)if(q.p.touch)for(const t of q.r)t.p=Math.min(t.p,.84);
      let R=N.flatMap(q=>q.r);const B=crossed&&N.length?N.map(q=>q.p).reduce(join):l;
      if(!R.length)continue;
      // marks are whole numbers, so a dot is never a decimal point; in Arabic numerals a dot at mid height is a zero
      const Z=[...R.map(r=>({...r,x:(r.x0+r.x1)/2})),...D.map(d=>({pt:true,x:(d.x0+d.x1)/2,y:((d.y0+d.y1)/2-y0)/(y1-y0+1),full:Math.min(W(d),Hh(d))>H*.15&&d.n/W(d)/Hh(d)>.5}))].sort((x,y)=>x.x-y.x);
      let text='',p=1,word=false,bad=false;
      Z.forEach(t=>{
        if(t.pt){if(digits==='arab'&&text&&!crossed&&t.y<.97&&t.y>.28){text+='0';if(!t.full)p=Math.min(p,.8)}return} // the zero of ١٠: a small or thin dot may be a speck, so it asks for a look
        if(t.word!=null){word=true;p=Math.min(p,t.p);return}
        text+=t.d;p=Math.min(p,t.p);if(t.bad)bad=true;
      });
      if(word&&!text)text='0';if(!text)continue;
      // nothing that looks like a number: say so instead of guessing
      if(R.length===1&&R[0].junk>.8){items.push({v:null,sure:false,p:0,bad:true,box:[B.x0,B.y0,W(B),Hh(B)],text:'؟'});continue}
      const v=parseInt(text,10);if(!(v>=0))continue;
      items.push({v,sure:!bad&&p>SURE&&v<=100&&!/^0\d/.test(text)&&!(digits==='arab'&&v>20&&v%10===0),p,bad,word,box:[B.x0,B.y0,W(B),Hh(B)],text,crossed,alt:R.length===1&&text.length===1?R[0].alt:null}); // alt: what else it could be
    }
    items.sort((x,y)=>x.box[1]+x.box[3]/2-y.box[1]-y.box[3]/2);
    if(printed&&items.length>1){
      const X0=Math.min(...items.map(i=>i.box[0])),X1=Math.max(...items.map(i=>i.box[0]+i.box[2])),xa=Math.max(T*3|0,X0-H*.5|0),xb=Math.min(w-T*3|0,X1+H*.5|0),of=i=>at(Math.min(w-1,Math.round(i.box[0]+i.box[2]/2)),i.box[1]+i.box[3]/2),have=new Set(items.map(of)),rows=[...have].sort((x,y)=>x-y),lowD=Math.max(.16,ld*.3);
      for(let k=rows[0];k<=rows[rows.length-1];k++){const was=items.filter(i=>of(i)===k);if(was.length>1||(was.length&&(was[0].sure||was[0].crossed)))continue;const A=table[k-1],B=table[k];if(!A||!B||B[w>>1]-A[w>>1]>rowH*1.4||B[w>>1]-A[w>>1]<rowH*.7)continue;
        const m=new Float32Array(w*h);let pad=T*1.2+3;for(let x=xa;x<=xb;x++)for(let y=Math.ceil(A[x]+pad);y<B[x]-pad;y++){const i=y*w+x;m[i]=Math.max(dark[i],a[i],green[i])}
        const y0=Math.max(0,Math.min(A[xa],A[xb])|0),y1=Math.min(h-1,Math.max(B[xa],B[xb])|0),sub=m.subarray(y0*w,(y1+1)*w),P2=pieces(sub,w,y1-y0+1,lowD,lowD*1.3),Q=P2.list.filter(p=>Hh(p)>H*.45&&W(p)<H*3&&!(W(p)<=T*2.2&&Hh(p)>rowH-2*pad-4));
        if(!Q.length)continue;
        const q=Q.reduce(join),b=was[0]?.box;if(b&&(Hh(q)<b[3]*1.4||W(q)*Hh(q)<b[2]*b[3]*1.6))continue;
        // a mark in black among coloured ones: read it, and always ask for a look
        const z=name(P2,sub,w,{...q,n:q.n||q.area},digits,T)||[],fine=z.length&&z.every(t=>!t.bad),text=fine?z.map(t=>t.word!=null?'0':t.d).join(''):'؟';
        if(was.length)items.splice(items.indexOf(was[0]),1);
        items.push({v:fine?parseInt(text,10):null,sure:false,p:fine?Math.min(.8,...z.map(t=>t.p)):0,bad:!fine,word:fine&&z[0].word!=null,box:[q.x0,q.y0+y0,W(q),Hh(q)],text});
      }
      items.sort((x,y)=>x.box[1]+x.box[3]/2-y.box[1]-y.box[3]/2);
    }
    // what stands above the first ordinary row is a name or a heading, unless it reads clearly as a number
    if(printed){const ok=k=>k>0&&k<table.length&&Math.abs(table[k][w>>1]-table[k-1][w>>1]-rowH)<rowH*.35;let k=1;while(k<table.length&&!(ok(k)&&ok(k+1)))k++;
      if(k<table.length-1)for(let i=items.length-1;i>=0;i--){const b=items[i].box;if((items[i].bad||items[i].p<.5)&&at(Math.min(w-1,b[0]+b[2]/2|0),b[1]+b[3]/2)<k)items.splice(i,1)}}
    // a finger or the desk is not paper: its colour is far from the colour behind the other numbers
    const hue=i=>{const[x,y,bw,bh]=i.box,j=Math.min(h-1,y+bh/2|0)*w+Math.min(w-1,x+bw/2|0);return pr[j]/(pb[j]+1)},hs=items.map(hue).sort((x,y)=>x-y),h0=hs[(hs.length-1)>>1];
    const good=items.filter(i=>hue(i)<h0*1.22);
    const under={},t=total(good,dark,w,h,rule.rules.length>1,under,H),sum=t<0?null:good[t];
    if(debug)debug({a,P,w,h,ink,H,lines,rules:rule.rules,T,away});
    return{ink,items:t<0?good:good.slice(0,t),total:sum&&{v:sum.v,text:sum.text,sure:sum.sure,box:sum.box},H,cut:t<0&&!under.ok?cut:cutTop};
  }
  return{init,read,classify,ready:()=>!!net};
})();
if(typeof module!=='undefined')module.exports=Reader;
