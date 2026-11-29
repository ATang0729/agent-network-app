import { adoptionSupported, isAdopted, adoptionOutcome, adoptionError, adoptDaemonList, adoptEmptyMessage } from './node-adoption';
import { adoptKnownNode, fetchNodeLifecycleRequest, runNodeLifecycleAction, type HubConfig, type HubNode } from './api';
import { readFileSync } from 'node:fs';
import { nodeIsDown } from './node-danger-actions';
import { setLanguagePreference } from './i18n';
let p=0,t=0; const ck=(name:string,ok:boolean)=>{t++;if(!ok)throw Error(name);p++;console.log(`PASS ${name}`);};
const node:HubNode={node_id:'fixture-node',alias:'fixture'};
ck('old Hub hidden',!adoptionSupported(node));
ck('partial response hidden',!adoptionSupported({...node,managed:'none'}));
ck('known manual supported',adoptionSupported({...node,managed:'none',adoption:null}));
ck('active authority adopted',isAdopted({...node,managed:'adopted',adoption:null}));
ck('pending not adopted',!isAdopted({...node,managed:'none',adoption:{request_id:'a',daemon_node_id:'d',status:'pending',error:null}}));
for(const kind of ['adopt','start','stop'] as const){
 ck(`${kind} pending not success`,adoptionOutcome(kind,'pending')==='pending');
 ck(`${kind} timeout failure`,adoptionOutcome(kind,'timeout')==='failed');
}
ck('noop stop not success',adoptionOutcome('stop','noop_not_my_child')==='failed');
ck('raw error not displayed',!adoptionError('bin: /private/fixture').includes('/private'));
const cfg:HubConfig={serverUrl:'https://fixture.invalid',token:'user-fixture',networkId:'net-fixture'};
const guarded=await runNodeLifecycleAction(cfg,'restart_node',{...node,managed:'adopted'});
ck('restart locally refused before network',!guarded.ok&&guarded.error==='adopted_restart_requires_daemon');
const source=readFileSync(new URL('./NodeDetailScreen.tsx',import.meta.url),'utf8').replace(/\r\n/g,'\n');
ck('detail isolates accounts and nodes',source.includes('key={JSON.stringify([cfg.serverUrl, cfg.token, cfg.networkId, node.node_id])}'));
ck('adopted skips legacy restart UI',source.includes('node && isAdopted(node) ? null : node ?'));
setLanguagePreference('zh');
ck('restart refusal readable',adoptionError('adopted_restart_requires_daemon')==='收编节点请先停止再启动。');
ck('legacy message maps restart refusal',source.includes("'adopted_restart_requires_daemon', 'lifecycle_identity_unavailable'" )&&source.includes('adoptionError(result.error)'));
ck('starting shares down state',nodeIsDown(true,'starting'));
const panel=readFileSync(new URL('./NodeAdoptionControls.tsx',import.meta.url),'utf8').replace(/\r\n/g,'\n');
ck('panel uses shared down definition',panel.includes('nodeIsDown(online, node.lifecycle_state)'));
ck('no adopted delete or silent unadopt',!panel.includes("'delete_node'")&&!panel.includes("'unadopt_node'"));
let restarts=0;
for(const row of [
  {...node,managed:'adopted'},
  {...node,managed:'none',adoption:{status:'active'}},
  null,
  node,
  {...node,managed:'created',adoption:null},
]) {
 globalThis.fetch=async(url:any)=>String(url).includes('/api/nodes')
  ? new Response(JSON.stringify({nodes:row?[row]:[]}))
  : (restarts++,new Response(JSON.stringify({result:{content:[{text:JSON.stringify({ok:true})}]}})));
 const before=restarts, result=await runNodeLifecycleAction(cfg,'restart_node',node);
 const expected=row!==null&&(row as any).managed!=='adopted'&&(row as any).adoption?.status!=='active';
 ck('id-only caller resolves authority '+String((row as any)?.managed),result.ok===expected&&restarts-before===(expected?1:0));
}
globalThis.fetch=async()=>{throw Error('offline');};
ck('id-only lookup failure blocks restart',!(await runNodeLifecycleAction(cfg,'restart_node',node)).ok);
let calls:any[]=[];
globalThis.fetch=async(url:any,init:any)=>{calls.push({url:String(url),init});return new Response(JSON.stringify({ok:true,request:{kind:'start',request_id:'r1',node_id:node.node_id,status:'timeout',error:null}}));};
ck('timeout preserved',(await fetchNodeLifecycleRequest(cfg,'start','r1'))?.status==='timeout');
ck('selector/network explicit',calls[0].url.includes('request_id=r1')&&calls[0].url.includes('network_id=net-fixture'));
ck('header auth only',calls[0].init.headers.Authorization==='Bearer user-fixture'&&!calls[0].url.includes(cfg.token));
globalThis.fetch=async()=>new Response('',{status:404});
ck('old request endpoint unavailable',await fetchNodeLifecycleRequest(cfg,'start','r1')===null);
globalThis.fetch=async(url:any,init:any)=>{calls.push({url:String(url),init});return new Response(JSON.stringify({result:{content:[{text:JSON.stringify({ok:true,request_id:'adopt1'})}]}}));};
ck('adopt accepted not completed',(await adoptKnownNode(cfg,node.node_id,'daemon-fixture','/fixture/node')).ok);
const args=JSON.parse(calls.at(-1).init.body).params;
ck('public adopt contract',args.name==='request_adopt_node'&&args.arguments.node_id===node.node_id&&args.arguments.workdir==='/fixture/node'&&args.arguments.network_id===cfg.networkId);

