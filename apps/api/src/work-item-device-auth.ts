import type { AppContext, AuthContext, Bindings } from "./api-context";
import { isDemoModeEnabled } from "./demo-mode";
import { createId } from "./entity-utils";
import { parseNativeLane, type NativeLaneIdentity } from "./work-item-approval";
import { canUseDedicatedWorkItemToken, WORK_ITEM_NATIVE_SCOPE, WORK_ITEM_STATUS_SCOPE } from "./work-item-status-policy";

type Db = Bindings["storage"]["db"];
export type DevicePair = {
  requester_token_id: string;
  status_token_id: string;
  requester_public_key: string;
  status_public_key: string;
  revision: string;
  revoked_at: string | null;
};

const encoder = new TextEncoder(), maxBody = 4096;
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const url64 = (bytes:Uint8Array) => b64(bytes).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const decode64 = (val:string) => Uint8Array.from(atob(val),c=>c.charCodeAt(0));
const nowSeconds = () => Math.floor(Date.now()/1000);
const fields = '("@method" "@target-uri" "content-type" "content-digest")';
const escaped = fields.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
const signedParams = new RegExp('^'+escaped+';created=([0-9]{10});nonce="([A-Za-z0-9_-]{22})";keyid="(wd_[A-Za-z0-9_-]{43})";alg="ed25519";tag="edgeever-workitem-device-v1"$');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const readKey = (s:string) => {
  if (!/^[A-Za-z0-9_-]{43}$/.test(s)) throw new Error("Invalid public key encoding");
  const raw = decode64(s.replace(/-/g,"+").replace(/_/g,"/")+"=");
  if (raw.length!==32 || url64(raw)!==s) throw new Error("Noncanonical public key");
  return raw;
};
const asVerifyKey = (p:Uint8Array<ArrayBuffer>) => crypto.subtle.importKey("raw",p,"Ed25519",false,["verify"]);
const keyId = async (raw:Uint8Array<ArrayBuffer>) => "wd_"+url64(new Uint8Array(await crypto.subtle.digest("SHA-256",raw)));

export function readNativeDevicePair(db:Db,e:NativeLaneIdentity) {
  return db.prepare("SELECT requester_token_id,status_token_id,requester_public_key,status_public_key,revision,revoked_at " +
    "FROM work_item_native_device_pairs WHERE workspace_id=? AND owner_id=? AND lane_id=?")
    .bind(e.workspaceId,e.ownerId,e.laneId).first<DevicePair>();
}

export function parseDevicePairForm(form:URLSearchParams) {
  const action = form.get("action"), expected = form.get("revision");
  if (expected===null || (expected!=="" && !uuid.test(expected))) return null;
  if (action==="revoke" && expected!=="" && [...form.keys()].length===2) return {action,expected} as const;
  const requester=form.get("requesterKey"), status=form.get("statusKey");
  if (action!=="pair" || [...form.keys()].length!==4 || !requester || !status || requester===status) return null;
  return {action,expected,requester,status} as const;
}

export async function hasFreshDeviceOwnerSession(c:AppContext,identity:NativeLaneIdentity,now:number) {
  const actor=c.get("auth");
  if (!actor?.sessionId) return false;
  const threshold=new Date(now-10*60_000).toISOString(), end=new Date(now).toISOString();
  return Boolean(await c.env.storage.db.prepare("SELECT id FROM sessions WHERE id=? AND user_id=? AND revoked_at IS NULL "+
    "AND created_at>=? AND created_at<=? AND expires_at>?")
    .bind(actor.sessionId,identity.ownerId,threshold,end,end).first<{id:string}>());
}

function deviceChangeAudit(db:Db,e:NativeLaneIdentity,revision:string,verb:"paired"|"revoked",now:string) {
  return db.prepare("INSERT INTO audit_events(id,actor_type,actor_id,action,entity_type,entity_id,metadata_json,created_at) "+
    "SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM work_item_native_device_pairs "+
    "WHERE workspace_id=? AND owner_id=? AND lane_id=? AND revision=?)")
    .bind(createId("audit"),"user",e.ownerId,"workitem.devices."+verb,"work_item_device_pair",e.laneId,"{}",now,
      e.workspaceId,e.ownerId,e.laneId,revision);
}

