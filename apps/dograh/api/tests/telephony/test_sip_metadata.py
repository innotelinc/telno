"""Provider webhook normalization keeps carrier and SIP identifiers separate."""

import pytest

from api.services.telephony.providers.twilio.provider import TwilioProvider

SIP_CALL_ID = "B3tExKsHfHt96HSkBX96iOaeH9fB"
CORRELATION_ID = "6c38334da5ca4c868cc9ee0ba2a2b852"


def test_twilio_normalizes_live_sip_domain_webhook():
    webhook = {
        "SipDomain": "tuner-sim-test.sip.twilio.com",
        "ApiVersion": "2010-04-01",
        "From": "sip:+15550001111@project.sip.livekit.cloud",
        "To": "sip:tuner-sim@tuner-sim-test.sip.twilio.com",
        "Direction": "inbound",
        "AccountSid": "ACxxxxxxxx",
        "SipDomainSid": "SDxxxxxxxx",
        "SipCallId": SIP_CALL_ID,
        "CallSid": "CA8e7407250cb9282ca05d6f5c43f1872e",
        "SipSourceIp": "203.0.113.10",
        "SipHeader_X-Correlation-Id": CORRELATION_ID,
        "SipHeader_X-LiveKit-Room": "sim-6c38334d",
    }
    normalized = TwilioProvider.parse_inbound_webhook(webhook)
    assert normalized.call_id == webhook["CallSid"]
    assert normalized.sip_call_id == SIP_CALL_ID
    assert normalized.sip_headers == {
        "X-Correlation-Id": CORRELATION_ID,
        "X-LiveKit-Room": "sim-6c38334d",
    }
    assert normalized.raw_data == webhook


@pytest.mark.parametrize("sip_call_id", [None, "", [None, ""], 42])
def test_twilio_does_not_use_correlation_marker_as_call_id(sip_call_id):
    normalized = TwilioProvider.parse_inbound_webhook(
        {
            "SipCallId": sip_call_id,
            "SipHeader_X-Correlation-Id": CORRELATION_ID,
        }
    )
    assert normalized.sip_call_id is None
    assert normalized.sip_headers == {"X-Correlation-Id": CORRELATION_ID}


@pytest.mark.parametrize(
    "webhook",
    [
        {
            "CallSid": "CA123",
            "From": "+15550001111",
            "To": "+15550002222",
            "Direction": "inbound",
        },
        {"SessionData": {"callIds": [SIP_CALL_ID]}},
    ],
)
def test_twilio_without_sip_fields_reports_nothing(webhook):
    normalized = TwilioProvider.parse_inbound_webhook(webhook)
    assert normalized.sip_call_id is None
    assert normalized.sip_headers == {}
