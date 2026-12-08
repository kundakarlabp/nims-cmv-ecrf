"""Closed-loop CMV trial workflows, with synthetic-only defaults and audit events.

IMPORTANT: approved protocol, randomization allocation service, role scope,
validated eCRF, migration, backup/restore and institutional signoff remain
independent production gates. These endpoints do not prescribe or randomize.
"""
from calendar import monthrange
from datetime import date, datetime, timedelta
from typing import Literal, Any
import os
import json
import re
import secrets
import pyotp
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, model_validator, field_validator
from sqlalchemy import select, func, update, delete, text
from sqlalchemy.orm import Session
from sqlalchemy.exc import IntegrityError
from .main import (
    Patient, User, LoginSession, AuthContext, current, db, audit, as_dict, now, sha, PH, ROLES, patient_archived, active_patient_filter
)
from .trial_models import (
    TrialSubject, PCRRecord, DrugLot, DrugAuthorization, DrugDispense,
    DrugReturn, UserInvitation, LoginThrottle, UserTotp, StaffAccess, TrialEligibility, TrialScreeningMeta,
    RandomizationSlot, TrialCRFEntry, TrialCRFReview, TrialCRFDraft
)

router=APIRouter(prefix="/api/trial",tags=["trial-workflows"])
MONTHS=(1,2,3,4,6,9,12)
STUDY_ID_LIMIT=350
STUDY_ID_PATTERN=re.compile(r"NCMV([0-9]{3})")


def allocate_study_id(s:Session)->str:
    """Assign one permanent, sequential ID per *enrollment* (not screening).

    All approved enrollments on PostgreSQL share a transaction-scoped
    advisory lock. Reading the committed identifiers after obtaining it
    prevents simultaneous participants from receiving the same number.
    Existing IDs, including withdrawn subjects, are never recycled.
    """
    if s.get_bind().dialect.name=="postgresql":
        s.execute(text("SELECT pg_advisory_xact_lock(165978, 350)"))
    assigned=s.scalars(select(TrialSubject.study_code).where(
        TrialSubject.study_code.is_not(None))).all()
    ids=[int(m.group(1)) for code in assigned
         if (m:=STUDY_ID_PATTERN.fullmatch(code or ""))]
    next_number=max(ids,default=0)+1
    if next_number>STUDY_ID_LIMIT:
        raise HTTPException(409,"All 350 protocol Study IDs have been assigned")
    return f"NCMV{next_number:03d}"

SCREENERS={"pi","consultant","scientist"}
ENROLLERS={"pi"}
PCR_COLLECTORS={"pi","consultant","scientist","nurse","technician","microbiology"}
PCR_RESULT_ROLES={"microbiology","technician"}
PCR_REVIEWERS={"pi","consultant","scientist","monitor"}
PRESCRIBERS={"pi","consultant"}
PHARMACISTS={"pharmacy"}
MANAGERS={"pi","admin"}

def role(u, allowed):
    if getattr(u,'workspace_full_access',False):return
    if u.role not in allowed and not ('pi' in allowed and u.pi_authorized):
        raise HTTPException(403,"The account lacks permission for this task")

def eligible_patient(s, patient_id):
    p=s.get(Patient,patient_id)
    if not p or patient_archived(s,patient_id): raise HTTPException(404,"Registry record not found")
    # Defence in depth: no real registration via the new study module in staging.
    if os.getenv("CLINICAL_DATA_ENABLED","false").lower()!="true":
        if not (p.cr_number.upper().startswith("TEST-") and p.name.lower().startswith("synthetic")):
            raise HTTPException(403,"Synthetic-only staging. Patient information is prohibited.")
    return p

def find_subject(s, subject_id):
    subject=s.get(TrialSubject,subject_id)
    if not subject: raise HTTPException(404,"Study subject not found")
    eligible_patient(s,subject.patient_id)
    return subject

def active_subject(s, subject_id):
    subject=find_subject(s,subject_id)
    if subject.status!="enrolled":
        raise HTTPException(409,"Only active enrolled subjects can have new study procedures")
    return subject

def code_for(subject, section, suffix):
    return f"{subject.study_code}-{section}-{suffix}"

def month_date(start, m):
    year=start.year+(start.month-1+m)//12
    month=(start.month-1+m)%12+1
    return date(year,month,min(start.day,monthrange(year,month)[1]))

def scoped_exception_criteria(subject, review, transplant_on, on):
    """Only unknown donor CMV IgG and documented prophylaxis/allocation timing can qualify."""
    if not review or not transplant_on:return set()
    baseline=review.baseline or {}
    exception=baseline.get("exception_review") or {}
    if not exception.get("staff_recommend_inclusion"):return set()
    incl,excl=review.inclusion,review.exclusion
    if (baseline.get("requires_source_reverification")
        or set(incl)!=set(INCLUSION_ITEMS) or set(excl)!=set(EXCLUSION_ITEMS)
        or any(v is not False for v in excl.values())
        or any(type(v) is not bool for v in incl.values())
        or subject.recipient_cmv_igg!="positive"
        or subject.donor_cmv_igg not in {"unknown","positive"}
        or incl["donor_cmv_positive"]!=(subject.donor_cmv_igg=="positive")
        or not incl["recipient_cmv_positive"] or not incl["written_consent"]
        or not subject.consent_on or not subject.consent_version
        or subject.consent_on>on or review.reviewed_on>on):
        return set()
    failed={key for key,value in incl.items() if value is False}
    # An already-enrolled participant may need a new prospective allocation
    # timing decision even when the historical eligibility checklist passed.
    # Never rewrite that checklist or retroactively authorize enrollment.
    prospective_timing = (not failed and baseline.get("is_eligible") is True
        and exception.get("post_enrollment_timing_review") is True
        and subject.status=="enrolled" and subject.enrolled_on
        and subject.enrolled_on<=on and (on-transplant_on).days>10)
    if prospective_timing:
        failed={"vgcv_within_10_days"}
    if not failed or not failed<={"donor_cmv_positive","vgcv_within_10_days"}:
        return set()
    if (exception.get("recorded_donor_cmv_igg")!=subject.donor_cmv_igg
        or exception.get("recorded_recipient_cmv_igg")!=subject.recipient_cmv_igg
        or exception.get("transplant_on")!=transplant_on.isoformat()):
        return set()
    if "vgcv_within_10_days" in failed:
        first=exception.get("prophylaxis_first_dose_on")
        if first:
            try:first=date.fromisoformat(first)
            except (TypeError,ValueError):return set()
            # An already-enrolled participant may have started prophylaxis on time.
            # The separate prospective allocation timing approval never changes that fact.
            if first<transplant_on or first>on or (not prospective_timing and (first-transplant_on).days<=10):return set()
        elif exception.get("prophylaxis_not_started") is not True or (on-transplant_on).days<=10:
            return set()
    return failed


def approved_exception_criteria(subject,review,transplant_on,on):
    scope=scoped_exception_criteria(subject,review,transplant_on,on)
    if not scope:return set()
    exception=review.baseline.get("exception_review") or {}
    if (exception.get("status")!="pi_approved_scoped_exception"
        or exception.get("pi_decision")!="approve_scoped_exception"
        or not exception.get("pi_actor_id") or not exception.get("pi_reference")
        or exception.get("amendment_approval_attested") is not True
        or set(exception.get("approved_criteria") or [])!=scope):
        return set()
    try:
        approved=date.fromisoformat(exception["pi_approved_on"])
        through=date.fromisoformat(exception["valid_through"])
    except (KeyError,TypeError,ValueError):return set()
    return scope if approved<=on<=through else set()


def recorded_approved_exception(subject,review):
    if not review:return set()
    try:transplant=date.fromisoformat((review.baseline.get("exception_review") or {})["transplant_on"])
    except (KeyError,TypeError,ValueError):return set()
    from zoneinfo import ZoneInfo
    return approved_exception_criteria(subject,review,transplant,datetime.now(ZoneInfo("Asia/Kolkata")).date())


def screening_disposition(subject, review=None):
    """Recruitment decision distinct from lifecycle status and Study ID."""
    if subject.status != "screened":
        return subject.status
    baseline = review.baseline if review and isinstance(review.baseline, dict) else {}
    if baseline.get("requires_source_reverification"):
        return "pending_review"
    if baseline.get("is_eligible") is True:
        return "eligible_pending_enrollment"
    if recorded_approved_exception(subject,review):
        return "eligible_with_pi_exception"
    if baseline.get("is_eligible") is False:
        if review and pending_consent_only(review.inclusion,review.exclusion):
            return "eligible_pending_consent"
        exception=baseline.get("exception_review") or {}
        if exception.get("staff_recommend_inclusion") and exception.get("status") in {"pending_pi_review","requires_approved_protocol_amendment","pi_approved_scoped_exception","source_changed_re_review_required"}:
            return "ineligible_pending_amendment"
        return "ineligible"
    return "pending_review"


def pending_consent_only(inclusion,exclusion):
    return (set(inclusion)==set(INCLUSION_ITEMS) and set(exclusion)==set(EXCLUSION_ITEMS)
            and inclusion.get("written_consent") is False
            and all(v is True for k,v in inclusion.items() if k!="written_consent")
            and all(v is False for v in exclusion.values()))

def subject_view(subject):
    return {
      "id":subject.id,"screening_code":subject.screening_code,"study_code":subject.study_code,
      "status":subject.status,"screening_on":subject.screening_on,
      "enrolled_on":subject.enrolled_on,"pcr_anchor_on":subject.pcr_anchor_on,
      "days_to_enrollment":(subject.enrolled_on-subject.pcr_anchor_on).days if subject.enrolled_on and subject.pcr_anchor_on else None,
      "pcr_anchor_basis":subject.pcr_anchor_basis,"protocol_reference":subject.protocol_reference,
      "donor_type":subject.donor_type,"ratg_induction":subject.ratg_induction,
      # Preserve each source-verified result; unknown must not be silently
      # interpreted as negative or eligible during data entry.
      "donor_cmv_igg":subject.donor_cmv_igg,
      "recipient_cmv_igg":subject.recipient_cmv_igg,
      "d_plus_r_plus":(True if subject.donor_cmv_igg=="positive" and
        subject.recipient_cmv_igg=="positive" else False
        if subject.donor_cmv_igg=="negative" or subject.recipient_cmv_igg=="negative"
        else None),
      "consent_recorded":bool(subject.consent_on and subject.consent_version),
      "eligibility_attested":subject.eligibility_attested,
      "randomization_status":"SEE_RESTRICTED_ALLOCATION_MODULE",
    }

def pcr_view(row):
    return {
      "id":row.id,"specimen_code":row.specimen_code,"scheduled_month":row.scheduled_month,
      "attempt":row.attempt,"target_on":row.target_on,"status":row.status,
      "collected_on":row.collected_on,"reported_on":row.reported_on,
      "lab_accession":row.lab_accession,"assay_platform":row.assay_platform,
      "result_kind":row.result_kind,"quantitative_iu_ml":row.quantitative_iu_ml,
      "lower_limit_iu_ml":row.lower_limit_iu_ml,"qc_status":row.qc_status,
      "revision":row.revision,"verified_at":row.verified_at,
    }

class ScreeningIn(BaseModel):
    patient_id:str
    screening_on:date
    donor_cmv_igg:Literal["positive","negative","unknown"]="unknown"
    recipient_cmv_igg:Literal["positive","negative","unknown"]="unknown"
    donor_type:Literal["living","deceased","unknown"]="unknown"
    ratg_induction:bool|None=None
    consent_on:date|None=None
    consent_version:str|None=Field(default=None,max_length=60)
    eligibility_attested:bool=False
    screening_note:str|None=Field(default=None,max_length=1000)
    participant_initials:str|None=Field(default=None,max_length=20)
    age_at_transplant:int|None=Field(default=None,ge=0,le=120)
    sex_at_birth:Literal["female","male","other","not_recorded"]|None=None
    donor_relationship:Literal["living_related","living_unrelated","deceased"]|None=None
    pis_version:str|None=Field(default=None,max_length=80)
    consent_language:Literal["English","Telugu","Hindi"]|None=None
    consent_obtained_by:str|None=Field(default=None,max_length=150)
    signed_consent_source_ref:str|None=Field(default=None,max_length=120)

@router.post("/screening")
def screen(data:ScreeningIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,SCREENERS)
    s.scalar(select(Patient).where(Patient.id==data.patient_id).with_for_update())
    p=eligible_patient(s,data.patient_id)
    if data.screening_on>date.today():
        raise HTTPException(422,"Screening date cannot be in the future")
    if data.consent_on and data.consent_on>date.today():
        raise HTTPException(422,"Consent date cannot be in the future")
    if bool(data.consent_on)!=bool(data.consent_version):
        raise HTTPException(422,"Document signed consent date and version together")
    if data.donor_relationship:
        if data.donor_type=="unknown" or (data.donor_relationship=="deceased")!=(data.donor_type=="deceased"):
            raise HTTPException(422,"Donor relationship conflicts with living/deceased stratum")
    # CRF A metadata may be completed later; signed consent date/version,
    # checked eligibility and positive serostatus still gate enrollment.
    t=TrialSubject(patient_id=p.id,screening_on=data.screening_on,
        donor_cmv_igg=data.donor_cmv_igg,recipient_cmv_igg=data.recipient_cmv_igg,
        donor_type=data.donor_type,ratg_induction=data.ratg_induction,
        consent_on=data.consent_on,consent_version=data.consent_version,
        eligibility_attested=data.eligibility_attested,
        screening_note=data.screening_note,created_by=u.user_id)
    try:
        s.add(t);s.flush()
        t.screening_code=f"NCMV-S-{t.id:05d}"
        s.add(TrialScreeningMeta(
            subject_id=t.id,participant_initials=data.participant_initials,
            age_at_transplant=data.age_at_transplant,sex_at_birth=data.sex_at_birth,
            donor_relationship=data.donor_relationship,pis_version=data.pis_version,
            icf_version=data.consent_version,consent_language=data.consent_language,
            consent_obtained_by=data.consent_obtained_by,
            signed_consent_source_ref=data.signed_consent_source_ref))
        audit(s,u,"screen","trial_subject",str(t.id),p.id,None,
             subject_view(t),"Recorded screening; not enrollment or randomization")
        s.commit()
    except IntegrityError:
        s.rollback();raise HTTPException(409,"Subject already screened")
    return subject_view(t)


