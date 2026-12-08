"""Synthetic regression tests; no live clinical data."""
from datetime import date
from types import SimpleNamespace
from app.clinical_insights import exposure_summary, planned_doses, lab_trends
from app.crf_schema import validate_payload
import pytest

def day(n):return date(2026,10,n)
def row(section,n,id=1,**payload):
    return SimpleNamespace(section=section,occurred_on=day(n),payload=payload,id=id)
def rx(n,**kwargs):
    return row("M_medication",n,**dict(dict(drug="valganciclovir",indication="study_prophylaxis",
        record_type="prescribed",route="oral",dose_unit="mg",dose_per_administration=450,
        frequency="once_daily"),**kwargs))
def assess(n,start,end,**kwargs):
    return row("D_adherence",n,**dict(dict(visit_on=day(n).isoformat(),
        exposure_status="taken_as_prescribed",assessment_from_on=day(start).isoformat(),
        assessment_through_on=day(end).isoformat()),**kwargs))
def missed(n,start,end,count,**kwargs):
    return row("D_adherence",n,**dict(dict(visit_on=day(n).isoformat(),
        exposure_status="missed",episode_start_on=day(start).isoformat(),
        episode_last_affected_on=day(end).isoformat(),missed_doses=count,prescribed_dose_mg=450),**kwargs))

def test_missing_administration_is_not_assumed():
    x=exposure_summary([rx(1)],day(5))
    assert x["documented_prescribed_doses"]==5
    assert x["documented_prescribed_mg"]==2250
    assert x["assessed_days"]==0
    assert x["cumulative_actual_mg"] is None
    assert x["assessed_dose_adherence_percent"] is None

def test_complete_assessment_and_dose_change():
    rows=[rx(1),rx(4,dose_per_administration=900),assess(3,1,2),missed(3,3,3,1),assess(5,4,5)]
    x=exposure_summary(rows,day(5))
    assert x["documented_prescribed_mg"]==3150
    assert x["documented_missed_doses"]==1 and x["documented_missed_mg"]==450
    assert x["cumulative_actual_mg"]==2700
    assert x["assessed_dose_adherence_percent"]==80
    assert x["complete_documented_coverage"]

def test_interruption_and_overlap_are_not_double_counted():
    x=exposure_summary([rx(1),missed(4,2,3,2),missed(5,3,4,2)],day(5))
    assert x["documented_missed_doses"]==0
    assert x["assessed_days"]==0
    assert any("Overlapping" in w for w in x["warnings"])
    y=exposure_summary([rx(1),rx(3,record_type="withheld",end_on="2026-10-04")],day(5))
    assert y["documented_prescribed_doses"]==2
    assert y["documented_hold_or_stop_days"]==2
    assert y["unknown_schedule_days"]==1

def test_renal_schedule_and_unknown_weekdays():
    p=rx(1,frequency="every_48_hours").payload
    assert planned_doses(p,day(1),day(1))==[450]
    assert planned_doses(p,day(2),day(1))==[]
    q=rx(1,frequency="twice_weekly").payload
    assert planned_doses(q,day(1),day(1)) is None
    q.update(weekday_one="thursday",weekday_two="sunday")
    assert planned_doses(q,day(1),day(1))==[450]
    assert planned_doses(q,day(2),day(1))==[]
    assert planned_doses(q,day(4),day(1))==[450]

def test_incorrect_dose_does_not_inflate_adherence():
    x=exposure_summary([rx(1),assess(2,1,1),assess(2,2,2,
       exposure_status="incorrect_dose",actual_interval_doses=2,actual_interval_mg=900)],day(2))
    assert x["cumulative_actual_mg"]==1350
    assert x["assessed_dose_adherence_percent"]==100
    assert x["adherence_evaluable_prescribed_doses"]==1
    assert x["assessed_mg_exposure_percent"]==150

def test_ambiguous_same_day_and_treatment_transition():
    x=exposure_summary([rx(1),rx(1,dose_per_administration=900),rx(3,indication="cmv_treatment")],day(5))
    assert x["unknown_schedule_days"]==2
    assert x["period_end_on"]=="2026-10-02"
    assert x["documented_prescribed_doses"]==0
    assert not x["complete_documented_coverage"]

def test_trend_prioritizes_dedicated_records_and_keeps_same_day_samples():
    rows=[row("C_baseline",1,1,serum_creatinine_mg_dl=2.1),
          row("N_laboratory",2,2,creatinine_mg_dl=1.5,anc_per_ul=1000),
          row("N_laboratory",2,3,creatinine_mg_dl=1.3),
          row("E_followup",2,4,creatinine_mg_dl=1.5)]
    points=lab_trends(rows)["creatinine_mg_dl"]["points"]
    assert [p["value"] for p in points]==[2.1,1.5,1.3]

def test_explicit_assessment_dates_validate():
    data=dict(visit_on="2026-10-05",exposure_status="taken_as_prescribed",
         assessment_from_on="2026-10-01",assessment_through_on="2026-10-04")
    assert validate_payload("D_adherence",data)==data
    with pytest.raises(ValueError):
        validate_payload("D_adherence",dict(data,assessment_through_on="2026-10-06"))
    with pytest.raises(ValueError):
        validate_payload("D_adherence",dict(data,assessment_through_on="2026-09-30"))


def test_completed_course_excludes_post_stop_days():
    x=exposure_summary([rx(1),assess(4,1,3),rx(4,record_type="discontinued")],day(10))
    assert x["period_end_on"]=="2026-10-03"
    assert x["documented_prescribed_doses"]==3
    assert x["cumulative_actual_mg"]==1350
    assert x["complete_documented_coverage"]

def test_consecutive_missed_doses_derived_from_schedule():
    x=exposure_summary([rx(1,frequency="every_48_hours"),missed(5,2,5,None,miss_pattern="consecutive")],day(5))
    assert x["documented_missed_doses"]==2
    assert x["documented_missed_mg"]==900
