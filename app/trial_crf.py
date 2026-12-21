"""Audited, schema-checked CRF v3.0 sections C-L, with private server autosave."""
import secrets
import hashlib
import json
from datetime import date
from typing import Any, Literal
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import select, update, delete, and_, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from .main import AuthContext, current, db, audit, as_dict, now
from .trial_api import find_subject, role, DispenseIn, issue_drug, PHARMACISTS
from .trial_models import TrialCRFEntry, TrialCRFDraft, TrialCRFReview, PCRRecord, DrugDispense, TrialSubject
from .crf_schema import CRF_FORMS, CRF_VERSION, PROTOCOL_VERSION, validate_payload

router=APIRouter(prefix="/api/trial/crf",tags=["trial-crf-v3"])
FORM_EDITOR={
 "C_baseline":{"pi","consultant","scientist"},
 "D_adherence":{"pi","consultant","scientist","nurse","pharmacy"},
 "E_followup":{"pi","consultant","scientist","nurse","pg"},
 "F_unscheduled_pcr":{"pi","consultant","scientist","microbiology","technician"},
 "G_cmv_event":{"pi","consultant","scientist"},
 "H_adverse_event":{"pi","consultant","scientist","nurse"},
 "I_clinical_outcome":{"pi","consultant","scientist","nurse","pg"},
 "J_deviation":{"pi","consultant","scientist"},
 "K_resource_cost":{"pi","scientist","pharmacy"},
 "L_final_status":{"pi","consultant","scientist"},
 "M_medication":{"pi","consultant","scientist","nurse","pg"},
 "N_laboratory":{"pi","consultant","scientist","nurse","pg","microbiology","technician"},
 "O_infection":{"pi","consultant","scientist","nurse","pg"},
 "P_transplant":{"pi","consultant","scientist","nurse","pg"},
 "Q_visit":{"pi","consultant","scientist","nurse","pg"}
}
BLINDED_FORM_SECTIONS={"G_cmv_event","H_adverse_event","I_clinical_outcome","L_final_status"}
REVIEWERS={"pi","consultant","scientist","monitor"}

def allow_read(u,section):
    if section not in CRF_FORMS:raise HTTPException(404,"Unknown CRF form")
    if u.role not in FORM_EDITOR[section] and not ('pi' in FORM_EDITOR[section] and u.pi_authorized) and not (u.role=="monitor" and section in BLINDED_FORM_SECTIONS):
        raise HTTPException(403,"Section not available for this delegated role")

def allow_write(u,section):
    if section not in CRF_FORMS:raise HTTPException(404,"Unknown CRF form")
    role(u,FORM_EDITOR[section])

def visible_entry(row,review_status):
    return {"id":row.id,"subject_id":row.subject_id,"section":row.section,
        "occurrence_key":row.occurrence_key,"occurred_on":row.occurred_on,
        "payload":row.payload,"revision":row.revision,
        "created_by":row.created_by,"updated_by":row.updated_by,
        "review_status":review_status,"updated_at":row.updated_at}

def review_state(s,row):
    review=s.scalar(select(TrialCRFReview).where(
        TrialCRFReview.entry_id==row.id,
        TrialCRFReview.entry_revision==row.revision))
    return review.decision if review else "pending"

def validate_crf(section,payload,partial=False):
    try:return validate_payload(section,payload,partial=partial)
    except ValueError as err:raise HTTPException(422,str(err)) from err

def enforce_record_date(subject,event_on,section):
    if event_on>date.today():raise HTTPException(422,"Future event date prohibited")
    # Baseline might precede transplantation; subsequent follow-up cannot.
    if section not in {"C_baseline","M_medication","N_laboratory","P_transplant"} and subject.pcr_anchor_on and event_on<subject.pcr_anchor_on:
        raise HTTPException(422,"Clinical event cannot precede transplantation")

def enrich_from_sources(s,subject,section,payload):
    result=dict(payload)
    enforce_visit_link(s, subject, result)
    if section=="C_baseline":
        from .randomization import allocation_for, arm_for
        slot=allocation_for(s,subject.id)
        if not slot:
            if any(key in result for key in ("allocation_code","assigned_nominal_arm","randomization_on")):
                raise HTTPException(422,"No released allocation; manual treatment assignment prohibited")
            return result  # Baseline measurements can be captured before allocation.
        locked={"allocation_code":slot.allocation_code,
                "assigned_nominal_arm":arm_for(s,subject.id)+" mg OD",
                "randomization_on":slot.assigned_at.date().isoformat()}
        if any(key in result and result[key]!=value for key,value in locked.items()):
            raise HTTPException(422,"Manually supplied treatment allocation contradicts the locked randomized group")
        result.update(locked)  # Read-only randomized source of truth, never an editable arm.
    if section=="E_followup" and result.get("pcr_specimen_code"):
        specimen=s.scalar(select(PCRRecord).where(
            PCRRecord.subject_id==subject.id,
            PCRRecord.specimen_code==result["pcr_specimen_code"]))
        if not specimen or specimen.scheduled_month!=int(result["scheduled_month"]):
            raise HTTPException(422,"PCR specimen code does not match this subject and scheduled month")
        # The signed CRF E collection date must agree with the linked
        # laboratory ledger; never infer a collection date for a planned PCR.
        if result.get("pcr_sample_on"):
            if not specimen.collected_on:
                raise HTTPException(422,"Record and verify specimen collection in the PCR ledger before linking its sample date")
            if result["pcr_sample_on"]!=specimen.collected_on.isoformat():
                raise HTTPException(422,"CRF PCR sample date conflicts with the source specimen collection date")
        result["_verified_pcr_reference"]={
            "specimen_code":specimen.specimen_code,
            "result_status":specimen.status,
            "collected_on":specimen.collected_on.isoformat() if specimen.collected_on else None,
            "reported_on":specimen.reported_on.isoformat() if specimen.reported_on else None,
            "lab_accession":specimen.lab_accession,
            "result_kind":specimen.result_kind if specimen.status=="verified" else None,
            "quantitative_iu_ml":specimen.quantitative_iu_ml if specimen.status=="verified" else None
        }
    if section=="D_adherence" and result.get("dispensing_slip_code"):
        slip=s.scalar(select(DrugDispense).where(
            DrugDispense.subject_id==subject.id,
            DrugDispense.slip_code==result["dispensing_slip_code"]))
        if not slip:
            raise HTTPException(422,"Study drug issue reference not issued for this study subject")
        result["_verified_mss_issue"]={"slip_code":slip.slip_code,
            "quantity_issued":slip.quantity_issued,"issued_on":slip.issued_on.isoformat()}
    return result