SCREENING_SOURCE_FIELDS=("screening_on","donor_cmv_igg","recipient_cmv_igg","donor_type",
                         "ratg_induction","consent_on","consent_version","screening_note")
SCREENING_META_FIELDS=("participant_initials","age_at_transplant","sex_at_birth","donor_relationship",
                       "pis_version","consent_language","consent_obtained_by","signed_consent_source_ref")

def screening_snapshot(t,meta):
    source=as_dict(t)
    details=as_dict(meta) if meta else {}
    return {"source":{k:source[k] for k in SCREENING_SOURCE_FIELDS},
            "metadata":{k:details.get(k) for k in SCREENING_META_FIELDS}}

def screening_version(t,meta):
    return sha(json.dumps(screening_snapshot(t,meta),sort_keys=True,separators=(",",":")))

class ScreeningUpdateIn(ScreeningIn):
    expected_version:str=Field(pattern=r"^[0-9a-f]{64}$")
    correction_reason:str=Field(min_length=5,max_length=500)

@router.put("/subjects/{subject_id}/screening")
def update_screening(subject_id:int,data:ScreeningUpdateIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,SCREENERS)
    t=s.scalar(select(TrialSubject).where(TrialSubject.id==subject_id).with_for_update())
    if not t:raise HTTPException(404,"Screening record not found")
    eligible_patient(s,t.patient_id)
    if t.patient_id!=data.patient_id or t.status!="screened" or t.study_code or t.enrolled_on:
        raise HTTPException(409,"Only the exact never-enrolled screening record may be edited")
    if data.screening_on>date.today() or (data.consent_on and data.consent_on>date.today()):
        raise HTTPException(422,"Screening and consent dates cannot be in the future")
    if bool(data.consent_on)!=bool(data.consent_version):
        raise HTTPException(422,"Document signed consent date and version together")
    if data.donor_relationship and (data.donor_type=="unknown" or
            (data.donor_relationship=="deceased")!=(data.donor_type=="deceased")):
        raise HTTPException(422,"Donor relationship conflicts with living/deceased stratum")
    meta=s.get(TrialScreeningMeta,t.id)
    if screening_version(t,meta)!=data.expected_version:
        raise HTTPException(409,"Screening changed since loading; reload and reconcile")
    old=screening_snapshot(t,meta)
    if not meta:
        meta=TrialScreeningMeta(subject_id=t.id);s.add(meta)
    for key in SCREENING_SOURCE_FIELDS:
        # Consent has its own post-eligibility step. Existing consent is never
        # cleared when staff subsequently correct unrelated screening fields.
        if key in {"consent_on","consent_version"} and key not in data.model_fields_set:
            continue
        setattr(t,key,getattr(data,key))
    for key in SCREENING_META_FIELDS:
        # Do not erase source-link metadata that was not supplied by the editor.
        if key in data.model_fields_set:
            setattr(meta,key,getattr(data,key))
    meta.icf_version=t.consent_version
    updated=screening_snapshot(t,meta)
    if updated==old:
        return dict(subject_view(t),screening_version=screening_version(t,meta))
    check=s.get(TrialEligibility,t.id)
    material=any(old["source"][k]!=updated["source"][k] for k in SCREENING_SOURCE_FIELDS if k!="screening_note")
    material=material or any(old["metadata"][k]!=updated["metadata"][k] for k in
                             ("age_at_transplant","sex_at_birth","donor_relationship"))
    if check and material:
        before=as_dict(check)
        baseline=dict(check.baseline)
        baseline["requires_source_reverification"]=True
        baseline["is_eligible"]=False
        if baseline.get("exception_review"):
            prior=dict(baseline["exception_review"])
            prior.update({"status":"source_changed_re_review_required","pi_decision":None,
                          "pi_actor_id":None,"pi_reviewed_at":None})
            baseline["exception_review"]=prior
        check.baseline=baseline;check.updated_at=now()
        audit(s,u,"eligibility_revalidation_required","trial_eligibility",str(t.id),t.patient_id,
              before,as_dict(check),"Screening correction requires a fresh signed eligibility review")
    audit(s,u,"screening_correction","trial_subject",str(t.id),t.patient_id,
          old,updated,data.correction_reason)
    s.commit()
    return dict(subject_view(t),screening_version=screening_version(t,meta),
                screening_disposition=screening_disposition(t,check))

class ScreeningSerostatusCorrectionIn(BaseModel):
    """Amend a documented screening serology, never silently change eligibility."""
    donor_cmv_igg:Literal["positive","negative","unknown"]|None=None
    recipient_cmv_igg:Literal["positive","negative","unknown"]|None=None
    source_reference:str=Field(min_length=3,max_length=120)
    correction_reason:str=Field(min_length=12,max_length=500)

@router.put("/subjects/{subject_id}/screening-serostatus")
def correct_screening_serostatus(subject_id:int,data:ScreeningSerostatusCorrectionIn,
    u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,{"pi","consultant"})
    t=s.scalar(select(TrialSubject).where(TrialSubject.id==subject_id).with_for_update())
    if not t:raise HTTPException(404,"Study subject not found")
    eligible_patient(s,t.patient_id)
    if t.status!="screened":
        raise HTTPException(409,"Screening serology cannot be corrected through this form after enrollment")
    before={"donor_cmv_igg":t.donor_cmv_igg,"recipient_cmv_igg":t.recipient_cmv_igg}
    donor=t.donor_cmv_igg if data.donor_cmv_igg is None else data.donor_cmv_igg
    recipient=t.recipient_cmv_igg if data.recipient_cmv_igg is None else data.recipient_cmv_igg
    after={"donor_cmv_igg":donor,"recipient_cmv_igg":recipient}
    if after==before:
        raise HTTPException(422,"No source-verified serostatus change was provided")
    t.donor_cmv_igg=donor;t.recipient_cmv_igg=recipient
    check=s.get(TrialEligibility,t.id)
    if check:
        previous=as_dict(check)
        baseline=dict(check.baseline)
        baseline["requires_source_reverification"]=True
        baseline["is_eligible"]=False
        if baseline.get("exception_review"):
            old_exception=dict(baseline["exception_review"])
            old_exception.update({"status":"source_changed_re_review_required",
                "pi_decision":None,"pi_actor_id":None,"pi_reviewed_at":None})
            baseline["exception_review"]=old_exception
        check.baseline=baseline
        check.updated_at=now()
        audit(s,u,"eligibility_revalidation_required","trial_eligibility",
            str(t.id),t.patient_id,previous,as_dict(check),
            "Serostatus correction requires a fresh signed eligibility review")
    audit(s,u,"screening_serostatus_correction","trial_subject",
        str(t.id),t.patient_id,before,after,
        "Source: "+data.source_reference+"; reason: "+data.correction_reason)
    s.commit()
    return {"subject_id":t.id,"serostatus":after,
            "eligibility_revalidation_required":bool(check)}

@router.get("/subjects/{subject_id}/restricted-screening")
def restricted_screening(subject_id:int,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,{"pi","consultant","scientist"})
    t=find_subject(s,subject_id)
    meta=s.get(TrialScreeningMeta,t.id)
    return {"screening_code":t.screening_code,"screening_version":screening_version(t,meta),
        "screening":{"consent_on":t.consent_on,"consent_version":t.consent_version,
                     "screening_note":t.screening_note,"disposition_reason":t.discontinuation_reason},
        "restricted":as_dict(meta) if meta else None,
        "scope":"Restricted source-link metadata; never show in monitoring or lab pharmacy views"}

@router.get("/subjects")
def subjects(q:str="",limit:int=50,before_id:int|None=None,u:AuthContext=Depends(current),s:Session=Depends(db)):
    limit=max(1,min(limit,200))
    # Join registry identity once so staff can find the same CR throughout the
    # workflow. Preserve strict-role masking outside the owner-managed workspace.
    restricted=u.role in {"microbiology","pharmacy","technician","monitor"} and not u.workspace_full_access
    statement=select(TrialSubject,Patient,TrialEligibility).join(Patient,Patient.id==TrialSubject.patient_id).outerjoin(TrialEligibility,TrialEligibility.subject_id==TrialSubject.id).where(active_patient_filter()).order_by(TrialSubject.id.desc())
    if before_id is not None:statement=statement.where(TrialSubject.id<before_id)
    if q.strip():
        term="%"+q.strip()+"%"
        normalized=re.fullmatch(r"NCMV-S-?(\d{1,9})",q.strip(),re.I)
        screening_term=f"NCMV-S-{int(normalized.group(1)):05d}" if normalized else None
        match=TrialSubject.study_code.ilike(term) | TrialSubject.screening_code.ilike(term)
        if screening_term: match=match | (TrialSubject.screening_code==screening_term)
        if not restricted:match=match | Patient.cr_number.ilike(term) | Patient.name.ilike(term)
        statement=statement.where(match)
    records=s.execute(statement.limit(limit)).all()
    return [dict(subject_view(t),patient_id=p.id,screening_disposition=screening_disposition(t,e),
                 cr_number=None if restricted else p.cr_number,
                 name=None if restricted else p.name) for t,p,e in records
            if (os.getenv("CLINICAL_DATA_ENABLED","false").lower()=="true" or eligible_patient(s,t.patient_id))]

@router.get("/subjects/{subject_id}")
def subject(subject_id:int,u:AuthContext=Depends(current),s:Session=Depends(db)):
    t=find_subject(s,subject_id)
    return dict(subject_view(t),screening_disposition=screening_disposition(t,s.get(TrialEligibility,t.id)))


# Exact inclusion/exclusion concepts transcribed from signed CRF v3.0
# (14 Aug 2026), checked against protocol v5.0.
INCLUSION_ITEMS={
 "age_ge_18":"Age >=18 years",
 "solitary_kidney":"Solitary kidney transplant at NIMS",
 "donor_cmv_positive":"Donor CMV IgG positive",
 "recipient_cmv_positive":"Recipient CMV IgG positive",
 "vgcv_within_10_days":"Valganciclovir can start <=10 days after transplant",
 "written_consent":"Written NIEC-approved informed consent",
 "anc_ge_1500":"ANC >=1500 per microlitre",
 "platelets_ge_50000":"Platelets >=50000 per microlitre",
 "hemoglobin_ge_7":"Hemoglobin >=7 g/dL",
 "clinically_stable":"Clinically stable for prophylaxis and 12-month follow-up"
}
EXCLUSION_ITEMS={
 "pre_randomization_cmv_treatment":"Pre-randomization CMV requiring treatment",
 "multi_organ_transplant":"Multi-organ transplant",
 "ongoing_dialysis":"Ongoing dialysis at randomization",
 "crcl_below_10":"Cockcroft-Gault CrCl <10 mL/min",
 "vgcv_hypersensitivity":"Valganciclovir/ganciclovir hypersensitivity",
 "blood_counts_below_threshold":"Blood counts below inclusion thresholds",
 "pregnancy_or_breastfeeding":"Pregnancy or breastfeeding",
 "severe_infection_or_instability":"Severe infection, instability or unsafe randomization",
 "conflicting_interventional_trial":"Conflicting interventional trial",
 "unable_to_complete_followup":"Unable/unwilling to complete follow-up"
}
class EligibilityReviewIn(BaseModel):
    inclusion:dict[str,bool]
    exclusion:dict[str,bool]
    age_years:int=Field(ge=0,le=120)
    anc_per_ul:float=Field(ge=0)
    platelets_per_ul:float=Field(ge=0)
    hemoglobin_g_dl:float=Field(ge=0,le=25)
    crcl_cg_ml_min:float=Field(ge=0)
    baseline_cbc_on:date
    reviewed_on:date
    signed_source_reference:str|None=Field(default=None,max_length=100)
    nephrology_unit:Literal["NP1","NP2","NP3"]|None=None
    review_notes:str|None=Field(default=None,max_length=1000)


# The signed review and the per-user working draft are different records.
# Reuse the existing private CRF draft table (no schema migration or new forms).
ELIGIBILITY_DRAFT_SECTION="B_eligibility_working"
ELIGIBILITY_DRAFT_FIELDS={
    "age_years","anc_per_ul","platelets_per_ul","hemoglobin_g_dl",
    "crcl_cg_ml_min","baseline_cbc_on","reviewed_on",
    "nephrology_unit","signed_source_reference","review_notes"
}
class EligibilityDraftIn(BaseModel):
    payload:dict[str,Any]
    expected_revision:int|None=Field(default=None,ge=1)

def _eligibility_draft(s:Session,u:AuthContext,subject_id:int):
    return s.scalar(select(TrialCRFDraft).where(
        TrialCRFDraft.user_id==u.user_id,
        TrialCRFDraft.subject_id==subject_id,
        TrialCRFDraft.section==ELIGIBILITY_DRAFT_SECTION,
        TrialCRFDraft.occurrence_key=="MAIN"))

@router.get("/subjects/{subject_id}/eligibility-draft")
def get_eligibility_draft(subject_id:int,u:AuthContext=Depends(current),
    s:Session=Depends(db)):
    role(u,{"pi","consultant","scientist"})
    find_subject(s,subject_id)
    draft=_eligibility_draft(s,u,subject_id)
    signed=s.get(TrialEligibility,subject_id)
    # A newer signed review supersedes any older per-user working copy.
    # Keep the old row for recovery/audit rather than displaying stale answers.
    if draft and signed and signed.updated_at>=draft.updated_at:draft=None
    return {"draft":{"payload":draft.payload,"revision":draft.revision,
             "updated_at":draft.updated_at} if draft else None,
            "status":"private_working_draft_not_signed_eligibility"}

