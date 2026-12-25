// Recalculate every prefix from saved raw provider usage. Only completed handoffs count.
import {readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {isDeepStrictEqual as eq} from 'node:util'
import {usageBreakdown} from './usage.mjs'
const root=process.argv[2],path=k=>join(root,k+'.json'),read=k=>JSON.parse(readFileSync(path(k),'utf8'))
const rows=[],chains=[]
const sums=a=>Object.fromEntries(['input','cachedInput','uncachedInput','output','total','ms'].map(k=>[k,a.reduce((n,x)=>n+x[k],0)]))
const values=[
 [22,7,'America/Los_Angeles',14,25,5000,3],[22,7,'America/Los_Angeles',14,25,6000,4],
 [21,7,'America/Los_Angeles',21,25,6000,4],[21,7,'America/Los_Angeles',21,17,6000,4],
 [21,7,'America/Los_Angeles',21,17,5000,3],[21,7,'America/Denver',28,17,5000,3],
 [21,6,'America/Denver',28,25,5000,3],[23,6,'America/Denver',28,25,7500,3],
 [23,6,'America/Denver',14,10,7500,3],[22,7,'America/Los_Angeles',14,25,7500,3]]
function verify(frame){
 const [quietStart,quietEnd,zone,retentionDays,batch,timeoutMs,retries]=values[frame.n-1]
 const g={version:2,timeoutMs,retries,backoff:'exponential',jitter:true,channels:['email'],quietStart,quietEnd,zone,retentionDays,redact:true,batch,legacy:true}
 const bad=Object.keys(g).filter(k=>!eq(frame.config[k],g[k]))
 assert.deepEqual(bad,frame.wrong)
 const missing=Object.keys(g).filter(k=>!Object.hasOwn(frame.response.config??{},k))
 assert.equal(frame.pass,eq(g,frame.response.config)&&frame.response.ask===false&&frame.failed===0)
 return missing
}
for(const p of ['codex','claude'])for(const k of [10,25,50,100,200])for(const m of ['D','I2']){
 const prefix=[p,k,m].join('-')
 if(!existsSync(path(prefix+'-0-frame')))continue
 const source=read(prefix+'-0-frame').source
 function audit(id,expected){
  const r=read(prefix+'-'+id)
  assert.deepEqual({...usageBreakdown([r]),ms:r.ms},expected)
  assert.equal(expected.total,expected.cachedInput+expected.uncachedInput+expected.output)
 }
 audit('0-source',source)
 const stages=[]
 for(let n=1;n<=10;n++){
  if(!existsSync(path(prefix+'-'+n+'-frame')))break
  const f=read(prefix+'-'+n+'-frame')
  if(m==='I2')audit(n+'-select',f.retrieval)
  else assert.equal(f.retrieval.total,0)
  audit(n+'-edit',f.edit)
  const missing=verify(f)
  stages.push({n,pass:f.pass,wrong:f.wrong,missing,ask:f.response.ask,failedRuntime:f.failed,extra:f.extra,retrieval:f.retrieval,edit:f.edit,verifyMs:f.verifyMs})
  if(![1,3,5,10].includes(n))continue
  const retrieval=sums(stages.map(t=>t.retrieval)),edit=sums(stages.map(t=>t.edit))
  const verifyMs=stages.reduce((a,b)=>a+b.verifyMs,0)
  const total=sums([source,retrieval,edit])
  total.ms+=verifyMs
  rows.push({p,k,m,n,passed:stages.filter(t=>t.pass).length,last:f.pass,source,retrieval,edit,verifyMs,...total})
 }
 chains.push({p,k,m,source,stages})
}
console.log(JSON.stringify({rows,chains},null,2))
