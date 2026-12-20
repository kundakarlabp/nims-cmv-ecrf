/* Real page/scripts and Chromium, deterministic API fixtures only. No live data. */
const {chromium}=require('playwright');
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const base=path.join(__dirname,'..');
const subjects=[1,2].map(id=>({id,study_code:'TEST-STUDY-'+id,screening_code:'TEST-SCREEN-'+id,
 status:'enrolled',enrolled_on:'2026-10-02',donor_type:'living',ratg_induction:true,patient_id:'TEST-P-'+id,cr_number:'TEST-CR-'+id}));
subjects.push({id:3,screening_code:'TEST-SCREEN-3',status:'screened',enrolled_on:null,donor_type:'living',ratg_induction:true,patient_id:'TEST-P-3',cr_number:'TEST-CR-3'});
const people=[1,2,3].map(id=>({id:'TEST-P-'+id,name:'Synthetic participant '+id,cr_number:'TEST-CR-'+id,study_id:id<3?'TEST-STUDY-'+id:null}));
const f=(label,type='text',required=false)=>({label,type,required});
const forms={M_medication:{title:'M. Medication exposure',repeat:'event',supplementary:true,fields:{
 start_on:f('Effective date','date',true),source_reference:f('Source','text',true),
 dose_per_administration:f('Dose','number'),drug:f('Drug'),clinical_visit_id:f('Linked visit','integer')}},
 N_laboratory:{title:'N. Laboratory',repeat:'event',supplementary:true,fields:{sample_on:f('Sample date','date',true),wbc_per_ul:f('WBC','number'),neutrophil_percent:f('Neutrophils (%)','number'),anc_per_ul:f('ANC','number')}},
 O_infection:{title:'O. Infection',repeat:'event',supplementary:true,fields:{onset_on:f('Onset','date',true)}},
 E_followup:{title:'E. Scheduled follow-up',repeat:'month',fields:{
   scheduled_month:{...f('Protocol visit month','select',true),choices:['1','2','3','4','6','9','12']},
   actual_visit_on:f('Visit date','date',true),
   pcr_specimen_code:f('Linked specimen','text')}},
 D_adherence:{title:'D. Study drug adherence',repeat:'event',fields:{
   visit_on:f('Visit date','date',true),dispensing_slip_code:f('MSS code','text')}},
 Q_visit:{title:'Clinical visit / encounter',repeat:'event',supplementary:true,fields:{visit_on:f('Visit date','date',true),visit_type:{...f('Visit type','select',true),choices:['outpatient','unscheduled']},clinical_context:f('Clinical assessment','textarea')}}};

