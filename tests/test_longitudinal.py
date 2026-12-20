"""Protocol exposure records: dates, formulations, allocation and blindness."""
from datetime import date
import pytest
from app.main import app  # Initialize application routers before direct helpers.
from app.crf_schema import validate_payload
from test_foundation import fresh_db  # noqa: F401


def test_longitudinal_medication_retains_dose_and_formulation():
    data = dict(start_on='2026-10-01', drug='mycophenolate_sodium',
                indication='maintenance', record_type='prescribed',
                dose_per_administration=360, dose_unit='mg', frequency='twice_daily',
                route='oral', source_reference='TEST-SIGNED-RX')
    assert validate_payload('M_medication', data) == data
    with pytest.raises(ValueError, match='End date'):
        validate_payload('M_medication', dict(data, end_on='2026-09-30'))
    with pytest.raises(ValueError, match='dose'):
        validate_payload('M_medication', dict(data, dose_per_administration=0))


def test_lab_units_and_missing_results_are_not_assumed():
    data = dict(sample_on='2026-10-02', context='vgcv_initiation',
                creatinine_mg_dl=1.4, anc_per_ul=2500,
                source_reference='TEST-LAB-002')
    result = validate_payload('N_laboratory', data)
    assert result == data and 'platelets_per_ul' not in result
    with pytest.raises(ValueError, match='ANC'):
        validate_payload('N_laboratory', dict(data, wbc_per_ul=2000))


def test_infection_episode_does_not_infer_confirmed_diagnosis():
    data = dict(onset_on='2026-10-03', syndrome='urinary_tract',
                certainty='suspected', infection_category='bacterial',
                source_reference='TEST-NOTE-003')
    result = validate_payload('O_infection', data)
    assert result['certainty'] == 'suspected' and 'organism' not in result
    with pytest.raises(ValueError, match='End date'):
        validate_payload('O_infection', dict(data, resolved_on='2026-10-02'))


def test_pretransplant_medication_allowed_but_infection_after_transplant_required():
    from types import SimpleNamespace
    from fastapi import HTTPException
    from app.trial_crf import enforce_record_date
    subject = SimpleNamespace(pcr_anchor_on=date(2026, 10, 1))
    enforce_record_date(subject, date(2026, 9, 30), 'M_medication')
    with pytest.raises(HTTPException):
        enforce_record_date(subject, date(2026, 9, 30), 'O_infection')


def test_repeatable_clinical_visits_do_not_replace_protocol_month():
    from app.trial_crf import occurrence_for, enforce_source_date
    from fastapi import HTTPException
    payload = validate_payload("Q_visit", dict(visit_on="2026-10-03",
        visit_type="outpatient", scheduled_month="1", clinical_context="Review"))
    assert occurrence_for("Q_visit", payload) != occurrence_for("Q_visit", payload)
    assert occurrence_for("E_followup", {"scheduled_month": "1"}) == "M01"
    with pytest.raises(HTTPException):
        enforce_source_date("Q_visit", payload, date(2026, 10, 4))


def test_visit_link_is_same_subject_and_correct_section():
    from types import SimpleNamespace
    from app.trial_crf import enforce_visit_link
    from fastapi import HTTPException
    subject = SimpleNamespace(id=1)
    class Session:
        def __init__(self, row):
            self.row = row
        def get(self, model, key):
            return self.row
    enforce_visit_link(Session(None), subject, {})
    enforce_visit_link(Session(SimpleNamespace(subject_id=1, section="Q_visit")), subject,
                       {"clinical_visit_id": 7})
    for row in (None, SimpleNamespace(subject_id=2, section="Q_visit"),
                SimpleNamespace(subject_id=1, section="M_medication")):
        with pytest.raises(HTTPException):
            enforce_visit_link(Session(row), subject, {"clinical_visit_id": 7})


def test_visit_link_and_optional_drug_levels():
    result = validate_payload("N_laboratory", dict(sample_on="2026-10-03",
        context="unscheduled", source_reference="TEST-LAB", clinical_visit_id=7,
        mycophenolic_acid_trough_mg_l=2.1, everolimus_trough_ng_ml=4.2))
    assert result["clinical_visit_id"] == 7
    assert result["mycophenolic_acid_trough_mg_l"] == 2.1


def test_reconciliation_preserves_same_day_candidates_and_ended_orders():
    from types import SimpleNamespace
    from app.trial_crf import medication_reconciliation_rows
    visit = SimpleNamespace(occurred_on=date(2026, 10, 4))
    def row(day, drug, kind, **payload):
        return SimpleNamespace(occurred_on=date(2026, 10, day),
            payload=dict(drug=drug, record_type=kind, **payload))
    rows = [row(4, "prednisolone", "withheld"),
            row(4, "prednisolone", "prescribed"),
            row(3, "prednisolone", "prescribed"),
            row(3, "tacrolimus_immediate_release", "administered"),
            row(2, "valganciclovir", "prescribed", end_on="2026-10-03"),
            row(1, "other", "discontinued", other_drug="Drug A"),
            row(1, "other", "prescribed", other_drug="Drug B")]
    result = medication_reconciliation_rows(rows, visit)
    assert len(result) == 5
    assert result[0][2] and result[1][2]
    assert result[2][1]
    assert all(item[0].payload["drug"] != "tacrolimus_immediate_release" for item in result)


