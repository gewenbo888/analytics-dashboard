import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
// Run from the repository root with Node 22, redis-cli and redis-server.
import { mkdtempSync, rmSync } from 'node:fs';
const dir = mkdtempSync('/tmp/atlas-test-');
const socket = dir + '/redis.sock';
execFileSync('redis-server', ['--port', '0', '--unixsocket', socket, '--save', '',
  '--dir', dir, '--daemonize', 'yes', '--pidfile', dir + '/redis.pid']);
process.on('exit', () => {
  execFileSync('redis-cli', ['-s', socket, 'shutdown', 'nosave']);
  rmSync(dir, { recursive: true, force: true });
});
for (let attempt = 0; attempt < 50; attempt++) {
  try {
    execFileSync('redis-cli', ['-s', socket, 'ping'], { stdio: 'ignore' });
    break;
  } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
}
delete process.env.ANALYTICS_KEY;
const redis=(...args)=>JSON.parse(execFileSync('redis-cli',['-s',socket,'-2','--json',...args.map(String)],{encoding:'utf8'}));
process.env.KV_REST_API_URL='https://local.test';
process.env.KV_REST_API_TOKEN='local';
const encode=v=>Array.isArray(v)?v.map(encode):typeof v==="string"?Buffer.from(v).toString("base64"):v;
let n=0, quota=false;
global.fetch=async(url,options)=>{
 const batch=String(url).endsWith('/pipeline');
 const data=JSON.parse(options.body);
 const results=(batch?data:[data]).map(cmd=>{
  n++;
  if(quota)return {error:'ERR max requests limit exceeded'};
  const result=redis(...cmd);
  return {result:encode(result)};
 });
 return Response.json(batch?results:results[0]);
};
const app='file://'+process.cwd();
const {default:collect}=await import(app+'/api/collect.js');
const {default:stats}=await import(app+'/api/stats.js');
const {overview}=await import(app+'/lib/overview.js');
const get=(suffix='')=>stats(new Request('https://local.test/api/stats'+suffix));

const today=new Date().toISOString().slice(0,10);
const names=Array.from({length:500},(_,i)=>'old'+i);
redis('SADD','projects',...names);
redis('HSET','pv:old1','total',90);
redis('HSET','pv:old1:daily',today,7);
const view=()=>collect(new Request('https://local.test/api/collect',{method:'POST',body:JSON.stringify({hostname:'test.psyverse.fun',path:'/demo',screen:'390',language:'zh',referrer:'https://example.org'})}));
for (const res of await Promise.all(Array.from({length:10},view))) assert.equal(res.status,200);
const responses=await Promise.all(Array.from({length:20},()=>get()));
const data=await responses[0].json();

assert.equal(data.totalProjects,501);
assert.equal(data.projects[0].today,7);
assert.equal(data.projects[1].total,10);
assert.equal(data.globalDaily.at(-1).views,10);
assert.equal(n,19); // 10 writes + 1 shared read + 8 backfill batches
const before=n;
const next=await overview(new Date(Date.now()+86400000));
assert.equal(n-before,1);
assert.equal(next.projects[1].yesterday,10);
assert.equal(next.projects[1].today,0);
const detail=await (await get('?project=test')).json();
assert.equal(detail.today,10);
assert.equal(detail.hourly.at(-1).views,10);
assert.equal(detail.pages[0].name,'/demo');
assert.equal(detail.devices[0].name,'mobile');
assert.equal(detail.languages[0].name,'zh');
assert.equal(detail.referrers[0].name,'example.org');
assert.equal((await get('?key=private')).headers.get('cache-control'),'private, no-store');
quota=true;
assert.equal((await get('?project=old2')).status,503);
assert.equal((await view()).status,503);
const check=n;
assert.equal((await view()).status,503);
assert.equal((await get('?project=test')).status,503);
assert.equal(n,check);

const fallback=await get();
assert.equal(fallback.status,200);
assert.equal((await fallback.json()).stale,true);
assert.equal(fallback.headers.get('cache-control'),'no-store');
console.log('Atlas statistics checks passed');
