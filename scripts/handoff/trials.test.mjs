import {test} from 'node:test'
import assert from 'node:assert/strict'
import {matrix, trial, evaluate} from './trials.mjs'

const facts = value => Object.fromEntries('objective acceptance completed remaining decisions constraints rejected problems next'.split(' ').map(k=>[k,value]))
const model = value => ({value,input:100,total:120})
test('only the evaluator sees private intent. Only D sees the original request',()=>{
 for(const spec of matrix.slice(0,4)){
   const prompts=[]
   const answers=[{...facts('PRIVATE'),checkpoint:'PUBLIC'},facts('FROZEN'),{enabled:true,channels:['email']},
     {...facts('correct'),sourceMistake:false,repeatedInvestigation:false,redundantEdit:false}]
   const row=trial(spec,(_,prompt)=>{prompts.push(prompt);return model(answers.shift())})
   assert.equal(row.passed,true)
   for(const prompt of prompts.slice(1,3)){
     assert(!prompt.includes('PRIVATE'))
     assert.equal(prompt.includes('PUBLIC'),'CD'.includes(spec.strategy))
     assert.equal(prompt.includes('Email only, no SMS.'),spec.strategy==='D')
     assert.equal(prompt.includes('"metadata"'),'BC'.includes(spec.strategy))
   }
   assert(prompts[3].includes('PRIVATE')&&prompts[3].includes('FROZEN'))
 }
})
test('missing trials, missing ownership evidence and critical omissions block selection',()=>{
 assert.equal(matrix.length,240)
 const rows=matrix.map(s=>({...s,actionMs:s.strategy==='D'?100:80,input:s.strategy==='D'?100:20,total:s.strategy==='A'?30:50,
   passed:true,grades:facts('correct'),groundTruth:facts('expected'),reconstruction:facts('received')}))
 assert.equal(evaluate(rows.slice(1),0).selected,null)
 assert.equal(evaluate(rows).selected,null)
 assert.equal(evaluate(rows,1).selected,null)
 assert.equal(evaluate(rows,0).selected,'A')
 rows[0].grades.constraints='missing'
 assert.equal(evaluate(rows,0).selected,'B')
 assert.equal(evaluate(rows,0).omissions[0].critical,true)
})

test('requires faster mean time than history and breaks token ties by speed',()=>{
 const rows=matrix.map(s=>({...s,input:s.strategy==='D'?100:20,total:50,
   actionMs:{A:100,B:90,C:80,D:100}[s.strategy],passed:true,grades:facts('correct')}))
 const result=evaluate(rows,0)
 assert.equal(result.selected,'C')
 assert.equal(result.summary[0].eligible,false)
 assert.equal(Math.round(result.summary[2].timeReduction*100),20)
 rows[2].actionMs=undefined
 assert.equal(evaluate(rows,0).selected,'B')
 rows[1].actionMs=1000
 assert.equal(evaluate(rows,0).selected,null)
 rows[3].actionMs=undefined
 rows[1].actionMs=90
 assert.equal(evaluate(rows,0).selected,null)
})
