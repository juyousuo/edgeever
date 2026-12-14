"""Opt-in process adapter for the stock Hermes native approval transport.

No session-wide grant, no changes to the built-in gate, no token transfer,
and no fallback to another approval surface after an ambiguous claim.
"""
from __future__ import annotations

import re
from threading import Lock
import time

if __package__:
    from .hermes_exact_owner_transport import (
        Enrollment, ExactOwnerTransport, NAME, _REQUEST_ID, _SHA, _match, reviewed_action_digest,
    )
else:
    from hermes_exact_owner_transport import (
        Enrollment, ExactOwnerTransport, NAME, _REQUEST_ID, _SHA, _match, reviewed_action_digest,
    )

_SCOPE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$")


class NativeLaneTransport:
    def __init__(self, *, workspace_id, owner_id, allow_session, exchange_for_summary,
                 monotonic=time.monotonic, wall=time.time):
        if (not _match(_SCOPE_ID, workspace_id) or not _match(_SCOPE_ID, owner_id)
                or not callable(allow_session) or not callable(exchange_for_summary)):
            raise ValueError("An explicit owner, local session policy and protected exchange are required")
        self._workspace = workspace_id
        self._owner = owner_id
        self._allow = allow_session
        self._exchange_for_summary = exchange_for_summary
        self._mono = monotonic
        self._wall = wall
        self._lock = Lock()
        self._observed = None
        self._busy = False
        self._spent = {}

    def register(self, context):
        context.register_hook("pre_approval_request", self.observe)
        context.register_approval_transport(NAME, self.present)

    def observe(self, *, surface=None, session_key=None, request_id=None, request_digest=None,
                command=None, description=None, **ignored):
        if (surface != f"transport:{NAME}" or not isinstance(session_key, str)
                or not 0 < len(session_key) <= 240 or not session_key.isprintable()
                or not _match(_REQUEST_ID, request_id) or not _match(_SHA, request_digest)
                or not isinstance(command, str) or not isinstance(description, str)
                or not 0 < len(command) <= 400 or not 0 < len(description) <= 160):
            return
        try:
            if self._allow(session_key) is not True:
                return
        except Exception:
            return
        with self._lock:
            now = self._mono()
            self._spent = {key: ends for key, ends in self._spent.items() if ends > now}
            if (not self._busy and request_id not in self._spent and len(self._spent) < 512
                    and (self._observed is None or now >= self._observed[0])):
                self._observed = (now + 5, session_key, request_id, request_digest, command, description)

    def present(self, request):
        denied = request.respond("deny")
        with self._lock:
            item = self._observed
            if (self._busy or item is None or self._mono() >= item[0]
                    or (request.request_id, request.digest, request.command, request.description) != item[2:]
                    or request.surface not in ("cli", "gateway")):
                return denied
            self._observed = None
            self._spent[request.request_id] = self._mono() + 300
            self._busy = True
        try:
            _, session, request_id, digest, command, description = item
            # Preserve the entire bounded command (escaped by the owner page), not an ambiguous truncation.
            printable_command = command.replace("\r\n", " ⏎ ").replace("\n", " ⏎ ")
            if not printable_command.isprintable() or not description.isprintable():
                return denied
            summary = f"{description}｜{printable_command}"
            if len(summary) > 480 or self._allow(session) is not True:
                return denied
            enrollment = Enrollment(self._workspace, self._owner, "JYS-NATIVE-"+request_id, 1, session,
                                    reviewed_action_digest(command, description, request.surface))
            stock_guard = ExactOwnerTransport(enrollment, self._exchange_for_summary(summary),
                                              monotonic=self._mono, wall=self._wall)
            stock_guard.observe_host_request(surface=f"transport:{NAME}", session_key=session,
                                             request_id=request_id, request_digest=digest)
            return stock_guard.present(request)
        except Exception:
            return denied
        finally:
            with self._lock:
                self._busy = False