def test_discontinued_medication_does_not_require_dose():
    data = dict(start_on="2026-10-03", drug="valganciclovir",
        indication="study_prophylaxis", record_type="discontinued",
        source_reference="TEST-STOP")
    assert validate_payload("M_medication", data) == data


def test_differential_calculates_anc_without_replacing_reported_count():
    data = dict(sample_on="2026-10-03", context="unscheduled",
                source_reference="TEST-LAB", wbc_per_ul=4000, neutrophil_percent=25)
    result = validate_payload("N_laboratory", data)
    assert result["anc_per_ul"] == 1000 and result["anc_basis"] == "calculated"
    assert validate_payload("N_laboratory", dict(data, anc_per_ul=990))["anc_per_ul"] == 990
    with pytest.raises(ValueError):
        validate_payload("N_laboratory", dict(data, neutrophil_percent=101))


def test_individual_medication_doses_and_adherence_episode():
    data = dict(start_on="2026-10-03", record_type="prescribed",
        drug="tacrolimus_immediate_release", indication="maintenance",
        frequency="twice_daily", dose_unit="mg", morning_dose=2.5, evening_dose=1.5,
        route="oral", source_reference="TEST-RX")
    assert validate_payload("M_medication", data) == data
    with pytest.raises(ValueError, match="dose"):
        validate_payload("M_medication", dict(data, dose_per_administration=2))
    with pytest.raises(ValueError, match="frequency"):
        validate_payload("M_medication", dict(data, frequency="three_times_daily"))
    adherence = dict(visit_on="2026-10-08", exposure_status="missed",
        episode_start_on="2026-10-04", episode_last_affected_on="2026-10-06",
        restart_status="restarted", restart_on="2026-10-07",
        deviation_reason="neutropenia", missed_doses=3, prescribed_dose_mg=450)
    assert validate_payload("D_adherence", adherence)["missed_total_mg"] == 1350
    with pytest.raises(ValueError, match="Restart"):
        validate_payload("D_adherence", dict(adherence, restart_on="2026-10-03"))