export async function updateNativeDevicePair(db:Db,e:NativeLaneIdentity,form:NonNullable<ReturnType<typeof parseDevicePairForm>>,now:string) {
  if (form.action==="revoke") {
    const revision=crypto.randomUUID();
    const revoke=db.prepare("UPDATE work_item_native_device_pairs SET revoked_at=?,updated_at=?,revision=? " +
      "WHERE workspace_id=? AND owner_id=? AND lane_id=? AND revision=? AND revoked_at IS NULL RETURNING revision")
      .bind(now,now,revision,e.workspaceId,e.ownerId,e.laneId,form.expected);
    const [changed]=await db.batch([revoke,deviceChangeAudit(db,e,revision,"revoked",now)]);
    return Number(changed?.meta?.changes??0)===1 ? {revision} : null;
  }
  let a:string,b:string;
  try {
    const rawA=readKey(form.requester),rawB=readKey(form.status);
    // Parse both as Ed25519 public keys before installing any enrollment.
    [a,b] = await Promise.all([keyId(rawA),keyId(rawB),asVerifyKey(rawA),asVerifyKey(rawB)]).then(([a,b])=>[a,b]);
  } catch { return null; }

  const revision=crypto.randomUUID();
  const put=db.prepare("INSERT INTO work_item_native_device_pairs " +
    "(workspace_id,owner_id,lane_id,revision,requester_token_id,status_token_id,requester_public_key,status_public_key,updated_at,revoked_at) " +
    "SELECT ?,?,?,?,?,?,?,?,?,NULL WHERE ?='' OR EXISTS " +
    "(SELECT 1 FROM work_item_native_device_pairs WHERE workspace_id=? AND owner_id=? AND lane_id=? AND revision=?) " +
    "ON CONFLICT(workspace_id,owner_id,lane_id) DO UPDATE SET revision=excluded.revision,requester_token_id=excluded.requester_token_id," +
    "status_token_id=excluded.status_token_id,requester_public_key=excluded.requester_public_key,status_public_key=excluded.status_public_key," +
    "updated_at=excluded.updated_at,revoked_at=NULL WHERE work_item_native_device_pairs.revision=? RETURNING revision")
    .bind(e.workspaceId,e.ownerId,e.laneId,revision,a,b,form.requester,form.status,now,form.expected,
      e.workspaceId,e.ownerId,e.laneId,form.expected,form.expected);
  // If an earlier Worker is restored, it must not find a test pairing that
  // was already superseded. A failed compare-and-set leaves that pair intact.
  const clearLegacy=db.prepare("DELETE FROM work_item_native_pairs WHERE workspace_id=? AND owner_id=? AND lane_id=? " +
    "AND EXISTS(SELECT 1 FROM work_item_native_device_pairs WHERE workspace_id=? AND owner_id=? AND lane_id=? AND revision=?)")
    .bind(e.workspaceId,e.ownerId,e.laneId,e.workspaceId,e.ownerId,e.laneId,revision);
  const [changed]=await db.batch([put,clearLegacy,deviceChangeAudit(db,e,revision,"paired",now)]);
  return Number(changed?.meta?.changes??0)===1 ? {revision} : null;
}

async function requestBody(request:Request) {
  const declared=request.headers.get("content-length");
  if ((declared!==null && (!/^\d{1,5}$/.test(declared) || Number(declared)>maxBody)) || request.headers.has("content-encoding"))
    return null;
  if (!request.body) return new Uint8Array(0);
  const reader=request.body.getReader();
  if (!reader) return null;
  const bytes=new Uint8Array(maxBody);
  let offset=0;
  try {
    for (;;) {
      const {value,done}=await reader.read();
      if (done) return bytes.slice(0,offset);
      if (offset+value.length>maxBody) { void reader.cancel().catch(()=>{}); return null; }
      bytes.set(value,offset); offset+=value.length;
    }
  } catch { return null; }
}

/** Strict RFC 9421 profile for only the existing work-item device-facing routes.
 * No browser cookie, generic bearer token, OAuth extension, or private key enters this path. */
