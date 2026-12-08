"""Read-only derivations from dated source records; never infer administration from dispensing."""
from datetime import date, timedelta
from collections import defaultdict
from math import isfinite

SLOTS=("morning_dose","midday_dose","evening_dose")
WEEKDAYS=("monday","tuesday","wednesday","thursday","friday","saturday","sunday")

def days_between(start,end):
    return (start+timedelta(days=i) for i in range(max(0,(end-start).days+1)))

def as_date(value):
    try:return date.fromisoformat(value) if isinstance(value,str) else value if isinstance(value,date) else None
    except ValueError:return None

def number(value):
    return isinstance(value,(int,float)) and not isinstance(value,bool) and isfinite(value) and value>=0

def planned_doses(payload,day,start):
    """List of mg doses scheduled on a date, or None if schedule is not reconstructible."""
    kind=payload.get("record_type")
    if kind in ("withheld","discontinued"):return []
    if kind!="prescribed" or payload.get("dose_unit")!="mg" or payload.get("route")!="oral":return None
    freq=payload.get("frequency")
    slots=[payload[k] for k in SLOTS if number(payload.get(k)) and payload[k]>0]
    dose=payload.get("dose_per_administration")
    regular={"once_daily":1,"twice_daily":2,"three_times_daily":3}
    if freq in regular:
        if slots:return slots if len(slots)==regular[freq] and dose is None else None
        return [dose]*regular[freq] if number(dose) and dose>0 else None
    if not number(dose) or dose<=0 or slots:return None
    if freq=="once_only":return [dose] if day==start else []
    if freq=="every_48_hours":return [dose] if (day-start).days%2==0 else []
    if freq=="twice_weekly":
        a,b=payload.get("weekday_one"),payload.get("weekday_two")
        if a not in WEEKDAYS or b not in WEEKDAYS or a==b:return None
        return [dose] if WEEKDAYS[day.weekday()] in (a,b) else []
    return None