def enforce_visit_link(s, subject, payload):
    visit_id = payload.get("clinical_visit_id")
    if visit_id is None:
        return
    visit = s.get(TrialCRFEntry, visit_id)
    if not visit or visit.subject_id != subject.id or visit.section != "Q_visit":
        raise HTTPException(422, "Clinical visit must belong to this participant")

def enforce_source_date(section,payload,event_on):
    primary={"M_medication":"start_on","N_laboratory":"sample_on","O_infection":"onset_on","Q_visit":"visit_on"}.get(section)
    if primary and payload.get(primary) and payload[primary]!=event_on.isoformat():
        raise HTTPException(422,"Timeline date must equal the source start/sample/onset date")

def occurrence_for(section,payload,requested=None):
    kind=CRF_FORMS[section]["repeat"]
    if kind=="single":return "MAIN"
    if kind=="month":
        month=payload.get("scheduled_month")
        if not month:raise HTTPException(422,"Choose the protocol visit month")
        return "M"+str(month).zfill(2)
    # Each event is independently numbered; no arbitrary user-supplied key
    # that could accidentally overwrite an earlier clinical event.
    if requested and requested.startswith("NEW"):return "EVENT-"+secrets.token_hex(8)
    return "EVENT-"+secrets.token_hex(8)

@router.get("/schema")
def crf_schema(u:AuthContext=Depends(current)):
    # Never render treatment-arm fields as editable CRF inputs.
    permitted={k:dict(v,fields=dict(v["fields"])) for k,v in CRF_FORMS.items()
              if u.role in FORM_EDITOR[k] or ('pi' in FORM_EDITOR[k] and u.pi_authorized) or (u.role=="monitor" and k in BLINDED_FORM_SECTIONS)}
    if "C_baseline" in permitted:
        for key in ("allocation_code","assigned_nominal_arm","randomization_on"):
            permitted["C_baseline"]["fields"].pop(key,None)
    return {"crf_version":CRF_VERSION,"protocol_version":PROTOCOL_VERSION,
        "forms":permitted,"notice":"CRF v3.0 C–L with supplementary dated source-detail logs M–Q; no additional mandatory tests or treatment changes"}

@router.get("/subjects/{subject_id}/entries")
def list_forms(subject_id:int,section:str|None=None,
               u:AuthContext=Depends(current),s:Session=Depends(db)):
    subject=find_subject(s,subject_id)
    if section:allow_read(u,section)
    st=select(TrialCRFEntry).where(TrialCRFEntry.subject_id==subject.id)
    if section:st=st.where(TrialCRFEntry.section==section)
    rows=s.scalars(st.order_by(TrialCRFEntry.updated_at.desc()).limit(400)).all()
    return {"study_code":subject.study_code,
        "entries":[visible_entry(e,review_state(s,e)) for e in rows
                if u.role in FORM_EDITOR[e.section] or ('pi' in FORM_EDITOR[e.section] and u.pi_authorized) or
                   (u.role=="monitor" and e.section in BLINDED_FORM_SECTIONS)]}

@router.get("/patients/{patient_id}/context")
def patient_context(patient_id:str,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,{"pi","consultant","scientist","nurse","pg","pharmacy","monitor","microbiology","technician"})
    from .trial_api import eligible_patient, subject_view, screening_disposition, screening_version
    from .trial_models import TrialEligibility, TrialScreeningMeta
    from .randomization import read_allocation
    patient=eligible_patient(s,patient_id)
    subject=s.scalar(select(TrialSubject).where(TrialSubject.patient_id==patient.id))
    if not subject:return {"subject":None,"patient_id":patient.id,"transplant_on":patient.transplant_date}
    result={"subject":dict(subject_view(subject),screening_disposition=screening_disposition(subject,s.get(TrialEligibility,subject.id))),
            "patient_id":patient.id,"transplant_on":patient.transplant_date,
            "allocation":read_allocation(subject.id,u,s)}
    if u.role in {"pi","consultant","scientist"} or u.pi_authorized or u.workspace_full_access:
        meta=s.get(TrialScreeningMeta,subject.id)
        result["screening"]={"version":screening_version(subject,meta),"consent_on":subject.consent_on,"consent_version":subject.consent_version,
            "screening_note":subject.screening_note,"disposition_reason":subject.discontinuation_reason,"metadata":as_dict(meta) if meta else {}}
    return result

