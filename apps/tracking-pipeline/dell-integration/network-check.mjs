// Positive/negative controls on the same real loopback listener. A timeout on
// a closed port alone is not proof of network isolation.
import net from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
const server=net.createServer(s=>s.end('qa-control'));
server.listen(0,'127.0.0.1');await once(server,'listening');
const port=server.address().port;
const probe=`
const net=require('node:net');
const s=net.connect(+process.argv[1],'127.0.0.1');
let body='';
s.on('data',x=>body+=x);
s.on('end',()=>{console.log(body==='qa-control'?'REACHED':'INVALID');process.exit(body==='qa-control'?0:2)});
s.on('error',e=>{console.log('BLOCKED');process.exit(e.code==='EACCES'||e.code==='EPERM'||e.code==='ETIMEDOUT'?0:3)});
s.setTimeout(2000,()=>{console.log('BLOCKED');s.destroy();process.exit(0)});
`;
async function run(allowed){
  const args=['--quiet','--wait','--pipe','--collect','-p','IPAddressDeny=any'];
  if(allowed)args.push('-p','IPAddressAllow=127.0.0.1');
  args.push('/usr/local/bin/node','-e',probe,String(port));
  const child=spawn('systemd-run',args,{stdio:['ignore','pipe','inherit']});
  let output='';child.stdout.on('data',x=>output+=x);
  const [code]=await once(child,'close');
  if(code!==0||output.trim()!==(allowed?'REACHED':'BLOCKED'))throw Error('Network isolation control failed');
}
try{await run(true);await run(false);console.log('Network isolation: PASS (allow and deny verified on one live endpoint)');}
finally{server.close();}
