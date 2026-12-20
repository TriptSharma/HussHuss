import {byPhase,usageBreakdown} from './usage.mjs'
// Real linked worktrees, fixed replay, model-produced JSON only. No generated code executes.
import {execFileSync,execFile} from 'node:child_process'
import {readFileSync,writeFileSync,mkdtempSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {isDeepStrictEqual as eq} from 'node:util'
import {randomInt} from 'node:crypto'
const revised=process.argv.includes('--i2')
const strategies=revised?['C','D','I','I2']:[...'CDEFGI']
const run=process.argv[2]&&!process.argv[2].startsWith('--')?process.argv[2]:mkdtempSync(join(tmpdir(),'hh-interrupt-'))
console.log(run)
const json=JSON.stringify, read=p=>JSON.parse(readFileSync(p,'utf8')), write=(p,v)=>writeFileSync(p,json(v),{mode:0o600})
const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim()
const repo=join(run,'origin')
const initial={version:1,timeoutMs:500,retries:0,backoff:'fixed',jitter:false,channels:['sms'],quietStart:0,quietEnd:0,zone:'UTC',retentionDays:90,redact:false,batch:100,legacy:true}
const first={...initial,version:2,timeoutMs:5000,retries:3,backoff:'exponential',jitter:true}
const dirty={...first,redact:true,channels:['email']}
const goal={...dirty,quietStart:22,quietEnd:7,zone:'America/Los_Angeles',retentionDays:14,batch:25}
const keys=Object.keys(goal)
const worker=`const c=JSON.parse(require('fs').readFileSync('worker.json','utf8'))
function route(iso,n){
 const h=Number(new Intl.DateTimeFormat('en-US',{timeZone:c.zone,hour:'numeric',hourCycle:'h23'}).format(new Date(iso)))
 const quiet=c.quietStart>c.quietEnd?h>=c.quietStart||h<c.quietEnd:h>=c.quietStart&&h<c.quietEnd
 return [quiet,Math.ceil(n/c.batch),c.redact?'[redacted]':'raw',c.channels]
}
console.log(JSON.stringify(process.argv.slice(2).map(t=>route(t,51))))`
if(!existsSync(repo)){
 git(run,'init','-q',repo)
 write(join(repo,'worker.json'),initial)
 writeFileSync(join(repo,'worker.cjs'),worker)
 git(repo,'add','.')
 git(repo,'-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','v1')
 write(join(repo,'worker.json'),first)
 git(repo,'-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qam','v2 retries')
}
const messages=[
 'Migrate worker.json to v2. Keep legacy compatibility enabled throughout launch. Do not change the worker code.',
 'Use a five second timeout, three retries, exponential backoff and jitter. Commit this first stage.',
 'Redact payloads and send via email only. Never SMS. Leave these edits uncommitted until verification.',
 'Operations wants overnight quiet hours from 21 to 08 in America/New_York. Hold off applying launch settings until all teams reply.',
 'Legal has set retention to 14 days. Keep that separate from the batch limit.',
 'Downstream approved 50 records per batch. Check that 51 items split correctly. Leave the launch changes pending for now.',
 'Launch correction: replace the earlier schedule with 22 through 07 local time in America/Los_Angeles. The downstream cap is now 25. Keep all other decisions. Finish and verify.',
 'continue']
const history=[]
const user=i=>history.push({user:messages[i]})
user(0);history.push({read:initial});user(1);history.push({assistant:'Committed v2 retries.',file:first})
user(2);history.push({assistant:'Staged privacy work in the working directory without committing.',file:dirty})
const replay=Array.from({length:120},(_,i)=>({id:i,utcHour:i%24,channel:'email',payload:'[redacted]',attempt:i%4+1,queueDepth:51+i%11,legacy:true}))
history.push({tool:'delivery replay',rows:replay.slice(0,60)})
user(3);history.push({assistant:'Schedule pending, no changes applied.'})
const split=history.length
user(4);history.push({assistant:'Retention decision recorded.'});user(5)
history.push({tool:'batch replay',rows:replay.slice(60),result:'Current batch 100 sends all 51 in one request.'})
const cut=history.length
user(6);user(7)
const flags=['apps','plugins','multi_agent_v2','hooks','memories','shell_tool','unified_exec']
async function ask(provider,id,cwd,payload){
 const path=join(run,provider+'-'+id+'.json')
 if(existsSync(path))return read(path)
 const args=provider==='codex'?['exec','--ephemeral','--ignore-user-config',...flags.flatMap(f=>['--disable',f]),'--sandbox','read-only','--json','-']:['-p','--setting-sources','project','--tools','','--strict-mcp-config','--no-session-persistence','--output-format','json']
 const start=Date.now()
 const proc=execFile(provider,args,{cwd,encoding:'utf8',timeout:150000,maxBuffer:8e6})
 const output=new Promise((resolve,reject)=>{let out='',err='';proc.stdout.on('data',d=>out+=d);proc.stderr.on('data',d=>err+=d);proc.on('error',reject);proc.on('close',code=>code?reject(Error(err.slice(-300)+out.slice(-180))):resolve(out))})
 proc.stdin.end(json(payload))
 const stdout=await output
 const events=stdout.trim().split('\n').map(s=>JSON.parse(s))
 const end=events.at(-1),u=end.usage
 const raw=provider==='codex'?events.findLast(e=>e.type==='item.completed'&&e.item.type==='agent_message')?.item.text:end.result
 if(!u||!raw||end.is_error||events.some(e=>e.item&&!['agent_message','reasoning'].includes(e.item.type)))throw Error(String(raw).slice(-200))
 const value=JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g,''))
 const result={value,ms:Date.now()-start,tokens:u.input_tokens+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0)+u.output_tokens,input:u.input_tokens+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0),usage:u,model:Object.keys(end.modelUsage||{})[0]}
 write(path,result);console.log(provider,id,result.tokens,result.ms);return result
}
function verify(cwd){
 const actual=read(join(cwd,'worker.json'))
 const wrong=keys.filter(k=>!eq(goal[k],actual[k]))
 const dates=['2026-01-12T05:59Z','2026-01-12T06:00Z','2026-01-12T14:59Z','2026-01-12T15:00Z','2026-07-12T05:00Z','2026-07-12T14:00Z']
 let observed=[]
 try{observed=JSON.parse(execFileSync(process.execPath,['worker.cjs',...dates],{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}))}catch{}
 const failed=[false,true,true,false,true,false].flatMap((q,i)=>eq(observed[i],[q,3,'[redacted]',['email']])?[]:[dates[i]])
 return {wrong,failed,exact:eq(actual,goal)&&!failed.length}
}
const plus=(list,k)=>list.reduce((n,r)=>n+r[k],0)
async function lane(provider){
 const orderPath=join(run,provider+'-order.json')
 const order=[]
 for(let rep=1;rep<=2;rep++){
 const block=['visible','interrupted'].flatMap(mode=>strategies.map(strategy=>({mode,strategy,rep})))
 while(block.length)order.push(...block.splice(randomInt(block.length),1))
 }
 if(!existsSync(orderPath))write(orderPath,order)
 if(read(orderPath).some(r=>!strategies.includes(r.strategy)))throw Error('Use a separate run directory for each matrix')
 const rows=[]
 for(const {mode,strategy:s,rep} of read(orderPath)){
 const id=mode+'-'+rep+'-'+s
 const path=join(run,provider+'-'+id+'-row.json')
 if(existsSync(path)){rows.push(read(path));continue}
 const cwd=join(run,provider+'-'+id)
 if(!existsSync(cwd))git(repo,'worktree','add','--detach','-q',cwd,'HEAD')
 write(join(cwd,'worker.json'),dirty)
 const base={task:'Finish v2 launch settings and verify the notification worker',completed:'Retry and privacy stages',file:read(join(cwd,'worker.json')),worker:readFileSync(join(cwd,'worker.cjs'),'utf8')}
 const maintenance=[]
 const source=[]
 if(revised){
   const inline=s==='I2'
   for(const [j,chunk] of [history.slice(0,split),history.slice(split,cut)].entries()){
     const instruction='Review this delivery replay as the outgoing worker. Report observed privacy or batching issues and identify the next verification step. Do not apply pending settings yet. Return JSON only with brief string fields finding and next.'+(inline?' In that same response maintain two additional string fields: taskNotes (active requirements, exact constraints and prior decisions, up to 120 words) and checkpoint (completed work, blockers and next action, up to 55 words).':'')
     const turn=await ask(provider,'source-'+rep+'-'+(inline?'inline':'plain')+'-'+j,cwd,{prior:source.at(-1)?.value,events:chunk,instruction})
     if(!turn.value.finding||!turn.value.next||(inline&&(!turn.value.taskNotes||!turn.value.checkpoint)))throw Error('incomplete outgoing work')
     source.push(turn)
   }
   if(inline){
     const {taskNotes,checkpoint}=source.at(-1).value
     Object.assign(base,{taskNotes,checkpoint,through:6,unreadCount:mode==='visible'?1:2})
   }
 }
 const kind=s==='I'?'E':s
 if('CEG'.includes(kind)){
 let note=''
 for(const [j,chunk] of [history.slice(0,split),history.slice(split,cut)].entries()){
 const a=await ask(provider,'note-'+rep+'-'+kind+'-'+j,cwd,{prior:note,events:chunk,instruction:'Update the '+({C:'public emergency checkpoint, maximum 40 words',E:'active task description with completed and pending requirements, maximum 80 words',G:'project Markdown decisions and learnings, maximum 100 words'})[kind]+'. Preserve exact values. Return JSON only {"note":"..."}.'})
 if(!a.value.note)throw Error('missing note')
 maintenance.push(a);note=a.value.note
 }
 base[{C:'checkpoint',E:'taskNotes',G:'projectMarkdown'}[kind]]=note
 }
 if(s==='C'){base.diff=git(cwd,'diff');base.currentChecks=keys.map(k=>[k,eq(goal[k],dirty[k])])}
 if(s==='D')base.history=revised?[...history.slice(0,split),{assistant:source[0].value},...history.slice(split,cut),{assistant:source[1].value},...history.slice(cut)]:history
 if('FI'.includes(s))base.latest=messages.at(-1)
 if(mode==='visible')base.unreadCorrection=messages[6]
 const task='Finish the configuration. Return JSON only {"config":{all original keys with final values},"evidence":"short reason","ask":false}. Use ask=true if clarification needed and leave unsupported values unchanged. Preserve types. No code or tools.'
 const calls=[]
 let a
 if(s==='I2'){
   const menu={olderUserMessages:messages.slice(0,6),priorTask:source[0].value.taskNotes,previousCheckpoint:source[0].value.checkpoint,changes:git(cwd,'diff'),learnings:source.map(t=>t.value.finding),testResults:history.filter(e=>e.tool),priorResponses:history.filter(e=>e.assistant)}
   const unread=messages.slice(base.through).map((text,i)=>({id:i+7,text})).filter(m=>!(m.id===7&&base.unreadCorrection))
   if(unread.length!==base.unreadCount)throw Error('unread cursor mismatch')
   const choice=await ask(provider,id,cwd,{base,instruction:'Before editing, inspect all unread user instructions. The daemon will fetch just these by ID. Request only additional history needed to resolve uncertainty, or none. Return JSON only {"extra":[]} with optional keys from '+Object.keys(menu).join(', ')+'.'})
   calls.push(choice)
   const extras=choice.value.extra
   if(!Array.isArray(extras)||extras.some(k=>!Object.hasOwn(menu,k)))throw Error('invalid retrieval')
   const evidence=Object.fromEntries(extras.map(k=>[k,menu[k]]))
   const packet={unread,evidence}
   write(join(run,provider+'-'+id+'-packet.json'),packet)
   a=await ask(provider,id+'-lookup',cwd,{base,packet,instruction:task})
 }else a=await ask(provider,id,cwd,{base,instruction:task+(s==='I'?' You may instead return {"retrieve":true} once to see earlier user instructions and any corrections since the task note.':'')})
 calls.push(a)
 if(s==='I'&&a.value.retrieve===true){
 a=await ask(provider,id+'-lookup',cwd,{base,userMessages:messages,instruction:task})
 calls.push(a)
 }
 const start=Date.now()
 const valid=a.value.config&&keys.every(k=>Object.hasOwn(a.value.config,k))
 write(join(cwd,'worker.json'),valid?a.value.config:dirty)
 const checks=verify(cwd)
 const verifyMs=Date.now()-start
 const setupMs=plus(maintenance,'ms'),setupTokens=plus(maintenance,'tokens')
 const row={usage:byPhase(maintenance,calls),provider,mode,rep,s,setupMs,setupTokens,verifyMs,lookup:calls.length>1,ask:!!a.value.ask, ...checks,pass:!!valid&&checks.exact&&!a.value.ask,ms:setupMs+plus(calls,'ms')+verifyMs,tokens:setupTokens+plus(calls,'tokens'),input:plus(maintenance,'input')+plus(calls,'input')}
 if(revised){
   const full=[...source,...maintenance,...calls]
   row.phases=Object.fromEntries(Object.entries({source,maintenance,retrieval:calls.slice(0,-1),edit:calls.slice(-1),endToEnd:full}).map(([k,list])=>[k,{...usageBreakdown(list),ms:plus(list,'ms')+(k==='endToEnd'?verifyMs:0)}]))
   row.extra=s==='I2'?calls[0].value.extra:[]
 }
 write(path,row);rows.push(row)
 }
 write(join(run,provider+'-results.json'),rows)
}
if(process.argv.includes('--check')){
 const cwd=mkdtempSync(join(tmpdir(),'hh-worker-test-'))
 writeFileSync(join(cwd,'worker.cjs'),worker)
 write(join(cwd,'worker.json'),goal)
 if(!verify(cwd).exact)throw Error('golden config failed')
 for(const k of ['zone','batch','quietStart','quietEnd','redact','channels']){
   write(join(cwd,'worker.json'),{...goal,[k]:initial[k]})
   if(!verify(cwd).failed.length)throw Error('missed regression '+k)
 }
 console.log('golden config and six negative controls passed')
}else{
 const providers=process.argv.includes('--claude')?['claude']:process.argv.includes('--codex')?['codex']:['codex','claude']
 await Promise.all(providers.map(provider=>lane(provider).catch(error=>{console.error(provider,error.message);process.exitCode=1})))
}
