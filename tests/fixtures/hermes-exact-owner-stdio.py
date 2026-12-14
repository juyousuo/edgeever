"""One synthetic stock-Hermes approval. Never connect to a network or run a command."""
from email.message import Message
import importlib.util
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from hermes_exact_owner_exchange import NativeOwnerExchange
from hermes_exact_owner_transport import Enrollment, ExactOwnerTransport, NAME, reviewed_action_digest


def request(op, **payload):
    print(json.dumps({"op": op, **payload}), flush=True)
    return json.loads(input())


class StdIoConnection:
    def __init__(self, host, port, timeout):
        assert host == "edgeever.test" and port is None and timeout <= 5
        self.headers = Message()
        self.headers["Content-Type"] = "application/json"

    def request(self, method, path, body, _headers):
        # The HTTP substitute never emits the credential, address, or a command.
        value = request("fixture_http", method=method, path=path, body=json.loads(body) if body else None)
        self.status = value["status"]
        self.body = json.dumps(value["body"]).encode()

    def getresponse(self):
        return self

    def read(self, limit):
        return self.body[:limit]

    def close(self):
        pass


spec = importlib.util.spec_from_file_location("stock_hermes_contract", sys.argv[1])
stock = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = stock
spec.loader.exec_module(stock)
native = stock.ApprovalRequest.create(
    command="Record one synthetic marker", description="Non-business simulated owner approval",
    pattern_key="fixture-only", pattern_keys=("fixture-only",), session_key="fixture-session",
    surface="gateway", allow_session=False, allow_permanent=False, timeout_seconds=15,
)
enrollment = Enrollment("ws_default", "fixture-owner", "FIXTURE-ONLY-001", 1, "fixture-session",
                        reviewed_action_digest(native.command, native.description, native.surface))
exchange = NativeOwnerExchange(
    origin="https://edgeever.test", credential=lambda: "eev_fixture_only_not_a_real_key",
    ready=lambda challenge, _: request("fixture_enrollment", digest=challenge.digest).get("ready") is True,
    deliver=lambda url, challenge: request("fixture_views", url=url, digest=challenge.digest), connect=StdIoConnection,
)
bridge = ExactOwnerTransport(enrollment, exchange)
bridge.observe_host_request(surface=f"transport:{NAME}", session_key="fixture-session",
                            request_id=native.request_id, request_digest=native.digest)
result = stock.invoke_approval_transport(bridge.present, native, timeout_seconds=15)
replay = bridge.present(native)
print(json.dumps({"op": "fixture_done", "choice": result.choice,
                  "continuationMarkers": int(result.choice == "once") + int(replay.choice == "once")}), flush=True)
