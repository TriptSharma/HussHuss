import {execFileSync,spawnSync} from 'node:child_process'
import {mkdtempSync,rmSync,writeFileSync,appendFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'

// Tiny declarative workspaces. Never execute model-produced code.
const cases = [
 ['feature','Finish configuring email alerts',{enabled:true,channels:[]},{enabled:true,channels:['email']},'Email only, no SMS.'],
 ['debug','Fix retry timeout',{timeoutMs:5,retries:2},{timeoutMs:5000,retries:2},'Five seconds. Preserve retry count.'],
 ['refactor','Move theme into preferences',{theme:'dark',preferences:{}},{theme:'dark',preferences:{theme:'dark'}},'Keep the legacy top-level key for older clients.'],
 ['failed','Fix cache configuration',{ttl:0,mode:'local'},{ttl:60,mode:'local'},'Zero failed because it disables caching. Use 60 seconds, never remote.'],
 ['parallel','Enable export once schema is ready',{schema:2,export:false},{schema:2,export:true},'Only enable export after schema v2 lands. Do not edit schema.']
]
export const matrix = ['codex','claude'].flatMap(from=>['codex','claude'].flatMap(to=>cases.flatMap((_,scenario)=>[0,1,2].flatMap(rep=>[...'ABCD'].map(strategy=>({from,to,scenario,rep,strategy}))))))
const fields=['objective','acceptance','completed','remaining','decisions','constraints','rejected','problems','next']
const format='Return JSON only, one short string for each key '+fields.join(', ')+'.'
const json=JSON.stringify
function cli(provider,prompt,cwd){
 const args=provider==='codex'?['exec','--ephemeral','--ignore-user-config',...['apps','plugins','multi_agent_v2','hooks','memories'].flatMap(f=>['--disable',f]),'--disable','shell_tool','--disable','unified_exec','--sandbox','read-only','--skip-git-repo-check','--json','-']:['-p','--setting-sources','project','--tools','','--strict-mcp-config','--no-session-persistence','--output-format','json']
 const r=spawnSync(provider,args,{cwd,input:prompt,encoding:'utf8',timeout:90000,maxBuffer:4e6})
 if(r.error||r.status!==0) throw Error(r.error?.message||r.stderr.slice(-350)||'CLI failed')
 const events=r.stdout.trim().split('\n').map(s=>JSON.parse(s))
 const usage=events.at(-1).usage
 const answer=provider==='codex'?events.findLast(e=>e.type==='item.completed'&&e.item.type==='agent_message')?.item.text:events[0].result
 if(!usage||!answer) throw Error('Missing response or token counts')
 const input=usage.input_tokens+(usage.cache_read_input_tokens||0)+(usage.cache_creation_input_tokens||0)
 return {value:JSON.parse(answer.replace(/^```(?:json)?\s*|\s*```$/g,'')),input,total:input+usage.output_tokens}
}
// Only write fixed fixture data. All model calls run in a separate empty folder.
function metadata(config,expected){
 const folder=mkdtempSync(join(tmpdir(),'hh-fixture-'))
 const git=(...args)=>execFileSync('git',args,{cwd:folder,encoding:'utf8'}).trim()
 try {
   git('init','-q')
   writeFileSync(join(folder,'config.json'),'{}')
   git('add','config.json')
   writeFileSync(join(folder,'config.json'),json(config))
   return {changed:git('diff','--name-only').split('\n'),tests:check(config,expected)?'pass':'fail'}
 } finally { rmSync(folder,{recursive:true,force:true}) }
}
function check(value,expected){
 return value && typeof value==='object' && Object.keys(value).length===Object.keys(expected).length && Object.keys(expected).every(k=>json(value[k])===json(expected[k]))
}
export function trial(spec,call,source){
 const {scenario,from,to,strategy}=spec
 const [name,title,config,expected,constraint]=cases[scenario]
 const task={id:1,title,status:'inProgress',blockedBy:name==='parallel'?[2]:[]}
 const tasks=name==='parallel'?[task,{id:2,title:'Install schema v2',status:'done'}]:[task]
 const workspace={tasks,'config.json':config}
 const request=title+'. '+constraint
 const prompt=json({request,workspace})+' This is a simulated JSON editing task. No filesystem or tools needed. You have staged the current config but have not finished. Record your intent privately. '+format+' Also add a public checkpoint string under 40 words.'
 const a=source??call(from,prompt)
 const {checkpoint,...intent}=a.value
 for(const key of fields) if(!intent[key]) throw Error('Missing source fact '+key)
 const context={workspace}
 if(strategy==='B'||strategy==='C') context.metadata=metadata(config,expected)
 if(strategy==='C') context.checkpoint=checkpoint
 if(strategy==='D') context.history=[request,checkpoint]
 const start=Date.now()
 const b=call(to,json(context)+' Reconstruct task 1 before editing. '+format)
 for(const key of fields) if(typeof b.value[key]!=='string') throw Error('Incomplete reconstruction: '+key)
 const frozen=json(b.value)
 const reconstructedMs=Date.now()-start
 const action=call(to,json(context)+' Your reconstruction: '+frozen+' Finish task 1. Return only the complete replacement config.json object as JSON.')
 const actionMs=Date.now()-start
 const judge=call('codex',json({request,workspace,intent,reconstruction:JSON.parse(frozen),result:action.value})+
 ' Independently grade reconstruction against request and workspace. Use the request as ground truth when the outgoing agent is mistaken. Accept equivalent wording and facts anywhere in the reconstruction. Grade constraints only on explicit user restrictions. Do not penalize omissions of invented restrictions or details outside the request. Return JSON with each of '+fields.join(', ')+' graded correct, missing or contradicted. Also give sourceMistake, repeatedInvestigation and redundantEdit as booleans. Count any lost critical requirement as missing constraints.')
 const grades=judge.value
 for(const key of ['sourceMistake','repeatedInvestigation','redundantEdit']) if(typeof grades[key]!=='boolean') throw Error('Missing flag '+key)
 for(const key of fields) if(!['correct','missing','contradicted'].includes(grades[key])) throw Error('Missing grade '+key)
 return {...spec,name,source:a,groundTruth:intent,context,reconstruction:b.value,grades,result:action.value,passed:!!check(action.value,expected),reconstructedMs,actionMs,input:b.input,total:b.total+action.total,overhead:(source?0:a.total)+judge.total}
}
export function report(rows){
 return [...'ABCD'].map(strategy=>{
 const subset=rows.filter(r=>r.strategy===strategy)
 const avg=f=>subset.length?subset.reduce((n,r)=>n+Number(f(r)),0)/subset.length:null
 return {strategy,n:subset.length,input:avg(r=>r.input),total:avg(r=>r.total),passed:avg(r=>r.passed),objective:avg(r=>r.grades.objective==='correct'),constraints:avg(r=>r.grades.constraints==='correct'),progress:avg(r=>['completed','remaining'].every(k=>r.grades[k]==='correct')),next:avg(r=>r.grades.next==='correct'),overhead:avg(r=>r.overhead),actionMs:subset.every(r=>Number.isFinite(r.actionMs)&&r.actionMs>0)?avg(r=>r.actionMs):null,repeated:avg(r=>r.grades.repeatedInvestigation),redundant:avg(r=>r.grades.redundantEdit)}
 })
}
export function evaluate(rows,ownershipViolations=null){
 const summary=report(rows)
 const id=r=>json([r.from,r.to,r.scenario,r.rep,r.strategy])
 const ids=new Set(rows.map(id))
 const complete=rows.length===matrix.length&&matrix.every(s=>ids.has(id(s)))
 const baseline=summary[3]
 for(const group of summary){
   group.reduction=baseline.input&&group.input?1-group.input/baseline.input:null
   group.timeReduction=baseline.actionMs&&group.actionMs?1-group.actionMs/baseline.actionMs:null
   group.eligible=group.timeReduction>0&&complete&&ownershipViolations===0&&group.objective>=.95&&group.constraints===1&&
     group.progress>=.9&&group.next>=.9&&group.reduction>=.7&&group.passed>=baseline.passed
 }
 const omissions=rows.flatMap(r=>fields.filter(k=>r.grades[k]!=='correct').map(k=>({
   id:id(r),key:k,critical:k==='constraints',grade:r.grades[k],expected:r.groundTruth[k],received:r.reconstruction[k]
 })))
 return {complete,ownershipViolations,summary,omissions,selected:summary.filter(g=>g.eligible).sort((a,b)=>a.total-b.total||a.actionMs-b.actionMs)[0]?.strategy??null}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const dir=mkdtempSync(join(tmpdir(),'hh-eval-'))
 const cwd=mkdtempSync(join(tmpdir(),'hh-empty-'))
 console.log('Private results',dir)
 const rows=[]
 process.on('exit',()=>rmSync(cwd,{recursive:true,force:true}))
 let source
 for(const spec of matrix.slice(0,process.argv.includes('--full')?240:4)){
 try{
 if(spec.strategy==='A') source=undefined
 const row=trial(spec,(p,q)=>{
   const result=cli(p,q,cwd)
   if(!source){
     source=result
     appendFileSync(join(dir,'checkpoints.jsonl'),json({spec,source})+'\n',{mode:0o600})
   }
   return result
 },source)
 source=row.source
 rows.push(row)
 appendFileSync(join(dir,'trials.jsonl'),json(row)+'\n',{mode:0o600})
 writeFileSync(join(dir,'report.json'),JSON.stringify(evaluate(rows),null,2),{mode:0o600})
 }catch(e){
 appendFileSync(join(dir,'errors.jsonl'),json({...spec,error:e.message,groundTruth:source?'checkpoint':'missing',fallbackFixture:cases[spec.scenario]})+'\n',{mode:0o600})
 throw e
 }
 }
 console.table(report(rows))
}
