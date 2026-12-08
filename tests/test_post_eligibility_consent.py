"""Synthetic regression for the actual post-eligibility consent handoff."""
from fastapi.testclient import TestClient

from test_foundation import app, auth, fresh_db  # noqa: F401 — isolated DB fixture
from app.trial_api import INCLUSION_ITEMS, EXCLUSION_ITEMS


def test_clinical_eligibility_then_signed_consent_then_enrollment():
    with TestClient(app) as admin:
        h = auth(admin)
        person = admin.post('/api/patients', headers=h, json={
            'name': 'Synthetic staged-consent participant',
            'cr_number': 'TEST-POST-CONSENT-01',
            'transplant_date': '2026-10-01'})
        assert person.status_code == 200, person.text
        patient_id = person.json()['id']
        staff = admin.post('/api/users', headers=h, json={
            'username': 'stagedconsentpi', 'display_name': 'Synthetic staged consent PI',
            'role': 'pi', 'password': 'SyntheticStagedConsentPassword123!'})
        assert staff.status_code == 200, staff.text

    with TestClient(app) as pi:
        h = auth(pi, 'stagedconsentpi', 'SyntheticStagedConsentPassword123!')
        screening = pi.post('/api/trial/screening', headers=h, json={
            'patient_id': patient_id, 'screening_on': '2026-10-02',
            'donor_cmv_igg': 'positive', 'recipient_cmv_igg': 'positive',
            'donor_type': 'living', 'ratg_induction': True})
        assert screening.status_code == 200, screening.text
        sid = screening.json()['id']
        assert screening.json()['consent_recorded'] is False

        consent_url = f'/api/trial/subjects/{sid}/consent'
        signed = {
            'consent_on': '2026-10-02', 'consent_version': 'ICF v3',
            'pis_version': 'PIS v3', 'consent_language': 'Telugu',
            'consent_obtained_by': 'Synthetic investigator',
            'signed_consent_source_ref': 'TEST-SIGNED-ICF',
            'signed_consent_confirmed': True,
        }
        assert pi.post(consent_url, headers=h, json=signed).status_code == 422

        incl = {key: True for key in INCLUSION_ITEMS}
        incl['written_consent'] = False
        assessment = pi.put(f'/api/trial/subjects/{sid}/eligibility', headers=h, json={
            'inclusion': incl,
            'exclusion': {key: False for key in EXCLUSION_ITEMS},
            'age_years': 50, 'anc_per_ul': 3000,
            'platelets_per_ul': 180000, 'hemoglobin_g_dl': 11,
            'crcl_cg_ml_min': 68,
            'baseline_cbc_on': '2026-10-02',
            'reviewed_on': '2026-10-02',
            'signed_source_reference': 'TEST-CLINICAL-ELIGIBILITY'})
        assert assessment.status_code == 200, assessment.text
        assert assessment.json()['eligible'] is False
        assert assessment.json()['pending_consent'] is True

        enroll_url = f'/api/trial/subjects/{sid}/enroll'
        enrollment = {
            'enrolled_on': '2026-10-03', 'pcr_anchor_on': '2026-10-01',
            'pcr_anchor_basis': 'transplant_date',
            'protocol_reference': 'Protocol-v5',
            'reviewed_eligibility_and_consent': True,
            'approved_visit_anchor': True,
        }
        assert pi.post(enroll_url, headers=h, json=enrollment).status_code == 422

        saved = pi.post(consent_url, headers=h, json=signed)
        assert saved.status_code == 200, saved.text
        assert saved.json()['consent_recorded'] is True
        assert saved.json()['eligible'] is True
        assert pi.post(consent_url, headers=h, json=signed).status_code == 409

        review = pi.get(f'/api/trial/subjects/{sid}/eligibility')
        assert review.status_code == 200, review.text
        recorded = review.json()['eligibility']
        assert recorded['inclusion']['written_consent'] is True
        assert recorded['baseline']['is_eligible'] is True
        assert recorded['reviewed_on'] == '2026-10-02'
        assert recorded['baseline']['clinical_review_original_on'] == '2026-10-02'
        assert pi.post(enroll_url, headers=h, json=enrollment).status_code == 200
