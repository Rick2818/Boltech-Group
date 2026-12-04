import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const html=readFileSync(new URL('../sales-agent.html',import.meta.url),'utf8');
const source=html.slice(html.indexOf('const pipelineElement='),html.indexOf('(async()=>{\n try{\n  const readiness='));
const record={id:'inquiry',version:7,status:'PROPOSAL_APPROVED',proposal:{status:'OWNER_APPROVED',revision:2}};
function setup(initial=record){
 const elements=new Map(),sent=[],questions=[];
 const get=id=>{
  if(!elements.has(id))elements.set(id,{value:'',textContent:'',checked:false,disabled:false});
  return elements.get(id);
 };
 const won={dataset:{pipeline:'close',outcome:'WON'}},lost={dataset:{pipeline:'close',outcome:'LOST'}},handoff={dataset:{pipeline:'handoff'}};
 const document={getElementById:get,querySelectorAll:()=>[won,lost,handoff]};
 const context=vm.createContext({document,pipelineCurrent:null,localizedMessages:new Map(),
  crypto:{randomUUID},message:es=>es,localizedText:(el,es)=>{el.textContent=es;},
  confirm:text=>{questions.push(text);return context.confirmResult;},confirmResult:true,
  ownerFetch:async(url,options)=>{
   assert.equal(url,'/api/leo-pipeline');
   const data=JSON.parse(options.body);
   sent.push(data);
   if(context.failOnce){context.failOnce=false;throw Error('response lost');}
   return {ok:true,json:async()=>({success:true,record:{...initial,version:8,status:'CLOSED',closure:{outcome:data.outcome,paymentVerified:false}}})};
  },
  initial});
 const run=js=>vm.runInContext(js,context);
 run(source);run('pipelineDisplay(initial)');
 return {get,sent,questions,won,lost,handoff,context,run};
}

test('closing controls are part of the current owner pipeline, not the legacy panel',()=>{
 const owner=html.slice(html.indexOf('<section id="pipeline-owner"'),html.indexOf('</section></details>'));
 assert.match(owner,/data-pipeline="close" data-outcome="WON"/);
 assert.match(owner,/data-pipeline="close" data-outcome="LOST"/);
 assert.match(owner,/id="pipeline-close-evidence" maxlength="500"/);
 assert.match(owner,/id="pipeline-close-accepted"/);
});
test('won requires acceptance, evidence, and explicit confirmation before owner request',async()=>{
 const s=setup();
 await s.won.onclick();
 assert.match(s.get('pipeline-status').textContent,/referencia/);
 s.get('pipeline-close-evidence').value='Propuesta 2: aceptación confirmada';
 await s.won.onclick();
 assert.match(s.get('pipeline-status').textContent,/aceptación del cliente/);
 s.get('pipeline-close-accepted').checked=true;
 s.context.confirmResult=false;
 await s.won.onclick();
 assert.equal(s.questions.length,1);
 assert.equal(s.sent.length,0);
 s.context.confirmResult=true;
 await s.won.onclick();
 assert.equal(s.sent.length,1);
 const {action,outcome,evidence,confirmed,customerAccepted,expectedVersion}=s.sent[0];
 assert.deepEqual({action,outcome,evidence,confirmed,customerAccepted,expectedVersion},
  {action:'close',outcome:'WON',evidence:'Propuesta 2: aceptación confirmada',confirmed:true,customerAccepted:true,expectedVersion:7});
 assert.match(s.get('pipeline-handoff-status').textContent,/gestiona aparte/);
 assert.match(s.get('pipeline-handoff-status').textContent,/ni verificó un pago/);
 assert.equal(s.get('pipeline-close-fields').disabled,true);
});
test('lost records a reason without claiming customer acceptance or a delivery handoff',async()=>{
 const s=setup({...record,proposal:{status:'DRAFT'}});
 assert.equal(s.get('pipeline-close-won').disabled,true);
 s.get('pipeline-close-evidence').value='  Proyecto cancelado  ';
 await s.lost.onclick();
 assert.equal(s.sent[0].outcome,'LOST');
 assert.equal(s.sent[0].customerAccepted,false);
 assert.equal(s.sent[0].evidence,'Proyecto cancelado');
 assert.match(s.get('pipeline-handoff-status').textContent,/perdida/);
});
test('won and lost have distinct, bilingual list labels',()=>{
 const s=setup();
 assert.equal(s.run("pipelineStatus({status:'CLOSED',closure:{outcome:'WON'}},'en')"),'Closed won');
 assert.equal(s.run("pipelineStatus({status:'CLOSED',closure:{outcome:'LOST'}},'es')"),'Cerrada: perdida');
});

test('owner can safely retry the same confirmed closure after a response is lost',async()=>{
 const s=setup();s.context.failOnce=true;
 s.get('pipeline-close-evidence').value='Motivo comprobado';
 await s.lost.onclick();
 assert.match(s.get('pipeline-status').textContent,/response lost/);
 await s.lost.onclick();
 assert.equal(s.sent.length,2);
 assert.equal(s.sent[0].requestId,s.sent[1].requestId);
});
test('internal handoff form sends only confirmed responsible and next step',async()=>{
 const s=setup({...record,closure:{outcome:'WON'}});
 assert.equal(s.get('pipeline-handoff-fields').hidden,false);
 await s.handoff.onclick();assert.equal(s.sent.length,0);
 s.get('pipeline-handoff-owner').value='Implementación';
 s.get('pipeline-handoff-step').value='Preparar reunión técnica';
 await s.handoff.onclick();
 assert.equal(s.sent[0].action,'handoff');
 assert.equal(s.sent[0].confirmed,true);
 assert.equal(s.sent[0].responsible,'Implementación');
 assert.equal(s.sent[0].nextStep,'Preparar reunión técnica');
});
