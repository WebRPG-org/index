import test from "node:test";
import assert from "node:assert/strict";
import { injectGameShell, SHELL_HEAD_START, SHELL_HEAD_END, SHELL_BODY_START, SHELL_BODY_END, SHELL_CSS_URL, SHELL_JS_URL } from "../scripts/game-shell-html.mjs";

const raw='<html lang="ja"><head><title>旧标题</title><meta name="viewport" content="width=device-width"></head><body class="rpg"><script src="js/main.js"></script><canvas id="GameCanvas"></canvas></body></html>';
const entry={id:"owner-game",title:"Old game"};
const match={slug:"narcissu",instance:{title:"Narcissu 中文版"}};
test("injects one no-framework shell before the original game DOM",()=>{
  const r=injectGameShell(raw,{entry,match});
  assert.equal(r.status,"enhanced");
  assert.match(r.html,/cdn\.jsdelivr\.net\/gh\/WebRPG-org\/toolkit@v1\.1\.0\/shell\.css/);
  assert.match(r.html,/<details id="webrpg-shell"/);
  assert.match(r.html,/data-wr-nav="catalog"/);
  assert.match(r.html,/data-wr-nav="detail"/);
  assert.match(r.html,/data-game="narcissu" data-instance="owner-game"/);
  assert.doesNotMatch(r.html, /<details id="webrpg-shell"[^>]*style=/);
  assert.match(r.html,/https:\/\/webrpg\.org\/ja\/game\/narcissu\//);
  assert.match(r.html,/<details id="webrpg-shell" data-phase="intro" data-menu-direction="down" data-logo-error="true"/);
  assert.doesNotMatch(r.html,/<details id="webrpg-shell"[^>]*\bhidden\b/);
  assert.doesNotMatch(r.html,/<img\b[^>]*\ssrc="/);
  assert.match(r.html,/<img data-wr-src="https:\/\/webrpg\.org\/assets\/logo\.png" alt="" decoding="async">/);
  assert.doesNotMatch(r.html,/<style\b/);
  assert.doesNotMatch(r.html.replace(/<noscript>[\s\S]*?<\/noscript>/g,""),/<link\b[^>]*rel="stylesheet"/);
  assert.match(r.html,/if\(sh\)sh\.hidden=true;/);
  assert.match(r.html,/d\.write\("<template>"\)/);
  assert.match(r.html,/<\/script><script src="https:\/\/cdn\.jsdelivr\.net\/gh\/WebRPG-org\/toolkit@v1\.1\.0\/shell\.js" defer><\/script><\/template>/);
  assert.match(r.html,/c\.href="https:\/\/cdn\.jsdelivr\.net\/gh\/WebRPG-org\/toolkit@v1\.1\.0\/shell\.css"/);
  assert.match(r.html,/s\.src="https:\/\/cdn\.jsdelivr\.net\/gh\/WebRPG-org\/toolkit@v1\.1\.0\/shell\.js"/);
  assert.match(r.html,/im\.src=im\.dataset\.wrSrc/);
  assert.match(r.html,/addEventListener\("load"/);
  assert.ok(r.html.indexOf('id="webrpg-shell"')<r.html.indexOf('<script src="js/main.js">'));
  assert.ok(r.html.indexOf('toolkit@v1.1.0/shell.js')<r.html.indexOf('<script src="js/main.js">'));
  assert.equal((r.html.match(/id="webrpg-shell"/g)||[]).length,1);
  assert.equal((r.html.match(/id="webrpg-touch-controls"/g)||[]).length,1);
  assert.match(r.html,/<body class="rpg">/);
  assert.ok(r.html.endsWith('<script src="js/main.js"></script><canvas id="GameCanvas"></canvas></body></html>'));
});
test("second injection is byte-identical and reports unchanged",()=>{
 const a=injectGameShell(raw,{entry,match});
 const b=injectGameShell(a.html,{entry,match});
 assert.equal(b.status,"unchanged");assert.equal(b.html,a.html);
 assert.equal((b.html.match(/WebRPG Shell:START/g)||[]).length,1);
 assert.equal((b.html.match(/WebRPG Shell Head:START/g)||[]).length,1);
});
test("updates existing Game identity and title in place rather than duplicating markup",()=>{
 const a=injectGameShell(raw,{entry,match});
 const b=injectGameShell(a.html,{entry:{id:"owner-game",title:"Old"},match:{slug:"other-game",instance:{title:"Game v2"}}});
 assert.equal(b.status,"enhanced");
 assert.match(b.html,/Game v2/);assert.match(b.html,/\/ja\/game\/other-game\//);
 assert.doesNotMatch(b.html,/\/en\/game\/narcissu\//);
 assert.equal((b.html.match(/WebRPG Shell:START/g)||[]).length,1);
});
test("missing/ambiguous Game relationship does not fabricate a detail page",()=>{
 const a=injectGameShell(raw,{entry});
 assert.equal(a.status,"enhanced");
 assert.doesNotMatch(a.html,/\/en\/game\//);
 assert.match(a.html,/href="https:\/\/webrpg\.org\/"/);
 assert.match(a.html,/<summary/);
 assert.match(a.html,/hidden title="Enter fullscreen"/);
});
test("escapes untrusted instance title and id",()=>{
 const a=injectGameShell(raw,{entry:{id:'x"><img src=x>',title:'<script>alert(1)</script>'},match:{slug:"narcissu",instance:{title:'Narcissu " <&'}}});
 assert.match(a.html,/Narcissu &quot; &lt;&amp;/);
 assert.doesNotMatch(a.html,/<script>alert\(1\)<\/script>/);
 assert.doesNotMatch(a.html,/data-instance="x"><img src=x>/);
});
test("broken markers and missing structural tags are conservatively skipped",()=>{
 assert.equal(injectGameShell("<html><head></head></html>",{entry}).status,"no-head-or-body");
 assert.equal(injectGameShell(raw.replace('<title>旧标题</title>',SHELL_HEAD_START),{entry}).status,"broken-markers");
 assert.equal(injectGameShell(raw.replace('<body class="rpg">',SHELL_BODY_START+'<body class="rpg">'),{entry}).status,"broken-markers");
});
test("does not require edits to games.json and respects arbitrary language headings",()=>{
 const a=injectGameShell(raw,{entry,match});
 assert.match(a.html,/<html lang="ja">/);
 assert.match(a.html,/<title>旧标题<\/title>/);
 assert.match(a.html,/id="webrpg-touch-controls"[^>]*hidden/);
 assert.match(a.html,/data-wr-action="gamepad" hidden/);
});
test("upgrades legacy blocking, defer, and cloak-style shell blocks in place",()=>{
 const a=injectGameShell(raw,{entry,match});
 const headSection=a.html.slice(a.html.indexOf(SHELL_HEAD_START),a.html.indexOf(SHELL_HEAD_END)+SHELL_HEAD_END.length);
 const bodySection=a.html.slice(a.html.indexOf(SHELL_BODY_START),a.html.indexOf(SHELL_BODY_END)+SHELL_BODY_END.length);
 for (const legacyScript of [
   '<script src="'+SHELL_JS_URL+'"></script>',
   '<script src="'+SHELL_JS_URL+'" defer></script>',
   '<script>(function(){/* prior inline-only loader */})();</script>',
 ]) {
   const legacy=a.html
     .replace(headSection,SHELL_HEAD_START+'\n<link rel="stylesheet" href="'+SHELL_CSS_URL+'">\n'+SHELL_HEAD_END)
     .replace('<details id="webrpg-shell" ','<details id="webrpg-shell" hidden ')
     .replace(bodySection,bodySection.replace(/<script>\(function\(\)\{[\s\S]*?<\/template>/,legacyScript));
   assert.notEqual(legacy,a.html);
   const upgraded=injectGameShell(legacy,{entry,match});
   assert.equal(upgraded.status,"enhanced");
   assert.equal(upgraded.html,a.html);
   assert.equal((upgraded.html.match(/WebRPG Shell:START/g)||[]).length,1);
   assert.equal((upgraded.html.match(/WebRPG Shell Head:START/g)||[]).length,1);
   const again=injectGameShell(upgraded.html,{entry,match});
   assert.equal(again.status,"unchanged");
   assert.equal(again.html,upgraded.html);
 }
});
test("uses CSP-compatible external assets without inline script or cloak when meta CSP blocks inline scripts",()=>{
 const cspMeta='<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\' https://cdn.jsdelivr.net; style-src \'self\' https://cdn.jsdelivr.net; img-src \'self\' https://webrpg.org">';
 const withCsp=raw.replace("<head>","<head>"+cspMeta);
 const r=injectGameShell(withCsp,{entry,match});
 assert.equal(r.status,"enhanced");
 assert.ok(r.html.includes(cspMeta),"must preserve original CSP meta tag verbatim");
 assert.match(r.html,/<link rel="stylesheet" href="https:\/\/cdn\.jsdelivr\.net\/gh\/WebRPG-org\/toolkit@v1\.1\.0\/shell\.css">/);
 assert.match(r.html,/<script src="https:\/\/cdn\.jsdelivr\.net\/gh\/WebRPG-org\/toolkit@v1\.1\.0\/shell\.js" defer><\/script>/);
 assert.doesNotMatch(r.html,/<script>\(function/);
 assert.doesNotMatch(r.html,/<style\b/);
 assert.match(r.html,/<details id="webrpg-shell" data-phase="intro" data-menu-direction="down" data-logo-error="true"/);
 assert.doesNotMatch(r.html,/<details id="webrpg-shell"[^>]*\bhidden\b/);
 assert.doesNotMatch(r.html,/<img\b[^>]*\ssrc="/);
 const second=injectGameShell(r.html,{entry,match});
 assert.equal(second.status,"unchanged");
 assert.equal(second.html,r.html);
});
test("respects CSP3 nonce/strict-dynamic override and keeps post-load loader when meta CSP allows inline scripts",()=>{
 const nonceMeta='<meta content="script-src &#39;self&#39; &#39;unsafe-inline&#39; &#39;nonce-abc123&#39; https://cdn.jsdelivr.net" http-equiv="Content-Security-Policy">';
 const rNonce=injectGameShell(raw.replace("<head>","<head>"+nonceMeta),{entry,match});
 assert.match(rNonce.html,/<script src="https:\/\/cdn\.jsdelivr\.net\/gh\/WebRPG-org\/toolkit@v1\.1\.0\/shell\.js" defer><\/script>/);
 assert.doesNotMatch(rNonce.html,/<script>\(function/);

 const permissiveMeta='<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\' \'unsafe-inline\' https://cdn.jsdelivr.net; style-src \'self\' https://cdn.jsdelivr.net">';
 const rPermissive=injectGameShell(raw.replace("<head>","<head>"+permissiveMeta),{entry,match});
 assert.match(rPermissive.html,/<script>\(function/);
 assert.doesNotMatch(rPermissive.html,/<details id="webrpg-shell"[^>]*\bhidden\b/);
 assert.match(rPermissive.html,/<\/script><script src="https:\/\/cdn\.jsdelivr\.net\/gh\/WebRPG-org\/toolkit@v1\.1\.0\/shell\.js" defer><\/script><\/template>/);
 assert.doesNotMatch(rPermissive.html,/<style\b/);

 const commentedCsp='<!-- <meta http-equiv="Content-Security-Policy" content="default-src \'self\'"> -->';
 const rCommented=injectGameShell(raw.replace("<head>","<head>"+commentedCsp),{entry,match});
 assert.match(rCommented.html,/<script>\(function/);
});
