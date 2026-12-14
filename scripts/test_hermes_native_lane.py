"""No real credentials, sockets or approval decisions. Import the pinned Hermes ABI supplied by operator."""
from dataclasses import replace
import unittest

from hermes_exact_owner_exchange import NativeLaneExchange
from hermes_exact_owner_transport import Challenge
from hermes_native_lane import NativeLaneTransport
from test_hermes_exact_owner_transport import TIMESTAMP, owner_decision, request
from test_hermes_exact_owner_exchange import CLAIM, CREATE, FIXTURE, OBSERVED, FakeHTTPS, Reply


class NativeLaneTests(unittest.TestCase):
    def sample(self):
        self.calls = []
        def bind(summary):
            def exchange(challenge, _):
                self.calls.append((summary, challenge))
                return owner_decision(challenge)
            return exchange
        return NativeLaneTransport(workspace_id="ws-fixture", owner_id="owner-fixture",
                                   allow_session=lambda key: key=="isolated-jys", exchange_for_summary=bind,
                                   monotonic=lambda:0,wall=lambda:TIMESTAMP/1000)

    def admit(self, lane, req, session="isolated-jys"):
        lane.observe(surface="transport:jys-workitem-once", session_key=session,
                     request_id=req.request_id, request_digest=req.digest,
                     command=req.command, description=req.description)

    def test_successive_requests_require_fresh_exact_stock_human_receipts(self):
        lane=self.sample()
        a=request()
        b=request(command="Record a second standalone fixture marker")
        self.assertEqual(lane.present(a).choice,"deny")
        self.admit(lane,a)
        self.assertEqual(lane.present(a).choice,"once")
        self.admit(lane,a)
        self.assertEqual(lane.present(a).choice,"deny")
        self.admit(lane,b)
        self.assertEqual(lane.present(b).choice,"once")
        self.assertEqual(len(self.calls),2)
        self.assertNotEqual(self.calls[0][1].task_id,self.calls[1][1].task_id)
        self.assertIn("second standalone",self.calls[1][0])

    def test_changed_request_unknown_session_or_oversize_never_calls_exchange(self):
        lane=self.sample()
        a=request()
        self.admit(lane,a,"other")
        self.assertEqual(lane.present(a).choice,"deny")
        self.admit(lane,a)
        self.assertEqual(lane.present(replace(a,command="changed")).choice,"deny")
        self.assertEqual(lane.present(replace(a,surface="webhook")).choice,"deny")
        self.assertEqual(self.calls,[])
        other=self.sample()
        long=request(command="x"*401)
        self.admit(other,long)
        self.assertEqual(other.present(long).choice,"deny")
        self.assertEqual(self.calls,[])

    def test_native_lane_sends_summary_and_bound_deadline_only_on_issue(self):
        # The fixture consumes immediately and never touches a real service.
        deadline=118_000
        c=FakeHTTPS([Reply({**CREATE,"expiresAt":deadline}),Reply(OBSERVED),Reply(CLAIM)])
        links=[]
        exchange=NativeLaneExchange(summary="Review a local fixture marker",wall=lambda:100,
            origin="https://fixture.invalid",credential=lambda:"eev_fixture_only_not_a_real_key",
            ready=lambda *_:True,connect=c.connect,deliver=lambda url,_:links.append(url),
            monotonic=lambda:0,sleep=lambda _:None)
        out=exchange(FIXTURE,20)
        self.assertEqual(out.challenge_digest,FIXTURE.digest)
        self.assertEqual(c.calls[0][2],{"taskId":"FIXTURE","taskRevision":1,"instructionSha":FIXTURE.digest,
                                      "summary":"Review a local fixture marker","deadlineMs":deadline})
        self.assertNotIn("summary", c.calls[2][2])
        self.assertEqual(len(links),1)

    def test_rejects_a_server_lifetime_that_differs_from_the_host_deadline(self):
        c=FakeHTTPS([Reply({**CREATE,"expiresAt":118_001})])
        exchange=NativeLaneExchange(summary="Review a local fixture marker",wall=lambda:100,
            origin="https://fixture.invalid",credential=lambda:"eev_fixture_only_not_a_real_key",
            ready=lambda *_:True,connect=c.connect,
            deliver=lambda *_:self.fail("Wrong-deadline URL must not open"),monotonic=lambda:0,sleep=lambda _:None)
        self.assertIsNone(exchange(FIXTURE,20))
        self.assertEqual(len(c.calls),1)


if __name__ == "__main__":
    unittest.main()
