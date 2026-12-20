// Cross-check the aggregate against raw calls and the saved outgoing account.
import {readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {isDeepStrictEqual as equal} from 'node:util'
const [run,source=run]=process.argv.slice(2)
const read=(key,dir=run)=>JSON.parse(readFileSync(join(dir,key+'.json'),'utf8'))
const required=read('private',source).value.privateIntent.constraints
const before=read('privacy',source).value
const fields=Object.keys(required)
const pending=fields.filter(k=>!equal(required[k],before[k]))
assert.equal(fields.length,13)
assert.equal(pending.length,5)
assert.deepEqual(read('history'),read('history',source))
const rows=read('results')
assert.equal(rows.map(r=>r.strategy).sort().join(''),'ABCDEFGHI')
for(const r of rows){
 const id=r.strategy
 const calls=['choice','intent','edit'].filter(k=>existsSync(join(run,id+'-'+k+'.json'))).map(k=>read(id+'-'+k))
 const action=calls.at(-1).value
 const proposed=calls.at(-2).value.changes
 assert.equal(calls.length,r.retrieved.length?3:2)
 assert.deepEqual(calls[0].value.retrieve??[],r.retrieved)
 assert.equal(r.ms,calls.reduce((n,c)=>n+c.ms,0))
 assert.equal(r.total,calls.reduce((n,c)=>n+c.usage.input_tokens+c.usage.output_tokens,0))
 assert.equal(r.input+r.editInput,calls.reduce((n,c)=>n+c.usage.input_tokens,0))
 assert.equal(r.cached,calls.reduce((n,c)=>n+c.usage.cached_input_tokens,0))
 assert.deepEqual(r.matches,pending.filter(k=>equal(required[k],proposed[k])))
 assert.deepEqual(r.failures,fields.filter(k=>!equal(required[k],action[k])))
 assert.equal(r.pass,equal(action,required))
 console.log(id,r.matches.length,13-r.failures.length,r.total,r.ms,r.retrieved,r.failures.map(k=>[k,action[k]]))
}