@router.put("/subjects/{subject_id}/eligibility-draft")
def put_eligibility_draft(subject_id:int,data:EligibilityDraftIn,
    u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,{"pi","consultant","scientist"})
    subject=find_subject(s,subject_id)
    if subject.status!="screened":
        raise HTTPException(409,"Eligibility working draft is for screened participants only")
    payload=data.payload
    if set(payload)-{"inclusion","exclusion","fields"} or len(str(payload))>12000:
        raise HTTPException(422,"Invalid or oversized eligibility working draft")
    if not all(isinstance(payload.get(k,{}),dict) for k in ("inclusion","exclusion","fields")):
        raise HTTPException(422,"Eligibility draft groups must be objects")
    if set(payload.get("fields",{}))-ELIGIBILITY_DRAFT_FIELDS:
        raise HTTPException(422,"Unexpected eligibility draft field")
    for group in ("inclusion","exclusion"):
        if any(v not in ("","true","false") for v in payload.get(group,{}).values()):
            raise HTTPException(422,"Invalid eligibility draft answer")
    draft=_eligibility_draft(s,u,subject_id)
    if draft is None:
        if data.expected_revision is not None:
            raise HTTPException(409,"Eligibility draft changed or was deleted; reload")
        draft=TrialCRFDraft(user_id=u.user_id,subject_id=subject_id,
            section=ELIGIBILITY_DRAFT_SECTION,occurrence_key="MAIN",
            occurred_on=date.today(),payload=payload)
        s.add(draft)
        try:s.commit()
        except IntegrityError:s.rollback();raise HTTPException(409,"Eligibility draft concurrently created; reload")
    else:
        expected=data.expected_revision
        if draft.revision!=expected:
            signed=s.get(TrialEligibility,subject_id)
            # The browser was shown no working draft because the signed review
            # superseded it. Permit a new draft; never replace an active one.
            if expected is not None or not signed or signed.updated_at<draft.updated_at:
                raise HTTPException(409,"Eligibility draft changed in another session; reload")
            expected=draft.revision
        changed=s.execute(update(TrialCRFDraft).where(
            TrialCRFDraft.id==draft.id,TrialCRFDraft.revision==expected)
            .values(payload=payload,revision=TrialCRFDraft.revision+1,updated_at=now()))
        if changed.rowcount!=1:
            s.rollback();raise HTTPException(409,"Concurrent eligibility draft update")
        s.commit();s.refresh(draft)
    return {"revision":draft.revision,"saved":True,"not_a_signed_eligibility_review":True}

@router.delete("/subjects/{subject_id}/eligibility-draft")
def delete_eligibility_draft(subject_id:int,expected_revision:int=Query(ge=1),
    u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,{"pi","consultant","scientist"})
    find_subject(s,subject_id)
    result=s.execute(delete(TrialCRFDraft).where(
        TrialCRFDraft.user_id==u.user_id,
        TrialCRFDraft.subject_id==subject_id,
        TrialCRFDraft.section==ELIGIBILITY_DRAFT_SECTION,
        TrialCRFDraft.occurrence_key=="MAIN",
        TrialCRFDraft.revision==expected_revision))
    if result.rowcount!=1:
        s.rollback();raise HTTPException(409,"Eligibility draft changed; reload before deleting")
    s.commit()
    return {"ok":True}

@router.get("/eligibility-schema")
def eligibility_schema(u:AuthContext=Depends(current)):
    return {"version":"CRF 3.0 / Protocol 5.0, 14 August 2026",
        "inclusion":INCLUSION_ITEMS,"exclusion":EXCLUSION_ITEMS}

@router.get("/subjects/{subject_id}/eligibility")
def eligibility_detail(subject_id:int,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,{"pi","consultant","scientist","monitor"})
    t=find_subject(s,subject_id)
    row=s.get(TrialEligibility,t.id)
    p=s.get(Patient,t.patient_id)
    transplant=p.transplant_date if p else None
    from zoneinfo import ZoneInfo
    today=datetime.now(ZoneInfo("Asia/Kolkata")).date()
    active_scope=approved_exception_criteria(t,row,transplant,today)
    enrollment_scope=approved_exception_criteria(t,row,transplant,t.enrolled_on) if t.enrolled_on and row and not (row.baseline.get("exception_review") or {}).get("post_enrollment_timing_review") else set()
    days=(today-transplant).days if transplant else None
    quick=False
    if row and transplant and days>=0 and not row.baseline.get("requires_source_reverification"):
        failed={k for k,v in row.inclusion.items() if v is not True}
        previous=row.baseline.get("exception_review") or {}
        valid_check=(set(row.inclusion)==set(INCLUSION_ITEMS) and set(row.exclusion)==set(EXCLUSION_ITEMS)
                     and all(type(v) is bool for v in row.inclusion.values())
                     and all(v is False for v in row.exclusion.values())
                     and row.reviewed_on<=today and t.recipient_cmv_igg=="positive"
                     and t.donor_cmv_igg in {"positive","unknown"}
                     and row.inclusion.get("written_consent") is True
                     and t.consent_on and t.consent_on<=today and t.consent_version)
        quick=bool(valid_check and (
            (t.status=="screened" and failed and failed<={"donor_cmv_positive","vgcv_within_10_days"})
            or (t.status=="enrolled" and days>10 and not failed and row.baseline.get("is_eligible") is True
                and (not previous or previous.get("post_enrollment_timing_review") is True)))
            and not s.scalar(select(RandomizationSlot.id).where(RandomizationSlot.subject_id==t.id).limit(1)))
    return {"eligibility":as_dict(row) if row else None,
            "active_exception_criteria":sorted(active_scope),
            "enrollment_exception_criteria":sorted(enrollment_scope),
            "post_transplant_days":days,"quick_exception_available":quick}

@router.put("/subjects/{subject_id}/eligibility")
def eligibility_review(subject_id:int,data:EligibilityReviewIn,
    u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,{"pi","consultant"})
    t=s.scalar(select(TrialSubject).where(TrialSubject.id==subject_id).with_for_update())
    if not t:raise HTTPException(404,"Screening record not found")
    eligible_patient(s,t.patient_id)
    if t.status!="screened":
        raise HTTPException(409,"Eligibility cannot be rewritten after enrollment")
    if set(data.inclusion)!=set(INCLUSION_ITEMS) or set(data.exclusion)!=set(EXCLUSION_ITEMS):
        raise HTTPException(422,"Complete every protocol inclusion and exclusion item")
    if any(type(v) is not bool for v in list(data.inclusion.values())+list(data.exclusion.values())):
        raise HTTPException(422,"Eligibility answers must be explicit yes/no")
    if data.reviewed_on<t.screening_on or data.reviewed_on>date.today():
        raise HTTPException(422,"Invalid eligibility review date")
    if data.baseline_cbc_on>data.reviewed_on:
        raise HTTPException(422,"CBC source date after eligibility review")
    p=eligible_patient(s,t.patient_id)
    if not p.transplant_date:raise HTTPException(422,"Transplant date must be verified in registry")
    incl=data.inclusion;excl=data.exclusion
    if incl["age_ge_18"]!=(data.age_years>=18):
        raise HTTPException(422,"Age answer conflicts with age at randomization")
    if incl["anc_ge_1500"]!=(data.anc_per_ul>=1500) or \
       incl["platelets_ge_50000"]!=(data.platelets_per_ul>=50000) or \
       incl["hemoglobin_ge_7"]!=(data.hemoglobin_g_dl>=7):
        raise HTTPException(422,"Blood-count eligibility answers conflict with measured source results")
    if excl["blood_counts_below_threshold"]!=(
        data.anc_per_ul<1500 or data.platelets_per_ul<50000 or data.hemoglobin_g_dl<7):
        raise HTTPException(422,"Blood-count exclusion conflicts with source results")
    if excl["crcl_below_10"]!=(data.crcl_cg_ml_min<10):
        raise HTTPException(422,"CrCl exclusion conflicts with Cockcroft-Gault result")
    if incl["donor_cmv_positive"]!=(t.donor_cmv_igg=="positive") or \
       incl["recipient_cmv_positive"]!=(t.recipient_cmv_igg=="positive"):
        raise HTTPException(422,"Serostatus checklist conflicts with laboratory serostatus")
    if incl["written_consent"]!=bool(t.consent_on and t.consent_version):
        raise HTTPException(422,"Consent checklist does not match recorded signed consent")
    eligible=all(incl.values()) and not any(excl.values())
    baseline={"age_years":data.age_years,"anc_per_ul":data.anc_per_ul,
       "platelets_per_ul":data.platelets_per_ul,"hemoglobin_g_dl":data.hemoglobin_g_dl,
       "crcl_cg_ml_min":data.crcl_cg_ml_min,"baseline_cbc_on":data.baseline_cbc_on.isoformat(),
       "is_eligible":eligible}
    if data.nephrology_unit:
        baseline["nephrology_unit"]=data.nephrology_unit
    if data.review_notes:
        baseline["review_notes"]=data.review_notes
    if data.signed_source_reference:
        baseline["signed_source_reference"]=data.signed_source_reference
    prior=s.get(TrialEligibility,t.id)
    # A repeat eligibility review does not silently delete a recorded request.
    # Keep original v5.0 answers separate; new reviews invalidate scoped approvals.
    if prior and prior.baseline.get("exception_review"):
        exception=dict(prior.baseline["exception_review"])
        if exception.get("status")=="pi_approved_scoped_exception":
            exception.update(status="source_changed_re_review_required",pi_decision=None,approved_criteria=[])
        baseline["exception_review"]=exception
    if prior:
        old=as_dict(prior)
        prior.inclusion=incl;prior.exclusion=excl;prior.baseline=baseline
        prior.reviewed_by=u.user_id;prior.reviewed_on=data.reviewed_on;prior.updated_at=now()
    else:
        old=None
        prior=TrialEligibility(subject_id=t.id,inclusion=incl,exclusion=excl,
            baseline=baseline,reviewed_by=u.user_id,reviewed_on=data.reviewed_on)
        s.add(prior)
    audit(s,u,"eligibility_review","trial_eligibility",str(t.id),t.patient_id,
        old,{"inclusion":incl,"exclusion":excl,"baseline":baseline,
             "reviewed_by":u.user_id,"reviewed_on":data.reviewed_on},
        "Protocol eligibility checklist confirmed by named account"+
        (": "+data.signed_source_reference if data.signed_source_reference else ""))
    s.commit()
    return {"subject_id":t.id,"eligible":eligible,
        "reviewed_by":u.user_id,"reviewed_on":data.reviewed_on,
        "pending_consent":pending_consent_only(incl,excl),
        "note":"Clinical criteria may be reviewed before consent; enrollment still requires signed consent."}


class PostEligibilityConsentIn(BaseModel):
    consent_on:date
    consent_version:str=Field(min_length=2,max_length=60)
    pis_version:str|None=Field(default=None,max_length=80)
    consent_language:Literal["English","Telugu","Hindi"]|None=None
    consent_obtained_by:str|None=Field(default=None,max_length=150)
    signed_consent_source_ref:str|None=Field(default=None,max_length=120)
    signed_consent_confirmed:Literal[True]


@router.post("/subjects/{subject_id}/consent")
def record_post_eligibility_consent(subject_id:int,data:PostEligibilityConsentIn,
    u:AuthContext=Depends(current),s:Session=Depends(db)):
    """Record actual signed consent after clinical eligibility, before enrollment.

    The pre-consent checklist is retained with an attributed review. Only the
    consent item is reconciled from the new signed source; no other inclusion,
    exclusion, timing exception or enrollment decision is modified.
    """
    role(u,SCREENERS)
    t=s.scalar(select(TrialSubject).where(TrialSubject.id==subject_id).with_for_update())
    if not t:raise HTTPException(404,"Screening record not found")
    eligible_patient(s,t.patient_id)
    if t.status!="screened" or t.study_code or t.enrolled_on:
        raise HTTPException(409,"Consent can be recorded only before enrollment")
    if t.consent_on or t.consent_version:
        raise HTTPException(409,"Signed consent is already recorded; use an audited correction if source information is wrong")
    today=date.today()
    if data.consent_on>today or data.consent_on<t.screening_on:
        raise HTTPException(422,"Consent date must be between recorded screening and today")
    check=s.get(TrialEligibility,t.id)
    if not check or check.reviewed_on>today or (check.baseline or {}).get("requires_source_reverification"):
        raise HTTPException(422,"Complete and save the current clinical eligibility review before consent")
    if (set(check.inclusion)!=set(INCLUSION_ITEMS) or set(check.exclusion)!=set(EXCLUSION_ITEMS)
        or check.inclusion.get("written_consent") is not False
        or any(type(v) is not bool for v in check.inclusion.values())
        or any(type(v) is not bool for v in check.exclusion.values())):
        raise HTTPException(422,"Reconcile the saved clinical checklist before recording consent")
    old_subject=subject_view(t)
    old_check=as_dict(check)
    t.consent_on=data.consent_on
    t.consent_version=data.consent_version
    meta=s.get(TrialScreeningMeta,t.id)
    if not meta:
        meta=TrialScreeningMeta(subject_id=t.id);s.add(meta)
    meta.icf_version=data.consent_version
    meta.pis_version=data.pis_version
    meta.consent_language=data.consent_language
    meta.consent_obtained_by=data.consent_obtained_by
    meta.signed_consent_source_ref=data.signed_consent_source_ref
    incl=dict(check.inclusion)
    incl["written_consent"]=True
    baseline=dict(check.baseline or {})
    baseline["is_eligible"]=all(incl.values()) and not any(check.exclusion.values())
    baseline["consent_reconciled_by"]=u.user_id
    baseline["consent_reconciled_at"]=now().isoformat()
    baseline["clinical_review_original_on"]=check.reviewed_on.isoformat()
    # Preserve original investigator clinical review attribution and date.
    check.inclusion=incl;check.baseline=baseline;check.updated_at=now()
    audit(s,u,"post_eligibility_consent","trial_subject",str(t.id),t.patient_id,
          old_subject,subject_view(t),"Signed ICF verified after clinical eligibility; no enrollment or allocation")
    audit(s,u,"eligibility_consent_reconciled","trial_eligibility",str(t.id),t.patient_id,
          old_check,as_dict(check),"Only consent criterion derived from attributed signed consent source")
    s.commit()
    return {"subject_id":t.id,"consent_recorded":True,
        "eligible":baseline["is_eligible"],"pending_consent":False,
        "screening_disposition":screening_disposition(t,check)}



