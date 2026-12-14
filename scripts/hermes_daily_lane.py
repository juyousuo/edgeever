"""Opt-in supervisor for JYS's local Hermes Desktop/ACP approval transport.

The embedding host, not the request or Bot, supplies the actual profile, viewer
admission, secure credential providers, the exchange, and the owner notification.
No generic action gate, external prompt, or new credential scope is introduced.
"""
from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass
from http.client import HTTPSConnection
from threading import Lock
from uuid import uuid4

if __package__:
    from .hermes_exact_owner_exchange import _CREDENTIAL, _origin
    from .hermes_exact_owner_transport import NAME, _REQUEST_ID, _SHA, _match
    from .hermes_native_lane import NativeLaneTransport
else:
    from hermes_exact_owner_exchange import _CREDENTIAL, _origin
    from hermes_exact_owner_transport import NAME, _REQUEST_ID, _SHA, _match
    from hermes_native_lane import NativeLaneTransport


class BeforeIssueUnavailable(RuntimeError):
    """The stock host may use explicitly configured builtin fallback; no request was issued."""


@dataclass(frozen=True)
class LocalViewer:
    profile: str
    source: str
    session_key: str
    admission_has_approver: bool


def paired_readiness_probe(origin, requester, observer, *, connect=HTTPSConnection):
    """Confirm both pre-installed roles against one random nonexistent receipt.

    Only the precise post-authorization missing-receipt response is positive.
    Never reads a known business receipt, follows redirects, or creates a request.
    """
    host, port = _origin(origin)
    path = "/api/v1/work-item-approvals/wi-" + str(uuid4()) + "/status"
    for load in (requester, observer):
        con = None
        try:
            value = load()
            if not _match(_CREDENTIAL,value):
                return False
            con = connect(host,port,timeout=2.0)
            con.request("GET",path,headers={"Authorization":"Bearer "+value,"Accept":"application/json","Cache-Control":"no-store"})
            res = con.getresponse()
            if res.status != 404 or res.headers.get_content_type() != "application/json":
                return False
            body = res.read(1025)
            if len(body)>1024 or json.loads(body).get("error",{}).get("message") != "Work item approval not found.":
                return False
        except Exception:
            return False
        finally:
            if con:
                try:
                    con.close()
                except Exception:
                    pass
    return True


class DailyNativeLane:
    def __init__(self, *, profile, workspace_id, owner_id, current_viewer, ready_pair, exchange_for_summary,
                 monotonic=time.monotonic, wall=time.time):
        if not isinstance(profile,str) or not re.fullmatch(r"[A-Za-z0-9_./:-]+",profile):
            raise ValueError("Supply one trusted profile identifier")
        self._profile, self._viewer, self._ready_pair = profile,current_viewer,ready_pair
        self._workspace, self._owner, self._exchange = workspace_id,owner_id,exchange_for_summary
        self._clock, self._wall = monotonic,wall
        self._lock = Lock()
        self._pending = None
        self._spent = {}
        self._busy = False

    def register(self, ctx):
        ctx.register_hook("pre_approval_request",self.observe)
        ctx.register_approval_transport(NAME,self.present)

    def observe(self, *, surface=None, session_key=None, request_id=None, request_digest=None,
                command=None, description=None, **ignored):
        if (surface!=f"transport:{NAME}" or not _match(_REQUEST_ID,request_id)
            or not _match(_SHA,request_digest) or not isinstance(session_key,str) or not 0<len(session_key)<=240
            or not isinstance(command,str) or not isinstance(description,str)):
            return
        try:
            v=self._viewer()
            allowed=(isinstance(v,LocalViewer) and v.admission_has_approver is True and
                     v.profile==self._profile and v.source in ("gui","acp") and session_key==v.session_key)
        except Exception:
            allowed=False
        with self._lock:
            now=self._clock()
            self._spent={k:t for k,t in self._spent.items() if t>now}
            if self._busy or request_id in self._spent or len(self._spent)>=512:
                return
            if self._pending is None or now>=self._pending[0]:
                self._pending=(now+5,request_id,request_digest,session_key,command,description,allowed)

    def present(self, request):
        denied=request.respond("deny")
        start=self._clock()
        with self._lock:
            now=self._clock()
            p=self._pending
            if (self._busy or not p or now>=p[0] or
                (request.request_id,request.digest,request.command,request.description)!=(p[1],p[2],p[4],p[5])):
                return denied
            self._pending=None
            self._spent[request.request_id]=now+300
            self._busy=True
        try:
            # Phase 1 deliberately has no create/claim calls. A stock fallback is
            # allowed only here; ambiguous or denied requests in phase 2 never fall back.
            if not p[6] or request.surface not in ("cli","gateway"):
                raise BeforeIssueUnavailable("The original approval surface is required.")
            if not 0<len(p[4])<=400 or not 0<len(p[5])<=160:
                raise BeforeIssueUnavailable("The original approval surface is required.")
            try:
                available=self._ready_pair() is True
            except Exception:
                available=False
            if not available:
                raise BeforeIssueUnavailable("The original approval surface is required.")
            def bounded_exchange(summary):
                exchange=self._exchange(summary)

                def run(challenge, timeout):
                    left=min(timeout,request.timeout_seconds-(self._clock()-start))
                    # Account for the daily preflight before issuing the immutable deadline.
                    return exchange(challenge,left) if left>0 else None
                return run

            try:
                inner=NativeLaneTransport(workspace_id=self._workspace,owner_id=self._owner,
                    allow_session=lambda key: key==p[3],exchange_for_summary=bounded_exchange,
                    monotonic=self._clock,wall=self._wall)
                inner.observe(surface=f"transport:{NAME}",session_key=p[3],request_id=p[1],
                              request_digest=p[2],command=p[4],description=p[5])
                return inner.present(request)
            except Exception:
                return denied
        finally:
            with self._lock:
                self._busy=False
