"""Protocol exposure records: dates, formulations, allocation and blindness."""
from datetime import date
import pytest
from app.main import app  # Initialize application routers before direct helpers.
from app.crf_schema import validate_payload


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
