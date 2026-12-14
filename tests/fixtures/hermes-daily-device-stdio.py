"""Synthetic stock ABI bridge; all I/O is in the local test harness."""
import importlib.util
import json
from pathlib import Path
import sys

sys.path.insert(0,str(Path(__file__).resolve().parents[2]/"scripts"))
from hermes_daily_lane import DailyNativeLane, LocalViewer
from hermes_exact_owner_exchange import NativeLaneExchange
spec=importlib.util.spec_from_file_location("stock_approval",sys.argv[1])
stock=importlib.util.module_from_spec(spec)
sys.modules[spec.name]=stock
spec.loader.exec_module(stock)
source=sys.argv[2]

def roundtrip(event,**kw):
    print(json.dumps({"event":event,**kw},separators=(",",":")),flush=True)
    return json.loads(sys.stdin.readline())

def wrap(summary):
    return NativeLaneExchange(origin="https://edgeever.test",summary=summary,
        signed_request=lambda method,path,data,t: roundtrip("http",method=method,path=path,data=data),
        ready=lambda *_: True, deliver=lambda url,c: roundtrip("pending",url=url,digest=c.digest))

lane=DailyNativeLane(profile="daily",workspace_id="ws_default",owner_id="fixture-owner",
    current_viewer=lambda:LocalViewer("daily",source,"daily-session",True),
    ready_pair=lambda:roundtrip("ready").get("ok") is True,exchange_for_summary=wrap)
r=stock.ApprovalRequest.create(command="Increment one synthetic marker",description="Local stock ABI fixture",
    pattern_key="fixture",pattern_keys=("fixture",),session_key="daily-session",surface="gateway",
    allow_session=False,allow_permanent=False,timeout_seconds=30)
def observe():
    lane.observe(surface="transport:jys-workitem-once",session_key="daily-session",request_id=r.request_id,
        request_digest=r.digest,command=r.command,description=r.description)
observe()
result=stock.invoke_approval_transport(lane.present,r,timeout_seconds=30)
observe()
again=stock.invoke_approval_transport(lane.present,r,timeout_seconds=1)
print(json.dumps({"event":"done","choice":result.choice,"duplicate":again.choice,"markers":int(result.choice=="once")}),flush=True)