def exposure_summary(rows,as_of):
    """Documented plan, not randomized target; actual exposure only for explicitly assessed periods."""
    meds=defaultdict(list)
    warnings=set()
    for row in rows:
        p=row.payload
        if row.section=="M_medication" and p.get("drug")=="valganciclovir" and p.get("record_type") in ("prescribed","withheld","discontinued") and row.occurred_on<=as_of:
            meds[row.occurred_on].append(p)
    starts=sorted(meds)
    if not starts:
        return {"as_of":as_of.isoformat(),"available":False,"note":"No dated valganciclovir prescription/hold history. Enter actual prescription; dispensing is not evidence of use."}
    first=next((d for d in starts if any(p.get("indication")=="study_prophylaxis" for p in meds[d])),None)
    if first is None:return {"as_of":as_of.isoformat(),"available":False,"note":"No dated study-prophylaxis prescription history."}
    period_end=as_of
    final_date=starts[-1]
    final_group=meds[final_date]
    course_status="ongoing_or_not_documented_as_completed"
    if len(final_group)==1:
        final=final_group[0]
        if final.get("indication")!="study_prophylaxis" or final.get("record_type")=="discontinued":
            period_end=final_date-timedelta(days=1)
            course_status="documented_stop_or_transition"
    if period_end<first:
        return {"as_of":as_of.isoformat(),"available":False,"note":"No reconstructible prophylaxis prescription before the documented stop or transition."}
    if (period_end-first).days>730:
        return {"as_of":as_of.isoformat(),"available":False,"note":"History exceeds supported two-year review interval; reconcile dates."}
    plans={}
    hold_days=0
    for i,start in enumerate(starts):
        if start<first or start>period_end:continue
        last=min(period_end,starts[i+1]-timedelta(days=1) if i+1<len(starts) else period_end)
        group=meds[start]
        if len(group)!=1:
            warnings.add("Multiple same-day valganciclovir records; sequence unknown.")
            continue
        p=group[0]
        if p.get("indication")!="study_prophylaxis":continue
        end=as_date(p.get("end_on"))
        if end:last=min(last,end)
        for day in days_between(start,last):
            planned=planned_doses(p,day,start)
            if planned is not None:
                plans[day]=planned
                if p.get("record_type") in ("withheld","discontinued"):hold_days+=1
            else:warnings.add("Some prescription schedules cannot be reconstructed from structured dates and doses.")
    # Assessments are interval-based, not assumed to cover the period since the prior visit.
    intervals=[]
    for row in rows:
        if row.section!="D_adherence":continue
        p=row.payload
        status=p.get("exposure_status")
        assessed=as_date(p.get("last_assessed_on") or p.get("visit_on"))
        if not assessed or assessed>as_of:continue
        if status=="missed":
            start=as_date(p.get("episode_start_on"))
            end=as_date(p.get("episode_last_affected_on"))
        else:
            start=as_date(p.get("assessment_from_on"))
            end=as_date(p.get("assessment_through_on"))
        if not start or not end or end<start or end>assessed:
            if status in ("taken_as_prescribed","missed","incorrect_dose"):
                warnings.add("Some adherence records lack a complete explicit assessment interval.")
            continue
        if start<first or end>period_end:
            warnings.add("An adherence interval extends outside the reconstructed prescription history.")
            continue
        intervals.append((start,end,p))
    covered=set()
    known_missed=0
    known_missed_mg=0
    actual_doses=0
    actual_mg=0
    assessed_plan_doses=0
    assessed_plan_mg=0
    evaluated_intervals=0
    adherence_numerator=0
    adherence_denominator=0
    missed_mg_incomplete=False
    for i,(start,end,p) in enumerate(intervals):
        if any(i!=j and a<=end and b>=start for j,(a,b,_) in enumerate(intervals)):
            warnings.add("Overlapping adherence intervals excluded to prevent double counting.")
            continue
        days=list(days_between(start,end))
        if any(d not in plans for d in days):
            warnings.add("Adherence interval has an unknown prescribed schedule.")
            continue
        doses=[mg for d in days for mg in plans[d]]
        n=len(doses); mg=sum(doses)
        status=p.get("exposure_status")
        actual=None
        if status=="taken_as_prescribed":actual=(n,mg)
        elif status=="missed":
            missed=p.get("missed_doses"); unit=p.get("prescribed_dose_mg")
            if missed is None and p.get("miss_pattern")=="consecutive":
                missed=n  # All scheduled doses in explicitly documented consecutive interruption.
            elif p.get("miss_pattern")=="consecutive" and missed!=n:
                warnings.add("Consecutive interruption count disagrees with scheduled doses; reconcile dates and count.")
                continue
            if not isinstance(missed,int) or isinstance(missed,bool) or missed<0 or missed>n:
                warnings.add("Missed dose count is absent or exceeds reconstructed scheduled doses.")
                continue
            if missed==0:missed_mg=0
            elif missed==n:missed_mg=mg
            elif number(unit) and doses and all(x==unit for x in doses):missed_mg=missed*unit
            else:
                warnings.add("Missed mg cannot be determined for a variable dose regimen.")
                known_missed+=missed
                missed_mg_incomplete=True
                continue
            known_missed+=missed;known_missed_mg+=missed_mg
            if missed==n or p.get("remaining_doses_taken")=="yes":
                actual=(n-missed,mg-missed_mg)
        elif status=="incorrect_dose":
            ad,am=p.get("actual_interval_doses"),p.get("actual_interval_mg")
            if isinstance(ad,int) and not isinstance(ad,bool) and number(ad) and number(am):actual=(ad,am)
        if actual is not None:
            if status in ("taken_as_prescribed","missed"):
                adherence_numerator+=actual[0];adherence_denominator+=n
            covered.update(days);actual_doses+=actual[0];actual_mg+=actual[1]
            assessed_plan_doses+=n;assessed_plan_mg+=mg;evaluated_intervals+=1
    planned_n=sum(len(v) for v in plans.values())
    planned_mg=sum(sum(v) for v in plans.values())
    expected_days=(period_end-first).days+1
    complete=len(covered)==expected_days and len(plans)==expected_days
    return {"available":True,"as_of":as_of.isoformat(),"first_documented_on":first.isoformat(),"period_end_on":period_end.isoformat(),"course_status":course_status,
        "calendar_days":expected_days,"known_schedule_days":len(plans),"unknown_schedule_days":expected_days-len(plans),
        "documented_hold_or_stop_days":hold_days,"documented_prescribed_doses":planned_n,"documented_prescribed_mg":round(planned_mg,3),
        "documented_missed_doses":known_missed,"documented_missed_mg":None if missed_mg_incomplete else round(known_missed_mg,3),
        "assessed_days":len(covered),"assessed_intervals":evaluated_intervals,
        "assessed_prescribed_doses":assessed_plan_doses,"assessed_prescribed_mg":round(assessed_plan_mg,3),
        "assessed_actual_doses":actual_doses if evaluated_intervals else None,
        "assessed_actual_mg":round(actual_mg,3) if evaluated_intervals else None,
        "assessed_dose_adherence_percent":round(adherence_numerator*100/adherence_denominator,2) if adherence_denominator else None,
        "adherence_evaluable_prescribed_doses":adherence_denominator,
        "adherence_evaluable_taken_doses":adherence_numerator,
        "assessed_mg_exposure_percent":round(actual_mg*100/assessed_plan_mg,2) if assessed_plan_mg else None,
        "complete_documented_coverage":complete,"cumulative_actual_mg":round(actual_mg,3) if complete else None,
        "warnings":sorted(warnings),"note":"Prescription-derived plan and reported exposure only. Unknown intervals are not treated as adherent. Clinician-directed hold/stop days are not scheduled doses. No automatic inference from allocation, dispensing, or protocol duration."}

LAB_METRICS={
 "creatinine_mg_dl":("Creatinine","mg/dL"),
 "anc_per_ul":("ANC","/µL"),
 "hemoglobin_g_dl":("Haemoglobin","g/dL"),
 "tacrolimus_trough_ng_ml":("Tacrolimus trough","ng/mL"),
 "wbc_per_ul":("WBC","/µL"),
 "platelets_per_ul":("Platelets","/µL"),
}

def lab_trends(rows):
    """Keep independently sampled values; use dated lab records preferentially over visit snapshots."""
    by_metric=defaultdict(list)
    dedicated=set()
    for row in rows:
        if row.section=="N_laboratory":
            for key in LAB_METRICS:
                if number(row.payload.get(key)):dedicated.add((key,row.occurred_on))
    for row in rows:
        if row.section not in ("N_laboratory","E_followup","C_baseline"):continue
        for key in LAB_METRICS:
            value=row.payload.get(key)
            if key=="creatinine_mg_dl" and row.section=="C_baseline":value=row.payload.get("serum_creatinine_mg_dl")
            if not number(value):continue
            if row.section!="N_laboratory" and (key,row.occurred_on) in dedicated:continue
            by_metric[key].append({"on":row.occurred_on.isoformat(),"value":value,"entry_id":row.id,"section":row.section})
    return {key:{"label":label,"unit":unit,"points":sorted(by_metric[key],key=lambda p:(p["on"],p["entry_id"]))}
            for key,(label,unit) in LAB_METRICS.items()}
