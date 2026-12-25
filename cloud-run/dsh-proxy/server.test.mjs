import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createProxyServer, rewriteLocation } from "./server.mjs";

const SITE="https://agentry.web.app";
async function listen(server){server.listen(0,"127.0.0.1");await once(server,"listening");return server.address().port;}

test("rewrites redirects back to the proxy while preserving external redirects",()=>{
  assert.equal(rewriteLocation("https://dsh.example.test/session?q=1","https://dsh.example.test","https://proxy.example.test"),"https://proxy.example.test/session?q=1");
  assert.equal(rewriteLocation("https://accounts.example.test/login","https://dsh.example.test","https://proxy.example.test"),"https://accounts.example.test/login");
});

test("proxies auth bridge requests and preserves CORS and partitioned cookies",async t=>{
  const seen={};
  const upstream=http.createServer(async(req,res)=>{
    seen.path=req.url;seen.host=req.headers.host;seen.origin=req.headers.origin;seen.cookie=req.headers.cookie;
    const chunks=[];for await(const chunk of req)chunks.push(chunk);seen.body=Buffer.concat(chunks).toString();
    res.writeHead(200,{"content-type":"application/json","access-control-allow-origin":SITE,"access-control-allow-credentials":"true","set-cookie":"agentry_session=abc; Path=/; HttpOnly; Secure; SameSite=None; Partitioned"});
    res.end(JSON.stringify({ok:true}));
  });
  const up=await listen(upstream);
  const proxy=createProxyServer({upstreamOrigin:`http://127.0.0.1:${up}`,publicOrigin:SITE});
  const pp=await listen(proxy);t.after(()=>{proxy.close();upstream.close();});
  const response=await fetch(`http://127.0.0.1:${pp}/api/auth/bridge?via=site`,{method:"POST",headers:{origin:SITE,host:`proxy.local:${pp}`,"content-type":"application/json",cookie:"test=1"},body:JSON.stringify({assertion:"signed"})});
  assert.equal(response.status,200);assert.deepEqual(await response.json(),{ok:true});
  assert.equal(seen.path,"/api/auth/bridge?via=site");assert.equal(seen.host,`127.0.0.1:${up}`);
  assert.equal(seen.origin,SITE);assert.equal(seen.cookie,"test=1");
  assert.deepEqual(JSON.parse(seen.body),{assertion:"signed"});
  assert.equal(response.headers.get("access-control-allow-origin"),SITE);
  assert.match(response.headers.get("set-cookie")||"",/SameSite=None; Partitioned/);
});

test("rewrites normal DSH Origin and upstream redirects",async t=>{
  let seenOrigin="";
  let seenRealIp="";
  const upstream=http.createServer((req,res)=>{
    seenOrigin=req.headers.origin;
    seenRealIp=req.headers["x-real-ip"];
    res.writeHead(302,{location:`http://127.0.0.1:${up}/next?x=1`});res.end();
  });
  const up=await listen(upstream);
  const proxy=createProxyServer({upstreamOrigin:`http://127.0.0.1:${up}`,publicOrigin:SITE});
  const pp=await listen(proxy);t.after(()=>{proxy.close();upstream.close();});
  const response=await fetch(`http://127.0.0.1:${pp}/assets/app.js`,{headers:{origin:`http://127.0.0.1:${pp}`,host:`proxy.local:${pp}`,"x-forwarded-for":"203.0.113.7, 198.51.100.9","x-real-ip":"192.0.2.123"},redirect:"manual"});
  assert.equal(seenOrigin,`http://127.0.0.1:${up}`);
  assert.equal(seenRealIp,"198.51.100.9","the trusted rightmost Cloud Run forwarding address replaces client-supplied X-Real-IP");
  assert.equal(response.status,302);assert.equal(response.headers.get("location"),`https://127.0.0.1:${pp}/next?x=1`);
});

test("rejects untrusted origins and prevents same-origin calls from using the auth bridge",async t=>{
  const upstream=http.createServer((_req,res)=>res.end("unexpected"));const up=await listen(upstream);
  const proxy=createProxyServer({upstreamOrigin:`http://127.0.0.1:${up}`,publicOrigin:SITE});
  const pp=await listen(proxy);t.after(()=>{proxy.close();upstream.close();});
  const bad=await fetch(`http://127.0.0.1:${pp}/assets/a.js`,{headers:{origin:"https://attacker.example",host:`proxy.local:${pp}`}});
  assert.equal(bad.status,403);assert.deepEqual(await bad.json(),{ok:false,error:"ORIGIN_NOT_ALLOWED"});
  const bridge=await fetch(`http://127.0.0.1:${pp}/api/auth/bridge`,{method:"POST",headers:{origin:`http://127.0.0.1:${pp}`,host:`proxy.local:${pp}`,"content-type":"application/json"},body:"{}"});
  assert.equal(bridge.status,403);assert.deepEqual(await bridge.json(),{ok:false,error:"AUTH_BRIDGE_ORIGIN_REQUIRED"});
});

test("proxies WebSocket upgrades and rewrites the upstream Origin",async t=>{
  let seen;
  const upstream=http.createServer();
  upstream.on("upgrade",(req,socket)=>{
    seen={path:req.url,origin:req.headers.origin,upgrade:req.headers.upgrade,connection:req.headers.connection};
    const key=req.headers["sec-websocket-key"];
    const accept=createHash("sha1").update(key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "+accept+"\r\n\r\n");
  });
  const up=await listen(upstream);
  const proxy=createProxyServer({upstreamOrigin:`http://127.0.0.1:${up}`,publicOrigin:SITE});
  const pp=await listen(proxy);t.after(()=>{proxy.closeAllConnections();upstream.closeAllConnections();proxy.close();upstream.close();});
  const client=net.connect(pp,"127.0.0.1");
  await once(client,"connect");
  const key=Buffer.from("websocket-test-key").toString("base64");
  client.write([
    "GET /rpc?transport=websocket HTTP/1.1",
    `Host: 127.0.0.1:${pp}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    `Origin: http://127.0.0.1:${pp}`,
    "",
    "",
  ].join("\r\n"));
  const response=await new Promise((resolve,reject)=>{
    let data="";
    const timeout=setTimeout(()=>reject(new Error("websocket handshake timed out")),3000);
    client.on("data",chunk=>{
      data+=chunk.toString("latin1");
      if(data.includes("\r\n\r\n")){clearTimeout(timeout);resolve(data);}
    });
    client.on("error",reject);
  });
  assert.ok(response.startsWith("HTTP/1.1 101 Switching Protocols"));
  assert.equal(seen.path,"/rpc?transport=websocket");
  assert.equal(seen.origin,`http://127.0.0.1:${up}`);
  assert.equal(seen.upgrade,"websocket");
  assert.ok(/Upgrade/i.test(seen.connection));
  client.destroy();
});

test("health checks do not contact the DSH upstream",async t=>{
  const upstream=http.createServer(()=>assert.fail("health check contacted upstream"));const up=await listen(upstream);
  const proxy=createProxyServer({upstreamOrigin:`http://127.0.0.1:${up}`,publicOrigin:SITE});
  const pp=await listen(proxy);t.after(()=>{proxy.close();upstream.close();});
  const response=await fetch(`http://127.0.0.1:${pp}/healthz`);
  assert.equal(response.status,200);assert.deepEqual(await response.json(),{ok:true,service:"agentry-dsh-proxy"});
});
