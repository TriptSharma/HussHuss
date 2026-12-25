import {test} from 'node:test'
import assert from 'node:assert/strict'
import {usageBreakdown, byPhase} from './usage.mjs'
const codex={usage:{input_tokens:100,cached_input_tokens:80,output_tokens:10,reasoning_output_tokens:5}}
const claude={usage:{input_tokens:5,cache_creation_input_tokens:15,cache_read_input_tokens:80,output_tokens:10}}
test('counts Claude cache creation once and treats Codex cached input as part of input',()=>{
 for(const call of [codex,claude])assert.deepEqual(usageBreakdown([call]),{input:100,cachedInput:80,uncachedInput:20,output:10,total:110})
})
test('all phases include retrieval and upkeep once',()=>{
 const result=byPhase([codex],[claude,claude])
 assert.equal(result.all.total,330)
 assert.equal(result.notes.total,110)
 assert.equal(result.proposal.cachedInput,160)
})
test('rejects missing cache evidence and impossible counts',()=>{
 for(const usage of [{input_tokens:3,output_tokens:4},{input_tokens:3,cached_input_tokens:4,output_tokens:1}]){
   assert.throws(()=>usageBreakdown([{usage}]))
 }
})
