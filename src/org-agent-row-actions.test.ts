// 组织页 Agent 行快捷按钮「发消息」与「管理」的接线与文案守护。
import { readFileSync } from 'node:fs';
import { agentOrgTranslations } from './i18n-agent-org';

let pass = 0;
const fails: string[] = [];
const ck = (name: string, ok: boolean) => { if (ok) pass += 1; else fails.push(name); };

const orgWorkspace = readFileSync(new URL('./OrgWorkspace.tsx', import.meta.url), 'utf8');
const agentOrg = readFileSync(new URL('./AgentOrgScreen.tsx', import.meta.url), 'utf8');
const settings = readFileSync(new URL('./SettingsScreen.tsx', import.meta.url), 'utf8');

// 1. i18n keys exist in both Chinese and English
for (const key of ['agentOrg.message', 'agentOrg.manage', 'agentOrg.messageAgent', 'agentOrg.manageAgent'] as const) {
  const pair = agentOrgTranslations[key];
  ck(`i18n key ${key} has zh/en`, Array.isArray(pair) && pair.length === 2 && pair[0].length > 0 && pair[1].length > 0);
}

// 2. OrgWorkspace forwards onOpenChat to AgentOrgScreen on both desktop and phone
ck('OrgWorkspace derives openChat from onOpenAgentChat with networkId',
  orgWorkspace.includes('const openChat = onOpenAgentChat ? (alias: string) => onOpenAgentChat({ alias, networkId }) : undefined;'));
ck('OrgWorkspace passes onOpenChat to AgentOrgScreen on both desktop and phone',
  (orgWorkspace.match(/onOpenChat=\{openChat\}/g) ?? []).length === 2);

// 3. AgentOrgScreen threads onOpenChat to desktop DepartmentDetail, phone DepartmentDetail, and PhoneDepartmentList
ck('AgentOrgScreen passes onOpenChat into OrgBody, PhoneDepartmentList and DepartmentDetail',
  agentOrg.includes('onOpenChat={p.onOpenChat}')
  && agentOrg.includes('onOpenChat={p.fill || p.phone ? p.onOpenChat : undefined}'));

// 4. Desktop & phone AgentLine render quick Message and Manage buttons with stopPropagation and safe testIDs (never colliding with agent-org-agent-*)
ck('AgentLine renders desktop and phone Message button with stopPropagation',
  (agentOrg.match(/testID=\{`agent-org-chat-\$\{agent\.nodeId\}`\}[\s\S]*?e\.stopPropagation\?\.\(\); p\.onChat!\(\);/g) ?? []).length === 2);
ck('AgentLine renders desktop and phone Manage button with stopPropagation',
  (agentOrg.match(/testID=\{`agent-org-manage-\$\{agent\.nodeId\}`\}[\s\S]*?e\.stopPropagation\?\.\(\); p\.onOpen!\(\);/g) ?? []).length === 2);
ck('PhoneDepartmentList agentRow renders Message and Manage buttons with stopPropagation',
  agentOrg.includes('testID={`${testPrefix}-chat-${a.nodeId}`}')
  && agentOrg.includes('e.stopPropagation?.(); p.onOpenChat!(a.alias);')
  && agentOrg.includes('testID={`${testPrefix}-manage-${a.nodeId}`}')
  && agentOrg.includes('e.stopPropagation?.(); p.onOpenAgent!(a.alias);'));

// 5. Row press still opens node detail, and SettingsScreen does not pass onOpenChat/onOpenAgent
ck('AgentLine preserves row onPress={p.onOpen}',
  agentOrg.includes('testID={`agent-org-agent-${agent.nodeId}`} focusable={!!p.onOpen} disabled={!p.onOpen} onPress={p.onOpen}')
  && agentOrg.includes('if (p.onOpen) return <Pressable testID={`agent-org-agent-${agent.nodeId}`} accessibilityRole="button" accessibilityLabel={t(\'agentOrg.openAgent\', { name: agent.alias })} onPress={p.onOpen}'));
ck('SettingsScreen keeps AgentOrgScreen free of chat/manage row buttons',
  !settings.includes('onOpenChat=') && !settings.includes('onOpenAgent='));

console.log(`org-agent-row-actions: ${pass}/${pass + fails.length}`);
if (fails.length) { console.error('FAILED:', fails.join(' | ')); process.exit(1); }
