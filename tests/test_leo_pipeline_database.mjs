// Real PostgreSQL in isolated WASM memory. No production customer data or network.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from './db/node_modules/@electric-sql/pglite/dist/index.js';
import {preparePipelineRecord,pipelineTransition,pipelineQuestions} from '../cloudflare/leo-pipeline.mjs';
import worker from '../cloudflare/pages-leo-audio-worker.mjs';
const migration=await readFile(new URL('../supabase/migrations/20261127160000_leo_inbound_pipeline.sql',import.meta.url),'utf8');
async function database(){
 const db=new PGlite();
 await db.exec(`
 create role anon;create role authenticated;create role service_role bypassrls;
 create table public.crm_leads(id uuid primary key,company text not null,contact text,source text not null,source_id text,need text,status text not null,owner text,consent_record jsonb,updated_at timestamptz default now(),unique(source,source_id));
 create table public.crm_opportunities(id uuid primary key,lead_id uuid not null references crm_leads(id),platform text not null,state text not null,evidence jsonb,updated_at timestamptz default now());
 create table public.crm_approvals(id uuid primary key,scope text not null,approved_by text not null,status text not null,evidence jsonb);
 create table public.crm_proposals(id uuid primary key,opportunity_id uuid not null references crm_opportunities(id),status text not null,scope jsonb,quote jsonb,approval_id uuid references crm_approvals(id));
 create table public.crm_followups(id uuid primary key,opportunity_id uuid not null references crm_opportunities(id),scheduled_at timestamptz not null,status text not null,idempotency_key text unique,stop_reason text);
 create table public.crm_events(id uuid primary key default gen_random_uuid(),event_type text not null,entity_type text,entity_id uuid,idempotency_key text not null unique,payload jsonb);
 create function public.claim_crm_jobs(text,integer,integer) returns void language sql security definer as 'select';
 grant all on all tables in schema public to service_role;
 alter table public.crm_leads enable row level security;
 alter table public.crm_events enable row level security;
 `);
 await db.exec(migration);return db;
}
function record(){return preparePipelineRecord({id:crypto.randomUUID(),version:1,company:'Isolated fixture',contact:'',source:'LEO_INBOUND_V1',need:'Solicitudes',
  answers:Object.fromEntries(pipelineQuestions.map(([key])=>[key,{value:'Fixture '+key,source:'CUSTOMER_VERBATIM'}])),followups:[],closure:null,consent:{externalFollowupAuthorized:false},processedMessageIds:[]});}