@router.get("/subjects/{subject_id}/timeline")
def clinical_timeline(subject_id:int,before_on:date|None=None,before_id:int|None=None,
                      u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,{"pi","consultant","scientist","nurse","pg","pharmacy","monitor","microbiology","technician"})
    subject=find_subject(s,subject_id)
    if (before_on is None)!=(before_id is None):raise HTTPException(422,"Both timeline cursor fields required")
    permitted=[key for key in CRF_FORMS if u.role in FORM_EDITOR[key] or
               ('pi' in FORM_EDITOR[key] and u.pi_authorized) or
               (u.role=="monitor" and key in BLINDED_FORM_SECTIONS)]
    query=select(TrialCRFEntry).where(TrialCRFEntry.subject_id==subject.id,
                                    TrialCRFEntry.section.in_(permitted))
    if before_on is not None:
        query=query.where(or_(TrialCRFEntry.occurred_on<before_on,and_(
            TrialCRFEntry.occurred_on==before_on,TrialCRFEntry.id<before_id)))
    rows=s.scalars(query.order_by(TrialCRFEntry.occurred_on.desc(),TrialCRFEntry.id.desc()).limit(101)).all()
    page=rows[:100]
    return {"study_code":subject.study_code,"entries":[dict(
        visible_entry(row,review_state(s,row)),title=CRF_FORMS[row.section]["title"],
        fields=CRF_FORMS[row.section]["fields"]) for row in page],
        "next_cursor": {"before_on":page[-1].occurred_on,"before_id":page[-1].id} if len(rows)>100 else None,
        "note":"Source records ordered by clinical date. Missing entries do not establish absence of an event or drug exposure."}

def medication_reconciliation_rows(rows, visit):
    """Latest documented prescription/hold/stop, never an inferred active order."""
    latest = {}
    for row in rows:
        data = row.payload
        if data.get("record_type") not in {"prescribed", "withheld", "discontinued"}:
            continue
        drug = data.get("drug")
        if not drug:
            continue
        key = (drug, " ".join(data.get("other_drug", "").casefold().split()) if drug == "other" else "")
        latest.setdefault(key, []).append(row)
    result = []
    for group in latest.values():
        # The query is date-descending. Preserve all candidates on the most
        # recent date: dates alone cannot establish same-day prescribing order.
        recent = [row for row in group if row.occurred_on == group[0].occurred_on]
        for row in recent:
            data = row.payload
            ended = bool(data.get("end_on") and data["end_on"] < visit.occurred_on.isoformat())
            result.append((row, ended, len(recent) > 1))
    return result

@router.get("/subjects/{subject_id}/visits/{visit_id}/medications")
def visit_medications(subject_id:int,visit_id:int,
                      u:AuthContext=Depends(current),s:Session=Depends(db)):
    allow_read(u,"Q_visit")
    allow_read(u,"M_medication")
    subject=find_subject(s,subject_id)
    visit=s.get(TrialCRFEntry,visit_id)
    if not visit or visit.subject_id!=subject.id or visit.section!="Q_visit":
        raise HTTPException(404,"Clinical visit not found for this participant")
    rows=s.scalars(select(TrialCRFEntry).where(
        TrialCRFEntry.subject_id==subject.id,
        TrialCRFEntry.section=="M_medication",
        TrialCRFEntry.occurred_on<=visit.occurred_on
    ).order_by(TrialCRFEntry.occurred_on.desc(),TrialCRFEntry.id.desc())).all()
    return {"visit_id":visit.id,"as_of":visit.occurred_on,
        "records":[dict(visible_entry(row,review_state(s,row)),
                        recorded_end_before_visit=ended,same_day_ambiguity=ambiguous)
                   for row,ended,ambiguous in medication_reconciliation_rows(rows,visit)],
        "note":"Latest documented prescription, hold or stop through this date. Same-day sequence and actual use require clinician reconciliation; no new order is created."}

@router.get("/subjects/{subject_id}/context")
def subject_context(subject_id:int,u:AuthContext=Depends(current),s:Session=Depends(db)):
    subject=find_subject(s,subject_id)
    return patient_context(subject.patient_id,u,s)

class CRFDraftInput(BaseModel):
    occurred_on:date
    payload:dict[str,Any]
    occurrence_key:str=Field(default="NEW",min_length=1,max_length=60)
    expected_revision:int|None=Field(default=None,ge=1)

def bundle_draft_key(key):
    return key=="BUNDLE" or key.startswith("V-")

@router.get("/subjects/{subject_id}/visit-drafts")
def list_visit_drafts(subject_id:int,u:AuthContext=Depends(current),s:Session=Depends(db)):
    allow_write(u,"Q_visit");subject=find_subject(s,subject_id)
    rows=s.scalars(select(TrialCRFDraft).where(
        TrialCRFDraft.user_id==u.user_id,TrialCRFDraft.subject_id==subject.id,
        TrialCRFDraft.section=="Q_visit").order_by(TrialCRFDraft.updated_at.desc())).all()
    return {"drafts":[{"occurrence_key":d.occurrence_key,"occurred_on":d.occurred_on,
        "revision":d.revision,"visit_type":d.payload.get("visit",{}).get("payload",{}).get("visit_type"),
        "updated_at":d.updated_at} for d in rows if bundle_draft_key(d.occurrence_key)]}