class EligibilityExceptionRequestIn(BaseModel):
    """Collect a staff decision and source dates without changing approved v5.0 eligibility."""
    recommend_inclusion:bool
    prophylaxis_first_dose_on:date|None=None
    prophylaxis_not_started:bool=False
    source_reference:str=Field(min_length=3,max_length=120)
    reason:str=Field(min_length=12,max_length=1000)
    prior_regimen:str|None=Field(default=None,max_length=250)

@router.post("/subjects/{subject_id}/eligibility-exception-request")
def record_eligibility_exception_request(subject_id:int,data:EligibilityExceptionRequestIn,
    u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,{"pi","consultant","scientist"})
    t=s.scalar(select(TrialSubject).where(TrialSubject.id==subject_id).with_for_update())
    if not t:raise HTTPException(404,"Study subject not found")
    p=eligible_patient(s,t.patient_id)
    if t.status!="screened" or t.study_code or t.enrolled_on:
        raise HTTPException(409,"Only screened, never-enrolled subjects may be reviewed")
    signed_check=s.get(TrialEligibility,t.id)
    if not signed_check:
        raise HTTPException(422,"Save the factual signed eligibility checklist first")
    if signed_check.baseline.get("requires_source_reverification"):
        raise HTTPException(422,"Repeat the signed eligibility review after the latest source correction")
    if not p.transplant_date:raise HTTPException(422,"Verified transplant date is required")
    if data.recommend_inclusion and t.recipient_cmv_igg!="positive":
        raise HTTPException(422,"This proposal only considers recipient CMV IgG positive cases")
    if data.prophylaxis_not_started and data.prophylaxis_first_dose_on:
        raise HTTPException(422,"Choose first dose date or not yet started, not both")
    if data.prophylaxis_first_dose_on:
        if data.prophylaxis_first_dose_on<p.transplant_date:
            raise HTTPException(422,"Prophylaxis first dose cannot precede transplantation")
        if data.prophylaxis_first_dose_on>date.today():
            raise HTTPException(422,"First dose date cannot be in the future")
    old=as_dict(signed_check)
    baseline=dict(signed_check.baseline)
    baseline["exception_review"]={
        "staff_recommend_inclusion":data.recommend_inclusion,
        "staff_source_reference":data.source_reference,
        "staff_reason":data.reason,
        "staff_actor_id":u.user_id,
        "staff_recorded_at":now().isoformat(),
        "recorded_donor_cmv_igg":t.donor_cmv_igg,
        "recorded_recipient_cmv_igg":t.recipient_cmv_igg,
        "transplant_on":p.transplant_date.isoformat(),
        "prophylaxis_first_dose_on":(
            data.prophylaxis_first_dose_on.isoformat() if data.prophylaxis_first_dose_on else None),
        "prophylaxis_not_started":data.prophylaxis_not_started,
        "days_to_first_dose":(
            (data.prophylaxis_first_dose_on-p.transplant_date).days
            if data.prophylaxis_first_dose_on else None),
        "pre_randomization_regimen":data.prior_regimen,
        "pi_decision":None,
        "pi_actor_id":None,
        "pi_reviewed_at":None,
        "amendment_approval":None,
        "status":"requires_approved_protocol_amendment" if data.recommend_inclusion else "staff_does_not_recommend",
    }
    signed_check.baseline=baseline;signed_check.updated_at=now()
    audit(s,u,"eligibility_exception_request","trial_eligibility",str(t.id),t.patient_id,
        old,as_dict(signed_check),
        "Source-verified candidate review only; no eligibility or allocation override")
    s.commit()
    return {"subject_id":t.id,"decision_recorded":True,
            "status":baseline["exception_review"]["status"],
            "protocol_eligible":bool(baseline.get("is_eligible"))}

class EligibilityExceptionPIReviewIn(BaseModel):
    support_inclusion:bool
    amendment_approval_attested:bool=False
    valid_through:date|None=None
    supporting_reference:str=Field(min_length=3,max_length=120)
    review_reason:str=Field(min_length=12,max_length=1000)

@router.post("/subjects/{subject_id}/eligibility-exception-pi-review")
def review_eligibility_exception_pi(subject_id:int,data:EligibilityExceptionPIReviewIn,
    u:AuthContext=Depends(current),s:Session=Depends(db)):
    actor=s.get(User,u.user_id)
    if not actor or not actor.active or not (actor.pi_authorized or actor.role in {"scientist","study_coordinator"} or (actor.role=="pi" and not u.workspace_full_access)):
        raise HTTPException(403,"Only the named PI, project scientist or designated study coordinator can approve screening exceptions")
    t=s.scalar(select(TrialSubject).where(TrialSubject.id==subject_id).with_for_update())
    if not t:raise HTTPException(404,"Study subject not found")
    p=eligible_patient(s,t.patient_id)
    if t.status!="screened" or t.study_code or t.enrolled_on:
        raise HTTPException(409,"Cannot review screening exceptions after enrollment")
    check=s.get(TrialEligibility,t.id)
    if not check:raise HTTPException(422,"Signed eligibility checklist is missing")
    exception=dict(check.baseline.get("exception_review") or {})
    if not exception:
        raise HTTPException(422,"Staff exception recommendation has not been recorded")
    if exception.get("status")=="source_changed_re_review_required":
        raise HTTPException(422,"Source data changed; renew the staff recommendation and PI review")
    if data.support_inclusion and not exception["staff_recommend_inclusion"]:
        raise HTTPException(422,"Request staff to update their decision and source before PI endorsement")
    from zoneinfo import ZoneInfo
    today=datetime.now(ZoneInfo("Asia/Kolkata")).date()
    scope=set()
    if data.support_inclusion and data.amendment_approval_attested:
        scope=scoped_exception_criteria(t,check,p.transplant_date,today)
        if not scope:
            raise HTTPException(422,"Only unknown donor CMV IgG or documented delayed prophylaxis may be approved; all other criteria and signed consent must be met")
        if not data.valid_through or data.valid_through<today:
            raise HTTPException(422,"Record the latest permitted randomization date under the approved amendment")
    old=as_dict(check)
    exception.update({
        "pi_decision":"support_amendment_review" if data.support_inclusion else "decline",
        "pi_actor_id":u.user_id,
        "approval_actor_role":actor.role if actor.role in {"scientist","study_coordinator"} and not actor.pi_authorized else "pi",
        "pi_reviewed_at":now().isoformat(),
        "pi_reference":data.supporting_reference,
        "pi_reason":data.review_reason,
        "status":"requires_approved_protocol_amendment"
                  if data.support_inclusion else "pi_declined",
    })
    if scope:
        exception.update(status="pi_approved_scoped_exception",pi_decision="approve_scoped_exception",
                         approved_criteria=sorted(scope),amendment_approval_attested=True,
                         pi_approved_on=today.isoformat(),valid_through=data.valid_through.isoformat())
    else:
        exception.update(approved_criteria=[],amendment_approval_attested=False,valid_through=None)
    baseline=dict(check.baseline)
    baseline["exception_review"]=exception
    check.baseline=baseline;check.updated_at=now()
    audit(s,u,"eligibility_exception_pi_review","trial_eligibility",str(t.id),t.patient_id,
        old,as_dict(check),
        "Named PI/project scientist/coordinator scoped exception approval; factual checklist retained" if scope else
        "Exception review recorded; no exception allocation authorization")
    s.commit()
    return {"subject_id":t.id,"pi_review_recorded":True,
            "status":exception["status"],"protocol_eligible":bool(baseline.get("is_eligible")),
            "approved_exception_criteria":sorted(scope)}

class QuickExceptionApprovalIn(BaseModel):
    prophylaxis_first_dose_on:date|None=None
    prophylaxis_not_started:bool=False
    source_reference:str|None=Field(default=None,min_length=3,max_length=120)
    reason:str=Field(min_length=12,max_length=1000)
    amendment_reference:str|None=Field(default=None,min_length=3,max_length=120)
    amendment_approval_attested:Literal[True]
    prior_regimen:str|None=Field(default=None,max_length=250)

@router.post("/subjects/{subject_id}/quick-exception-approval")
def quick_exception_approval(subject_id:int,data:QuickExceptionApprovalIn,
    u:AuthContext=Depends(current),s:Session=Depends(db)):
    """One attributed decision, valid today only; no allocation or checklist rewrite."""
    from types import SimpleNamespace
    from zoneinfo import ZoneInfo
    actor=s.get(User,u.user_id)
    if not actor or not actor.active or not (actor.pi_authorized or actor.role in {"scientist","study_coordinator"} or (actor.role=="pi" and not u.workspace_full_access)):
        raise HTTPException(403,"Only the named PI, project scientist or coordinator may approve")
    t=s.scalar(select(TrialSubject).where(TrialSubject.id==subject_id).with_for_update())
    if not t:raise HTTPException(404,"Study subject not found")
    p=eligible_patient(s,t.patient_id)
    if t.status not in {"screened","enrolled"} or s.scalar(select(RandomizationSlot.id).where(RandomizationSlot.subject_id==t.id).limit(1)):
        raise HTTPException(409,"Only screened or enrolled, not-yet-randomized participants may be reviewed")
    check=s.get(TrialEligibility,t.id)
    if not check or not p.transplant_date:
        raise HTTPException(422,"Signed eligibility and verified transplant date required")
    today=datetime.now(ZoneInfo("Asia/Kolkata")).date()
    baseline=dict(check.baseline)
    previous=baseline.get("exception_review") or {}
    post_enrollment=t.status=="enrolled"
    if post_enrollment and (baseline.get("is_eligible") is not True
        or any(v is not True for v in check.inclusion.values())
        or (previous and previous.get("post_enrollment_timing_review") is not True)
        or not t.enrolled_on or not t.study_code or not t.confirmed_by):
        raise HTTPException(422,"Use investigator review for an existing enrollment exception or nonstandard checklist")
    if len(data.reason.strip())<12:
        raise HTTPException(422,"Enter the actual exception reason")
    if data.prophylaxis_not_started and data.prophylaxis_first_dose_on:
        raise HTTPException(422,"Choose not started or actual first-dose date, not both")
    first=data.prophylaxis_first_dose_on
    if first and not p.transplant_date<=first<=today:
        raise HTTPException(422,"Actual first-dose date must be between transplant and today")
    stamp=now().isoformat()
    # Reference the actual electronic decision, not a fictitious external document.
    # The named approver explicitly attests amendment coverage; external references
    # are retained when supplied but never inferred from this attestation.
    electronic_ref=f"eCRF exception {t.id} {stamp}"
    source_ref=data.source_reference or previous.get("external_clinical_source_reference")
    amendment_ref=data.amendment_reference or previous.get("external_amendment_reference")
    exception={
        "staff_recommend_inclusion":True,"staff_source_reference":source_ref or electronic_ref,
        "external_clinical_source_reference":source_ref,
        "external_amendment_reference":amendment_ref,
        "approval_evidence":"named_actor_attestation",
        "electronic_approval_reference":electronic_ref,
        "staff_reason":data.reason,"staff_actor_id":u.user_id,"staff_recorded_at":stamp,
        "recorded_donor_cmv_igg":t.donor_cmv_igg,"recorded_recipient_cmv_igg":t.recipient_cmv_igg,
        "transplant_on":p.transplant_date.isoformat(),
        "prophylaxis_first_dose_on":first.isoformat() if first else None,
        "prophylaxis_not_started":data.prophylaxis_not_started,
        "days_to_first_dose":(first-p.transplant_date).days if first else None,
        "pre_randomization_regimen":data.prior_regimen,
        "post_enrollment_timing_review":post_enrollment,
        "pi_decision":"approve_scoped_exception","pi_actor_id":u.user_id,
        "approval_actor_role":actor.role if actor.role in {"scientist","study_coordinator"} and not actor.pi_authorized else "pi",
        "pi_reviewed_at":stamp,"pi_reference":amendment_ref or electronic_ref,"pi_reason":data.reason,
        "status":"pi_approved_scoped_exception","amendment_approval_attested":True,
        "pi_approved_on":today.isoformat(),"valid_through":today.isoformat(),
    }
    baseline["exception_review"]=exception
    candidate=SimpleNamespace(baseline=baseline,inclusion=check.inclusion,exclusion=check.exclusion,reviewed_on=check.reviewed_on)
    scope=scoped_exception_criteria(t,candidate,p.transplant_date,today)
    if not scope or (post_enrollment and scope!={"vgcv_within_10_days"}):
        raise HTTPException(422,"Only documented timing or unknown donor exceptions qualify; all other criteria must be met")
    exception["approved_criteria"]=sorted(scope)
    old=as_dict(check)
    check.baseline=baseline;check.updated_at=now()
    audit(s,u,"eligibility_exception_quick_approval","trial_eligibility",str(t.id),t.patient_id,
        old,as_dict(check),"Current-day scoped approval; historical eligibility and enrollment retained; no allocation")
    s.commit()
    return {"subject_id":t.id,"status":exception["status"],"approved_exception_criteria":sorted(scope),"valid_through":today.isoformat()}