export async function authenticateWorkItemDevice(c:AppContext):Promise<AuthContext|null> {
  const {method,path,raw}=c.req;
  const env=c.env;
  const url=new URL(raw.url);
  if (!["GET","POST"].includes(method) || url.protocol!=="https:" || url.origin!==env.EDGE_EVER_WORK_ITEM_APPROVAL_ORIGIN
      || url.search || url.pathname!==path || isDemoModeEnabled(env.EDGE_EVER_DEMO_MODE)
      || env.EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT!==undefined || raw.headers.has("cookie") || raw.headers.has("authorization"))
    return null;
  const lane=parseNativeLane(env.EDGE_EVER_WORK_ITEM_NATIVE_LANE);
  if (!lane || !("laneId" in lane)) return null;
  // Reject the wrong endpoint before reading any data from D1.
  if (!canUseDedicatedWorkItemToken([WORK_ITEM_NATIVE_SCOPE],method,path)) return null;
  const input=raw.headers.get("signature-input");
  const signature=raw.headers.get("signature");
  const digest=raw.headers.get("content-digest");
  if (!input?.startsWith("workitem=") || input.length>300 ||
      !signature || !/^workitem=:[A-Za-z0-9+/]{86}==:$/.test(signature) ||
      !digest || !/^sha-256=:[A-Za-z0-9+/]{43}=:$/.test(digest) ||
      raw.headers.get("content-type")!=="application/json") return null;
  const param=input.slice("workitem=".length);
  const match=signedParams.exec(param);
  if (!match) return null;
  const [,at,nonce,id]=match;
  const now=nowSeconds(),created=Number(at);
  if (created<now-30 || created>now+5) return null;

  const db=env.storage.db;
  const pair=await db.prepare("SELECT d.requester_token_id,d.status_token_id,d.requester_public_key,d.status_public_key,d.revision,d.revoked_at "+
    "FROM work_item_native_device_pairs d JOIN workspace_members m ON m.workspace_id=d.workspace_id AND m.user_id=d.owner_id "+
    "JOIN users u ON u.id=d.owner_id WHERE d.workspace_id=? AND d.owner_id=? AND d.lane_id=? "+
    "AND d.revoked_at IS NULL AND m.role='owner' AND u.is_disabled=0")
    .bind(lane.workspaceId,lane.ownerId,lane.laneId).first<DevicePair>();
  if (!pair) return null;
  const native=id===pair.requester_token_id, status=id===pair.status_token_id;
  if (!native&&!status) return null;
  const scope=native?WORK_ITEM_NATIVE_SCOPE:WORK_ITEM_STATUS_SCOPE;
  if (!canUseDedicatedWorkItemToken([scope],method,path)) return null;
  const bytes=await requestBody(raw);
  if (!bytes || (method==="GET" && bytes.length)) return null;
  try {
    if (digest!=="sha-256=:"+b64(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)))+":") return null;
    const key=await asVerifyKey(readKey(native?pair.requester_public_key:pair.status_public_key));
    const data=encoder.encode('"@method": '+method+'\n"@target-uri": '+url.href+'\n"content-type": application/json\n"content-digest": '+digest+'\n"@signature-params": '+param);
    if (!await crypto.subtle.verify("Ed25519",key,decode64(signature.slice("workitem=:".length,-1)),data)) return null;
  } catch { return null; }

  if (method==="POST") {
    let verifiedBody:string;
    try { verifiedBody=new TextDecoder("utf-8",{fatal:true}).decode(bytes); } catch { return null; }
    // Signed mutations are one-time. The regular receipt/lease guard also runs
    // inside the actual business write, including when a device is replaced concurrently.
    const [,seen]=await db.batch([
      db.prepare("DELETE FROM work_item_device_write_proofs WHERE rowid IN ("+
        "SELECT rowid FROM work_item_device_write_proofs WHERE expires_at<? ORDER BY expires_at LIMIT 64)").bind(now),
      db.prepare("INSERT INTO work_item_device_write_proofs(device_id,nonce,expires_at) SELECT ?,?,? "+
        "WHERE (SELECT COUNT(*) FROM work_item_device_write_proofs WHERE device_id=? AND expires_at>=?)<16 "+
        "ON CONFLICT(device_id,nonce) DO NOTHING").bind(id,nonce,created+30,id,now),
    ]);
    if (Number(seen?.meta?.changes??0)!==1) return null;
    // Decode exactly the bytes that were signed. Do not re-read a streaming request.
    c.set("workItemDeviceBody",verifiedBody);
  }
  return {kind:"agent",actorType:"agent",actorId:id,tokenId:id,displayName:native?"Hermes device":"Codync device",
    username:id,workspaceId:lane.workspaceId,role:"member",scopes:[scope],notebookAccess:[]};
}