@router.get("/subjects/{subject_id}/drafts/{section}")
def get_draft(subject_id:int,section:str,occurrence_key:str="NEW",
              u:AuthContext=Depends(current),s:Session=Depends(db)):
    allow_write(u,section);subject=find_subject(s,subject_id)
    d=s.scalar(select(TrialCRFDraft).where(
        TrialCRFDraft.user_id==u.user_id,TrialCRFDraft.subject_id==subject.id,
        TrialCRFDraft.section==section,TrialCRFDraft.occurrence_key==occurrence_key))
    return {"draft":as_dict(d) if d else None}

@router.put("/subjects/{subject_id}/drafts/{section}")
def save_draft(subject_id:int,section:str,data:CRFDraftInput,
               u:AuthContext=Depends(current),s:Session=Depends(db)):
    allow_write(u,section);subject=find_subject(s,subject_id)
    enforce_record_date(subject,data.occurred_on,section)
    if section=="Q_visit" and bundle_draft_key(data.occurrence_key):
        try:bundle=VisitBundleDraftIn.model_validate(data.payload)
        except ValueError as err:raise HTTPException(422,"Invalid integrated visit draft") from err
        if data.occurrence_key!="BUNDLE" and data.occurrence_key!="V-"+bundle.request_id:
            raise HTTPException(422,"Draft key must match its visit request")
        if bundle.visit.section!="Q_visit" or bundle.visit.occurred_on!=data.occurred_on:
            raise HTTPException(422,"Draft visit date mismatch")
        for item in [bundle.visit,*bundle.details]:
            if item.section not in {"Q_visit","M_medication","N_laboratory","O_infection","D_adherence","E_followup","H_adverse_event","I_clinical_outcome"}:
                raise HTTPException(422,"Unsupported visit draft section")
            allow_write(u,item.section)
            if "clinical_visit_id" in item.payload:raise HTTPException(422,"Manual visit link prohibited")
            validate_crf(item.section,item.payload,partial=True)
            enforce_record_date(subject,item.occurred_on,item.section)
        if bundle.drug_issue:role(u,PHARMACISTS)
        checked=bundle.model_dump(mode="json",exclude_none=True)
    else:
        checked=validate_crf(section,data.payload,partial=True)
        enforce_visit_link(s,subject,checked)
        enforce_source_date(section,checked,data.occurred_on)
    if len(str(checked))>25000:raise HTTPException(413,"Draft too large")
    # Occurrence keys for draft forms: MAIN, M01 etc, or NEW for event work.
    if data.occurrence_key not in ("MAIN","NEW") and not (
        (section=="E_followup" and data.occurrence_key in {"M01","M02","M03","M04","M06","M09","M12"}) or
        (section=="Q_visit" and bundle_draft_key(data.occurrence_key))):
        raise HTTPException(422,"Invalid draft occurrence")
    d=s.scalar(select(TrialCRFDraft).where(TrialCRFDraft.user_id==u.user_id,
        TrialCRFDraft.subject_id==subject.id,TrialCRFDraft.section==section,
        TrialCRFDraft.occurrence_key==data.occurrence_key))
    if not d:
        if data.expected_revision is not None:raise HTTPException(409,"Draft deleted elsewhere")
        d=TrialCRFDraft(user_id=u.user_id,subject_id=subject.id,
           section=section,occurrence_key=data.occurrence_key,
           occurred_on=data.occurred_on,payload=checked)
        s.add(d)
        try:s.commit()
        except IntegrityError:s.rollback();raise HTTPException(409,"Draft concurrently created")
    else:
        if d.revision!=data.expected_revision:
            # A lost response to an identical visit draft save is safe to acknowledge.
            if section=="Q_visit" and bundle_draft_key(data.occurrence_key) and d.occurred_on==data.occurred_on and d.payload==checked:
                return {"id":d.id,"revision":d.revision,"updated_at":d.updated_at,
                    "is_draft":True,"not_part_of_verified_trial_data":True}
            raise HTTPException(409,"Draft revision conflict")
        changed=s.execute(update(TrialCRFDraft).where(
           TrialCRFDraft.id==d.id,TrialCRFDraft.revision==data.expected_revision)
           .values(occurred_on=data.occurred_on,payload=checked,
                   revision=TrialCRFDraft.revision+1,updated_at=now()))
        if changed.rowcount!=1:s.rollback();raise HTTPException(409,"Draft changed in another tab")
        s.commit();s.refresh(d)
    return {"id":d.id,"revision":d.revision,"updated_at":d.updated_at,
        "is_draft":True,"not_part_of_verified_trial_data":True}

@router.delete("/subjects/{subject_id}/drafts/{section}")
def remove_draft(subject_id:int,section:str,occurrence_key:str,
                 expected_revision:int,
                 u:AuthContext=Depends(current),s:Session=Depends(db)):
    allow_write(u,section);subject=find_subject(s,subject_id)
    changed=s.execute(delete(TrialCRFDraft).where(
      TrialCRFDraft.user_id==u.user_id,TrialCRFDraft.subject_id==subject.id,
      TrialCRFDraft.section==section,TrialCRFDraft.occurrence_key==occurrence_key,
      TrialCRFDraft.revision==expected_revision))
    if changed.rowcount!=1:s.rollback();raise HTTPException(409,"Draft was changed; reload")
    s.commit()
    return {"ok":True}

class CRFSubmitIn(BaseModel):
    section:str
    occurred_on:date
    payload:dict[str,Any]