// A failed/timed-out daemon list is not "no daemon supports adoption" (prod: 15 s Hub vs 12 s client timeout).
const failedList=adoptDaemonList({ok:false,error:'The operation was aborted.'});
ck('list failure is not empty',failedList.kind==='failed'&&failedList.error.includes('aborted'));
ck('list failure without text still failed',adoptDaemonList({ok:false}).kind==='failed');
const ready=adoptDaemonList({ok:true,daemons:[{daemon_node_id:'d1',alias:'a',hostname:'h',adopt_capable:true} as any,{daemon_node_id:'d2',alias:'b',hostname:'h',adopt_capable:false} as any,{daemon_node_id:'d3',alias:'c',hostname:'h'} as any]});
ck('ready keeps only adopt_capable daemons',ready.kind==='ready'&&ready.daemons.map(d=>d.daemon_node_id).join()==='d1');
ck('empty ready list is a real empty',(()=>{const r=adoptDaemonList({ok:true,daemons:[]});return r.kind==='ready'&&r.daemons.length===0;})());

// admin 2026-11-29 截图：收编只应列出当前节点所在机器且在线的支持收编 daemon，不该倒出跨机或离线 daemon。
{
  const fleet = [
    { daemon_node_id: 'd-aws', alias: 'daemon-aws-dev', hostname: 'ip-172-31-32-91', online: true, adopt_capable: true },
    { daemon_node_id: 'd-dev', alias: 'daemon-dev', hostname: 'iZrj93pr2rcf5r2y9uo1oyZ', online: true, adopt_capable: true },
    { daemon_node_id: 'd-vdev', alias: 'daemon-vdev', hostname: 'vansin-dev-64g-1t', online: false, adopt_capable: true },
    { daemon_node_id: 'd-win', alias: 'daemon-tmwork', hostname: 'T03G2601136719', online: true, adopt_capable: false },
  ] as any[];
  const winUnsupported = adoptDaemonList({ ok: true, daemons: fleet }, 'T03G2601136719');
  ck('cross-host Linux daemons excluded for Windows host; reports host_daemon_not_capable',
    winUnsupported.kind === 'ready' && winUnsupported.daemons.length === 0 && winUnsupported.emptyReason === 'host_daemon_not_capable' && adoptEmptyMessage(winUnsupported).includes('T03G2601136719'));

  const sameHostCapable = adoptDaemonList({ ok: true, daemons: [...fleet, { daemon_node_id: 'd-win-ok', alias: 'daemon-win-ok', hostname: 't03g2601136719.corp.local', online: true, adopt_capable: true } as any] }, 'T03G2601136719');
  ck('same-host matching ignores case and FQDN suffix and excludes other hosts',
    sameHostCapable.kind === 'ready' && sameHostCapable.daemons.map(d => d.daemon_node_id).join() === 'd-win-ok');

  const noHostDaemon = adoptDaemonList({ ok: true, daemons: fleet }, 'MY-LAPTOP');
  ck('no daemon on node host → empty with no_daemon_on_host',
    noHostDaemon.kind === 'ready' && noHostDaemon.daemons.length === 0 && noHostDaemon.emptyReason === 'no_daemon_on_host' && adoptEmptyMessage(noHostDaemon).includes('MY-LAPTOP'));

  const hostOffline = adoptDaemonList({ ok: true, daemons: fleet }, 'vansin-dev-64g-1t');
  ck('offline daemon on same host excluded → host_daemon_offline',
    hostOffline.kind === 'ready' && hostOffline.daemons.length === 0 && hostOffline.emptyReason === 'host_daemon_offline' && adoptEmptyMessage(hostOffline).includes('离线'));

  const unknownHost = adoptDaemonList({ ok: true, daemons: fleet }, null);
  ck('without hostname, offline daemons are still excluded',
    unknownHost.kind === 'ready' && unknownHost.daemons.map(d => d.daemon_node_id).join() === 'd-aws,d-dev');

  setLanguagePreference('en');
  ck('en empty messages include host',
    adoptEmptyMessage(noHostDaemon as any).includes('MY-LAPTOP')
    && adoptEmptyMessage(hostOffline as any).includes('offline')
    && adoptEmptyMessage(winUnsupported as any).includes('T03G2601136719'));
  setLanguagePreference('zh');
}

const src=readFileSync(new URL('./NodeAdoptionControls.tsx',import.meta.url),'utf8');
ck('controls render failed state with retry',src.includes("adopt-daemons-failed")&&src.includes("adopt-daemons-retry")&&src.includes("adopt.listFailed"));
ck('controls pass node hostname to adoptDaemonList and render specific empty message',
  src.includes('adoptDaemonList(r, targetHostname)') && src.includes('adoptEmptyMessage(list)') && src.includes('adopt-daemons-empty'));
const forkSrc=readFileSync(new URL('./ChatForkPalette.tsx',import.meta.url),'utf8');
ck('ChatForkPalette passes node/session hostname to NodeAdoptionControls',
  forkSrc.includes('hostname={sourceNode!.hostname ?? sessionHostname}'));
ck('NodeDetailScreen passes node/session hostname to both NodeAdoptionControls slots',
  (source.match(/<NodeAdoptionControls\b[^>]*hostname=\{node\.hostname \?\? s\.hostname\}/g) ?? []).length === 2);
console.log(`${p}/${t}`);
