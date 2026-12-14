"""Transport fixtures: scripted HTTP responses, no sockets or real credentials."""
from email.message import Message
import json
import unittest

from hermes_exact_owner_exchange import NativeOwnerExchange
from hermes_exact_owner_transport import Challenge, PURPOSE

BASE = "/api/v1/work-item-approvals"
RID = "wi-00000000-0000-4000-8000-000000000009"
FIXTURE = Challenge("ws", "owner", "FIXTURE", 1, "2"*32, "3"*64, "4"*64)
IDENTITY = {"id": RID, "taskId": FIXTURE.task_id, "version": 1, "mode": PURPOSE}
CREATE = {**IDENTITY, "link": BASE + "/" + RID, "state": "pending"}
CLAIM = {**IDENTITY, "ownerId": "owner", "instructionSha": FIXTURE.digest, "source": "edgeever-owner",
         "decision": "approve", "decidedAt": 1000, "expiresAt": 2000}
OBSERVED = {**IDENTITY, "statusOnly": True, "state": "approved"}


class Reply:
    def __init__(self, value, status=200):
        self.body = json.dumps(value).encode()
        self.status = status
        self.headers = Message()
        self.headers["Content-Type"] = "application/json"

    def read(self, size):
        return self.body[:size]


class FakeHTTPS:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.calls = []
        self.closed = 0

    def connect(self, host, port, timeout):
        assert (host, port) == ("fixture.invalid", None)
        assert 0 < timeout <= 5
        return self

    def request(self, method, path, body, headers):
        assert headers["Authorization"].startswith("Bearer eev_")
        self.calls.append((method, path, json.loads(body) if body else None))

    def getresponse(self):
        reply = next(self.responses)
        if isinstance(reply, Exception):
            raise reply
        return reply

    def close(self):
        self.closed += 1


class ExchangeTests(unittest.TestCase):
    def make(self, replies, ready=lambda *_: True, credential=lambda: "eev_fixture_only_not_a_real_key"):
        self.c = FakeHTTPS(replies)
        self.links = []
        self.clock = 0
        return NativeOwnerExchange(
            origin="https://fixture.invalid", credential=credential, ready=ready, connect=self.c.connect,
            deliver=lambda url, challenge: self.links.append((url, challenge.digest)),
            monotonic=lambda: self.clock, sleep=self.advance,
        )

    def advance(self, seconds):
        self.clock += seconds

    def test_one_https_link_and_claim_after_status_is_authorized(self):
        exchange = self.make([Reply(CREATE), Reply({**OBSERVED, "state": "pending"}), Reply(OBSERVED), Reply(CLAIM)])
        self.assertEqual(exchange(FIXTURE, 3).challenge_digest, FIXTURE.digest)
        self.assertEqual(self.links, [("https://fixture.invalid" + CREATE["link"], FIXTURE.digest)])
        self.assertEqual([c[0] for c in self.c.calls], ["POST", "GET", "GET", "POST"])
        self.assertEqual(self.c.calls[0][2], {"taskId": "FIXTURE", "taskRevision": 1, "instructionSha": FIXTURE.digest})
        self.assertEqual(self.c.calls[-1][1], CREATE["link"] + "/claim")
        self.assertEqual(self.c.closed, 4)

    def test_no_credential_or_network_until_exact_enrollment_is_ready(self):
        call = lambda: self.fail("must not read a credential")
        exchange = self.make([], ready=lambda *_: False, credential=call)
        self.assertIsNone(exchange(FIXTURE, 3))
        self.assertEqual(self.c.calls, [])

    def test_foreign_link_and_redirects_never_open_in_a_view(self):
        for reply in [Reply({**CREATE, "link": "https://other.invalid/anything"}), Reply({}, 307)]:
            exchange = self.make([reply])
            self.assertIsNone(exchange(FIXTURE, 3))
            self.assertEqual(len(self.c.calls), 1)
            self.assertEqual(self.links, [])

    def test_claim_never_accepts_pilot_wrong_owner_or_status_data(self):
        for overrides in [{"mode": "workitem-pilot"}, {"ownerId": "another"}, {"statusOnly": True}]:
            exchange = self.make([Reply(CREATE), Reply(OBSERVED), Reply({**CLAIM, **overrides})])
            self.assertIsNone(exchange(FIXTURE, 3))
            self.assertEqual(len(self.c.calls), 3)

    def test_deny_expiry_and_ambiguous_claim_never_trigger_another_post(self):
        for state in ("denied", "expired", "claimed"):
            exchange = self.make([Reply(CREATE), Reply({**OBSERVED, "state": state})])
            self.assertIsNone(exchange(FIXTURE, 3))
            self.assertEqual([c[0] for c in self.c.calls], ["POST", "GET"])
        exchange = self.make([Reply(CREATE), Reply(OBSERVED), TimeoutError("fixture lost response")])
        with self.assertRaises(TimeoutError):
            exchange(FIXTURE, 3)
        self.assertEqual([c[0] for c in self.c.calls], ["POST", "GET", "POST"])

    def test_expired_wait_has_no_claim(self):
        exchange = self.make([Reply(CREATE), Reply({**OBSERVED, "state": "pending"})])
        self.assertIsNone(exchange(FIXTURE, 0.1))
        self.assertEqual([c[0] for c in self.c.calls], ["POST", "GET"])


if __name__ == "__main__":
    unittest.main()
