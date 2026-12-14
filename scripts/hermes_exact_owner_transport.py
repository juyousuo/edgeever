"""Single WorkItem bridge for Hermes's supported human approval transport.

This is an importable host adapter, not a plugin entry point, RPC or CLI. The
host must provide an authenticated, single-use owner decision exchange. The
current WorkItem pilot/status routes are deliberately not such an exchange.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
import json
import math
import re
from threading import Lock
import time

NAME = "jys-workitem-once"
PURPOSE = "hermes-native-once"
MAX_SECONDS = 300
_REQUEST_ID = re.compile(r"[a-f0-9]{32}")
_SHA = re.compile(r"[a-f0-9]{64}")
_RECEIPT = re.compile(r"wi-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")


def _match(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _digest(fields):
    return sha256(json.dumps(fields, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def reviewed_action_digest(command: str, description: str, surface: str) -> str:
    """Digest the redacted display strings reviewed by the local operator."""
    return _digest(["jys-hermes-action-v1", command, description, surface])


@dataclass(frozen=True)
class Enrollment:
    workspace_id: str
    owner_id: str
    task_id: str
    version: int
    session_key: str
    action_digest: str

    def __post_init__(self):
        text_fields = (self.workspace_id, self.owner_id, self.task_id, self.session_key)
        if (not all(isinstance(v, str) and 0 < len(v) <= 240 and v.isprintable() for v in text_fields)
                or type(self.version) is not int or self.version < 1
                or not _match(_SHA, self.action_digest)):
            raise ValueError("An exact local enrollment is required")


@dataclass(frozen=True)
class Challenge:
    workspace_id: str
    owner_id: str
    task_id: str
    version: int
    request_id: str
    request_digest: str
    action_digest: str

    @property
    def digest(self):
        return _digest([PURPOSE, self.workspace_id, self.owner_id, self.task_id, self.version,
                        self.request_id, self.request_digest, self.action_digest])


@dataclass(frozen=True)
class OwnerDecision:
    """Returned by the trusted host exchange after authenticating and consuming the owner receipt."""

    receipt_id: str
    purpose: str
    owner_id: str
    challenge_digest: str
    choice: str
    decided_at_ms: int
    expires_at_ms: int


class ExactOwnerTransport:
    """One in-process invitation; never acquires a gateway ticket or calls native RPC.

    Install only in an explicitly selected, isolated Hermes profile. The exchange
    must surface one owner page to both clients, require a live browser owner
    decision, and atomically consume that exact receipt. A Codync status payload,
    model response or WorkItem pilot grant is not a decision. Keep all credentials
    and authenticated transports outside this class.
    """

    def __init__(self, enrollment, exchange, *, monotonic=time.monotonic, wall=time.time):
        if not isinstance(enrollment, Enrollment) or not callable(exchange):
            raise TypeError("Trusted enrollment and owner exchange are required")
        self._enrollment = enrollment
        self._exchange = exchange
        self._mono = monotonic
        self._wall = wall
        self._lock = Lock()
        self._observed = None
        self._used = False
        self._until = self._mono() + MAX_SECONDS

    def register(self, context):
        context.register_hook("pre_approval_request", self.observe_host_request)
        context.register_approval_transport(NAME, self.present)

    def observe_host_request(self, *, surface=None, session_key=None, request_id=None,
                             request_digest=None, **ignored):
        # Only the synchronous host hook knows the canonical session key.
        if (surface != f"transport:{NAME}" or session_key != self._enrollment.session_key
                or not _match(_REQUEST_ID, request_id) or not _match(_SHA, request_digest)):
            return
        with self._lock:
            if not self._used and self._observed is None and self._mono() < self._until:
                self._observed = (request_id, request_digest)

    def present(self, request):
        denied = request.respond("deny")
        started = int(self._wall() * 1_000)
        deadline = self._reserve(request)
        if deadline is None:
            return denied
        e = self._enrollment
        challenge = Challenge(e.workspace_id, e.owner_id, e.task_id, e.version,
                              request.request_id, request.digest, e.action_digest)
        try:
            result = self._exchange(challenge, max(0.0, deadline - self._mono()))
        except Exception:
            # An ambiguous consumption is never retried or re-routed.
            return denied
        now = int(self._wall() * 1_000)
        if (self._mono() >= deadline or not isinstance(result, OwnerDecision)
                or not _match(_RECEIPT, result.receipt_id) or result.purpose != PURPOSE
                or result.owner_id != e.owner_id or result.challenge_digest != challenge.digest
                or result.choice != "once" or type(result.decided_at_ms) is not int
                or type(result.expires_at_ms) is not int
                or not (started <= result.decided_at_ms <= now < result.expires_at_ms)
                or result.expires_at_ms - started > MAX_SECONDS * 1_000):
            return denied
        return request.respond("once")

    def _reserve(self, request):
        duration = request.timeout_seconds
        if (request.schema_version != 1 or "once" not in request.allowed_choices
                or type(duration) not in (int, float) or not math.isfinite(duration) or duration <= 0
                or reviewed_action_digest(request.command, request.description, request.surface)
                    != self._enrollment.action_digest):
            return None
        with self._lock:
            now = self._mono()
            if self._used or self._observed != (request.request_id, request.digest) or now >= self._until:
                return None
            self._used = True
            return min(self._until, now + duration)