(async()=>{
 const executablePath=process.env.CMV_TEST_CHROME||
  ['/usr/bin/google-chrome','/usr/bin/chromium'].find(p=>fs.existsSync(p));
 const browser=await chromium.launch({headless:true,executablePath});
 try{
  const page=await browser.newPage({viewport:{width:1280,height:900}});
  const errors=[],writes=[],drafts=new Map(),contextReads=[];let blinded=false,holdOldDraft=false,releaseOldDraft=null;
  const eligibility=new Map(),eligibilityDrafts=new Map(),allocations=new Map(),screeningData=new Map();let assignedFresh=false,holdSearchContext=false,releaseSearchContext=null;
  let holdOldPCR=false,releaseOldPCR=null,holdScreenedContext=false,releaseScreenedContext=null;
  let signedIn=false,courseFailures=0;
  const session=()=>({username:'synthetic-nurse',display_name:'Synthetic nurse',role:'nurse',
    csrf_token:'synthetic-csrf',password_only:true,workspace_full_access:false,
    expires_at:new Date(Date.now()+1800000).toISOString(),idle_timeout_seconds:1800});
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('http://cmv-ui.test/**',async route=>{
   const url=new URL(route.request().url());const p=url.pathname;
   if(p==='/')return route.fulfill({contentType:'text/html',body:fs.readFileSync(path.join(base,'app/ui.html'),'utf8')});
   if(p==='/study_ui.js')return route.fulfill({contentType:'application/javascript',body:fs.readFileSync(path.join(base,'app/study_ui.js'),'utf8')});
   if(p==='/patient_workspace.js')return route.fulfill({contentType:'application/javascript',body:fs.readFileSync(path.join(base,'app/patient_workspace.js'),'utf8')});
   if(p==='/nims-logo.svg')return route.fulfill({contentType:'image/svg+xml',body:fs.readFileSync(path.join(base,'app/nims_logo.svg'),'utf8')});
   const method=route.request().method();let result={};
   if(p==='/api/session'){
    if(!signedIn)return route.fulfill({status:401,contentType:'application/json',body:JSON.stringify({detail:'Login required'})});
    result=session();
   }else if(p==='/api/login'){signedIn=true;result=session();
   }else if(p==='/api/session/activity'){result={expires_at:session().expires_at};
   }else if(p==='/api/patients'){
    if(method==='POST'){
     const data=route.request().postDataJSON();people.push({id:'TEST-P-4',...data});result={id:'TEST-P-4',revision:1};
    }else{const q=(url.searchParams.get('q')||'').toLowerCase();result=people.filter(x=>JSON.stringify(x).toLowerCase().includes(q));}
   }else if(p==='/api/system/mode')result={mode:'clinical',clinical_registration_enabled:true};
   else if(p==='/api/trial/screening'){
    const data=route.request().postDataJSON();writes.push({p,body:data});
    const person=people.find(x=>x.id===data.patient_id);
    screeningData.set(4,data);
    result={id:4,screening_on:data.screening_on,patient_id:person.id,cr_number:person.cr_number,screening_code:'TEST-SCREEN-4',status:'screened',enrolled_on:null,donor_type:data.donor_type,ratg_induction:data.ratg_induction,consent_recorded:!!data.consent_on,donor_cmv_igg:data.donor_cmv_igg,recipient_cmv_igg:data.recipient_cmv_igg};subjects.push(result);
   }else if(p.endsWith('/eligibility-draft')){
    const id=Number(p.split('/')[4]),draft=eligibilityDrafts.get(id);
    if(method==='PUT'){
     const data=route.request().postDataJSON();
     if((data.expected_revision??null)!==(draft?.revision??null))
      return route.fulfill({status:409,contentType:'application/json',
       body:JSON.stringify({detail:'Draft revision conflict'})});
     const revision=(draft?.revision||0)+1;
     eligibilityDrafts.set(id,{payload:data.payload,revision});
     result={revision,saved:true,not_a_signed_eligibility_review:true};
    }else if(method==='DELETE'){
     const expected=Number(url.searchParams.get('expected_revision'));
     if(!draft||draft.revision!==expected)
      return route.fulfill({status:409,contentType:'application/json',
       body:JSON.stringify({detail:'Draft revision mismatch'})});
     eligibilityDrafts.delete(id);result={ok:true};
    }else result={draft:draft||null,status:'private_working_draft_not_signed_eligibility'};
   }else if(p.endsWith('/eligibility')){
    const id=Number(p.split('/')[4]);
    if(method==='PUT'){
     const data=route.request().postDataJSON();writes.push({p,body:data});
     eligibility.set(id,{inclusion:data.inclusion,exclusion:data.exclusion,
      baseline:{...data,is_eligible:data.inclusion.written_consent===true},reviewed_on:data.reviewed_on});result={eligible:data.inclusion.written_consent===true,pending_consent:data.inclusion.written_consent===false};
    }else result={eligibility:eligibility.get(id)||null};
   }else if(p.endsWith('/consent')){
     const id=Number(p.split('/')[4]),data=route.request().postDataJSON();
     const subject=subjects.find(x=>x.id===id),review=eligibility.get(id);
     if(!review)throw Error('Clinical eligibility must be saved before consent');
     if(subject.consent_recorded)throw Error('Do not overwrite signed consent');
     subject.consent_recorded=true;
     screeningData.set(id,{...screeningData.get(id),consent_on:data.consent_on,
      consent_version:data.consent_version,pis_version:data.pis_version,
      consent_obtained_by:data.consent_obtained_by,consent_language:data.consent_language,
      signed_consent_source_ref:data.signed_consent_source_ref});
     review.inclusion.written_consent=true;review.baseline.is_eligible=true;
     result={consent_recorded:true,eligible:true};writes.push({p,body:data});
    }else if(p.endsWith('/consent-declined')){
    const id=Number(p.split('/')[4]);const subject=subjects.find(x=>x.id===id);
    if(subject.consent_recorded||subject.status!=='screened')throw Error('Only unconsented screening may close');
    subject.status='consent_declined';result=subject;writes.push({p,body:route.request().postDataJSON()});
   }else if(p.endsWith('/enroll')){
    const id=Number(p.split('/')[4]),data=route.request().postDataJSON();writes.push({p,body:data});
    const subject=subjects.find(x=>x.id===id);Object.assign(subject,{status:'enrolled',study_code:'NCMV001',enrolled_on:data.enrolled_on});
    people.find(x=>x.id===subject.patient_id).study_id=subject.study_code;
    result={subject,study_id:subject.study_code,pcr_orders:7};
   }else if(p==='/api/trial/overview')result={screened:3,ever_enrolled:2,randomized:2,verified_protocol_pcr_slots:1,recruitment_status:{ineligible:1,enrolled:2},
      pcr:{},drug_accountability:{}};
   else if(p==='/api/trial/crf/completeness')result={visit_completion:Object.fromEntries(
      [1,2,3,4,6,9,12].map(m=>[m,{submitted:0,verified:0,needs_correction:0}]))};
   else if(p==='/api/review-queue')result=[{entry_id:'TEST-ENTRY-1',study_id:'TEST-STUDY-1',
      kind:'admission',occurred_on:'2026-10-02',revision:1,review_status:'verified',payload:{ward:'Nephrology'}}];
   else if(p==='/api/trial/crf/review-queue')result=[{id:1,subject_id:1,section:'C_baseline',
      occurrence_key:'single',occurred_on:'2026-10-02',revision:1,review_status:'pending',
      payload:{weight_kg:65}}];
   else if(p==='/api/trial/action-worklist')result={as_of:'2026-11-18',total:1,counts:{'Enrollment pending':1},
    actions:[{category:'Enrollment pending',study_code:'TEST-SCREEN-3',detail:'Finish enrollment',
     patient_id:'TEST-P-3',subject_id:3,route:'study',priority:1,target_on:null}]};
   else if(p==='/healthz')result={ok:true,app_commit:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',service:'clinical'};
   else if(p==='/api/trial/randomization/readiness')result={sequence_locked:true,activation_ready:true,allocation_management:'owner_managed'};
   else if(p.endsWith('/allocation')){
    const id=Number(p.split('/')[5]);result=allocations.get(id)||{randomized:false,study_code:'TEST-STUDY-'+id};
   }else if(p.endsWith('/preflight')){
    const id=Number(p.split('/')[5]);
    result=allocations.has(id)?{ready:false,randomized:true,reason:'Already randomized'}:
     {ready:true,randomized:false,study_code:'TEST-STUDY-'+id,stratum:'rATG:living',reason:'Signed confirmation required'};
   }else if(p.endsWith('/assign')){
    const id=Number(p.split('/')[5]);writes.push({p,body:route.request().postDataJSON()});assignedFresh=true;
    result={randomized:true,study_code:'TEST-STUDY-'+id,allocation_code:'TEST-ALLOC-'+id,assigned_arm_mg:'450'};allocations.set(id,result);
   }else if(p==='/api/trial/pharmacy/lots')result=[];
   else if(p.endsWith('/pharmacy'))result={orders:[],dispenses:[]};
   else if(p==='/api/authentication-policy')result={password_only:true,shared_clinical_workspace:true};
   else if(/^\/api\/patients\/TEST-P-/.test(p))result={patient:people.find(x=>x.id===p.split('/')[3]),entries:[]};
   else if(p==='/api/trial/subjects')result=subjects;
   else if(p==='/api/trial/eligibility-schema')result={inclusion:{age_ge_18:'Age at least 18',written_consent:'Written consent'},exclusion:{crcl_below_10:'CrCl below 10'}};
   else if(p.endsWith('/context')){
    contextReads.push(p);
    const id=p.includes('/patients/')?Number(p.match(/TEST-P-(\d+)/)[1]):Number(p.split('/')[5]);
    const subject=subjects.find(x=>x.id===id)||null;
    const saved=screeningData.get(id);
    result={subject,patient_id:'TEST-P-'+id,transplant_on:'2026-10-01',
      ...(saved?{screening:{version:'a'.repeat(64),consent_on:saved.consent_on,consent_version:saved.consent_version,screening_note:saved.screening_note,metadata:saved}}:{}),
      allocation:allocations.get(id)||(id<3?{randomized:true,allocation_code:'TEST-ALLOC-'+id,...(blinded?{}:{assigned_arm_mg:id===1?'450':'900'})}:{randomized:false})};
    if(holdSearchContext&&id===1){holdSearchContext=false;await new Promise(resolve=>{releaseSearchContext=resolve;});}
    if(holdScreenedContext&&id===3){holdScreenedContext=false;await new Promise(resolve=>{releaseScreenedContext=resolve;});}
   }else if(p.endsWith('/pcr')){
    const sid=Number(p.split('/')[4]);result={pcr_records:[1,2,3,4,6,9,12].map((month,i)=>({
      id:sid*10+i+1,status:'planned',specimen_code:'TEST-PCR-'+sid+'-M'+month,
      scheduled_month:month,target_on:'2026-11-01'}))};
    if(holdOldPCR&&sid===1){holdOldPCR=false;await new Promise(resolve=>{releaseOldPCR=resolve;});}
   }else if(p==='/api/trial/crf/schema')result={forms};
   else if(p.endsWith('/visits/223/medications'))result={visit_id:223,records:[{occurred_on:'2026-10-03',review_status:'verified',payload:{drug:'prednisolone',record_type:'prescribed',dose_per_administration:20,dose_unit:'mg',frequency:'once_daily'}}],note:'Recorded regimen only'};
   else if(p.endsWith('/visit-drafts')){
    result={drafts:[...drafts.entries()].filter(([key])=>key.startsWith(p.replace('/visit-drafts','/drafts/Q_visit')+'?')).map(([,draft])=>({...draft,visit_type:draft.payload?.visit?.payload?.visit_type}))};
   }else if(p.endsWith('/visits/223/edit')){
    if(method==='PUT'){writes.push({p,body:route.request().postDataJSON()});result={entry_id:223};}
    else result={visit_revision:1,records:[
     {id:223,section:'Q_visit',revision:1,payload:{visit_on:'2026-10-04',visit_type:'outpatient',clinical_context:'First encounter'}},
     {id:222,section:'M_medication',revision:1,payload:{start_on:'2026-10-04',source_reference:'TEST-DIRECT-EDIT',drug:'mycophenolate_sodium',dose_per_administration:360,clinical_visit_id:223}}]};
   }else if(p.includes('/drafts/')){
    const key=p+'?occurrence_key='+(url.searchParams.get('occurrence_key')||(method==='PUT'?route.request().postDataJSON().occurrence_key:null)||'NEW');
    if(method==='PUT'){const body=route.request().postDataJSON();writes.push({p,body});
      const revision=(drafts.get(key)?.revision||0)+1;drafts.set(key,{...body,revision});result={revision};}
    else if(method==='DELETE'){drafts.delete(key);result={ok:true};}
    else {result={draft:drafts.get(key)||null};
     if(holdOldDraft&&p.includes('/subjects/1/')){
      holdOldDraft=false;await new Promise(resolve=>{releaseOldDraft=resolve;});
     }
    }
   }else if(p.endsWith('/medications-as-of')||p.endsWith('/ongoing-adherence'))result={records:[],note:'Synthetic history'};
   else if(p.endsWith('/visit-bundle')){const body=route.request().postDataJSON();writes.push({p,body});result={entry_id:225,revision:1};}
   else if(p.endsWith('/entries'))result={entries:[]};
   else if(p.endsWith('/timeline')){
    if(courseFailures>0){courseFailures--;return route.abort('failed');}
    const sid=Number(p.split('/')[5]);
    result={entries:sid===2?[{
      id:224,subject_id:2,section:'Q_visit',title:'Clinical visit / encounter',occurred_on:'2026-10-04',revision:1,review_status:'pending',payload:{visit_on:'2026-10-04',visit_type:'unscheduled',clinical_context:'Second encounter'},fields:{}
      },{
      id:223,subject_id:2,section:'Q_visit',title:'Clinical visit / encounter',occurred_on:'2026-10-04',revision:1,review_status:'pending',payload:{visit_on:'2026-10-04',visit_type:'outpatient',clinical_context:'First encounter'},fields:{}
      },{
      id:222,subject_id:2,section:'M_medication',title:'M. Medication exposure',
      occurred_on:'2026-10-04',revision:1,review_status:'pending',
      payload:{start_on:'2026-10-04',source_reference:'TEST-DIRECT-EDIT',
       drug:'mycophenolate_sodium',dose_per_administration:360,clinical_visit_id:223},
      fields:{source_reference:{label:'Source document'}}}]:[],
      next_cursor:null,note:'Synthetic test timeline'};
   }
   return route.fulfill({contentType:'application/json',body:JSON.stringify(result)});
  });
  await page.goto('http://cmv-ui.test/');
  await page.waitForSelector('#tw-context-subject',{state:'attached'});
  await page.waitForFunction(()=>window.passwordOnlyLogin===true);
  assert.equal(await page.isVisible('#loginOtpLabel'),false);
  assert.equal(await page.isVisible('#tw-login-activation'),true,'Staff account activation remains accessible but collapsed');
  assert.equal(await page.locator('#tw-login-activation').evaluate(el=>el.open),false);
  await page.click('#tw-login-show-password');
  assert.equal(await page.getAttribute('#loginPass','type'),'text');
  await page.click('#tw-login-show-password');
  assert.equal(await page.getAttribute('#loginPass','type'),'password');
  await page.fill('#loginName','synthetic-nurse');
  await page.fill('#loginPass','Synthetic-fixture-password-only');
  await page.getByRole('button',{name:'Sign in',exact:true}).click();
  await page.waitForFunction(()=>$('who').textContent.includes('Synthetic nurse'));
  await page.reload();
  await page.waitForFunction(()=>$('who').textContent.includes('Synthetic nurse'));
  assert.equal(await page.isVisible('#loginPanel'),false,'Refresh must recover the existing staff session');
  await page.evaluate(async()=>{
   $('workspace').classList.remove('hide');$('loginPanel').classList.add('hide');
   $('currentRole').textContent='nurse';applyRoleUI('nurse');await tab('study');
  });
  assert.deepEqual(errors,[],'Actual deferred script must initialize without JavaScript errors');
  assert.equal(await page.locator('#tw-nav-logout').count(),1,'Only one main Log out control');
  assert.equal(await page.locator('#tw-workspace-main').count(),1,'Sections are grouped in one workspace column');
  assert.equal(await page.isVisible('#tw-header-search'),true,'Global search is in the header');
  await page.waitForFunction(()=>document.querySelector('.tw-hospital-mark img')?.naturalWidth>0);
  assert.equal(await page.locator('.tw-hospital-mark img').getAttribute('alt'),'NIMS Hyderabad emblem');
  assert.deepEqual(await page.evaluate(()=>{
   const ids=Array.from(document.querySelectorAll('[id]'),el=>el.id);
   return ids.filter((id,index)=>ids.indexOf(id)!==index);
  }),[],'Every page and control ID must be unique; Enrollment must not collide with registry Study ID');
  // Global clinical patient search remains accessible from every tab and
  // resolves one exact record by CR, name or assigned Study ID.
  await page.fill('#tw-context-find','Synthetic participant');
  await page.waitForFunction(()=>document.querySelectorAll('#tw-search-suggestions .tw-search-option').length===3);
  await page.press('#tw-context-find','Enter');
  assert.equal(await page.inputValue('#tw-context-find'),'Synthetic participant','Ambiguous Enter must not select a patient');
  for(const query of ['TEST-CR-2','Synthetic participant 2','TEST-STUDY-2']){
   await page.fill('#tw-context-find',query);
   await page.waitForFunction(()=>$('tw-context-find-results').querySelector('option[value="TEST-P-2"]'));
   assert.equal(await page.locator('#tw-context-find-results option[value="TEST-P-2"]').count(),1);
  }
  await page.waitForFunction(()=>document.querySelectorAll('#tw-search-suggestions .tw-search-option').length>0);
  await page.locator('#tw-search-suggestions .tw-search-option').filter({hasText:'TEST-CR-2'}).first().click();
  await page.waitForFunction(()=>$('tw-context-subject').value==='2'&&selected==='TEST-P-2');
  assert.equal(await page.inputValue('#tw-patient'),'TEST-P-2');
  await page.evaluate(async()=>{await tab('pcr');});
  await page.waitForFunction(()=>$('tw-pcr-subject').value==='2');
  await page.waitForFunction(()=>document.querySelectorAll('.tw-pcr-visit').length===7);
  assert.equal(await page.locator('.tw-pcr-visit').count(),7,'Seven month cards derive from server schedule');
  await page.evaluate(async()=>{await tab('crf');});
  await page.waitForFunction(()=>$('tw-crf-subject').value==='2');
  // The secondary linked-study selector is intentionally behind an optional
  // disclosure; routine users select patients through the header search.
  await page.locator('#tw-patient-record-tools > summary').click();
  await page.locator('#tw-record-switch summary').click();
  await page.selectOption('#tw-context-subject','1');
  await page.waitForFunction(()=>$('tw-context-allocation').textContent.includes('450 mg'));
  assert.equal(await page.evaluate(()=>selected),'TEST-P-1');
  assert.equal(await page.inputValue('#arm'),'450');
  assert.equal(await page.isDisabled('#arm'),true);
  await page.evaluate(()=>{$('age').value='70';$('weight').value='80';$('creatinine').value='1.6';});
  await page.evaluate(async()=>{await tab('crf');});
  await page.fill('#twcrf-start_on','2026-10-04');
  await page.fill('#twcrf-source_reference','TEST-SOURCE-ALPHA');
  await page.fill('#twcrf-dose_per_administration','360');
  await page.fill('#twcrf-drug','mycophenolate_sodium');
  await page.selectOption('#tw-context-subject','2');
  await page.waitForFunction(()=>$('tw-context-allocation').textContent.includes('900 mg'));
  assert.equal(await page.evaluate(()=>selected),'TEST-P-2');
  assert.equal(await page.inputValue('#arm'),'900');
  assert.equal(await page.inputValue('#creatinine'),'');
  assert.ok(writes.some(x=>x.p.includes('/subjects/1/')&&x.body.payload.source_reference==='TEST-SOURCE-ALPHA'));
  assert.ok(!writes.some(x=>x.p.includes('/subjects/2/')&&x.body.payload.source_reference==='TEST-SOURCE-ALPHA'));
  assert.equal(await page.inputValue('#twcrf-source_reference'),'');
  // Patient directory navigation must use the real global chooser, not the
  // similarly named form-control builder inside the deferred script.
  await page.evaluate(async()=>{await choose('TEST-P-1');});
  assert.match(await page.textContent('#tw-context-allocation'),/450 mg/);
  assert.equal(await page.inputValue('#twcrf-source_reference'),'TEST-SOURCE-ALPHA');
  // A delayed old participant draft response must not overwrite the next one.
  await page.selectOption('#tw-context-subject','2');
  await page.waitForFunction(()=>$('tw-crf-subject').value==='2'&&$('twcrf-source_reference').value==='');
  holdOldDraft=true;
  await page.selectOption('#tw-context-subject','1');
  for(let i=0;i<100&&!releaseOldDraft;i++)await new Promise(resolve=>setTimeout(resolve,20));
  assert.ok(releaseOldDraft,'Held old-participant draft request must start');
  await page.selectOption('#tw-context-subject','2');
  await page.waitForFunction(()=>$('tw-crf-subject').value==='2'&&$('tw-context-allocation').textContent.includes('900 mg'));
  releaseOldDraft();
  await page.waitForTimeout(150);
  assert.equal(await page.inputValue('#twcrf-source_reference'),'');
  courseFailures=2;
  await page.evaluate(async()=>{await tab('course');});
  assert.match(await page.textContent('#tw-context-allocation'),/900 mg/);
  assert.match(await page.textContent('#tw-course-records'),/could not be loaded/i);
  assert.doesNotMatch(await page.textContent('#tw-course-records'),/No submitted clinical records/);
  await page.click('#tw-course-records [data-course-retry]');
  await page.waitForFunction(()=>$('tw-course-records').textContent.includes('Synthetic test timeline'));
  assert.doesNotMatch(await page.textContent('#tw-course-records'),/could not be loaded/i);
  assert.equal(await page.locator('#tw-course-records [data-course-edit="222"]').count(),1,
   'Previously submitted clinical history provides direct entry editing');
  assert.equal(await page.locator('[data-clinical-visit]').count(),2,'Same-day encounters remain distinct');
  assert.equal(await page.locator('[data-clinical-visit="223"] [data-course-edit="222"]').count(),1,'Medication is linked to correct visit');
  assert.equal(await page.locator('[data-clinical-visit="224"] [data-course-edit="222"]').count(),0,'Medication is not duplicated into second visit');
  assert.equal(await page.locator('[data-course-form="Q_visit"]').count(),1,'Direct new visit action');
  await page.click('[data-course-form="Q_visit"]');
  await page.waitForSelector('#tw-integrated-visit:not(.hide)');
  await page.fill('#tw-integrated-visit [data-bundle-section="Q_visit"] [data-bundle-field="visit_on"]','2026-10-08');
  await page.selectOption('#tw-integrated-visit [data-bundle-field="visit_type"]','outpatient');
  assert.deepEqual(await page.locator('[data-visit-slot]').evaluateAll(nodes=>nodes.map(node=>node.dataset.visitSlot)),['N_laboratory','M_medication','D_adherence','O_infection','E_followup']);
  await page.getByRole('button',{name:'+ Laboratory results',exact:true}).click();
  assert.equal(await page.locator('[data-visit-slot="N_laboratory"] [data-bundle-section="N_laboratory"]').count(),1);

  await page.fill('#tw-integrated-visit [data-bundle-field="wbc_per_ul"]','4000');
  await page.fill('#tw-integrated-visit [data-bundle-field="neutrophil_percent"]','25');
  assert.match(await page.textContent('#tw-integrated-visit [data-bundle-section="N_laboratory"] .bundle-calculated'),/1000.00/);
  await page.click('#tw-bundle-draft');
  await page.waitForSelector('[data-visit-draft]');
  await page.click('[data-course-form="Q_visit"]');
  await page.waitForFunction(()=>document.querySelector('#tw-integrated-visit [data-bundle-field="visit_on"]').value==='');
  await page.fill('#tw-integrated-visit [data-bundle-field="visit_on"]','2026-10-09');
  await page.selectOption('#tw-integrated-visit [data-bundle-field="visit_type"]','outpatient');
  await page.click('#tw-bundle-draft');
  await page.waitForFunction(()=>document.querySelectorAll('[data-visit-draft]').length===2);
  await page.getByRole('button',{name:'Resume 2026-10-08 outpatient',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#tw-integrated-visit [data-bundle-field="wbc_per_ul"]')?.value==='4000');
  await page.click('#tw-bundle-submit');
  await page.waitForFunction(()=>$('tw-integrated-visit').classList.contains('hide'));
  const savedBundle=writes.find(x=>x.p==='/api/trial/crf/subjects/2/visit-bundle');
  assert.equal(savedBundle.body.details[0].payload.neutrophil_percent,25);
  assert.equal(savedBundle.body.details[0].payload.wbc_per_ul,4000);
  assert.equal(savedBundle.body.details[0].payload.anc_per_ul,undefined,'Calculated count is derived by server');
  assert.equal(savedBundle.body.visit.payload.visit_on,'2026-10-08');
  await page.click('[data-encounter-edit="223"]');
  await page.waitForSelector('#tw-encounter-save');
  await page.fill('#tw-integrated-visit [data-bundle-section="Q_visit"] [data-bundle-field="clinical_context"]','Corrected review');
  await page.fill('#tw-integrated-visit [data-bundle-section="M_medication"] [data-bundle-field="dose_per_administration"]','720');
  await page.fill('#tw-encounter-reason','Corrected recorded source');
  await page.click('#tw-encounter-save');
  await page.waitForFunction(()=>$('tw-integrated-visit').classList.contains('hide'));
  const editedEncounter=writes.find(x=>x.p.endsWith('/visits/223/edit'));
  assert.deepEqual(editedEncounter.body.records.map(r=>r.changes),[{clinical_context:'Corrected review'},{dose_per_administration:720}]);
  await page.locator('[data-clinical-visit="223"] summary').filter({hasText:'Medication reconciliation'}).click();
  await page.click('[data-med-reconcile="223"]');
  await page.waitForFunction(()=>document.querySelector('[data-med-summary="223"]').textContent.includes('prednisolone'));
  assert.match(await page.textContent('[data-med-summary="223"]'),/20 mg once daily/);
  await page.locator('[data-clinical-visit="223"] details.study-card > summary').nth(1).click();
  await page.click('#tw-course-records [data-course-edit="222"]');
  await page.waitForFunction(()=>activeTab==='crf'&&$('tw-crf-submit').textContent==='Save changes');
  assert.equal(await page.inputValue('#twcrf-source_reference'),'TEST-DIRECT-EDIT');
  assert.match(await page.textContent('#tw-crf-draft-status'),/Editing existing entry/);
  assert.equal(await page.isVisible('#tw-crf-reason-wrap'),true);
  assert.equal(await page.isVisible('#tw-crf-close-edit'),true);
  await page.click('#tw-crf-close-edit');
  await page.waitForFunction(()=>$('tw-crf-submit').textContent==='Submit completed form'&&
    $('tw-crf-close-edit').classList.contains('hide'));
  assert.equal(await page.isVisible('#tw-crf-reason-wrap'),false,
    'Routine new entry does not show correction-only fields');
  await page.evaluate(async()=>{await tab('course');});
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.locator('#tw-participant-context').evaluate(el=>getComputedStyle(el).gridColumnStart),'1');
  blinded=true;
  await page.evaluate(()=>{$('currentRole').textContent='monitor';applyRoleUI('monitor');});
  await page.selectOption('#tw-context-subject','1');
  await page.waitForFunction(()=>$('tw-context-allocation').textContent.includes('concealed'));
  assert.doesNotMatch(await page.textContent('#tw-context-allocation'),/450|900/);
  await page.evaluate(()=>{$('currentRole').textContent='pi';applyRoleUI('pi');});
  await page.evaluate(async()=>{await tab('inventory');});
  assert.equal(await page.isVisible('#inventory'),true,'Independent stock workspace');
  assert.equal(await page.isVisible('#tw-participant-context'),false,'No patient context in stock workspace');
  assert.equal(await page.locator('#drug #tw-stock-receipt').count(),0,'Receipt is not patient treatment');
  assert.match(await page.textContent('#tw-stock-summary'),/Available unexpired: 0/);
  await page.evaluate(async()=>{await tab('pcr');});
  await page.selectOption('#tw-context-subject','1');
  await page.waitForFunction(()=>$('tw-collect-id').value==='11');
  // Invalid collection fields must stop locally without sending a clinical write.
  await page.evaluate(()=>{
   $('tw-collected').value='';$('tw-accession').value='';
   $('tw-collect-save').click();
  });
  await page.waitForFunction(()=>$('tw-pcr-status').textContent.includes('collection date'));
  assert.equal(writes.filter(x=>x.p.includes('/pcr/')&&x.p.endsWith('/collect')).length,0,
   'Missing collection date must never reach the server');
  holdOldPCR=true;
  await page.selectOption('#tw-context-subject','1');
  for(let i=0;i<200&&!releaseOldPCR;i++)await new Promise(resolve=>setTimeout(resolve,20));
  assert.ok(releaseOldPCR,'Old participant specimen request must be held');
  holdScreenedContext=true;
  await page.selectOption('#tw-context-subject','3');
  assert.equal(await page.isDisabled('#tw-collect-save'),true,'Patient switch must disable collection immediately');
  for(let i=0;i<200&&!releaseScreenedContext;i++)await new Promise(resolve=>setTimeout(resolve,20));
  assert.ok(releaseScreenedContext,'New participant context must still be loading');
  releaseOldPCR();await page.waitForTimeout(150);
  assert.equal(await page.isDisabled('#tw-collect-save'),true,'A delayed old specimen response cannot re-enable collection');
  releaseScreenedContext();
  await page.waitForFunction(()=>$('tw-context-allocation').textContent.includes('TEST-SCREEN-3')&&$('tw-collect-id').value==='');
  assert.equal(await page.isDisabled('#tw-collect-save'),true);
  assert.equal(await page.inputValue('#tw-pcr-subject'),'');
  await page.evaluate(async()=>{await tab('study');});
  assert.equal(await page.locator('#tw-eligibility-fields').count(),1);
  await page.setViewportSize({width:980,height:852});
  await page.evaluate(async()=>{await tab('study');});
  const eligibilityLayout=await page.evaluate(()=>{
   const grid=document.querySelector('#tw-eligibility-fields .tw-eligibility-grid');
   if(!grid)return null;
   const label=grid.querySelector('label');
   return {columns:getComputedStyle(grid).gridTemplateColumns,
     labelWidth:label.getBoundingClientRect().width,
     textWrap:getComputedStyle(label).wordBreak,
     available:document.querySelector('#study').getBoundingClientRect().width};
  });
  assert.ok(eligibilityLayout&&eligibilityLayout.labelWidth>=240,
   'Eligibility label must not collapse to thin vertical text at 980px: '+JSON.stringify(eligibilityLayout));
  await page.evaluate(async()=>{await tab('pcr');});
  assert.equal(await page.locator('#tw-pcr-visit-grid').count(),1,'Seven PCR visits have a dedicated area');
  await page.selectOption('#tw-context-subject','');
  assert.equal(await page.isDisabled('#tw-result-save'),true);
  assert.equal(await page.isDisabled('#tw-verify-save'),true);
  // Ordinary IT administrators retain authorized registry use, while the
  // restricted clinical allocation context stays unavailable to them.
  await page.evaluate(()=>{$('currentRole').textContent='admin';applyRoleUI('admin');});
  const previousReads=contextReads.length;
  await page.evaluate(async()=>{await choose('TEST-P-2');});
  assert.equal(await page.evaluate(()=>selected),'TEST-P-2');
  assert.equal(contextReads.length,previousReads);
  assert.equal(await page.isVisible('#tw-participant-context'),false);
  await page.evaluate(()=>{
   window.currentWorkspaceFullAccess=true;window.passwordOnlyLogin=true;
   window.currentAdmin=false;window.currentPiAuthorized=false;
   $('currentRole').textContent='pi';applyRoleUI('pi');
  });
  assert.equal(await page.locator('#tw-result-save').evaluate(el=>el.classList.contains('hide')),false);
  assert.equal(await page.locator('#tw-dispense-save').evaluate(el=>el.classList.contains('hide')),false);
  assert.equal(await page.locator('#btnstaff').evaluate(el=>el.classList.contains('hide')),true);
  assert.equal(await page.locator('#tw-mfa-setup').evaluate(el=>el.closest('.study-card').classList.contains('hide')),true);
  // Start exactly where the reported defect occurs: a new registry record,
  // not a fixture that is already enrolled before the page opens.
  await page.setViewportSize({width:1280,height:900});blinded=false;
  await page.evaluate(async()=>{await tab('registry');});
  assert.equal(await page.locator('#registryStudyId').count(),0,'Study ID cannot be entered at registration');
  await page.fill('#cr','TEST-CR-4');await page.fill('#patientName','Synthetic fresh registry');
  await page.fill('#transplant','2026-10-01');
  await page.evaluate(async()=>{await register();});
  assert.equal(await page.evaluate(()=>selected),'TEST-P-4');
  await page.evaluate(async()=>{await tab('randomization');});
  assert.match(await page.textContent('#tw-rand-progress'),/TEST-CR-4.*Registered/);
  assert.equal(await page.isDisabled('#tw-rand-assign'),true);
  assert.equal(assignedFresh,false,'Registry lookup cannot allocate or invent consent');
  await page.fill('#tw-rand-search','TEST-CR-4');await page.click('#tw-rand-fetch');
  await page.waitForFunction(()=>$('tw-rand-patient').options.length===2);
  await page.selectOption('#tw-rand-patient','TEST-P-4');
  await page.waitForFunction(()=>$('tw-rand-progress').textContent.includes('Registered.'));
  await page.click('#tw-rand-continue');
  await page.waitForFunction(()=>activeTab==='study'&&$('tw-patient').value==='TEST-P-4' &&
   $('tw-assigned-study-id').textContent.includes('pending'));
  assert.match(await page.textContent('#tw-assigned-study-id'),/pending/);
  await page.fill('#tw-screen-date','2026-10-02');
  await page.locator('#tw-more-screening summary').click();
  await page.fill('#tw-screening-notes','TEST: protocol screening reviewed from source.');
  await page.selectOption('#tw-digg','positive');await page.selectOption('#tw-rigg','positive');
  await page.selectOption('#tw-donor','living');await page.selectOption('#tw-relationship','living_related');
  
  for(const [id,v] of Object.entries({'tw-initials':'TS','tw-screen-age':'50'}))await page.fill('#'+id,v);
  await page.selectOption('#tw-sex','male');await page.selectOption('#tw-ratg','true');
  await page.click('#tw-screen-save');
  await page.waitForFunction(()=>$('tw-checklist-subject').value==='4'&&$('tw-screened').value==='4');
  await page.waitForFunction(()=>$('tw-banner-status').textContent==='screened'&&$('tw-result-1').textContent.includes('Screened'));
  assert.match(await page.locator('#tw-checklist-subject option:checked').textContent(),/TEST-CR-4/);
  await page.waitForFunction(()=>$('tw-progress-step-2').open);
  assert.equal(await page.locator('#tw-review-inclusion-count').count(),1);
  assert.equal(await page.locator('#tw-eligibility-exception-panel').count(),1,
   'Donor-status and timing discrepancies have a dedicated staff entry section');
  assert.equal(await page.locator('#tw-exception-first-dose').count(),1,
   'Actual prophylaxis-start date is captured separately from enrollment date');
  assert.equal(await page.locator('#tw-exception-staff-save').count(),1);
  assert.equal(await page.locator('#tw-exception-pi-save').count(),1);
  assert.equal(await page.isDisabled('#tw-inline-rand-submit'),true,
   'Exception-review controls must never release a concealed allocation');

  assert.equal(await page.locator('#tw-progress-step-1 #tw-consent-date').count(),0);
   assert.equal(await page.locator('[data-eligibility="inclusion"][data-key="written_consent"]').count(),0);
  await page.fill('#tw-age','50');
  await page.fill('#tw-eligibility-notes','Unfinished synthetic review - retain the entered value');
  await page.evaluate(async()=>{await tab('dashboard');await tab('study');});
  await page.waitForFunction(()=>$('tw-age').value==='50'&&
   $('tw-eligibility-notes').value.includes('Unfinished synthetic'));
  assert.match(await page.textContent('#tw-eligibility-draft-status'),/draft restored/i);
  assert.equal(eligibilityDrafts.get(4)?.payload.fields.age_years,'50',
   'Unfinished eligibility stays in the per-user draft, not signed trial eligibility');
  assert.equal(eligibility.has(4),false);
  for(const [id,v] of Object.entries({'tw-age':'50','tw-anc':'3000','tw-platelets':'180000','tw-hb':'11','tw-crcl':'68',}))await page.fill('#'+id,v);
  await page.fill('#tw-cbc-date','2026-10-02');await page.fill('#tw-review-on','2026-10-02');
  for(const el of await page.locator('[data-eligibility]').all())await el.selectOption(await el.getAttribute('data-eligibility')==='inclusion'?'true':'false');
  await page.click('#tw-checklist-save');await page.waitForFunction(()=>$('tw-status').textContent.includes('Record signed consent'));
  assert.equal(eligibilityDrafts.has(4),false,'Signed eligibility clears the private working draft');
  // Saving clinical eligibility advances to consent; reopening an earlier step is
  // always available when a source measurement needs correction.
  await page.locator('#tw-progress-step-2 > summary').click();
  await page.fill('#tw-age','51');
  assert.equal(await page.isDisabled('#tw-enroll-save'),true,
    'Changing a source measurement after approval must require revalidation');
  assert.match(await page.textContent('#tw-eligibility-warning'),/Working draft/);
  await page.fill('#tw-age','50');
  await page.click('#tw-checklist-save');
  await page.waitForFunction(()=>window.cmvEligibilityDirty===false);
   await page.waitForFunction(()=>$('tw-progress-step-3').open);
   assert.equal(await page.isDisabled('#tw-enroll-save'),true,'No enrollment before signed consent');
   await page.fill('#tw-consent-date','2026-10-02');
   await page.selectOption('#tw-consent-language','English');
   for(const [id,v] of Object.entries({'tw-icf':'ICF v3','tw-pis':'PIS v3',
    'tw-consent-obtained':'Synthetic investigator','tw-consent-ref':'TEST-SIGNED-ICF-4'}))
    await page.fill('#'+id,v);
   await page.check('#tw-consent-confirmed');
   await page.click('#tw-consent-save');
   await page.waitForFunction(()=>$('tw-status').textContent.includes('Signed consent recorded'));
   assert.equal(writes.filter(x=>x.p==='/api/trial/subjects/4/consent').length,1);
   assert.equal(writes.find(x=>x.p==='/api/trial/screening').body.consent_on,undefined);
   await page.evaluate(async()=>{await tab('randomization');});
  assert.match(await page.textContent('#tw-rand-progress'),/Screened/);
  assert.equal(await page.isDisabled('#tw-rand-assign'),true);
  await page.click('#tw-rand-continue');
  await page.waitForFunction(()=>activeTab==='study'&&$('tw-checklist-subject').value==='4');
  assert.equal(await page.inputValue('#tw-anchor-date'),'2026-10-01');
  await page.selectOption('#tw-context-subject','3');
  await page.waitForFunction(()=>$('tw-checklist-subject').value==='3');
  assert.equal(await page.inputValue('#tw-anc'),'','Another screened patient cannot inherit baseline values');
  assert.equal(await page.inputValue('#tw-cbc-date'),'','Another screened patient cannot inherit a CBC date');
  assert.equal(await page.inputValue('#tw-screening-notes'),'','Another screening must not inherit saved notes');
  await page.selectOption('#tw-context-subject','4');
  await page.waitForFunction(()=>$('tw-screened').value==='4');
  assert.equal(await page.inputValue('#tw-icf'),'ICF v3');
  assert.equal(await page.inputValue('#tw-screening-notes'),'TEST: protocol screening reviewed from source.');
  await page.fill('#tw-enroll-date','2026-11-21');
  await page.waitForFunction(()=>!$('tw-enroll-save').disabled&&$('tw-enrollment-readiness').textContent.includes('day 51'));
  assert.match(await page.textContent('#tw-enrollment-readiness'),/does not authorize late randomization/,
   'Late actual enrollment is a visible timing note, not an allocation override');
  await page.fill('#tw-enroll-date','2026-10-03');
  await page.waitForFunction(()=>!$('tw-enroll-save').disabled);
  await page.check('#tw-pi-consent');
  await page.click('#tw-enroll-save');
  await page.waitForFunction(()=>$('tw-context-allocation').textContent.includes('NCMV001'));
  assert.match(await page.textContent('#tw-assigned-study-id'),/Study ID: NCMV001/);
  assert.equal(people.find(x=>x.id==='TEST-P-4').study_id,'NCMV001');
  await page.waitForFunction(()=>activeTab==='study'&&!$('tw-inline-rand-submit').disabled);
  assert.equal(await page.isVisible('#tw-inline-rand-confirm'),true,'Clinical attestation must remain visible on the enrollment screen');
  assert.equal(await page.locator('#tw-rand-source').count(),0,'No extra reference field is required');
  await page.click('#tw-inline-rand-submit');
  await page.waitForFunction(()=>$('tw-status').textContent.includes('Confirm the signed consent'));
  assert.equal(writes.filter(x=>x.p.endsWith('/assign')).length,0,'Unchecked confirmation cannot release allocation');
  await page.check('#tw-inline-rand-confirm');
  page.once('dialog',dialog=>{assert.match(dialog.message(),/TEST-CR-4/);return dialog.accept();});
  await page.click('#tw-inline-rand-submit');
  await page.waitForFunction(()=>$('tw-context-allocation').textContent.includes('TEST-ALLOC-4')&&$('tw-inline-rand-submit').disabled);
  await page.waitForFunction(()=>$('tw-completed-trial')?.classList.contains('hide')===false);
  assert.equal(await page.isVisible('#tw-completed-trial'),true,'Randomized participant sees active follow-up actions');
  assert.equal(await page.locator('#tw-progress-step-5').count(),1,'Completed randomization remains in study history');
  assert.equal(await page.locator('#tw-trial-history').evaluate(el=>el.open),false,
   'Completed eligibility and randomization collapse from the main workspace');
  assert.equal(writes.filter(x=>x.p.endsWith('/assign')).length,1,'Only one explicit allocation request');
  assert.equal(writes.find(x=>x.p.endsWith('/assign')).body.signed_randomization_source_ref,
   undefined,'No randomization source text is required');
  assert.ok(writes.some(x=>x.p==='/api/trial/screening'&&x.body.patient_id==='TEST-P-4'));
  assert.equal(writes.find(x=>x.p==='/api/trial/screening').body.eligibility_attested,false);
  assert.equal(writes.find(x=>x.p==='/api/trial/screening').body.screening_note,
   'TEST: protocol screening reviewed from source.');
  assert.equal(writes.find(x=>x.p==='/api/trial/subjects/4/eligibility').body.signed_source_reference,undefined);
  assert.ok(writes.some(x=>x.p==='/api/trial/subjects/4/eligibility'));
  assert.ok(writes.some(x=>x.p==='/api/trial/subjects/4/enroll'&&x.body.pcr_anchor_on==='2026-10-01'));
  for(const module of ['pcr','drug','course','randomization']){
   await page.evaluate(async name=>{await tab(name);},module);
   assert.match(await page.textContent('#tw-context-allocation'),/TEST-ALLOC-4/);
   assert.equal(await page.evaluate(()=>selected),'TEST-P-4');
  }
  await page.evaluate(async()=>{await tab('study');});
  assert.match(await page.textContent('#tw-assigned-study-id'),/Study ID: NCMV001/);
  await page.evaluate(async()=>{await tab('randomization');});
  // Unknown CR must never fall back to the first enrolled person or leave
  // the previous allocation action available.
  holdSearchContext=true;
  await page.selectOption('#tw-rand-subject','1');
  for(let i=0;i<200&&!releaseSearchContext;i++)await new Promise(resolve=>setTimeout(resolve,20));
  assert.ok(releaseSearchContext,'Prior enrolled participant context must still be pending');
  await page.fill('#tw-rand-search','DOES-NOT-EXIST');await page.click('#tw-rand-fetch');
  await page.waitForFunction(()=>$('tw-rand-progress').textContent.includes('No registry record'));
  releaseSearchContext();await page.waitForTimeout(150);
  assert.equal(await page.inputValue('#tw-rand-patient'),'');
  assert.equal(await page.inputValue('#tw-rand-subject'),'');
  assert.equal(await page.isDisabled('#tw-rand-assign'),true);
  // Visible phone navigation and a real worklist route, not merely CSS screenshots.
  await page.setViewportSize({width:393,height:852});
  await page.evaluate(async()=>{await tab('review');});
  await page.waitForFunction(()=>document.querySelectorAll('#tw-report-metrics .tw-metric').length===4);
  assert.equal(await page.isVisible('#tw-directory-panel'),false,'Review page must not show legacy registry sidebar');
  assert.match(await page.textContent('#tw-report-visits'),/Month 12/);
  assert.match(await page.textContent('#reviewResults'),/Study eCRF verification/);
  assert.equal(await page.locator('#reviewResults pre').count(),0,'No raw JSON dump in reports');
  await page.evaluate(async()=>{await tab('pcr');});
  assert.equal(await page.isVisible('#tw-pcr-empty'),false,'Enrolled patient PCR remains available');
  await page.selectOption('#tw-context-subject','3');
  await page.waitForFunction(()=>$('tw-context-subject').value==='3');
  await page.evaluate(async()=>{await tab('pcr');});
  assert.equal(await page.isVisible('#tw-pcr-empty'),true,'Screened-only patient shows helpful PCR empty state');
  await page.evaluate(async()=>{await tab('study');});
  assert.equal(await page.locator('#tw-track-1').count(),1,'Five-stage progress track is visible');
  assert.equal(await page.locator('#tw-next-steps li').count(),3,'Protocol next-step information remains contextual');
  await page.evaluate(async()=>{await tab('tasks');});
  await page.evaluate(async()=>{await tab('tasks');});
  await page.waitForFunction(()=>$('tw-task-items').textContent.includes('TEST-SCREEN-3'));
  assert.equal(await page.isVisible('#tw-mobile-menu'),true);
  assert.equal(await page.isVisible('#tw-study-navigation'),false);
  await page.click('#tw-mobile-menu');
  assert.equal(await page.isVisible('#tw-study-navigation'),true);
  assert.equal(await page.getAttribute('#tw-mobile-menu','aria-expanded'),'true');
  await page.click('#tw-nav-overview');
  await page.waitForFunction(()=>activeTab==='dashboard');
  await page.waitForFunction(()=>document.querySelectorAll('.tw-overview-kpi').length===5);
  assert.equal(await page.locator('.tw-overview-kpi').filter({hasText:'Ineligible'}).locator('strong').textContent(),'1','Dashboard must display the actual ineligible count');
  assert.equal(await page.locator('.dash-hero').count(),0,
    'Overview no longer duplicates a giant registry verification percentage');
  assert.equal(await page.locator('.tw-overview-action').count(),1,
    'Actionable study tasks replace long duplicated overview charts');
  assert.equal(await page.isVisible('#tw-study-navigation'),false);
  assert.equal(await page.getAttribute('#tw-mobile-menu','aria-expanded'),'false');
  await page.waitForFunction(()=>$('tw-live-build').textContent.includes('aaaaaaaaaa'));
  assert.match(await page.textContent('#tw-live-build'),/aaaaaaaaaa/);
  await page.evaluate(async()=>{await tab('tasks');});
  await page.click('#tw-task-items [data-task-idx="0"]');
  await page.waitForFunction(()=>activeTab==='study'&&selected==='TEST-P-3');
  // Layout must remain within the mobile viewport; data tables scroll inside
  // their own containers, never force the whole clinical page horizontally.
  for(const width of [360,393,768,980,1180,1440]){
   await page.setViewportSize({width,height:852});
   for(const section of ['dashboard','tasks','study','pcr','drug','crf','randomization','course','review','registry']){
    await page.evaluate(async name=>{await tab(name);},section);
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
    assert.ok(overflow<=2,'Horizontal page overflow '+overflow+'px in '+section+' at '+width+'px');
   }
  }
  assert.equal(await page.locator('#tw-progress-stage-notfound').count(),0);
  assert.equal(await page.locator('#tw-progress-step-5').count(),1,'Patient trial workflow has exactly five stages');
  // Force an old patient's PCR response to complete AFTER the new patient's
  // linked-specimen options have rendered. No old source may leak into the UI.
  await page.evaluate(async()=>{await tab('crf');});
  await page.selectOption('#tw-context-subject','1');
  await page.waitForFunction(()=>selected==='TEST-P-1'&&$('tw-crf-subject').value==='1');
  holdOldPCR=true;
  await page.selectOption('#tw-crf-section','E_followup');
  for(let i=0;i<150&&!releaseOldPCR;i++)await new Promise(resolve=>setTimeout(resolve,20));
  assert.ok(releaseOldPCR,'The prior participant linked-PCR response must be delayed');
  await page.selectOption('#tw-context-subject','2');
  await page.waitForFunction(()=>document.querySelector('#twcrf-pcr_specimen_code option[value="TEST-PCR-2-M1"]'));
  releaseOldPCR();
  await page.waitForTimeout(150);
  assert.equal(await page.locator('#twcrf-pcr_specimen_code option[value="TEST-PCR-1-M1"]').count(),0,
   'An earlier participant PCR response must not overwrite the current participant linked records');
  assert.equal(await page.locator('#twcrf-pcr_specimen_code option[value="TEST-PCR-2-M1"]').count(),1);
  assert.deepEqual(errors,[]);
  console.log('Real browser passed: patient-centric navigation, in-page allocation, cross-patient draft isolation and mobile layout');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
