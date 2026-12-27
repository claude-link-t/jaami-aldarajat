// Keeps reading off the screen's own thread, so the camera picture stays smooth.
importScripts('reader.js');
onmessage=e=>{
  const m=e.data;
  if(m.net){try{Reader.init(m.net);postMessage({ready:true})}catch(x){postMessage({failed:String(x)})}return}
  const t=performance.now();let r;
  try{r=Reader.read({data:m.data,width:m.w,height:m.h},{digits:m.digits})}catch(x){r={ink:'none',items:[],err:String(x)}}
  r.ms=performance.now()-t;r.n=m.n;postMessage(r);
};
