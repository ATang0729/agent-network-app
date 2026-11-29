import type { HubConfig } from './api';
import { providerFetch } from './daemon-provider-management-api';
import { parseProviderRpc } from './daemon-provider-management';
import { manageSecrets, type SecretScope, type SecretWrite } from './scoped-secrets';
export function scopedSecrets(
  cfg: HubConfig,
  scope: SecretScope,
  signal: AbortSignal,
  write?: SecretWrite,
  options?: { timeoutMs?: number; pollMs?: number },
) {
  return manageSecrets(scope,async(args, requestSignal, containsKey)=>{
    const response=await providerFetch(`${cfg.serverUrl.replace(/\/$/,'')}/mcp`,{
      method:'POST',signal:requestSignal,
      headers:{Authorization:`Bearer ${cfg.token}`,'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-03-26'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'daemon_provider_snapshot',arguments:{
        action:args.action==='read' ? 'secret_read' : `${scope.daemonId?'secret':'node_secret'}_${args.action}`,id:args.id,network_id:args.network_id,
        ...(args.action==='read'?{}:{provider:{
          node_id:args.node_id,
          ...(args.key?{key:args.key}:{}),
          ...(args.from_vault===true
            ? {from_vault:true,...(args.vault_key?{vault_key:args.vault_key}:{})}
            : containsKey?{value:args.value}:{}),
        },
          ...(args.revision!==undefined?{revision:args.revision}:{})}),
      }}}),
    },containsKey);
    const text=response.ok?await response.text():'';
    const parsed=parseProviderRpc(response.status,text);if(parsed.kind==='payload')return parsed.value;
    if(parsed.kind==='forbidden')return {ok:false,error:'forbidden'};
    if(parsed.kind==='unsupported')return {ok:false,error:'unsupported'};
    try {
      // MCP SSE may start with event:/id: before data:. Preserve the precise
      // refusal instead of turning a known upgrade requirement into unconfirmed.
      const data=text.split(/\r?\n/).filter(l=>l.startsWith('data:'));
      const envelope=JSON.parse(data.length?data.at(-1)!.slice(5).trim():text);
      // Older Hubs know the management tool but not the secret_* actions.
      // Valid locally constructed protocol arguments failing MCP validation are
      // a compatibility failure, not an endlessly pending save.
      if(envelope.error?.code===-32602)return {ok:false,error:'unsupported'};
      const value=JSON.parse(envelope.result.content[0].text);
      if(['secret_admin_required','user_token_required','scoped_secrets_upgrade_required','node_secrets_upgrade_required','invalid_secret_input','vault_key_missing','vault_master_key_missing','vault_master_key_invalid','vault_decrypt_failed'].includes(value.error))return {ok:false,error:value.error};
    } catch {}
    return {ok:false,error:'unconfirmed'};
  },signal,write,options);
}
