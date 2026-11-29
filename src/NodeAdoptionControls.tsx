import { useEffect, useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Text, TextInput } from './ui-text';
import { adoptKnownNode, fetchHostSupervisors, fetchNodeLifecycleRequest, runNodeLifecycleAction, type HostSupervisorDaemon, type HubConfig, type HubNode, type NodeLifecycleRequest } from './api';
import { adoptDaemonList, adoptEmptyMessage, adoptionError, adoptionOutcome, adoptionSupported, isAdopted, type AdoptDaemonList } from './node-adoption';
import { useTranslation } from './i18n-react';
import { colors, radius } from './theme';
import { nodeIsDown } from './node-danger-actions';

/** Parent keys this component by Hub/account/network/node, isolating late results. */
/** initialDialog:从「概览 → 交给守护进程管理」进来时直接打开收编对话框(board #694),不用再点一次入口。 */
export default function NodeAdoptionControls({ cfg, node, online, onRefresh, initialDialog, initialPath, hostname }: { cfg: HubConfig; node: HubNode; online: boolean; onRefresh: () => void; initialDialog?: 'adopt'; /** 节点自报的工作目录：有就预填，用户不用自己输。 */ initialPath?: string | null; /** 节点所在主机名（node.hostname ?? session.hostname）：只列同机在线 daemon。 */ hostname?: string | null }) {
  const { t } = useTranslation();
  const targetHostname = hostname ?? node.hostname ?? null;
  const [dialog, setDialog] = useState<'adopt' | 'start' | 'stop' | null>(initialDialog ?? null);
  const [list, setList] = useState<AdoptDaemonList>({ kind: 'loading' });
  const [listAttempt, setListAttempt] = useState(0);
  const daemons: HostSupervisorDaemon[] = list.kind === 'ready' ? list.daemons : [];
  const [daemon, setDaemon] = useState(''), [path, setPath] = useState(initialPath ?? '');
  const [message, setMessage] = useState('');
  // 只有一台能收编的同机守护进程时直接选上（少问一步）；候选变化后若旧选择不在列表里则清掉。
  useEffect(() => {
    if (list.kind !== 'ready') return;
    if (daemon && !list.daemons.some(d => d.daemon_node_id === daemon)) {
      setDaemon(list.daemons.length === 1 ? list.daemons[0].daemon_node_id : '');
    } else if (!daemon && list.daemons.length === 1) {
      setDaemon(list.daemons[0].daemon_node_id);
    }
  }, [list, daemon]);
  const [pending, setPending] = useState<{ kind: NodeLifecycleRequest['kind']; id: string } | null>(node.adoption?.status === 'pending' ? { kind: 'adopt', id: node.adoption.request_id } : null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false), alive = useRef(true), refresh = useRef(onRefresh);
  refresh.current = onRefresh;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (dialog !== 'adopt') return;
    let cancelled = false;
    setList({ kind: 'loading' });
    void fetchHostSupervisors(cfg).then(r => {
      if (!cancelled) setList(adoptDaemonList(r, targetHostname));
    }).catch((e: unknown) => { if (!cancelled) setList({ kind: 'failed', error: e instanceof Error ? e.message : String(e) }); });
    return () => { cancelled = true; };
  }, [dialog, listAttempt, cfg.serverUrl, cfg.token, cfg.networkId, targetHostname]);
  useEffect(() => {
    if (!pending) return;
    let cancelled = false; let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + 120000;
    const poll = async () => {
      try {
        const r = await fetchNodeLifecycleRequest(cfg, pending.kind, pending.id);
        if (cancelled) return;
        if (!r || r.node_id !== node.node_id) throw new Error('unconfirmed');
        const outcome = adoptionOutcome(pending.kind, r.status);
        if (outcome !== 'pending') {
          setMessage(outcome === 'success' ? t('adopt.success') : adoptionError(r.error));
          setPending(null); lock.current = false; refresh.current(); return;
        }
        if (Date.now() >= deadline) throw new Error('timeout');
        timer = setTimeout(poll, 1500);
      } catch {
        if (!cancelled) { setMessage(t('adopt.uncertain')); setPending(null); lock.current = false; }
      }
    };
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [pending, cfg.serverUrl, cfg.token, cfg.networkId, node.node_id]);
  if (!adoptionSupported(node) || node.managed === 'created' || !cfg.networkId) return null;
  const adopted = isAdopted(node), disabled = busy || !!pending;
  const down = nodeIsDown(online, node.lifecycle_state);
  const button = (id: string, label: string, press: () => void, off = false) => <Pressable testID={id} accessibilityRole="button" accessibilityState={{ disabled: off }} disabled={off} onPress={press} style={{ minHeight: 44, paddingHorizontal: 14, paddingVertical: 11, borderWidth: 1, borderColor: colors.accent, borderRadius: radius.item, opacity: off ? 0.45 : 1 }}><Text style={{ color: colors.text, fontSize: 14 }}>{label}</Text></Pressable>;
  const submit = async () => {
    if (!dialog || lock.current || pending) return;
    lock.current = true; setBusy(true); setMessage('');
    const kind = dialog;
    try {
      const r = kind === 'adopt' ? await adoptKnownNode(cfg, node.node_id, daemon, path) : await runNodeLifecycleAction(cfg, kind === 'start' ? 'start_node' : 'stop_node', node);
      if (!alive.current) return;
      if (!r.ok) { setMessage(adoptionError(r.error)); lock.current = false; return; }
      setDialog(null);
      if (!r.request_id) { setMessage(t('adopt.uncertain')); lock.current = false; return; }
      setPending({ kind, id: r.request_id });
    } catch { if (alive.current) { setMessage(t('adopt.uncertain')); lock.current = false; } }
    finally { if (alive.current) setBusy(false); }
  };
  return <View testID="node-adoption-controls" style={{ padding: 16, gap: 12, borderWidth: 1, borderColor: '#1b65db', borderRadius: radius.control, backgroundColor: colors.card }}>
    <Text style={{ color: colors.text, fontSize: 17, fontWeight: '600' }}>{t('adopt.title')}</Text>
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
      {adopted ? <>{button('adopt-start', t('adopt.start'), () => setDialog('start'), disabled || !down)}{button('adopt-stop', t('adopt.stop'), () => setDialog('stop'), disabled || down)}{button('adopt-restart', t('adopt.restart'), () => {}, true)}</> : button('adopt-open', t('adopt.entry'), () => setDialog('adopt'), disabled)}
    </View>
    {adopted && <Text style={{ color: colors.textMuted }}>{t('adopt.restartHint')}</Text>}
    {dialog && <View testID="adopt-confirm-panel" accessibilityRole="alert" style={{ gap: 10 }}>
      <Text style={{ color: colors.text }}>{t(dialog === 'adopt' ? 'adopt.explain' : dialog === 'stop' ? 'adopt.confirmStop' : 'adopt.confirmStart')}</Text>
      {dialog === 'adopt' && <>
        {list.kind === 'loading' ? <Text testID="adopt-daemons-loading" style={{ color: colors.textMuted }}>{t('adopt.loadingDaemons')}</Text>
          : list.kind === 'failed' ? <><Text testID="adopt-daemons-failed" style={{ color: colors.text }}>{t('adopt.listFailed', { error: list.error })}</Text>{button('adopt-daemons-retry', t('adopt.retry'), () => setListAttempt(n => n + 1), busy)}</>
          : daemons.length ? daemons.map(d => button(`adopt-daemon-${d.daemon_node_id}`, `${daemon === d.daemon_node_id ? '✓ ' : ''}${d.alias}`, () => setDaemon(d.daemon_node_id), busy)) : <Text testID="adopt-daemons-empty" style={{ color: colors.textMuted }}>{adoptEmptyMessage(list)}</Text>}
        <TextInput testID="adopt-workdir" accessibilityLabel={t('adopt.path')} placeholder={t('adopt.path')} value={path} onChangeText={setPath} editable={!busy} style={{ color: colors.text, borderColor: colors.border, borderWidth: 1, borderRadius: radius.item, minHeight: 44, padding: 10 }} />
      </>}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>{button('adopt-confirm', t(dialog === 'adopt' ? 'adopt.confirm' : `adopt.${dialog}`), () => void submit(), busy || (dialog === 'adopt' && (!daemon || !path.trim())))}{button('adopt-cancel', t('adopt.cancel'), () => setDialog(null), busy)}</View>
    </View>}
    {(pending || message) && <Text testID="adopt-message" accessibilityLiveRegion="polite" style={{ color: colors.text }}>{pending ? t('adopt.pending') : message}</Text>}
  </View>;
}
