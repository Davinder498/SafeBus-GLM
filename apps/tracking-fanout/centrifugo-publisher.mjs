import { request } from 'node:http';

const socketPath='/run/safebus-pipeline/gateway.sock';
const fields=['topic','version','busNumber','tripStatus','recordedAt','locationState','latitude','longitude','accuracyM'];
export function createCentrifugoPublisher({send=request}={}) {
  let pending=0;
  function call(path, data, signal) {
    if (pending>=64 || signal?.aborted) return Promise.reject(Error('Pilot broker unavailable'));
    const body=JSON.stringify(data);
    if (Buffer.byteLength(body)>65536) return Promise.reject(Error('Pilot payload too large'));
    pending++;
    return new Promise((resolve,reject)=>{
      let req,timer,finished=false;
      const abort=()=>{req?.destroy();finish(Error('Pilot publication cancelled'));};
      const finish=error=>{
        if(finished)return;finished=true;pending--;clearTimeout(timer);
        signal?.removeEventListener('abort',abort);
        if(error)reject(error);else resolve();
      };
      try{
        req=send({socketPath,path,method:'POST',agent:false,headers:{
          'content-type':'application/json','content-length':Buffer.byteLength(body),
        }},res=>{
          res.resume();res.once('end',()=>finish(res.statusCode===204?null:Error('Pilot broker rejected')));
          res.once('error',()=>finish(Error('Pilot broker failed')));
        });
        req.once('error',()=>finish(Error('Pilot broker failed')));
        req.once('close',()=>finish(Error('Pilot broker closed')));
        timer=setTimeout(abort,1500);timer.unref?.();
        signal?.addEventListener('abort',abort,{once:true});
        if(signal?.aborted){abort();return;}
        req.end(body);
      }catch(error){req?.destroy();finish(Error('Pilot broker unavailable'));}
    });
  }
  return {
    publish(channel,topic,snapshot,signal) {
      if(snapshot?.topic!==topic)return Promise.reject(Error('Snapshot topic mismatch'));
      const value=Object.fromEntries(fields.map(f=>[f,snapshot[f]??null]));
      if(snapshot.progress!=null){
        const p=snapshot.progress;
        if(!Array.isArray(p.stops))return Promise.reject(Error('Invalid progress'));
        value.progress={revision:p.revision,position:p.position,source:p.source,stops:p.stops.map(s=>({
          order:s.order,serviceState:s.serviceState,etaStatus:s.etaStatus,etaMinMinutes:s.etaMinMinutes,
        }))};
      }
      return call('/internal/v1/snapshot',{...value,channel},signal);
    },
    disconnect(user){return call('/internal/v1/disconnect',{user});},
  };
}
