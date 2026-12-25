import http from "node:http";
import https from "node:https";
import { pathToFileURL } from "node:url";
import { isIP } from "node:net";

const HOP = new Set(["connection","keep-alive","proxy-authenticate","proxy-authorization","te","trailer","transfer-encoding","upgrade"]);
const AUTH_PATHS = new Set(["/api/auth/bridge","/api/auth/deprovision"]);

function exactOrigin(value, label) {
  let u;
  try { u = new URL(value); } catch { throw new Error(label + " is invalid"); }
  if (u.origin !== value || !["https:","http:"].includes(u.protocol)) throw new Error(label + " must be an exact HTTP(S) origin");
  return u.origin;
}
function upstreamUrl(value) {
  let u;
  try { u = new URL(value); } catch { throw new Error("DSH_UPSTREAM_ORIGIN is invalid"); }
  const local = ["localhost","127.0.0.1","::1"].includes(u.hostname);
  if (!["https:","http:"].includes(u.protocol) || (u.protocol !== "https:" && !local)
    || u.username || u.password || u.pathname !== "/" || u.search || u.hash) {
    throw new Error("DSH_UPSTREAM_ORIGIN must be an HTTPS origin (HTTP only for loopback tests)");
  }
  return u;
}
function parsedRequestUrl(req) {
  const raw = req.url || "/";
  if (!raw.startsWith("/") || raw.startsWith("//") || /[\r\n\\]/.test(raw)) {
    throw Object.assign(new Error("invalid_request_path"), { statusCode: 400 });
  }
  const u = new URL(raw, "http://proxy.invalid");
  if (u.origin !== "http://proxy.invalid") throw Object.assign(new Error("invalid_request_path"), { statusCode: 400 });
  return u;
}
function isSameOrigin(req, origin) {
  const host = String(req.headers.host || "").toLowerCase();
  return Boolean(host && (origin === "https://" + host || origin === "http://" + host));
}
function sendJson(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {"content-type":"application/json; charset=utf-8","content-length":Buffer.byteLength(data),"cache-control":"no-store","x-content-type-options":"nosniff",...headers});
  res.end(data);
}
function cors(origin) {
  return {"access-control-allow-origin":origin,"access-control-allow-credentials":"true","access-control-allow-methods":"GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS","access-control-allow-headers":"content-type, authorization, x-requested-with","access-control-max-age":"600","vary":"Origin"};
}
function requestHeaders(req, upstream, origin) {
  const headers = {};
  for (const [key,value] of Object.entries(req.headers)) {
    const lower=key.toLowerCase();
    if (value === undefined || HOP.has(lower) || ["host","origin","referer","x-forwarded-host","x-forwarded-proto","x-forwarded-port"].includes(lower)) continue;
    headers[key]=value;
  }
  headers.host=upstream.host;
  headers.origin=origin;
  headers["x-forwarded-host"]=req.headers.host || "";
  headers["x-forwarded-proto"]="https";
  const forwardedValues=String(req.headers["x-forwarded-for"]||"").split(",").map(x=>x.trim()).filter(Boolean);
  const platformClientIp=forwardedValues.at(-1);
  // Cloud Run appends the address it observed at the right edge of X-Forwarded-For.
  // Never trust a caller-supplied X-Real-IP; replace it with that validated value.
  headers["x-real-ip"]=platformClientIp && isIP(platformClientIp)
    ? platformClientIp
    : (req.socket.remoteAddress || "unknown");
  const forwarded=forwardedValues.slice(-8);
  if(req.socket.remoteAddress) forwarded.push(req.socket.remoteAddress);
  if(forwarded.length) headers["x-forwarded-for"]=forwarded.join(", ");
  if(req.headers.referer) {
    try {
      const ref=new URL(req.headers.referer);
      if(isSameOrigin(req,ref.origin)) headers.referer=upstream.origin+ref.pathname+ref.search;
    } catch { delete headers.referer; }
  }
  return headers;
}
export function rewriteLocation(value, upstreamOrigin, proxyOrigin) {
  if(typeof value!=="string" || !value) return value;
  try {
    const target=new URL(value,upstreamOrigin);
    if(target.origin===upstreamOrigin) return proxyOrigin+target.pathname+target.search+target.hash;
  } catch {}
  return value;
}
function responseHeaders(headers, upstreamOrigin, proxyOrigin) {
  const out={};
  for(const [key,value] of Object.entries(headers)) {
    if(value===undefined || HOP.has(key.toLowerCase())) continue;
    out[key]=key.toLowerCase()==="location" ? rewriteLocation(value,upstreamOrigin,proxyOrigin) : value;
  }
  // Preserve upstream Set-Cookie, including the Partitioned attribute issued
  // by the DSH auth bridge for the Agentry cross-origin iframe.
  return out;
}
function proxyOrigin(req) {
  const host=String(req.headers.host||"");
  return host && !/[\r\n]/.test(host) ? "https://"+host : "https://invalid.local";
}
function makeUpstreamRequest(upstream, req, path, origin) {
  const transport=upstream.protocol==="https:" ? https : http;
  return transport.request({
    protocol:upstream.protocol, hostname:upstream.hostname, port:upstream.port||undefined,
    method:req.method, path, headers:requestHeaders(req,upstream,origin),
    agent:upstream.protocol==="https:" ? https.globalAgent : http.globalAgent,
  });
}
function handleUpgrade(config, req, socket, head) {
  let parsed;
  try { parsed=parsedRequestUrl(req); } catch {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); return;
  }
  const origin=typeof req.headers.origin==="string" ? req.headers.origin : "";
  if(origin && !isSameOrigin(req,origin) && origin!==config.publicOrigin) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return;
  }
  const upstreamReq=makeUpstreamRequest(config.upstream,req,parsed.pathname+parsed.search,config.upstream.origin);
  upstreamReq.setHeader("connection","Upgrade");
  upstreamReq.setHeader("upgrade","websocket");
  upstreamReq.on("upgrade",(upstreamRes,upstreamSocket,upstreamHead)=>{
    let headers="";
    const raw=upstreamRes.rawHeaders||[];
    for(let i=0;i<raw.length;i+=2) headers+=raw[i]+": "+raw[i+1]+"\r\n";
    socket.write("HTTP/1.1 "+(upstreamRes.statusCode||101)+" "+(upstreamRes.statusMessage||"Switching Protocols")+"\r\n"+headers+"\r\n");
    if(upstreamHead?.length) socket.write(upstreamHead);
    if(head?.length) upstreamSocket.write(head);
    upstreamSocket.pipe(socket); socket.pipe(upstreamSocket);
    socket.on("close",()=>upstreamSocket.destroy());
    upstreamSocket.on("close",()=>socket.destroy());
  });
  upstreamReq.on("response",response=>{
    let headers="";
    const raw=response.rawHeaders||[];
    for(let i=0;i<raw.length;i+=2) if(!HOP.has(raw[i].toLowerCase())) headers+=raw[i]+": "+raw[i+1]+"\r\n";
    socket.write("HTTP/1.1 "+(response.statusCode||502)+" "+(response.statusMessage||"Upstream Error")+"\r\n"+headers+"Connection: close\r\n\r\n");
    response.pipe(socket); response.on("end",()=>socket.end());
  });
  upstreamReq.on("error",()=>{if(!socket.destroyed)socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");});
  socket.on("close",()=>upstreamReq.destroy());
  upstreamReq.end();
}

export function createProxyServer({upstreamOrigin,publicOrigin}) {
  const upstream=upstreamUrl(upstreamOrigin);
  const siteOrigin=exactOrigin(publicOrigin,"AGENTRY_SITE_ORIGIN");
  const server=http.createServer((req,res)=>{
    let parsed;
    try { parsed=parsedRequestUrl(req); } catch(error) {
      return sendJson(res,error.statusCode||400,{ok:false,error:"INVALID_REQUEST_PATH"});
    }
    if(req.method==="GET" && parsed.pathname==="/healthz") return sendJson(res,200,{ok:true,service:"agentry-dsh-proxy"});
    const origin=typeof req.headers.origin==="string" ? req.headers.origin : "";
    const isAuth=AUTH_PATHS.has(parsed.pathname);
    const same=isSameOrigin(req,origin);
    if(origin && !same && origin!==siteOrigin) return sendJson(res,403,{ok:false,error:"ORIGIN_NOT_ALLOWED"});
    if(isAuth && origin!==siteOrigin) return sendJson(res,403,{ok:false,error:"AUTH_BRIDGE_ORIGIN_REQUIRED"});
    if(req.method==="OPTIONS") {
      if(!origin || (!same && origin!==siteOrigin)) return sendJson(res,403,{ok:false,error:"ORIGIN_NOT_ALLOWED"});
      const requested=String(req.headers["access-control-request-headers"]||"").split(",").map(x=>x.trim().toLowerCase()).filter(Boolean);
      const allowed=new Set(["content-type","authorization","x-requested-with"]);
      if(requested.some(x=>!allowed.has(x))) return sendJson(res,403,{ok:false,error:"CORS_HEADER_NOT_ALLOWED"});
      res.writeHead(204,cors(origin)); return res.end();
    }
    if(isAuth && req.method!=="POST") return sendJson(res,405,{ok:false,error:"METHOD_NOT_ALLOWED"},{allow:"POST, OPTIONS"});
    const upstreamOriginForRequest=isAuth ? siteOrigin : upstream.origin;
    const upstreamReq=makeUpstreamRequest(upstream,req,parsed.pathname+parsed.search,upstreamOriginForRequest);
    let completed=false;
    const fail=error=>{
      if(completed||res.destroyed)return;
      completed=true;
      if(!res.headersSent) {
        const network=["ECONNREFUSED","ETIMEDOUT","ENOTFOUND","EHOSTUNREACH","EAI_AGAIN"].includes(error?.code);
        sendJson(res,502,{ok:false,error:network?"UPSTREAM_NETWORK_ERROR":"UPSTREAM_REQUEST_FAILED"});
      } else res.destroy();
    };
    upstreamReq.on("response",upstreamRes=>{
      if(completed)return; completed=true;
      res.writeHead(upstreamRes.statusCode||502,responseHeaders(upstreamRes.headers,upstream.origin,proxyOrigin(req)));
      upstreamRes.on("error",()=>res.destroy()); upstreamRes.pipe(res);
    });
    upstreamReq.on("error",fail);
    req.on("aborted",()=>upstreamReq.destroy());
    res.on("close",()=>{if(!res.writableEnded)upstreamReq.destroy();});
    req.pipe(upstreamReq);
  });
  server.on("upgrade",(req,socket,head)=>handleUpgrade({upstream,publicOrigin:siteOrigin},req,socket,head));
  return server;
}

if(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port=Number(process.env.PORT||8080);
  const upstreamOrigin=process.env.DSH_UPSTREAM_ORIGIN||"https://saadpie1-qwen-0-8.hf.space";
  const publicOrigin=process.env.AGENTRY_SITE_ORIGIN||"https://agentry.web.app";
  const server=createProxyServer({upstreamOrigin,publicOrigin});
  server.listen(port,"0.0.0.0",()=>console.log("[agentry-dsh-proxy] listening on "+port+"; upstream="+new URL(upstreamOrigin).origin));
  server.on("error",error=>{console.error("[agentry-dsh-proxy] startup failed:",error.code||error.message);process.exitCode=1;});
}
