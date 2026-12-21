/* Structured clinical-trial workspace; no sensitive browser persistence. */
(function(){
'use strict';
var root=$('workspace'),menu=root.querySelector('.tabs');
var logoutBtn=Array.from(menu.querySelectorAll('button')).find(x=>x.textContent.trim()==='Log out');
var studySubjects=[],pcrRecords=[],drugLots=[],pcrLoadedSubject=null,drugLoadedSubject=null;
var lastIssuedSlip=null;
function txt(s){return escapeHTML(String(s==null?'':s));}
function value(id){return ($(id).value||'').trim();}
function n(id){return Number(value(id));}
function today(){return new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Kolkata'});}
function fill(id,records,key,render){
 var el=$(id),prior=el.value;
 el.innerHTML='<option value="">Choose…</option>'+records.map(x=>'<option value="'+txt(x[key])+'">'+txt(render(x))+'</option>').join('');
 if(prior)el.value=prior;
 if(!el.value&&records.length)el.value=String(records[0][key]);
}
function error(id,e){
 let message=e.message||String(e);
 try {
  const issues=JSON.parse(message);
  if(Array.isArray(issues)){
   message=issues.map(x=>{
    const field=Array.isArray(x.loc)?x.loc[x.loc.length-1]:'field';
    if(field==='username')return 'Username: use at least 3 letters/numbers; it will be stored in lowercase (example: saisree).';
    if(field==='display_name')return 'Staff name: enter the person’s name (at least 3 characters).';
    if(field==='role')return 'Select an authorized delegated role.';
    return String(field)+': '+(x.msg||'Invalid entry');
   }).join(' ');
  }
 }catch(_ignored){}
 show(id,message,true);
}
function notify(id,s){show(id,s,false);}
async function task(id,callback){try{await callback();}catch(e){error(id,e);}}
function panel(id,title,html){
 var page=document.createElement('div');
 page.id=id;page.className='panel hide';
 page.style.cssText='grid-column:2;min-width:0;padding:22px;';
 page.innerHTML='<h2>'+title+'</h2><p class="hint">NIMS CMV trial · enter source-verified records and submit for source review.</p>'+html;
 root.appendChild(page);
 var button=document.createElement('button');button.id='btn'+id;
 button.textContent=title;button.onclick=()=>{void tab(id)};
 menu.insertBefore(button,logoutBtn);
}
var field=(title,id,type='text')=>'<label>'+title+'<input id="'+id+'" type="'+type+'"></label>';
var choose=(title,id,opts)=>'<label>'+title+'<select id="'+id+'">'+opts.map(o=>'<option value="'+o[0]+'">'+o[1]+'</option>').join('')+'</select></label>';
var btn=(label,id)=>'<button id="'+id+'">'+label+'</button>';
panel('tasks','Daily worklist',
 '<p class="hint">Actionable items from saved trial records. Dates are scheduled targets, not approved visit windows. No entries or allocations are created by opening an item.</p>'+
 '<div class="worklist-controls"><label>Filter actions<select id="tw-task-filter">'+
 '<option value="">All actions</option><option value="Enrollment">Screening and enrollment</option>'+
 '<option value="Randomization">Randomization</option><option value="PCR">CMV PCR</option>'+
 '<option value="eCRF">eCRF review / corrections</option><option value="SAE">Safety reporting checks</option></select></label>'+
 btn('Refresh worklist','tw-task-refresh')+'</div>'+
 '<div id="tw-task-counts" class="worklist-summary" aria-live="polite"></div>'+
 '<div id="tw-task-items"></div><div id="tw-task-status" class="status hide"></div>'
);
panel('study','Enrollment',
 '<div class="study-columns"><section class="study-card"><h3>1 · Screening</h3>'+
 choose('Registry record','tw-patient',[])+field('Screening date','tw-screen-date','date')+
 field('Participant initials (restricted)','tw-initials')+
 field('Age at transplant (years)','tw-screen-age','number')+
 choose('Sex (source record)','tw-sex',[['','Not recorded'],['female','Female'],['male','Male'],['other','Other']])+
 choose('Donor CMV IgG','tw-digg',[['','Select verified result'],['positive','Positive'],['negative','Negative'],['unknown','Unknown / not available']])+
 choose('Recipient CMV IgG','tw-rigg',[['','Select verified result'],['positive','Positive'],['negative','Negative'],['unknown','Unknown / not available']])+
 choose('Donor type','tw-donor',[['','Not assessed'],['living','Living'],['deceased','Deceased'],['unknown','Unknown / not available']])+
 choose('Donor relationship','tw-relationship',[['','Select verified relationship'],['living_related','Living related'],
    ['living_unrelated','Living unrelated'],['deceased','Deceased']])+
 choose('rATG induction','tw-ratg',[['','Undocumented'],['true','Yes'],['false','No']])+
 '<details class="tw-screening-correction" id="tw-screening-correction"><summary>Correct previously entered CMV IgG results (source-verified)</summary>'+
 '<p class="hint">For a screened participant only. A correction is audited and requires a new signed eligibility review; it never grants enrollment.</p>'+
 choose('Corrected donor CMV IgG','tw-correct-digg',[['','Choose recorded result'],['positive','Positive'],['negative','Negative'],['unknown','Unknown / unavailable']])+
 choose('Corrected recipient CMV IgG','tw-correct-rigg',[['','Choose recorded result'],['positive','Positive'],['negative','Negative'],['unknown','Unknown / unavailable']])+
 field('Laboratory source reference','tw-correct-source')+
 '<label>Reason for correction<textarea id="tw-correct-reason" maxlength="500" placeholder="Explain the verified discrepancy"></textarea></label>'+
 btn('Save audited CMV correction','tw-screening-correct-save')+'</details>'+
 btn('Save screening','tw-screen-save')+'</section>'+
 '<section class="study-card"><h3>2 · Protocol inclusion/exclusion checklist</h3>'+
 choose('Screened subject','tw-checklist-subject',[])+
 '<div id="tw-eligibility-fields">Select a subject and complete all protocol criteria.</div>'+
 field('Age at randomization (years)','tw-age','number')+
 field('ANC (/µL)','tw-anc','number')+field('Platelets (/µL)','tw-platelets','number')+
 field('Hemoglobin (g/dL)','tw-hb','number')+
 field('Cockcroft–Gault CrCl (mL/min)','tw-crcl','number')+
 field('CBC date','tw-cbc-date','date')+field('Investigator review date','tw-review-on','date')+
 choose('Nephrology unit','tw-nephrology-unit',[['','Select unit (optional)'],['NP1','NP1'],['NP2','NP2'],['NP3','NP3']])+
 field('Signed eligibility source reference (optional)','tw-eligibility-source')+
 '<label>Eligibility reviewer notes (optional)<textarea id="tw-eligibility-notes" maxlength="1000" placeholder="Source clarifications or timing details; do not substitute for protocol answers"></textarea></label>'+
 '<p id="tw-eligibility-draft-status" class="hint" role="status" aria-live="polite">Unfinished answers autosave privately until eligibility is confirmed.</p>'+
 '<section class="study-card hide" id="tw-quick-exception-panel"><h4>Approve eligibility exception</h4>'+
 '<p id="tw-quick-exception-summary" class="hint"></p>'+
 '<p class="hint">Use the existing signed checklist. Approve for today only; allocation is separate.</p>'+
 '<label><input id="tw-quick-not-started" type="checkbox" style="width:auto"> Prophylaxis not yet started</label>'+
 field('Actual first dose date (if started)','tw-quick-first-dose','date')+
 '<label id="tw-quick-regimen-wrap" class="hide">Previous antiviral regimen (if any)<input id="tw-quick-regimen" maxlength="250"></label>'+
 '<label>Reason<textarea id="tw-quick-reason" maxlength="1000" placeholder="Document the actual reason for delay or unavailable donor result"></textarea></label>'+
 '<details><summary>External references (optional)</summary>'+
 field('Clinical source reference (optional)','tw-quick-source')+
 field('Approved amendment reference (optional)','tw-quick-amendment')+'</details>'+
 '<label><input id="tw-quick-attest" type="checkbox" style="width:auto"> I confirm the approved amendment covers this exception and the patient remains eligible today.</label>'+
 btn('Approve exception for today','tw-quick-approve')+
 '<div id="tw-quick-status" class="status hide" role="status" aria-live="polite"></div></section>'+
 '<details class="study-card" id="tw-eligibility-exception-panel"><summary>Detailed screening exception review</summary>'+
 '<p class="hint">Save the factual eligibility checklist first. Record the actual donor result, first-dose date and source below. Staff record the discrepancy; only the named PI, project scientist or designated study coordinator may approve the specific exception under the approved amendment. All other criteria remain mandatory.</p>'+
 choose('Staff decision: consider this R+ patient for inclusion?','tw-exception-staff-decision',[
  ['','Choose recommendation'],['yes','Request eligibility exception approval'],
  ['no','Do not recommend recruitment']])+
 field('First actual valganciclovir prophylaxis dose date (if documented)','tw-exception-first-dose','date')+
 '<label><input id="tw-exception-not-started" type="checkbox" style="width:auto"> Prophylaxis not yet started</label>'+
 field('Source reference for CMV serology / actual prophylaxis','tw-exception-source')+
 '<label>Pre-randomisation antiviral regimen (if any)<input id="tw-exception-regimen" maxlength="250" placeholder="Document the actual regimen or leave blank if not recorded"></label>'+
 '<label>Reason / clinical evidence<textarea id="tw-exception-reason" maxlength="1000" placeholder="Explain donor status and/or delayed start; do not backdate"></textarea></label>'+
 btn('Save screening discrepancy','tw-exception-staff-save')+
 '<div id="tw-exception-status" class="status" role="status" aria-live="polite">No screening discrepancy recorded.</div>'+
 '<details id="tw-pi-exception-controls"><summary>PI / project scientist / coordinator exception approval</summary>'+
 choose('Approval decision','tw-exception-pi-decision',[
  ['','Choose decision'],['yes','Approve named exception under NIEC amendment'],
  ['no','Decline this recruitment exception']])+
 field('Approver supporting source / amendment reference','tw-exception-pi-source')+
 field('Latest permitted randomization date','tw-exception-valid-through','date')+
 '<label><input id="tw-exception-amendment-attested" type="checkbox" style="width:auto"> I confirm NIEC approval covers this patient’s exception and timing; the source reference is recorded above.</label>'+
 '<label>Approval rationale<textarea id="tw-exception-pi-reason" maxlength="1000"></textarea></label>'+
 btn('Save approval decision','tw-exception-pi-save')+'</details></details>'+
 btn('Save clinical eligibility review','tw-checklist-save')+'</section>'+
 '<section class="study-card"><h3>3 · Informed consent</h3>'+
 field('Signed consent date','tw-consent-date','date')+
 field('Signed ICF version','tw-icf')+field('Signed PIS version','tw-pis')+
 choose('Consent language','tw-consent-language',[['','Select language'],['English','English'],['Telugu','Telugu'],['Hindi','Hindi']])+
 field('Consent obtained by','tw-consent-obtained')+
 field('Signed consent source reference (optional)','tw-consent-ref')+
 '<label><input id="tw-consent-confirmed" type="checkbox" style="width:auto"> I verified the signed informed consent in the source record.</label>'+
 btn('Record signed consent','tw-consent-save')+' '+btn('Record consent declined','tw-decline-consent')+
 '<p class="hint" id="tw-consent-status" role="status">Record after the clinical eligibility assessment.</p></section>'+
 '<section class="study-card"><h3>4 · Enrollment verification</h3>'+
 choose('Screened subject','tw-screened',[])+field('Enrollment date','tw-enroll-date','date')+
 field('Approved PCR anchor date','tw-anchor-date','date')+
 choose('Protocol PCR anchor','tw-anchor-basis',[['transplant_date','Transplant date only (protocol v5.0)']])+
 '<label><input type="checkbox" id="tw-pi-consent" style="width:auto"> I confirm signed consent, eligibility, CMV status and transplant date for follow-up.</label>'+

 '<p class="hint">A permanent Study ID (for example, NCMV001) will be generated by the server on approved enrollment. Screening does not assign a Study ID.</p>'+
 '<div id="tw-assigned-study-id" class="status" role="status" aria-live="polite">Study ID pending approved enrollment.</div>'+
 btn('Confirm enrollment and proceed to randomization','tw-enroll-save')+'</section></div>'+
 '<section class="study-card" id="tw-inline-rand-panel"><h3>5 · Randomization</h3>'+
 '<p id="tw-inline-rand-status" class="hint" role="status">Complete enrollment to enable randomization.</p>'+
 '<label><input id="tw-inline-rand-confirm" type="checkbox" style="width:auto"> I confirm the participant identity, signed consent, completed eligibility and donor/induction stratum.</label>'+
 btn('Confirm and randomize','tw-inline-rand-submit')+'</section>'+
 btn('Advanced randomization view','tw-enroll-randomize')+
 '<h3>Screening and enrollment register</h3><div id="tw-register"></div><div id="tw-status" class="status hide"></div>'
);
panel('pcr','CMV PCR',
 choose('Enrolled subject','tw-pcr-subject',[])+
 '<h3>Seven protocol timepoints and repeat specimens</h3><div id="tw-pcr-table"></div>'+
 '<section class="study-card"><h3>Microbiology specimen requisition</h3>'+
 '<p class="hint">Print an individual coded requisition for an existing protocol specimen. Printing does not record collection or laboratory completion.</p>'+
 choose('Scheduled PCR specimen','tw-pcr-print-id',[])+btn('Print coded PCR requisition','tw-pcr-print')+'</section>'+
 '<div class="study-columns"><section class="study-card"><h3>Specimen collection</h3>'+
 choose('Planned specimen','tw-collect-id',[])+field('Collection date','tw-collected','date')+
 field('Lab accession reference','tw-accession')+btn('Record collection','tw-collect-save')+
 '</section><section class="study-card"><h3>Laboratory result</h3>'+
 choose('Collected specimen','tw-result-id',[])+field('Reported date','tw-reported','date')+
 field('Assay/platform','tw-assay')+
 choose('Result category','tw-result-kind',[['','Select reported category'],['not_detected','Not detected'],['quantified','Quantified'],['detected_below_loq','Below quantification'],['invalid','Invalid']])+
 field('CMV viral load (IU/mL; quantified only)','tw-viral-load','number')+
 field('Lower limit (IU/mL; if known)','tw-loq','number')+
 choose('Laboratory QC','tw-qc',[['','Select reported QC'],['pass','Pass'],['fail','Fail']])+
 field('Correction reason (if editing result)','tw-result-reason')+
 btn('Submit lab result for verification','tw-result-save')+'</section></div>'+
 '<section class="study-card"><h3>Source review</h3>'+
 choose('Submitted result','tw-verify-id',[])+field('Signed source review reason','tw-review-reason')+
 btn('Verify result','tw-verify-save')+'</section><div id="tw-pcr-status" class="status hide"></div>'
);
panel('inventory','Project drug stock',
 '<p class="hint">Valganciclovir received from the vendor and kept in the project cupboard. Patient issues automatically reduce stock.</p>'+
 '<div id="tw-stock-summary"></div><div class="study-card" id="tw-stock-receipt"><h3>Receive valganciclovir stock</h3>'+
 field('Batch/lot reference','tw-lot')+field('Received on','tw-receipt-date','date')+
 field('Expires on','tw-expiry','date')+field('Number of 450 mg tablets','tw-received','number')+field('Vendor','tw-stock-vendor')+field('Invoice / delivery reference','tw-stock-invoice')+
 btn('Receive stock','tw-stock-save')+'</div>'+
 '<div class="study-card"><h3>Batch inventory</h3><div id="tw-stock-lots" style="overflow:auto"></div></div>'+
 '<details><summary>Vendor receipt history</summary><div id="tw-receipt-history"></div></details>'+btn('Refresh inventory','tw-stock-refresh')+'<div id="tw-stock-status" class="status hide"></div>');
panel('drug','Patient drug issues',
 choose('Enrolled subject','tw-drug-subject',[])+
 '<div id="tw-drug-allocation" class="hint">No randomized allocation verified.</div>'+
 '<div class="study-columns">'+
 '<section class="study-card"><h3>Authorize against signed clinical order</h3>'+
 field('Paper prescription reference','tw-rx')+field('Signed date','tw-rx-date','date')+
 field('Independently verified allocation reference','tw-allocation')+
 field('Renal adjustment assessment reference','tw-renal')+
 field('Prescribed dosing instruction','tw-instruction')+
 btn('Record prescription authorization','tw-auth-save')+'</section>'+
 '<section class="study-card"><h3>Issue study medication</h3>'+
 choose('Authorized order for this participant','tw-order-id',[])+
 choose('Stock lot','tw-lot-id',[])+field('Issue date','tw-issue-date','date')+
 field('Number of tablets','tw-issued','number')+btn('Record tablet issue','tw-dispense-save')+
 '</section><section class="study-card"><h3>Record returned medication</h3>'+
 choose('Dispense entry for this participant','tw-dispense-id',[])+
 field('Returned quantity','tw-return-qty','number')+field('Returned date','tw-return-date','date')+
 choose('Disposition','tw-disposition',[['quarantine','Quarantine'],['destruction_pending','Destruction pending'],['destroyed','Destroyed']])+
 btn('Record return without restocking','tw-return-save')+'</section></div>'+
 '<div class="study-card"><h3>Accountability ledger</h3><div id="tw-ledger"></div></div>'+
 '<div class="study-card"><h3>Tablet issue receipt</h3><div id="tw-slip">Generate a confirmed issue to print and sign.</div>'+
 btn('Print issue receipt','tw-mss-print')+'</div>'+
 '<div id="tw-drug-status" class="status hide"></div>'
);
panel('crf','Structured eCRF and clinical logs',
 choose('Study participant','tw-crf-subject',[])+
 choose('CRF section','tw-crf-section',[])+
 '<p class="hint" id="tw-crf-descriptor">C–L map to CRF v3.0. M–P add dated source details for clinical care already received; they do not add mandatory tests or alter treatment.</p>'+
 '<label>Event/assessment date<input type="date" id="tw-crf-date"></label>'+
 '<div id="tw-crf-fields" class="study-columns"></div>'+
 '<div id="tw-crf-source" class="study-card hide" aria-live="polite"></div>'+
 btn('Use reviewed eligibility measurements','tw-crf-source-copy')+
 '<div id="tw-crf-draft-status" class="status">No draft loaded.</div>'+
 '<label id="tw-crf-reason-wrap" class="hide">Correction reason<input id="tw-crf-reason" maxlength="500" placeholder="What was corrected? Minimum 8 characters"></label>'+
 btn('Save draft','tw-crf-save')+' '+
 btn('Submit completed form','tw-crf-submit')+' '+
 btn('Close editor','tw-crf-close-edit')+
 '<div class="study-card"><h3>Submitted forms and review states</h3>'+
 '<div id="tw-crf-entries"></div></div>'+
 '<div id="tw-crf-status" class="status hide"></div>'
);
panel('randomization','Concealed randomization',
 '<div class="study-card"><h3>1:1 concealed assignment</h3>'+
 '<p class="hint">Variable permuted blocks stratified by rATG (yes/no) × living/deceased donor. '+
 'The next assignment is released after enrollment and recorded eligibility. Each participant receives one permanent allocation.</p>'+
 '<div id="tw-rand-overview" class="hint">Checking signed sequence readiness…</div></div>'+
 '<div class="study-card" id="tw-rand-registry-panel"><h3>Find registered patient by CR number</h3>'+
 field('Search hospital CR number, name or study ID','tw-rand-search','search')+
 btn('Fetch registry records','tw-rand-fetch')+
 choose('Registry patient · CR number','tw-rand-patient',[])+
 '<p id="tw-rand-progress" class="hint" role="status">Choose a registered patient. Screening and enrollment status will appear here.</p>'+
 btn('Continue selected patient to enrollment','tw-rand-continue')+'</div>'+
 '<div class="study-card" id="tw-rand-assign-panel"><h3>Release next concealed allocation</h3>'+
 choose('Enrolled participant · CR number / study ID','tw-rand-subject',[])+
 '<div id="tw-rand-subject-status" class="hint">Choose an eligible enrolled subject.</div>'+
 '<label><input type="checkbox" id="tw-rand-eligibility-confirm" style="width:auto"> '+
 'I confirm signed consent and all eligibility criteria, including induction and donor type.</label>'+
 btn('Confirm and randomize participant','tw-rand-assign')+
 '<p class="hint">A single irreversible allocation is released. Nominal arms require Cockcroft–Gault renal adjustment and a separate signed prescription.</p></div>'+
 '<div class="study-card" id="tw-rand-custodian-panel"><h3>Independent statistician/custodian only</h3>'+
 '<p class="hint">Upload the signed allocation package generated independently offline. '+
 'Only its fingerprint and stratum capacities are displayed; future treatment groups are never shown. '+
 'A plan cannot be replaced, edited or regenerated after locking.</p>'+
 '<label>Locally held signed sequence JSON<input id="tw-rand-file" type="file" accept=".json,application/json"></label>'+
 '<div id="tw-rand-file-info" class="hint">No confidential sequence uploaded.</div>'+
 '<p class="hint">Before import or generation, reconcile any earlier worksheet allocations against signed source records. Never rerandomize an existing participant. Include this reconciliation reference in an imported package.</p>'+
 btn('Permanently lock signed sequence','tw-rand-lock')+'<hr><h4>Generate and lock here</h4><p>The independent custodian must personally approve the final specification before the first randomization. Future allocations are never displayed.</p>'+field('Custodian name and appointment reference','tw-rand-custodian-ref')+field('Signed final specification reference','tw-rand-spec-ref')+field('Prior-allocation reconciliation / no prior enrollment signed reference','tw-rand-reconcile-ref')+field('Prespecified variable block sizes (comma separated)','tw-rand-sizes')+'<label><input id="tw-rand-independent" type="checkbox"> I am independently appointed and do not determine eligibility.</label>'+btn('Generate and permanently lock official sequence','tw-rand-generate')+'</div>'+
 '<div class="study-card" id="tw-rand-groups-panel"><h3>Independent custodian: realized balance only</h3>'+
 '<div id="tw-rand-groups" class="hint">Only assigned participants are counted.</div></div>'+
 '<div id="tw-rand-status" class="status hide" role="status"></div>'
);
panel('security','Account security',
 '<div class="study-card"><h3>Register two-factor authenticator</h3>'+
 '<p class="hint">Use a trusted authenticator application. Treat the setup secret as a password; never share it or post it into chat.</p>'+
 btn('Generate private authenticator secret','tw-mfa-setup')+
 '<div id="tw-mfa-secret" class="status hide" style="white-space:pre-wrap"></div>'+
 field('Enter a current 6-digit authenticator code','tw-mfa-code')+
 btn('Confirm and enable authenticator','tw-mfa-confirm')+
 '<div id="tw-mfa-status" class="status hide"></div></div>'+
 '<div class="study-card"><h3>Change my password</h3>'+
 '<label>Current password<input type="password" id="tw-oldpassword" autocomplete="current-password"></label>'+
 '<label>New password<input type="password" id="tw-newpassword" autocomplete="new-password"></label>'+
 field('Authenticator code if enabled','tw-password-otp')+btn('Change password and sign out all devices','tw-change-password')+'</div>'
);
panel('staff','Staff access',
 '<div class="study-card"><h3>Individual account invitation</h3>'+
 '<label>Unique username (e.g., saisree)<input id="tw-username" type="text" minlength="3" maxlength="100" autocapitalize="off" spellcheck="false" autocomplete="off" placeholder="saisree"></label>'+
 field('Staff name','tw-fullname')+
 choose('Delegated role','tw-role',[['scientist','Project scientist'],['nurse','Research nurse'],['technician','Lab technician'],['microbiology','Microbiology'],['pharmacy','Project drug custodian'],['consultant','Consultant'],['pg','PG resident'],['monitor','CRA / monitor'],['randomization_custodian','Independent allocation custodian (admin invitation only)']])+
 btn('Generate one-time staff activation','tw-invite-save')+
 '<div id="tw-invitation" class="status hide" style="white-space:pre-wrap"></div></div>'+
 '<div class="study-card"><h3>Bulk provision 1–15 staff</h3>'+
 '<p class="hint">One per line: unique_username | Staff full name | delegated_role. Each receives a separate private activation; no shared passwords. Roles: scientist, nurse, technician, microbiology, pharmacy, consultant, pg, monitor.</p>'+
 '<textarea id="tw-bulk-input" rows="7" placeholder="username | Name | role"></textarea>'+
 btn('Generate named invitations for this batch','tw-bulk-save')+
 '<pre id="tw-bulk-result" class="status hide" style="white-space:pre-wrap;overflow:auto"></pre></div>'+
 '<div class="study-card"><h3>Named staff · 90-day authorization</h3><p class="hint">Each person keeps their own password. Access expires after 90 days, with investigator-controlled renewal or immediate revocation.</p><div id="tw-accounts"></div></div>'+
 '<p class="hint">Each person activates their account and chooses a private password. Never share a common account. Use your individual username and password. Account access remains administrator-controlled.</p>'+
 '<div id="tw-staff-status" class="status hide"></div>'
);
var css=document.createElement('style');
css.textContent='.study-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.study-card{padding:18px;margin:12px 0;border:1px solid #e3eaf4;border-radius:12px}.study-card h3{margin-top:0}.study-columns input[type=checkbox]{width:auto}.study-columns label{margin-bottom:8px}#tw-pcr-table,#tw-register,#tw-ledger{overflow:auto}#tw-pcr-table table,#tw-register table,#tw-ledger table{border-collapse:collapse;width:100%;font-size:12px}#tw-pcr-table td,#tw-pcr-table th,#tw-register td,#tw-register th,#tw-ledger td,#tw-ledger th{border-bottom:1px solid #e6ebf2;padding:9px;text-align:left;white-space:nowrap}@media(max-width:860px){.study-columns{grid-template-columns:1fr}#workspace>#study,#workspace>#pcr,#workspace>#drug,#workspace>#staff{grid-column:1!important}}';
document.head.appendChild(css);
var loginPanelElement=$('loginPanel');
loginPanelElement.insertAdjacentHTML('beforeend','<hr><h3>Activate individual staff account</h3>'+
 field('One-time activation token','tw-token')+
 '<label>Choose a private password<input type="password" id="tw-password" autocomplete="new-password"></label>'+
 btn('Activate account','tw-activate-save')+'<div id="tw-activate-status" class="status hide"></div>');
// Historical source dates must not be guessed from today's system clock.
for(const id of ['tw-screen-date','tw-consent-date','tw-enroll-date','tw-anchor-date','tw-collected','tw-reported','tw-rx-date'])$(id).value='';
for(const id of ['tw-receipt-date','tw-issue-date','tw-return-date'])$(id).value=today();
var perms={inventory:['pi','pharmacy','scientist','monitor','admin'],tasks:['pi','consultant','scientist','nurse','pg','technician','microbiology','pharmacy','monitor','admin'],randomization:['pi','consultant','pharmacy','scientist','monitor','randomization_custodian'],crf:['pi','consultant','scientist','nurse','pg','technician','microbiology','pharmacy','monitor'],study:['pi','consultant','scientist'],pcr:['pi','consultant','scientist','nurse','technician','microbiology','monitor'],drug:['pi','consultant','scientist','pharmacy','monitor'],staff:['pi','admin'],security:['pi','admin','consultant','pg','scientist','nurse','technician','microbiology','pharmacy','monitor','randomization_custodian']};
function setRole(){
 var r=$('currentRole').textContent.trim();
 for(const k of Object.keys(perms))$('btn'+k).classList.toggle('hide',!perms[k].includes(r));
 if($('tw-role')){
   const option=Array.from($('tw-role').options).find(o=>o.value==='randomization_custodian');
   if(option)option.disabled=!window.currentAdmin;
 }
 if(r==='randomization_custodian'){
   for(const btn of menu.querySelectorAll('button')){
     if(!['btnrandomization','btnsecurity'].includes(btn.id) && btn!==logoutBtn){
       btn.classList.add('hide');
     }
   }
 }
 for(const [id,roles] of [
  ['tw-screen-save',['pi','consultant','scientist']],['tw-consent-save',['pi','consultant','scientist']],['tw-screening-correct-save',['pi','consultant']],['tw-checklist-save',['pi','consultant']],['tw-exception-staff-save',['pi','consultant','scientist']],['tw-exception-pi-save',['pi','scientist']],['tw-enroll-save',['pi']],
  ['tw-collect-save',['pi','consultant','scientist','nurse','technician','microbiology']],
  ['tw-result-save',['microbiology','technician']],
  ['tw-verify-save',['pi','consultant','scientist','monitor']],
  ['tw-stock-save',['pharmacy']],['tw-auth-save',['pi','consultant']],
  ['tw-dispense-save',['pharmacy']],['tw-return-save',['pharmacy']],
  ['tw-invite-save',['pi','admin']]
 ])$(id).classList.toggle('hide',!roles.includes(r)&&!window.currentWorkspaceFullAccess);
 $('tw-stock-receipt').classList.toggle('hide',!(['pharmacy'].includes(r)||window.currentWorkspaceFullAccess));
 $('tw-pi-exception-controls').classList.toggle('hide',!(window.currentNamedPi||window.currentStudyCoordinator||window.currentProjectScientist));
 if(window.currentWorkspaceFullAccess){
  $('btnstaff').classList.toggle('hide',!window.currentAdmin&&!window.currentPiAuthorized);
  const option=Array.from($('tw-role').options).find(o=>o.value==='randomization_custodian');
  if(option){option.disabled=true;option.hidden=true;}
 }
 $('tw-mfa-setup').closest('.study-card').classList.toggle('hide',!!window.passwordOnlyLogin);
 $('tw-password-otp').parentElement.classList.toggle('hide',!!window.passwordOnlyLogin);
}
var originalApply=applyRoleUI;
applyRoleUI=function(role){originalApply(role);setRole();};
var oldTab=tab;
tab=async function(name){
 if(activeTab==='study'){
  try{await saveEligibilityDraftNow();}
  catch(e){show('tw-status','Eligibility draft not saved: '+e.message,true);return;}
 }
 if(activeTab==='crf'&&name!=='crf'){
  try{await crfSaveDraft();}catch(e){show('tw-crf-status','Cannot leave CRF with unsaved changes: '+e.message,true);return;}
 }
 if(activeTab==='staff'&&name!=='staff'){
  $('tw-invitation').textContent='';$('tw-invitation').classList.add('hide');
  $('tw-bulk-result').textContent='';$('tw-bulk-result').classList.add('hide');
 }
 if(['tasks','study','pcr','drug','inventory','staff','security','crf','randomization'].includes(name)){
  if(activeTab==='entry'){try{await saveDraftNow();}catch(e){show('msg','Draft not saved: '+e.message,true);return;}}
  activeTab=name;
  for(const section of ['dashboard','registry','review','entry','dose','due','tasks','study','pcr','drug','inventory','staff','security','crf','randomization']){
   $(section).classList.toggle('hide',section!==name);
   $('btn'+section).classList.toggle('selected',section===name);
  }
  root.querySelector('.grid').classList.add('hide');
  await task(name==='inventory'?'tw-stock-status':name==='pcr'?'tw-pcr-status':name==='drug'?'tw-drug-status':name==='randomization'?'tw-rand-status':'tw-status',async()=>{
   if(name==='tasks'){await loadTasks();}
    if(name==='study'){
     $('tw-assigned-study-id').textContent='Study ID: loading selected participant…';
     await loadRegistry();await loadSubjects();await loadEligibilitySchema();await selectEnrollmentPatient();
     await refreshInlineRandomization();
   }
   if(name==='pcr'){await loadSubjects();await loadPCR();}
   if(name==='drug'){await loadSubjects();await loadDrug();}
    if(name==='inventory'){await loadInventory();}
   if(name==='staff'){await loadAccounts();}
   if(name==='randomization'){await loadRandomization();}
   if(name==='crf'){await loadSubjects();await loadCrfSchema();await loadCrfEntries();}
  });
 }else{
  await oldTab(name);
  // An older asynchronous dashboard load may finish after a newer tab opens.
  // Never let that stale completion hide the newly selected study panel.
  if(activeTab!==name)return;
  for(const k of Object.keys(perms)){$(k).classList.add('hide');$('btn'+k).classList.remove('selected');}
 }
};
function registryLabel(p){return (p.cr_number?'CR '+p.cr_number+' · ':'')+(p.name||'')+((p.study_id||p.screening_code)?' · '+(p.study_id||p.screening_code):'');}
function recruitmentLabel(s){return String(s?.screening_disposition||s?.status||'Registered').replaceAll('_',' ');}
function subjectLabel(s){return (s.cr_number?'CR '+s.cr_number+' · ':'')+(s.study_code||s.screening_code)+' · '+recruitmentLabel(s);}
let registryLoadRequest=0;
async function loadRegistry(){
 const request=++registryLoadRequest,selectedAtStart=selected;
 const people=await api('/api/patients?limit=100');
 if(request!==registryLoadRequest||selectedAtStart!==selected)return;
 // A selected patient may be outside the newest 100 records; fetch that record
 // explicitly instead of silently falling back to another person's first row.
 if(selected&&!people.some(p=>p.id===selected)){
  people.unshift((await api('/api/patients/'+encodeURIComponent(selectedAtStart))).patient);
 }
 if(request!==registryLoadRequest||selectedAtStart!==selected)return;
 fill('tw-patient',people,'id',registryLabel);
 $('tw-patient').value=selected||'';
}
function showEnrollmentStudyId(){
 // Only the authoritative selected registry patient may supply this label;
 // never fall back to a prior form value while the next context is loading.
 const subject=studySubjects.find(s=>s.patient_id===selected);
 $('tw-assigned-study-id').textContent=subject?.study_code?
  'Study ID: '+subject.study_code+' · permanently assigned at approved enrollment.':
  'Study ID: pending · automatically assigned only after enrollment is approved.';
}
async function selectEnrollmentPatient(){
 $('tw-patient').value=selected||'';
 showEnrollmentStudyId();
 const subject=studySubjects.find(s=>s.patient_id===selected);
 $('tw-correct-digg').value=subject?.donor_cmv_igg||'';
 $('tw-correct-rigg').value=subject?.recipient_cmv_igg||'';
 $('tw-correct-source').value='';
 $('tw-correct-reason').value='';
 $('tw-screened').value=subject?.status==='screened'?String(subject.id):'';
 $('tw-checklist-subject').value=subject?String(subject.id):'';
 if(participantContext?.patient_id===selected&&participantContext.transplant_on)$('tw-anchor-date').value=participantContext.transplant_on;
 await loadEligibilityReview();
 updateConsentPanel();
}
function updateConsentPanel(){
 const sid=n('tw-checklist-subject'),subject=studySubjects.find(x=>x.id===sid&&x.patient_id===selected);
 const review=window.cmvSavedEligibility?.sid===sid?window.cmvSavedEligibility.assessment:null;
 const recorded=Boolean(subject?.consent_recorded);
 $('tw-consent-save').disabled=!subject||subject.status!=='screened'||recorded||!review||window.cmvEligibilityDirty;
 $('tw-decline-consent').disabled=!subject||subject.status!=='screened'||recorded;
 $('tw-consent-status').textContent=!subject?'Screen a patient first.':
  recorded?'Signed consent already recorded; source preserved.':
  !review?'Save clinical eligibility before consent.':
  'Clinical eligibility saved. Record signed consent before enrollment.';
}
$('tw-patient').onchange=()=>{void task('tw-status',async()=>{
 const id=value('tw-patient');
 if(!id){clearParticipant();await selectEnrollmentPatient();return;}
 await window.choose(id);await selectEnrollmentPatient();
});};
async function loadSubjects(){
 const gathered=[];let before=null;
 for(let page=0;page<100;page++){
  const records=await api('/api/trial/subjects?limit=200'+(before?'&before_id='+before:''));
  gathered.push(...records);
  if(records.length<200)break;
  const next=records[records.length-1].id;
  if(before!==null&&next>=before)throw Error('Participant paging cursor did not advance');
  before=next;
 }
 studySubjects=gathered;
 fill('tw-screened',studySubjects.filter(x=>x.status==='screened'),'id',subjectLabel);
 fill('tw-checklist-subject',studySubjects,'id',subjectLabel);
 var active=studySubjects.filter(x=>x.enrolled_on);
 for(const id of ['tw-pcr-subject','tw-drug-subject','tw-crf-subject','tw-rand-subject']){
  fill(id,id==='tw-rand-subject'?active.filter(x=>x.status==='enrolled'):active,'id',subjectLabel);$(id).value=participantSubject?String(participantSubject):'';
 }
 fill('tw-context-subject',studySubjects,'id',subjectLabel);
 $('tw-context-subject').value=participantSubject?String(participantSubject):'';
 $('tw-register').innerHTML='<table><thead><tr><th>CR number / Study code</th><th>Status</th><th>D+/R+</th><th>Signed consent</th></tr></thead><tbody>'+
 studySubjects.map(x=>'<tr><td>'+txt(subjectLabel(x))+'</td><td>'+txt(recruitmentLabel(x))+'</td><td>'+String(x.d_plus_r_plus)+'</td><td>'+String(x.consent_recorded)+'</td></tr>').join('')+'</tbody></table>';
}
/* Patient-centred workflow: allocation remains a separate confirmed transaction
   within the enrollment page; never release it when enrollment is saved. */
let inlineRandomizationRequest=0;
async function refreshInlineRandomization(){
 const request=++inlineRandomizationRequest,patient=selected,sid=participantSubject;
 const target=$('tw-inline-rand-status'),button=$('tw-inline-rand-submit');
 button.disabled=true;$('tw-inline-rand-confirm').checked=false;
 const subject=studySubjects.find(x=>x.id===sid&&x.patient_id===patient);
 if(!subject){target.textContent='Select and screen this patient first.';return;}
 if(!subject.enrolled_on||subject.status!=='enrolled'){
  target.textContent='Enrollment must be confirmed before randomization.';return;
 }
 try{
  const allocation=await api('/api/trial/randomization/subjects/'+sid+'/allocation');
  if(request!==inlineRandomizationRequest||selected!==patient||participantSubject!==sid)return;
  if(allocation.randomized){
   target.textContent='Already randomized · '+allocation.allocation_code+'. A second allocation is not permitted.';
   return;
  }
  const check=await api('/api/trial/randomization/subjects/'+sid+'/preflight');
  if(request!==inlineRandomizationRequest||selected!==patient||participantSubject!==sid)return;
  target.textContent=check.ready?
   'Ready: '+subject.study_code+' · '+check.stratum+'. One irreversible concealed assignment will be released on confirmation.':
   'Not ready: '+check.reason;
  button.disabled=!check.ready;
 }catch(e){if(request===inlineRandomizationRequest){target.textContent=e.message;button.disabled=true;}}
}
$('tw-inline-rand-submit').onclick=()=>{void task('tw-status',async()=>{
 const sid=participantSubject,patient=selected,button=$('tw-inline-rand-submit');
 const subject=studySubjects.find(x=>x.id===sid&&x.patient_id===patient);
 if(!subject?.study_code||button.disabled)throw Error('Choose one enrolled participant with a ready randomization preflight');
 if(!$('tw-inline-rand-confirm').checked)
  throw Error('Confirm the signed consent, eligibility and stratum before randomization');
 if(!confirm('Randomize '+subject.study_code+' for CR '+subject.cr_number+'? The next concealed assignment cannot be undone.'))return;
 button.disabled=true;
 try{
  const r=await api('/api/trial/randomization/subjects/'+sid+'/assign',{
    method:'POST',body:JSON.stringify({investigator_confirmation:true,stratification_verified:true})
  });
  if(selected===patient){
   notify('tw-status','Randomized '+r.study_code+' · allocation '+r.allocation_code+
     ' · nominal '+r.assigned_arm_mg+' mg OD. Use the signed renal-adjusted prescription for dispensing.');
   await loadSubjects();await selectParticipantSubject(sid);await refreshInlineRandomization();
   window.dispatchEvent(new Event('cmv:workflow-updated'));
  }
 }catch(e){await refreshInlineRandomization();throw e;}
 });};

/* Action worklist: read-only navigation, never an allocation/clinical write. */
var taskEntries=[];
async function loadTasks(){
 const r=await api('/api/trial/action-worklist?limit=200');
 taskEntries=r.actions||[];
 const summary=$('tw-task-counts');
 summary.textContent=r.total+' outstanding action(s) · '+r.as_of+' · '+Object.entries(r.counts||{})
   .map(([name,count])=>name+': '+count).join(' · ');
 renderTasks();
}
function renderTasks(){
 const filter=value('tw-task-filter').toLowerCase();
 const items=taskEntries.filter(a=>!filter||
   (filter==='enrollment' && /eligibility|enrollment/i.test(a.category))||
   a.category.toLowerCase().includes(filter));
 $('tw-task-items').innerHTML=items.length?items.map((a,i)=>
  '<article class="worklist-item"><div><span class="worklist-category">'+txt(a.category)+'</span>'+
  '<strong>'+txt(a.study_code||'Screened participant')+'</strong>'+
  '<p>'+txt(a.detail)+'</p>'+
  (a.target_on?'<small>Scheduled target '+txt(a.target_on)+'</small>':'')+'</div>'+
  '<button class="secondary" data-task-idx="'+taskEntries.indexOf(a)+'" aria-label="Open '+txt(a.category)+' for '+txt(a.study_code)+'">Open</button></article>'
 ).join(''):'<p class="hint">No matching actions. This does not imply that all trial data are verified or complete.</p>';
}
$('tw-task-filter').onchange=renderTasks;
$('tw-task-refresh').onclick=()=>{void task('tw-task-status',loadTasks);};
$('tw-task-items').onclick=e=>{const btn=e.target.closest('[data-task-idx]');if(!btn)return;
 void task('tw-task-status',async()=>{
  const item=taskEntries[Number(btn.dataset.taskIdx)];
  if(!item)throw Error('Refresh the worklist before opening this item');
  await window.choose(item.patient_id);
  if(selected!==item.patient_id)throw Error('Patient context changed; select the action again');
  await tab(item.route==='randomization'?'study':item.route);
 });
};

async function loadPCR(){
 const sid=n('tw-pcr-subject');resetPCRControls();if(!sid)return;
 if(!await selectParticipantSubject(sid))return;
 const contextVersion=participantRequest;
 const records=(await api('/api/trial/subjects/'+sid+'/pcr')).pcr_records;
 if(contextVersion!==participantRequest||sid!==participantSubject||sid!==n('tw-pcr-subject'))return;
 pcrRecords=records;pcrLoadedSubject=sid;
 if(typeof window.cmvRenderPcrVisits==='function')window.cmvRenderPcrVisits(records,sid);
 $('tw-pcr-table').innerHTML='<table><thead><tr><th>Code</th><th>Month</th><th>Target</th><th>Status</th><th>Viral load (IU/mL)</th></tr></thead><tbody>'+
 pcrRecords.map(x=>'<tr><td>'+txt(x.specimen_code)+'</td><td>'+x.scheduled_month+'</td><td>'+txt(x.target_on)+'</td><td>'+txt(x.status)+'</td><td>'+txt(x.quantitative_iu_ml??'—')+'</td></tr>').join('')+'</tbody></table>';
 fill('tw-pcr-print-id',pcrRecords.filter(x=>x.attempt===1),'id',
   x=>x.specimen_code+' · Month '+x.scheduled_month+' · '+x.status);
 $('tw-pcr-print').disabled=!n('tw-pcr-print-id');
 fill('tw-collect-id',pcrRecords.filter(x=>x.status==='planned'),'id',x=>x.specimen_code);
 fill('tw-result-id',pcrRecords.filter(x=>['collected','result_entered','verified'].includes(x.status)),'id',x=>x.specimen_code);
 fill('tw-verify-id',pcrRecords.filter(x=>x.status==='result_entered'),'id',x=>x.specimen_code);
 for(const [button,selection] of [['tw-collect-save','tw-collect-id'],['tw-result-save','tw-result-id'],['tw-verify-save','tw-verify-id']])$(button).disabled=!n(selection);
}
async function loadInventory(){
 drugLots=await api('/api/trial/pharmacy/lots');
 try{const receipts=await api('/api/trial/pharmacy/receipts');$('tw-receipt-history').innerHTML=receipts.map(x=>'<p>'+txt([x.received_on,x.lot_number,x.quantity_received+' tablets',x.vendor,x.invoice_reference].filter(Boolean).join(' · '))+'</p>').join('')||'No receipts';}catch(e){$('tw-receipt-history').textContent='Receipt history unavailable; retry.';}
 const sum=(rows,key)=>rows.reduce((n,x)=>n+Number(x[key]||0),0);
 const current=today(),usable=drugLots.filter(x=>x.expiry_on>=current);
 $('tw-stock-summary').textContent='Received: '+sum(drugLots,'quantity_received')+' tablets · Available unexpired: '+sum(usable,'quantity_on_hand')+' · Expired balance: '+sum(drugLots.filter(x=>x.expiry_on<current),'quantity_on_hand');
 $('tw-stock-lots').innerHTML=drugLots.length?'<table><thead><tr><th>Batch</th><th>Received</th><th>Expires</th><th>Received qty</th><th>Balance</th><th>Status</th></tr></thead><tbody>'+
 drugLots.map(x=>'<tr><td>'+txt(x.lot_number)+'</td><td>'+txt(x.received_on)+'</td><td>'+txt(x.expiry_on)+'</td><td>'+txt(x.quantity_received)+'</td><td>'+txt(x.quantity_on_hand)+'</td><td>'+txt(x.expiry_on<current?'Expired':x.quantity_on_hand===0?'Depleted':x.expiry_on<=new Date(Date.parse(current)+30*86400000).toISOString().slice(0,10)?'Expires within 30 days':'Available')+'</td></tr>').join('')+'</tbody></table>':'No recorded stock receipts.';
}
$('tw-stock-refresh').onclick=()=>{void task('tw-stock-status',loadInventory);};
async function loadDrug(){
 const sid=n('tw-drug-subject');drugLoadedSubject=null;
 for(const id of ['tw-auth-save','tw-dispense-save','tw-return-save'])$(id).disabled=true;
 if(!sid){resetDrugControls();return;}
 if(!await selectParticipantSubject(sid))return;
 const contextVersion=participantRequest;
 if(['pharmacy','scientist','pi','monitor','admin'].includes($('currentRole').textContent.trim())){
  drugLots=await api('/api/trial/pharmacy/lots');
  fill('tw-lot-id',drugLots.filter(x=>x.quantity_on_hand>0&&x.expiry_on>=today()),'id',x=>x.lot_number+' ('+x.quantity_on_hand+' remaining)');
 }
 var p=await api('/api/trial/subjects/'+sid+'/pharmacy');
 if(contextVersion!==participantRequest||sid!==participantSubject||sid!==n('tw-drug-subject'))return;
 if(['pi','consultant','pharmacy'].includes($('currentRole').textContent.trim())){
   const allocation=await api('/api/trial/randomization/subjects/'+sid+'/allocation');
   if(contextVersion!==participantRequest||sid!==participantSubject||sid!==n('tw-drug-subject'))return;
   const banner=$('tw-drug-allocation');
   if(banner)banner.textContent=allocation.randomized?
    'Verified assignment '+allocation.allocation_code+' · nominal '+allocation.assigned_arm_mg+' mg OD (renal-adjusted prescribing required)':
    'No randomized allocation: prescriptions and dispensing must not proceed.';
   if(allocation.randomized)$('tw-allocation').value=allocation.allocation_code;
 }
 $('tw-ledger').innerHTML='<table><thead><tr><th>Issue reference</th><th>Issued</th><th>Returned</th><th>Unreconciled</th></tr></thead><tbody>'+
 p.dispenses.map(x=>'<tr><td>'+txt(x.slip_code)+'</td><td>'+x.quantity_issued+'</td><td>'+x.total_returned+'</td><td>'+x.remaining_unreconciled+'</td></tr>').join('')+'</tbody></table>';
 drugLoadedSubject=sid;
 fill('tw-order-id',p.orders||[],'id',x=>x.prescription_ref+(x.authorized_dose_instruction?' · '+x.authorized_dose_instruction:''));
 fill('tw-dispense-id',p.dispenses||[],'id',x=>x.slip_code+' · '+x.remaining_unreconciled+' unreconciled');
 for(const id of ['tw-auth-save','tw-dispense-save','tw-return-save'])$(id).disabled=false;
}
$('tw-pcr-subject').onchange=()=>{void task('tw-pcr-status',loadPCR);};
$('tw-drug-subject').onchange=()=>{void task('tw-drug-status',loadDrug);};
/* Keep the next clinical step physically visible, even if async status checks
   are still completing. This never submits a form or releases an allocation. */
function openStudyStage(number){
 const step=$('tw-progress-step-'+number);
 if(!step)return false; // legacy UI without progressive wrapper
 for(const item of document.querySelectorAll('#study .tw-progress-stage'))item.open=item===step;
 step.scrollIntoView({block:'nearest'});
 return true;
}
$('tw-screen-save').onclick=()=>{void task('tw-status',async()=>{
 if(!selected||value('tw-patient')!==selected)throw Error('Select the correct patient first');
 if(!value('tw-screen-date'))throw Error('Enter the screening date');
 const existing=participantContext?.patient_id===selected?participantContext.subject:null;
 const version=participantContext?.screening?.version;
 if(existing&&(existing.status!=='screened'||!version))throw Error('Reload the editable screening record');
 const correction=existing?window.prompt('Reason for screening correction or completion'):null;
 if(existing&&(!correction||correction.trim().length<5))return;
 const capturedPatient=selected;
  var r=await api(existing?'/api/trial/subjects/'+existing.id+'/screening':'/api/trial/screening',{method:existing?'PUT':'POST',body:JSON.stringify({
  patient_id:value('tw-patient'),screening_on:value('tw-screen-date'),
   donor_cmv_igg:value('tw-digg')||'unknown',recipient_cmv_igg:value('tw-rigg')||'unknown',
  donor_type:value('tw-donor')||'unknown',donor_relationship:value('tw-relationship')||null,
  participant_initials:value('tw-initials')||null,
  age_at_transplant:value('tw-screen-age')?n('tw-screen-age'):null,
  sex_at_birth:value('tw-sex')||null,
   screening_note:value('tw-screening-notes')||null,
  ratg_induction:value('tw-ratg')===''?null:value('tw-ratg')==='true',
  eligibility_attested:false,
  ...(existing?{expected_version:version,correction_reason:correction.trim()}:{})})});
 if(selected!==capturedPatient)return;
 notify('tw-status','Screening '+r.screening_code+' saved. Review the eligibility checklist before enrollment.');
 await loadSubjects();await selectParticipantSubject(r.id);await selectEnrollmentPatient();
 openStudyStage(2);
 window.dispatchEvent(new Event('cmv:workflow-updated'));
 if(!$('tw-progress-step-2'))$('tw-checklist-subject').scrollIntoView({block:'center'});
});};
$('tw-screening-correct-save').onclick=()=>{void task('tw-status',async()=>{
 const subject=studySubjects.find(x=>x.patient_id===selected&&x.status==='screened');
 if(!subject)throw Error('Select an existing screened participant to correct the recorded CMV IgG results');
 const source=value('tw-correct-source'),reason=value('tw-correct-reason');
 if(source.length<3||reason.length<12)
  throw Error('Enter a laboratory source reference and a correction reason of at least 12 characters');
 if(value('tw-correct-digg')===subject.donor_cmv_igg&&value('tw-correct-rigg')===subject.recipient_cmv_igg)
  throw Error('No serostatus change. Review the saved donor and recipient values');
 if(!confirm('Save this source-verified screening correction? A new signed eligibility review will be required.'))return;
 await api('/api/trial/subjects/'+subject.id+'/screening-serostatus',{
  method:'PUT',body:JSON.stringify({
   donor_cmv_igg:value('tw-correct-digg'),recipient_cmv_igg:value('tw-correct-rigg'),
   source_reference:source,correction_reason:reason
  })});
 await loadSubjects();await selectParticipantSubject(subject.id);await selectEnrollmentPatient();
 notify('tw-status','CMV IgG correction recorded in audit history. Revalidate all eligibility criteria before enrollment.');
 openStudyStage(2);
 window.dispatchEvent(new Event('cmv:workflow-updated'));
});};
$('tw-consent-save').onclick=()=>{void task('tw-consent-status',async()=>{
 const id=n('tw-checklist-subject'),subject=studySubjects.find(x=>x.id===id&&x.patient_id===selected);
 if(!subject||subject.status!=='screened')throw Error('Select an active screened participant');
 if(window.cmvEligibilityDirty||!window.cmvSavedEligibility?.assessment||window.cmvSavedEligibility.sid!==id)
  throw Error('Complete and save the clinical eligibility review first');
 if(!value('tw-consent-date')||!value('tw-icf'))throw Error('Enter the signed consent date and ICF version');
 if(!$('tw-consent-confirmed').checked)throw Error('Confirm signed consent source verification');
 const captured=selected;
 const saved=await api('/api/trial/subjects/'+id+'/consent',{method:'POST',body:JSON.stringify({
  consent_on:value('tw-consent-date'),consent_version:value('tw-icf'),
  pis_version:value('tw-pis')||null,consent_language:value('tw-consent-language')||null,
  consent_obtained_by:value('tw-consent-obtained')||null,
  signed_consent_source_ref:value('tw-consent-ref')||null,signed_consent_confirmed:true})});
 if(selected!==captured)return;
 await loadSubjects();await selectParticipantSubject(id);await selectEnrollmentPatient();
 $('tw-consent-confirmed').checked=false;
 notify('tw-status',saved.eligible?'Signed consent recorded. Proceed to enrollment.':
  'Signed consent recorded. Resolve remaining eligibility criteria or exception approval.');
 updateConsentPanel();updateEnrollmentReadiness();
 if(saved.eligible)openStudyStage(4);
 window.dispatchEvent(new Event('cmv:workflow-updated'));
});};
$('tw-decline-consent').onclick=()=>{void task('tw-status',async()=>{
 const subject=studySubjects.find(x=>x.patient_id===selected&&x.status==='screened');
 if(!subject)throw Error('Save screening for this patient before recording consent declined');
 if(subject.consent_recorded)throw Error('Signed consent is already recorded; verify the existing source before changing status');
 if(!confirm('Mark the selected screened patient as consent declined? No enrollment or randomization will occur.'))return;
 await api('/api/trial/subjects/'+subject.id+'/consent-declined',{
  method:'POST',body:JSON.stringify({confirmed:true})});
 notify('tw-status','Consent declined recorded. This screening remains in the audit history and is excluded from enrollment.');
 await loadSubjects();await selectEnrollmentPatient();
 window.dispatchEvent(new Event('cmv:workflow-updated'));
});};

$('tw-enroll-save').onclick=()=>{void task('tw-status',async()=>{
 var id=n('tw-screened');if(!id)throw Error('Select a screened subject');
 updateEnrollmentReadiness();
 if($('tw-enroll-save').disabled)
  throw Error($('tw-enrollment-readiness').textContent||'Enrollment prerequisites not met');
 var r=await api('/api/trial/subjects/'+id+'/enroll',{method:'POST',body:JSON.stringify({
  enrolled_on:value('tw-enroll-date'),pcr_anchor_on:value('tw-anchor-date'),
  pcr_anchor_basis:value('tw-anchor-basis'),
  reviewed_eligibility_and_consent:$('tw-pi-consent').checked,approved_visit_anchor:$('tw-pi-consent').checked})});
 notify('tw-status','Enrollment recorded. Study ID '+(r.study_id||r.subject.study_code)+' assigned permanently; seven PCR orders generated. '+(r.late_enrollment?'Late timing recorded; check protocol randomization readiness.':'Continue to randomization.'));
 await loadSubjects();
 showEnrollmentStudyId();
 await selectParticipantSubject(r.subject.id);
 await refreshInlineRandomization();
 openStudyStage(5);
 window.dispatchEvent(new Event('cmv:workflow-updated'));
 if(!$('tw-progress-step-5'))$('tw-inline-rand-panel').scrollIntoView({block:'center'});
});};
$('tw-collect-save').onclick=()=>{void task('tw-pcr-status',async()=>{
 requireProcedureSubject('pcr');
 if(!pcrRecords.some(x=>x.id===n('tw-collect-id')&&x.status==='planned'))
  throw Error('Choose a planned specimen for this participant');
 const collected=value('tw-collected'),accession=value('tw-accession').trim();
 if(!collected){
  $('tw-collected').focus();
  throw Error('Enter the specimen collection date before recording collection.');
 }
 if(accession.length<2){
  $('tw-accession').focus();
  throw Error('Enter a laboratory accession reference (at least 2 characters).');
 }
 var r=await api('/api/trial/pcr/'+n('tw-collect-id')+'/collect',{method:'POST',
  body:JSON.stringify({collected_on:collected,lab_accession:accession})});
 notify('tw-pcr-status','Collected '+r.specimen_code);await loadPCR();
});};
$('tw-result-save').onclick=()=>{void task('tw-pcr-status',async()=>{
 requireProcedureSubject('pcr');
 var r=pcrRecords.find(x=>x.id===n('tw-result-id'));if(!r)throw Error('Select a collected specimen');
 if(!value('tw-reported')){ $('tw-reported').focus();throw Error('Enter the laboratory reported date.'); }
 if(!value('tw-assay').trim()){ $('tw-assay').focus();throw Error('Enter the documented assay/platform.'); }
 if(!value('tw-result-kind')){ $('tw-result-kind').focus();throw Error('Select the laboratory result category.'); }
 if(!value('tw-qc')){ $('tw-qc').focus();throw Error('Select the documented laboratory QC status.'); }
 var updated=await api('/api/trial/pcr/'+r.id+'/result',{method:'PUT',body:JSON.stringify({
  expected_revision:r.revision,reported_on:value('tw-reported'),assay_platform:value('tw-assay'),
  result_kind:value('tw-result-kind'),quantitative_iu_ml:value('tw-viral-load')?n('tw-viral-load'):null,
  lower_limit_iu_ml:value('tw-loq')?n('tw-loq'):null,qc_status:value('tw-qc'),
  correction_reason:value('tw-result-reason')||null})});
 notify('tw-pcr-status',updated.specimen_code+' result saved, awaiting source review');await loadPCR();
});};
$('tw-verify-save').onclick=()=>{void task('tw-pcr-status',async()=>{
 requireProcedureSubject('pcr');
 var r=pcrRecords.find(x=>x.id===n('tw-verify-id'));if(!r)throw Error('Select submitted result');
 var verified=await api('/api/trial/pcr/'+r.id+'/verify',{method:'POST',body:JSON.stringify({
  expected_revision:r.revision,review_reason:value('tw-review-reason')})});
 notify('tw-pcr-status',verified.specimen_code+' source verified by the named reviewer');await loadPCR();
});};
let receiptAttempt=null,issueAttempt=null;
function stableStockRequest(previous,payload){
 const fingerprint=JSON.stringify(payload);
 return previous?.fingerprint===fingerprint?previous:{fingerprint,id:Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('')};
}
$('tw-stock-save').onclick=()=>{void task('tw-stock-status',async()=>{
 if($('tw-stock-save').disabled)return;
 const payload={lot_number:value('tw-lot'),expiry_on:value('tw-expiry'),received_on:value('tw-receipt-date'),
  strength_mg:450,quantity_received:n('tw-received'),vendor:value('tw-stock-vendor')||null,invoice_reference:value('tw-stock-invoice')||null};
 receiptAttempt=stableStockRequest(receiptAttempt,payload);
 $('tw-stock-save').disabled=true;
 let r;
 try{r=await api('/api/trial/pharmacy/lots',{method:'POST',body:JSON.stringify({...payload,request_id:receiptAttempt.id})});receiptAttempt=null;}
 finally{$('tw-stock-save').disabled=false;}
 $('tw-stock-vendor').value='';$('tw-stock-invoice').value='';
 notify('tw-stock-status','Lot '+r.lot_id+' received: '+r.remaining+' tablets');$('tw-lot').value='';$('tw-expiry').value='';$('tw-received').value='';await loadInventory();
});};
$('tw-auth-save').onclick=()=>{void task('tw-drug-status',async()=>{
 requireProcedureSubject('drug');
 var r=await api('/api/trial/subjects/'+n('tw-drug-subject')+'/drug-authorization',{method:'POST',
  body:JSON.stringify({prescription_ref:value('tw-rx'),signed_on:value('tw-rx-date'),
   allocation_reference:value('tw-allocation'),renal_assessment_ref:value('tw-renal'),
   authorized_dose_instruction:value('tw-instruction')})});
 notify('tw-drug-status','Authorized order reference '+r.id);await loadDrug();$('tw-order-id').value=String(r.id);
});};
$('tw-dispense-save').onclick=()=>{void task('tw-drug-status',async()=>{
 requireProcedureSubject('drug');
 if($('tw-dispense-save').disabled)return;
 const sid=n('tw-drug-subject'),payload={authorization_id:n('tw-order-id'),lot_id:n('tw-lot-id'),
   quantity_issued:n('tw-issued'),issued_on:value('tw-issue-date')};
 issueAttempt=stableStockRequest(issueAttempt,{sid,...payload});$('tw-dispense-save').disabled=true;
 let r;
 try{r=await api('/api/trial/subjects/'+sid+'/dispense',{method:'POST',body:JSON.stringify({...payload,request_id:issueAttempt.id})});issueAttempt=null;}
 finally{$('tw-dispense-save').disabled=false;}
 if(sid!==participantSubject)return;
 lastIssuedSlip=Object.freeze({...r,issued_on:payload.issued_on,
   prescription_ref:($('tw-order-id').selectedOptions[0]?.textContent||'').split(' · ')[0]});
 $('tw-mss-print').disabled=false;
 $('tw-slip').innerHTML='<h3>NIMS · ICMR CMV STUDY · TABLET ISSUE RECEIPT</h3>'+
  '<p>Study ID: '+txt(r.study_code)+' | Slip code: '+txt(r.slip_code)+'</p>'+
  '<p>Valganciclovir 450 mg tablets | Quantity issued: '+r.quantity_issued+'</p>'+
  '<p>Lot: '+txt(r.lot_number)+' | Expiry: '+txt(r.expiry_on)+'</p>'+
  '<p>Prescriber signature: ____________________</p><p>Issuing project staff signature: ____________________</p>'+
  '<p>Recipient signature: ____________________  Date: ______________</p>'+
  '<p class="hint">Valid only with checked signed prescription and allocation.</p>';
 $('tw-issued').value='';notify('tw-drug-status','Issued '+r.slip_code+'. Print the slip and obtain physical signatures.');await loadDrug();
});};
$('tw-return-save').onclick=()=>{void task('tw-drug-status',async()=>{
 requireProcedureSubject('drug');
 var r=await api('/api/trial/pharmacy/dispenses/'+n('tw-dispense-id')+'/return',{method:'POST',
  body:JSON.stringify({quantity_returned:n('tw-return-qty'),returned_on:value('tw-return-date'),
   disposition:value('tw-disposition')})});
 notify('tw-drug-status','Returned quantity recorded. Remaining unreconciled: '+r.unreconciled_quantity);await loadDrug();
});};
$('tw-invite-save').onclick=()=>{void task('tw-staff-status',async()=>{
 const username=value('tw-username').toLowerCase();
 const display_name=value('tw-fullname');
 if(!/^[a-z][a-z0-9_.-]{2,99}$/.test(username))
  throw Error('Enter a unique username of at least 3 characters, beginning with a letter (e.g., saisree).');
 if(display_name.length<3)throw Error('Enter the full staff name (at least 3 characters).');
 var r=await api('/api/trial/staff/invite',{method:'POST',body:JSON.stringify({
  username,display_name,role:value('tw-role')})});
 $('tw-invitation').classList.remove('hide');
 $('tw-invitation').textContent='Private activation for '+r.username+' ('+r.role+')\n'+
 r.activation_token+'\nInitial invitation expires in 7 days. After activation the staff account remains valid for 90 days. Hand the code privately.';
 notify('tw-staff-status','Inactive named account created. Activated access lasts 90 days.');
 await loadAccounts();
});};

$('tw-bulk-save').onclick=()=>{void task('tw-staff-status',async()=>{
 const lines=value('tw-bulk-input').split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
 if(!lines.length||lines.length>15)throw Error('Enter 1–15 distinct named staff records');
 const staff=lines.map(line=>{
  const parts=line.split('|').map(x=>x.trim());
  if(parts.length!==3||parts.some(x=>!x))throw Error('Use username | Staff full name | delegated role');
  const [entered,display_name,role]=parts;
  const username=entered.toLowerCase();
  if(!/^[a-z][a-z0-9_.-]{2,99}$/.test(username))throw Error('Invalid username: '+entered+'. Use at least 3 letters/numbers, starting with a letter.');
  if(display_name.length<3)throw Error('Full staff name required for '+username);
  if(!['scientist','nurse','technician','microbiology','pharmacy','consultant','pg','monitor'].includes(role))
   throw Error('Unrecognized delegated role: '+role);
  return {username,display_name,role};
 });
 if(new Set(staff.map(x=>x.username)).size!==staff.length)
  throw Error('The batch includes the same username twice; remove duplicates.');
 if(!confirm('Create '+staff.length+' inactive named accounts and one-time personal activation tokens?'))return;
 const result=await api('/api/trial/staff/invite-batch',{
  method:'POST',body:JSON.stringify({staff})
 });
 const container=$('tw-bulk-result');container.classList.remove('hide');
 container.textContent=result.invitations.map(x=>
  x.display_name+' | '+x.username+' | '+x.role+
  '\nPRIVATE ONE-TIME TOKEN: '+x.activation_token+
  '\nInitial activation within 7 days; thereafter 90-day account access.\n'
 ).join('\n');
 $('tw-bulk-input').value='';
 notify('tw-staff-status',result.created+' named inactive accounts created. Distribute codes individually to identified staff.');
 await loadAccounts();
});};
$('tw-activate-save').onclick=()=>{void task('tw-activate-status',async()=>{
 var r=await api('/api/trial/staff/activate',{method:'POST',body:JSON.stringify({
  token:value('tw-token'),password:value('tw-password')})});
 $('tw-token').value='';$('tw-password').value='';
 notify('tw-activate-status','Account '+r.username+' activated for 90 days. Sign in above.');
});};

$('tw-mfa-setup').onclick=()=>{void task('tw-mfa-status',async()=>{
 var r=await api('/api/trial/staff/mfa-setup',{method:'POST'});
 $('tw-mfa-secret').classList.remove('hide');
 $('tw-mfa-secret').textContent='Private authenticator secret:\n'+r.secret+
 '\nEnter this in your authenticator app, then confirm the generated code below.';
 notify('tw-mfa-status','Confirm your code before logging out.');
});};
$('tw-mfa-confirm').onclick=()=>{void task('tw-mfa-status',async()=>{
 var r=await api('/api/trial/staff/mfa-confirm',{method:'POST',
  body:JSON.stringify({otp:value('tw-mfa-code')})});
 $('tw-mfa-code').value='';$('tw-mfa-secret').textContent='';
 $('tw-mfa-secret').classList.add('hide');
 location.reload();
});};

let eligibilityItems=null;
let eligibilityRequest=0;
let eligibilityDraftSubject=null,eligibilityDraftRevision=null,
 eligibilityDraftLast=null,eligibilityDraftDirty=false,
 eligibilityDraftTimer=null,eligibilityDraftQueue=Promise.resolve();
const eligibilityDraftInputs={
 'age_years':'tw-age','anc_per_ul':'tw-anc','platelets_per_ul':'tw-platelets',
 'hemoglobin_g_dl':'tw-hb','crcl_cg_ml_min':'tw-crcl',
 'baseline_cbc_on':'tw-cbc-date','reviewed_on':'tw-review-on',
 'nephrology_unit':'tw-nephrology-unit',
 'signed_source_reference':'tw-eligibility-source','review_notes':'tw-eligibility-notes'
};
function eligibilityDraftStatus(message){
 const el=$('tw-eligibility-draft-status');if(el)el.textContent=message;
}
function eligibilityDraftSnapshot(){
 const answers={inclusion:{},exclusion:{}};
 for(const el of document.querySelectorAll('[data-eligibility]'))
  answers[el.dataset.eligibility][el.dataset.key]=el.value;
 const fields={};
 for(const [key,id] of Object.entries(eligibilityDraftInputs))fields[key]=value(id);
 return {...answers,fields};
}
async function saveEligibilityDraftNow(){
 clearTimeout(eligibilityDraftTimer);
 if(!eligibilityDraftSubject||!eligibilityDraftDirty||!eligibilityItems)return;
 const sid=eligibilityDraftSubject,snapshot=eligibilityDraftSnapshot(),body=JSON.stringify(snapshot);
 if(body===eligibilityDraftLast){eligibilityDraftDirty=false;return;}
 eligibilityDraftStatus('Saving draft…');
 eligibilityDraftQueue=eligibilityDraftQueue.catch(()=>{}).then(async()=>{
  const r=await api('/api/trial/subjects/'+sid+'/eligibility-draft',{
   method:'PUT',body:JSON.stringify({payload:snapshot,expected_revision:eligibilityDraftRevision})});
  if(sid===eligibilityDraftSubject){
   eligibilityDraftRevision=r.revision;eligibilityDraftLast=body;
   eligibilityDraftDirty=JSON.stringify(eligibilityDraftSnapshot())!==body;
   eligibilityDraftStatus(eligibilityDraftDirty?'More edits pending…':
    'Private draft saved · not yet a signed eligibility review');
  }
 });
 try{await eligibilityDraftQueue;}
 catch(e){eligibilityDraftStatus('Draft not saved · retry before leaving: '+e.message);throw e;}
}
function scheduleEligibilityDraft(){
 if(!eligibilityDraftSubject)return;
 eligibilityDraftDirty=true;window.cmvEligibilityDirty=true;
 clearTimeout(eligibilityDraftTimer);
 eligibilityDraftStatus('Unsaved changes · autosave pending…');
 eligibilityDraftTimer=setTimeout(()=>{void saveEligibilityDraftNow().catch(()=>{});},1100);
 updateEligibilityProgress();updateEnrollmentReadiness();
}
async function restoreEligibilityDraft(request,sid){
 if(!sid)return;
 const r=await api('/api/trial/subjects/'+sid+'/eligibility-draft');
 if(request!==eligibilityRequest||eligibilityDraftSubject!==sid||
    sid!==n('tw-checklist-subject'))return;
 const draft=r.draft;
 if(!draft){eligibilityDraftStatus('No unfinished draft · changes autosave');return;}
 eligibilityDraftRevision=draft.revision;
 if(eligibilityDraftDirty){
  eligibilityDraftStatus('Current edits retained · autosave pending');scheduleEligibilityDraft();return;
 }
 const payload=draft.payload||{};
 for(const el of document.querySelectorAll('[data-eligibility]')){
  const v=payload[el.dataset.eligibility]?.[el.dataset.key];
  if(v==='true'||v==='false'||v==='')el.value=v;
  el.dataset.autoChecked='';
 }
 for(const [field,id] of Object.entries(eligibilityDraftInputs))
  if(Object.hasOwn(payload.fields||{},field))$(id).value=payload.fields[field]??'';
 eligibilityDraftLast=JSON.stringify(eligibilityDraftSnapshot());
 window.cmvEligibilityDirty=true;
 eligibilityDraftStatus('Unfinished draft restored · confirm eligibility when ready');
 updateEligibilityProgress();updateEnrollmentReadiness();
}
async function clearEligibilityDraft(sid){
 clearTimeout(eligibilityDraftTimer);
 await eligibilityDraftQueue;
 if(sid!==eligibilityDraftSubject||eligibilityDraftRevision===null)return;
 await api('/api/trial/subjects/'+sid+'/eligibility-draft?expected_revision='+
    eligibilityDraftRevision,{method:'DELETE'});
 eligibilityDraftRevision=null;eligibilityDraftLast=null;eligibilityDraftDirty=false;
 eligibilityDraftStatus('Eligibility review saved');
}
async function loadEligibilityReview(){
 if(eligibilityDraftDirty)await saveEligibilityDraftNow();
 const request=++eligibilityRequest,sid=n('tw-checklist-subject');
 const editable=studySubjects.some(x=>x.id===sid&&x.status==='screened');
 eligibilityDraftSubject=editable?sid:null;eligibilityDraftRevision=null;
 eligibilityDraftLast=null;eligibilityDraftDirty=false;
 eligibilityDraftStatus(sid?'Loading recorded eligibility…':'Select a patient');
 for(const el of document.querySelectorAll('[data-eligibility]'))el.disabled=!editable;
 for(const id of Object.values(eligibilityDraftInputs))if($(id))$(id).disabled=!editable;
 $('tw-checklist-save').disabled=!editable;$('tw-checklist-save').classList.toggle('hide',!editable);
 for(const el of document.querySelectorAll('[data-eligibility]')){
  el.value='';el.dataset.autoChecked='';
 }
 for(const id of ['tw-age','tw-anc','tw-platelets','tw-hb','tw-crcl','tw-cbc-date',
                   'tw-nephrology-unit','tw-eligibility-source','tw-eligibility-notes',
                   'tw-exception-staff-decision','tw-exception-first-dose','tw-exception-source',
                   'tw-exception-regimen','tw-exception-reason','tw-exception-pi-decision',
                   'tw-exception-pi-source','tw-exception-pi-reason','tw-exception-valid-through'])$(id).value='';
 $('tw-exception-not-started').checked=false;$('tw-exception-amendment-attested').checked=false;
 $('tw-exception-status').textContent='No staff/PI exception decision recorded.';
 $('tw-quick-exception-panel').classList.add('hide');
 hide('tw-quick-status');
 $('tw-eligibility-exception-panel').classList.toggle('hide',!editable);
 for(const id of ['tw-quick-first-dose','tw-quick-source','tw-quick-reason','tw-quick-amendment','tw-quick-regimen'])$(id).value='';
 $('tw-quick-not-started').checked=false;$('tw-quick-attest').checked=false;$('tw-quick-regimen-wrap').classList.add('hide');
 $('tw-review-on').value=today();
 window.cmvSavedEligibility={sid,assessment:null};
 window.cmvEligibilityDirty=false;
 if(!sid){updateEligibilityProgress();updateEnrollmentReadiness();return;}
 const r=await api('/api/trial/subjects/'+sid+'/eligibility');
 if(request!==eligibilityRequest||sid!==n('tw-checklist-subject'))return;
 const e=r.eligibility;
 window.cmvSavedEligibility={sid,assessment:e||null};
 if(!e){if(editable)prefillObjectiveEligibility();updateEligibilityProgress();updateEnrollmentReadiness();
  if(editable)await restoreEligibilityDraft(request,sid);else eligibilityDraftStatus('No signed eligibility review recorded');return;}
 for(const el of document.querySelectorAll('[data-eligibility]')){
  const v=e[el.dataset.eligibility]?.[el.dataset.key];el.value=typeof v==='boolean'?String(v):'';
 }
 const b=e.baseline||{};
 for(const [id,key] of Object.entries({'tw-age':'age_years','tw-anc':'anc_per_ul','tw-platelets':'platelets_per_ul','tw-hb':'hemoglobin_g_dl','tw-crcl':'crcl_cg_ml_min','tw-cbc-date':'baseline_cbc_on'}))$(id).value=b[key]??'';
 $('tw-review-on').value=e.reviewed_on||today();
 $('tw-nephrology-unit').value=b.nephrology_unit||'';
 $('tw-eligibility-source').value=b.signed_source_reference||'';
 $('tw-eligibility-notes').value=b.review_notes||'';
 const exception=b.exception_review||null;
 if(exception){
  $('tw-exception-staff-decision').value=exception.staff_recommend_inclusion?'yes':'no';
  $('tw-exception-first-dose').value=exception.prophylaxis_first_dose_on||'';
  $('tw-exception-not-started').checked=exception.prophylaxis_not_started===true;
  $('tw-exception-valid-through').value=exception.valid_through||'';
  $('tw-exception-amendment-attested').checked=exception.amendment_approval_attested===true;
  $('tw-exception-source').value=exception.staff_source_reference||'';
  $('tw-exception-regimen').value=exception.pre_randomization_regimen||'';
  $('tw-exception-reason').value=exception.staff_reason||'';
  $('tw-exception-pi-decision').value=['support_amendment_review','approve_scoped_exception'].includes(exception.pi_decision)?'yes':
     exception.pi_decision==='decline'?'no':'';
  $('tw-exception-pi-source').value=exception.pi_reference||'';
  $('tw-exception-pi-reason').value=exception.pi_reason||'';
  $('tw-exception-status').textContent='Recorded: '+(exception.status||'staff review')+
    '. Donor CMV IgG: '+(exception.recorded_donor_cmv_igg||'unknown')+
    '; recipient CMV IgG: '+(exception.recorded_recipient_cmv_igg||'unknown')+
    '; actual first-dose day: '+(exception.days_to_first_dose==null?'not documented':exception.days_to_first_dose)+
    (exception.status==='pi_approved_scoped_exception'?'; PI approved until '+exception.valid_through:'; PI approval required for exceptions.');
 }
 const subject=studySubjects.find(x=>x.id===sid);
 const days=r.post_transplant_days??null;
 const mayApprove=window.currentNamedPi||window.currentProjectScientist||window.currentStudyCoordinator;
 const enrolledTiming=subject?.status==='enrolled';
 const showQuick=mayApprove&&r.quick_exception_available===true;
 $('tw-quick-exception-panel').classList.toggle('hide',!showQuick);
 $('tw-eligibility-exception-panel').classList.toggle('hide',!editable||showQuick);
 if(showQuick){
  $('tw-quick-exception-summary').textContent=(days===null?'':('Post-transplant day '+days+' · '))+(enrolledTiming?'Already enrolled. Only timing approval is needed.':'Signed eligibility contains a permitted exception.')+(r.active_exception_criteria?.length?' · Approval active today.':'');
  $('tw-quick-source').value=exception?.approval_evidence==='named_actor_attestation'?(exception.external_clinical_source_reference||''):(exception?.staff_source_reference||'');
  $('tw-quick-reason').value=exception?.staff_reason||'';
  $('tw-quick-amendment').value=exception?.approval_evidence==='named_actor_attestation'?(exception.external_amendment_reference||''):(exception?.pi_reference||'');
  $('tw-quick-first-dose').value=exception?.prophylaxis_first_dose_on||'';
  $('tw-quick-not-started').checked=exception?.prophylaxis_not_started===true;
  $('tw-quick-regimen').value=exception?.pre_randomization_regimen||'';
  $('tw-quick-regimen-wrap').classList.toggle('hide',!value('tw-quick-first-dose')&&!value('tw-quick-regimen'));
 }
 if(editable)prefillObjectiveEligibility();updateEligibilityProgress();updateEnrollmentReadiness();
 if(editable)await restoreEligibilityDraft(request,sid);else eligibilityDraftStatus('Saved historical eligibility · read only');
}
for(const id of ['tw-checklist-subject','tw-screened'])$(id).onchange=()=>{void task('tw-status',async()=>{
 const sid=n(id);if(!sid)return;
 await saveEligibilityDraftNow();
 await selectParticipantSubject(sid);await selectEnrollmentPatient();
});};
/* Objective explanations are displayed from saved, attributable trial reviews.
   A complete checklist is not necessarily an eligible checklist. */
function reviewedEligibilityReasons(e){
 if(!e)return [];
 const inclusion=e.inclusion||{},exclusion=e.exclusion||{};
 return [
  ...Object.entries(inclusion).filter(([,v])=>v!==true)
     .map(([k])=>'Inclusion not met: '+(eligibilityItems?.inclusion?.[k]||k)),
  ...Object.entries(exclusion).filter(([,v])=>v!==false)
     .map(([k])=>'Exclusion present: '+(eligibilityItems?.exclusion?.[k]||k))
 ];
}
function updateEnrollmentReadiness(){
 const target=$('tw-enrollment-readiness'),button=$('tw-enroll-save');
 if(!target||!button)return;
 const sid=n('tw-screened'),subject=studySubjects.find(x=>x.id===sid);
 const review=window.cmvSavedEligibility?.sid===sid?
  window.cmvSavedEligibility.assessment:null;
 const transplant=participantContext?.patient_id===selected?
  participantContext.transplant_on:null;
 const dateEntered=value('tw-enroll-date');
 const days=transplant&&dateEntered?
  Math.round((Date.parse(dateEntered+'T00:00:00Z')-Date.parse(transplant+'T00:00:00Z'))/86400000):null;
 const approved=subject?.screening_disposition==='eligible_with_pi_exception'&&review?.baseline?.exception_review?.status==='pi_approved_scoped_exception';
 const blockers=[];
 if(window.cmvEligibilityDirty)
  blockers.push('Complete and save eligibility (working draft is not a final review).');
 if(!review)blockers.push('Signed protocol eligibility checklist has not been saved.');
 else if(review.baseline?.requires_source_reverification)
   blockers.push('CMV serostatus changed after eligibility review. Revalidate and save the signed checklist.');
 else if(review.baseline?.is_eligible!==true&&!approved){
   const reasons=reviewedEligibilityReasons(review);
   const pendingConsent=review.inclusion?.written_consent===false&&reasons.length===1;
   blockers.push(pendingConsent?'Clinical screening criteria met. Record signed consent in step 3 before enrollment.':review.baseline?.exception_review?.staff_recommend_inclusion?'Screening discrepancy recorded; named PI exception approval required before allocation. '+reasons.join('; '):'Saved checklist marked INELIGIBLE. '+reasons.join('; '));
 }
 if(subject&&!subject.consent_recorded)blockers.push('Record signed consent in step 3.');
 if(subject?.donor_cmv_igg!=='positive'&&!(approved&&subject?.donor_cmv_igg==='unknown'))
   blockers.push('Recorded donor CMV IgG is '+(subject?.donor_cmv_igg||'unavailable')+
    '. Correct only from the verified laboratory source, then revalidate eligibility.');
 if(days!==null&&Number.isFinite(days)&&days<0)
   blockers.push('Enrollment cannot precede transplantation. Verify the actual date.');
 if(!subject){target.textContent='Select a screened participant.';button.disabled=true;return;}
 if(blockers.length){
  const short=blockers.length===1?blockers[0]:
   blockers[0]+' · '+(blockers.length-1)+' other item(s).';
  target.replaceChildren(document.createTextNode(short));
  if(blockers.length>1){
   const details=document.createElement('details');
   const summary=document.createElement('summary');
   summary.textContent='Show all reasons';
   details.appendChild(summary);
   const list=document.createElement('ul');
   for(const reason of blockers){
    const item=document.createElement('li');item.textContent=reason;list.appendChild(item);
   }
   details.appendChild(list);target.appendChild(details);
  }
  target.classList.add('err');
  button.disabled=true;
 }else{
  target.removeAttribute('title');
  target.textContent=review?.baseline?.is_eligible===true?
   'Eligibility recorded as eligible. Review consent, transplant date and stratum before confirming enrollment.':
   'Review and save the checklist first. Source verification and trial timing are checked by the server.';
  if(approved)target.textContent='PI-approved exception. Review consent, actual dates and stratum before enrollment.';
  else if(days!==null&&Number.isFinite(days)&&days>10)
   target.textContent='Timing note: enrollment is day '+days+' after transplant. Record actual dates; this does not authorize late randomization. The protocol prophylaxis criterion and allocation safeguards remain separate.';
  target.classList.remove('err');
  button.disabled=false;
 }
}
for(const id of ['tw-enroll-date','tw-screened'])
 $(id).addEventListener('change',updateEnrollmentReadiness);
/* Full signed checklist retained, grouped for quick, accountable review. */
function updateEligibilityProgress(){
 for(const group of ['inclusion','exclusion']){
  const controls=[...document.querySelectorAll('[data-eligibility="'+group+'"]')];
  const done=controls.filter(x=>x.value!=='').length,total=controls.length;
  const label=$('tw-review-'+group+'-count');
  if(label)label.textContent=done+' / '+total+' reviewed'+(done===total?' ✓':'');
  const wrap=$('tw-review-'+group+'-group');
  if(wrap)wrap.dataset.complete=String(done===total);
 }
 const done=[...document.querySelectorAll('[data-eligibility]')].filter(x=>x.value!=='').length;
 const total=document.querySelectorAll('[data-eligibility]').length;
 const status=$('tw-eligibility-progress');
 if(status)status.textContent=done+' of '+total+
  ' items assessed · verify all source records before approving eligibility.';
 const issue=$('tw-eligibility-warning');
 if(issue&&eligibilityItems){
  const incl=Object.entries(eligibilityItems.inclusion).filter(([key])=>{
   const control=[...document.querySelectorAll('[data-eligibility="inclusion"]')]
    .find(el=>el.dataset.key===key);return control?.value==='false';
  });
  const excl=Object.entries(eligibilityItems.exclusion).filter(([key])=>{
   const control=[...document.querySelectorAll('[data-eligibility="exclusion"]')]
    .find(el=>el.dataset.key===key);return control?.value==='true';
  });
  const reasons=[...incl.map(([,label])=>'Inclusion not met: '+label),
                ...excl.map(([,label])=>'Exclusion present: '+label)];
  issue.textContent=reasons.length?
   'Eligibility concerns: '+reasons.join('; ')+'. A completed checklist does not mean eligible.':
   (done===total?'All items reviewed; confirm the signed source before saving.':'');
  issue.classList.toggle('tw-checklist-ineligible',reasons.length>0);
  if(window.cmvEligibilityDirty)
   issue.textContent='Working draft · save completed eligibility to confirm. '+issue.textContent;
 }
}
async function loadEligibilitySchema(){
 if(eligibilityItems&&document.querySelectorAll('[data-eligibility]').length===
   Object.keys(eligibilityItems.inclusion).length+Object.keys(eligibilityItems.exclusion).length-1)return;
 eligibilityItems=await api('/api/trial/eligibility-schema');
 const makeFields=(group,items,label)=>{
  const visible=Object.entries(items).filter(([key])=>!(group==='inclusion'&&key==='written_consent'));
  return '<details class="tw-eligibility-group" id="tw-review-'+group+'-group" open>'+
   '<summary><span>'+label+'</span><strong id="tw-review-'+group+
     '-count">0 / '+visible.length+' reviewed</strong></summary>'+
   '<div class="tw-eligibility-grid">'+visible.map(([key,description])=>
    '<label>'+txt(description)+'<select data-eligibility="'+group+'" data-key="'+txt(key)+'">'+
    '<option value="">Not assessed</option><option value="true">Yes</option>'+
    '<option value="false">No</option></select></label>').join('')+'</div></details>';
 };
 $('tw-eligibility-fields').innerHTML=
  '<p class="hint">Review clinical criteria first; signed consent is recorded in the next step.</p>'+
  '<div class="tw-eligibility-progress" id="tw-eligibility-progress" role="status"></div>'+
  '<p class="hint" id="tw-eligibility-warning" role="status"></p>'+
  makeFields('inclusion',eligibilityItems.inclusion,'Inclusion criteria — all Yes')+
  makeFields('exclusion',eligibilityItems.exclusion,'Exclusion criteria — all No');
 for(const el of document.querySelectorAll('[data-eligibility]'))
  el.addEventListener('change',()=>{el.dataset.autoChecked='';scheduleEligibilityDraft();});
 prefillObjectiveEligibility();updateEligibilityProgress();
}
/* Populate only deterministic eligibility values from recorded source measurements.
   Clinical judgement criteria remain unanswered until a staff member reviews them. */
function prefillObjectiveEligibility(){
 const sid=n('tw-checklist-subject');
 const subject=studySubjects.find(x=>x.id===sid&&x.patient_id===selected);
 if(!subject)return;
 function set(group,key,result){
  if(result===null||result===undefined)return;
  const el=Array.from(document.querySelectorAll('[data-eligibility="'+group+'"]'))
   .find(x=>x.dataset.key===key);
  if(el&&(el.value===''||el.dataset.autoChecked==='yes')){
   el.value=String(Boolean(result));el.dataset.autoChecked='yes';
  }
 }
 function numeric(id){
  const entered=value(id);return entered===''?null:Number(entered);
 }
 const age=numeric('tw-age'),anc=numeric('tw-anc'),
  platelets=numeric('tw-platelets'),hb=numeric('tw-hb'),crcl=numeric('tw-crcl');
 if(age!==null)set('inclusion','age_ge_18',age>=18);
 if(anc!==null)set('inclusion','anc_ge_1500',anc>=1500);
 if(platelets!==null)set('inclusion','platelets_ge_50000',platelets>=50000);
 if(hb!==null)set('inclusion','hemoglobin_ge_7',hb>=7);
 if(anc!==null&&platelets!==null&&hb!==null)
  set('exclusion','blood_counts_below_threshold',anc<1500||platelets<50000||hb<7);
 if(crcl!==null)set('exclusion','crcl_below_10',crcl<10);
 if(['positive','negative'].includes(subject.donor_cmv_igg))
  set('inclusion','donor_cmv_positive',subject.donor_cmv_igg==='positive');
 if(['positive','negative'].includes(subject.recipient_cmv_igg))
  set('inclusion','recipient_cmv_positive',subject.recipient_cmv_igg==='positive');
 if(typeof subject.consent_recorded==='boolean')
  set('inclusion','written_consent',subject.consent_recorded);
 updateEligibilityProgress();
}
for(const id of ['tw-age','tw-anc','tw-platelets','tw-hb','tw-crcl']){
 $(id).addEventListener('input',prefillObjectiveEligibility);
 $(id).addEventListener('input',scheduleEligibilityDraft);
}
for(const id of ['tw-cbc-date','tw-review-on','tw-nephrology-unit',
                 'tw-eligibility-source','tw-eligibility-notes'])
 $(id).addEventListener('input',scheduleEligibilityDraft);
$('tw-exception-staff-save').onclick=()=>{void task('tw-status',async()=>{
 const sid=n('tw-checklist-subject'),decision=value('tw-exception-staff-decision');
 if(!sid||!['yes','no'].includes(decision))throw Error('Select the screened subject and a Yes/No recommendation');
 const source=value('tw-exception-source'),reason=value('tw-exception-reason');
 if(source.length<3||reason.length<12)throw Error('Enter source reference and a clinical rationale (at least 12 characters)');
 if(!confirm('Record the staff recommendation without changing protocol eligibility or releasing an allocation?'))return;
 await api('/api/trial/subjects/'+sid+'/eligibility-exception-request',{
  method:'POST',body:JSON.stringify({recommend_inclusion:decision==='yes',
   prophylaxis_first_dose_on:value('tw-exception-first-dose')||null,
   prophylaxis_not_started:$('tw-exception-not-started').checked,
   source_reference:source,reason,
   prior_regimen:value('tw-exception-regimen')||null})});
 await loadSubjects();await loadEligibilityReview();
 window.dispatchEvent(new Event('cmv:workflow-updated'));
 notify('tw-status','Screening discrepancy saved. PI, project scientist or coordinator approval is required to enroll under an exception.');
});};
$('tw-quick-not-started').onchange=()=>{if($('tw-quick-not-started').checked){$('tw-quick-first-dose').value='';$('tw-quick-regimen-wrap').classList.toggle('hide',!value('tw-quick-regimen'));}};
$('tw-quick-first-dose').onchange=()=>{if(value('tw-quick-first-dose'))$('tw-quick-not-started').checked=false;$('tw-quick-regimen-wrap').classList.toggle('hide',!value('tw-quick-first-dose')&&!value('tw-quick-regimen'));};
$('tw-quick-approve').onclick=()=>{void task('tw-quick-status',async()=>{
 const button=$('tw-quick-approve');
 if(button.disabled)return;
 hide('tw-quick-status');
 const sid=n('tw-checklist-subject'),patient=selected;
 const subject=studySubjects.find(x=>x.id===sid&&x.patient_id===patient);
 if(!subject)throw Error('Select the correct participant first');
 const source=value('tw-quick-source'),reason=value('tw-quick-reason'),amendment=value('tw-quick-amendment');
 if(reason.length<12)throw Error('Enter the actual exception reason (at least 12 characters).');
 if(!$('tw-quick-attest').checked)throw Error('Confirm the approved amendment and current eligibility.');
 if(!confirm('Approve this participant’s exception for today? This does not randomize the patient.'))return;
 const isCurrent=()=>selected===patient&&n('tw-checklist-subject')===sid;
 button.disabled=true;
 try{
  await api('/api/trial/subjects/'+sid+'/quick-exception-approval',{method:'POST',body:JSON.stringify({
   source_reference:source||null,reason,amendment_reference:amendment||null,amendment_approval_attested:true,
   prophylaxis_first_dose_on:value('tw-quick-first-dose')||null,
   prophylaxis_not_started:$('tw-quick-not-started').checked,
   prior_regimen:value('tw-quick-regimen')||null})});
 }catch(e){
  if(isCurrent())error('tw-quick-status',e);
  return;
 }finally{button.disabled=false;}
 if(!isCurrent())return;
 try{
  await loadSubjects();
  if(!isCurrent())return;
  await loadEligibilityReview();
  if(!isCurrent())return;
  if(subject.status==='enrolled')await refreshInlineRandomization();
 }catch(e){
  if(isCurrent())show('tw-status','Exception saved. Refresh the participant to verify status. '+e.message,true);
  return;
 }
 if(!isCurrent())return;
 window.dispatchEvent(new Event('cmv:workflow-updated'));
 notify('tw-status','Exception approved for today. '+(subject.status==='enrolled'?'Continue to randomization.':'Continue to enrollment.'));
 openStudyStage(subject.status==='enrolled'?5:4);
});};
$('tw-exception-pi-save').onclick=()=>{void task('tw-status',async()=>{
 const sid=n('tw-checklist-subject'),decision=value('tw-exception-pi-decision');
 if(!sid||!['yes','no'].includes(decision))throw Error('Select a screened subject and an approval decision');
 const source=value('tw-exception-pi-source'),reason=value('tw-exception-pi-reason');
 if(source.length<3||reason.length<12)throw Error('Enter approval source reference and rationale');
 if(decision==='yes'&&(!$('tw-exception-amendment-attested').checked||!value('tw-exception-valid-through')))throw Error('Confirm approved amendment and latest permitted randomization date');
 if(!confirm('Record the participant-specific exception decision? Allocation remains a separate step.'))return;
 await api('/api/trial/subjects/'+sid+'/eligibility-exception-pi-review',{
  method:'POST',body:JSON.stringify({support_inclusion:decision==='yes',
   supporting_reference:source,review_reason:reason,amendment_approval_attested:$('tw-exception-amendment-attested').checked,
   valid_through:value('tw-exception-valid-through')||null})});
 await loadSubjects();await loadEligibilityReview();
 window.dispatchEvent(new Event('cmv:workflow-updated'));
 notify('tw-status',decision==='yes'?'Eligibility exception approved. Continue to enrollment.':'Eligibility exception declined.');
 if(decision==='yes')openStudyStage(4);
});};
$('tw-checklist-save').onclick=()=>{void task('tw-status',async()=>{
 if(!eligibilityItems)await loadEligibilitySchema();
 await saveEligibilityDraftNow();
 const subject=n('tw-checklist-subject');if(!subject)throw Error('Select a screened subject');
 const make=(group,items)=>{
  const result={};
  for(const key of Object.keys(items)){
   if(group==='inclusion'&&key==='written_consent'){
    result[key]=Boolean(studySubjects.find(x=>x.id===subject)?.consent_recorded);
    continue;
   }
   const el=Array.from(document.querySelectorAll('[data-eligibility="'+group+'"]'))
    .find(e=>e.dataset.key===key);
   if(!el||el.value==='')throw Error('Complete every inclusion and exclusion item before review');
   result[key]=el.value==='true';
  }return result;
 };
 const r=await api('/api/trial/subjects/'+subject+'/eligibility',{
  method:'PUT',body:JSON.stringify({
   inclusion:make('inclusion',eligibilityItems.inclusion),
   exclusion:make('exclusion',eligibilityItems.exclusion),
   age_years:n('tw-age'),anc_per_ul:n('tw-anc'),
   platelets_per_ul:n('tw-platelets'),hemoglobin_g_dl:n('tw-hb'),
   crcl_cg_ml_min:n('tw-crcl'),baseline_cbc_on:value('tw-cbc-date'),
   reviewed_on:value('tw-review-on'),nephrology_unit:value('tw-nephrology-unit')||null,
   ...(value('tw-eligibility-source')?{signed_source_reference:value('tw-eligibility-source')}:{}),
   review_notes:value('tw-eligibility-notes')||null
  })});
 window.cmvEligibilityDirty=false;
 try{await clearEligibilityDraft(subject);}
 catch(e){eligibilityDraftStatus('Review saved; draft cleanup needs attention: '+e.message);}
 window.cmvSavedEligibility={sid:subject,assessment:{
   inclusion:make('inclusion',eligibilityItems.inclusion),
   exclusion:make('exclusion',eligibilityItems.exclusion),
   baseline:{is_eligible:r.eligible===true}
 }};
 updateConsentPanel();
 notify('tw-status',r.eligible?
  'Eligible. Confirm enrollment below to generate the Study ID and proceed to randomization.':
  r.pending_consent?'Clinical screening criteria met. Record signed consent in step 3 before enrollment.':
  'Ineligible: '+reviewedEligibilityReasons(window.cmvSavedEligibility.assessment).join('; ')+
  '. Enrollment and randomization are unavailable.');
 updateEnrollmentReadiness();
 if(r.eligible||r.pending_consent)openStudyStage(r.eligible?4:3);
 
 window.dispatchEvent(new Event('cmv:workflow-updated'));
 if(r.eligible&&!$('tw-progress-step-4'))$('tw-enroll-save').scrollIntoView({block:'center'});
});};
$('tw-cbc-date').value=''; // Laboratory source date must be entered explicitly.
$('tw-review-on').value=today(); // Review is an action performed now.
async function loadAccounts(){
 const accounts=await api('/api/trial/staff/accounts');
 $('tw-accounts').innerHTML='<div style="overflow-x:auto"><table><thead><tr>'+
   '<th>Username / name</th><th>Role</th><th>Valid until</th><th>MFA</th><th>State</th><th>Actions</th>'+
   '</tr></thead><tbody>'+
   accounts.map(x=>{
    const state=x.status||(x.active?'active':'awaiting_activation');
    let actions= x.active ?
      '<button data-staff-id="'+txt(x.id)+'" data-staff-action="renew" class="secondary">Renew 90 days</button> '+
      '<button data-staff-id="'+txt(x.id)+'" data-staff-action="revoke">Revoke</button>' :
      state==='revoked' ?
      '<button data-staff-id="'+txt(x.id)+'" data-staff-action="reissue" data-restoring="true" class="secondary">Reinstate + new activation</button>' :
      '<button data-staff-id="'+txt(x.id)+'" data-staff-action="reissue" data-restoring="false" class="secondary">Reissue activation</button>';
    if(window.currentNamedPi&&x.active&&['scientist','study_coordinator'].includes(x.role))actions+=' <button class="secondary" data-staff-id="'+txt(x.id)+'" data-staff-action="coordinator" data-designated="'+(x.role==='scientist')+'">'+(x.role==='scientist'?'Designate coordinator':'Remove coordinator')+'</button>';
    return '<tr><td><strong>'+txt(x.username)+'</strong><div class="hint">'+txt(x.display_name)+'</div></td>'+
    '<td>'+txt(x.role)+'</td>'+
    '<td>'+txt(x.active&&x.access_expires_at?x.access_expires_at.slice(0,10):'—')+'</td>'+
    '<td>'+(x.mfa_enabled?'Enabled':'Not yet')+'</td>'+
    '<td>'+txt(state.replaceAll('_',' '))+'</td><td>'+actions+'</td></tr>';
   }).join('')+'</tbody></table></div>';
}
$('tw-accounts').addEventListener('click',e=>{
 const button=e.target.closest('button[data-staff-action]');if(!button)return;
 const action=button.dataset.staffAction,id=button.dataset.staffId;
 const reinstating=button.dataset.restoring==='true';
 const designated=button.dataset.designated==='true';
 const promptText=action==='coordinator'?(designated?'Designate this named staff member as study coordinator with scoped exception approval rights?':'Remove coordinator exception approval rights?'):action==='reissue'?(reinstating?
   'This account was previously revoked. Explicitly approve reinstatement with a new one-time activation code?':
   'Issue a fresh private activation code; old codes will become invalid?'):
  action==='revoke'?'Immediately revoke this account and end all sessions?':
   'Authorize this person for another 90 days and end current sessions?';
 if(!confirm(promptText))return;
 void task('tw-staff-status',async()=>{
  const explanation=prompt('Enter an audit reason (at least 8 characters):');
  if(explanation===null)return;
  if(explanation.trim().length<8)throw Error('Audit reason must have at least 8 characters.');
  const data=action==='coordinator'?{reason:explanation.trim(),designated}:action==='reissue'?
   {reason:explanation.trim(),restore_revoked:reinstating}:
   {reason:explanation.trim()};
  const result=await api('/api/trial/staff/accounts/'+encodeURIComponent(id)+'/'+action,
   {method:'POST',body:JSON.stringify(data)});
  if(action==='reissue'){
   $('tw-invitation').classList.remove('hide');
   $('tw-invitation').textContent='PRIVATE new activation for '+result.username+' ('+result.role+
     ')\n'+result.activation_token+
     '\nThis one-time code expires in 7 days. On activation, personal access lasts 90 days.'+
     '\nGive only to the identity-verified named staff member. Do not share their password.';
   notify('tw-staff-status','Fresh activation generated for '+result.username+
      '. Give the private code to that person and ask them to choose their own password on the login page.');
  }else{
   notify('tw-staff-status',result.username+' — '+(action==='coordinator'?(designated?'Coordinator designated':'Coordinator designation removed'):action==='renew'?
     '90-day access renewed':'Access revoked'));
  }
  await loadAccounts();
 });
});
$('tw-username').addEventListener('blur',()=>{
 $('tw-username').value=value('tw-username').toLowerCase();
});
$('tw-change-password').onclick=()=>{void task('tw-mfa-status',async()=>{
 const result=await api('/api/trial/staff/change-password',{method:'POST',body:JSON.stringify({
  old_password:value('tw-oldpassword'),new_password:value('tw-newpassword'),
  otp:value('tw-password-otp')||null})});
 $('tw-oldpassword').value='';$('tw-newpassword').value='';$('tw-password-otp').value='';
 notify('tw-mfa-status','Password changed; all sessions revoked. Please sign in with your new password.');
});};


/* Source-aligned CRF forms with private, revision-checked server drafts. */
let currentCrfSchema=null,currentCrfSpec=null,currentCrfEntry=null,crfSchemaForRole=null;
let baselineSource=null,baselineSourceRequest=0;
let crfLoadedSection=null,crfLoadedSubject=null;
let crfDraftRevision=null,crfDraftKey=null,crfDraftLast=null,crfDraftTimer=null,crfDraftQueue=Promise.resolve();
let crfDraftRestoreRequest=0,crfLinkedLoadRequest=0;
const crfEditable={
 C_baseline:['pi','consultant','scientist'],
 D_adherence:['pi','consultant','scientist','nurse','pharmacy'],
 E_followup:['pi','consultant','scientist','nurse','pg'],
 F_unscheduled_pcr:['pi','consultant','scientist','microbiology','technician'],
 G_cmv_event:['pi','consultant','scientist'],
 H_adverse_event:['pi','consultant','scientist','nurse'],
 I_clinical_outcome:['pi','consultant','scientist','nurse','pg'],
 J_deviation:['pi','consultant','scientist'],
 K_resource_cost:['pi','scientist','pharmacy'],
 L_final_status:['pi','consultant','scientist']
 ,M_medication:['pi','consultant','scientist','nurse','pg']
 ,N_laboratory:['pi','consultant','scientist','nurse','pg','microbiology','technician']
 ,O_infection:['pi','consultant','scientist','nurse','pg']
 ,P_transplant:['pi','consultant','scientist','nurse','pg']
 ,Q_visit:['pi','consultant','scientist','nurse','pg']
};
const crfCanEdit=()=>crfEditable[crfLoadedSection||value('tw-crf-section')]?.includes($('currentRole').textContent.trim());
const crfKey=()=>{
 if(!currentCrfSpec)return 'NEW';
 if(currentCrfSpec.repeat==='single')return 'MAIN';
 if(currentCrfSpec.repeat==='month'){
  const month=document.querySelector('#tw-crf-fields [data-crf-field="scheduled_month"]')?.value;
  return month?'M'+month.padStart(2,'0'):'NEW';
 }
 return 'NEW';
};
function crfValues(){
 const payload={};
 if(!currentCrfSpec)throw Error('Choose a CRF section first');
 for(const [key,spec] of Object.entries(currentCrfSpec.fields)){
  const control=Array.from($('tw-crf-fields').querySelectorAll('[data-crf-field]'))
   .find(el=>el.dataset.crfField===key);
  if(!control)continue;
  const val=control.value.trim();
  if(val==='')continue;
  if(spec.type==='integer'){
   if(!Number.isInteger(Number(val)))throw Error('Whole number expected for '+spec.label);
   payload[key]=Number(val);
  }else if(spec.type==='number'){
   if(!Number.isFinite(Number(val)))throw Error('Numeric entry expected for '+spec.label);
   payload[key]=Number(val);
  }else payload[key]=val;
 }
 return payload;
}
function crfSetValues(payload){
 for(const el of $('tw-crf-fields').querySelectorAll('[data-crf-field]')){
  const v=payload?.[el.dataset.crfField];
  el.value=v===undefined||v===null?'':String(v);
 }
}
function crfCurrentData(){
 if(!(crfLoadedSubject||n('tw-crf-subject'))||!(crfLoadedSection||value('tw-crf-section')))throw Error('Select subject and CRF section');
 if(!value('tw-crf-date'))throw Error('Event date required');
 const payload=crfValues();
 const primary={M_medication:'start_on',N_laboratory:'sample_on',O_infection:'onset_on',Q_visit:'visit_on'}[crfLoadedSection];
 if(primary&&payload[primary])$('tw-crf-date').value=payload[primary];
 return {occurred_on:value('tw-crf-date'),payload,occurrence_key:crfKey()};
}
async function crfSaveDraft(){
 clearTimeout(crfDraftTimer);
 if(!crfLoadedSubject||!crfLoadedSection)return;
 if(!crfCanEdit())return;
 const snapshot=crfCurrentData();
 const body=JSON.stringify(snapshot);
 if(body===crfDraftLast||(!Object.keys(snapshot.payload).length&&crfDraftRevision===null))return;
 const subjectId=crfLoadedSubject||n('tw-crf-subject');
 const section=crfLoadedSection||value('tw-crf-section'),key=snapshot.occurrence_key;
 const endpoint='/api/trial/crf/subjects/'+subjectId+'/drafts/'+encodeURIComponent(section);
 crfDraftQueue=crfDraftQueue.catch(()=>{}).then(async()=>{
  const r=await api(endpoint,{method:'PUT',
    body:JSON.stringify({...snapshot,expected_revision:crfDraftKey===key?crfDraftRevision:null})});
  if(n('tw-crf-subject')===subjectId&&value('tw-crf-section')===section&&crfKey()===key){
   crfDraftKey=key;crfDraftRevision=r.revision;crfDraftLast=body;
   $('tw-crf-draft-status').textContent='Saved on server · private revision '+r.revision+
      ' · not yet part of submitted CRF';
  }
 });
 try{await crfDraftQueue;}
 catch(e){$('tw-crf-draft-status').textContent='DRAFT UNSAVED: '+e.message;throw e;}
}
async function crfRestoreDraft(){
 const restoreRequest=++crfDraftRestoreRequest;
 clearTimeout(crfDraftTimer);
 crfDraftRevision=null;crfDraftKey=null;crfDraftLast=null;
 const savedMonth=currentCrfSpec?.repeat==='month' ?
    document.querySelector('#tw-crf-fields [data-crf-field="scheduled_month"]')?.value:null;
 crfSetValues({});
 if(savedMonth){const control=document.querySelector('#tw-crf-fields [data-crf-field="scheduled_month"]');if(control)control.value=savedMonth;}
 $('tw-crf-date').value=today();
 if(!crfCanEdit()){$('tw-crf-draft-status').textContent='Read-only review access';return;}
 if(!n('tw-crf-subject')||!value('tw-crf-section'))return;
 const key=crfKey();
 const subjectId=n('tw-crf-subject'),section=value('tw-crf-section');
 const r=await api('/api/trial/crf/subjects/'+subjectId+
  '/drafts/'+encodeURIComponent(section)+
  '?occurrence_key='+encodeURIComponent(key));
 if(restoreRequest!==crfDraftRestoreRequest||
    subjectId!==n('tw-crf-subject')||section!==value('tw-crf-section')||key!==crfKey())return;
 crfDraftKey=key;
 if(r.draft){
  crfSetValues(r.draft.payload);
  $('tw-crf-date').value=r.draft.occurred_on;
  crfDraftRevision=r.draft.revision;
  crfDraftLast=JSON.stringify({occurred_on:r.draft.occurred_on,
   payload:r.draft.payload,occurrence_key:key});
  $('tw-crf-draft-status').textContent='Private saved draft restored · revision '+r.draft.revision;
 }else $('tw-crf-draft-status').textContent='New private draft · autosaves after changes';
}
function crfScheduleSave(){
 clearTimeout(crfDraftTimer);
 if(!crfCanEdit())return;
 $('tw-crf-draft-status').textContent='Unsaved changes · server autosave pending';
 crfDraftTimer=setTimeout(()=>{void crfSaveDraft().catch(()=>{});},1300);
}

async function loadBaselineSource(){
 const request=++baselineSourceRequest;
 baselineSource=null;
 const card=$('tw-crf-source'),copy=$('tw-crf-source-copy');
 card.classList.add('hide');copy.classList.add('hide');
 if(crfLoadedSection!=='C_baseline'||!crfLoadedSubject)return;
 const allowed=['pi','consultant','scientist','monitor'].includes($('currentRole').textContent.trim());
 if(!allowed)return;
 try{
  const response=await api('/api/trial/subjects/'+crfLoadedSubject+'/eligibility');
  if(request!==baselineSourceRequest || crfLoadedSection!=='C_baseline' ||
     crfLoadedSubject!==n('tw-crf-subject'))return;
  const record=response.eligibility;
  if(!record||!record.baseline){card.textContent='No investigator-reviewed eligibility measurements are available.';card.classList.remove('hide');return;}
  baselineSource=record.baseline;
  const fields=[
   ['CBC date',baselineSource.baseline_cbc_on],
   ['ANC (/µL)',baselineSource.anc_per_ul],
   ['Platelets (/µL)',baselineSource.platelets_per_ul],
   ['Hemoglobin (g/dL)',baselineSource.hemoglobin_g_dl],
   ['Cockcroft–Gault CrCl (mL/min)',baselineSource.crcl_cg_ml_min],
   ['Eligibility signed source',baselineSource.signed_source_reference],
   ['Nephrology unit (as recorded at eligibility)',baselineSource.nephrology_unit]
  ];
  card.innerHTML='<h3>Reviewed eligibility source · read-only</h3>'+
   '<p class="hint">Measurements below come from the eligibility checklist. They may not represent a different baseline date. They are never copied without explicit confirmation.</p>'+
   fields.map(([label,val])=>'<p><strong>'+txt(label)+':</strong> '+txt(val??'Not recorded')+'</p>').join('');
  card.classList.remove('hide');
  copy.classList.toggle('hide',!crfCanEdit());
 }catch(e){if(request===baselineSourceRequest){card.textContent='Eligibility source unavailable for this account.';card.classList.remove('hide');}}
}
$('tw-crf-source-copy').onclick=()=>{
 if(!baselineSource||crfLoadedSection!=='C_baseline'||!crfCanEdit())return;
 const sourceDate=baselineSource.baseline_cbc_on;
 if(sourceDate&&value('tw-crf-date')<sourceDate){
  error('tw-crf-status',Error('Baseline assessment date precedes the source laboratory date. Correct it before copying.'));return;
 }
 if(!confirm('Copy only currently BLANK measurements from the investigator-reviewed '+sourceDate+
    ' eligibility source into baseline? Verify that the same source results apply to this assessment date.'))return;
 const mapping={anc_per_ul:'anc_per_ul',platelets_per_ul:'platelets_per_ul',
  hemoglobin_g_dl:'hemoglobin_g_dl',crcl_cg_ml_min:'cockcroft_gault_crcl_ml_min',
  nephrology_unit:'nephrology_unit'};
 for(const [src,dest] of Object.entries(mapping)){
  const node=$('twcrf-'+dest);
  if(node&&!node.value&&baselineSource[src]!==null&&baselineSource[src]!==undefined)
   node.value=String(baselineSource[src]);
 }
 crfScheduleSave();
 notify('tw-crf-status','Reviewed measurements copied into blank fields only. Verify clinical dates and sign the baseline source before submission.');
};
function crfRender(){
 // Invalidate in-flight linked-specimen and draft reads before rebuilding controls.
 crfLinkedLoadRequest++;crfDraftRestoreRequest++;
 currentCrfSpec=currentCrfSchema?.[value('tw-crf-section')]||null;
 crfLoadedSection=value('tw-crf-section');crfLoadedSubject=n('tw-crf-subject');
 currentCrfEntry=null;
 void loadBaselineSource();
 $('tw-crf-descriptor').textContent=currentCrfSpec?
  currentCrfSpec.title+' · '+currentCrfSpec.repeat+(currentCrfSpec.supplementary?
   ' · supplementary source-detail log (no additional mandatory investigations)':' · CRF v3.0 (14 August 2026)'):
  'Select one signed CRF section';
 $('tw-crf-fields').innerHTML=currentCrfSpec?
  Object.entries(currentCrfSpec.fields).map(([key,item])=>{
   const id='twcrf-'+key;
   let control;
   if(item.type==='select'){
    control='<select data-crf-field="'+txt(key)+'" id="'+txt(id)+'"><option value="">Not documented</option>'+
     (item.choices||[]).map(o=>'<option value="'+txt(o)+'">'+txt(o.replaceAll('_',' '))+'</option>').join('')+'</select>';
   }else if(item.type==='textarea'){
    control='<textarea id="'+txt(id)+'" data-crf-field="'+txt(key)+'" rows="2"></textarea>';
   }else{
    const type=['date','number','integer'].includes(item.type)?
     (item.type==='integer'?'number':item.type):'text';
    const step=item.type==='integer'?'1':item.type==='number'?'any':null;
    control='<input id="'+txt(id)+'" data-crf-field="'+txt(key)+'" type="'+type+'"'+
      (step?' step="'+step+'"':'')+
      (item.min!==undefined?' min="'+item.min+'"':'')+
      (item.max!==undefined?' max="'+item.max+'"':'')+'>';
   }
   return '<label class="study-card">'+txt(item.label)+(item.required?' *':'')+control+'</label>';
  }).join(''):'';
 $('tw-crf-save').classList.toggle('hide',!crfCanEdit());
 $('tw-crf-submit').classList.toggle('hide',!crfCanEdit());
 $('tw-crf-submit').textContent='Submit completed form';
 $('tw-crf-reason-wrap').classList.add('hide');
 $('tw-crf-close-edit').classList.add('hide');
}
async function loadCrfSchema(){
 const previousSection=value('tw-crf-section');
 const subjectAtStart=n('tw-crf-subject'),roleAtStart=$('currentRole').textContent.trim();
 const r=currentCrfSchema&&crfSchemaForRole===roleAtStart?
   {forms:currentCrfSchema}:await api('/api/trial/crf/schema');
 // A late response from another patient or account must not replace this form.
 if(subjectAtStart!==n('tw-crf-subject')||roleAtStart!==$('currentRole').textContent.trim())return;
 currentCrfSchema=r.forms;crfSchemaForRole=roleAtStart;
 fill('tw-crf-section',Object.entries(r.forms).map(([id,s])=>({id,title:s.title})),
     'id',x=>x.title);
 if(previousSection&&r.forms[previousSection])$('tw-crf-section').value=previousSection;
 crfRender();await populateCrfLinkedIdentifiers();await crfRestoreDraft();
 if(n('tw-crf-subject'))await selectParticipantSubject(n('tw-crf-subject'));
}
async function loadCrfEntries(){
 const subject=n('tw-crf-subject');
 if(!subject){$('tw-crf-entries').textContent='Select a study participant';return;}
 const records=(await api('/api/trial/crf/subjects/'+subject+'/entries')).entries;
 if(subject!==n('tw-crf-subject'))return;
 $('tw-crf-entries').innerHTML='<div style="overflow-x:auto"><table><thead><tr>'+
  '<th>Section</th><th>Event</th><th>Occurrence</th><th>Status</th><th>Revision</th><th>Action</th>'+
  '</tr></thead><tbody>'+
  records.map(x=>'<tr><td>'+txt(currentCrfSchema?.[x.section]?.title||x.section)+'</td><td>'+txt(x.occurred_on)+
   '</td><td>'+txt(x.occurrence_key)+'</td><td>'+txt((x.review_status||'pending').replaceAll('_',' '))+
   '</td><td>'+x.revision+'</td><td>'+
   (crfEditable[x.section]?.includes($('currentRole').textContent.trim())?
    '<button class="secondary" data-crf-edit="'+x.id+'">Edit entry</button> ':'')+
   (x.review_status==='pending'&&x.updated_by!==undefined&&
    ['pi','consultant','scientist','monitor'].includes($('currentRole').textContent.trim())&&
    (window.currentWorkspaceFullAccess||x.updated_by!==$('currentUserId')?.value)?
    '<button data-crf-review="'+x.id+'">Review</button>':'')+'</td></tr>').join('')+
  '</tbody></table></div>';
 $('tw-crf-entries')._records=records;
}
$('tw-crf-section').onchange=()=>{void task('tw-crf-status',async()=>{
 try{await crfSaveDraft();}catch(e){throw Error('Cannot change form with unsaved data: '+e.message);}
 crfRender();await populateCrfLinkedIdentifiers();await crfRestoreDraft();await loadCrfEntries();
});};
$('tw-crf-subject').onchange=()=>{void task('tw-crf-status',async()=>{
 try{await crfSaveDraft();}catch(e){throw Error('Cannot change participant with unsaved data: '+e.message);}
 await selectParticipantSubject(n('tw-crf-subject'));
 crfRender();await populateCrfLinkedIdentifiers();await crfRestoreDraft();await loadCrfEntries();
});};
$('tw-crf-fields').addEventListener('input',crfScheduleSave);
$('tw-crf-fields').addEventListener('change',crfScheduleSave);
$('tw-crf-date').addEventListener('change',crfScheduleSave);
$('tw-crf-save').onclick=()=>{void task('tw-crf-status',async()=>{
 await crfSaveDraft();notify('tw-crf-status','Private server draft saved.');
});};
$('tw-crf-submit').onclick=()=>{void task('tw-crf-status',async()=>{
 await crfSaveDraft();
 const snapshot=crfCurrentData();
 const isCorrection=!!currentCrfEntry;
 if(isCorrection&&value('tw-crf-reason').trim().length<8)
  throw Error('Enter a brief correction reason (at least 8 characters).');
 if(!isCorrection&&!confirm('Submit this completed CRF form for source verification?'))return;
 const body=isCorrection?{
    occurred_on:snapshot.occurred_on,payload:snapshot.payload,
    expected_revision:currentCrfEntry.revision,reason:value('tw-crf-reason')
  }:{section:value('tw-crf-section'),occurred_on:snapshot.occurred_on,
       payload:snapshot.payload};
 const url=isCorrection?'/api/trial/crf/entries/'+currentCrfEntry.id:
    '/api/trial/crf/subjects/'+n('tw-crf-subject')+'/entries';
 const result=await api(url,{method:isCorrection?'PUT':'POST',body:JSON.stringify(body)});
 notify('tw-crf-status',(isCorrection?'CRF correction':'CRF entry')+
  ' submitted, revision '+result.revision+' · source review pending');
 if(crfDraftRevision!==null){
  try{await api('/api/trial/crf/subjects/'+n('tw-crf-subject')+
     '/drafts/'+encodeURIComponent(value('tw-crf-section'))+
     '?occurrence_key='+encodeURIComponent(crfDraftKey)+
     '&expected_revision='+crfDraftRevision,{method:'DELETE'});}
  catch(e){notify('tw-crf-status','Submitted, but private draft cleanup needs attention: '+e.message);}
 }
 currentCrfEntry=null;crfDraftRevision=null;crfDraftKey=null;crfDraftLast=null;
 crfSetValues({});$('tw-crf-reason').value='';
 $('tw-crf-submit').textContent='Submit completed form';
 $('tw-crf-reason-wrap').classList.add('hide');
 $('tw-crf-close-edit').classList.add('hide');
 await loadCrfEntries();await crfRestoreDraft();
 if(snapshot.payload.clinical_visit_id||crfLoadedSection==='Q_visit'){
  await tab('course');
  const visitId=snapshot.payload.clinical_visit_id||result.entry_id;
  document.querySelector('[data-clinical-visit="'+Number(visitId)+'"]')?.scrollIntoView({block:'start'});
  notify('tw-course-status','Clinical entry saved. Add further details to this visit as needed.');
 }
});};
async function openCrfEntryForEdit(row){
 if(!row||row.subject_id!==n('tw-crf-subject'))
  throw Error('Participant changed. Reopen this entry from the correct patient.');
 if(!crfEditable[row.section]?.includes($('currentRole').textContent.trim()))
  throw Error('This role cannot edit the selected clinical form.');
 await crfSaveDraft();
 if(value('tw-crf-section')!==row.section){
  $('tw-crf-section').value=row.section;crfRender();
 }
 await populateCrfLinkedIdentifiers();
 if(row.subject_id!==n('tw-crf-subject')||value('tw-crf-section')!==row.section)
  throw Error('Participant or form changed during loading. Try again.');
 currentCrfEntry=row;crfSetValues(row.payload);
 $('tw-crf-date').value=row.occurred_on;
 $('tw-crf-reason').value='';
 $('tw-crf-reason').placeholder='Briefly describe the correction (e.g. corrected value from signed report)';
 $('tw-crf-submit').textContent='Save changes';
 $('tw-crf-reason-wrap').classList.remove('hide');
 $('tw-crf-close-edit').classList.remove('hide');
 $('tw-crf-draft-status').textContent='Editing existing entry · revision '+row.revision+
  ' · enter a brief reason, then Save changes';
 $('tw-crf-fields').scrollIntoView({block:'start',behavior:'smooth'});
}
$('tw-crf-close-edit').classList.add('secondary');
$('tw-crf-save').classList.add('secondary');
$('tw-crf-close-edit').onclick=()=>{void task('tw-crf-status',async()=>{
 if(!currentCrfEntry)return;
 await crfSaveDraft();
 currentCrfEntry=null;crfRender();await populateCrfLinkedIdentifiers();await crfRestoreDraft();
 notify('tw-crf-status','Editor closed. Submitted record unchanged; any unsent draft remains available.');
});};
$('tw-crf-entries').addEventListener('click',e=>{
 const edit=e.target.closest('button[data-crf-edit]');
 const review=e.target.closest('button[data-crf-review]');
 if(!edit&&!review)return;
 const id=Number((edit||review).dataset.crfEdit||(edit||review).dataset.crfReview);
 const row=($('tw-crf-entries')._records||[]).find(x=>x.id===id);
 if(!row)return;
 void task('tw-crf-status',async()=>{
  if(edit){
   await openCrfEntryForEdit(row);
  }else{
   if(row.review_status!=='pending')throw Error('This revision has already been reviewed');
   const reason=prompt('Reason for CRF source review (minimum 8 characters):');
   if(!reason||reason.trim().length<8)return;
   const decision=confirm('Verify this record? Select Cancel to request correction.')?
     'verified':'needs_correction';
   const result=await api('/api/trial/crf/entries/'+id+'/review',{
     method:'POST',body:JSON.stringify({expected_revision:row.revision,decision,reason})});
   notify('tw-crf-status','Review recorded: '+result.review_status);
   await loadCrfEntries();
  }
 });
});


/* Clinical registration verification lives in the core page, which checks the
   server mode after login AND at every registration attempt. This external
   study workspace must not override or cache that safety check. */
const savedFinishLogin=window.finishLogin;
window.finishLogin=async function(r){
 await savedFinishLogin(r);
 if(!$('workspace').classList.contains('hide')&&
    $('currentRole').textContent.trim()==='randomization_custodian'){
    await tab('randomization');
 }else if(!$('workspace').classList.contains('hide')&&perms.course.includes($('currentRole').textContent.trim())){
    await loadSubjects();
 }
};
/* One compact operational overview. Extended inventory and CRF verification
   stay in Reports; no duplicate giant charts or misleading percentage tiles. */
loadDashboard=async function(){
 const target=$('dashboardResults');
 target.innerHTML='<p class="hint">Loading trial overview…</p>';
 const results=await Promise.allSettled([
  api('/api/trial/overview'),
  api('/api/trial/action-worklist?limit=8'),
  api('/api/dashboard'),
  api('/healthz')
 ]);
 const good=i=>results[i].status==='fulfilled'?results[i].value:null;
 const trial=good(0),actions=good(1),registry=good(2),build=good(3);
 if(build)$('tw-live-build').textContent='Running server · '+
  (build.app_commit?'commit '+build.app_commit.slice(0,10):
  'build '+String(build.build_fingerprint||'unavailable').slice(0,12))+
  ' · '+(build.service||'mode unavailable');
 const valueOrDash=x=>Number.isFinite(Number(x))?Number(x).toLocaleString('en-IN'):'—';
 const rows=[
  ['Screened',trial?.screened],['Ineligible',trial?.recruitment_status?(trial.recruitment_status.ineligible||0)+(trial.recruitment_status.ineligible_pending_amendment||0):undefined],['Enrolled',trial?.ever_enrolled??trial?.enrolled],
  ['Randomized',trial?.randomized],['PCR verified',trial?.verified_protocol_pcr_slots]
 ];
 const counts='<div class="tw-overview-metrics">'+rows.map(([label,count])=>
  '<div class="tw-overview-kpi"><strong>'+valueOrDash(count)+'</strong>'+
  '<span>'+txt(label)+'</span></div>').join('')+'</div>';
 const randomized=Number(trial?.randomized)||0;
 const recruitment=trial?'<section class="tw-compact-overview-card">'+
  '<div class="tw-section-title"><h3>Recruitment</h3><span>'+randomized+' / 344 randomized</span></div>'+
  '<div class="tw-recruit-track" role="progressbar" aria-label="Recruitment progress" '+
  'aria-valuemin="0" aria-valuemax="344" aria-valuenow="'+Math.min(344,randomized)+'">'+
  '<div style="width:'+Math.min(100,100*randomized/344)+'%"></div></div>'+
  '<p class="hint">Stratified allocation; screening and enrollment are distinct stages. '+(Number(trial?.recruitment_status?.ineligible_pending_amendment)||0)+' awaiting PI review (included in ineligible count); '+(Number(trial?.recruitment_status?.eligible_with_pi_exception)||0)+' PI-approved exceptions awaiting enrollment.</p></section>':
  '<p class="hint">Recruitment metrics are temporarily unavailable. <button type="button" id="tw-overview-retry">Retry</button></p>';
 const work=actions?.actions||[];
 const worklist='<section class="tw-compact-overview-card"><div class="tw-section-title">'+
  '<h3>Needs attention</h3><span>'+valueOrDash(actions?.total)+' open</span></div>'+
  (actions?work.slice(0,5).map(action=>
    '<button type="button" class="tw-overview-action" data-open-patient="'+txt(action.patient_id)+'" '+
    'data-open-route="'+txt(action.route==='randomization'?'study':action.route)+'">'+
    '<strong>'+txt(action.study_code)+' · '+txt(action.category)+'</strong>'+
    '<span>'+txt(action.detail)+'</span></button>').join('')||
    '<p class="hint">No pending trial actions in this worklist.</p>':
    '<p class="hint">The action worklist could not be loaded. Try Refresh.</p>')+
  '<button type="button" class="secondary" id="tw-overview-worklist">Open full worklist</button></section>';
 const review=registry?.review||{};
 const extras='<details class="tw-overview-more"><summary>Inventory, follow-up and data verification</summary>'+
  '<div class="tw-overview-minis">'+[
   ['PCR scheduled',trial?.scheduled_pcr_slots],
   ['Tablets in stock',trial?.drug_accountability?.tablets_in_stock],
   ['Unreconciled tablets',trial?.drug_accountability?.tablets_not_yet_reconciled],
   ['Registry records verified',review.verified],
   ['Registry corrections needed',review.needs_correction]
  ].map(([name,val])=>'<div><strong>'+valueOrDash(val)+'</strong><span>'+txt(name)+'</span></div>').join('')+
  '</div><p class="hint">Source verification is not a measure of recruitment or endpoint adjudication.</p>'+
  '<button id="tw-overview-reports" type="button" class="secondary">Open Reports & verification</button></details>';
 target.innerHTML='<div class="tw-overview-header"><div><h2>Trial overview</h2>'+
  '<p class="hint">Live study progress and the next actions.</p></div>'+
  '<button type="button" class="secondary" id="tw-overview-refresh">Refresh</button></div>'+
  counts+recruitment+worklist+extras;
 target.querySelector('#tw-overview-worklist').onclick=()=>{void tab('tasks');};
 target.querySelector('#tw-overview-reports').onclick=()=>{void tab('review');};
 target.querySelector('#tw-overview-refresh').onclick=()=>{void loadDashboard();};
 const retry=target.querySelector('#tw-overview-retry');
 if(retry)retry.onclick=()=>{void loadDashboard();};
 target.querySelectorAll('[data-open-patient]').forEach(button=>button.onclick=()=>{
  void task('tw-status',async()=>{
   const id=button.dataset.openPatient,route=button.dataset.openRoute;
   if(!id)throw Error('Worklist item lacks a patient identifier');
   await window.choose(id);
   if(selected!==id)throw Error('Could not verify selected patient');
   await tab(['pcr','drug','crf','course','study'].includes(route)?route:'study');
  });
 });
};

async function populateCrfLinkedIdentifiers(){
 const request=++crfLinkedLoadRequest;
 const subjectId=crfLoadedSubject,section=crfLoadedSection;
 if(!currentCrfSpec||!subjectId)return;
 let fieldName,values=[],render;
 if(section==='E_followup'){
  fieldName='pcr_specimen_code';
  const r=await api('/api/trial/subjects/'+subjectId+'/pcr');
  values=r.pcr_records||[];
  render=x=>x.specimen_code+' · month '+x.scheduled_month+' · '+x.status;
 }else if(section==='D_adherence'){
  fieldName='dispensing_slip_code';
  const r=await api('/api/trial/subjects/'+subjectId+'/pharmacy');
  values=r.dispenses||[];
  render=x=>x.slip_code+' · '+x.quantity_issued+' tablets issued';
 }else return;
 // Never display another participant's specimen codes or MSS slips after
 // asynchronous switching, even if the same section is reopened immediately.
 if(request!==crfLinkedLoadRequest||subjectId!==crfLoadedSubject||
    subjectId!==n('tw-crf-subject')||section!==crfLoadedSection||
    section!==value('tw-crf-section'))return;
 const previous=document.querySelector('#tw-crf-fields [data-crf-field="'+fieldName+'"]');
 if(!previous)return;
 const parent=previous.parentElement,initial=previous.value;
 const select=document.createElement('select');
 select.id=previous.id;select.setAttribute('data-crf-field',fieldName);
 select.innerHTML='<option value="">No linked record / not yet collected</option>'+
  values.map(x=>'<option value="'+txt(fieldName==='pcr_specimen_code'?x.specimen_code:x.slip_code)+'">'+
      txt(render(x))+'</option>').join('');
 parent.replaceChild(select,previous);
 if(initial&&[...select.options].some(x=>x.value===initial))select.value=initial;
}


/* Independent, concealed sequence import and PI-only randomized assignment. */
let lockedSequenceFile=null,registrySearchRequest=0,registrySearchTimer;
async function loadRandomizationRegistry(){
 const request=++registrySearchRequest,q=value('tw-rand-search');
 const people=await api('/api/patients?limit=100&q='+encodeURIComponent(q));
 if(request!==registrySearchRequest)return;
 if(!q&&selected&&!people.some(p=>p.id===selected)){
  people.unshift((await api('/api/patients/'+encodeURIComponent(selected))).patient);
 }
 if(request!==registrySearchRequest)return;
 fill('tw-rand-patient',people,'id',registryLabel);
 $('tw-rand-patient').value=!q&&people.some(p=>p.id===selected)?selected:'';
 if(!$('tw-rand-patient').value){
  $('tw-rand-progress').textContent=people.length?'Select the matching CR number below. Up to 100 matches are shown; refine the search if needed.':'No registry record matches this search.';
  $('tw-rand-continue').disabled=true;
 }else updateRandomizationProgress();
}
function updateRandomizationProgress(){
 const patient=value('tw-rand-patient'),s=participantContext?.patient_id===patient?participantContext.subject:null;
 const target=$('tw-rand-progress');
 $('tw-rand-continue').disabled=!patient||s?.status==='enrolled';
 $('tw-rand-continue').textContent=s?'Continue to eligibility and enrollment':'Continue to screening';
 if(!patient){target.textContent='Choose a registry patient by CR number.';return;}
 const label=$('tw-rand-patient').selectedOptions[0]?.textContent||'';
 target.textContent=label+' · '+(!s?'Registered. Screening, consent, eligibility and enrollment have not yet been recorded.':
  s.status==='screened'?'Screened. Complete or review the eligibility checklist and approve enrollment before allocation.':
  s.status==='enrolled'?'Enrolled. Allocation status is shown below.':'Study status: '+s.status+'. New allocation is unavailable.');
 if(s&&s.status!=='enrolled')$('tw-rand-continue').disabled=s.status!=='screened';
}
function invalidateRandomizationSearch(){
 participantRequest++;$('tw-rand-patient').value='';$('tw-rand-continue').disabled=true;
 $('tw-rand-subject').value='';$('tw-rand-assign').disabled=true;
 $('tw-rand-subject-status').textContent='Select the matching CR number after searching.';
}
$('tw-rand-fetch').onclick=()=>{invalidateRandomizationSearch();clearTimeout(registrySearchTimer);void task('tw-rand-status',loadRandomizationRegistry);};
$('tw-rand-search').oninput=()=>{
 registrySearchRequest++;invalidateRandomizationSearch();
 clearTimeout(registrySearchTimer);registrySearchTimer=setTimeout(()=>{void task('tw-rand-status',loadRandomizationRegistry);},250);
};
$('tw-rand-patient').onchange=()=>{void task('tw-rand-status',async()=>{
 $('tw-rand-assign').disabled=true;
 const patient=value('tw-rand-patient');
 if(!patient){clearParticipant();updateRandomizationProgress();return;}
 await window.choose(patient);updateRandomizationProgress();await loadRandSubject();
});};
$('tw-rand-continue').onclick=()=>{void task('tw-rand-status',async()=>{
 const patient=value('tw-rand-patient');if(!patient)throw Error('Choose a registry CR number first');
 await window.choose(patient);await tab('study');
 (n('tw-checklist-subject')?$('tw-checklist-subject'):$('tw-patient')).scrollIntoView({block:'center'});
});};
async function loadRandomization(){
 clearTimeout(registrySearchTimer);$('tw-rand-search').value='';
 const role=$('currentRole').textContent.trim();
 const shared=!!window.currentWorkspaceFullAccess;
 const isCustodian=role==='randomization_custodian'&&!shared;
 $('tw-rand-assign-panel').classList.toggle('hide',role!=='pi'&&!shared);
 $('tw-rand-registry-panel').classList.toggle('hide',isCustodian);
 $('tw-rand-assign').disabled=true;
 // Shared accounts must explicitly provide an actual signed source and
 // verify eligibility and stratum; never silently synthesize a source.
 $('tw-rand-eligibility-confirm').parentElement.classList.remove('hide');
 $('tw-rand-custodian-panel').classList.toggle('hide',!isCustodian);
 $('tw-rand-groups-panel').classList.toggle('hide',!isCustodian);
 if(!isCustodian){
  await loadSubjects();
  await loadRandomizationRegistry();
  await loadRandSubject();
 }
 const r=await api('/api/trial/randomization/readiness');
 $('tw-rand-overview').textContent=
  (r.allocation_management==='owner_managed'?'Owner-managed allocation · no separate custodian approval. ':'')+
  'Trial randomization: '+(r.sequence_locked&&r.activation_ready?'ready':'unavailable')+
  ' · Randomized '+r.randomized+' of 344'+
  ' · '+(r.clinical_mode?'Clinical mode':'Test mode');
 if(isCustodian){
  const groups=await api('/api/trial/randomization/assigned-group-counts');
  $('tw-rand-groups').textContent=
   'Already randomized: '+groups.randomized+
   ' | 450-mg nominal group: '+groups.group_450+
   ' | 900-mg nominal group: '+groups.group_900+
   '. No undisclosed future allocations or block details are visible.';
 }
}
async function loadRandSubject(){
 const subject=n('tw-rand-subject'),searchVersion=registrySearchRequest;
 const target=$('tw-rand-subject-status');
 $('tw-rand-assign').disabled=true;
 if(!subject){target.textContent='No enrolled participant selected. Fetch the CR number above and continue any unfinished screening or enrollment.';return;}
 if(!await selectParticipantSubject(subject)||searchVersion!==registrySearchRequest)return;
 const request=participantRequest;
 const r=await api('/api/trial/randomization/subjects/'+subject+'/allocation');
 if(searchVersion!==registrySearchRequest||request!==participantRequest||subject!==participantSubject||subject!==n('tw-rand-subject'))return;
 if(Array.from($('tw-rand-patient').options).some(o=>o.value===selected))$('tw-rand-patient').value=selected;
 updateRandomizationProgress();
 // The server performs identical read-only prerequisite checks for the UI
 // and for irreversible allocation. No future arm is read or returned.
 const check=r.randomized?null:await api('/api/trial/randomization/subjects/'+subject+'/preflight');
 if(searchVersion!==registrySearchRequest||request!==participantRequest||
    subject!==participantSubject||subject!==n('tw-rand-subject'))return;
 target.textContent=r.randomized?
  'Already randomized · '+r.allocation_code+
    (r.assigned_arm_mg?' · '+r.assigned_arm_mg+' mg nominal':'')+
    '. Repeat randomization is prohibited.':
  (check.ready?'Ready to randomize · study ID '+r.study_code+
   ' · '+check.stratum+'. Confirm eligibility below.':
   'Not ready · study ID '+r.study_code+' · '+check.reason);
 $('tw-rand-assign').disabled=r.randomized||!check?.ready;
}
$('tw-rand-subject').onchange=()=>{void task('tw-rand-status',loadRandSubject);};
$('tw-rand-assign').onclick=()=>{void task('tw-rand-status',async()=>{
 const sid=n('tw-rand-subject');
 if(!sid)throw Error('Select an enrolled participant');
 if(!$('tw-rand-eligibility-confirm').checked)
  throw Error('Check the signed eligibility, consent and stratum confirmation before requesting an allocation');
 if(!confirm($('tw-rand-subject').selectedOptions[0].textContent+'\nPermanently allocate the NEXT concealed assignment in the approved stratum? '+
      'You cannot select or undo this treatment arm.'))return;
 // Double-taps cannot send concurrent releases from this tab.
 $('tw-rand-assign').disabled=true;
 let r;
 try{
  r=await api('/api/trial/randomization/subjects/'+sid+'/assign',{
   method:'POST',body:JSON.stringify({investigator_confirmation:true,
    stratification_verified:true})});
 }catch(e){await loadRandSubject();throw e;}
 notify('tw-rand-status','Randomization completed: '+r.study_code+
  ' · '+r.allocation_code+' · '+r.assigned_arm_mg+
  ' mg nominal arm. Follow signed renal-adjusted prescription and record allocation code with the project drug custodian.');
 $('tw-rand-eligibility-confirm').checked=false;
 await loadRandomization();
});};
$('tw-rand-file').onchange=()=>{void task('tw-rand-status',async()=>{
 const file=$('tw-rand-file').files?.[0];
 lockedSequenceFile=null;
 if(!file){$('tw-rand-file-info').textContent='No file selected.';return;}
 if(file.size>2000000)throw Error('Allocation package exceeds 2 MB');
 const raw=JSON.parse(await file.text());
 if(!Array.isArray(raw.entries)||!raw.entries.length||
     !raw.sequence_sha256||!raw.independent_sequence_attested)
  throw Error('Invalid unsigned sequence package. Use independently approved generator output.');
 lockedSequenceFile=raw;
 $('tw-rand-file-info').textContent=
  'Package read locally · '+raw.entries.length+' allocation positions · fingerprint '+
  raw.sequence_sha256+
  ' · no future group assignments displayed. Verify signed statistician specification.';
});};
$('tw-rand-lock').onclick=()=>{void task('tw-rand-status',async()=>{
 if(!lockedSequenceFile)throw Error('Select the independently signed allocation package');
 if(!confirm('PERMANENT sequence lock: this cannot be replaced or regenerated after first import. '+
    'Confirm independent statistician specification and protocol v5.0?'))return;
 const result=await api('/api/trial/randomization/sequence/lock',{
  method:'POST',body:JSON.stringify(lockedSequenceFile)});
 lockedSequenceFile=null;$('tw-rand-file').value='';
 $('tw-rand-file-info').textContent='Sequence locked; local plaintext selection cleared.';
 notify('tw-rand-status','Signed sealed sequence locked · SHA-256 '+result.sequence_sha256+
  '. All unreleased treatment assignments remain encrypted.');
 await loadRandomization();
});};


$('tw-rand-generate').onclick=()=>{void task('tw-rand-status',async()=>{
 if(!$('tw-rand-independent').checked)throw Error('Independent custodian attestation required');
 const sizes=value('tw-rand-sizes').split(',').map(x=>Number(x.trim()));
 if(!confirm('Permanently lock the official protocol v5 sequence? It cannot be replaced or regenerated.'))return;
 const result=await api('/api/trial/randomization/sequence/generate-and-lock',{method:'POST',body:JSON.stringify({
  statistician_reference:value('tw-rand-custodian-ref'),signed_specification_reference:value('tw-rand-spec-ref'),
  legacy_reconciliation_reference:value('tw-rand-reconcile-ref'),
  independent_sequence_attested:true,block_sizes:sizes})});
 notify('tw-rand-status','Official concealed sequence locked. SHA-256 '+result.sequence_sha256);
 await loadRandomization();
});};

/* One coded participant context across every module; never browser storage. */
let participantSubject=null,participantContext=null,participantRequest=0,timelineCursor=null;
const contextBox=document.createElement('section');
contextBox.id='tw-participant-context';contextBox.className='study-card';
contextBox.style.cssText='grid-column:2;min-width:0;margin:0;';
contextBox.innerHTML=
 '<label>Find patient by CR number, name or Study ID<input id="tw-context-find" type="search" autocomplete="off" placeholder="Enter at least 3 characters"></label>'+
 '<label>Matching registry records<select id="tw-context-find-results"><option value="">Search to find a patient</option></select></label>'+
 choose('Current study participant','tw-context-subject',[])+
 '<strong id="tw-context-allocation">Select a participant to view verified allocation.</strong>'+
 '<p id="tw-context-detail" class="hint"></p><div id="tw-context-error" role="alert"></div>'+
 btn('Open patient course','tw-open-course');
root.insertBefore(contextBox,root.querySelector('.grid'));
/* The same authoritative registry search is available above every study tab.
   An explicit match is required; a search never selects the first patient. */
let contextFindVersion=0,contextFindTimer=null;
$('tw-context-find').oninput=()=>{
 const q=value('tw-context-find'),version=++contextFindVersion;
 clearTimeout(contextFindTimer);
 $('tw-context-find-results').innerHTML='<option value="">'+
  (q.length<3?'Enter at least 3 characters':'Searching…')+'</option>';
 if(q.length<3)return;
 contextFindTimer=setTimeout(()=>{void task('tw-context-error',async()=>{
  const rows=await api('/api/patients?limit=100&q='+encodeURIComponent(q));
  if(version!==contextFindVersion)return;
  $('tw-context-find-results').innerHTML='<option value="">'+
   (rows.length?'Choose an exact match':'No matching active registry record')+'</option>'+
   rows.map(p=>'<option value="'+txt(p.id)+'">'+txt(registryLabel(p))+'</option>').join('');
  $('tw-context-find-results').value='';
 });},250);
};
$('tw-context-find-results').onchange=()=>{
 const id=value('tw-context-find-results');
 if(!id)return;
 // Search selection invalidates pending suggestions from the previous query.
 ++contextFindVersion;clearTimeout(contextFindTimer);
 const switchPromise=task('tw-context-error',async()=>{
 if(activeTab==='entry')await saveDraftNow();
 await window.choose(id);
 if(selected!==id)throw Error('Could not confirm patient selection; no entry was changed');
 // Refresh the active tab from the resolved shared participant context.
 if(activeTab==='study'){await selectEnrollmentPatient();await refreshInlineRandomization();}
 if(activeTab==='pcr')await loadPCR();
 if(activeTab==='drug')await loadDrug();
 if(activeTab==='randomization')await loadRandSubject();
 if(activeTab==='course')await loadClinicalCourse();
 $('tw-context-find').value='';
 $('tw-context-find-results').innerHTML='<option value="">Patient selected · search again to switch</option>';
 });
 window.cmvPatientContextSwitch=switchPromise;
 void switchPromise.finally(()=>{
  if(window.cmvPatientContextSwitch===switchPromise)window.cmvPatientContextSwitch=null;
 });
};
css.textContent+='@media(max-width:860px){#workspace>#tw-participant-context,#workspace>.panel{grid-column:1!important}}';
panel('course','Clinical visits',
 '<p class="hint">Select or create an actual clinical visit. Add medication changes, results and complications to that visit. Scheduled protocol PCR visits remain separate. Blank results remain unknown.</p>'+
 '<div id="tw-integrated-visit" class="study-card hide"></div><div id="tw-course-actions"></div>'+btn('Refresh clinical timeline','tw-course-refresh')+
 '<div id="tw-course-records"></div>'+btn('Load earlier records','tw-course-more')+
 '<div id="tw-course-status" class="status hide"></div>');
perms.course=['pi','consultant','scientist','nurse','pg','pharmacy','monitor','microbiology','technician'];
const contextRoleUI=applyRoleUI;
applyRoleUI=function(role){contextRoleUI(role);contextBox.classList.toggle('hide',!perms.course.includes(role));};
function resetPCRControls(){
 pcrRecords=[];pcrLoadedSubject=null;
 for(const id of ['tw-collect-id','tw-result-id','tw-verify-id','tw-pcr-print-id'])$(id).innerHTML='<option value="">Choose participant first</option>';
 $('tw-pcr-print').disabled=true;
 for(const id of ['tw-collect-save','tw-result-save','tw-verify-save'])$(id).disabled=true;
 $('tw-pcr-table').textContent='Select an enrolled participant to load specimens.';
}
function resetDrugControls(){
 drugLoadedSubject=null;
 for(const id of ['tw-auth-save','tw-dispense-save','tw-return-save'])$(id).disabled=true;
 for(const id of ['tw-order-id','tw-dispense-id','tw-return-qty','tw-issued','tw-rx','tw-allocation','tw-renal','tw-instruction'])$(id).value='';
 for(const id of ['tw-order-id','tw-dispense-id'])$(id).innerHTML='<option value="">Choose participant first</option>';
 $('tw-ledger').textContent='Select an enrolled participant.';
 $('tw-slip').textContent='Generate a confirmed issue to print and sign.';
 lastIssuedSlip=null;$('tw-mss-print').disabled=true;
 $('tw-drug-allocation').textContent='No randomized allocation verified.';
}
function requireProcedureSubject(kind){
 const loaded=kind==='pcr'?pcrLoadedSubject:drugLoadedSubject;
 if(!participantSubject||loaded!==participantSubject||n('tw-'+kind+'-subject')!==participantSubject)
  throw Error('Reload procedures for the selected enrolled participant before saving');
}
function clearParticipant(){
 resetBundle();
 participantRequest++;participantSubject=null;participantContext=null;timelineCursor=null;
 selected=null;
 for(const id of ['tw-screen-date','tw-consent-date','tw-icf','tw-pis','tw-consent-obtained','tw-initials','tw-screen-age','tw-sex','tw-ratg','tw-digg','tw-rigg','tw-donor','tw-relationship','tw-consent-language','tw-consent-ref','tw-screening-notes','tw-enroll-date','tw-anchor-date'])if($(id)){$(id).value='';$(id).disabled=false;}
 $('tw-screen-save').disabled=true;
 $('tw-consent-confirmed').checked=false;
 $('currentPatient').textContent='None';$('records').textContent='Select a participant.';$('entryList').textContent='';
 $('doseResult').textContent='';$('arm').disabled=false;
 resetPCRControls();resetDrugControls();
 $('tw-context-subject').value='';$('tw-context-allocation').textContent='No participant selected.';
 $('tw-context-detail').textContent='';$('tw-course-records').textContent='';
 for(const id of ['tw-pcr-subject','tw-drug-subject','tw-crf-subject','tw-rand-subject'])$(id).value='';
 $('tw-rand-assign').disabled=true;
}
function renderParticipant(context){
 const changed=context.patient_id!==participantContext?.patient_id;
 if(changed){
  resetBundle();resetPCRControls();resetDrugControls();
  for(const id of ['tw-screen-date','tw-consent-date','tw-icf','tw-pis','tw-consent-obtained','tw-initials','tw-screen-age','tw-sex','tw-ratg','tw-anchor-date','tw-digg','tw-rigg','tw-donor','tw-relationship','tw-consent-language','tw-consent-ref','tw-screening-notes','tw-enroll-date'])$(id).value='';
  for(const id of ['tw-pi-consent','tw-consent-confirmed'])$(id).checked=false;
  for(const id of ['tw-collected','tw-accession','tw-reported','tw-assay','tw-result-kind','tw-viral-load','tw-loq','tw-qc','tw-result-reason','tw-review-reason','tw-rx-date','tw-issue-date','tw-return-date'])$(id).value='';
  $('tw-rand-eligibility-confirm').checked=false;
  for(const id of ['age','weight','creatinine','sex'])$(id).value='';
 }
 participantContext=context;participantSubject=context.subject?.id||null;
 if(typeof window.cmvRenderTrialCompletion==='function')window.cmvRenderTrialCompletion(context);
 const source=context.screening||{},meta=source.metadata||{},subject=context.subject;
 if(subject){
  const fields={'tw-screen-date':subject.screening_on,'tw-consent-date':source.consent_on,'tw-icf':source.consent_version,'tw-pis':meta.pis_version,'tw-consent-obtained':meta.consent_obtained_by,'tw-initials':meta.participant_initials,'tw-screen-age':meta.age_at_transplant,'tw-sex':meta.sex_at_birth,'tw-ratg':subject.ratg_induction==null?'':String(subject.ratg_induction),'tw-digg':subject.donor_cmv_igg,'tw-rigg':subject.recipient_cmv_igg,'tw-donor':subject.donor_type,'tw-relationship':meta.donor_relationship,'tw-consent-language':meta.consent_language,'tw-consent-ref':meta.signed_consent_source_ref,'tw-screening-notes':source.screening_note,'tw-enroll-date':subject.enrolled_on,'tw-anchor-date':subject.pcr_anchor_on||context.transplant_on};
  for(const [id,v] of Object.entries(fields)){if($(id))$(id).value=v??'';}
 }
 $('tw-screen-save').disabled=!!subject&&(subject.status!=='screened'||!source.version);
 $('tw-screen-save').textContent=subject?(subject.status==='screened'?'Save screening changes':'Screening recorded'):'Save screening';
 for(const id of ['tw-screen-date','tw-initials','tw-screen-age','tw-sex','tw-ratg','tw-digg','tw-donor','tw-relationship','tw-screening-notes'])if($(id))$(id).disabled=!!subject&&subject.status!=='screened';
 for(const id of ['tw-consent-date','tw-icf','tw-pis','tw-consent-obtained','tw-consent-language','tw-consent-ref'])if($(id))$(id).disabled=!!subject&&(subject.status!=='screened'||subject.consent_recorded);
 // Synchronize the screening registry picker as soon as a patient is resolved.
 // The identity change must not await extra patient-banner/network requests.
 if(Array.from($('tw-patient').options).some(o=>o.value===context.patient_id))
   $('tw-patient').value=context.patient_id;
 showEnrollmentStudyId();
 $('tw-context-subject').value=participantSubject?String(participantSubject):'';
 const a=context.allocation||{};
 $('doseResult').textContent='';
 $('arm').disabled=!!a.assigned_arm_mg;
 if(a.assigned_arm_mg)$('arm').value=a.assigned_arm_mg;
 $('tw-context-allocation').textContent=!context.subject?'Registry record not yet screened':
  (context.subject.study_code||context.subject.screening_code)+' · '+
  (a.randomized?(a.assigned_arm_mg?'Allocated '+a.assigned_arm_mg+' mg OD nominal arm':'Allocation concealed for this role')+
   ' · '+a.allocation_code:'Not randomized');
 $('tw-context-detail').textContent=context.subject?
  'Transplant: '+(context.transplant_on||'not recorded')+' · '+recruitmentLabel(context.subject)+
  ' · rATG: '+(context.subject.ratg_induction===null?'unknown':context.subject.ratg_induction?'yes':'no')+
  ' · donor: '+context.subject.donor_type+
  (a.assigned_arm_mg?' · Assignment is permanent; actual dose follows the dated renal-adjusted signed prescription.':''):'';
 for(const id of ['tw-pcr-subject','tw-drug-subject','tw-crf-subject','tw-rand-subject']){
  $(id).value=Array.from($(id).options).some(o=>o.value===String(participantSubject))?String(participantSubject):'';
 }
}
async function selectParticipantSubject(id){
 if(activeTab==='study')await saveEligibilityDraftNow();
 if(activeTab==='entry')await saveDraftNow();
 if(!id){clearParticipant();return false;}
 if(id!==participantSubject){resetPCRControls();resetDrugControls();}
 const request=++participantRequest;
 $('tw-context-allocation').textContent='Checking participant and allocation…';
 $('tw-context-detail').textContent='';$('tw-context-error').textContent='';
 try{
  const context=await api('/api/trial/crf/subjects/'+id+'/context');
  if(request===participantRequest){
   if(context.patient_id!==selected){
    if(activeTab==='entry')await saveDraftNow();
    selected=context.patient_id;await loadPatients();await loadRecord();
    if(activeTab==='entry')await restoreDraft();
   }
   if(request===participantRequest)renderParticipant(context);
  }
 }catch(e){if(request===participantRequest){clearParticipant();$('tw-context-error').textContent=e.message;}throw e;}
 return request===participantRequest;
}
$('tw-context-subject').onchange=()=>{
 // Invalidate old-patient procedure buttons before asynchronous context reads.
 resetPCRControls();resetDrugControls();
 $('tw-inline-rand-submit').disabled=true;
 $('tw-rand-assign').disabled=true;
 const switchPromise=task('tw-context-error',async()=>{
 const previous=participantSubject;
 try{if(activeTab==='course')await saveBundleDraft();if(activeTab==='crf')await crfSaveDraft();if(activeTab==='entry')await saveDraftNow();}
 catch(e){$('tw-context-subject').value=previous?String(previous):'';throw e;}
 await selectParticipantSubject(n('tw-context-subject'));
 if(activeTab==='study'){
  await selectEnrollmentPatient();
  await refreshInlineRandomization();
  window.dispatchEvent(new Event('cmv:workflow-updated'));
 }
 if(activeTab==='crf'){crfRender();await populateCrfLinkedIdentifiers();await crfRestoreDraft();await loadCrfEntries();}
 if(activeTab==='pcr')await loadPCR();
 if(activeTab==='drug')await loadDrug();
 if(activeTab==='randomization')await loadRandSubject();
 if(activeTab==='course')await loadClinicalCourse();
 });
 window.cmvPatientContextSwitch=switchPromise;
 void switchPromise.finally(()=>{
  if(window.cmvPatientContextSwitch===switchPromise)window.cmvPatientContextSwitch=null;
 });
};
const participantChoose=window.choose;
window.choose=async function(id){
 if(activeTab==='course')try{await saveBundleDraft();}catch(e){error('tw-course-status',e);return;}
 if(activeTab==='study')try{await saveEligibilityDraftNow();}catch(e){error('tw-status',e);return;}
 if(activeTab==='crf')try{await crfSaveDraft();}catch(e){error('tw-crf-status',e);return;}
 await participantChoose(id);
 if(selected!==id)return;
 if(!perms.course.includes($('currentRole').textContent.trim())){
  participantRequest++;participantSubject=null;participantContext=null;
  resetPCRControls();resetDrugControls();return;
 }
 const request=++participantRequest;
 $('tw-context-allocation').textContent='Checking participant and allocation…';
 $('tw-context-detail').textContent='';
 try{const context=await api('/api/trial/crf/patients/'+encodeURIComponent(id)+'/context');
  if(request===participantRequest){await loadSubjects();if(request!==participantRequest||selected!==id)return;renderParticipant(context);
   if(activeTab==='study'){await selectEnrollmentPatient();await refreshInlineRandomization();}
   if(activeTab==='crf'){crfRender();await populateCrfLinkedIdentifiers();await crfRestoreDraft();await loadCrfEntries();}}
 }catch(e){if(request===participantRequest){clearParticipant();$('tw-context-error').textContent=e.message;}}
};
const participantLogout=logout;
logout=async function(){
 if(activeTab==='course')try{await saveBundleDraft();}catch(e){error('tw-course-status',e);return;}
 resetBundle();
 if(activeTab==='crf')try{await crfSaveDraft();}catch(e){error('tw-crf-status',e);return;}
 if(activeTab==='entry')try{await saveDraftNow();}catch(e){show('msg',e.message,true);return;}
 await participantLogout();clearParticipant();
};
const courseTab=tab;
tab=async function(name){
 if(activeTab==='course'&&name!=='course')try{await saveBundleDraft();}catch(e){error('tw-course-status',e);return;}
 if(name==='course'){
  if(activeTab==='crf')try{await crfSaveDraft();}catch(e){error('tw-crf-status',e);return;}
  if(activeTab==='entry')try{await saveDraftNow();}catch(e){show('msg',e.message,true);return;}
  await courseTab('security');$('security').classList.add('hide');$('btnsecurity').classList.remove('selected');
  activeTab='course';$('course').classList.remove('hide');$('btncourse').classList.add('selected');
  await task('tw-course-status',async()=>{await loadSubjects();await loadClinicalCourse();});
 }else{await courseTab(name);if(activeTab!=='course'){$('course').classList.add('hide');$('btncourse').classList.remove('selected');}}
};

/* One encounter composer; existing source records remain authoritative. */
let bundleSchema={},bundle=null,bundleTimer=null,bundleSaving=Promise.resolve(),bundleBusy=false,bundleOpenRequest=0;
const editor=$('tw-integrated-visit');
const visitLabels={Q_visit:'Clinical assessment',N_laboratory:'Laboratory results',M_medication:'Medication change',D_adherence:'Valganciclovir adherence / exposure',E_followup:'Protocol follow-up',O_infection:'Infection',H_adverse_event:'Adverse event',I_clinical_outcome:'Graft / clinical outcome'};
const dateKeys={Q_visit:'visit_on',N_laboratory:'sample_on',M_medication:'start_on',D_adherence:'visit_on',E_followup:'actual_visit_on',O_infection:'onset_on',H_adverse_event:'onset_on',I_clinical_outcome:'outcome_on'};
const primaryKeys={
 Q_visit:'visit_on visit_type scheduled_month clinical_status weight_kg blood_pressure temperature_c clinical_context medication_reconciliation interval_events_status management_plan followup_plan source_reference',
 N_laboratory:'sample_on context creatinine_mg_dl hemoglobin_g_dl wbc_per_ul neutrophil_percent anc_per_ul platelets_per_ul tacrolimus_trough_ng_ml mycophenolic_acid_trough_mg_l alt_u_l ast_u_l cg_crcl_ml_min source_reference',
 M_medication:'drug other_drug start_on record_type indication frequency dose_unit morning_dose midday_dose evening_dose dose_per_administration timing_details route reason_for_change source_reference',
 D_adherence:'exposure_status episode_start_on episode_last_affected_on miss_pattern prescribed_dose_mg prescribed_frequency actual_dose_mg actual_frequency missed_doses deviation_reason interruption_reason initiated_by restart_status restart_on restart_dose_mg restart_frequency management_plan assessment_source source_reference',
 E_followup:'scheduled_month actual_visit_on pcr_specimen_code contact_notes',
 O_infection:'onset_on infection_category syndrome certainty source_reference',
 H_adverse_event:'onset_on ae_term serious grade relatedness action_on_study_drug treatment outcome iec_reported source_reference',
 I_clinical_outcome:'outcome_on biopsy_proven_rejection rejection_treatment graft_loss graft_status hospitalizations death'
};
function resetBundle(){clearTimeout(bundleTimer);bundle=null;bundleBusy=false;editor.inert=false;editor.replaceChildren();editor.classList.add('hide');}
function getValue(block,key){return block?.querySelector('[data-bundle-field="'+key+'"]')?.value||'';}
function visitDate(){return getValue(editor.querySelector('[data-bundle-section="Q_visit"]'),'visit_on');}
function applyBundleRules(block){
 const section=block.dataset.bundleSection, val=k=>getValue(block,k);
 function show(k,visible){const el=block.querySelector('[data-bundle-label="'+k+'"]');if(el){el.hidden=!visible;el.classList.toggle('hide',!visible);}}
 let note='';
 if(section==='M_medication'){
  const frequency=val('frequency'),regular=['once_daily','twice_daily','three_times_daily'].includes(frequency),slots=['morning_dose','midday_dose','evening_dose'];
  const active=!['withheld','discontinued'].includes(val('record_type')),hasSlots=slots.some(k=>val(k)!=='');
  show('other_drug',val('drug')==='other');
  for(const k of slots)show(k,active&&regular&&(!val('dose_per_administration')||hasSlots));
  show('dose_per_administration',active&&(!regular||!hasSlots));
  if(regular&&hasSlots)note='Daily total: '+slots.reduce((n,k)=>n+Number(val(k)),0)+' '+val('dose_unit');
 }
 if(section==='D_adherence'){
  show('visit_on',false);
  const status=val('exposure_status'),affected=['missed','incorrect_dose','not_started','discontinued'].includes(status);
  for(const k of ['episode_start_on','episode_last_affected_on','prescribed_dose_mg','prescribed_frequency','deviation_reason','interruption_reason','initiated_by','restart_status','management_plan'])show(k,affected);
  for(const k of ['miss_pattern','missed_doses'])show(k,status==='missed');
  for(const k of ['actual_dose_mg','actual_frequency'])show(k,status==='incorrect_dose');
  for(const k of ['restart_on','restart_dose_mg','restart_frequency'])show(k,affected&&val('restart_status')==='restarted');
  if(status==='missed'&&val('missed_doses')!==''&&val('prescribed_dose_mg')!=='')note='Missed total: '+Number(val('missed_doses'))*Number(val('prescribed_dose_mg'))+' mg';
 }
 if(section==='N_laboratory'&&val('wbc_per_ul')!==''&&val('neutrophil_percent')!=='')note='Calculated ANC: '+(Number(val('wbc_per_ul'))*Number(val('neutrophil_percent'))/100).toFixed(2)+' /µL'+(val('anc_per_ul')?' · reported count retained':' · automatically saved');
 block.querySelector('.bundle-calculated').textContent=note;
}
function addBundleBlock(section,payload={},existing=null){
 const spec=bundleSchema[section];if(!spec||!crfEditable[section]?.includes($('currentRole').textContent.trim()))return;
 const block=document.createElement('section');block.className='bundle-line';block.dataset.bundleSection=section;block.dataset.bundleSequence=String(bundle.nextSequence++);
 if(existing){block.dataset.existingEntryId=existing.id;block.dataset.expectedRevision=existing.revision;}
 const primary=(primaryKeys[section]||'').split(' ');
 const fields=Object.keys(spec.fields).filter(k=>!['clinical_visit_id','missed_total_mg','last_assessed_on'].includes(k)&&
  (section!=='E_followup'||['scheduled_month','actual_visit_on','pcr_specimen_code','pcr_study_funded','pcr_funding_source_reference','contact_notes'].includes(k)));
 const keys=[...primary.filter(k=>fields.includes(k)),...fields.filter(k=>!primary.includes(k))];
 block.innerHTML=((section==='Q_visit'||bundle?.edit)?'<h3>'+txt(visitLabels[section])+'</h3>':'')+'<div class="study-columns bundle-primary"></div><details><summary>More details</summary><div class="study-columns bundle-extra"></div></details><p class="hint bundle-calculated"></p>';
 for(const key of keys){
  const info=spec.fields[key],label=document.createElement('label');label.dataset.bundleLabel=key;label.textContent=info.label+(info.required?' *':'');
  let input;
  if(info.type==='select'){input=document.createElement('select');input.add(new Option('Not documented',''));for(const o of info.choices||[])input.add(new Option(o.replaceAll('_',' '),o));}
  else{input=document.createElement(info.type==='textarea'?'textarea':'input');if(info.type!=='textarea'){input.type=['date','number','integer'].includes(info.type)?(info.type==='date'?'date':'number'):'text';if(input.type==='number')input.step=info.type==='integer'?'1':'any';}if(info.min!==undefined)input.min=info.min;if(info.max!==undefined)input.max=info.max;}
  input.dataset.bundleField=key;
  const protocolMonth=getValue(editor.querySelector('[data-bundle-section="Q_visit"]'),'scheduled_month');
  input.value=payload[key]??(section!=='Q_visit'&&key===dateKeys[section]?visitDate():section==='E_followup'&&key==='scheduled_month'?protocolMonth:'');
  if(existing&&['episode_start_on','exposure_status'].includes(key))input.disabled=true;
  label.appendChild(input);block.querySelector(primary.includes(key)||info.required?'.bundle-primary':'.bundle-extra').appendChild(label);
 }
 if(section!=='Q_visit'){const button=document.createElement('button');button.type='button';button.className='secondary';button.textContent='Remove item';button.onclick=()=>{block.remove();markBundleDirty();};block.appendChild(button);}
 const slot=editor.querySelector('[data-visit-slot="'+section+'"]');
 (slot?.querySelector('.bundle-records')||$('tw-bundle-blocks')).appendChild(block);applyBundleRules(block);
 if(section==='E_followup'&&!bundle?.edit){
  const select=block.querySelector('[data-bundle-field="scheduled_month"]'),pcr=block.querySelector('[data-bundle-field="pcr_specimen_code"]'),sid=bundle?.sid;
  async function linkSpecimen(){
   if(!select?.value||!pcr||!sid)return;
   const month=select.value,result=await api('/api/trial/subjects/'+sid+'/pcr');
   if(bundle?.sid!==sid||!block.isConnected||select.value!==month)return;
   const recordList=document.createElement('datalist');recordList.id='bundle-pcr-'+block.dataset.bundleSequence;
   for(const row of result.pcr_records||[]){const opt=document.createElement('option');opt.value=row.specimen_code;opt.label='Month '+row.scheduled_month+' · '+row.status;recordList.appendChild(opt);}
   block.querySelector('datalist')?.remove();block.appendChild(recordList);pcr.setAttribute('list',recordList.id);
   const matching=(result.pcr_records||[]).filter(x=>String(x.scheduled_month)===month&&(x.attempt===1||x.attempt===undefined));
   if(!pcr.value&&matching.length===1){pcr.value=matching[0].specimen_code;markBundleDirty();}
  }
  if(select)select.addEventListener('change',()=>{void task('tw-course-status',linkSpecimen);});
  if(!payload.pcr_specimen_code)void task('tw-course-status',linkSpecimen);
 }
 if(section==='N_laboratory'&&!bundle?.edit){
  const button=document.createElement('button');button.type='button';button.className='secondary';button.textContent='Review renal-adjusted dose';
  const result=document.createElement('p');result.className='hint';
  const ageLabel=document.createElement('label');ageLabel.textContent='Current age for renal review (confirm from source)';
  const ageInput=document.createElement('input');ageInput.type='number';ageInput.min='18';ageInput.max='120';ageLabel.appendChild(ageInput);
  block.appendChild(ageLabel);
  button.onclick=()=>{void task('tw-course-status',async()=>{
   const state=bundle,context=participantContext,meta=context.screening?.metadata||{},arm=context.allocation?.assigned_arm_mg;
   const weight=Number(getValue(editor.querySelector('[data-bundle-section="Q_visit"]'),'weight_kg'));
   const creatinine=Number(getValue(block,'creatinine_mg_dl'));
   const sex=meta.sex_at_birth,age=Number(ageInput.value);
   if(!arm||!age||!weight||!creatinine||!['male','female'].includes(sex)){result.textContent='Renal review needs visible authorized allocation, confirmed age, baseline sex, visit weight and creatinine.';return;}
   const preview=await api('/api/dose-preview',{method:'POST',body:JSON.stringify({age,weight_kg:weight,creatinine_mg_dl:creatinine,sex_for_cg:sex,nominal_arm:arm})});
   if(bundle!==state||!block.isConnected)return;
   result.textContent='Non-prescribing preview · '+Object.entries(preview).map(([k,v])=>k.replaceAll('_',' ')+': '+String(v)).join(' · ');
  });};block.append(button,result);
 }
}
function collectBundle(final=false){
 if(!bundle||bundle.sid!==participantSubject)throw Error('Participant changed; reopen visit');
 const day=visitDate();if(!day)throw Error('Enter actual visit date before leaving or saving the visit');
 const entries=[...editor.querySelectorAll('[data-bundle-section]')].sort((a,b)=>Number(a.dataset.bundleSequence)-Number(b.dataset.bundleSequence)).map(block=>{
  const section=block.dataset.bundleSection,payload={};
  for(const el of block.querySelectorAll('[data-bundle-field]')){
   if(el.value.trim()===''||el.closest('label').hidden)continue;
   const key=el.dataset.bundleField,info=bundleSchema[section].fields[key];
   payload[key]=['number','integer'].includes(info.type)?Number(el.value):el.value.trim();
  }
  if(section==='D_adherence')payload.visit_on=day;
  const item={section,occurred_on:payload[dateKeys[section]]||day,payload};
  if(block.dataset.existingEntryId){item.existing_entry_id=Number(block.dataset.existingEntryId);item.expected_revision=Number(block.dataset.expectedRevision);item.occurred_on=day;}
  return item;
 });
 const data={request_id:bundle.id,visit:entries[0],details:entries.slice(1)};
 if($('tw-visit-issue-enabled')?.checked){
  const issue={authorization_id:n('tw-visit-issue-order'),lot_id:n('tw-visit-issue-lot'),quantity_issued:n('tw-visit-issue-qty'),issued_on:day,request_id:bundle.id};
  if(issue.authorization_id&&issue.lot_id&&issue.quantity_issued>0)data.drug_issue=issue;
  else if(final)throw Error('Choose the signed order, stock batch and tablet quantity, or deselect tablet issue.');
  else data.drug_issue={...issue,authorization_id:issue.authorization_id||undefined,lot_id:issue.lot_id||undefined,quantity_issued:issue.quantity_issued||undefined};
 }
 return data;
}
function markBundleDirty(){if(!bundle)return;bundle.dirty=true;if(bundle.edit)return;clearTimeout(bundleTimer);bundleTimer=setTimeout(()=>{if(visitDate())void saveBundleDraft().catch(e=>error('tw-course-status',e));},1000);}
async function saveBundleDraft(){
 clearTimeout(bundleTimer);
 const state=bundle;if(bundleBusy)throw Error('Visit submission in progress');if(!state)return bundleSaving;
 if(state.edit){if(state.dirty)throw Error('Save or cancel the encounter correction before leaving.');return;}
 bundleSaving=bundleSaving.catch(()=>{}).then(async()=>{
  if(bundle!==state||!state.dirty)return;
  const data=collectBundle();state.dirty=false;
  try{const result=await api('/api/trial/crf/subjects/'+state.sid+'/drafts/Q_visit',{method:'PUT',body:JSON.stringify({occurrence_key:state.key,occurred_on:data.visit.occurred_on,payload:data,expected_revision:state.rev})});
   if(bundle===state){state.rev=result.revision;$('tw-bundle-draft-state').textContent='Private draft saved';void refreshVisitDrafts(state.sid);}
  }catch(e){state.dirty=true;throw e;}
 });
 return bundleSaving;
}
async function refreshVisitDrafts(sid=participantSubject){
 const node=$('tw-visit-drafts');if(!node||!sid)return;
 try{
  const result=await api('/api/trial/crf/subjects/'+sid+'/visit-drafts');
  if(sid!==participantSubject||!node.isConnected)return;
  node.replaceChildren();
  for(const draft of result.drafts||[]){
   const button=document.createElement('button');button.type='button';button.className='secondary';
   button.dataset.visitDraft=draft.occurrence_key;
   button.textContent='Resume '+draft.occurred_on+' '+(draft.visit_type||'visit').replaceAll('_',' ');
   node.appendChild(button);
  }
 }catch(e){if(sid===participantSubject&&node.isConnected)node.textContent='Draft list unavailable. Refresh clinical timeline to retry.';}
}
async function openIntegratedVisit(key=null){
 if(!participantSubject||!participantContext?.subject?.enrolled_on)throw Error('Select an enrolled participant');
 if(bundle?.sid===participantSubject&&key&&bundle.key===key){editor.scrollIntoView({block:'start'});return;}
 const sid=participantSubject,request=++bundleOpenRequest;
 await saveBundleDraft();
 if(sid!==participantSubject||request!==bundleOpenRequest)return;
 const result=key?await api('/api/trial/crf/subjects/'+sid+'/drafts/Q_visit?occurrence_key='+encodeURIComponent(key)):{draft:null};
 if(sid!==participantSubject||activeTab!=='course'||request!==bundleOpenRequest)return;
 if(key&&!result.draft){await refreshVisitDrafts(sid);throw Error('Draft was removed; refresh the visit list.');}
 resetBundle();const draft=result.draft?.payload;
 const id=draft?.request_id||Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
 bundle={sid,id,key:key||'V-'+id,rev:result.draft?.revision??null,dirty:false,nextSequence:0,historyRequest:0};
 editor.innerHTML='<h2>Clinical visit</h2><div id="tw-bundle-background" class="bundle-background"></div><div id="tw-bundle-blocks"></div><div id="tw-bundle-add"></div><p id="tw-bundle-draft-state" class="hint"></p><button type="button" id="tw-bundle-draft" class="secondary">Save draft</button> <button type="button" id="tw-bundle-submit">Save visit</button> <button type="button" id="tw-bundle-close" class="secondary">Close editor</button> <button type="button" id="tw-bundle-discard" class="secondary">Discard draft</button>';
 const context=participantContext,meta=context.screening?.metadata||{};
 $('tw-bundle-background').textContent=[context.subject?.study_code,context.transplant_on?'Transplant '+context.transplant_on:'',meta.age_at_transplant!=null?'Age at transplant '+meta.age_at_transplant:'',meta.sex_at_birth,context.subject?.donor_type].filter(Boolean).join(' · ');
 addBundleBlock('Q_visit',draft?.visit?.payload||{});
 // Stable clinical order, inline repeatable entry controls, no tab changes.
 for(const section of ['N_laboratory','M_medication','D_adherence','O_infection','H_adverse_event','I_clinical_outcome','E_followup']){
  if(!bundleSchema[section]||!crfEditable[section]?.includes($('currentRole').textContent.trim()))continue;
  const slot=document.createElement('div');slot.className='bundle-slot';slot.dataset.visitSlot=section;
  const heading=document.createElement('h3');heading.textContent=visitLabels[section];slot.appendChild(heading);
  if(section==='M_medication')slot.insertAdjacentHTML('beforeend','<div id="tw-bundle-regimen"></div><button type="button" id="tw-bundle-regimen-refresh" class="secondary">Refresh previous medication records</button>');
  if(section==='E_followup')slot.insertAdjacentHTML('beforeend','<div id="tw-bundle-pcr" class="bundle-background"></div>');
  if(section==='D_adherence')slot.insertAdjacentHTML('beforeend','<div id="tw-bundle-adherence"></div>');
  if(['O_infection','H_adverse_event'].includes(section))slot.insertAdjacentHTML('beforeend','<div data-previous-events="'+section+'"></div>');
  const records=document.createElement('div');records.className='bundle-records';slot.appendChild(records);
  const btn=document.createElement('button');btn.type='button';btn.className='secondary';btn.textContent='+ '+visitLabels[section];btn.onclick=()=>{
   if(section==='E_followup'&&editor.querySelector('[data-bundle-section="E_followup"]'))return;
   addBundleBlock(section);markBundleDirty();
  };slot.appendChild(btn);$('tw-bundle-add').appendChild(slot);
 }
 const pcrNode=$('tw-bundle-pcr');
 if(pcrNode)void api('/api/trial/subjects/'+sid+'/pcr').then(r=>{
  if(bundle?.sid!==sid||!pcrNode.isConnected)return;
  const rows=r.pcr_records||[];
  pcrNode.textContent=rows.filter(x=>x.status!=='scheduled').map(x=>'M'+x.scheduled_month+' · '+x.status.replaceAll('_',' ')+(x.status==='verified'&&x.result_kind?' · '+x.result_kind.replaceAll('_',' '):'')+(x.status==='verified'&&x.quantitative_iu_ml!=null?' '+x.quantitative_iu_ml+' IU/mL':'')).join(' | ')||'No PCR results recorded yet.';
 }).catch(()=>{if(pcrNode.isConnected)pcrNode.textContent='PCR history unavailable.';});
 for(const item of draft?.details||[])addBundleBlock(item.section,item.payload,item.existing_entry_id?{id:item.existing_entry_id,revision:item.expected_revision}:null);
 if(window.currentWorkspaceFullAccess||$('currentRole').textContent.trim()==='pharmacy'){
  const issue=document.createElement('div');issue.className='bundle-slot';
  issue.innerHTML='<h3>Tablets issued today</h3><label><input type="checkbox" id="tw-visit-issue-enabled"> Record tablets actually handed to this patient</label><div id="tw-visit-issue-fields" class="hide">'+choose('Signed order','tw-visit-issue-order',[])+choose('Batch in cupboard','tw-visit-issue-lot',[])+field('Tablets issued','tw-visit-issue-qty','number')+'</div>';
  $('tw-bundle-add').appendChild(issue);
  const toggle=$('tw-visit-issue-enabled'),fields=$('tw-visit-issue-fields');
  toggle.checked=!!draft?.drug_issue;fields.classList.toggle('hide',!toggle.checked);
  if(draft?.drug_issue)$('tw-visit-issue-qty').value=draft.drug_issue.quantity_issued??'';
  toggle.onchange=()=>{fields.classList.toggle('hide',!toggle.checked);markBundleDirty();};
  issue.oninput=()=>markBundleDirty();
  void Promise.all([api('/api/trial/subjects/'+sid+'/pharmacy'),api('/api/trial/pharmacy/lots')]).then(([p,lots])=>{
   if(!issue.isConnected||bundle?.sid!==sid)return;
   fill('tw-visit-issue-order',p.orders||[],'id',x=>x.prescription_ref);
   fill('tw-visit-issue-lot',lots.filter(x=>x.quantity_on_hand>0&&x.expiry_on>=today()),'id',x=>x.lot_number+' · '+x.quantity_on_hand+' available');
   $('tw-visit-issue-order').value='';$('tw-visit-issue-lot').value='';
   if(draft?.drug_issue){$('tw-visit-issue-order').value=String(draft.drug_issue.authorization_id??'');$('tw-visit-issue-lot').value=String(draft.drug_issue.lot_id??'');}
  }).catch(()=>{if(issue.isConnected){toggle.disabled=true;fields.textContent='Stock or signed orders unavailable. Retry before saving an issue.';}});
 }
 async function previous(){
  const day=visitDate(),node=$('tw-bundle-regimen'),state=bundle;if(!day||!state)return;
  const request=++state.historyRequest;
  const current=()=>bundle===state&&request===state.historyRequest&&day===visitDate();
  if(node)node.textContent='Loading medication history…';
  const eventNodes=[...editor.querySelectorAll('[data-previous-events]')];
  if(eventNodes.length){
   eventNodes.forEach(el=>el.textContent='Loading previously documented events…');
   void (async()=>{
    try{
     const r=await api('/api/trial/crf/subjects/'+sid+'/events-as-of?as_of='+encodeURIComponent(day));
     if(!current())return;
     for(const el of eventNodes){
      if(!el.isConnected)continue;
      el.replaceChildren();
      const records=(r.records||[]).filter(row=>row.section===el.dataset.previousEvents);
      if(records.length){
       const hint=document.createElement('p');hint.className='hint';hint.textContent=r.note;el.appendChild(hint);
      }
      for(const row of records){
       const record=document.createElement('p');record.textContent=[row.occurred_on,row.payload.ae_term||row.payload.syndrome,row.payload.outcome].filter(Boolean).join(' · ').replaceAll('_',' ');
       el.appendChild(record);
      }
     }
    }catch(e){if(current())eventNodes.forEach(el=>el.textContent='Previous events unavailable; refresh the visit history.');}
   })();
  }
  if($('tw-bundle-adherence')&&bundleSchema.D_adherence&&crfEditable.D_adherence.includes($('currentRole').textContent.trim())){
   const adherence=$('tw-bundle-adherence');adherence.textContent='Checking ongoing interruptions…';
   try{
    const pending=await api('/api/trial/crf/subjects/'+sid+'/ongoing-adherence?as_of='+encodeURIComponent(day));
    if(!current()||!adherence.isConnected)return;
    adherence.replaceChildren();
    for(const row of pending.records||[]){
     const p=row.payload,card=document.createElement('div');card.className='bundle-history';card.textContent='Ongoing valganciclovir interruption since '+p.episode_start_on+' · '+(p.deviation_reason||'reason not recorded');
     const button=document.createElement('button');button.type='button';button.textContent='Update existing episode';button.className='secondary';
     button.onclick=()=>{
      if(editor.querySelector('[data-existing-entry-id="'+row.id+'"]'))return;
      addBundleBlock('D_adherence',p,{id:row.id,revision:row.revision});markBundleDirty();
     };card.appendChild(button);adherence.appendChild(card);
    }
   }catch(e){if(current()&&adherence.isConnected)adherence.textContent='Could not retrieve ongoing episodes: '+e.message;}
  }
  if(!node||!current())return;
  const result=await api('/api/trial/crf/subjects/'+sid+'/medications-as-of?as_of='+encodeURIComponent(day));
  if(!current()||!node.isConnected)return;
  node.innerHTML='<strong>Previous documented medication records</strong><p class="hint">'+txt(result.note)+'</p>';
  for(const row of result.records||[]){
   const p=row.payload,div=document.createElement('div'),slots=['morning_dose','midday_dose','evening_dose'];
   const dose=slots.some(k=>p[k]!==undefined)?slots.map(k=>p[k]??'—').join(' / '):p.dose_per_administration;
   div.className='bundle-history';div.textContent=[p.other_drug||p.drug,dose,p.dose_unit,p.frequency,p.record_type,row.occurred_on,row.same_day_ambiguity?'Same-day ambiguity':'',row.recorded_end_before_visit?'Ended before visit':''].filter(v=>v!==undefined&&v!=='').join(' · ');
   if(bundleSchema.M_medication&&crfEditable.M_medication.includes($('currentRole').textContent.trim())){
    const change=document.createElement('button');change.type='button';change.className='secondary';change.textContent='Record dose change';change.onclick=()=>{
     const copy={};for(const key of ['drug','other_drug','indication','frequency','dose_unit','morning_dose','midday_dose','evening_dose','dose_per_administration','timing_details','route'])if(p[key]!==undefined)copy[key]=p[key];
     copy.start_on=visitDate();copy.record_type='prescribed';addBundleBlock('M_medication',copy);markBundleDirty();
    };div.appendChild(change);
   }
   node.appendChild(div);
  }
 }
 if($('tw-bundle-regimen-refresh'))$('tw-bundle-regimen-refresh').onclick=()=>{void task('tw-course-status',previous);};
 editor.oninput=e=>{const block=e.target.closest('[data-bundle-section]');if(block){applyBundleRules(block);markBundleDirty();}};
 editor.onchange=e=>{if(e.target.dataset.bundleField==='visit_on'&&e.target.closest('[data-bundle-section="Q_visit"]'))void task('tw-course-status',previous);};
 $('tw-bundle-close').onclick=()=>{void task('tw-course-status',async()=>{
  if(bundleBusy)return;
  if(bundle?.dirty&&!visitDate()){
   if(!confirm('Discard the unsaved visit without an actual date?'))return;
   resetBundle();return;
  }
  await saveBundleDraft();resetBundle();
 });};
 $('tw-bundle-discard').onclick=()=>{void task('tw-course-status',async()=>{
  if(bundleBusy||!confirm('Discard only this unsaved visit draft?'))return;
  clearTimeout(bundleTimer);const state=bundle;
  await bundleSaving.catch(()=>{});
  if(bundle!==state)return;
  if(state.rev!==null)await api('/api/trial/crf/subjects/'+sid+'/drafts/Q_visit?occurrence_key='+encodeURIComponent(state.key)+'&expected_revision='+state.rev,{method:'DELETE'});
  resetBundle();await refreshVisitDrafts(sid);
 });};
 $('tw-bundle-draft').onclick=()=>{void task('tw-course-status',async()=>{await saveBundleDraft();notify('tw-course-status','Private draft saved.');});};
 $('tw-bundle-submit').onclick=()=>{void task('tw-course-status',async()=>{
  if(bundleBusy)return;await saveBundleDraft();if(bundleBusy)return;const data=collectBundle(true),state=bundle;bundleBusy=true;editor.inert=true;$('tw-bundle-submit').disabled=true;
  try{
   const result=await api('/api/trial/crf/subjects/'+sid+'/visit-bundle',{method:'POST',body:JSON.stringify(data)});
   if(state.rev!==null){try{await api('/api/trial/crf/subjects/'+sid+'/drafts/Q_visit?occurrence_key='+encodeURIComponent(state.key)+'&expected_revision='+state.rev,{method:'DELETE'});}catch(e){notify('tw-course-status','Visit saved; draft cleanup failed: '+e.message);}}
   resetBundle();await loadClinicalCourse();notify('tw-course-status','Visit #'+result.entry_id+' saved with linked records; source review pending.');
  }finally{bundleBusy=false;editor.inert=false;if($('tw-bundle-submit'))$('tw-bundle-submit').disabled=false;}
 });};
 editor.classList.remove('hide');editor.scrollIntoView({block:'start'});if(visitDate())void task('tw-course-status',previous);
}

async function openEncounterCorrection(visitId){
 const sid=participantSubject,request=++bundleOpenRequest;
 await saveBundleDraft();
 if(sid!==participantSubject||request!==bundleOpenRequest)return;
 const data=await api('/api/trial/crf/subjects/'+sid+'/visits/'+visitId+'/edit');
 if(sid!==participantSubject||activeTab!=='course'||request!==bundleOpenRequest)return;
 resetBundle();
 bundle={sid,edit:true,dirty:false,nextSequence:0};
 const state=bundle;
 editor.innerHTML='<h2>Edit clinical encounter</h2><p class="hint">Correct the relevant fields, then save all changes together. Existing records and omitted fields are preserved.</p><div id="tw-bundle-blocks"></div><label>Reason for correction<textarea id="tw-encounter-reason" rows="2"></textarea></label><button id="tw-encounter-save" type="button">Save corrections</button> <button id="tw-encounter-cancel" type="button" class="secondary">Cancel</button>';
 const rows=new Map();
 for(const row of data.records||[]){
  if(!bundleSchema[row.section]||!crfEditable[row.section]?.includes($('currentRole').textContent.trim()))continue;
  addBundleBlock(row.section,row.payload);
  const block=$('tw-bundle-blocks').lastElementChild;
  if(!block)continue;
  block.querySelectorAll('button').forEach(b=>b.remove());
  const original=new Map([...block.querySelectorAll('[data-bundle-field]')].map(el=>[el.dataset.bundleField,el.value]));
  rows.set(block,{row,original});
 }
 editor.oninput=e=>{if(bundle===state){state.dirty=true;const block=e.target.closest('[data-bundle-section]');if(block)applyBundleRules(block);}};
 editor.onchange=null;
 $('tw-encounter-cancel').onclick=()=>{if(!state.dirty||confirm('Discard unsaved corrections?'))resetBundle();};
 $('tw-encounter-save').onclick=()=>{void task('tw-course-status',async()=>{
  if(bundle!==state||bundleBusy)return;
  const reason=value('tw-encounter-reason');if(reason.length<8)throw Error('Enter a short reason for the correction.');
  const records=[];
  for(const [block,{row,original}] of rows){
   const changes={};
   for(const el of block.querySelectorAll('[data-bundle-field]')){
    const key=el.dataset.bundleField;
    if(el.value===original.get(key))continue;
    const info=bundleSchema[row.section].fields[key];
    changes[key]=el.value.trim()===''?null:['number','integer'].includes(info.type)?Number(el.value):el.value.trim();
   }
   if(Object.keys(changes).length)records.push({entry_id:row.id,expected_revision:row.revision,changes});
  }
  if(!records.length){resetBundle();return;}
  bundleBusy=true;editor.inert=true;
  try{
   await api('/api/trial/crf/subjects/'+sid+'/visits/'+visitId+'/edit',{method:'PUT',body:JSON.stringify({visit_revision:data.visit_revision,reason,records})});
   resetBundle();await loadClinicalCourse();notify('tw-course-status','Encounter corrections saved.');
  }finally{bundleBusy=false;editor.inert=false;}
 });};
 editor.classList.remove('hide');editor.scrollIntoView({block:'start'});
}

function clinicalReadableSource(value,depth=0){
 if(value===null||value===undefined||value==='')return 'Not documented';
 if(typeof value==='string'){
  const raw=value.trim();
  if((raw.startsWith('{')&&raw.endsWith('}'))||(raw.startsWith('[')&&raw.endsWith(']'))){
   try{const parsed=JSON.parse(raw);if(parsed&&typeof parsed==='object')
     return clinicalReadableSource(parsed,depth+1);}catch(_ignored){}
  }
  return value;
 }
 if(Array.isArray(value))return value.map(x=>clinicalReadableSource(x,depth+1)).join('; ');
 if(typeof value==='object'){
  if(depth>=4)return 'Additional structured source details retained in the audited entry';
  return Object.entries(value).filter(([key])=>!key.startsWith('_')).map(([key,v])=>
   key.replaceAll('_',' ')+': '+clinicalReadableSource(v,depth+1)).join(' · ');
 }
 return String(value);
}
/* Patient course: independent reads fail gracefully. Never treat a network
   failure as evidence that no clinical records exist. */
let clinicalCourseRequest=0;
const courseEntryIndex=new Map();
async function loadClinicalCourse(earlier=false){
 const target=$('tw-course-records'),status=$('tw-course-status');
 const sid=participantSubject,request=++clinicalCourseRequest;
 if(!sid){resetBundle();$('tw-course-actions').replaceChildren();target.textContent='Choose a participant above.';
  $('tw-course-more').classList.add('hide');return;}
 const history=earlier?target.innerHTML:'';
 if(!earlier)target.innerHTML='<p class="hint">Loading clinical records…</p>';
 status.classList.add('hide');
 const suffix=earlier&&timelineCursor?'?before_on='+encodeURIComponent(timelineCursor.before_on)+
  '&before_id='+timelineCursor.before_id:'';
 const roleNow=$('currentRole').textContent.trim();
 const [schemaResult,recordsResult]=await Promise.allSettled([
  crfSchemaForRole===roleNow&&currentCrfSchema?
   Promise.resolve({forms:currentCrfSchema}):api('/api/trial/crf/schema'),
  api('/api/trial/crf/subjects/'+sid+'/timeline'+suffix)
 ]);
 if(request!==clinicalCourseRequest||sid!==participantSubject)return;
 const actions=$('tw-course-actions');
 if(schemaResult.status==='fulfilled'){
  const schema=schemaResult.value;
  const groups=[
   ['Additional dated entries outside a visit',['E_followup','N_laboratory','D_adherence','M_medication'],false],
   ['Baseline & transplant',['C_baseline','P_transplant'],false],
   ['Infections, adverse events & outcomes',
    ['O_infection','G_cmv_event','H_adverse_event','I_clinical_outcome'],false]
  ];
  bundleSchema=schema.forms;
  actions.innerHTML=(schema.forms.Q_visit&&crfEditable.Q_visit.includes(roleNow)?
   '<button type="button" data-course-form="Q_visit">+ New clinical visit</button><div id="tw-visit-drafts" class="tw-course-group-actions"></div>':'')+groups.map(([label,keys,open])=>{
   const buttons=keys.filter(key=>schema.forms[key]).map(key=>
    '<button class="secondary" data-course-form="'+txt(key)+'">'+
      txt(schema.forms[key].title)+'</button>').join('');
   return buttons?'<details class="tw-course-group" '+(open?'open':'')+'>'+
    '<summary>'+txt(label)+'</summary><div class="tw-course-group-actions">'+buttons+
    '</div></details>':'';
  }).join('');
  void refreshVisitDrafts(sid);
 }else{
  actions.innerHTML='<div class="tw-course-warning">The clinical entry menu could not load. '+
    'Existing records may still be available. <button class="secondary" type="button" '+
    'data-course-retry>Retry</button></div>';
 }
 if(recordsResult.status==='rejected'){
  const message=recordsResult.reason?.message||'Unable to retrieve clinical history.';
  target.innerHTML=(earlier?history:'')+
   '<div class="tw-course-warning" role="alert"><strong>Clinical records could not be loaded.</strong>'+
   '<p>'+txt(message)+'</p><button type="button" data-course-retry>Retry clinical records</button></div>';
  if(!earlier)$('tw-course-more').classList.add('hide');
  show('tw-course-status','Clinical record fetch failed. This does not mean records are absent.',true);
  return;
 }
 const records=recordsResult.value;
 const entries=records.entries||[];
 if(!earlier)courseEntryIndex.clear();
 for(const row of entries)courseEntryIndex.set(row.id,row);
 const renderCard=row=>
  '<details class="study-card"><summary>'+txt(row.occurred_on)+
  ' · '+txt(row.title)+' · '+txt(row.review_status)+' · revision '+row.revision+
  '</summary><dl>'+Object.entries(row.payload||{}).filter(([k])=>!k.startsWith('_'))
    .map(([k,v])=>{
      const readable=clinicalReadableSource(v);
      return '<dt>'+txt(row.fields?.[k]?.label||k)+'</dt><dd>'+
       (readable.length>240?'<details><summary>Read source detail</summary><div class="tw-course-source">'+
          txt(readable)+'</div></details>':txt(readable))+'</dd>';
    })
    .join('')+'</dl>'+
   (crfEditable[row.section]?.includes($('currentRole').textContent.trim())?
    '<button class="secondary" type="button" data-course-edit="'+row.id+'">Edit this entry</button>':'')+
   '</details>';
 const all=Array.from(courseEntryIndex.values());
 const visits=all.filter(row=>row.section==='Q_visit');
 const visitIds=new Set(visits.map(row=>row.id));
 const role=$('currentRole').textContent.trim();
 const linkedForms=[['M_medication','Add medication / dose change'],['N_laboratory','Add labs / trough levels'],
  ['O_infection','Add infection'],['H_adverse_event','Add adverse event'],['I_clinical_outcome','Add graft / clinical outcome'],
  ['D_adherence','Add adherence / prophylaxis details'],['E_followup','Link scheduled protocol assessment']];
 const cards=visits.map(visit=>{
  const children=all.filter(row=>row.payload?.clinical_visit_id===visit.id||row.payload?._last_assessment_visit_id===visit.id);
  const buttons=linkedForms.filter(([section])=>crfEditable[section]?.includes(role)&&
    schemaResult.status==='fulfilled'&&schemaResult.value.forms[section]).map(([section,label])=>
    '<button type="button" class="secondary" data-visit-id="'+visit.id+'" data-visit-section="'+section+'">'+txt(label)+'</button>').join('');
  return '<section class="study-card" data-clinical-visit="'+visit.id+'"><h3>'+txt(visit.occurred_on)+' · '+txt(visit.payload.visit_type.replaceAll('_',' '))+
   ' · Visit #'+visit.id+'</h3>'+(visit.payload.clinical_context?'<p>'+txt(visit.payload.clinical_context)+'</p>':'')+(visit.payload._drug_issue_code?'<p>Tablet issue: '+txt(visit.payload._drug_issue_code)+'</p>':'')+renderCard(visit)+(crfEditable.Q_visit.includes(role)?'<button type="button" data-encounter-edit="'+visit.id+'">Edit encounter</button>':'')+'<details><summary>Add a missing record to this visit</summary><div class="tw-course-group-actions">'+buttons+'</div></details>'+
   (schemaResult.status==='fulfilled'&&schemaResult.value.forms.M_medication?'<details><summary>Medication reconciliation · previous documented regimen</summary><button type="button" class="secondary" data-med-reconcile="'+visit.id+'">Review recorded doses</button><div data-med-summary="'+visit.id+'"></div></details>':'')+
   children.map(renderCard).join('')+'</section>';
 }).join('');
 const unlinked=all.filter(row=>row.section!=='Q_visit'&&!visitIds.has(row.payload?.clinical_visit_id));
 const remainder=unlinked.length?'<h3>Other dated records / earlier visit not yet loaded</h3>'+unlinked.map(renderCard).join(''):'';
 target.innerHTML='<p class="hint">'+txt(records.note||'Dated, source-verified records')+'</p>'+
  (cards+remainder||'<p class="hint">No submitted clinical records for this participant.</p>');
 timelineCursor=records.next_cursor;
 $('tw-course-more').classList.toggle('hide',!timelineCursor);
 if(schemaResult.status==='rejected')
  show('tw-course-status','Clinical history loaded; entry menu unavailable. Select Retry to reload.',true);
}
$('tw-course-records').addEventListener('click',event=>{
 if(event.target.closest('[data-course-retry]'))
  void task('tw-course-status',()=>loadClinicalCourse());
 const encounter=event.target.closest('[data-encounter-edit]');
 if(encounter){void task('tw-course-status',()=>openEncounterCorrection(Number(encounter.dataset.encounterEdit)));return;}
 const reconcile=event.target.closest('[data-med-reconcile]');
 if(reconcile){
  const visit=courseEntryIndex.get(Number(reconcile.dataset.medReconcile));
  if(!visit||visit.subject_id!==participantSubject)return;
  const sid=participantSubject;
  const container=reconcile.parentElement.querySelector('[data-med-summary]');
  container.textContent='Loading documented regimens…';
  void (async()=>{
   try{
    const r=await api('/api/trial/crf/subjects/'+sid+'/visits/'+visit.id+'/medications');
    if(participantSubject!==sid||!container.isConnected)return;
    const rows=r.records||[];
    container.innerHTML='<p class="hint">'+txt(r.note)+'</p>'+
     (rows.length?'<div style="overflow-x:auto"><table><thead><tr><th>Medication</th><th>Recorded regimen</th><th>Effective date / status</th></tr></thead><tbody>'+
      rows.map(row=>{
       const d=row.payload;
       const name=d.drug==='other'?d.other_drug:d.drug?.replaceAll('_',' ');
       const dose=[['morning_dose','midday_dose','evening_dose'].some(k=>d[k]!==undefined)?['morning_dose','midday_dose','evening_dose'].map(k=>d[k]??'—').join(' / ')+' (AM/noon/PM)':d.dose_per_administration,d.dose_unit,d.frequency?.replaceAll('_',' '),d.timing_details].filter(x=>x!==undefined&&x!==null&&x!=='').join(' ');
       const status=[d.record_type,row.review_status,row.recorded_end_before_visit?'ended before visit':'',row.same_day_ambiguity?'multiple same-day records: confirm sequence':'',d.end_on?'end '+d.end_on:''].filter(Boolean).join(' · ');
       return '<tr><td>'+txt(name||'Unknown')+'</td><td>'+txt(dose||'Not documented')+'</td><td>'+txt(row.occurred_on+' · '+status)+'</td></tr>';
      }).join('')+'</tbody></table></div>':'<p>No recorded prescription, hold or stop through this date. Verify source; absence does not mean no medication.</p>')+
     '<p class="hint">If unchanged, edit this visit and mark reviewed, no change. If changed, add a medication record and document reconciliation. No doses are copied or prescribed automatically.</p>';
   }catch(e){if(participantSubject===sid&&container.isConnected)container.textContent='Could not load medication records: '+e.message;}
  })();return;
 }
 const add=event.target.closest('[data-visit-id][data-visit-section]');
 if(add){
  const visit=courseEntryIndex.get(Number(add.dataset.visitId)),section=add.dataset.visitSection;
  if(!visit||visit.section!=='Q_visit'||visit.subject_id!==participantSubject)return;
  void task('tw-course-status',async()=>{
   await tab('crf');if(activeTab!=='crf'||participantSubject!==visit.subject_id)return;
   await crfSaveDraft();
   $('tw-crf-section').value=section;crfRender();await populateCrfLinkedIdentifiers();await crfRestoreDraft();
   if(Object.keys(crfValues()).length&&Number($('twcrf-clinical_visit_id')?.value)!==visit.id)
    throw Error('An unfinished draft exists for this form. Complete it before adding another visit entry.');
   const link=$('twcrf-clinical_visit_id');
   if(!link)throw Error('Visit linkage unavailable');
   link.value=String(visit.id);
   if(!crfDraftRevision){
    $('tw-crf-date').value=visit.occurred_on;
    const primary={M_medication:'start_on',N_laboratory:'sample_on',O_infection:'onset_on',
      H_adverse_event:'onset_on',I_clinical_outcome:'outcome_on',D_adherence:'visit_on',E_followup:'actual_visit_on'}[section];
    const dateControl=$('twcrf-'+primary);if(dateControl)dateControl.value=visit.occurred_on;
    if(section==='E_followup'&&visit.payload.scheduled_month){
     $('twcrf-scheduled_month').value=visit.payload.scheduled_month;
    }
   }
   await loadCrfEntries();
   notify('tw-crf-status','Linked to clinical visit #'+visit.id+'. Verify actual source dates before submission.');
  });return;
 }
 const button=event.target.closest('[data-course-edit]');
 if(!button)return;
 const row=courseEntryIndex.get(Number(button.dataset.courseEdit));
 if(!row||row.subject_id!==participantSubject){error('tw-course-status',Error('Select the original patient and reload the record.'));return;}
 void task('tw-course-status',async()=>{
  await tab('crf');
  if(activeTab!=='crf')throw Error('Could not open clinical form');
  await openCrfEntryForEdit(row);
 });
});
$('tw-course-actions').addEventListener('click',event=>{
 if(event.target.closest('[data-course-retry]'))
  void task('tw-course-status',()=>loadClinicalCourse());
});

$('tw-course-actions').onclick=e=>{
 const draft=e.target.closest('[data-visit-draft]');if(draft){void task('tw-course-status',()=>openIntegratedVisit(draft.dataset.visitDraft));return;}
 const button=e.target.closest('[data-course-form]');if(!button)return;
 if(button.dataset.courseForm==='Q_visit'){void task('tw-course-status',()=>openIntegratedVisit());return;}
 void task('tw-course-status',async()=>{await tab('crf');if(activeTab!=='crf')return;
  $('tw-crf-section').value=button.dataset.courseForm;crfRender();await populateCrfLinkedIdentifiers();await crfRestoreDraft();await loadCrfEntries();});
};
$('tw-open-course').onclick=()=>{void tab('course');};
$('tw-course-refresh').onclick=()=>{void task('tw-course-status',()=>loadClinicalCourse());};
$('tw-course-more').onclick=()=>{void task('tw-course-status',()=>loadClinicalCourse(true));};
$('tw-enroll-randomize').onclick=()=>{void tab('randomization');};

/* Print only server-confirmed specimen codes and dispenses; do not fabricate a slip. */
const printSheet=document.createElement('article');
printSheet.id='tw-print-sheet';document.body.appendChild(printSheet);
function printStudySlip(title,fields,notice){
 printSheet.replaceChildren();
 const head=document.createElement('h1');head.textContent='NIMS, Hyderabad · ICMR CMV Trial';printSheet.appendChild(head);
 const subtitle=document.createElement('h2');subtitle.textContent=title;printSheet.appendChild(subtitle);
 for(const [label,text] of fields){
  const line=document.createElement('div');line.className='print-field';
  line.textContent=label+': '+String(text??'');printSheet.appendChild(line);
 }
 const footer=document.createElement('p');footer.className='print-warning';footer.textContent=notice;printSheet.appendChild(footer);
 window.print();
}
$('tw-pcr-print').onclick=()=>{
 try{
  requireProcedureSubject('pcr');
  const row=pcrRecords.find(x=>x.id===n('tw-pcr-print-id'));
  if(!row||row.attempt!==1)throw Error('Select an existing scheduled PCR specimen');
  const subject=studySubjects.find(x=>x.id===participantSubject);
  if(!subject?.study_code)throw Error('Study ID is required for a protocol requisition');
  printStudySlip('Clinical Microbiology · coded CMV PCR requisition',[
   ['Study ID',subject.study_code],['Unique specimen code',row.specimen_code],
   ['Protocol visit','Month '+row.scheduled_month],
   ['Target date',row.target_on],
   ['Current recorded status',row.status],
   ['Actual collection date/time','____________________________'],
   ['Collection staff signature','____________________________'],
   ['Laboratory accession number','____________________________'],
   ['Reported date / Microbiology signature','____________________________']
  ],'Seven scheduled study PCRs are linked to transplant date. Confirm the participant and source record before specimen collection. Printing is not specimen collection or a laboratory result.');
 }catch(e){error('tw-pcr-status',e)}
};
$('tw-mss-print').disabled=true;
$('tw-mss-print').onclick=()=>{
 try{
  requireProcedureSubject('drug');
  if(!lastIssuedSlip||!lastIssuedSlip.slip_code)throw Error('Issue study tablets before printing an issue receipt');
  printStudySlip('Main Sub Store · signed study-drug issue slip',[
   ['Study ID',lastIssuedSlip.study_code],['Unique Issue reference',lastIssuedSlip.slip_code],
   ['Signed prescription reference',lastIssuedSlip.prescription_ref],
   ['Study medication','Valganciclovir 450 mg tablets'],
   ['Quantity issued',lastIssuedSlip.quantity_issued],
   ['Batch / lot',lastIssuedSlip.lot_number],
   ['Batch expiry',lastIssuedSlip.expiry_on],
   ['Issue date',lastIssuedSlip.issued_on],
   ['Prescriber signature','____________________________'],
   ['Project drug custodian signature','____________________________'],
   ['Recipient signature / date','____________________________']
  ],'Valid only against the signed clinical prescription and allocated nominal arm; actual renal-adjusted dosing remains subject to signed clinical orders.');
 }catch(e){error('tw-drug-status',e)}
};

/* Single, accessible mobile navigation; existing sections retain their IDs. */
const mobileMenu=document.createElement('button');
mobileMenu.id='tw-mobile-menu';mobileMenu.type='button';
mobileMenu.setAttribute('aria-controls','tw-study-navigation');
mobileMenu.setAttribute('aria-expanded','false');
mobileMenu.textContent='Menu · Study sections';
menu.id='tw-study-navigation';
root.insertBefore(mobileMenu,menu);
mobileMenu.onclick=()=>{
 const open=root.classList.toggle('mobile-nav-open');
 mobileMenu.setAttribute('aria-expanded',String(open));
 mobileMenu.textContent=open?'Close study menu':'Menu · Study sections';
};
menu.addEventListener('click',event=>{
 if(!event.target.closest('button'))return;
 root.classList.remove('mobile-nav-open');
 mobileMenu.setAttribute('aria-expanded','false');
 mobileMenu.textContent='Menu · Study sections';
});

})();

// Defer cookie-session recovery until all workspace hooks have been installed.
void restoreSignedInSession();
