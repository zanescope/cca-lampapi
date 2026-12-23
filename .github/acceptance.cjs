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
let child,online=false,denied=0,connected=0;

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
const execFile=require('node:util').promisify(require('node:child_process').execFile);
async function ui(action,match=''){
  assert(/^[A-Za-z\u4e00-\u9fff]+$/.test(match)||!match);
  const ps=`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$h=(Get-Process -Id ${child.pid}).MainWindowHandle
if(!$h){exit 0}
$window=[Windows.Automation.AutomationElement]::FromHandle($h)
$all=$window.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)
$visible=@()
foreach($item in $all) {
 try {$cur=$item.Current; $name=$cur.Name; $type=$cur.ControlType.ProgrammaticName}catch{continue}
 if(!$name){continue}
 if($type -match 'Button|TabItem|MenuItem|Text|RadioButton|CheckBox'){$visible+=$name}
 if('${action}' -eq 'read' -or !$cur.IsEnabled){continue}
 if('${action}' -eq 'select' -and $type -eq 'ControlType.TabItem' -and $name.StartsWith('Antigravity')){
  $item.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern).Select()
  'DONE'
  exit 0
 }
 if('${action}' -eq 'invoke' -and $type -match 'Button|MenuItem' -and $name.StartsWith('${match}')){
  $provider=$null
  if($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$provider)){
    $provider.Invoke()
  } elseif($item.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$provider)){
    $provider.Expand()
  } else {
    Add-Type -AssemblyName System.Windows.Forms
    $item.SetFocus()
    if(!$item.Current.HasKeyboardFocus){throw 'Control not focused'}
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  }
  'DONE'
  exit 0
 }
}
$visible -join '|'
`;
  try{
    const {stdout}=await execFile('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{windowsHide:true,timeout:18000,encoding:'utf8'});
    return stdout.trim();
  }catch(e){return 'UI error '+String(e.stderr||'').split('\n')[0].slice(0,110)}
}
async function click(name){
  let last;
  try {
    await until(name,async()=>{
      last=await ui(name==='Antigravity'?'select':'invoke',name);
      return last==='DONE';
    },28);
  } catch(e){console.log('Action not available:',name,last?.slice(0,390));throw e}
  console.log('Selected',name);
  await delay(1100);
}
const profile=path.join(dir,'profile');
async function start(label){
  const proxy='http://127.0.0.1:'+gate.address().port;
  const env={...process.env,WEBVIEW2_USER_DATA_FOLDER:profile,HTTPS_PROXY:proxy,HTTP_PROXY:proxy,NO_PROXY:'localhost,127.0.0.1'};
  child=spawn(process.env.WORKBENCH,[],{env,stdio:'ignore',cwd:dir});
  await until('window '+label,async()=>(await ui('read')).includes('Antigravity'));
  console.log('Launched installed workbench',label);
  await click('Antigravity');
}
async function stop(){
  const p=child;
  const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command','(Get-Process -Id '+p.pid+').CloseMainWindow()'],{windowsHide:true});
  assert.equal(result.status,0);
  child=null;
  await until('orderly close',()=>p.exitCode!==null,40);
  assert.equal(p.exitCode,0);
}
function check(){
  if(!fs.existsSync(asar))return {};
  const b=fs.readFileSync(asar);
  return {localized:b.includes('__CCA_AG_I18N_KEY__'),plugin:b.includes('cca-ag-portal.cjs')&&b.includes('__ccaAgPortalPreloadMounted'),sha:sha(b)};
}
async function markers(label,localized,plugin){
  try {
    await until(label,()=>{const x=check();return x.localized===localized&&x.plugin===plugin},150);
  }catch(e){ console.log('Missing expected state',check(),(await ui('read')).slice(-520));throw e }
  console.log(label,JSON.stringify(check()));
}
async function visible(label){
  let last;
  try {
    await until('visible '+label,async()=>{last=await ui('read');return last.includes(label)},55);
  }catch(e){console.log('View:',last.slice(0,480));throw e}
}
async function main(){
  await new Promise(resolve=>gate.listen(0,'127.0.0.1',resolve));
  assert(!fs.existsSync(shared),'profile already initialized');
  assert(!fs.existsSync(root),'existing client');
  fs.mkdirSync(path.dirname(root),{recursive:true});
  fs.cpSync(path.join(dir,'2.40.0'),root,{recursive:true,errorOnExist:true,force:false});
  const original=digest(asar);
  const cache=()=>fs.existsSync(shared)&&fs.readdirSync(shared).filter(f=>f.startsWith('compatibility-')).some(f=>fs.existsSync(path.join(shared,f,'active.json')));
  await start('empty');
  await until('initial check offline',()=>denied>0);
  await visible('一键汉化');
  assert(!cache());
  assert.equal(digest(asar),original);
  await click('一键汉化');
  await markers('first localization',true,false);
  await visible('一键还原');
  await click('更多配置操作');
  await click('插件安装');
  await markers('first plugin',true,true);
  await visible('配置插件已安装');
  await stop();
  fs.renameSync(root,path.join(path.dirname(root),'previous'));
  fs.cpSync(path.join(dir,'2.41.3'),root,{recursive:true,errorOnExist:true,force:false});
  const stock=digest(asar);
  assert.notEqual(stock,original);
  await start('upgraded offline');
  await delay(7500);
  assert(!cache());
  assert.equal(digest(asar),stock);
  await markers('offline upgrade deferred',false,false);
  const started=Date.now();
  if(fmt==='msi'){
    await stop();
    await delay(63000);
    online=true;
    await start('reconnected');
  }else{
    online=true;
    console.log('Waiting for built-in cold retry with the same window open');
  }
  await until('automatic cache',()=>cache(),340);
  await markers('automatic restoration without install actions',true,true);
  await visible('一键还原');
  await visible('配置插件已安装');
  assert(connected>0);
  const restored=digest(asar),mtime=fs.statSync(asar).mtimeMs;
  console.log('Unattended restore, elapsed seconds',Math.round((Date.now()-started)/1000));
  await stop();
  online=false;
  await start('offline restart');
  await delay(5000);
  await visible('一键还原');
  await visible('配置插件已安装');
  assert.equal(digest(asar),restored);
  assert.equal(fs.statSync(asar).mtimeMs,mtime);
  await click('一键还原');
  await markers('undo',false,false);
  assert.equal(digest(asar),stock);
  await visible('一键汉化');
  await stop();
  await start('after undo');
  await delay(6000);
  await visible('一键汉化');
  await markers('post undo',false,false);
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
