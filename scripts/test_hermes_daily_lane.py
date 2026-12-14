"""Synthetic cases for the daily adapter; no production calls or credentials."""
import unittest
from dataclasses import replace
from hermes_daily_lane import BeforeIssueUnavailable, DailyNativeLane, LocalViewer, paired_readiness_probe
from test_hermes_exact_owner_transport import TIMESTAMP, owner_decision, request, stock


class DailyLaneTests(unittest.TestCase):
    def setup_lane(self, viewer=LocalViewer("daily","gui","local-owner",True), ready=True, present=None):
        self.exchange=[]

        def build(summary):
            def exchange(c, _):
                self.exchange.append((summary,c.task_id))
                return present(c) if present else owner_decision(c)
            return exchange

        return DailyNativeLane(profile="daily",workspace_id="fixture-ws",owner_id="owner-fixture",
            current_viewer=lambda:viewer,ready_pair=lambda:ready,exchange_for_summary=build,
            monotonic=lambda:0,wall=lambda:TIMESTAMP/1000)

    def observe(self,lane,r,session="local-owner"):
        lane.observe(surface="transport:jys-workitem-once",session_key=session,request_id=r.request_id,
                     request_digest=r.digest,command=r.command,description=r.description)

    def test_desktop_and_acp_each_use_one_short_lived_receipt(self):
        for v in ("gui","acp"):
            lane=self.setup_lane(LocalViewer("daily",v,"local-owner",True))
            r=request(session="local-owner")
            self.observe(lane,r)
            self.assertEqual(lane.present(r).choice,"once")
            self.observe(lane,r)
            self.assertEqual(lane.present(r).choice,"deny")
            self.assertEqual(len(self.exchange),1)

    def test_wrong_viewer_and_expired_pair_fall_back_only_before_issue(self):
        for viewer,ready in [(LocalViewer("other","gui","local-owner",True),True),
                             (LocalViewer("daily","acp","local-owner",False),True),
                             (LocalViewer("daily","telegram","local-owner",True),True),
                             (LocalViewer("daily","gui","local-owner",True),False)]:
            lane=self.setup_lane(viewer,ready=ready)
            r=request(session="local-owner")
            self.observe(lane,r)
            with self.assertRaises(BeforeIssueUnavailable):
                lane.present(r)
            self.assertEqual(lane.present(r).choice,"deny")
            self.assertEqual(self.exchange,[])

    def test_stock_host_sees_unavailable_before_issue_but_denial_after_ambiguity(self):
        def ambiguous(_):
            raise OSError("synthetic lost response")
        r=request(session="local-owner")
        lane=self.setup_lane(ready=False)
        self.observe(lane,r)
        stock_result=stock.invoke_approval_transport(lane.present,r,timeout_seconds=2)
        self.assertEqual(stock_result.choice,"deny")
        self.assertIsNotNone(stock_result.failure)
        lane=self.setup_lane(present=ambiguous)
        self.observe(lane,r)
        stock_result=stock.invoke_approval_transport(lane.present,r,timeout_seconds=2)
        self.assertEqual(stock_result.choice,"deny")
        self.assertIsNone(stock_result.failure)
        self.assertEqual(len(self.exchange),1)

    def test_modified_request_is_denied_not_fallback(self):
        lane=self.setup_lane()
        r=request(session="local-owner")
        self.observe(lane,r)
        self.assertEqual(lane.present(replace(r,command="changed")).choice,"deny")
        self.assertEqual(self.exchange,[])

    def test_readiness_probe_is_two_gets_to_same_unknown_receipt(self):
        reads=[]
        class Reply:
            status=404
            headers=type("H",(),{"get_content_type":lambda _:"application/json"})()
            def read(self,max_bytes): return b'{"error":{"message":"Work item approval not found."}}'
        class Conn:
            def __init__(self,host,port,timeout):
                assert host=="example.test" and port is None
            def request(self,method,path,headers):
                reads.append((method,path))
            def getresponse(self):return Reply()
            def close(self): pass
        self.assertTrue(paired_readiness_probe("https://example.test",lambda:"eev_dummyfixture0123456",lambda:"eev_otherfixture0123456",connect=Conn))
        self.assertEqual(len(reads),2)
        self.assertEqual(reads[0],reads[1])
        self.assertEqual(reads[0][0],"GET")
        Reply.status=403
        self.assertFalse(paired_readiness_probe("https://example.test",lambda:"eev_dummyfixture0123456",lambda:"eev_otherfixture0123456",connect=Conn))
        self.assertEqual(len(reads),3)


if __name__=="__main__":
    unittest.main()
