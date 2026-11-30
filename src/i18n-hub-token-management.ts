import { registerTranslations } from './i18n';
registerTranslations({
  'hubToken.title': ['Hub 令牌 · API 密钥库', 'Hub tokens · API key vault'],
  'hubToken.boundary': ['当前网络的共享 API 密钥，加密保存在 Hub，只显示名称。不是 Hub 登录令牌或节点身份令牌。', 'Shared API keys for this network, encrypted in the Hub. Only names are shown. These are not Hub login or node identity tokens.'],
  'hubToken.confusableRow': ['金库里还有一个只差大小写/下划线的名字，别当成新钥匙', 'The vault already has a name that differs only in case or underscores — not a new key'],
  'hubToken.confusableHint': ['金库里已经有 {name}，和你输入的名字只差大小写/下划线。确认不是同一个？', 'The vault already has {name}, which differs from your input only in case or underscores. Are they the same?'],
  'hubToken.catalog': ['已保存的密钥名称', 'Saved key names'],
  'hubToken.empty': ['暂无密钥，请添加。', 'No keys yet. Add one below.'],
  'hubToken.form': ['添加或替换 · 需网络所有者权限', 'Add or replace · Network owner access required'],
  'hubToken.name': ['密钥名称（例如 DEEPSEEK_API_KEY）', 'Key name (for example DEEPSEEK_API_KEY)'],
  'hubToken.value': ['新密钥值（保存后清空，不回显）', 'New key value (cleared after saving, never read back)'],
  'hubToken.save': ['保存到 Hub', 'Save to Hub'],
  'hubToken.replace': ['替换此密钥', 'Replace this key'],
  'hubToken.delete': ['删除此密钥', 'Delete'],
  'hubToken.deleteConfirm': ['确认删除', 'Confirm delete'],
  'hubToken.deleteCancel': ['取消', 'Cancel'],
  'hubToken.deletePrompt': [
    '删除后，授权过的电脑会自动清掉它。以前手动复制过去的不会清，怀疑泄露请到服务商作废旧 Key。',
    'After deletion, authorized machines will remove it automatically. Previously hand-copied keys will not be removed; if leaked, revoke the old key at the provider.',
  ],
  'hubToken.deleteAffectedLoading': [
    '正在检查已授权的节点…',
    'Checking authorized nodes…',
  ],
  'hubToken.deleteAffectedList': [
    '下面这些已授权的节点正在用它或尚未清完（{count}）：{names}。删掉后它们会失去这个密钥；如果节点设置里还写着它，机器重启后会启动不了，请先去掉（此名单仅含已授权节点，不含手动写入设置的机器）。',
    'Authorized nodes using this key or still cleaning up ({count}): {names}. After deletion they will lose it; if any node settings still reference it, the node may fail to start after a machine reboot—remove it first (this list only covers authorized nodes, not manually configured ones).',
  ],
  'hubToken.deleteAffectedNone': [
    '当前没有通过这里授权过的节点。如果某些节点设置里还手动写着它，机器重启后会启动不了，请先去掉。',
    'No nodes are currently authorized here. If any node settings still reference this key manually, it may fail to start after a machine reboot—remove it first.',
  ],
  'hubToken.deleteAffectedFallback': [
    '暂时无法读取已授权节点名单。删掉后已授权节点会失去这个密钥；如果节点设置里还写着它，机器重启后会启动不了，请先去掉。',
    'Could not load authorized nodes right now. Authorized nodes will lose this key after deletion; if any node settings still reference it, the node may fail to start after a machine reboot—remove it first.',
  ],
  'hubToken.learnMore': ['了解更多', 'Learn more'],
  'hubToken.hideMore': ['收起说明', 'Hide details'],
  'hubToken.deleteMoreDetail': [
    '通过密钥库自动授权的设备会收到清理指令并自动移除（离线设备在下次上线后清理）。此前手动配置到单台机器、旧版方式下发或已写入共享模型配置的本地副本不会自动清除；若共享模型配置仍在引用该密钥，系统会阻止删除以防误删。',
    'Machines authorized from this vault will remove the key automatically (offline machines clean up on reconnect). Hand-copied, legacy-pushed, or shared-model-injected local copies are not auto-deleted; deletion is blocked while a shared model config references this key.',
  ],
  'hubToken.deleting': ['正在从 Hub 删除密钥…', 'Deleting key from Hub…'],
  'hubToken.deleted': ['已从 Hub 密钥库删除 {name}。', 'Deleted {name} from the Hub vault.'],
  'hubToken.deletedWithGrants': [
    '已从 Hub 密钥库删除 {name}，已撤销 {revoked} 条关联授权，并向 {notified} 个关联目标推送清理通知（离线设备将在上线后自动清理）。',
    'Deleted {name} from the Hub vault, revoked {revoked} linked grant(s), and queued cleanup notifications for {notified} target(s) (offline machines clean up upon reconnect).',
  ],
  'hubToken.deletedRefreshFailed': [
    'Hub 已确认删除 {name}，但刷新列表失败，请稍后点击刷新核对。',
    'Hub confirmed deletion of {name}, but refreshing the list failed. Tap Refresh to verify.',
  ],
  'hubToken.ownerOnlyNotice': [
    '当前账号非本网络所有者，仅可查看密钥名称；添加、替换和删除密钥需要网络所有者权限。',
    'Your account is not the network owner. You can view key names only; adding, replacing, and deleting keys require network owner access.',
  ],
  'hubToken.new': ['添加新密钥', 'Add new key'],
  'hubToken.refresh': ['刷新', 'Refresh'],
  'hubToken.saving': ['正在等待 Hub 保存回执…', 'Waiting for Hub save receipt…'],
  'hubToken.saved': ['Hub 已确认保存。已授权的节点会自动滚动轮换为新版本。', 'Hub confirmed the save. Authorized nodes will roll over to the new version automatically.'],
  'hubToken.failed': ['未确认成功，请刷新或重试。保存需网络所有者权限；连接失败或旧 Hub 不算成功。', 'Not confirmed. Refresh or retry. Saving requires network owner access; connection failures or older Hubs are not success.'],
  'hubToken.usage': ['可在「环境变量」页、聊天密钥卡片或节点密钥页一键免明文授权给指定节点，也可供共享模型配置引用；仅存入密钥库不会自动暴露给所有节点。', 'Authorize keys to specific nodes from Environment, Chat secret cards, or Node secrets—or reference them from shared model configs. Saving to the vault alone never exposes a key to all nodes.'],
  'hubToken.noDelete': [
    '本页仅展示名称，永不提供明文读取；添加、替换和删除需网络所有者权限。替换后已授权设备会自动更新；删除会自动收回授权并通知清理（共享模型配置仍在引用时会阻止删除）。',
    'View key names here; plaintext reads are never offered. Adding, replacing, and deleting require network owner access. Replacing updates authorized machines automatically; deleting revokes grants (blocked while referenced by a shared model config).',
  ],
});