@router.get("/action-worklist")
def action_worklist(limit:int=Query(default=80,ge=1,le=200),
                    u:AuthContext=Depends(current),s:Session=Depends(db)):
    """Source-derived operational actions. Target dates are NOT approved visit windows.

    Never expose future assignments, treatment-arm balance or identifiers in
    these cards. Selecting an action does not automatically change trial data.
    """
    from zoneinfo import ZoneInfo
    from datetime import datetime
    from .trial_crf import FORM_EDITOR, BLINDED_FORM_SECTIONS
    today=datetime.now(ZoneInfo("Asia/Kolkata")).date()
    records=s.execute(select(TrialSubject,Patient).join(
        Patient,Patient.id==TrialSubject.patient_id)).all()
    subjects={t.id:(t,p) for t,p in records}
    eligibility={r.subject_id:r for r in s.scalars(select(TrialEligibility)).all()}
    assigned=set(s.scalars(select(RandomizationSlot.subject_id).where(
        RandomizationSlot.subject_id.is_not(None))).all())
    actions=[]
    def add(subject,patient,category,detail,route,priority=2,target_on=None):
        actions.append({
            "subject_id":subject.id,"patient_id":patient.id,
            "study_code":subject.study_code or subject.screening_code,
            "category":category,"detail":detail,"route":route,
            "priority":priority,
            "target_on":target_on.isoformat() if target_on else None,
        })
    for subject,patient in records:
        check=eligibility.get(subject.id)
        if subject.status=="screened":
            if check is None:
                add(subject,patient,"Eligibility pending","Complete and source-verify all inclusion and exclusion criteria","study",1)
            elif check.baseline.get("is_eligible") is True or recorded_approved_exception(subject,check):
                detail=("More than 10 days after transplantation: verify the actual dates; "
                        "do not backdate enrollment" if
                        patient.transplant_date and (today-patient.transplant_date).days>10 else
                        "Eligibility documented; investigator must verify enrollment and consent")
                add(subject,patient,"Enrollment pending",detail,"study",1)
            elif pending_consent_only(check.inclusion,check.exclusion) and not check.baseline.get("requires_source_reverification"):
                add(subject,patient,"Consent pending","Clinical screening criteria met; document consent and finalize eligibility before enrollment","study",1)
            elif screening_disposition(subject,check)=="ineligible_pending_amendment":
                add(subject,patient,"Amendment pending","Staff documented a screening discrepancy; retain actual source data. Allocation remains subject to the approved protocol.","study",2)
            else:
                add(subject,patient,"Eligibility not met",
                    "Saved source review is ineligible; inspect failed protocol criteria before any enrollment",
                    "study",2)
        elif subject.status=="enrolled" and subject.id not in assigned:
            add(subject,patient,"Randomization pending","Verify stratum and signed source before irreversible assignment","randomization",1)
    for specimen in s.scalars(select(PCRRecord).where(
        PCRRecord.attempt==1,PCRRecord.status!="verified",
        PCRRecord.target_on<=today+timedelta(days=7))).all():
        pair=subjects.get(specimen.subject_id)
        if not pair or pair[0].status!="enrolled":continue
        subject,patient=pair
        if specimen.status=="result_entered":
            category,detail="PCR verification","Reported result awaiting source review"
        elif specimen.status=="collected":
            category,detail="PCR result pending","Collected specimen awaiting laboratory result"
        elif specimen.status=="planned":
            category,detail="PCR target","Scheduled month "+str(specimen.scheduled_month)+" target; confirm approved collection window"
        else:
            continue
        if specimen.target_on<today:
            detail+="; target date passed (not a protocol-window breach determination)"
        add(subject,patient,category,detail,"pcr",1 if specimen.target_on<today else 2,specimen.target_on)
    crf_rows=s.scalars(select(TrialCRFEntry)).all()
    review_keys={(r.entry_id,r.entry_revision):r.decision for r in
        s.scalars(select(TrialCRFReview)).all()}
    for entry in crf_rows:
        pair=subjects.get(entry.subject_id)
        if not pair:continue
        subject,patient=pair
        if (not u.workspace_full_access and u.role not in FORM_EDITOR.get(entry.section,set())
            and not (u.role=="monitor" and entry.section in BLINDED_FORM_SECTIONS)
            and not (u.pi_authorized and "pi" in FORM_EDITOR.get(entry.section,set()))):
            continue
        state=review_keys.get((entry.id,entry.revision),"pending")
        if state in ("pending","needs_correction"):
            add(subject,patient,"eCRF "+("review" if state=="pending" else "correction"),
                entry.section+" · "+("awaiting source review" if state=="pending" else "requires corrected revision"),
                "crf",2)
        if entry.section=="H_adverse_event" and entry.payload.get("serious")=="yes" and entry.payload.get("iec_reported")!="yes":
            add(subject,patient,"SAE reporting check",
                "Submitted serious adverse event: confirm required reporting and source evidence",
                "crf",0)
    # Additional source-derived worklist checks. Never infer toxicity from an
    # absent test or declare a protocol deviation from a target date alone.
    from .clinical_insights import lab_trends
    def permitted(section):
        return (u.role in FORM_EDITOR.get(section,set()) or
                (u.pi_authorized and "pi" in FORM_EDITOR.get(section,set())))
    by_subject={}
    for entry in crf_rows:
        if entry.occurred_on<=today and permitted(entry.section):
            by_subject.setdefault(entry.subject_id,[]).append(entry)
    scheduled_targets=s.scalars(select(PCRRecord).where(
        PCRRecord.attempt==1,PCRRecord.target_on<=today)).all()
    for specimen in scheduled_targets:
        pair=subjects.get(specimen.subject_id)
        if not pair or pair[0].status!="enrolled" or not permitted("E_followup"):continue
        subject,patient=pair
        rows=by_subject.get(subject.id,[])
        if not any(e.section=="E_followup" and str(e.payload.get("scheduled_month"))==str(specimen.scheduled_month) for e in rows):
            add(subject,patient,"Follow-up documentation due",
                "Month "+str(specimen.scheduled_month)+" target reached; verify actual visit and existing records (not a protocol-window breach)",
                "course",2,specimen.target_on)
    for sid,rows in by_subject.items():
        pair=subjects.get(sid)
        if not pair or pair[0].status!="enrolled":continue
        subject,patient=pair
        for entry in rows:
            p=entry.payload
            if entry.section=="D_adherence" and p.get("restart_status")=="ongoing" and p.get("episode_start_on"):
                add(subject,patient,"Valganciclovir interruption",
                    "Ongoing documented interruption; review current status and update existing episode",
                    "course",1)
        pending={}
        for entry in sorted(rows,key=lambda e:(e.occurred_on,e.id)):
            if entry.section!="N_laboratory":continue
            p=entry.payload
            reference=p.get("source_reference")
            if not reference:continue
            pending[(entry.occurred_on,reference)]=entry
        for entry in pending.values():
            if entry.payload.get("result_status") in ("pending","partial"):
                add(subject,patient,"Investigation pending",
                    "Dated laboratory record has explicitly pending results; reconcile existing record",
                    "course",2,entry.occurred_on)
        trends=lab_trends(rows)
        thresholds={"anc_per_ul":1500,"platelets_per_ul":50000,"hemoglobin_g_dl":7}
        for metric,threshold in thresholds.items():
            series=trends[metric]
            points=series["points"]
            if not points:continue
            latest=points[-1]["on"]
            same_day=[p for p in points if p["on"]==latest]
            if any(p["value"]<threshold for p in same_day):
                detail=series["label"]+" below study screening reference threshold in latest dated result(s); verify current status and clinical significance"
                if len(same_day)>1:detail+="; same-day samples require reconciliation"
                add(subject,patient,"Laboratory safety review",detail,"course",1,date.fromisoformat(latest))
    rank={"SAE reporting check":0,"Valganciclovir interruption":1,"Laboratory safety review":1,
          "Eligibility pending":1,"Enrollment pending":1,
          "Randomization pending":1,"PCR verification":2,"PCR result pending":2,
          "PCR target":3,"eCRF correction":4,"eCRF review":5}
    actions.sort(key=lambda a:(a["priority"],rank.get(a["category"],6),
                               a["target_on"] or "9999-12-31",
                               a["study_code"] or ""))
    counts={}
    for item in actions:counts[item["category"]]=counts.get(item["category"],0)+1
    return {"as_of":today.isoformat(),"total":len(actions),"counts":counts,
            "actions":actions[:limit],
            "note":"Worklist derived from persisted records. PCR targets are not approved visit windows. Actions do not create approvals, allocations, orders or adjudicated endpoints."}


class EnrollmentIn(BaseModel):
    enrolled_on:date
    pcr_anchor_on:date
    pcr_anchor_basis:Literal["transplant_date"]
    protocol_reference:str=Field(default="Protocol v5.0, 14 Aug 2026",min_length=3,max_length=80)
    reviewed_eligibility_and_consent:bool
    approved_visit_anchor:bool

@router.post("/subjects/{subject_id}/enroll")
def enroll(subject_id:int,data:EnrollmentIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,ENROLLERS)
    # Serialize approval of the same screened participant. PostgreSQL holds
    # this lock until the Study ID and seven PCR orders commit together.
    t=s.scalar(select(TrialSubject).where(TrialSubject.id==subject_id).with_for_update())
    if not t: raise HTTPException(404,"Study subject not found")
    eligible_patient(s,t.patient_id)
    if t.status!="screened": raise HTTPException(409,"Enrollment already decided")
    signed_check=s.get(TrialEligibility,t.id)
    if not signed_check:
        raise HTTPException(422,"Eligibility review is missing. Review and save all 20 inclusion/exclusion items before enrollment.")
    unmet=[label for key,label in INCLUSION_ITEMS.items()
           if signed_check.inclusion.get(key) is not True]
    present=[label for key,label in EXCLUSION_ITEMS.items()
             if signed_check.exclusion.get(key) is not False]
    p=eligible_patient(s,t.patient_id)
    from zoneinfo import ZoneInfo
    today=datetime.now(ZoneInfo("Asia/Kolkata")).date()
    exception_scope=approved_exception_criteria(t,signed_check,p.transplant_date,today)
    if exception_scope and not approved_exception_criteria(t,signed_check,p.transplant_date,data.enrolled_on):
        raise HTTPException(422,"Enrollment date must be within the recorded PI exception approval period")
    if (unmet or present or signed_check.baseline.get("is_eligible") is not True) and not exception_scope:
        reasons=(["Inclusion not satisfied: "+", ".join(unmet)] if unmet else [])+(
            ["Exclusion present: "+", ".join(present)] if present else [])
        raise HTTPException(422,"Saved eligibility assessment is INELIGIBLE. "+
            ("; ".join(reasons) if reasons else "The recorded eligibility result requires source reconciliation.")+
            ". Review the signed source record; do not override eligibility to obtain an allocation.")
    if signed_check.baseline.get("requires_source_reverification"):
        raise HTTPException(422,"Screening serostatus was corrected. Repeat the signed eligibility review before enrollment.")
    if signed_check.reviewed_on>data.enrolled_on:
        raise HTTPException(422,"Enrollment date cannot precede the documented eligibility review date.")
    if not (t.consent_on and t.consent_version and
            (t.donor_cmv_igg=="positive" or "donor_cmv_positive" in exception_scope) and t.recipient_cmv_igg=="positive" and
            t.donor_type in {"living","deceased"} and
            t.ratg_induction is not None and data.reviewed_eligibility_and_consent and
            data.approved_visit_anchor):
        raise HTTPException(422,"Cannot enroll until eligibility, D+/R+, consent and scheduling are reviewed")
    if data.enrolled_on<t.consent_on:
        raise HTTPException(422,"Enrollment cannot precede informed consent")
    p=eligible_patient(s,t.patient_id)
    if not p.transplant_date or data.pcr_anchor_on!=p.transplant_date:
        raise HTTPException(422,"Per protocol v5.0, all seven CMV PCR targets are anchored to verified transplantation date")
    days=(data.enrolled_on-p.transplant_date).days
    if days<0:
        raise HTTPException(422,"Enrollment cannot precede transplantation")
    # Enrollment documentation is distinct from eligibility for prophylaxis
    # and from authorization to release an allocation. Preserve actual dates.
    # A late administrative enrollment never overrides the randomization gate.
    if data.enrolled_on>today or data.pcr_anchor_on>today:
        raise HTTPException(422,"Study milestone dates cannot be in the future")
    if p.study_id:
        raise HTTPException(409,"Registry already has a Study ID; reconcile before enrollment")
    new_code=allocate_study_id(s)
    t.study_code=new_code;t.enrolled_on=data.enrolled_on;t.status="enrolled"
    t.pcr_anchor_on=data.pcr_anchor_on;t.pcr_anchor_basis=data.pcr_anchor_basis
    t.protocol_reference=("PI-approved scoped exception: "+signed_check.baseline["exception_review"]["pi_reference"])[:80] if exception_scope else data.protocol_reference
    t.confirmed_by=u.user_id
    p.study_id=new_code
    for month in MONTHS:
        s.add(PCRRecord(subject_id=t.id,scheduled_month=month,attempt=1,
            specimen_code=code_for(t,"PCR",f"M{month:02d}-A01"),
            target_on=month_date(data.pcr_anchor_on,month),status="planned"))
    audit(s,u,"enroll","trial_subject",str(t.id),p.id,None,
          subject_view(t),"Enrollment approved; permanent Study ID and seven PCR codes generated; "
          f"actual transplant-to-enrollment interval {days} days; randomization remains separate"
          + ("; late enrollment timing flagged, no allocation authorization" if days>10 else "")
          + ("; PI-approved criteria: "+", ".join(sorted(exception_scope)) if exception_scope else ""))
    try:
        s.commit()
    except IntegrityError:
        s.rollback()
        raise HTTPException(409,"Study ID or scheduled PCR already exists; refresh this participant")
    return {"subject":subject_view(t),"study_id":new_code,"pcr_orders":len(MONTHS),
            "days_to_enrollment":days,"late_enrollment":days>10}

