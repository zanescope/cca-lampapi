'use strict';
const fs=require('node:fs'), path=require('node:path'), h=require('node:crypto');
const {spawn,spawnSync}=require('node:child_process'), assert=require('node:assert/strict');
const net=require('node:net');
const dir=path.join(process.env.RUNNER_TEMP,'client-test');
const fmt=process.argv[3];
const sha=b=>h.createHash('sha256').update(b).digest('hex');
const digest=file=>sha(fs.readFileSync(file));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function receive(){
  const item=JSON.parse(process.env.SEALED)[fmt];
  delete process.env.SEALED;
  const parts=[];
  for(const link of item.parts){
    const url=new URL(link);
    assert(url.protocol==='https:' && url.hostname==='gist.githubusercontent.com');
    let ok=false;
    for(let i=0;i<4&&!ok;i++){
      try {
        const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(45000)});
        if(r.status===200){
          parts.push(Buffer.from(await r.text(),'base64'));
          ok=true;
        }
      } catch {}
      if(!ok)await delay(3000);
    }
    if(!ok) throw Error('unavailable');
  }
  const bytes=s=>Buffer.from(s,'hex');
  const dec=h.createDecipheriv('aes-256-gcm',bytes(item.key),bytes(item.iv));
  dec.setAuthTag(bytes(item.tag));
  const raw=Buffer.concat([dec.update(Buffer.concat(parts)),dec.final()]);
  assert.equal(sha(raw),item.digest);
  fs.writeFileSync(path.join(dir,'test.'+fmt),raw,{flag:'wx'});
  console.log('Verified authenticated installer');
}
const root=path.join(process.env.LOCALAPPDATA,'Programs','Antigravity');
const asar=path.join(root,'resources','app.asar');
const shared=path.join(process.env.LOCALAPPDATA,'CCA-Shared-State');
let child,ws,seq=0,online=false,denied=0,connected=0;
const inflight=new Map();
// Only this application's public GitHub downloads traverse the test proxy.
// Switch connectivity without restarting the process or decrypting HTTPS.
const gate=net.createServer(socket=>{
  socket.on('error',()=>socket.destroy());
  socket.once('data',request=>{
    const match=/^CONNECT ([A-Za-z0-9.-]+):443 HTTP\/1\.[01]\r\n/i.exec(request.toString('ascii'));
    if(!match||!/(^|\.)(githubusercontent\.com|github\.com)$/i.test(match[1])){
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    }
    if(!online){
      denied++;
      return socket.end('HTTP/1.1 503 Offline\r\nConnection: close\r\n\r\n');
    }
    const dst=net.connect(443,match[1],()=>{
      connected++;
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      socket.pipe(dst).pipe(socket);
    });
    dst.on('error',()=>socket.destroy());
    socket.on('close',()=>dst.destroy());
  });
});
async function until(label,fn,seconds=90){
  const end=Date.now()+seconds*1000;
  while(Date.now()<end){
    if(child?.exitCode!=null)throw Error('early exit '+child.exitCode+' at '+label);
    if(await fn())return;
    await delay(700);
  }
  throw Error('timeout: '+label+' attempts '+denied+' connected '+connected);
}
function evaluate(expression){
  return new Promise((resolve,reject)=>{
    const id=++seq;
    const timer=setTimeout(()=>reject(Error('timeout ipc '+id)),200000);
    inflight.set(id,{resolve,reject,timer});
    ws.send(JSON.stringify({id,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}}));
  });
}
async function ipc(cmd,args={}){
  const result=await evaluate('window.__TAURI_INTERNALS__.invoke('+JSON.stringify(cmd)+','+JSON.stringify(args)+').then(value=>({ok:true,value}),e=>({ok:false,code:e?.code||"unknown"}))');
  if(!result?.ok)throw Error(cmd+' failed '+result?.code);
  return result.value;
}
function diagnostics(){
  const code=`
$p=Get-Process -Id ${child.pid}
"Window handle $($p.MainWindowHandle)"
Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'"|Where-Object ParentProcessId -eq ${child.pid}|ForEach-Object {
  "WebView2 port argument: "+[bool]($_.CommandLine -match 'remote-debugging-port=')
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$el=[Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
$el.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition) |ForEach-Object{
 $s=$_.Current
 if($s.Name -and $s.ControlType.ProgrammaticName -match 'Button|TabItem|MenuItem|RadioButton|CheckBox|Hyperlink'){ $s.ControlType.ProgrammaticName+' '+$s.Name.Substring(0,[Math]::Min(26,$s.Name.Length)) }
}|Select-Object -First 35
`;
  const diag=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',code],{timeout:17000,encoding:'utf8',windowsHide:true});
  console.log(diag.stdout?.slice(0,950));
}
async function start(label){
  const profile=path.join(dir,'profile-'+label);
  const probe=net.createServer();
  await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
  const port=probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  let noted='',n=0;
  const proxy='http://127.0.0.1:'+gate.address().port;
  const env={...process.env,WEBVIEW2_USER_DATA_FOLDER:profile,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port='+port+' --remote-debugging-address=127.0.0.1',HTTPS_PROXY:proxy,HTTP_PROXY:proxy,NO_PROXY:'localhost,127.0.0.1'};
  child=spawn(process.env.WORKBENCH,[],{env,stdio:'ignore',cwd:dir});
  let url;
  await until('app '+label,async()=>{
    if(++n===15)diagnostics();
    if(n%16===0) console.log('Waiting for the isolated WebView',fs.existsSync(profile),noted);
    let pages;
    try {pages=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()}catch(e){noted='connection: '+(e.cause?.code||e.name);return false}
    noted='targets '+pages.length+' '+pages.map(p=>p.type+' '+p.url.split('/').slice(0,3).join('/').slice(0,55)).join(',').slice(0,160);
    const target=pages.find(p=>p.type==='page'&&/^https?:\/\/tauri\.localhost\//.test(p.url));
    if(!target)return false;
    url=new URL(target.webSocketDebuggerUrl);
    assert(['localhost','127.0.0.1'].includes(url.hostname)&&+url.port===port&&url.pathname.startsWith('/devtools/page/'));
    url.hostname='127.0.0.1';
    return true;
  },46);
  ws=new WebSocket(url);
  await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=()=>reject(Error('desktop view unavailable'))});
  ws.onmessage=event=>{
    const r=JSON.parse(event.data);
    if(!inflight.has(r.id))return;
    const {resolve,reject,timer}=inflight.get(r.id);inflight.delete(r.id);clearTimeout(timer);
    if(r.error||r.result.exceptionDetails)return reject(Error('native view evaluation failed '+r.id));
    resolve(r.result.result.value);
  };
  await until('renderer',()=>evaluate('document.readyState==="complete"&&!!window.__TAURI_INTERNALS__?.invoke&&document.body.innerText.length>10'));
  console.log('Launched installed workbench',label);
}
async function stop(){
  const p=child;
  ws.close();
  const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command','(Get-Process -Id '+p.pid+').CloseMainWindow()'],{windowsHide:true});
  assert.equal(result.status,0);
  child=null;
  await until('orderly close',()=>p.exitCode!==null,40);
  assert.equal(p.exitCode,0);
}

