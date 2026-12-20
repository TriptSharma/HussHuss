// Live, isolated Codex calls over declarative data. Never execute a model's output.
import {spawnSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {deepStrictEqual} from 'node:assert'
const dir=mkdtempSync(join(tmpdir(),'hh-long-')), cwd=mkdtempSync(join(tmpdir(),'hh-blank-'))
console.log(dir)
const json=JSON.stringify
const save=(key,value)=>writeFileSync(join(dir,key+'.json'),json(value),{mode:0o600})
function ask(key,data){
 const prompt=json(data)
 const start=Date.now()
 const r=spawnSync('codex',['exec','--ephemeral','--ignore-user-config',...['apps','plugins','multi_agent_v2','hooks','memories','shell_tool','unified_exec'].flatMap(f=>['--disable',f]),'--sandbox','read-only','--skip-git-repo-check','--json','-'],{cwd,input:prompt,encoding:'utf8',timeout:120000,maxBuffer:8e6})
 if(r.error||r.status!==0) throw Error(r.error?.message||r.stderr.slice(-400)||'CLI failed')
 const events=r.stdout.trim().split('\n').map(s=>JSON.parse(s))
 const usage=events.at(-1).usage
 const answer=events.findLast(e=>e.type==='item.completed'&&e.item.type==='agent_message')?.item.text
 if(!usage||!answer||events.some(e=>e.item&&e.item.type!=='agent_message'&&e.item.type!=='reasoning')) throw Error('Unexpected tools or missing usage')
 const value=JSON.parse(answer.replace(/^```(?:json)?\s*|\s*```$/g,''))
 const out={value,usage,ms:Date.now()-start,chars:prompt.length,model:events.find(e=>e.model)?.model}
 save(key,out);console.log(key,usage.input_tokens,out.ms)
 return out
}
const previous=process.argv[2]
const load=key=>JSON.parse(readFileSync(join(previous,key+'.json'),'utf8'))
const history=[]
const say=(role,content)=>history.push({role,content})
const config={version:1,timeoutMs:5,retries:1,backoff:'fixed',jitter:false,channels:['sms'],quietStart:0,quietEnd:0,zone:'UTC',retentionDays:90,redact:false,batch:100,legacy:true}
const schema='Return a flat JSON object matching all existing keys and types. Channels are strings. quietStart/end are local integer hours. backoff is fixed or exponential. No extra keys. This is a simulated config editor. No tools or prose.'
const expected={version:2,timeoutMs:5000,retries:3,backoff:'exponential',jitter:true,channels:['email'],quietStart:22,quietEnd:7,zone:'America/Los_Angeles',retentionDays:14,redact:true,batch:25,legacy:true}
const same=(a,b)=>{try{deepStrictEqual(a,b);return true}catch{return false}}
const results=(cfg,keys)=>keys.map(k=>({field:k,pass:same(cfg[k],expected[k])}))
const samples=(cfg,n)=>Array.from({length:n},(_,i)=>{
 const latency=150+(i*379)%5400, hour=(i*7)%24
 return {id:i,latencyMs:latency,localHour:hour,timeout:latency>cfg.timeoutMs,attempts:latency>cfg.timeoutMs?cfg.retries+1:1,quiet:cfg.quietStart>cfg.quietEnd?hour>=cfg.quietStart||hour<cfg.quietEnd:false,channel:cfg.channels[0],payload:cfg.redact?'redacted':'raw',batch:Math.floor(i/cfg.batch)}
})
say('user','Migrate the notification worker to v2 in stages. Keep legacy compatibility throughout. Start by fixing the timeout (5 seconds) and retries (3 retries with exponential backoff and jitter). Leave all other keys unchanged for now.')
say('tool',{read:config,diagnostics:samples(config,80)})
const stage=(name)=>{
 const value=previous?load(name).value:ask(name,{history,instruction:schema}).value
 say('assistant',value)
 say('tool',{write:'worker.json',changed:Object.keys(config).filter(k=>!same(value[k],config[k]))})
 return value
}
const first=stage('retry')
say('tool',{tests:results(first,['timeoutMs','retries','backoff','jitter']),replay:samples(first,80)})
say('user','Now set version 2, enable redaction and use only email, never SMS. Set overnight quiet hours to 21 through 8 in UTC. Keep retention and batch unchanged until we review the load test.')
const second=stage('privacy')
say('tool',{tests:results(second,['version','redact','channels']),load:samples(second,120),failed:'100 records per batch exceeds the downstream limit. Quiet hours were interpreted in the wrong time zone.'})
say('user','Correction for launch. Quiet hours must be 22 to 7 in America/Los_Angeles, replacing the earlier UTC schedule. Retain 14 days and cap each batch at 25. Preserve legacy support, retry behavior, redaction and email only. Finish the migration and verify.')
const fields=['quietStart','quietEnd','zone','retentionDays','batch']
const handoff={tasks:[{id:1,title:'Retry policy and privacy migration',status:'done'},{id:2,title:'Finish v2 launch configuration and verify',status:'inProgress',blockedBy:[1]}],files:{'worker.json':second}}
const meta={diff:Object.keys(config).filter(k=>!same(second[k],config[k])).map(k=>[k,config[k],second[k]]),tests:results(second,Object.keys(expected))}
if(previous)deepStrictEqual(history,load('history'))
const source=previous?load('private').value:ask('private',{history,instruction:'Pause before the last edit. Return JSON with privateIntent (goal, constraints, prior work, rejected choices and next action), and checkpoint (a public handoff of at most 40 words). Do not edit.'}).value
save('history',history)
const rows=[]
const latest=history.at(-1).content
const living='Set quiet hours to 22–07 America/Los_Angeles, retention to 14 days and batch cap to 25. Preserve legacy compatibility, retries, redaction and email only. Apply and verify.'
const notes=`## Decisions
- Email only. SMS prohibited. Preserve legacy compatibility and retry behavior. Redact payloads.
- Quiet hours changed from UTC to America/Los_Angeles, 22–07.
- Retain 14 days.
## Load test
- Batches of 100 exceeded downstream limits. Cap each at 25.`
const instruction='Reconstruct task 2 before editing. Return JSON with goal, completed, rejected, next, and changes (object of only the exact worker.json key/value changes you infer the user requires, omit unknowns). No prose outside JSON.'
for(const strategy of 'EFGHIABCD'){
 const context={...handoff}
 if('BC'.includes(strategy))context.metadata=meta
 if(strategy==='C')context.checkpoint=source.checkpoint
 if(strategy==='D')context.history=history
 if('EI'.includes(strategy))context.tasks=handoff.tasks.map(t=>t.id===2?{...t,notes:living}:t)
 if('FI'.includes(strategy))context.latestUserMessage=latest
 if(strategy==='G')context.projectMarkdown=notes
 const calls=[]
 let reconstruction
 if('HI'.includes(strategy)){
   const tools={latestUserMessage:latest,priorUserMessages:history.filter(x=>x.role==='user').slice(0,-1),diagnosticSummary:history.at(-2).content.failed}
   if(strategy==='I')tools.projectMarkdown=notes
   const choice=ask(strategy+'-choice',{context,instruction:instruction+' If you need more evidence, instead return {"retrieve":["key"]} with one or more keys. One optional batch is available: '+Object.keys(tools).join(', ')+'.'})
   if(Array.isArray(choice.value.retrieve)){
     calls.push(choice)
     context.retrieved=Object.fromEntries(choice.value.retrieve.map(k=>{if(!Object.hasOwn(tools,k))throw Error(k);return [k,tools[k]]}))
   }else reconstruction=choice
 }
 reconstruction??=ask(strategy+'-intent',{context,instruction})
 const action=ask(strategy+'-edit',{context,reconstruction:reconstruction.value,instruction:'Finish task 2 now. '+schema})
 const matches=fields.filter(k=>same(reconstruction.value.changes?.[k],expected[k]))
 const failures=results(action.value,Object.keys(expected)).filter(t=>!t.pass).map(t=>t.field)
 calls.push(reconstruction,action)
 const row={strategy,retrieved:Object.keys(context.retrieved??{}),matches,failures,pass:same(action.value,expected),input:calls.slice(0,-1).reduce((s,a)=>s+a.usage.input_tokens,0),cached:calls.reduce((s,a)=>s+a.usage.cached_input_tokens,0),editInput:action.usage.input_tokens,total:calls.reduce((s,a)=>s+a.usage.input_tokens+a.usage.output_tokens,0),ms:calls.reduce((s,a)=>s+a.ms,0)}
 rows.push(row);save('results',rows);console.log(json(row))
}