@router.post("/subjects/{subject_id}/entries")
def submit_crf(subject_id:int,data:CRFSubmitIn,
               u:AuthContext=Depends(current),s:Session=Depends(db)):
    allow_write(u,data.section);subject=find_subject(s,subject_id)
    if not subject.enrolled_on:raise HTTPException(409,"Screening not enrolled")
    enforce_record_date(subject,data.occurred_on,data.section)
    checked=validate_crf(data.section,data.payload)
    enforce_source_date(data.section,checked,data.occurred_on)
    key=occurrence_for(data.section,checked)
    checked=enrich_from_sources(s,subject,data.section,checked)
    if len(str(checked))>25000:raise HTTPException(413,"Form exceeds allowed size")
    row=TrialCRFEntry(subject_id=subject.id,section=data.section,
         occurrence_key=key,occurred_on=data.occurred_on,payload=checked,
         created_by=u.user_id,updated_by=u.user_id)
    s.add(row)
    try:
        s.flush()
        audit(s,u,"crf_submit","trial_crf",str(row.id),subject.patient_id,None,
            as_dict(row),"CRF v3.0 submitted for independent review")
        s.commit()
    except IntegrityError:
        s.rollback();raise HTTPException(409,"This visit/section is already submitted; edit with reason")
    return {"entry_id":row.id,"revision":row.revision,"occurrence_key":key,
            "review_status":"pending"}

class VisitDetailIn(CRFSubmitIn):
    existing_entry_id:int|None=Field(default=None,ge=1)
    expected_revision:int|None=Field(default=None,ge=1)

class VisitBundleIn(BaseModel):
    request_id:str=Field(min_length=16,max_length=54,pattern=r"^[a-zA-Z0-9-]+$")
    visit:CRFSubmitIn
    details:list[VisitDetailIn]=Field(default_factory=list,max_length=40)
    drug_issue:DispenseIn|None=None

class DraftDispenseIn(BaseModel):
    authorization_id:int|None=Field(default=None,ge=1)
    lot_id:int|None=Field(default=None,ge=1)
    quantity_issued:int|None=Field(default=None,gt=0,le=10000)
    issued_on:date
    request_id:str|None=Field(default=None,min_length=16,max_length=64)

class VisitBundleDraftIn(VisitBundleIn):
    drug_issue:DraftDispenseIn|None=None

