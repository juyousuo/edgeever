"""Offline fixtures; import the stock Hermes contract from an exact-source copy."""
import importlib.util
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Event
import unittest

from hermes_exact_owner_transport import (
    Enrollment, ExactOwnerTransport, NAME, OwnerDecision, PURPOSE, reviewed_action_digest,
)

spec = importlib.util.spec_from_file_location("stock_approval_transport", os.environ["HERMES_APPROVAL_TRANSPORT_SOURCE"])
stock = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = stock
spec.loader.exec_module(stock)

TIMESTAMP = 1_800_000_000_000
RECEIPT = "wi-00000000-0000-4000-8000-000000000009"


def request(session="isolated-jys", command="Record one synthetic marker"):
    return stock.ApprovalRequest.create(
        command=command, description="Fake WorkItem only", pattern_key="fixture", pattern_keys=("fixture",),
        session_key=session, surface="gateway", allow_session=True, allow_permanent=True, timeout_seconds=2,
    )


def observe(bridge, req, session="isolated-jys"):
    bridge.observe_host_request(surface=f"transport:{NAME}", session_key=session,
                                request_id=req.request_id, request_digest=req.digest)


def owner_decision(challenge, **kwargs):
    demo = OwnerDecision(RECEIPT, PURPOSE, "owner-fixture", challenge.digest, "once", TIMESTAMP, TIMESTAMP + 2000)
    return replace(demo, **kwargs)


class BridgeTests(unittest.TestCase):
    def make(self, exchange, req=None, clock=lambda: 0):
        req = req or request()
        enrollment = Enrollment("ws-fixture", "owner-fixture", "FAKE-WI", 1, "isolated-jys",
                                reviewed_action_digest(req.command, req.description, req.surface))
        return ExactOwnerTransport(enrollment, exchange, monotonic=clock, wall=lambda: TIMESTAMP/1000)

    def test_same_two_views_one_native_approval_through_stock_host(self):
        viewed, owner_clicked = Event(), Event()
        req = request()
        views = []

        def exchange(challenge, secs):
            assert 0 < secs <= 2
            for client in ("Hermes fixture", "Codync fixture"):
                views.append((client, challenge.digest))
            viewed.set()
            assert owner_clicked.wait(1)
            return owner_decision(challenge)

        bridge = self.make(exchange, req)
        observe(bridge, req)
        with ThreadPoolExecutor(max_workers=2) as pool:
            original = pool.submit(stock.invoke_approval_transport, bridge.present, req, timeout_seconds=2)
            self.assertTrue(viewed.wait(1))
            self.assertFalse(original.done())
            self.assertEqual(bridge.present(req).choice, "deny")
            owner_clicked.set()
            self.assertEqual(original.result(timeout=2), stock.ApprovalTransportResult("once"))
        self.assertEqual(len(views), 2)
        self.assertEqual(views[0][1], views[1][1])
        self.assertEqual(bridge.present(req).choice, "deny")

    def test_hook_must_match_exact_session_request_and_digest(self):
        req, calls = request(), []
        bridge = self.make(lambda ch, _: calls.append(ch), req)
        self.assertEqual(bridge.present(req).choice, "deny")
        observe(bridge, req, "different-session")
        self.assertEqual(bridge.present(req).choice, "deny")
        observe(bridge, req)
        self.assertEqual(bridge.present(replace(req, digest="a"*64)).choice, "deny")
        self.assertEqual(bridge.present(request()).choice, "deny")
        self.assertEqual(bridge.present(replace(req, command="Changed operation")).choice, "deny")
        self.assertEqual(calls, [])

    def test_never_treats_status_pilot_foreign_owner_or_broader_choice_as_consent(self):
        invalid = [
            lambda c: {"decision": "approve", "statusOnly": True},
            lambda c: owner_decision(c, purpose="workitem-pilot"),
            lambda c: owner_decision(c, owner_id="someone-else"),
            lambda c: owner_decision(c, challenge_digest="1"*64),
            lambda c: owner_decision(c, receipt_id="not-an-id"),
            lambda c: owner_decision(c, choice="always"),
            lambda c: owner_decision(c, choice="session"),
            lambda c: owner_decision(c, choice="deny"),
            lambda c: owner_decision(c, decided_at_ms=TIMESTAMP+1),
            lambda c: owner_decision(c, decided_at_ms=TIMESTAMP-1),
            lambda c: owner_decision(c, expires_at_ms=TIMESTAMP),
        ]
        for response in invalid:
            with self.subTest(response=response):
                req = request()
                bridge = self.make(lambda c, _: response(c), req)
                observe(bridge, req)
                self.assertEqual(bridge.present(req).choice, "deny")

    def test_lost_response_is_not_replayed(self):
        req, calls = request(), []
        def uncertain(challenge, _):
            calls.append(challenge.digest)
            raise TimeoutError("fixture receipt already spent")
        bridge = self.make(uncertain, req)
        observe(bridge, req)
        self.assertEqual(bridge.present(req).choice, "deny")
        self.assertEqual(bridge.present(req).choice, "deny")
        self.assertEqual(len(calls), 1)

    def test_expired_native_result_is_denied_even_with_owner_receipt(self):
        req, clock = request(), [0]
        def late(challenge, _):
            clock[0] = 3
            return owner_decision(challenge)
        bridge = self.make(late, req, lambda: clock[0])
        observe(bridge, req)
        self.assertEqual(bridge.present(req).choice, "deny")

    def test_host_registration_uses_observer_and_supported_transport_only(self):
        registered = []
        class Context:
            def register_hook(self, name, cb): registered.append(("hook", name, cb))
            def register_approval_transport(self, name, cb): registered.append(("transport", name, cb))
        bridge = self.make(lambda c, _: owner_decision(c))
        bridge.register(Context())
        self.assertEqual([(kind, name) for kind, name, _ in registered],
                         [("hook", "pre_approval_request"), ("transport", NAME)])

    def test_unavailable_native_once_option_never_contacts_owner_exchange(self):
        req = request()
        bridge = self.make(lambda *_: self.fail("unexpected exchange"), req)
        observe(bridge, req)
        self.assertEqual(bridge.present(replace(req, allowed_choices=("deny",))).choice, "deny")


if __name__ == "__main__":
    unittest.main()
