// Reconcile successful model calls by ID, including shared source work and the two note updates.
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {usageBreakdown} from './usage.mjs'
const root=process.argv[2]
const read=id=>JSON.parse(readFileSync(join(root,id+'.json'),'utf8'))
const summary=JSON.parse(execFileSync(process.execPath,['scripts/handoff/score-interrupt.mjs',root],{encoding:'utf8'}))
const providers={}
for(const p of ['codex','claude']){
 const trials=read(p+'-results'),ids=new Set()
 assert.equal(trials.length,16)
 for(const r of trials){
   const id=[p,r.mode,r.rep,r.s].join('-')
   assert.deepEqual(read(id+'-row'),r)
   const names=[id]
   if(r.lookup)names.push(id+'-lookup')
   for(const i of [0,1]){
     names.push([p,'source',r.rep,r.s==='I2'?'inline':'plain',i].join('-'))
     if(['C','I'].includes(r.s))names.push([p,'note',r.rep,r.s==='C'?'C':'E',i].join('-'))
   }
   const calls=names.map(read)
   names.forEach(k=>ids.add(k))
   const sum=usageBreakdown(calls)
   assert.deepEqual({...sum,ms:calls.reduce((n,c)=>n+c.ms,r.verifyMs)},r.phases.endToEnd)
   r.cacheWrites=calls.reduce((n,c)=>n+(c.usage.cache_creation_input_tokens??c.usage.cache_write_input_tokens??0),0)
   r.evidence=calls[+r.lookup].value.evidence
   if(r.s==='I2')r.unread=read(id+'-packet').unread.map(m=>m.id)
 }
 const calls=[...ids].map(read)
 const reference=summary.find(x=>x.provider===p&&x.s==='D').phases.endToEnd
 for(const group of summary.filter(x=>x.provider===p)){
   const e=group.phases.endToEnd
   group.savings=1-e.input/reference.input
   group.passesGate=group.pass===4 && e.ms<reference.ms && group.savings>=.7
 }
 providers[p]={uniqueCalls:ids.size,uniqueUsage:usageBreakdown(calls),trials}
}
console.log(JSON.stringify({summary,providers},null,2))
