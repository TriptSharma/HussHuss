import {byPhase,usageBreakdown} from './usage.mjs'
// Independently audit raw usage, replayed worktree files and verification results.
import {readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {isDeepStrictEqual as eq} from 'node:util'
const root=process.argv[2]
const read=f=>JSON.parse(readFileSync(join(root,f+'.json'),'utf8'))
const expected={version:2,timeoutMs:5000,retries:3,backoff:'exponential',jitter:true,channels:['email'],quietStart:22,quietEnd:7,zone:'America/Los_Angeles',retentionDays:14,redact:true,batch:25,legacy:true}
const avg=(rows,k)=>rows.reduce((n,r)=>n+r[k],0)/rows.length
const summary=[]
for(const provider of ['codex','claude']){
 const order=read(provider+'-order')
 const revised=order.some(r=>r.strategy==='I2')
 const methods=revised?['C','D','I','I2']:[...'CDEFGI']
 const rows=[]
 for(const {mode,strategy:s,rep} of order){
  const id=[provider,mode,rep,s].join('-')
  if(!existsSync(join(root,id+'-row.json')))continue
  const r=read(id+'-row')
  const calls=[read(id)]
  if(s==='I2'){
    const packet=read(id+'-packet')
    assert.deepEqual(packet.unread.map(m=>m.id),mode==='visible'?[8]:[7,8])
    assert.equal(packet.unread.at(-1).text,'continue')
    if(mode==='interrupted')assert.match(packet.unread[0].text,/America\/Los_Angeles/)
    assert.deepEqual(Object.keys(packet.evidence),calls[0].value.extra)
    assert.equal(r.lookup,true)
  }
  if(r.lookup)calls.push(read(id+'-lookup'))
  const result=calls.at(-1).value
  const config=read(id+'/worker')
  assert.deepEqual(config,result.config)
  const git=(...args)=>execFileSync('git',args,{cwd:join(root,id),encoding:'utf8'}).trim()
  assert.equal(git('rev-parse','--show-toplevel').split('/').at(-1),id)
  assert.equal(git('diff','--','worker.cjs'),'')
  const wrong=Object.keys(expected).filter(k=>!eq(config[k],expected[k]))
  assert.deepEqual(wrong,r.wrong)
  assert.equal(r.pass,eq(expected,config)&&!result.ask&&r.failed.length===0)
  const note='CEGI'.includes(s)?[0,1].map(i=>read([provider,'note',rep,s==='I'?'E':s,i].join('-'))):[]
  const sum=(a,k)=>a.reduce((n,c)=>n+c[k],0)
  if(revised){
   const source=[0,1].map(i=>read([provider,'source',rep,s==='I2'?'inline':'plain',i].join('-')))
   for(const c of source){
     assert(c.value.finding && c.value.next)
     if(s==='I2')assert(c.value.taskNotes && c.value.checkpoint)
   }
   const stages={source,maintenance:note,retrieval:calls.slice(0,-1),edit:calls.slice(-1),endToEnd:[...source,...note,...calls]}
   for(const [label,items] of Object.entries(stages)){
     const tally=usageBreakdown(items)
     assert.equal(tally.total,tally.uncachedInput+tally.cachedInput+tally.output)
     assert.deepEqual(r.phases[label],{...tally,ms:sum(items,'ms')+(label==='endToEnd'?r.verifyMs:0)})
   }
  }
  const usage=byPhase(note,calls)
  assert.equal(usage.all.total,r.tokens)
  assert.equal(usage.all.input,r.input)
  if(r.usage)assert.deepEqual(r.usage,usage)
  r.usage=usage
  assert.equal(sum(note,'tokens'),r.setupTokens)
  assert.equal(sum(note,'ms'),r.setupMs)
  assert.equal(sum(calls,'ms')+r.setupMs+r.verifyMs,r.ms)
  assert.equal(sum(calls,'tokens')+r.setupTokens,r.tokens)
  for(const {usage:u,tokens} of [...note,...calls])assert.equal(tokens,u.input_tokens+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0)+u.output_tokens)
  rows.push({...r,fields:13-wrong.length,runtime:6-r.failed.length,editMs:r.ms-r.setupMs-r.verifyMs,editTokens:r.tokens-r.setupTokens})
 }
 if(rows.length===0)continue
 assert.equal(rows.length,methods.length*4)
 assert.equal(new Set(rows.map(r=>[r.mode,r.s,r.rep].join('-'))).size,methods.length*4)
 for(const s of methods){
 const set=rows.filter(r=>r.s===s)
 const total=(a,k)=>a.reduce((n,r)=>n+Number(r[k]),0)
 const stats={provider,s,meanCachedInput:avg(set.map(r=>r.usage.all),'cachedInput'),meanUncachedInput:avg(set.map(r=>r.usage.all),'uncachedInput')}
 for(const mode of ['visible','interrupted']){
 const part=set.filter(r=>r.mode===mode)
 assert.equal(part.length,2)
 stats[mode]=[total(part,'pass'),total(part,'ask'),total(part,'lookup'),total(part,'fields'),total(part,'runtime'),Math.round(avg(part,'ms')),Math.round(avg(part,'tokens'))]
 }
 for(const k of ['fields','runtime','pass','ask','lookup'])stats[k]=total(set,k)
 for(const k of ['setupTokens','setupMs','editTokens','editMs','verifyMs','ms','input','tokens'])stats[k]=avg(set,k)
 if(revised){
   stats.phases={}
   for(const label of Object.keys(set[0].phases)){
     stats.phases[label]=Object.fromEntries(Object.keys(set[0].phases[label]).map(k=>[k,avg(set.map(r=>r.phases[label]),k)]))
   }
 }
 summary.push(stats)
 }
}
console.log(JSON.stringify(summary,null,2))
