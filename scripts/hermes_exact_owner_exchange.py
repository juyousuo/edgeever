"""Pinned HTTPS client for an explicitly enrolled Hermes-native owner receipt.

The embedding host provides secure, one-purpose credentials and delivers one
owner URL to the two views. This module never moves native credentials, changes
enrollment, transmits commands, or performs an operator decision.
"""
from __future__ import annotations

from http.client import HTTPSConnection
import json
import math
import re
import time
from urllib.parse import urlsplit

from hermes_exact_owner_transport import MAX_SECONDS, OwnerDecision, PURPOSE, _RECEIPT, _match

_PATH = "/api/v1/work-item-approvals"
_MAX_REPLY = 4096
_CREDENTIAL = re.compile(r"eev_[A-Za-z0-9_-]{12,200}")


def _origin(text):
    parts = urlsplit(text)
    if (parts.scheme != "https" or not parts.hostname or parts.username is not None or parts.password is not None
            or parts.path or parts.query or parts.fragment or text != f"https://{parts.netloc}"
            or "%" in parts.netloc or any(c.isspace() for c in text)):
        raise ValueError("An explicit HTTPS origin is required")
    return parts.hostname, parts.port


class NativeOwnerExchange:
    """Create and claim once, and poll only the immutable receipt's status."""

    def __init__(self, *, origin, credential, deliver, ready, connect=HTTPSConnection,
                 monotonic=time.monotonic, sleep=time.sleep):
        self._host, self._port = _origin(origin)
        self._origin = origin
        self._credential = credential   # Callable; no read until exact trusted enrollment is ready.
        self._deliver = deliver
        self._ready = ready             # Trusted operator enrollment readback; never lets the request enroll itself.
        self._connect = connect
        self._mono = monotonic
        self._sleep = sleep

    def __call__(self, challenge, timeout):
        if not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or not 0 < timeout <= MAX_SECONDS:
            return None
        end = self._mono() + timeout
        if self._ready(challenge, timeout) is not True or self._mono() >= end:
            return None
        credential = self._credential()
        if not _match(_CREDENTIAL, credential):
            return None
        body = {"taskId": challenge.task_id, "taskRevision": challenge.version, "instructionSha": challenge.digest}
        created = self._request("POST", _PATH, credential, end, body)
        rid = created.get("id")
        if not _match(_RECEIPT, rid):
            return None
        path = f"{_PATH}/{rid}"
        if not self._identity(created, challenge, rid) or created.get("link") != path or created.get("state") != "pending":
            return None
        # This link is a location, not a credential or a form submission.
        self._deliver(self._origin + path, challenge)
        while self._mono() < end:
            status = self._request("GET", path + "/status", credential, end)
            if not self._identity(status, challenge, rid) or status.get("statusOnly") is not True:
                return None
            if status.get("state") == "approved":
                return self._claim(path, credential, challenge, rid, end, body)
            if status.get("state") != "pending":
                return None
            self._sleep(min(1.0, max(0, end - self._mono())))
        return None

    def _claim(self, path, credential, challenge, rid, end, body):
        result = self._request("POST", path + "/claim", credential, end, body)
        if (not self._identity(result, challenge, rid) or result.get("ownerId") != challenge.owner_id
                or result.get("statusOnly") is True or result.get("decision") != "approve"
                or result.get("source") != "edgeever-owner" or result.get("instructionSha") != challenge.digest):
            return None
        return OwnerDecision(rid, PURPOSE, challenge.owner_id, challenge.digest, "once",
                             result.get("decidedAt"), result.get("expiresAt"))

    @staticmethod
    def _identity(value, challenge, rid):
        return (value.get("id") == rid and value.get("taskId") == challenge.task_id
                and type(value.get("version")) is int and value["version"] == challenge.version
                and value.get("mode") == PURPOSE)

    def _request(self, method, path, credential, end, data=None):
        remaining = end - self._mono()
        if remaining <= 0:
            return {}
        con = self._connect(self._host, self._port, timeout=min(remaining, 5.0))
        headers = {"Authorization": f"Bearer {credential}", "Accept": "application/json", "Cache-Control": "no-store"}
        body = None
        if data is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(data, separators=(",", ":")).encode()
        try:
            con.request(method, path, body, headers)
            response = con.getresponse()
            if response.status != 200 or response.headers.get_content_type() != "application/json":
                return {}
            raw = response.read(_MAX_REPLY + 1)
            if len(raw) > _MAX_REPLY:
                return {}
            value = json.loads(raw)
            return value if isinstance(value, dict) else {}
        finally:
            con.close()