const save=(db,rec,expected,key)=>db.query('select public.save_leo_inquiry($1::jsonb,$2,$3) as record',[JSON.stringify(rec),expected,key]);
test('isolated full journey persists browser owner approval, retry-safe closure and internal delivery handoff',async()=>{
 const db=await database(),originalFetch=globalThis.fetch,kv=new Map();
 const origin='https://boltech-group.pages.dev';
 const env={LEO_PIPELINE_ENABLED:'true',SUPABASE_SERVICE_ROLE_KEY:'isolated-service-key-not-production',LEO_PLATFORM_TOKEN:'isolated-owner-key-not-production',
  COMMERCE:{get:async key=>kv.get(key)||null,put:async(key,value)=>kv.set(key,value),delete:async key=>kv.delete(key),
   list:async({prefix='',limit=100}={})=>({keys:[...kv.keys()].filter(key=>key.startsWith(prefix)).slice(0,limit).map(name=>({name})),list_complete:true})}};
 // Only the REST transport is replaced. Requests use the real Pages handlers,
 // owner cookies, encryption, transitions and PostgreSQL migration in memory.
 // No request reaches the network or inserts a fixture into production.
 let blockedExternalCalls=0;
 globalThis.fetch=async(url,options)=>{
  const parsed=new URL(url);
  if(parsed.origin!=='https://uxwfqhromoicrwzyylbn.supabase.co'){blockedExternalCalls++;throw Error('External action forbidden in isolated QA');}
  let data;
  if(parsed.pathname.endsWith('/rpc/save_leo_inquiry')){
   const args=JSON.parse(options.body);
   data=(await db.query('select public.save_leo_inquiry($1::jsonb,$2,$3) as result',[JSON.stringify(args.p_record),args.p_expected_version,args.p_event_key])).rows[0].result;
  }else if(parsed.pathname.endsWith('/crm_leads')){
   const id=parsed.searchParams.get('id')?.slice(3);
   data=id?(await db.query("select leo_record from public.crm_leads where id=$1 and source='LEO_INBOUND_V1'",[id])).rows:
    (await db.query("select leo_record from public.crm_leads where source='LEO_INBOUND_V1' order by updated_at desc limit 50")).rows;
  }else if(parsed.pathname.endsWith('/crm_events')){
   data=(await db.query('select payload from public.crm_events where entity_type=$1 and entity_id=$2 and idempotency_key=$3 limit 1',[
    parsed.searchParams.get('entity_type').slice(3),parsed.searchParams.get('entity_id').slice(3),parsed.searchParams.get('idempotency_key').slice(3)])).rows;
  }else throw Error('Unexpected database route in isolated QA');
  return Response.json(data);
 };
 const request=(path,{body,cookie='',headers={}}={})=>worker.fetch(new Request(origin+path,{
  method:body?'POST':'GET',headers:{Origin:origin,'Content-Type':'application/json',Cookie:cookie,...headers},
  ...(body?{body:JSON.stringify(body)}:{})}),env);
 const json=async(response,status=200)=>{const body=await response.json();assert.equal(response.status,status,JSON.stringify(body));return body;};
 try{
  const intake={requestId:crypto.randomUUID(),language:'en',company:'Isolated QA realtor',contact:'QA fixture',email:'qa@example.invalid',website:'',consent:true,
   need:'Track property inquiries and prepare an internal next step for the owner.'};
  const first=await request('/api/leo-public-intake',{body:intake});
  let customerCookie=first.headers.get('Set-Cookie').split(';')[0];
  const initial=await json(first),id=initial.reference;
  assert.equal(initial.persistence,'SUPABASE_CONFIRMED');
  assert.equal((await json(await request('/api/leo-public-intake',{body:intake}))).reference,id);
  let questionKey=initial.questionKey;
  const answers={currentProcess:'The owner copies property inquiries into a spreadsheet.',tools:'Website and spreadsheet.',volume:'Five inquiries per day.',
   goal:'Each inquiry has one owner and a recorded next step.',limits:'Never send messages, make commitments or take payments.',budget:'Unknown.',timeline:'Unknown.',decisionMaker:'Owner.'};
  for(let step=0;questionKey!=='review'&&step<10;step++){
   assert.ok(answers[questionKey],questionKey);
   const response=await request('/api?leo_sales=1',{cookie:customerCookie,body:{language:'en',pipelineConsent:true,
    answerTo:questionKey,message:answers[questionKey],messageId:crypto.randomUUID()}});
   customerCookie=response.headers.get('Set-Cookie').split(';')[0];
   const next=await json(response);assert.equal(next.reference,id);questionKey=next.questionKey;
  }
  assert.equal(questionKey,'review');
  const restored=await json(await request('/api/leo-pipeline-session',{cookie:customerCookie}));
  assert.equal(restored.active,true);assert.equal(restored.questionKey,'review');
  await json(await request('/api/leo-pipeline'),401);
  await json(await request('/api/leo-pipeline',{cookie:customerCookie}),401);
  const login=await request('/api/leo-owner-session',{body:{},headers:{Authorization:'Bearer '+env.LEO_PLATFORM_TOKEN}});
  assert.equal((await json(login)).authenticated,true);
  const ownerCookie=login.headers.get('Set-Cookie').split(';')[0];
  assert.equal((await json(await request('/api/leo-owner-session',{cookie:ownerCookie}))).authenticated,true);
  let rec=(await json(await request('/api/leo-pipeline?id='+id,{cookie:ownerCookie}))).record;
  assert.equal(rec.qualification.status,'READY_FOR_REVIEW');
  const ownerAction=async(action)=>{
   const body={id,expectedVersion:rec.version,requestId:crypto.randomUUID(),...action};
   const result=await json(await request('/api/leo-pipeline',{cookie:ownerCookie,body}));
   rec=result.record;return body;
  };
  await ownerAction({action:'proposal',scope:'Isolated QA: assign each inquiry and prepare its next step.',exclusions:answers.limits,amountCents:99000});
  const approval=await ownerAction({action:'approve',confirmed:true,proposalRevision:rec.proposal.revision});
  assert.equal(rec.approval.externalSendAuthorized,false);assert.equal(rec.followups.length,1);
  await ownerAction({action:'followup',note:'Internal QA reminder only.'});
  assert.equal(rec.followups.length,2);
  const closure=await ownerAction({action:'close',outcome:'WON',evidence:'Isolated fixture acceptance, not a real sale.',confirmed:true,customerAccepted:true});
  assert.equal(rec.status,'CLOSED');assert.equal(rec.closure.paymentVerified,false);
  assert.ok(rec.followups.every(item=>item.status==='STOPPED'&&item.providerReceipt===null));
  const handoff=await ownerAction({action:'handoff',confirmed:true,responsible:'Isolated QA delivery owner',nextStep:'Review the fixture scope in this isolated test.'});
  assert.equal(rec.deliveryHandoff.status,'INTERNAL_PLAN_RECORDED');assert.equal(rec.deliveryHandoff.deliveryStarted,false);
  assert.equal(rec.deliveryHandoff.externalMessagesSent,0);
  const version=rec.version,eventCount=(await db.query('select count(*)::int as n from public.crm_events')).rows[0].n;
  for(const body of [approval,closure,handoff]){
   const replay=await json(await request('/api/leo-pipeline',{cookie:ownerCookie,body}));
   assert.equal(replay.replayed,true);assert.equal(replay.record.version,version);
   assert.equal(replay.record.status,'CLOSED');assert.deepEqual(replay.record.deliveryHandoff,rec.deliveryHandoff);
  }
  await json(await request('/api/leo-pipeline',{cookie:ownerCookie,body:{...closure,evidence:'Changed retry payload'}}),409);
  assert.equal((await db.query('select count(*)::int as n from public.crm_events')).rows[0].n,eventCount);
  const saved=(await db.query('select leo_record from public.crm_leads where id=$1',[id])).rows[0].leo_record;
  assert.deepEqual(saved.deliveryHandoff,rec.deliveryHandoff);assert.equal(saved.version,version);
  for(const table of ['crm_leads','crm_opportunities','crm_proposals','crm_approvals'])
   assert.equal((await db.query('select count(*)::int as n from public.'+table)).rows[0].n,1,table);
  assert.equal((await db.query("select count(*)::int as n from public.crm_followups where status='STOPPED'")).rows[0].n,2);
  const summary=(await json(await request('/api/leo-pipeline?view=sales-summary',{cookie:ownerCookie}))).summary;
  assert.equal(summary.sampleCount,1);assert.equal(summary.counts.CLOSED_WON,1);assert.equal(summary.actualRevenueVerified,false);
  await json(await request('/api/leo-pipeline',{cookie:ownerCookie,body:handoff,headers:{Origin:'https://other.example.invalid'}}),403);
  const logout=await worker.fetch(new Request(origin+'/api/leo-owner-session',{method:'DELETE',headers:{Origin:origin,Cookie:ownerCookie}}),env);
  assert.equal((await json(logout)).authenticated,false);
  await json(await request('/api/leo-pipeline',{cookie:ownerCookie}),401);
  assert.equal(blockedExternalCalls,0);
 }finally{globalThis.fetch=originalFetch;await db.close();}
});
test('actual migration compiles and transactional save projects a qualified inquiry exactly once',async()=>{
 const db=await database();try{
  const rec=record(),key='chat:'+rec.id+':'+crypto.randomUUID();await save(db,rec,0,key);await save(db,rec,0,key);
  for(const table of ['crm_leads','crm_opportunities','crm_proposals','crm_events'])assert.equal((await db.query('select count(*)::int as n from public.'+table)).rows[0].n,1);
  await assert.rejects(save(db,{...rec,version:2},0,'different:'+crypto.randomUUID()),/INVALID_INQUIRY/);
  await assert.rejects(save(db,{...rec,version:2},1-1,'stale:'+crypto.randomUUID()),/INVALID_INQUIRY/);
 }finally{await db.close();}
});
test('real row versions reject competing updates and all projections roll back on a write failure',async()=>{
 const db=await database();try{
  const rec=record();await save(db,rec,0,'seed:'+rec.id);
  const next=pipelineTransition(rec,{action:'proposal',scope:'Un flujo',exclusions:'Sin cobros',amountCents:60000});await save(db,next,1,'update:'+rec.id);
  await assert.rejects(save(db,{...next,company:'Competing write'},1,'conflict:'+rec.id),/STALE_VERSION/);
  await db.exec("alter table public.crm_events add constraint fail_test check(event_type<>'LEO_INQUIRY_SAVED') not valid");
  const third=pipelineTransition(next,{action:'approve',confirmed:true,proposalRevision:next.proposal.revision});
  await assert.rejects(save(db,third,2,'fail:'+rec.id),/fail_test/);
  assert.equal((await db.query('select leo_version from public.crm_leads where id=$1',[rec.id])).rows[0].leo_version,2);
  assert.equal((await db.query('select count(*)::int as n from public.crm_approvals')).rows[0].n,0);
 }finally{await db.close();}
});
test('SQL enforces private RPCs, revokes legacy public claim, and keeps public rows hidden',async()=>{
 const db=await database();try{
  for(const role of ['anon','authenticated']){
   const result=await db.query("select has_function_privilege($1,'public.save_leo_inquiry(jsonb,integer,text)','EXECUTE') as save,has_function_privilege($1,'public.tick_leo_followups()','EXECUTE') as tick,has_function_privilege($1,'public.claim_crm_jobs(text,integer,integer)','EXECUTE') as claim",[role]);
   assert.deepEqual(result.rows[0],{save:false,tick:false,claim:false});
  }
  assert.equal((await db.query("select has_function_privilege('service_role','public.save_leo_inquiry(jsonb,integer,text)','EXECUTE') as ok")).rows[0].ok,true);
  const rec=record();await save(db,rec,0,'private:'+rec.id);await db.exec('grant select on public.crm_leads to anon;set role anon');
  assert.equal((await db.query('select count(*)::int as n from public.crm_leads')).rows[0].n,0);
 }finally{await db.close();}
});
test('proposal changes revoke prior approval in SQL and scheduled reminders never dispatch',async()=>{
 const db=await database();try{
  let rec=record();await save(db,rec,0,'seed:'+rec.id);
  rec=pipelineTransition(rec,{action:'proposal',scope:'Flujo',exclusions:'Sin pagos',amountCents:60000});await save(db,rec,1,'quote:'+rec.id);
  rec=pipelineTransition(rec,{action:'approve',confirmed:true,proposalRevision:rec.proposal.revision});await save(db,rec,2,'approve:'+rec.id);
  await db.exec("update public.crm_followups set scheduled_at=now()-interval '1 minute'");
  const tick=(await db.query('select public.tick_leo_followups() as result')).rows[0].result;
  assert.equal(tick.due,1);assert.equal(tick.externalMessagesSent,0);
  rec=pipelineTransition(rec,{action:'proposal',scope:'Nuevo alcance',exclusions:'Sin pagos',amountCents:70000});await save(db,rec,3,'edit:'+rec.id);
  assert.equal((await db.query('select status from public.crm_approvals')).rows[0].status,'REVOKED');
  assert.equal((await db.query('select approval_id from public.crm_proposals')).rows[0].approval_id,null);
  assert.equal((await db.query('select status from public.crm_followups')).rows[0].status,'STOPPED');
 }finally{await db.close();}
});
test('actual Pages HTTP routes persist to PostgreSQL, encrypt public session, protect review, resume bilingual forms and stop on withdrawal',async()=>{
 const db=await database(),originalFetch=globalThis.fetch,kv=new Map();
 const env={LEO_PIPELINE_ENABLED:'true',SUPABASE_URL:'https://uxwfqhromoicrwzyylbn.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'isolated-service-key-not-production',LEO_PLATFORM_TOKEN:'isolated-owner-key-not-production',
  COMMERCE:{get:async k=>kv.get(k)||null,put:async(k,v)=>kv.set(k,v),delete:async k=>kv.delete(k),list:async()=>({keys:[...kv.keys()].map(name=>({name}))})}};
 const auth={Origin:'https://boltech-group.pages.dev',Authorization:'Bearer '+env.LEO_PLATFORM_TOKEN,'Content-Type':'application/json'};
 let outsideCalls=0;
 globalThis.fetch=async(url,options)=>{
  const parsed=new URL(url);if(parsed.origin!==env.SUPABASE_URL){outsideCalls++;throw Error('Unexpected external action');}
  let data;
  if(parsed.pathname.endsWith('/rpc/save_leo_inquiry')){
   const args=JSON.parse(options.body);data=(await db.query('select public.save_leo_inquiry($1::jsonb,$2,$3) as result',[JSON.stringify(args.p_record),args.p_expected_version,args.p_event_key])).rows[0].result;
  }else if(parsed.pathname.endsWith('/crm_leads')){
   const id=parsed.searchParams.get('id')?.slice(3);
   data=id?(await db.query("select leo_record from public.crm_leads where id=$1 and source='LEO_INBOUND_V1'",[id])).rows:(await db.query("select leo_record from public.crm_leads where source='LEO_INBOUND_V1' order by updated_at desc limit 50")).rows;
  }else throw Error('Unexpected REST path');
  return Response.json(data);
 };
 try{
  let cookie='',answerTo='need',reference;const conversationId=crypto.randomUUID();
  const messages=['Necesito automatizar solicitudes entrantes',...pipelineQuestions.map(([key])=>'Detalle realista aislado: '+key)];
  for(const message of messages){
   const response=await worker.fetch(new Request('https://boltech-group.pages.dev/api?leo_sales=1',{method:'POST',headers:{Origin:'https://boltech-group.pages.dev','Content-Type':'application/json',Cookie:cookie},
    body:JSON.stringify({message,answerTo,conversationId,messageId:crypto.randomUUID(),pipelineConsent:true})}),env);
   assert.equal(response.status,200);const value=await response.json();reference=value.reference;answerTo=value.questionKey;cookie=response.headers.get('Set-Cookie').split(';')[0];
   assert.ok(!cookie.includes('Detalle'));assert.equal(value.persistence,'SUPABASE_CONFIRMED');
  }
  const anonymous=await worker.fetch(new Request('https://boltech-group.pages.dev/api/leo-pipeline'),env);assert.equal(anonymous.status,401);
  const list=await worker.fetch(new Request('https://boltech-group.pages.dev/api/leo-pipeline',{headers:auth}),env);assert.equal(list.status,200);let rec=(await list.json()).records[0];assert.equal(rec.id,reference);
  for(const action of [{action:'proposal',scope:'Un flujo confirmado',exclusions:'Sin pagos',amountCents:60000},{action:'approve',confirmed:true}]){
   const response=await worker.fetch(new Request('https://boltech-group.pages.dev/api/leo-pipeline',{method:'POST',headers:auth,body:JSON.stringify({...action,id:rec.id,requestId:crypto.randomUUID(),expectedVersion:rec.version,proposalRevision:rec.proposal.revision})}),env);
   assert.equal(response.status,200);rec=(await response.json()).record;
  }
  assert.equal(rec.followups[0].status,'PREPARED');
  const withdraw=await worker.fetch(new Request('https://boltech-group.pages.dev/api?leo_sales=1',{method:'POST',headers:{Origin:'https://boltech-group.pages.dev','Content-Type':'application/json',Cookie:cookie},body:JSON.stringify({message:'retirar consentimiento',messageId:crypto.randomUUID(),pipelineConsent:true,answerTo:'review'})}),env);
  assert.equal(withdraw.status,200);assert.match(withdraw.headers.get('Set-Cookie'),/Max-Age=0/);
  assert.equal((await db.query('select status from crm_followups')).rows[0].status,'STOPPED');
  const base='https://boltech-group.pages.dev';
  for(const language of ['es','en']){
   const formHeaders={Origin:base,'Content-Type':'application/json'};
   const requestId=crypto.randomUUID();
   const form={requestId,language,company:'QA workshop '+language,email:'qa-'+language+'@example.test',website:'',consent:true,
    need:language==='en'?'Automate incoming requests for price quotes.':'Automatizar solicitudes de cotización entrantes.'};
   const intake=()=>worker.fetch(new Request(base+'/api/leo-public-intake',{method:'POST',headers:formHeaders,body:JSON.stringify(form)}),env);
   const posted=await intake();assert.equal(posted.status,200);
   const saved=await posted.json();assert.equal(saved.persistence,'SUPABASE_CONFIRMED');
   assert.match(saved.reply,language==='en'?/^Saved\. How do you handle/:/^Guardado\. ¿Cómo realizás/);
   const formCookie=posted.headers.get('Set-Cookie').split(';')[0];
   assert.equal((await (await intake()).json()).reference,saved.reference);
   const restored=await worker.fetch(new Request(base+'/api/leo-pipeline-session',{headers:{Cookie:formCookie}}),env);
   const session=await restored.json();assert.equal(session.active,true);assert.equal(session.questionKey,saved.questionKey);
   assert.ok(saved.reply.endsWith(session.question[language]));
   const continued=await worker.fetch(new Request(base+'/api?leo_sales=1',{method:'POST',headers:{...formHeaders,Cookie:formCookie},body:JSON.stringify({
    language,message:language==='en'?'We register requests in a spreadsheet.':'Registramos las solicitudes en una hoja de cálculo.',
    messageId:crypto.randomUUID(),pipelineConsent:true,answerTo:session.questionKey})}),env);
   const next=await continued.json();assert.equal(continued.status,200);assert.equal(next.reference,saved.reference);
   assert.match(next.reply,language==='en'?/^Saved\. Which tools/:/^Guardado\. ¿Qué herramientas/);
   const owner=await worker.fetch(new Request(base+'/api/leo-pipeline?id='+saved.reference,{headers:auth}),env);
   const detail=(await owner.json()).record;assert.equal(detail.id,saved.reference);assert.equal(detail.company,form.company);
   assert.equal(detail.email,form.email);assert.equal(detail.processedMessageIds.length,2);
  }
  assert.equal(outsideCalls,0);
 }finally{globalThis.fetch=originalFetch;await db.close();}
});
