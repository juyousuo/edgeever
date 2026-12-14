"""JYS Windows default profile adapter. Select only after validating the real hosts.

No secret leaves the DPAPI/Node helper. This adapter never calls a generic
permission RPC, and only a signed-in human browser can decide each WorkItem.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from uuid import uuid4

if __package__:
    from .hermes_daily_lane import DailyNativeLane, LocalViewer
    from .hermes_exact_owner_exchange import NativeLaneExchange, _origin
else:
    from hermes_daily_lane import DailyNativeLane, LocalViewer
    from hermes_exact_owner_exchange import NativeLaneExchange, _origin

PATH="/api/v1/work-item-approvals"
RECEIPT=re.compile(r"wi-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
KEYS={"origin","workspaceId","ownerId","home","node"}
def _read_config(home, path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size>2048:
        raise ValueError("A local owner-created daily device configuration is required.")
    with path.open("rb") as f:
        raw=f.read(2049)
    cfg=json.loads(raw)
    if len(raw)>2048 or not isinstance(cfg,dict) or set(cfg)!=KEYS or not all(type(v) is str for v in cfg.values()):
        raise ValueError("Invalid daily site configuration.")
    if Path(cfg["home"]).resolve(strict=True)!=home or not Path(cfg["node"]).is_absolute():
        raise ValueError("This daily device is bound to one local Hermes profile.")
    _origin(cfg["origin"])
    return cfg


def _active_viewer(profile):
    from approval.context import is_viewer_turn_with_approver
    from hermes_cli.plugin_session import in_delegated_child, fork_origin, session_key, session_source, turn_origin
    admitted=(not in_delegated_child(include_subprocesses=True) and not fork_origin() and
              turn_origin() is None and is_viewer_turn_with_approver())
    return LocalViewer(profile,session_source(),session_key(),admitted)


class WindowsDailyDevice:
    def __init__(self, *, home, config_path, scripts, directory, runner=subprocess.run):
        self.home=Path(home).resolve(strict=True)
        self.cfg=_read_config(self.home,Path(config_path))
        self.node=Path(self.cfg["node"]).resolve(strict=True)
        self.scripts=Path(scripts).resolve(strict=True)
        self.script=(self.scripts/"edgeever-work-item-device-windows.mjs")
        if not self.node.is_file() or self.node.name.lower()!="node.exe" or not self.script.is_file() or self.script.is_symlink():
            raise ValueError("The verified local Node device helper is required.")
        self.directory=Path(directory).resolve(strict=True)
        self.profile="jys-daily-local"
        self.run=runner
        if not self.directory.is_dir():
            raise ValueError("Set up the protected device directory first.")

    def _call(self,role,method,path,data=None,timeout=7):
        if role not in ("hermes","codync") or method not in ("GET","POST"):
            raise ValueError("Unknown device route")
        if method=="GET":
            valid=path.startswith(PATH+"/") and path.endswith("/status") and bool(RECEIPT.fullmatch(path[len(PATH)+1:-7]))
            if not valid or data is not None: raise ValueError("Exact receipt status only")
        elif role!="hermes" or (path!=PATH and not (path.startswith(PATH+"/") and path.endswith("/claim")
             and RECEIPT.fullmatch(path[len(PATH)+1:-6]))):
            raise ValueError("Outside the requester route")
        raw=json.dumps(data,separators=(",",":"),ensure_ascii=False).encode() if data is not None else b""
        if len(raw)>4096 or timeout<=0: return {}
        safe_env={k:os.environ[k] for k in ("SystemRoot","WINDIR","LOCALAPPDATA","SYSTEMDRIVE","TEMP","TMP") if k in os.environ}
        try:
            out=self.run([str(self.node),str(self.script),"request",role,self.cfg["origin"],method,path],input=raw,
                env=safe_env,timeout=timeout,capture_output=True,cwd=str(self.scripts))
            if out.returncode!=0 or len(out.stdout)>4900: return {}
            doc=json.loads(out.stdout)
            return doc if type(doc) is dict else {}
        except (OSError,subprocess.SubprocessError,ValueError): return {}

    def paired(self):
        probe=PATH+"/wi-"+str(uuid4())+"/status"
        for role in ("hermes","codync"):
            response=self._call(role,"GET",probe)
            if response.get("http")!=404 or not isinstance(response.get("response"),dict) or response["response"].get("error",{}).get("message")!="Work item approval not found.":
                return False
        return True

    def publish(self,url,challenge):
        prefix=self.cfg["origin"]+PATH+"/"
        key=url.removeprefix(prefix)
        if not RECEIPT.fullmatch(key) or url!=prefix+key: raise ValueError("Unexpected owner link")
        value={"v":1,"origin":self.cfg["origin"],"receiptId":key,"taskId":challenge.task_id,
               "revision":challenge.version,"publishedAtMs":int(time.time()*1000)}
        # Only a public locator and the exact binding. No command, digest, cookie or secret.
        temp=self.directory/(".receipt-"+uuid4().hex)
        with temp.open("x",encoding="utf-8") as out: json.dump(value,out,separators=(",",":"))
        os.replace(temp,self.directory/"current-receipt.json")

    def exchange_for_summary(self,summary):
        def protected(method,path,data,timeout):
            out=self._call("hermes",method,path,data,timeout)
            return out.get("response") if out.get("http")==200 else None
        return NativeLaneExchange(origin=self.cfg["origin"],signed_request=protected,summary=summary,
            ready=lambda c,t: c.workspace_id==self.cfg["workspaceId"] and c.owner_id==self.cfg["ownerId"] and 0<t<=300,
            deliver=self.publish,sleep=lambda s:time.sleep(max(s,2.5)))

    def register(self,ctx):
        DailyNativeLane(profile=self.profile,workspace_id=self.cfg["workspaceId"],owner_id=self.cfg["ownerId"],
            current_viewer=lambda: _active_viewer(self.profile),ready_pair=self.paired,
            exchange_for_summary=self.exchange_for_summary).register(ctx)


def register(ctx):
    """Use in a locally installed plugin; explicit selection and fallback are separate settings."""
    from hermes_constants import get_hermes_home
    if sys.platform!="win32": raise ValueError("This kit is scoped to the JYS Windows host.")
    appdata=Path(os.environ["LOCALAPPDATA"]).resolve(strict=True)
    directory=appdata/"JYS-EdgeEver-Device"
    if not directory.is_dir() or directory.resolve(strict=True)!=directory:
        raise ValueError("The owner-controlled device directory is required.")
    home=Path(get_hermes_home()).resolve(strict=True)
    WindowsDailyDevice(home=home,config_path=directory/"hermes-profile.json",
        scripts=Path(__file__).resolve().parent,directory=directory).register(ctx)