def test_integrated_visit_atomic_and_retry_safe(fresh_db):
    from fastapi.testclient import TestClient
    from test_foundation import auth, setup_synthetic_trial
    with TestClient(app) as admin:
        h = auth(admin)
        _, sid = setup_synthetic_trial(admin,h)
        assert admin.post("/api/users", headers=h, json={
            "username":"bundlepi","display_name":"Synthetic Bundle PI","role":"pi",
            "password":"SyntheticBundlePassword123!"}).status_code == 200
    with TestClient(app) as pi:
        h = auth(pi,"bundlepi","SyntheticBundlePassword123!")
        enrolled = pi.post(f"/api/trial/subjects/{sid}/enroll", headers=h, json={
            "enrolled_on":"2026-10-03","pcr_anchor_on":"2026-10-01",
            "pcr_anchor_basis":"transplant_date","protocol_reference":"protocol-v5",
            "reviewed_eligibility_and_consent":True,"approved_visit_anchor":True})
        assert enrolled.status_code == 200, enrolled.text
        base=f"/api/trial/crf/subjects/{sid}"
        visit={"section":"Q_visit","occurred_on":"2026-10-08",
            "payload":{"visit_on":"2026-10-08","visit_type":"outpatient","clinical_status":"well"}}
        lab={"section":"N_laboratory","occurred_on":"2026-10-08",
            "payload":{"sample_on":"2026-10-08","context":"unscheduled","source_reference":"TEST-LAB",
            "wbc_per_ul":5000,"neutrophil_percent":40}}
        data={"request_id":"synthetic-test-bundle-001","visit":visit,"details":[lab]}
        draft=pi.put(base+"/drafts/Q_visit",headers=h,json={
            "occurrence_key":"BUNDLE","occurred_on":"2026-10-08","payload":data})
        assert draft.status_code==200,draft.text
        assert pi.get(base+"/drafts/Q_visit?occurrence_key=BUNDLE").json()["draft"]["payload"]==data
        other=dict(data,request_id="synthetic-test-bundle-002")
        other_key="V-"+other["request_id"]
        other_draft={"occurrence_key":other_key,"occurred_on":"2026-10-08","payload":other}
        first=pi.put(base+"/drafts/Q_visit",headers=h,json=other_draft)
        assert first.status_code==200,first.text
        replay=pi.put(base+"/drafts/Q_visit",headers=h,json=other_draft)
        assert replay.status_code==200 and replay.json()["revision"]==1
        assert {d["occurrence_key"] for d in pi.get(base+"/visit-drafts").json()["drafts"]}=={"BUNDLE",other_key}
        assert pi.put(base+"/drafts/Q_visit",headers=h,json=dict(other_draft,occurrence_key="V-wrong")).status_code==422
        assert pi.delete(base+"/drafts/Q_visit?occurrence_key="+other_key+"&expected_revision=1",headers=h).status_code==200
        assert len(pi.get(base+"/visit-drafts").json()["drafts"])==1

        invalid=dict(lab,payload=dict(lab["payload"],neutrophil_percent=150))
        bad=pi.post(base+"/visit-bundle",headers=h,json=dict(data,details=[lab,invalid]))
        assert bad.status_code==422,bad.text
        assert pi.get(base+"/entries").json()["entries"]==[]
        saved=pi.post(base+"/visit-bundle",headers=h,json=data)
        assert saved.status_code==200,saved.text
        retry=pi.post(base+"/visit-bundle",headers=h,json=data)
        assert retry.status_code==200,retry.text
        assert retry.json()["already_submitted"] is True
        rows=pi.get(base+"/entries").json()["entries"]
        assert len(rows)==2
        result=next(row for row in rows if row["section"]=="N_laboratory")
        assert result["payload"]["anc_per_ul"]==2000
        assert result["payload"]["clinical_visit_id"]==saved.json()["entry_id"]
        assert pi.post(base+"/visit-bundle",headers=h,json=dict(data,details=[])).status_code==409

        # Editing an encounter must not destroy its retry fingerprint, and
        # linked source records retain their original encounter on correction.
        visit_id=saved.json()["entry_id"]
        edited=pi.put(f"/api/trial/crf/entries/{visit_id}",headers=h,json={
            "expected_revision":1,"occurred_on":"2026-10-08",
            "payload":dict(visit["payload"],clinical_context="Corrected source note"),
            "reason":"Corrected source note"})
        assert edited.status_code==200,edited.text
        assert pi.post(base+"/visit-bundle",headers=h,json=data).json()["already_submitted"] is True
        lab_edit=pi.put(f"/api/trial/crf/entries/{result['id']}",headers=h,json={
            "expected_revision":1,"occurred_on":"2026-10-08",
            "payload":dict(lab["payload"],wbc_per_ul=6000),
            "reason":"Corrected laboratory report"})
        assert lab_edit.status_code==200,lab_edit.text
        corrected=next(row for row in pi.get(base+"/entries").json()["entries"] if row["id"]==result["id"])
        assert corrected["payload"]["clinical_visit_id"]==visit_id
        assert corrected["payload"]["anc_per_ul"]==2400
        wrong_month=dict(visit,payload=dict(visit["payload"],scheduled_month="1"))
        assessment={"section":"E_followup","occurred_on":"2026-10-08",
                    "payload":{"scheduled_month":"2","actual_visit_on":"2026-10-08"}}
        rejected=pi.post(base+"/visit-bundle",headers=h,json={
            "request_id":"synthetic-mismatched-month","visit":wrong_month,"details":[assessment]})
        assert rejected.status_code==422,rejected.text
        assert len(pi.get(base+"/entries").json()["entries"])==2

        # Whole encounter correction: one bad child rolls back the visit correction.
        endpoint=base+f"/visits/{visit_id}/edit"
        loaded=pi.get(endpoint).json()
        assert {r["id"] for r in loaded["records"]}=={visit_id,result["id"]}
        corrections={"visit_revision":2,"reason":"Corrected source documentation","records":[
            {"entry_id":visit_id,"expected_revision":2,"changes":{"clinical_context":"Revised review"}},
            {"entry_id":result["id"],"expected_revision":1,"changes":{"wbc_per_ul":7000}}]}
        assert pi.put(endpoint,headers=h,json=corrections).status_code==409
        assert pi.get(endpoint).json()["visit_revision"]==2
        corrections["records"][1]["expected_revision"]=2
        ok=pi.put(endpoint,headers=h,json=corrections)
        assert ok.status_code==200,ok.text
        latest=pi.get(endpoint).json()["records"]
        assert next(r for r in latest if r["id"]==visit_id)["payload"]["clinical_context"]=="Revised review"
        updated=next(r for r in latest if r["id"]==result["id"])
        assert updated["payload"]["anc_per_ul"]==2800
        assert updated["payload"]["clinical_visit_id"]==visit_id
        assert updated["payload"]["source_reference"]=="TEST-LAB"
        assert pi.put(endpoint,headers=h,json=corrections).status_code==409
        assert pi.post(base+"/visit-bundle",headers=h,json=data).json()["already_submitted"] is True
        infection={"section":"O_infection","occurred_on":"2026-10-08","payload":{
            "onset_on":"2026-10-08","syndrome":"urinary_tract","certainty":"suspected",
            "infection_category":"bacterial","source_reference":"TEST-EVENT",
            "resolved_on":"2026-10-10"}}
        event=pi.post(base+"/entries",headers=h,json=infection)
        assert event.status_code==200,event.text
        prior=pi.get(base+"/events-as-of?as_of=2026-10-09").json()
        assert [r["id"] for r in prior["records"]]==[event.json()["entry_id"]]
        assert pi.get(base+"/events-as-of?as_of=2026-10-10").json()["records"]==[]