class ScreeningDecisionIn(BaseModel):
    reason:str=Field(min_length=5,max_length=500)
    confirmed:Literal[True]

@router.post("/subjects/{subject_id}/mark-ineligible")
def mark_ineligible(subject_id:int,data:ScreeningDecisionIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    """Document a confirmed screen failure even before the full checklist is available."""
    role(u,SCREENERS)
    t=s.scalar(select(TrialSubject).where(TrialSubject.id==subject_id).with_for_update())
    if not t:raise HTTPException(404,"Screening record not found")
    eligible_patient(s,t.patient_id)
    if t.status!="screened" or t.enrolled_on or t.study_code:
        raise HTTPException(409,"Only never-enrolled pending screening may be marked ineligible")
    check=s.get(TrialEligibility,t.id)
    if check and (check.baseline.get("is_eligible") is True or recorded_approved_exception(t,check) or pending_consent_only(check.inclusion,check.exclusion)) and not check.baseline.get("requires_source_reverification"):
        raise HTTPException(409,"Existing clinical eligibility assessment must be corrected by the investigator first")
    if s.scalar(select(RandomizationSlot.id).where(RandomizationSlot.subject_id==t.id).limit(1)):
        raise HTTPException(409,"Randomized records cannot be marked ineligible")
    old=as_dict(t)
    t.status="ineligible";t.discontinuation_reason=data.reason
    audit(s,u,"mark_ineligible","trial_subject",str(t.id),t.patient_id,old,as_dict(t),data.reason)
    s.commit()
    return dict(subject_view(t),screening_disposition="ineligible")

@router.post("/subjects/{subject_id}/reopen-screening")
def reopen_screening(subject_id:int,data:ScreeningDecisionIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,{"pi","consultant"})
    t=s.scalar(select(TrialSubject).where(TrialSubject.id==subject_id).with_for_update())
    if not t:raise HTTPException(404,"Screening record not found")
    eligible_patient(s,t.patient_id)
    if t.status!="ineligible" or t.enrolled_on or t.study_code:
        raise HTTPException(409,"Only a closed, never-enrolled screening may be reopened")
    old=as_dict(t);t.status="screened";t.discontinuation_reason=None
    check=s.get(TrialEligibility,t.id)
    if check:
        previous=as_dict(check)
        check.baseline=dict(check.baseline,is_eligible=False,requires_source_reverification=True)
        check.updated_at=now()
        audit(s,u,"eligibility_revalidation_required","trial_eligibility",str(t.id),t.patient_id,
              previous,as_dict(check),data.reason)
    audit(s,u,"reopen_screening","trial_subject",str(t.id),t.patient_id,old,as_dict(t),data.reason)
    s.commit()
    return dict(subject_view(t),screening_disposition="pending_review")

class ConsentDeclinedIn(BaseModel):
    confirmed:Literal[True]

@router.post("/subjects/{subject_id}/consent-declined")
def mark_consent_declined(subject_id:int,data:ConsentDeclinedIn,
                         u:AuthContext=Depends(current),s:Session=Depends(db)):
    """Retain attributed screening history without enrollment or allocation."""
    role(u,SCREENERS)
    t=s.scalar(select(TrialSubject).where(TrialSubject.id==subject_id).with_for_update())
    if not t:raise HTTPException(404,"Screening record not found")
    eligible_patient(s,t.patient_id)
    if t.status!="screened" or t.enrolled_on or t.study_code:
        raise HTTPException(409,"Only never-enrolled screening records may be closed for declined consent")
    if t.consent_on or t.consent_version:
        raise HTTPException(409,"Consent recorded; reconcile source first, do not overwrite signed consent")
    if s.scalar(select(RandomizationSlot.id).where(RandomizationSlot.subject_id==subject_id).limit(1)):
        raise HTTPException(409,"Randomized participants cannot be marked consent declined")
    old=subject_view(t)
    t.status="consent_declined"
    t.discontinuation_reason="Written informed consent declined"
    audit(s,u,"consent_declined","trial_subject",str(t.id),t.patient_id,old,subject_view(t),
          "Screened; written consent declined; enrollment and randomization prohibited")
    s.commit()
    return subject_view(t)


class DiscontinueIn(BaseModel):
    status:Literal["withdrawn","deceased","discontinued"]
    reason:str=Field(min_length=5,max_length=500)

@router.post("/subjects/{subject_id}/discontinue")
def discontinue(subject_id:int,data:DiscontinueIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,{"pi","consultant"})
    t=active_subject(s,subject_id)
    old=subject_view(t)
    t.status=data.status;t.discontinuation_reason=data.reason
    audit(s,u,"discontinue","trial_subject",str(t.id),t.patient_id,
          old,subject_view(t),data.reason)
    s.commit()
    return subject_view(t)

@router.get("/subjects/{subject_id}/pcr")
def pcr_list(subject_id:int,u:AuthContext=Depends(current),s:Session=Depends(db)):
    t=find_subject(s,subject_id)
    records=s.scalars(select(PCRRecord).where(PCRRecord.subject_id==t.id)
            .order_by(PCRRecord.scheduled_month,PCRRecord.attempt)).all()
    return {"study_code":t.study_code,"schedule_basis":t.pcr_anchor_basis,
        "pcr_records":[pcr_view(r) for r in records]}

@router.get("/pcr-worklist")
def pcr_worklist(u:AuthContext=Depends(current),s:Session=Depends(db)):
    rows=s.execute(select(PCRRecord,TrialSubject).join(TrialSubject,PCRRecord.subject_id==TrialSubject.id)
        .where(TrialSubject.status=="enrolled",PCRRecord.attempt==1)
        .order_by(PCRRecord.target_on).limit(4000)).all()
    today=date.today()
    return [{
        "study_code":subject.study_code,"specimen_code":pcr.specimen_code,
        "month":pcr.scheduled_month,"target_on":pcr.target_on,
        "status":pcr.status,"days_until":(pcr.target_on-today).days,
        "completion_verified":pcr.status=="verified"
    } for pcr,subject in rows]

class CollectionIn(BaseModel):
    collected_on:date
    lab_accession:str=Field(min_length=2,max_length=100)

@router.post("/pcr/{record_id}/collect")
def collect(record_id:int,data:CollectionIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,PCR_COLLECTORS)
    record=s.get(PCRRecord,record_id)
    if not record:raise HTTPException(404)
    active_subject(s,record.subject_id)
    if record.status!="planned":raise HTTPException(409,"Specimen already collected/processed")
    if data.collected_on>date.today():raise HTTPException(422,"Collection cannot occur in the future")
    old=pcr_view(record)
    record.collected_on=data.collected_on;record.lab_accession=data.lab_accession
    record.status="collected";record.updated_at=now();record.revision+=1
    audit(s,u,"collect","trial_pcr",str(record.id),find_subject(s,record.subject_id).patient_id,
          old,pcr_view(record),"Sample collected")
    try:s.commit()
    except IntegrityError:s.rollback();raise HTTPException(409,"Duplicate laboratory accession")
    return pcr_view(record)

class PCRResultIn(BaseModel):
    expected_revision:int=Field(ge=1)
    reported_on:date
    assay_platform:str=Field(min_length=2,max_length=120)
    result_kind:Literal["not_detected","quantified","detected_below_loq","invalid"]
    quantitative_iu_ml:float|None=Field(default=None,ge=0)
    lower_limit_iu_ml:float|None=Field(default=None,gt=0)
    qc_status:Literal["pass","fail"]
    correction_reason:str|None=Field(default=None,max_length=500)
    @model_validator(mode="after")
    def verify_pair(self):
        if self.result_kind=="quantified" and (self.quantitative_iu_ml is None or self.quantitative_iu_ml<=0):
            raise ValueError("Quantified PCR requires positive IU/mL")
        if self.result_kind!="quantified" and self.quantitative_iu_ml is not None:
            raise ValueError("A nonquantified result must not contain a fabricated IU/mL value")
        if self.result_kind=="invalid" and self.qc_status!="fail":
            raise ValueError("Invalid assay must have QC fail")
        if self.result_kind!="invalid" and self.qc_status!="pass":
            raise ValueError("Reportable assay must have QC pass")
        return self

@router.put("/pcr/{record_id}/result")
def report_pcr(record_id:int,data:PCRResultIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,PCR_RESULT_ROLES)
    r=s.get(PCRRecord,record_id)
    if not r:raise HTTPException(404)
    active_subject(s,r.subject_id)
    if r.status not in {"collected","result_entered","verified"}:
        raise HTTPException(409,"Collect a specimen before reporting")
    if data.expected_revision!=r.revision:
        raise HTTPException(409,"PCR revision conflict; reload")
    if data.reported_on<r.collected_on or data.reported_on>date.today():
        raise HTTPException(422,"Reporting date must follow sample collection")
    if r.status in {"result_entered","verified"} and not data.correction_reason:
        raise HTTPException(422,"Corrections require an attributed reason")
    old=pcr_view(r)
    # Conditional write protects concurrent edits on PostgreSQL/SQLite.
    changed=s.execute(update(PCRRecord).where(PCRRecord.id==r.id,
        PCRRecord.revision==data.expected_revision).values(
        reported_on=data.reported_on,assay_platform=data.assay_platform,
        result_kind=data.result_kind,quantitative_iu_ml=data.quantitative_iu_ml,
        lower_limit_iu_ml=data.lower_limit_iu_ml,qc_status=data.qc_status,
        result_entered_by=u.user_id,verified_by=None,verified_at=None,
        status="result_entered",revision=PCRRecord.revision+1,updated_at=now()))
    if changed.rowcount!=1:s.rollback();raise HTTPException(409,"Concurrent PCR edit")
    s.flush();s.refresh(r)
    audit(s,u,"pcr_result","trial_pcr",str(r.id),find_subject(s,r.subject_id).patient_id,
          old,pcr_view(r),data.correction_reason or "Initial lab result")
    s.commit()
    return pcr_view(r)

class RevisionIn(BaseModel):
    expected_revision:int=Field(ge=1)
    review_reason:str=Field(min_length=5,max_length=300)

@router.post("/pcr/{record_id}/verify")
def verify_pcr(record_id:int,data:RevisionIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,PCR_REVIEWERS)
    r=s.get(PCRRecord,record_id)
    if not r:raise HTTPException(404)
    find_subject(s,r.subject_id)
    if r.status!="result_entered":raise HTTPException(409,"Only submitted results may be verified")
    if r.result_entered_by==u.user_id and not u.workspace_full_access:raise HTTPException(403,"Independent reviewer required")
    if r.revision!=data.expected_revision:raise HTTPException(409,"PCR changed; reload")
    old=pcr_view(r)
    updated=s.execute(update(PCRRecord).where(PCRRecord.id==r.id,
        PCRRecord.revision==data.expected_revision,PCRRecord.status=="result_entered")
        .values(status="verified",verified_by=u.user_id,verified_at=now(),
                revision=PCRRecord.revision+1,updated_at=now()))
    if updated.rowcount!=1:s.rollback();raise HTTPException(409,"Concurrent PCR verification")
    s.flush();s.refresh(r)
    audit(s,u,"pcr_verify","trial_pcr",str(r.id),find_subject(s,r.subject_id).patient_id,
          old,pcr_view(r),data.review_reason)
    s.commit()
    return pcr_view(r)

class RepeatPCRIn(BaseModel):
    reason:str=Field(min_length=8,max_length=500)

@router.post("/pcr/{record_id}/repeat")
def repeat_pcr(record_id:int,data:RepeatPCRIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,{"pi","consultant","scientist","microbiology"})
    original=s.get(PCRRecord,record_id)
    if not original:raise HTTPException(404)
    t=active_subject(s,original.subject_id)
    attempts=s.scalar(select(func.max(PCRRecord.attempt)).where(
        PCRRecord.subject_id==t.id,PCRRecord.scheduled_month==original.scheduled_month)) or 1
    if attempts>=9:raise HTTPException(409,"Maximum repeat specimens reached; investigator review")
    r=PCRRecord(subject_id=t.id,scheduled_month=original.scheduled_month,
        attempt=attempts+1,target_on=original.target_on,status="planned",
        repeat_reason=data.reason,
        specimen_code=code_for(t,"PCR",f"M{original.scheduled_month:02d}-A{attempts+1:02d}"))
    s.add(r)
    try:
        s.flush()
        audit(s,u,"pcr_repeat","trial_pcr",str(r.id),t.patient_id,None,
              pcr_view(r),data.reason)
        s.commit()
    except IntegrityError:
        s.rollback();raise HTTPException(409,"Repeat created concurrently; reload")
    return pcr_view(r)

class LotIn(BaseModel):
    lot_number:str=Field(min_length=2,max_length=100)
    expiry_on:date
    received_on:date
    strength_mg:Literal[450]
    quantity_received:int=Field(gt=0,le=1000000)

@router.post("/pharmacy/lots")
def receive_lot(data:LotIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,PHARMACISTS)
    if data.expiry_on<data.received_on:raise HTTPException(422,"Batch expired on receipt")
    lot=DrugLot(lot_number=data.lot_number,expiry_on=data.expiry_on,
        received_on=data.received_on,strength_mg=data.strength_mg,
        quantity_received=data.quantity_received,quantity_on_hand=data.quantity_received,
        received_by=u.user_id)
    s.add(lot)
    try:
        s.flush()
        audit(s,u,"stock_receive","drug_lot",str(lot.id),None,None,
              as_dict(lot),"Original receipt; preserve source invoice")
        s.commit()
    except IntegrityError:
        s.rollback();raise HTTPException(409,"Duplicate lot+expiry")
    return {"lot_id":lot.id,"remaining":lot.quantity_on_hand}

@router.get("/pharmacy/lots")
def lots(u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,PHARMACISTS|{"pi","admin","monitor","scientist"})
    return [as_dict(x) for x in s.scalars(select(DrugLot).order_by(DrugLot.expiry_on)).all()]

class AuthorizationIn(BaseModel):
    prescription_ref:str=Field(min_length=3,max_length=100)
    signed_on:date
    allocation_reference:str=Field(min_length=3,max_length=100)
    renal_assessment_ref:str=Field(min_length=3,max_length=100)
    authorized_dose_instruction:str=Field(min_length=5,max_length=500)

@router.post("/subjects/{subject_id}/drug-authorization")
def authorise_drug(subject_id:int,data:AuthorizationIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,PRESCRIBERS)
    t=active_subject(s,subject_id)
    from .randomization import allocation_for, arm_for
    assigned=allocation_for(s,t.id)
    if assigned is None:
        raise HTTPException(409,"No concealed randomized allocation released; prescription not authorized")
    if data.allocation_reference!=assigned.allocation_code:
        raise HTTPException(422,"Signed prescription allocation code does not match locked randomization")
    arm_for(s,t.id)  # Decrypt and verify sealed allocation before authorizing drug.
    if data.signed_on>date.today() or (
        assigned.assigned_at and data.signed_on<assigned.assigned_at.date()):
        raise HTTPException(422,"Signed prescription must follow actual randomized allocation")
    d=DrugAuthorization(subject_id=t.id,prescription_ref=data.prescription_ref,
        signed_on=data.signed_on,allocation_reference=data.allocation_reference,
        renal_assessment_ref=data.renal_assessment_ref,
        authorized_dose_instruction=data.authorized_dose_instruction,
        authorization_by=u.user_id)
    s.add(d)
    try:
        s.flush()
        audit(s,u,"drug_authorize","trial_prescription",str(d.id),t.patient_id,
              None,as_dict(d),"Externally signed and clinically reviewed prescription reference")
        s.commit()
    except IntegrityError:
        s.rollback();raise HTTPException(409,"Duplicate prescription reference")
    return {"id":d.id,"study_code":t.study_code,"prescription_ref":d.prescription_ref,
            "note":"Not an electronic prescription; verify signed paper and concealed allocation externally"}

class DispenseIn(BaseModel):
    authorization_id:int
    lot_id:int
    quantity_issued:int=Field(gt=0,le=10000)
    issued_on:date

@router.post("/subjects/{subject_id}/dispense")
def dispense(subject_id:int,data:DispenseIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,PHARMACISTS)
    t=active_subject(s,subject_id)
    a=s.get(DrugAuthorization,data.authorization_id)
    if not a or a.subject_id!=t.id:raise HTTPException(422,"Approved prescription not linked to subject")
    from .randomization import allocation_for, arm_for
    assigned=allocation_for(s,t.id)
    if not assigned or a.allocation_reference!=assigned.allocation_code:
        raise HTTPException(409,"Dispensing blocked until sealed allocation and signed order reconcile")
    arm_for(s,t.id)  # Raise if independent encryption key or ciphertext is invalid.
    lot=s.get(DrugLot,data.lot_id)
    if not lot:raise HTTPException(404,"Study drug lot not found")
    if data.issued_on<a.signed_on or data.issued_on>date.today() or data.issued_on>lot.expiry_on:
        raise HTTPException(422,"Issue date conflicts with prescription or lot expiry")
    # Atomic stock decrement: two dispensers cannot both use the same remaining tablets.
    stock=s.execute(update(DrugLot).where(DrugLot.id==lot.id,
        DrugLot.quantity_on_hand>=data.quantity_issued)
        .values(quantity_on_hand=DrugLot.quantity_on_hand-data.quantity_issued))
    if stock.rowcount!=1:
        s.rollback();raise HTTPException(409,"Insufficient available stock")
    d=DrugDispense(subject_id=t.id,authorization_id=a.id,lot_id=lot.id,
        slip_code="UNASSIGNED-"+secrets.token_hex(12),quantity_issued=data.quantity_issued,
        issued_on=data.issued_on,issued_by=u.user_id)
    s.add(d);s.flush()
    d.slip_code=code_for(t,"MSS",f"{d.id:05d}")
    audit(s,u,"drug_dispense","trial_dispense",str(d.id),t.patient_id,None,
          as_dict(d),"Issue entered against approved signed paper prescription")
    s.commit()
    return {"slip_code":d.slip_code,"study_code":t.study_code,"quantity_issued":d.quantity_issued,
        "lot_number":lot.lot_number,"expiry_on":lot.expiry_on,"signed_by":u.name,
        "remaining_in_lot":lot.quantity_on_hand,
        "print_instruction":"Obtain physical recipient, issuing pharmacist and investigator signatures"}

class ReturnIn(BaseModel):
    quantity_returned:int=Field(gt=0)
    returned_on:date
    disposition:Literal["quarantine","destruction_pending","destroyed"]

@router.post("/pharmacy/dispenses/{dispense_id}/return")
def return_drug(dispense_id:int,data:ReturnIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,PHARMACISTS)
    d=s.get(DrugDispense,dispense_id)
    if not d:raise HTTPException(404)
    t=find_subject(s,d.subject_id)
    if data.returned_on<d.issued_on or data.returned_on>date.today():
        raise HTTPException(422,"Invalid return date")
    previous=s.scalar(select(func.coalesce(func.sum(DrugReturn.quantity_returned),0))
         .where(DrugReturn.dispense_id==d.id)) or 0
    if previous+data.quantity_returned>d.quantity_issued:
        raise HTTPException(409,"Return exceeds quantity dispensed")
    r=DrugReturn(dispense_id=d.id,quantity_returned=data.quantity_returned,
        returned_on=data.returned_on,disposition=data.disposition,recorded_by=u.user_id)
    s.add(r);s.flush()
    # Returned stock is never automatically available for reissue.
    audit(s,u,"drug_return","trial_drug_return",str(r.id),t.patient_id,
          None,as_dict(r),"Return/quarantine tracked; not restocked")
    s.commit()
    return {"dispense_id":d.id,"returned_total":previous+r.quantity_returned,
            "unreconciled_quantity":d.quantity_issued-previous-r.quantity_returned}

@router.get("/subjects/{subject_id}/pharmacy")
def subject_pharmacy(subject_id:int,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,PHARMACISTS|{"pi","consultant","scientist","nurse","monitor"})
    t=find_subject(s,subject_id)
    authorizations=s.scalars(select(DrugAuthorization).where(
        DrugAuthorization.subject_id==t.id)).all()
    dispenses=s.scalars(select(DrugDispense).where(DrugDispense.subject_id==t.id)).all()
    returns=s.scalars(select(DrugReturn).where(
        DrugReturn.dispense_id.in_([x.id for x in dispenses]))).all() if dispenses else []
    totals={x.id:0 for x in dispenses}
    for r in returns:totals[r.dispense_id]+=r.quantity_returned
    # Allocation reference/dose information is limited to prescribers and dispensing pharmacy.
    allow_details=u.role in (PRESCRIBERS|PHARMACISTS)
    return {"study_code":t.study_code,
        "orders":[as_dict(a) if allow_details else {"id":a.id,"prescription_ref":a.prescription_ref}
                  for a in authorizations],
        "dispenses":[dict(as_dict(d),total_returned=totals[d.id],
                          remaining_unreconciled=d.quantity_issued-totals[d.id]) for d in dispenses]}

class InviteIn(BaseModel):
    username:str=Field(min_length=3,max_length=100,pattern=r"^[a-z][a-z0-9_.-]{2,99}$")
    display_name:str=Field(min_length=3,max_length=150)
    role:Literal["consultant","pg","scientist","nurse","technician","microbiology",
                 "pharmacy","monitor","pi","admin","randomization_custodian"]

    @field_validator("username",mode="before")
    @classmethod
    def normalize_username(cls,v):
        # Names such as "Sai" should be accepted and stored consistently with
        # the already case-insensitive login flow.
        return v.strip().lower() if isinstance(v,str) else v

    @field_validator("display_name",mode="before")
    @classmethod
    def trim_staff_name(cls,v):
        return v.strip() if isinstance(v,str) else v

@router.post("/staff/invite")
def invite_user(data:InviteIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,MANAGERS)
    if data.role in {"pi","admin","randomization_custodian"} and u.role!="admin":
        raise HTTPException(403,"Only an administrator may delegate privileged roles")
    user=User(username=data.username,display_name=data.display_name,role=data.role,
        password_hash=PH.hash(secrets.token_urlsafe(48)),active=False)
    token=secrets.token_urlsafe(36)
    try:
        s.add(user)
        s.flush()  # Must be inside try: duplicate usernames are 409, not a server crash.
        invitation=UserInvitation(user_id=user.id,token_sha256=sha(token),
            created_by=u.user_id,expires_at=now()+timedelta(days=7))
        s.add(invitation)
        audit(s,u,"staff_invite","user_invitation",user.id,None,None,
              {"username":user.username,"role":user.role,"expires_at":invitation.expires_at},
              "Named staff activation issued; password and token excluded from audit")
        s.commit()
    except IntegrityError:
        s.rollback();raise HTTPException(409,"Username already exists; use reissue for an inactive account")
    # Secret only returned once over TLS to authenticated inviter, never persisted as plaintext.
    return {"username":user.username,"role":user.role,"activation_token":token,
        "expires_in_days":7,
        "instruction":"Give this one-time token privately to the named staff member. They set their own password. No shared accounts."}


class BulkStaffInviteIn(BaseModel):
    staff:list[InviteIn]=Field(min_length=1,max_length=15)

@router.post("/staff/invite-batch")
def invite_named_staff(data:BulkStaffInviteIn,u:AuthContext=Depends(current),
                       s:Session=Depends(db)):
    """Provision 1–15 named inactive users atomically. No shared passwords."""
    role(u,MANAGERS)
    usernames=[person.username.strip().lower() for person in data.staff]
    if len(set(usernames))!=len(usernames):
        raise HTTPException(422,"Duplicate username in this batch")
    if u.role!="admin" and any(x.role in {"pi","admin","randomization_custodian"} for x in data.staff):
        raise HTTPException(403,"Only administrator may invite high-privilege users")
    created=[]
    for person in data.staff:
        token=secrets.token_urlsafe(36)
        user=User(username=person.username.strip().lower(),
            display_name=person.display_name.strip(),role=person.role,
            password_hash=PH.hash(secrets.token_urlsafe(48)),active=False)
        s.add(user)
        try:
            s.flush()
        except IntegrityError:
            s.rollback();raise HTTPException(409,"One or more usernames already exist; none were provisioned")
        s.add(UserInvitation(user_id=user.id,token_sha256=sha(token),
            created_by=u.user_id,expires_at=now()+timedelta(days=7)))
        created.append({"username":user.username,"display_name":user.display_name,
            "role":user.role,"activation_token":token,
            "expires_in_days":7,"access_validity_days_after_activation":90})
    try:
        s.flush()
        audit(s,u,"staff_batch_invite","user_invitation_batch",u.user_id,None,None,
            {"count":len(created),
             "usernames":[x["username"] for x in created],
             "roles":[x["role"] for x in created]},
            "PI/administrator issued individual named-user enrollment tokens")
        s.commit()
    except IntegrityError:
        s.rollback();raise HTTPException(409,"Batch conflict; no invitation tokens issued")
    return {"created":len(created),"invitations":created,
        "private_distribution_notice":"Each invitation token is shown only in this authenticated response. Distribute separately to verified named staff. Never share passwords."}

class ActivateIn(BaseModel):
    token:str=Field(min_length=40,max_length=300)
    password:str=Field(min_length=14,max_length=200)
@router.post("/staff/activate")
def activate(data:ActivateIn,s:Session=Depends(db)):
    invite=s.scalar(select(UserInvitation).where(
        UserInvitation.token_sha256==sha(data.token)))
    if not invite or invite.redeemed_at is not None or invite.expires_at.replace(tzinfo=now().tzinfo)<now():
        raise HTTPException(400,"Activation token invalid or expired")
    user=s.get(User,invite.user_id)
    if not user or user.active:raise HTTPException(400,"Account already active")
    user.password_hash=PH.hash(data.password);user.active=True;invite.redeemed_at=now()
    access=s.get(StaffAccess,user.id)
    if access is None:
        access=StaffAccess(user_id=user.id,activated_at=now(),
            expires_at=now()+timedelta(days=90))
        s.add(access)
    else:
        # A previously revoked account may be reinstated only by a separately
        # audited reissue; its former grant is not reused.
        access.activated_at=now()
        access.expires_at=now()+timedelta(days=90)
        access.renewed_at=now()
        access.renewed_by=invite.created_by
    s.commit()
    return {"ok":True,"username":user.username,"access_expires_at":access.expires_at,
            "notice":"90-day named account activated. Authenticator enrollment required before clinical use."}

@router.get("/staff/roles")
def roles(u:AuthContext=Depends(current)):
    return {
      "pi":["enrollment","clinical review","PCR review","drug prescription","staff invites"],
      "scientist":["screening","follow-up","data entry","PCR collection","review others' records"],
      "nurse":["visit entry","PCR specimen collection","safety events"],
      "technician":["PCR specimen collection","PCR result entry"],
      "microbiology":["PCR specimen collection","PCR result entry"],
      "pharmacy":["study drug lot receipt","issue against signed prescription","returns"],
      "consultant":["screening","clinical review","PCR review","prescription"],
      "pg":["clinical visit entries"],
      "monitor":["read-only trial review","independent PCR verification"],
      "admin":["account provisioning","system administration"],
      "randomization_custodian":["import and lock independently signed concealed allocation sequence; no enrollment or patient details"],
    }

@router.get("/overview")
def overview(u:AuthContext=Depends(current),s:Session=Depends(db)):
    subjects=s.execute(select(TrialSubject,TrialEligibility).join(Patient,Patient.id==TrialSubject.patient_id).outerjoin(TrialEligibility,TrialEligibility.subject_id==TrialSubject.id).where(active_patient_filter())).all()
    subject_counts={}
    recruitment_counts={}
    for t,e in subjects:
        subject_counts[t.status]=subject_counts.get(t.status,0)+1
        disposition=screening_disposition(t,e)
        recruitment_counts[disposition]=recruitment_counts.get(disposition,0)+1
    pcr_counts=dict(s.execute(select(PCRRecord.status,func.count())
        .group_by(PCRRecord.status)).all())
    scheduled=s.scalar(select(func.count(PCRRecord.id)).where(PCRRecord.attempt==1)) or 0
    verified=s.scalar(select(func.count(PCRRecord.id)).where(
        PCRRecord.attempt==1,PCRRecord.status=="verified")) or 0
    total_enrolled=s.scalar(select(func.count(TrialSubject.id)).where(
        TrialSubject.enrolled_on.is_not(None))) or 0
    lot_balance=s.scalar(select(func.coalesce(func.sum(DrugLot.quantity_on_hand),0))) or 0
    issued=s.scalar(select(func.coalesce(func.sum(DrugDispense.quantity_issued),0))) or 0
    returned=s.scalar(select(func.coalesce(func.sum(DrugReturn.quantity_returned),0))) or 0
    from .trial_models import RandomizationSlot
    randomized=s.scalar(select(func.count(RandomizationSlot.id)).where(RandomizationSlot.subject_id.is_not(None))) or 0
    return {"randomized":randomized,"screened":len(subjects),
        "enrolled":subject_counts.get("enrolled",0),
        "ever_enrolled":total_enrolled,"subject_status":subject_counts,"recruitment_status":recruitment_counts,
        "pcr":pcr_counts,"protocol_pcr_per_subject":len(MONTHS),
        "scheduled_pcr_slots":scheduled,"verified_protocol_pcr_slots":verified,
        "pcr_completion_percent":round(verified*100/scheduled,1) if scheduled else 0,
        "drug_accountability":{"tablets_in_stock":lot_balance,
                               "tablets_issued":issued,"tablets_returned":returned,
                               "tablets_not_yet_reconciled":issued-returned},
        "randomization":"sealed sequence module; future allocations are never shown",
        "data_mode":"synthetic_staging" if os.getenv("CLINICAL_DATA_ENABLED","false").lower()!="true"
            else "clinical"}


@router.post("/staff/mfa-setup")
def mfa_setup(u:AuthContext=Depends(current),s:Session=Depends(db)):
    record=s.get(UserTotp,u.user_id)
    if record and record.enabled:
        raise HTTPException(409,"MFA already active; administrator-assisted recovery required")
    secret=pyotp.random_base32()
    if not record:
        record=UserTotp(user_id=u.user_id,secret=secret,enabled=False)
        s.add(record)
    else:
        record.secret=secret
    s.commit()
    # This secret is shown to the account owner once via the authenticated session.
    # Never persist it in browser storage or attach it to routine error logs.
    return {"secret":secret,
        "otpauth_uri":pyotp.TOTP(secret).provisioning_uri(name=u.user_id,
            issuer_name="NIMS CMV Trial"),
        "instruction":"Save in your authenticator, then confirm one current 6-digit code."}

class MfaConfirmIn(BaseModel):
    otp:str=Field(min_length=6,max_length=6,pattern=r"^\d{6}$")

@router.post("/staff/mfa-confirm")
def mfa_confirm(data:MfaConfirmIn,u:AuthContext=Depends(current),s:Session=Depends(db)):
    user=s.get(User,u.user_id)
    throttle=s.get(LoginThrottle,user.username)
    if throttle and throttle.locked_until and throttle.locked_until.replace(tzinfo=now().tzinfo)>now():
        raise HTTPException(429,'Authenticator attempts temporarily locked for 15 minutes')
    record=s.get(UserTotp,u.user_id)
    if not record or record.enabled:
        raise HTTPException(409,"MFA setup missing or already enabled")
    if not pyotp.TOTP(record.secret).verify(data.otp,valid_window=1):
        if not throttle:
            throttle=LoginThrottle(username=user.username,failures=0);s.add(throttle)
        throttle.failures+=1
        if throttle.failures>=5:throttle.locked_until=now()+timedelta(minutes=15)
        s.commit()
        raise HTTPException(422,"Authenticator code incorrect")
    record.enabled=True;record.confirmed_at=now()
    if throttle:throttle.failures=0;throttle.locked_until=None
    # Revoke all password-only/setup sessions. The owner signs in again with
    # both factors; enrollment never upgrades another open session.
    s.execute(delete(LoginSession).where(LoginSession.user_id==u.user_id))
    audit(s,u,"mfa_enabled","user",u.user_id,None,None,
        {"enabled":True,"confirmed_at":record.confirmed_at},
        "Account owner confirmed authenticator enrollment")
    s.commit()
    return {"mfa_enabled":True,"notice":"Authenticator code is required at subsequent logins"}


# Named credentials remain valid for 90 days after activation. The seven-day
# onboarding token is single-use and NOT a temporary account/password.
@router.get("/staff/accounts")
def staff_accounts(u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,MANAGERS)
    rows=s.execute(select(User,StaffAccess,UserTotp)
        .outerjoin(StaffAccess,StaffAccess.user_id==User.id)
        .outerjoin(UserTotp,UserTotp.user_id==User.id)
        .order_by(User.created_at.desc())).all()
    return [{"id":usr.id,"username":usr.username,"display_name":usr.display_name,
        "role":usr.role,"active":usr.active,
        "access_expires_at":access.expires_at if access else None,
        "mfa_enabled":bool(totp and totp.enabled),
        "status":("active" if not access or access.expires_at.replace(tzinfo=now().tzinfo)>now() else "expired")
                 if usr.active else ("revoked" if access else "awaiting_activation"),
        "requires_activation":not usr.active and access is None,
        "is_revoked":not usr.active and access is not None} for usr,access,totp in rows]

class CoordinatorDelegationIn(BaseModel):
    designated:bool
    reason:str=Field(min_length=8,max_length=500)


@router.post("/staff/accounts/{user_id}/coordinator")
def designate_study_coordinator(user_id:str,data:CoordinatorDelegationIn,
    u:AuthContext=Depends(current),s:Session=Depends(db)):
    # Deliberately bypass shared workspace role shortcuts: delegation is PI-only.
    actor=s.get(User,u.user_id)
    if not actor or not actor.active or not (actor.pi_authorized or (actor.role=="pi" and not u.workspace_full_access)):
        raise HTTPException(403,"Only the named PI can designate a study coordinator")
    target=s.scalar(select(User).where(User.id==user_id).with_for_update())
    if not target:raise HTTPException(404,"Staff account not found")
    if target.id==actor.id or target.pi_authorized or target.role not in {"scientist","study_coordinator"}:
        raise HTTPException(422,"Choose a named project scientist or existing coordinator")
    if not target.active:
        raise HTTPException(409,"Only an active staff account can receive or change this delegation")
    access=s.get(StaffAccess,target.id)
    if data.designated and (access is not None and access.expires_at.replace(tzinfo=now().tzinfo)<=now()):
        raise HTTPException(409,"Renew the expired staff access before designating a coordinator")
    old=target.role
    target.role="study_coordinator" if data.designated else "scientist"
    if old!=target.role:
        s.execute(delete(LoginSession).where(LoginSession.user_id==target.id))
        audit(s,u,"study_coordinator_delegation","user",target.id,None,
              {"role":old},{"role":target.role},data.reason)
        s.commit()
    return {"username":target.username,"role":target.role,"designated":data.designated}


class ReissueStaffIn(BaseModel):
    reason:str=Field(min_length=8,max_length=500)
    restore_revoked:bool=False

@router.post("/staff/accounts/{user_id}/reissue")
def reissue_staff_access(user_id:str,data:ReissueStaffIn,
                         u:AuthContext=Depends(current),s:Session=Depends(db)):
    role(u,MANAGERS)
    user=s.get(User,user_id)
    if not user:raise HTTPException(404,"Staff account not found")
    if user.id==u.user_id:raise HTTPException(409,"Cannot reissue own account")
    if user.role in {"pi","admin","randomization_custodian"} and u.role!="admin":
        raise HTTPException(403,"Only administrator may reissue privileged users")
    if user.active:
        raise HTTPException(409,"Account is active; use renewal or revoke first")
    previous=s.get(StaffAccess,user.id)
    if previous and not data.restore_revoked:
        raise HTTPException(409,"Previously revoked account: explicit reinstatement approval required")
    if not previous and data.restore_revoked:
        raise HTTPException(422,"Account has never been activated; reissue invitation instead")
    token=secrets.token_urlsafe(36)
    # Invalidate every older invitation and session, including those already used.
    s.execute(delete(UserInvitation).where(UserInvitation.user_id==user.id))
    s.execute(delete(LoginSession).where(LoginSession.user_id==user.id))
    user.password_hash=PH.hash(secrets.token_urlsafe(48))
    invitation=UserInvitation(user_id=user.id,token_sha256=sha(token),
        created_by=u.user_id,expires_at=now()+timedelta(days=7))
    s.add(invitation)
    audit(s,u,"staff_reissue","user_invitation",user.id,None,
          {"username":user.username,"previously_activated":bool(previous)},
          {"username":user.username,"invitation_expires_at":invitation.expires_at,
           "previously_revoked":bool(previous)},data.reason)
    s.commit()
    return {"username":user.username,"role":user.role,
            "activation_token":token,"expires_in_days":7,
            "access_validity_days_after_activation":90,
            "restored_previous_account":bool(previous),
            "instruction":"Give this one-time activation code privately to the verified staff member; they choose their own password."}

class RenewAccessIn(BaseModel):
    reason:str=Field(min_length=8,max_length=500)
    days:Literal[90]=90

@router.post("/staff/accounts/{user_id}/renew")
def renew_staff(user_id:str,data:RenewAccessIn,u:AuthContext=Depends(current),
                s:Session=Depends(db)):
    role(u,MANAGERS)
    user=s.get(User,user_id)
    if not user:raise HTTPException(404,"Staff account not found")
    if user.role in {"admin","pi"} and u.role!="admin":
        raise HTTPException(403,"Only IT administrator can renew privileged users")
    if not user.active:raise HTTPException(409,"Revoked/inactive account cannot be renewed")
    current_access=s.get(StaffAccess,user_id)
    before=as_dict(current_access) if current_access else None
    if not current_access:
        current_access=StaffAccess(user_id=user.id,activated_at=now(),
            expires_at=now()+timedelta(days=90),renewed_by=u.user_id,
            renewed_at=now())
        s.add(current_access)
    else:
        current_access.expires_at=now()+timedelta(days=90)
        current_access.renewed_at=now()
        current_access.renewed_by=u.user_id
    # Revocation of all existing devices forces reauthentication under new grant.
    s.execute(delete(LoginSession).where(LoginSession.user_id==user.id))
    s.flush()
    audit(s,u,"access_renew","user",user.id,None,before,
          as_dict(current_access),data.reason)
    s.commit()
    return {"username":user.username,"expires_at":current_access.expires_at,
            "next_action":"Staff member signs in again with their existing personal password and authenticator."}

class RevokeIn(BaseModel):
    reason:str=Field(min_length=8,max_length=500)

@router.post("/staff/accounts/{user_id}/revoke")
def revoke_staff(user_id:str,data:RevokeIn,u:AuthContext=Depends(current),
                 s:Session=Depends(db)):
    role(u,MANAGERS)
    user=s.get(User,user_id)
    if not user:raise HTTPException(404)
    if user.id==u.user_id:raise HTTPException(409,"Cannot revoke own active account")
    if user.role in {"admin","pi"} and u.role!="admin":
        raise HTTPException(403,"Only IT administrator can revoke privileged users")
    before={"active":user.active,"role":user.role}
    user.active=False
    s.execute(delete(LoginSession).where(LoginSession.user_id==user.id))
    s.execute(delete(UserInvitation).where(UserInvitation.user_id==user.id))
    audit(s,u,"access_revoke","user",user.id,None,before,
          {"active":False,"role":user.role},data.reason)
    s.commit()
    return {"username":user.username,"active":False,"sessions_revoked":True}

class PasswordChangeIn(BaseModel):
    old_password:str=Field(min_length=1,max_length=200)
    new_password:str=Field(min_length=14,max_length=200)
    otp:str|None=Field(default=None,min_length=6,max_length=6,pattern=r"^[0-9]{6}$")

@router.post("/staff/change-password")
def change_password(data:PasswordChangeIn,u:AuthContext=Depends(current),
                    s:Session=Depends(db)):
    from argon2.exceptions import VerifyMismatchError, VerificationError
    usr=s.get(User,u.user_id)
    try: valid=PH.verify(usr.password_hash,data.old_password)
    except (VerifyMismatchError,VerificationError):valid=False
    if not valid:raise HTTPException(403,"Current password incorrect")
    if data.new_password==data.old_password:
        raise HTTPException(422,"New password must differ")
    totp=s.get(UserTotp,usr.id)
    from .workspace_policy import password_only
    if not password_only() and totp and totp.enabled and not (data.otp and pyotp.TOTP(totp.secret).verify(data.otp,valid_window=1)):
        raise HTTPException(403,"Authenticator confirmation required")
    usr.password_hash=PH.hash(data.new_password)
    s.execute(delete(LoginSession).where(LoginSession.user_id==usr.id))
    audit(s,u,"password_change","user",usr.id,None,None,
          {"password_changed":True},"Self-service password rotation; all existing sessions revoked")
    s.commit()
    return {"password_changed":True,"sessions_revoked":True,
            "notice":"Log in again with your new private password"}