@router.post("/subjects/{subject_id}/visit-bundle")
def submit_visit_bundle(subject_id:int,data:VisitBundleIn,
                        u:AuthContext=Depends(current),s:Session=Depends(db)):
    """One atomic clinical encounter, retaining the existing structured CRF entries."""
    allow_write(u,"Q_visit")
    subject=find_subject(s,subject_id)
    if not subject.enrolled_on:raise HTTPException(409,"Screening not enrolled")
    if data.visit.section!="Q_visit":raise HTTPException(422,"Clinical visit required")
    permitted={"M_medication","N_laboratory","O_infection","D_adherence","E_followup","H_adverse_event","I_clinical_outcome"}
    # Enforce section-level permissions even when submitted together.
    for detail in data.details:
        if detail.section not in permitted:raise HTTPException(422,"Unsupported linked section")
        allow_write(u,detail.section)
        if "clinical_visit_id" in detail.payload:raise HTTPException(422,"Visit link is assigned by the server")
        if detail.existing_entry_id is not None and (detail.section!="D_adherence" or detail.expected_revision is None):
            raise HTTPException(422,"Existing entry updates are limited to revision-checked adherence episodes")
        if detail.existing_entry_id is None and detail.expected_revision is not None:
            raise HTTPException(422,"Revision supplied without an existing entry")
    # A scheduled assessment and its encounter must agree when both specify
    # a month. Unscheduled visits may still link an explicitly chosen assessment.
    month=data.visit.payload.get("scheduled_month")
    for detail in data.details:
        if detail.section=="E_followup" and month is not None and str(detail.payload.get("scheduled_month"))!=str(month):
            raise HTTPException(422,"Protocol follow-up month must match the clinical visit")
    # Serialize same-subject submissions on PostgreSQL; database uniqueness is the retry backstop.
    s.scalar(select(TrialSubject).where(TrialSubject.id==subject.id).with_for_update())
    key="VISIT-"+data.request_id
    existing=s.scalar(select(TrialCRFEntry).where(
        TrialCRFEntry.subject_id==subject.id,TrialCRFEntry.section=="Q_visit",
        TrialCRFEntry.occurrence_key==key))
    fingerprint=hashlib.sha256(json.dumps(data.model_dump(mode="json",exclude_none=True),sort_keys=True,separators=(",",":")).encode()).hexdigest()
    if existing:
        if existing.payload.get("_bundle_digest")!=fingerprint:
            raise HTTPException(409,"This visit has already been saved; edit the existing records")
        return {"entry_id":existing.id,"revision":existing.revision,"already_submitted":True}
    def add_record(item,occurrence,visit_id=None):
        enforce_record_date(subject,item.occurred_on,item.section)
        payload=dict(item.payload)
        if visit_id is not None:payload["clinical_visit_id"]=visit_id
        checked=validate_crf(item.section,payload)
        enforce_source_date(item.section,checked,item.occurred_on)
        source_key={"D_adherence":"visit_on","E_followup":"actual_visit_on","H_adverse_event":"onset_on","I_clinical_outcome":"outcome_on"}.get(item.section)
        if source_key and checked.get(source_key)!=item.occurred_on.isoformat():
            raise HTTPException(422,"Linked record date must match source date")
        if item.section=="D_adherence" and checked.get("episode_start_on"):
            previous=s.scalars(select(TrialCRFEntry).where(
                TrialCRFEntry.subject_id==subject.id,TrialCRFEntry.section=="D_adherence")).all()
            if any(row.payload.get("episode_start_on")==checked["episode_start_on"] and
                   row.payload.get("exposure_status")==checked.get("exposure_status") for row in previous):
                raise HTTPException(409,"An episode with this onset is already recorded; update the existing episode")
        checked=enrich_from_sources(s,subject,item.section,checked)
        if item.section=="Q_visit":checked["_bundle_digest"]=fingerprint
        if len(str(checked))>25000:raise HTTPException(413,"Form exceeds allowed size")
        row=TrialCRFEntry(subject_id=subject.id,section=item.section,
            occurrence_key=occurrence or occurrence_for(item.section,checked),
            occurred_on=item.occurred_on,payload=checked,created_by=u.user_id,updated_by=u.user_id)
        s.add(row)
        s.flush()
        audit(s,u,"crf_submit","trial_crf",str(row.id),subject.patient_id,None,
              as_dict(row),"Integrated clinical visit; source review pending")
        return row
    def update_episode(detail,visit):
        row=s.get(TrialCRFEntry,detail.existing_entry_id)
        if not row or row.subject_id!=subject.id or row.section!="D_adherence":
            raise HTTPException(422,"Existing adherence episode does not belong to this participant")
        if row.revision!=detail.expected_revision or row.payload.get("restart_status")!="ongoing":
            raise HTTPException(409,"Adherence episode changed; reload before updating")
        if visit.occurred_on.isoformat()<row.payload.get("last_assessed_on",row.occurred_on.isoformat()):
            raise HTTPException(422,"Cannot reassess an episode before its last assessment")
        if detail.occurred_on!=visit.occurred_on:
            raise HTTPException(422,"Reassessment date must match this visit")
        supplied=dict(detail.payload)
        if supplied.get("episode_start_on")!=row.payload.get("episode_start_on"):
            raise HTTPException(422,"Keep the original interruption onset when updating")
        if supplied.get("exposure_status")!=row.payload.get("exposure_status"):
            raise HTTPException(422,"Keep the original episode type when updating restart status")
        supplied["visit_on"]=row.payload["visit_on"]
        supplied["last_assessed_on"]=visit.occurred_on.isoformat()
        if row.payload.get("clinical_visit_id"):supplied["clinical_visit_id"]=row.payload["clinical_visit_id"]
        checked=enrich_from_sources(s,subject,row.section,validate_crf(row.section,supplied))
        checked["_last_assessment_visit_id"]=visit.id
        old=as_dict(row)
        changed=s.execute(update(TrialCRFEntry).where(TrialCRFEntry.id==row.id,
             TrialCRFEntry.revision==detail.expected_revision).values(payload=checked,
             updated_by=u.user_id,updated_at=now(),revision=TrialCRFEntry.revision+1))
        if changed.rowcount!=1:raise HTTPException(409,"Concurrent episode update")
        s.flush();s.refresh(row)
        audit(s,u,"crf_correct","trial_crf",str(row.id),subject.patient_id,
              old,as_dict(row),"Documented adherence reassessment at new clinical visit")
    try:
        visit=add_record(data.visit,key)
        for detail in data.details:
            if detail.existing_entry_id is not None:update_episode(detail,visit)
            else:add_record(detail,None,visit.id)
        if data.drug_issue:
            if data.drug_issue.issued_on!=visit.occurred_on:
                raise HTTPException(422,"Tablet issue date must match encounter date")
            issued=issue_drug(s,u,subject.id,data.drug_issue,visit.id)
            old_visit=as_dict(visit)
            visit.payload=dict(visit.payload,_drug_issue_code=issued["slip_code"])
            audit(s,u,"crf_link_issue","trial_crf",str(visit.id),subject.patient_id,
                  old_visit,as_dict(visit),"Canonical drug issue recorded in this encounter")
        s.commit()
    except IntegrityError:
        s.rollback()
        raise HTTPException(409,"Duplicate visit or protocol assessment; reload existing records")
    except Exception:
        s.rollback()
        raise
    return {"entry_id":visit.id,"revision":visit.revision,"review_status":"pending"}

@router.get("/subjects/{subject_id}/ongoing-adherence")
def ongoing_adherence(subject_id:int,as_of:date,u:AuthContext=Depends(current),s:Session=Depends(db)):
    allow_read(u,"D_adherence")
    subject=find_subject(s,subject_id)
    rows=s.scalars(select(TrialCRFEntry).where(TrialCRFEntry.subject_id==subject.id,
        TrialCRFEntry.section=="D_adherence",TrialCRFEntry.occurred_on<=as_of)
        .order_by(TrialCRFEntry.occurred_on.desc(),TrialCRFEntry.id.desc())).all()
    return {"records":[visible_entry(row,review_state(s,row)) for row in rows
        if row.payload.get("restart_status")=="ongoing" and row.payload.get("episode_start_on")
        and row.payload.get("last_assessed_on",row.occurred_on.isoformat())<=as_of.isoformat()]}

