import { createHash, createPublicKey, randomBytes, sign } from "node:crypto";

export const workItemPath = "/api/v1/work-item-approvals";
const uuid = "wi-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
export const receiptPattern = new RegExp("^"+uuid+"$");
const statusPath = new RegExp("^"+workItemPath+"/"+uuid+"/status$");
const claimPath = new RegExp("^"+workItemPath+"/"+uuid+"/claim$");
const fields = '("@method" "@target-uri" "content-type" "content-digest")';
const digest = (bytes, encoding) => createHash("sha256").update(bytes).digest(encoding);

export function validDeviceRoute(role, method, path) {
  if (!["hermes","codync"].includes(role)) return false;
  if (method==="GET" && statusPath.test(path)) return true;
  return role==="hermes" && method==="POST" && (path===workItemPath || claimPath.test(path));
}

export function deviceKeyInfo(key) {
  const publicKey=createPublicKey(key);
  const obj=publicKey.export({format:"jwk"});
  if (obj.kty!=="OKP" || obj.crv!=="Ed25519" || !/^[A-Za-z0-9_-]{43}$/.test(obj.x??""))
    throw new Error("An Ed25519 device key is required.");
  return {publicKey:obj.x, keyId:"wd_"+digest(Buffer.from(obj.x,"base64url"),"base64url")};
}

export function signedDeviceHeaders({role, method, origin, path, body="", privateKey,
                                      created=Math.floor(Date.now()/1000), nonce=randomBytes(16).toString("base64url")}) {
  const url=new URL(origin);
  if (url.protocol!=="https:" || url.username || url.password || url.origin!==origin
      || !validDeviceRoute(role,method,path) || typeof body!=="string" || Buffer.byteLength(body)>4096 || (method==="GET" && body)
      || !/^[A-Za-z0-9_-]{22}$/.test(nonce) || !Number.isSafeInteger(created) || !/^[0-9]{10}$/.test(String(created)))
    throw new Error("Outside the configured device role.");
  const {keyId}=deviceKeyInfo(privateKey);
  const contentDigest="sha-256=:"+digest(Buffer.from(body),"base64")+":";
  const params=fields+';created='+created+';nonce="'+nonce+'";keyid="'+keyId+'";alg="ed25519";tag="edgeever-workitem-device-v1"';
  const signed='"@method": '+method+'\n"@target-uri": '+origin+path+
    '\n"content-type": application/json\n"content-digest": '+contentDigest+'\n"@signature-params": '+params;
  return {"Content-Type":"application/json","Content-Digest":contentDigest,
    "Signature-Input":"workitem="+params,Signature:"workitem=:"+sign(null,Buffer.from(signed),privateKey).toString("base64")+":",
    Accept:"application/json","Cache-Control":"no-store"};
}

export async function scopedDeviceRequest({origin,role,method,path,body="",privateKey,fetcher=fetch, timeoutMs=4500}) {
  const headers=signedDeviceHeaders({origin,role,method,path,body,privateKey});
  const result=await fetcher(origin+path,{method,headers,body:method==="POST"?body:undefined,
    redirect:"error",credentials:"omit",signal:AbortSignal.timeout(timeoutMs)});
  const read=result.body?.getReader();
  const bytes=[];
  let size=0;
  const contentType=(result.headers.get("content-type")??"").split(";")[0].toLowerCase().trim();
  if (contentType!=="application/json" || !read) return {http:result.status,response:null};
  for (;;) {
    const part=await read.read();
    if (part.done) break;
    size+=part.value.byteLength;
    if (size>4096) {
      void read.cancel().catch(()=>{});
      return {http:result.status,response:null};
    }
    bytes.push(Buffer.from(part.value));
  }
  let parsed;
  try { parsed=JSON.parse(Buffer.concat(bytes).toString()); } catch { parsed=null; }
  const response=parsed && typeof parsed==="object" && !Array.isArray(parsed)?parsed:null;
  return {http:result.status,response};
}
