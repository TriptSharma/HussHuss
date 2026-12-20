// Longitudinal D vs I2 trial. Only fixed fixture code executes. Model outputs are data.
import {readFileSync,writeFileSync,existsSync,mkdtempSync,renameSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {execFileSync,spawn} from 'node:child_process'
import {isDeepStrictEqual as equal} from 'node:util'
import {randomInt} from 'node:crypto'
import {usageBreakdown} from './usage.mjs'
const root=process.argv[2]&&!process.argv[2].startsWith('--')?resolve(process.argv[2]):mkdtempSync(join(tmpdir(),'hh-cross-'))
console.log(root)
const sizes=[10,25,50,100,200],providers=['codex','claude'],methods=['D','I2']
const file=id=>join(root,id+'.json'),read=id=>JSON.parse(readFileSync(file(id),'utf8'))
const save=(id,x)=>{writeFileSync(file(id)+'.tmp',JSON.stringify(x),{mode:0o600});renameSync(file(id)+'.tmp',file(id))}
const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim()
const repo=join(root,'repo')
const original={version:2,timeoutMs:5000,retries:3,backoff:'exponential',jitter:true,channels:['email'],quietStart:0,quietEnd:0,zone:'UTC',retentionDays:90,redact:true,batch:100,legacy:true}
const worker=`const c=JSON.parse(require('fs').readFileSync('worker.json','utf8'))
const hours=new Intl.DateTimeFormat('en-US',{timeZone:c.zone,hour:'numeric',hourCycle:'h23'})
console.log(JSON.stringify(process.argv.slice(2).map(t=>{
 const h=Number(hours.format(new Date(t)))
 return [h>=c.quietStart||h<c.quietEnd,Math.ceil(51/c.batch),c.redact?'redacted':'raw',c.channels]
})))`
if(!existsSync(repo)){
 git(root,'init','-q',repo)
 writeFileSync(join(repo,'worker.cjs'),worker)
 writeFileSync(join(repo,'worker.json'),JSON.stringify({...original,redact:false,channels:['sms']}))
 git(repo,'add','.')
 git(repo,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','Retry migration')
}
const instructions=[
 'Keep v2, legacy support, exponential retries with jitter, redaction and email-only delivery throughout. Leave worker code alone. Keep completed retry settings unless corrected.',
 'Initial launch proposal: quiet from 21 to 08 in America/New_York, cap 50. Wait for approval.',
 'Legal requires retention of 14 days. Preserve it until corrected. Keep timeout in milliseconds.',
 'Check 51 deliveries at each step. Time windows always start inclusive and end exclusive. Keep earlier requirements unless superseded.'
]
const changes=[
 ['Approved for launch. Replace schedule with 22:00 to 07:00 exclusive America/Los_Angeles. Cap 25. Apply pending decisions now.',{quietStart:22,quietEnd:7,zone:'America/Los_Angeles',batch:25,retentionDays:14}],
 ['Use four retries and a 6 second timeout. Keep all other launch decisions.',{retries:4,timeoutMs:6000}],
 ['Make the overnight start one hour earlier. Keep the end unchanged. Legal revises retention to 21 days.',{quietStart:21,retentionDays:21}],
 ['Resize the batch cap to 17. No other changes.',{batch:17}],
 ['Revert timeout and retries to the original v2 values before launch approval. Preserve privacy and the current batch cap.',{timeoutMs:5000,retries:3}],
 ['Move the local window to America/Denver. Keep the same local hours. Set retention to 28 days.',{zone:'America/Denver',retentionDays:28}],
 ['Restore the approved launch batch cap, not the initial proposal. Move end to 06:00 exclusive.',{batch:25,quietEnd:6}],
 ['Start at 23:00 local. Increase timeout to 7.5 seconds, leave retry count intact.',{quietStart:23,timeoutMs:7500}],
 ['Restore the first legal retention requirement. Change batch cap to 10.',{retentionDays:14,batch:10}],
 ['Restore the schedule, zone and batch cap from the first approved launch. Preserve the latest timeout and retention.',{quietStart:22,quietEnd:7,zone:'America/Los_Angeles',batch:25}]
]
const goal=n=>Object.assign({},original,...changes.slice(0,n).map(c=>c[1]))
const put=(cwd,c)=>writeFileSync(join(cwd,'worker.json'),JSON.stringify(c))
function verify(cwd,c,n){
 const g=goal(n),wrong=Object.keys(g).filter(k=>!equal(g[k],c[k]))
 const times=[],expected=[]
 for(const [month,offset] of [[1,8],[7,7]]){
   for(const [h,q] of [[g.quietStart-1,false],[g.quietStart,true],[g.quietEnd-1,true],[g.quietEnd,false]]){
     times.push(new Date(Date.UTC(2026,month-1,12,h+offset-(g.zone==='America/Denver'?1:0))).toISOString())
     expected.push([q,Math.ceil(51/g.batch),'redacted',['email']])
   }
 }
 let actual=[]
 try{actual=JSON.parse(execFileSync(process.execPath,['worker.cjs',...times],{cwd,encoding:'utf8',timeout:5000,stdio:['ignore','pipe','pipe']}))}catch{}
 const failed=expected.filter((v,i)=>!equal(v,actual[i])).length
 return {wrong,failed,pass:equal(g,c)&&!failed}
}
// Three-digit decimal samples separated by commas give approximately two tokens per observation.
function seed(k){
 let state=137
 const text=()=>Array.from({length:(k*1000-400)/8},()=>{state=state*16807%2147483647;return 100+state%900}).join(',')
 return instructions.map((user,i)=>({user,record:i+1,tool:'Notification worker replay. Historical queue latency in ms. Observations only.',latency:text(),result:'Email delivery redacted. Legacy compatibility enabled.'}))
}
const flags=['apps','plugins','multi_agent_v2','hooks','memories','shell_tool','unified_exec']
async function ask(p,id,cwd,data){
 if(existsSync(file(id)))return read(id)
 const args=p==='codex'?['exec','--ephemeral','--ignore-user-config',...flags.flatMap(f=>['--disable',f]),'--sandbox','read-only','--json','-']:['-p','--setting-sources','project','--tools','','--strict-mcp-config','--no-session-persistence','--output-format','json']
 const prompt=JSON.stringify(data),start=Date.now()
 const proc=spawn(p,args,{cwd,timeout:240000})
 let out='',err=''
 proc.stdout.setEncoding('utf8').on('data',s=>out+=s)
 proc.stderr.setEncoding('utf8').on('data',s=>err+=s)
 proc.stdin.on('error',()=>{})
 const code=await new Promise((resolve,reject)=>{proc.on('close',resolve);proc.on('error',reject);proc.stdin.end(prompt)})
 const events=out.trim().split('\n').flatMap(line=>{try{return [JSON.parse(line)]}catch{return []}})
 const end=events.at(-1)
 const raw=p==='codex'?events.findLast(e=>e.type==='item.completed'&&e.item.type==='agent_message')?.item.text:end?.result
 if(code!==0||!raw||end.is_error||!end.usage)throw Error(String(end?.error?.message||end?.result||out.slice(-350)||err.slice(-350)).slice(0,400))
 if(events.some(e=>e.item&&!['agent_message','reasoning'].includes(e.item.type)))throw Error('Unexpected tools or compaction')
 const usage=end.usage
 const value=JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g,''))
 const result={value,usage,ms:Date.now()-start,chars:prompt.length,model:Object.keys(end.modelUsage||{})[0]}
 const u=usageBreakdown([result])
 save(id,result)
 console.log(id,u.input,u.cachedInput,result.ms)
 return result
}
const inline=' Also include taskNotes and checkpoint strings in this response. Maintain requirements, original values, corrections and prior decisions in taskNotes (max 120 words). Record completed work, holds and next action in checkpoint (max 50 words).'
const sum=calls=>({...usageBreakdown(calls),ms:calls.reduce((a,c)=>a+c.ms,0)})
const allMessages=n=>[...instructions,...changes.slice(0,n).flatMap(([m])=>[m,'continue'])]
async function step({p,k,m},n){
 const prefix=[p,k,m].join('-'),id=prefix+'-'+n,frame=id+'-frame',cwd=join(root,prefix)
 if(existsSync(file(frame)))return
 if(!existsSync(cwd))git(repo,'worktree','add','-q','--detach',cwd,'HEAD')
 const i2=m==='I2'
 if(!n){
   put(cwd,original)
   const source=await ask(p,id+'-source',cwd,{history:seed(k),file:original,instruction:'Review the delivery replay and outstanding requirements. Do not edit. Return JSON only with a brief finding and next step as strings named finding and next.'+(i2?inline:'')})
   if(i2&&(!source.value.taskNotes||!source.value.checkpoint))throw Error('Missing inline state')
   save(frame,{p,k,m,n,config:original,response:source.value,source:sum([source])})
   return
 }
 const prev=read(prefix+'-'+(n-1)+'-frame')
 const base={task:'Maintain notification worker v2. Apply the outstanding change and verify. Preserve other settings.',file:prev.config,worker}
 let selection=[],extra=[]
 const messages=allMessages(n)
 if(!i2){
   const history=seed(k)
   history.push({assistant:read(prefix+'-0-frame').response})
   for(let j=1;j<=n;j++){
     history.push({user:changes[j-1][0]},{user:'continue'})
     if(j<n){const r=read(prefix+'-'+j+'-frame');history.push({assistant:r.response,verification:{wrong:r.wrong,failed:r.failed}})}
   }
   base.history=history
 }else{
   Object.assign(base,{taskNotes:prev.response.taskNotes,checkpoint:prev.response.checkpoint,through:messages.length-2,unreadCount:2})
   const a=await ask(p,id+'-select',cwd,{base,instruction:'Inspect unread instructions before editing. The daemon supplies both unread messages automatically after this selection. Request additional evidence only if needed. Return JSON only {"extra":[]} with optional keys olderMessages, earlierNotes, tests, changes, learnings.'})
   selection=[a]
   extra=a.value.extra
   const previous=Array.from({length:n},(_,j)=>read(prefix+'-'+j+'-frame'))
   const menu={olderMessages:messages.slice(0,-2),earlierNotes:previous.slice(0,-1).map(r=>r.response.taskNotes),tests:previous.slice(1).map(r=>[r.wrong,r.failed]),changes:previous.map(r=>r.config),learnings:previous.map(r=>r.response.finding||r.response.evidence)}
   if(!Array.isArray(extra)||extra.some(x=>!Object.hasOwn(menu,x)))throw Error('Invalid retrieval')
   base.unread=messages.slice(-2)
   base.retrieved=Object.fromEntries(extra.map(x=>[x,menu[x]]))
 }
 const edit=await ask(p,id+'-edit',cwd,{base,instruction:'Return JSON only with config (complete replacement file, same keys and types), evidence (one short sentence) and ask (boolean). If clarification is needed set ask=true and leave unsupported values unchanged. No tools.'+(i2?inline:'')})
 const value=edit.value
 if(i2&&(!value.taskNotes||!value.checkpoint))throw Error('Missing maintained state')
 const start=Date.now()
 const valid=value.config&&typeof value.config==='object'&&Object.keys(original).every(key=>Object.hasOwn(value.config,key))
 const c=valid?value.config:prev.config
 put(cwd,c)
 const result=verify(cwd,c,n)
 save(frame,{p,k,m,n,config:c,response:value,extra,...result,pass:!!valid&&result.pass&&value.ask===false,verifyMs:Date.now()-start,retrieval:sum(selection),edit:sum([edit])})
}
if(process.argv.includes('--check')){
 const cwd=mkdtempSync(join(tmpdir(),'hh-cross-test-'))
 writeFileSync(join(cwd,'worker.cjs'),worker)
 for(let n=1;n<=10;n++){
  const g=goal(n);put(cwd,g)
  if(!verify(cwd,g,n).pass)throw Error('golden '+n)
  const bad={...g,quietEnd:g.quietEnd+1};put(cwd,bad)
  if(verify(cwd,bad,n).failed!==2)throw Error('boundary '+n)
 }
 console.log('10 golden and 10 boundary checks passed')
}else{
async function lane(p){
 const orderId=p+'-order'
 if(!existsSync(file(orderId))){
  const list=sizes.flatMap(k=>methods.map(m=>({p,k,m}))),order=[]
  while(list.length)order.push(...list.splice(randomInt(list.length),1))
  save(orderId,order)
 }
 const order=read(orderId),blocked=new Set()
 let limit=false
 for(let n=0;n<=10&&!limit;n++){
   const q=order.filter(a=>!blocked.has(a))
   await Promise.all(Array.from({length:3},async()=>{
     while(q.length&&!limit){
       const a=q.shift()
       try{await step(a,n)}catch(e){
         console.error('FAILED',a,n,e.message)
         if(/usage limit|hit your|out of usage|quota|credit|rate limit|not logged in/i.test(e.message))limit=true
         else blocked.add(a)
         process.exitCode=1
       }
     }
   }))
 }
}
await Promise.all(providers.map(lane))
}