@router.get("/subjects/{subject_id}/events-as-of")
def events_as_of(subject_id:int,as_of:date,u:AuthContext=Depends(current),s:Session=Depends(db)):
    allow_read(u,"Q_visit");subject=find_subject(s,subject_id)
    sections=[]
    for section in ("O_infection","H_adverse_event"):
        try:allow_read(u,section)
        except HTTPException:continue
        sections.append(section)
    rows=s.scalars(select(TrialCRFEntry).where(TrialCRFEntry.subject_id==subject.id,
        TrialCRFEntry.section.in_(sections),TrialCRFEntry.occurred_on<=as_of)
        .order_by(TrialCRFEntry.occurred_on.desc(),TrialCRFEntry.id.desc())).all()
    return {"records":[visible_entry(r,review_state(s,r)) for r in rows
        if not r.payload.get("resolved_on") or r.payload["resolved_on"]>as_of.isoformat()],
        "note":"Previously recorded events without documented resolution by this date; confirm status at the visit."}

@router.get("/subjects/{subject_id}/medications-as-of")
def medications_as_of(subject_id:int,as_of:date,
                       u:AuthContext=Depends(current),s:Session=Depends(db)):
    allow_read(u,"Q_visit")
    allow_read(u,"M_medication")
    subject=find_subject(s,subject_id)
    rows=s.scalars(select(TrialCRFEntry).where(
        TrialCRFEntry.subject_id==subject.id,TrialCRFEntry.section=="M_medication",
        TrialCRFEntry.occurred_on<=as_of
    ).order_by(TrialCRFEntry.occurred_on.desc(),TrialCRFEntry.id.desc())).all()
    from types import SimpleNamespace
    return {"records":[dict(visible_entry(row,review_state(s,row)),
                       recorded_end_before_visit=ended,same_day_ambiguity=ambiguous)
                  for row,ended,ambiguous in medication_reconciliation_rows(rows,SimpleNamespace(occurred_on=as_of))],
            "note":"Previous documented regimen; verify actual use before confirming."}

class CRFEditIn(BaseModel):
    expected_revision:int=Field(ge=1)
    occurred_on:date
    payload:dict[str,Any]
    reason:str=Field(min_length=8,max_length=500)

@router.put("/entries/{entry_id}")
def edit_crf(entry_id:int,data:CRFEditIn,
             u:AuthContext=Depends(current),s:Session=Depends(db)):
    row=s.get(TrialCRFEntry,entry_id)
    if not row:raise HTTPException(404)
    result=correct_entry(s,u,row,data)
    s.commit()
    return result

def correct_entry(s,u,row,data):
    entry_id=row.id
    allow_write(u,row.section);subject=find_subject(s,row.subject_id)
    if row.revision!=data.expected_revision:raise HTTPException(409,"Revision conflict")
    # Corrections cannot detach records from their encounter or discard
    # immutable request provenance. A separate audited relink operation is needed.
    original_link=row.payload.get("clinical_visit_id")
    if original_link is not None and data.payload.get("clinical_visit_id", original_link)!=original_link:
        raise HTTPException(422,"Cannot change the original clinical encounter")
    payload=dict(data.payload)
    if original_link is not None:payload["clinical_visit_id"]=original_link
    checked=validate_crf(row.section,payload)
    enforce_source_date(row.section,checked,data.occurred_on)
    if occurrence_for(row.section,checked)!=row.occurrence_key and CRF_FORMS[row.section]["repeat"]!="event":
        raise HTTPException(422,"Cannot change a submitted visit month or form identity")
    enforce_record_date(subject,data.occurred_on,row.section)
    checked=enrich_from_sources(s,subject,row.section,checked)
    for key in ("_bundle_digest","_last_assessment_visit_id","_drug_issue_code"):
        if key in row.payload:checked[key]=row.payload[key]
    old=as_dict(row)
    changed=s.execute(update(TrialCRFEntry).where(
        TrialCRFEntry.id==entry_id,TrialCRFEntry.revision==data.expected_revision)
        .values(payload=checked,occurred_on=data.occurred_on,
                updated_by=u.user_id,updated_at=now(),
                revision=TrialCRFEntry.revision+1))
    if changed.rowcount!=1:s.rollback();raise HTTPException(409,"Concurrent edit; reload")
    s.flush();s.refresh(row)
    audit(s,u,"crf_correct","trial_crf",str(row.id),subject.patient_id,
          old,as_dict(row),data.reason)
    return {"entry_id":row.id,"revision":row.revision,"review_status":"pending"}

def visit_records(s,subject,visit_id):
    visit=s.get(TrialCRFEntry,visit_id)
    if not visit or visit.subject_id!=subject.id or visit.section!="Q_visit":
        raise HTTPException(404,"Clinical visit not found for this participant")
    related=s.scalars(select(TrialCRFEntry).where(
        TrialCRFEntry.subject_id==subject.id,
        TrialCRFEntry.section.in_(["M_medication","N_laboratory","D_adherence","O_infection",
            "H_adverse_event","I_clinical_outcome","E_followup"]))).all()
    return visit,[r for r in related if r.payload.get("clinical_visit_id")==visit.id]

@router.get("/subjects/{subject_id}/visits/{visit_id}/edit")
def get_visit_edit(subject_id:int,visit_id:int,u:AuthContext=Depends(current),s:Session=Depends(db)):
    allow_write(u,"Q_visit");subject=find_subject(s,subject_id)
    visit,related=visit_records(s,subject,visit_id)
    rows=[]
    for row in [visit,*related]:
        try:allow_write(u,row.section);allow_read(u,row.section)
        except HTTPException:continue
        rows.append(visible_entry(row,review_state(s,row)))
    return {"records":rows,"visit_revision":visit.revision}

class VisitRecordCorrection(BaseModel):
    entry_id:int=Field(ge=1)
    expected_revision:int=Field(ge=1)
    changes:dict[str,Any]