async function report(label,expected,revision,verifyChange=false){
  const r=await ipc('reconcile_client_compatibility');
  const c=r.clients.find(x=>x.app==='antigravity');
  console.log(label,JSON.stringify({revision:r.revision,version:c?.version,warning:!!r.warning,localization:c?.localization,plugin:c?.plugin,changed:r.changed}));
  assert(r.configured&&r.syncEnabled&&r.autoRestore&&c);
  assert.equal(c.version,label==='first'?'2.40.0':'2.41.3');
  assert.equal(c.localization,expected);
  assert.equal(c.plugin,expected);
  assert.equal(r.changed,verifyChange);
  assert(revision?r.revision>0:r.revision===0);
  if(revision)assert(!r.warning); else assert(r.warning);
}
async function main(){
  await new Promise(resolve=>gate.listen(0,'127.0.0.1',resolve));
  assert(!fs.existsSync(shared),'shared profile was not empty');
  assert(!fs.existsSync(root),'existing client');
  fs.mkdirSync(path.dirname(root),{recursive:true});
  fs.cpSync(path.join(dir,'2.40.0'),root,{recursive:true,errorOnExist:true,force:false});
  const original=digest(asar);
  const args={asarPath:asar},lang={...args,clearCaches:false};
  await start('empty');
  await until('initial check offline',()=>denied>0);
  await delay(3500);
  const scan=(await ipc('scan_all_apps')).antigravity;
  assert.equal(fs.realpathSync.native(scan.asarPath).toLowerCase(),fs.realpathSync.native(asar).toLowerCase());
  await report('first','available',false);
  assert.equal(digest(asar),original);
  await ipc('localize_antigravity',lang);
  const localized=digest(asar);
  assert.notEqual(localized,original);
  await ipc('apply_antigravity_in_process_portal',args);
  assert.notEqual(digest(asar),localized);
  console.log('First opt-in completed; both changed the client');
  await stop();
  fs.renameSync(root,path.join(path.dirname(root),'previous'));
  fs.cpSync(path.join(dir,'2.41.3'),root,{recursive:true,errorOnExist:true,force:false});
  const stock=digest(asar);
  assert.notEqual(stock,original);
  console.log('Upgraded stock SHA256',stock);
  await start('upgraded offline');
  await delay(6000);
  await report('offline','deferred',false);
  assert.equal(digest(asar),stock);
  const cache=()=>fs.readdirSync(shared).filter(f=>f.startsWith('compatibility-')).some(f=>fs.existsSync(path.join(shared,f,'active.json')));
  assert(!cache());
  // The updater replaces the application. No API or UI action triggers recovery here.
  const started=Date.now();
  if(fmt==='msi'){
    await stop();
    await delay(63000);
    online=true;
    await start('reconnected');
  }else{
    online=true;
    console.log('Waiting for the empty-cache retry timer, view visible:',await evaluate('!document.hidden'));
  }
  await until('automatic verified cache',()=>cache(),320);
  await until('unattended restore before any test IPC',()=>fs.existsSync(asar)&&digest(asar)!==stock,210);
  await delay(15000);
  assert(connected>0);
  const restored=digest(asar);
  console.log('Automatic write before probe, elapsed seconds',Math.round((Date.now()-started)/1000),'sha256',restored);
  await report('after automatic restore','installed',true);
  assert.equal(digest(asar),restored);
  const mtime=fs.statSync(asar).mtimeMs;
  await stop();
  online=false;
  await start('offline restart');
  await delay(6000);
  await report('restart','installed',true);
  assert.equal(digest(asar),restored);
  assert.equal(fs.statSync(asar).mtimeMs,mtime);
  await ipc('restore_antigravity_localization',lang);
  assert.equal(digest(asar),stock);
  await stop();
  await start('after undo');
  await delay(6000);
  await report('after undo','available',true);
  assert.equal(digest(asar),stock);
  await stop();
  console.log('PASS verified opted-in recovery, offline stability, byte-exact undo and persistent opt-out');
}
const receiveOnly=process.argv[2]==='receive';
(receiveOnly?receive():main()).then(()=>process.exit(0),e=>{
  if(receiveOnly)console.error('Test transport failed; details withheld');
  else console.error(String(e.message).slice(0,250),String(e.stack).split('\n').filter(x=>x.includes('acceptance.cjs')).slice(0,2));
  process.exit(1);
});