class VisitCorrection(BaseModel):
    visit_revision:int=Field(ge=1)
    reason:str=Field(min_length=8,max_length=500)
    records:list[VisitRecordCorrection]=Field(min_length=1,max_length=100)

@router.put("/subjects/{subject_id}/visits/{visit_id}/edit")
def correct_visit(subject_id:int,visit_id:int,data:VisitCorrection,
                  u:AuthContext=Depends(current),s:Session=Depends(db)):
    allow_write(u,"Q_visit");subject=find_subject(s,subject_id)
    s.scalar(select(TrialSubject).where(TrialSubject.id==subject.id).with_for_update())
    visit,related=visit_records(s,subject,visit_id)
    s.refresh(visit,with_for_update=True)
    if visit.revision!=data.visit_revision:raise HTTPException(409,"Visit changed; reload before editing")
    rows={r.id:r for r in [visit,*related]}
    if len({c.entry_id for c in data.records})!=len(data.records):
        raise HTTPException(422,"Duplicate correction record")
    primary={"Q_visit":"visit_on","M_medication":"start_on","N_laboratory":"sample_on",
        "O_infection":"onset_on","D_adherence":"visit_on","H_adverse_event":"onset_on",
        "I_clinical_outcome":"outcome_on","E_followup":"actual_visit_on"}
    try:
        results=[]
        for item in data.records:
            row=rows.get(item.entry_id)
            if not row:raise HTTPException(422,"Record is not linked to this encounter")
            allow_write(u,row.section);allow_read(u,row.section)
            fields=CRF_FORMS[row.section]["fields"]
            if set(item.changes)-set(fields) or "clinical_visit_id" in item.changes:
                raise HTTPException(422,"Invalid correction field")
            payload={k:v for k,v in row.payload.items() if k in fields}
            for key,value in item.changes.items():
                if value is None:payload.pop(key,None)
                else:payload[key]=value
            event_on=row.occurred_on
            if primary[row.section] in item.changes:
                try:event_on=date.fromisoformat(payload[primary[row.section]])
                except (ValueError,TypeError,KeyError):raise HTTPException(422,"Actual source date required")
            if row.section=="Q_visit" and "scheduled_month" in item.changes and payload.get("scheduled_month"):
                if any(r.section=="E_followup" and r.payload.get("scheduled_month")!=payload["scheduled_month"] for r in related):
                    raise HTTPException(422,"Scheduled visit month conflicts with its linked protocol assessment")
            results.append(correct_entry(s,u,row,CRFEditIn(expected_revision=item.expected_revision,
                occurred_on=event_on,payload=payload,reason=data.reason)))
        s.commit()
        return {"records":results,"entry_id":visit.id}
    except Exception:
        s.rollback()
        raise

class CRFReviewIn(BaseModel):
    expected_revision:int=Field(ge=1)
    decision:Literal["verified","needs_correction"]
    reason:str=Field(min_length=8,max_length=500)

@router.post("/entries/{entry_id}/review")
def review_crf(entry_id:int,data:CRFReviewIn,
               u:AuthContext=Depends(current),s:Session=Depends(db)):
    row=s.get(TrialCRFEntry,entry_id)
    if not row:raise HTTPException(404)
    allow_read(u,row.section);role(u,REVIEWERS)
    subject=find_subject(s,row.subject_id)
    if u.user_id in (row.created_by,row.updated_by) and not u.workspace_full_access:
        raise HTTPException(403,"Independent review required")
    if row.revision!=data.expected_revision:raise HTTPException(409,"Stale revision")
    if review_state(s,row)!="pending":raise HTTPException(409,"Revision already reviewed")
    rec=TrialCRFReview(entry_id=row.id,entry_revision=row.revision,
         decision=data.decision,reason=data.reason,reviewer_id=u.user_id)
    s.add(rec)
    audit(s,u,"crf_review","trial_crf",str(row.id),subject.patient_id,
          None,{"reviewed_revision":row.revision,"decision":data.decision},data.reason)
    try:s.commit()
    except IntegrityError:s.rollback();raise HTTPException(409,"Concurrent review")
    return {"entry_id":row.id,"review_status":data.decision}

@router.get("/review-queue")
def crf_review_queue(u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,REVIEWERS)
    rows=s.scalars(select(TrialCRFEntry).order_by(
         TrialCRFEntry.updated_at.desc()).limit(300)).all()
    return [visible_entry(e,review_state(s,e)) for e in rows
            if (u.role in FORM_EDITOR[e.section] or ('pi' in FORM_EDITOR[e.section] and u.pi_authorized) or
               (u.role=="monitor" and e.section in BLINDED_FORM_SECTIONS))
              and (u.workspace_full_access or u.user_id not in (e.created_by,e.updated_by))]

@router.get("/completeness")
def crf_completeness(u:AuthContext=Depends(current),s:Session=Depends(db)):
    rows=s.scalars(select(TrialCRFEntry).where(TrialCRFEntry.section=="E_followup")).all()
    slots={m:{"submitted":0,"verified":0,"needs_correction":0}
       for m in ("1","2","3","4","6","9","12")}
    for row in rows:
        m=row.payload.get("scheduled_month")
        if m not in slots:continue
        slots[m]["submitted"]+=1
        r=review_state(s,row)
        if r in slots[m]:slots[m][r]+=1
    return {"visit_completion":slots,
        "denominator_note":"Enrollment denominator must be read from trial overview and follow-up eligibility; does not infer missing PCR result"}

