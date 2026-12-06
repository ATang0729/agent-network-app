//! 桌面端本机私有 IPC 桥接层（#5996 PR-A，对应 agent-node #5995 协议 v1）。
//!
//! 安全硬红线（ANet负责人拍板）：
//! 1. 前端只传 `node_id` 与当前账号会话信息，绝不传任何路径或 IPC token；
//!    Rust 复用 `#5987`/`#5994` 的 `ensure_hub_authorized` + `resolve_local_node_by_id`
//!    完成双重身份与 `sha256(server_url|token|network_id)` 作用域隔离核验，
//!    并核对 `local-ipc.json` 内的 `node_id` / `network_id` / `hub_url_origin` 与当前会话一致。
//! 2. 连接前文件系统强校验（Unix）：
//!    - `~/.anet/run` 属主为当前 UID、权限严格 `0700`、整链无软链；
//!    - `<hash>.sock` 为真实 socket（非软链）、属主为当前 UID、权限严格 `0600`、dev/ino 匹配；
//!    - `<node_dir>/local-ipc.json` 为普通文件（非软链）、属主为当前 UID、权限严格 `0600`、≤ 16 KiB。
//! 3. 连接后内核同 UID 校验（防跨用户伪造，未过绝不发 token）：
//!    - Linux 使用 `SO_PEERCRED`，macOS/BSD 使用 `getpeereid`；
//!    - 对端 UID ≠ 当前有效 UID 时立即断连，绝不写入 `auth` 帧，返回 `peer_uid_mismatch`。
//! 4. token 零泄露与多账号状态隔离：
//!    - `SecretToken` 禁止 Debug/Display 输出明文，永不返回前端、永不进日志或错误文案；
//!    - 切账号 / 切网络 / 登出时立即断开全部 IPC 连接并清空会话状态。
//! 5. Windows v1 fail-closed：显式返回 `code: "unsupported"`，供前端静默回退 Hub。

use crate::local_logs::{home_dir, validate_node_id, LocalLogRedactor};
#[cfg(unix)]
use crate::local_logs::{
    auth_scope_fingerprint, ensure_hub_authorized, has_no_symlink_along_path,
    resolve_local_node_by_id,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fmt,
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex},
};
use tauri::Emitter;

#[cfg(unix)]
use std::{
    collections::HashMap,
    ffi::OsStr,
    fs,
    io::{BufRead, BufReader, Write},
    net::Shutdown,
    os::unix::{
        fs::{FileTypeExt, MetadataExt, PermissionsExt},
        io::AsRawFd,
        net::UnixStream,
    },
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

pub const LOCAL_IPC_PROTOCOL_VERSION: u32 = 1;
pub const LOCAL_IPC_EVENT_NAME: &str = "local-ipc-event";
pub const LOCAL_IPC_DISCOVERY_FILENAME: &str = "local-ipc.json";
pub const UNIX_SOCKET_MAX_PATH_BYTES: usize = 103;
#[cfg(unix)]
const DISCOVERY_FILE_MAX_BYTES: u64 = 16 * 1024;
#[cfg(unix)]
const MAX_INBOUND_LINE_BYTES: usize = 32 * 1024;
#[cfg(unix)]
const MAX_OUTBOUND_FRAME_BYTES: usize = 4 * 1024;
#[cfg(unix)]
const MAX_ACTIVE_CONNECTIONS: usize = 16;
#[cfg(unix)]
const AUTH_TIMEOUT_MS: u64 = 2_500;
#[cfg(unix)]
const RPC_TIMEOUT_MS: u64 = 3_000;
#[cfg(unix)]
const WRITE_TIMEOUT_MS: u64 = 2_000;

#[cfg_attr(not(unix), allow(dead_code))]
const ALLOWED_EVENT_KINDS: &[&str] = &[
    "phase",
    "thinking",
    "tool_start",
    "tool_end",
    "text_delta",
    "stdout",
    "turn_state",
    "dropped",
];

// ── 凭据封装：编译期阻断 Debug / Display 泄露明文 token ──

#[cfg_attr(not(unix), allow(dead_code))]
#[derive(Clone)]
struct SecretToken(String);

#[cfg_attr(not(unix), allow(dead_code))]
impl SecretToken {
    fn new(raw: String) -> Self {
        Self(raw)
    }

    fn as_str(&self) -> &str {
        &self.0
    }

    fn is_empty(&self) -> bool {
        self.0.trim().is_empty()
    }
}

impl fmt::Debug for SecretToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl fmt::Display for SecretToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

// ── Tauri 命令入参与出参（前端零路径、零 IPC token）──

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum LocalIpcRequest {
    Connect {
        node_id: String,
        server_url: String,
        token: String,
        network_id: Option<String>,
        #[serde(default)]
        after_seq: Option<u64>,
    },
    Status {
        node_id: String,
        server_url: String,
        token: String,
        network_id: Option<String>,
    },
    Interrupt {
        node_id: String,
        server_url: String,
        token: String,
        network_id: Option<String>,
        #[serde(default)]
        task_id: Option<String>,
    },
    Stop {
        node_id: String,
        server_url: String,
        token: String,
        network_id: Option<String>,
        #[serde(default)]
        task_id: Option<String>,
    },
    Disconnect {
        node_id: String,
    },
    ClearScope {
        #[serde(default)]
        scope: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalIpcCapabilities {
    pub interrupt: bool,
    pub stop: bool,
    #[serde(default)]
    pub steer: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct LocalIpcResponse {
    pub ok: bool,
    pub matched: bool,
    pub supported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<LocalIpcCapabilities>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscribed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replay_from_seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interrupted: Option<bool>,
}

impl LocalIpcResponse {
    fn base(ok: bool, matched: bool, supported: bool) -> Self {
        Self {
            ok,
            matched,
            supported,
            code: None,
            reason: None,
            error: None,
            conn_id: None,
            scope: None,
            node_id: None,
            runtime: None,
            capabilities: None,
            subscribed: None,
            replay_from_seq: None,
            latest_seq: None,
            state: None,
            phase: None,
            active_task_id: None,
            last_seq: None,
            interrupted: None,
        }
    }

    #[cfg_attr(unix, allow(dead_code))]
    fn unsupported() -> Self {
        let mut r = Self::base(false, false, false);
        r.code = Some("unsupported".to_owned());
        r.error = Some("当前操作系统暂不支持本机私有 IPC，已回退 Hub 通道".to_owned());
        r
    }

    fn not_matched(code: &str, error: impl Into<String>) -> Self {
        let mut r = Self::base(false, false, true);
        r.code = Some(code.to_owned());
        r.error = Some(error.into());
        r
    }

    #[cfg_attr(not(unix), allow(dead_code))]
    fn failed(code: &str, error: impl Into<String>) -> Self {
        let mut r = Self::base(false, true, true);
        r.code = Some(code.to_owned());
        r.error = Some(error.into());
        r
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct LocalIpcForwardedEvent {
    pub seq: u64,
    pub ts: String,
    pub task_id: Option<String>,
    pub kind: String,
    pub data: serde_json::Value,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LocalIpcTauriEvent {
    Event {
        scope: String,
        node_id: String,
        conn_id: String,
        event: LocalIpcForwardedEvent,
    },
    State {
        scope: String,
        node_id: String,
        conn_id: String,
        state: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

pub type EventSink = Arc<dyn Fn(LocalIpcTauriEvent) + Send + Sync>;

// ── 协议解析与脱敏辅助 ──

/// 从 Hub URL 提取标准 origin（scheme + host + 非默认端口），与 `agent-node/local-ipc-server.ts#extractHubUrlOrigin` 1:1 对齐。
#[cfg_attr(not(unix), allow(dead_code))]
pub(crate) fn extract_hub_url_origin(raw_url: &str) -> Option<String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = reqwest::Url::parse(trimmed).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let origin = parsed.origin().ascii_serialization();
    if origin.is_empty() || origin == "null" {
        None
    } else {
        Some(origin)
    }
}

/// 计算与 `agent-node/local-ipc-server.ts#localIpcSocketPath` 1:1 一致的短文件名 `<sha256(node_id)[0..16]>.sock`。
#[cfg_attr(not(unix), allow(dead_code))]
pub(crate) fn expected_socket_filename(node_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(node_id.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    format!("{hex}.sock")
}

/// 严格抹除任何可能出现的明文 IPC token / Hub token 与本机绝对路径片段，绝不泄露给前端或日志。
#[cfg_attr(not(unix), allow(dead_code))]
pub(crate) fn scrub_ipc_text(raw: &str, secrets: &[&str]) -> String {
    let mut out = raw.trim().to_owned();
    if out.is_empty() {
        return out;
    }
    for s in secrets {
        let t = s.trim();
        if t.len() >= 6 && out.contains(t) {
            out = out.replace(t, "[REDACTED]");
        }
    }
    let redactor = LocalLogRedactor::new(
        secrets
            .iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| s.len() >= 6),
    );
    redactor.redact(&out)
}

#[cfg_attr(not(unix), allow(dead_code))]
fn scrub_json_value(val: &serde_json::Value, secrets: &[&str]) -> serde_json::Value {
    match val {
        serde_json::Value::String(s) => serde_json::Value::String(scrub_ipc_text(s, secrets)),
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.iter().map(|v| scrub_json_value(v, secrets)).collect())
        }
        serde_json::Value::Object(map) => {
            let mut next = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                next.insert(k.clone(), scrub_json_value(v, secrets));
            }
            serde_json::Value::Object(next)
        }
        other => other.clone(),
    }
}

#[cfg_attr(not(unix), allow(dead_code))]
fn parse_forwarded_event(
    val: &serde_json::Value,
    secrets: &[&str],
) -> Option<LocalIpcForwardedEvent> {
    if val.get("type").and_then(|v| v.as_str()) != Some("event") {
        return None;
    }
    let kind = val.get("kind").and_then(|v| v.as_str())?;
    if !ALLOWED_EVENT_KINDS.contains(&kind) {
        return None;
    }
    let seq = val.get("seq").and_then(|v| v.as_u64()).unwrap_or(0);
    let ts = val
        .get("ts")
        .and_then(|v| v.as_str())
        .map(|s| scrub_ipc_text(s, secrets))
        .unwrap_or_default();
    let task_id = val
        .get("task_id")
        .and_then(|v| v.as_str())
        .map(|s| scrub_ipc_text(s, secrets));
    let data = val
        .get("data")
        .filter(|v| v.is_object())
        .map(|v| scrub_json_value(v, secrets))
        .unwrap_or_else(|| serde_json::Value::Object(serde_json::Map::new()));
    Some(LocalIpcForwardedEvent {
        seq,
        ts,
        task_id,
        kind: kind.to_owned(),
        data,
    })
}

#[cfg(unix)]
#[derive(Deserialize)]
struct RawDiscoveryRecord {
    version: u32,
    node_id: String,
    #[serde(default)]
    network_id: String,
    #[serde(default)]
    hub_url_origin: String,
    transport: String,
    endpoint: String,
    token: String,
    #[serde(default)]
    socket_dev: Option<u64>,
    #[serde(default)]
    socket_ino: Option<u64>,
}

#[cfg(unix)]
struct VerifiedDiscovery {
    node_id: String,
    endpoint: PathBuf,
    token: SecretToken,
}

// ── Unix 侧文件系统强校验 + 内核同 UID 校验 + UDS 连接管理 ──

#[cfg(unix)]
fn current_euid() -> u32 {
    unsafe { libc::geteuid() }
}

/// 连接后、发送任何字节前通过 OS 内核获取 UDS 服务端进程 UID：
/// - Linux/Android: `getsockopt(SOL_SOCKET, SO_PEERCRED)`
/// - macOS/iOS/BSD: `getpeereid`
/// - 其他 Unix: fail-closed
#[cfg(unix)]
fn kernel_peer_uid(stream: &UnixStream) -> Result<u32, &'static str> {
    let fd = stream.as_raw_fd();
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        let mut cred = libc::ucred {
            pid: 0,
            uid: u32::MAX,
            gid: u32::MAX,
        };
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let ret = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                (&mut cred as *mut libc::ucred).cast::<libc::c_void>(),
                &mut len,
            )
        };
        if ret != 0 || (len as usize) < std::mem::size_of::<libc::ucred>() {
            return Err("peer_uid_check_failed");
        }
        Ok(cred.uid)
    }
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))]
    {
        let mut euid: libc::uid_t = u32::MAX;
        let mut egid: libc::gid_t = u32::MAX;
        let ret = unsafe { libc::getpeereid(fd, &mut euid, &mut egid) };
        if ret != 0 {
            return Err("peer_uid_check_failed");
        }
        Ok(euid)
    }
    #[cfg(not(any(
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    )))]
    {
        let _ = fd;
        Err("peer_uid_unsupported")
    }
}

#[cfg(unix)]
fn verify_discovery_and_socket(
    node_dir: &Path,
    home: &Path,
    expected_node_id: &str,
    expected_server_url: &str,
    expected_network_id: Option<&str>,
    expected_uid: u32,
) -> Result<VerifiedDiscovery, (&'static str, String)> {
    // 1. 强校验 <node_dir>/local-ipc.json（非软链、普通文件、属主=当前 UID、权限严格 0600、≤ 16 KiB）
    let discovery_path = node_dir.join(LOCAL_IPC_DISCOVERY_FILENAME);
    if !has_no_symlink_along_path(&discovery_path) {
        return Err((
            "unsafe_discovery_path",
            "local-ipc.json 路径不存在或包含符号链接，拒绝直连".to_owned(),
        ));
    }
    let disc_meta = fs::symlink_metadata(&discovery_path).map_err(|_| {
        (
            "discovery_missing",
            "本机节点未开启私有 IPC，已回退 Hub 通道".to_owned(),
        )
    })?;
    if disc_meta.file_type().is_symlink() || !disc_meta.is_file() {
        return Err((
            "unsafe_discovery_file",
            "local-ipc.json 不是普通文件或为符号链接，拒绝直连".to_owned(),
        ));
    }
    if disc_meta.len() > DISCOVERY_FILE_MAX_BYTES {
        return Err((
            "discovery_too_large",
            "local-ipc.json 超出体积上限，拒绝直连".to_owned(),
        ));
    }
    if disc_meta.uid() != expected_uid {
        return Err((
            "discovery_owner_mismatch",
            "local-ipc.json 属主与当前用户不一致，拒绝直连".to_owned(),
        ));
    }
    let disc_mode = disc_meta.permissions().mode() & 0o777;
    if disc_mode != 0o600 {
        return Err((
            "unsafe_discovery_mode",
            format!("local-ipc.json 权限必须为 0600（当前 0{disc_mode:03o}），拒绝直连"),
        ));
    }

    let raw_bytes = fs::read(&discovery_path)
        .map_err(|_| ("discovery_read_failed", "无法读取 local-ipc.json".to_owned()))?;
    if raw_bytes.len() as u64 > DISCOVERY_FILE_MAX_BYTES {
        return Err((
            "discovery_too_large",
            "local-ipc.json 超出体积上限，拒绝直连".to_owned(),
        ));
    }
    let record: RawDiscoveryRecord = serde_json::from_slice(&raw_bytes)
        .map_err(|_| ("invalid_discovery_json", "local-ipc.json 格式无效".to_owned()))?;

    let token = SecretToken::new(record.token);
    if record.version != LOCAL_IPC_PROTOCOL_VERSION {
        return Err((
            "protocol_version_mismatch",
            "本机 IPC 协议版本不兼容，已回退 Hub 通道".to_owned(),
        ));
    }
    if record.transport != "unix" {
        return Err((
            "unsupported_transport",
            "不支持的本机 IPC 传输类型，已回退 Hub 通道".to_owned(),
        ));
    }
    if record.node_id != expected_node_id {
        return Err((
            "node_id_mismatch",
            "local-ipc.json 中的 node_id 与目标节点不一致，拒绝直连".to_owned(),
        ));
    }
    if token.is_empty() {
        return Err((
            "missing_token",
            "local-ipc.json 缺少握手凭据，拒绝直连".to_owned(),
        ));
    }

    // 2. 强校验 hub_url_origin 与 network_id 与当前已登录会话一致
    let Some(expected_origin) = extract_hub_url_origin(expected_server_url) else {
        return Err((
            "invalid_hub_origin",
            "当前会话 Hub 地址无效，拒绝直连".to_owned(),
        ));
    };
    let rec_origin = record.hub_url_origin.trim();
    if rec_origin.is_empty() || rec_origin != expected_origin {
        return Err((
            "hub_origin_mismatch",
            "本机节点所属服务器与当前登录账号不一致，拒绝直连".to_owned(),
        ));
    }
    let expected_net = expected_network_id.unwrap_or("").trim();
    let rec_net = record.network_id.trim();
    if rec_net != expected_net {
        return Err((
            "network_id_mismatch",
            "本机节点所属网络与当前登录网络不一致，拒绝直连".to_owned(),
        ));
    }

    // 3. 强校验 ~/.anet/run（属主=当前 UID、0700、整链无软链）
    let expected_run_dir = home.join(".anet").join("run");
    if !has_no_symlink_along_path(&expected_run_dir) {
        return Err((
            "unsafe_run_dir",
            "~/.anet/run 不存在或路径中包含符号链接，拒绝直连".to_owned(),
        ));
    }
    let run_meta = fs::symlink_metadata(&expected_run_dir).map_err(|_| {
        (
            "run_dir_missing",
            "~/.anet/run 目录不存在，已回退 Hub 通道".to_owned(),
        )
    })?;
    if run_meta.file_type().is_symlink() || !run_meta.is_dir() {
        return Err((
            "unsafe_run_dir",
            "~/.anet/run 不是普通目录，拒绝直连".to_owned(),
        ));
    }
    if run_meta.uid() != expected_uid {
        return Err((
            "run_dir_owner_mismatch",
            "~/.anet/run 属主与当前用户不一致，拒绝直连".to_owned(),
        ));
    }
    let run_mode = run_meta.permissions().mode() & 0o777;
    if run_mode != 0o700 {
        return Err((
            "unsafe_run_dir_mode",
            format!("~/.anet/run 权限必须为 0700（当前 0{run_mode:03o}），拒绝直连"),
        ));
    }
    let canon_expected_run = fs::canonicalize(&expected_run_dir).map_err(|_| {
        (
            "unsafe_run_dir",
            "无法校验 ~/.anet/run 规范路径，拒绝直连".to_owned(),
        )
    })?;

    // 4. 强校验 endpoint 位于 ~/.anet/run/<sha256(node_id)[0..16]>.sock 且非软链、socket、0600、属主一致、dev/ino 匹配
    let endpoint_str = record.endpoint.trim();
    if endpoint_str.is_empty() || endpoint_str.len() > UNIX_SOCKET_MAX_PATH_BYTES {
        return Err((
            "invalid_endpoint",
            "本机 IPC socket 路径长度不合法，拒绝直连".to_owned(),
        ));
    }
    let endpoint_path = Path::new(endpoint_str);
    if !endpoint_path.is_absolute() || !has_no_symlink_along_path(endpoint_path) {
        return Err((
            "unsafe_socket_path",
            "本机 IPC socket 路径非法或包含符号链接，拒绝直连".to_owned(),
        ));
    }
    let expected_name = expected_socket_filename(expected_node_id);
    if endpoint_path.file_name() != Some(OsStr::new(&expected_name)) {
        return Err((
            "socket_name_mismatch",
            "本机 IPC socket 文件名与目标节点不匹配，拒绝直连".to_owned(),
        ));
    }
    let Some(endpoint_parent) = endpoint_path.parent() else {
        return Err((
            "unsafe_socket_path",
            "本机 IPC socket 缺少父目录，拒绝直连".to_owned(),
        ));
    };
    let canon_ep_parent = fs::canonicalize(endpoint_parent).map_err(|_| {
        (
            "unsafe_socket_path",
            "无法校验 socket 父目录规范路径，拒绝直连".to_owned(),
        )
    })?;
    if canon_ep_parent != canon_expected_run {
        return Err((
            "socket_outside_run_dir",
            "本机 IPC socket 不在受控 ~/.anet/run 目录内，拒绝直连".to_owned(),
        ));
    }

    let sock_meta = fs::symlink_metadata(endpoint_path).map_err(|_| {
        (
            "socket_missing",
            "本机 IPC socket 文件不存在，已回退 Hub 通道".to_owned(),
        )
    })?;
    if sock_meta.file_type().is_symlink() || !sock_meta.file_type().is_socket() {
        return Err((
            "unsafe_socket_type",
            "目标端点不是真实 Unix Socket，拒绝直连".to_owned(),
        ));
    }
    if sock_meta.uid() != expected_uid {
        return Err((
            "socket_owner_mismatch",
            "本机 IPC socket 属主与当前用户不一致，拒绝直连".to_owned(),
        ));
    }
    let sock_mode = sock_meta.permissions().mode() & 0o777;
    if sock_mode != 0o600 {
        return Err((
            "unsafe_socket_mode",
            format!("本机 IPC socket 权限必须为 0600（当前 0{sock_mode:03o}），拒绝直连"),
        ));
    }
    let (Some(dev), Some(ino)) = (record.socket_dev, record.socket_ino) else {
        return Err((
            "socket_identity_missing",
            "local-ipc.json 缺少 socket 设备/inode 指纹，拒绝直连".to_owned(),
        ));
    };
    if ino == 0 || sock_meta.dev() != dev || sock_meta.ino() != ino {
        return Err((
            "socket_identity_mismatch",
            "本机 IPC socket 与 local-ipc.json 记录的设备/inode 不一致，拒绝直连".to_owned(),
        ));
    }

    Ok(VerifiedDiscovery {
        node_id: record.node_id,
        endpoint: endpoint_path.to_path_buf(),
        token,
    })
}

/// 严格按字节上限读取一行 NDJSON，防止恶意/损坏对端发无换行巨帧导致 OOM。
#[cfg(unix)]
fn read_bounded_line(
    reader: &mut BufReader<UnixStream>,
    max_bytes: usize,
) -> Result<Option<String>, &'static str> {
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let available = match reader.fill_buf() {
            Ok(slice) => slice,
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                return Err("timeout");
            }
            Err(_) => return Err("io_error"),
        };
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return String::from_utf8(buf)
                .map(Some)
                .map_err(|_| "invalid_utf8");
        }
        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            let take = nl_pos + 1;
            if buf.len() + take > max_bytes {
                reader.consume(take);
                return Err("frame_too_large");
            }
            buf.extend_from_slice(&available[..nl_pos]);
            reader.consume(take);
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            return String::from_utf8(buf)
                .map(Some)
                .map_err(|_| "invalid_utf8");
        }
        let avail_len = available.len();
        if buf.len() + avail_len > max_bytes {
            return Err("frame_too_large");
        }
        buf.extend_from_slice(available);
        reader.consume(avail_len);
    }
}

#[cfg(unix)]
fn write_ndjson_frame(stream: &mut UnixStream, frame: &serde_json::Value) -> Result<(), &'static str> {
    let mut bytes = serde_json::to_vec(frame).map_err(|_| "serialize_error")?;
    if bytes.len() + 1 > MAX_OUTBOUND_FRAME_BYTES {
        return Err("frame_too_large");
    }
    bytes.push(b'\n');
    stream.write_all(&bytes).map_err(|_| "io_error")?;
    stream.flush().map_err(|_| "io_error")
}

#[cfg(unix)]
type PeerUidFn = fn(&UnixStream) -> Result<u32, &'static str>;

#[cfg(unix)]
struct IpcConnection {
    scope: String,
    node_id: String,
    conn_id: String,
    runtime: Option<String>,
    capabilities: Option<LocalIpcCapabilities>,
    writer: Mutex<UnixStream>,
    pending: Mutex<HashMap<String, mpsc::SyncSender<serde_json::Value>>>,
    closed: AtomicBool,
    ipc_token: SecretToken,
    hub_token: SecretToken,
}

#[cfg(unix)]
impl IpcConnection {
    fn shutdown(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Ok(stream) = self.writer.lock() {
            let _ = stream.shutdown(Shutdown::Both);
        }
        if let Ok(mut pending) = self.pending.lock() {
            pending.clear();
        }
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn send_rpc(
        &self,
        mut frame: serde_json::Value,
        timeout_ms: u64,
    ) -> Result<serde_json::Value, (&'static str, String)> {
        if self.is_closed() {
            return Err(("disconnected", "本机 IPC 连接已断开，已回退 Hub 通道".to_owned()));
        }
        let req_id = format!("req-{}", NEXT_SEQ_ID.fetch_add(1, Ordering::Relaxed));
        if let Some(obj) = frame.as_object_mut() {
            obj.insert("id".to_owned(), serde_json::Value::String(req_id.clone()));
        }
        let (tx, rx) = mpsc::sync_channel(1);
        {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            if self.is_closed() {
                return Err(("disconnected", "本机 IPC 连接已断开，已回退 Hub 通道".to_owned()));
            }
            pending.insert(req_id.clone(), tx);
        }
        let write_res = {
            let mut writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
            write_ndjson_frame(&mut writer, &frame)
        };
        if let Err(code) = write_res {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending.remove(&req_id);
            self.shutdown();
            return Err((code, "写入本机 IPC 失败，已回退 Hub 通道".to_owned()));
        }
        match rx.recv_timeout(Duration::from_millis(timeout_ms)) {
            Ok(resp) => Ok(resp),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
                pending.remove(&req_id);
                Err(("timeout", "本机 IPC 响应超时，已回退 Hub 通道".to_owned()))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err(("disconnected", "本机 IPC 连接已断开，已回退 Hub 通道".to_owned()))
            }
        }
    }

    fn scrub(&self, text: &str) -> String {
        scrub_ipc_text(text, &[self.ipc_token.as_str(), self.hub_token.as_str()])
    }
}

#[cfg(unix)]
static NEXT_SEQ_ID: AtomicU64 = AtomicU64::new(1);

pub(crate) struct LocalIpcRegistry {
    active_scope: Option<String>,
    #[cfg(unix)]
    connections: HashMap<String, Arc<IpcConnection>>,
}

impl LocalIpcRegistry {
    fn new() -> Self {
        Self {
            active_scope: None,
            #[cfg(unix)]
            connections: HashMap::new(),
        }
    }

    /// 切换账号/网络或登出时立即断开所有旧连接并重置作用域。
    pub(crate) fn enforce_scope(&mut self, scope: &str) -> usize {
        if self.active_scope.as_deref() == Some(scope) {
            return 0;
        }
        let dropped = self.clear_all();
        self.active_scope = if scope.is_empty() {
            None
        } else {
            Some(scope.to_owned())
        };
        dropped
    }

    pub(crate) fn clear_all(&mut self) -> usize {
        self.active_scope = None;
        #[cfg(unix)]
        {
            let drained: Vec<Arc<IpcConnection>> =
                self.connections.drain().map(|(_, c)| c).collect();
            let count = drained.len();
            for conn in drained {
                conn.shutdown();
            }
            count
        }
        #[cfg(not(unix))]
        {
            0
        }
    }

    pub(crate) fn disconnect_node(&mut self, node_id: &str) -> bool {
        #[cfg(unix)]
        {
            if let Some(conn) = self.connections.remove(node_id) {
                conn.shutdown();
                return true;
            }
        }
        #[cfg(not(unix))]
        {
            let _ = node_id;
        }
        false
    }

    #[cfg(unix)]
    fn get_live(&self, scope: &str, node_id: &str) -> Option<Arc<IpcConnection>> {
        if self.active_scope.as_deref() != Some(scope) {
            return None;
        }
        let conn = self.connections.get(node_id)?;
        if conn.scope == scope && !conn.is_closed() {
            Some(Arc::clone(conn))
        } else {
            None
        }
    }

    #[cfg(unix)]
    fn insert(&mut self, conn: Arc<IpcConnection>) {
        if self.active_scope.as_deref() != Some(conn.scope.as_str()) {
            self.clear_all();
            self.active_scope = Some(conn.scope.clone());
        }
        if let Some(prev) = self.connections.insert(conn.node_id.clone(), conn) {
            prev.shutdown();
        }
        while self.connections.len() > MAX_ACTIVE_CONNECTIONS {
            if let Some(oldest_key) = self.connections.keys().next().cloned() {
                if let Some(evicted) = self.connections.remove(&oldest_key) {
                    evicted.shutdown();
                }
            } else {
                break;
            }
        }
    }

    #[cfg(unix)]
    fn remove_if_same(&mut self, node_id: &str, conn_id: &str) {
        let should_remove = self
            .connections
            .get(node_id)
            .map(|c| c.conn_id == conn_id)
            .unwrap_or(false);
        if should_remove {
            self.connections.remove(node_id);
        }
    }

    #[cfg(test)]
    fn active_count(&self) -> usize {
        #[cfg(unix)]
        {
            self.connections.len()
        }
        #[cfg(not(unix))]
        {
            0
        }
    }
}

static IPC_REGISTRY: LazyLock<Arc<Mutex<LocalIpcRegistry>>> =
    LazyLock::new(|| Arc::new(Mutex::new(LocalIpcRegistry::new())));

pub fn disconnect_all() {
    let mut reg = IPC_REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
    reg.clear_all();
}

/// 连接并完成内核同 UID 核验 + `auth` 握手（严格：peer UID 不符时 0 字节发出，绝不发送 token）。
#[cfg(unix)]
fn connect_and_authenticate(
    registry: Arc<Mutex<LocalIpcRegistry>>,
    scope: &str,
    hub_token: &str,
    discovery: VerifiedDiscovery,
    expected_uid: u32,
    peer_uid_fn: PeerUidFn,
    sink: EventSink,
) -> Result<Arc<IpcConnection>, (&'static str, String)> {
    let mut stream = UnixStream::connect(&discovery.endpoint).map_err(|_| {
        (
            "connect_failed",
            "无法连接本机 IPC socket（节点可能已重启），已回退 Hub 通道".to_owned(),
        )
    })?;
    let _ = stream.set_write_timeout(Some(Duration::from_millis(WRITE_TIMEOUT_MS)));
    let _ = stream.set_read_timeout(Some(Duration::from_millis(AUTH_TIMEOUT_MS)));

    // 🔴 硬红线 ③：发送任何字节（尤其是 auth token）之前先做内核同 UID 校验！
    let peer_uid = match peer_uid_fn(&stream) {
        Ok(uid) => uid,
        Err(code) => {
            let _ = stream.shutdown(Shutdown::Both);
            drop(stream);
            return Err((code, "无法校验本机 IPC 对端身份，已拒绝连接并回退 Hub 通道".to_owned()));
        }
    };
    if peer_uid != expected_uid {
        let _ = stream.shutdown(Shutdown::Both);
        drop(stream);
        return Err((
            "peer_uid_mismatch",
            "本机 IPC 服务端用户归属校验失败，已立即断连并回退 Hub 通道".to_owned(),
        ));
    }

    // 校验通过后才发送首帧 `auth`（token 仅存在于此帧，绝不写日志或返回前端）
    let auth_id = format!("auth-{}", NEXT_SEQ_ID.fetch_add(1, Ordering::Relaxed));
    let auth_frame = serde_json::json!({
        "id": auth_id,
        "cmd": "auth",
        "version": LOCAL_IPC_PROTOCOL_VERSION,
        "node_id": discovery.node_id,
        "token": discovery.token.as_str(),
    });
    if let Err(code) = write_ndjson_frame(&mut stream, &auth_frame) {
        let _ = stream.shutdown(Shutdown::Both);
        return Err((code, "发送本机 IPC 握手帧失败，已回退 Hub 通道".to_owned()));
    }

    let mut reader = BufReader::new(stream.try_clone().map_err(|_| {
        ("io_error", "无法初始化本机 IPC 读通道".to_owned())
    })?);
    let line = match read_bounded_line(&mut reader, MAX_INBOUND_LINE_BYTES) {
        Ok(Some(l)) => l,
        Ok(None) => {
            let _ = stream.shutdown(Shutdown::Both);
            return Err(("auth_closed", "本机 IPC 握手被服务端关闭".to_owned()));
        }
        Err(code) => {
            let _ = stream.shutdown(Shutdown::Both);
            return Err((code, "本机 IPC 握手超时或帧异常".to_owned()));
        }
    };

    let secrets = [discovery.token.as_str(), hub_token];
    let parsed: serde_json::Value = serde_json::from_str(&line).map_err(|_| {
        let _ = stream.shutdown(Shutdown::Both);
        ("invalid_json", "本机 IPC 握手响应无效".to_owned())
    })?;
    if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let code = parsed
            .get("code")
            .and_then(|v| v.as_str())
            .unwrap_or("auth_failed");
        let err_msg = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .map(|s| scrub_ipc_text(s, &secrets))
            .unwrap_or_else(|| "本机 IPC 鉴权失败".to_owned());
        let _ = stream.shutdown(Shutdown::Both);
        return Err((
            match code {
                "auth_failed" => "auth_failed",
                "auth_timeout" => "auth_timeout",
                "too_many_clients" => "too_many_clients",
                _ => "auth_failed",
            },
            err_msg,
        ));
    }
    if parsed.get("node_id").and_then(|v| v.as_str()) != Some(discovery.node_id.as_str()) {
        let _ = stream.shutdown(Shutdown::Both);
        return Err((
            "node_id_mismatch",
            "本机 IPC 握手返回的 node_id 不匹配，已断开连接".to_owned(),
        ));
    }

    let runtime = parsed
        .get("runtime")
        .and_then(|v| v.as_str())
        .map(|s| scrub_ipc_text(s, &secrets));
    let capabilities = parsed.get("capabilities").and_then(|c| {
        Some(LocalIpcCapabilities {
            interrupt: c.get("interrupt")?.as_bool()?,
            stop: c.get("stop")?.as_bool()?,
            steer: c.get("steer").and_then(|v| v.as_bool()).unwrap_or(false),
        })
    });

    // 握手完成后清除读超时，交由后台读线程持续监听过程流与 RPC 响应
    let _ = reader.get_ref().set_read_timeout(None);

    let conn_id = format!("ipc-{}", uuid::Uuid::new_v4());
    let conn = Arc::new(IpcConnection {
        scope: scope.to_owned(),
        node_id: discovery.node_id,
        conn_id: conn_id.clone(),
        runtime,
        capabilities,
        writer: Mutex::new(stream),
        pending: Mutex::new(HashMap::new()),
        closed: AtomicBool::new(false),
        ipc_token: discovery.token,
        hub_token: SecretToken::new(hub_token.to_owned()),
    });

    {
        let mut reg = registry.lock().unwrap_or_else(|e| e.into_inner());
        reg.insert(Arc::clone(&conn));
    }

    let conn_bg = Arc::clone(&conn);
    let reg_bg = Arc::clone(&registry);
    let _ = thread::Builder::new()
        .name(format!("local-ipc-{}", &conn_id[..conn_id.len().min(12)]))
        .spawn(move || {
            let disconnect_code;
            let mut disconnect_reason: Option<String> = None;
            loop {
                if conn_bg.is_closed() {
                    disconnect_code = "closed";
                    break;
                }
                match read_bounded_line(&mut reader, MAX_INBOUND_LINE_BYTES) {
                    Ok(Some(raw_line)) => {
                        let trimmed = raw_line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                            continue;
                        };
                        let secrets = [conn_bg.ipc_token.as_str(), conn_bg.hub_token.as_str()];
                        if let Some(ev) = parse_forwarded_event(&val, &secrets) {
                            sink(LocalIpcTauriEvent::Event {
                                scope: conn_bg.scope.clone(),
                                node_id: conn_bg.node_id.clone(),
                                conn_id: conn_bg.conn_id.clone(),
                                event: ev,
                            });
                            continue;
                        }
                        if let Some(req_id) = val.get("id").and_then(|v| v.as_str()) {
                            let waiter = {
                                let mut pending =
                                    conn_bg.pending.lock().unwrap_or_else(|e| e.into_inner());
                                pending.remove(req_id)
                            };
                            if let Some(tx) = waiter {
                                let _ = tx.send(val);
                            }
                        }
                    }
                    Ok(None) => {
                        disconnect_code = "eof";
                        break;
                    }
                    Err(code) => {
                        disconnect_code = code;
                        disconnect_reason = Some(format!("本机 IPC 读通道中断（{code}）"));
                        break;
                    }
                }
            }
            let was_already_closed = conn_bg.closed.swap(true, Ordering::SeqCst);
            if let Ok(mut pending) = conn_bg.pending.lock() {
                pending.clear();
            }
            if let Ok(mut reg) = reg_bg.lock() {
                reg.remove_if_same(&conn_bg.node_id, &conn_bg.conn_id);
            }
            if !was_already_closed {
                sink(LocalIpcTauriEvent::State {
                    scope: conn_bg.scope.clone(),
                    node_id: conn_bg.node_id.clone(),
                    conn_id: conn_bg.conn_id.clone(),
                    state: "disconnected".to_owned(),
                    code: Some(disconnect_code.to_owned()),
                    reason: disconnect_reason,
                });
            }
        });

    Ok(conn)
}

#[cfg(unix)]
fn handle_connect_verified(
    registry: Arc<Mutex<LocalIpcRegistry>>,
    scope: &str,
    hub_token: &str,
    discovery: VerifiedDiscovery,
    after_seq: u64,
    expected_uid: u32,
    peer_uid_fn: PeerUidFn,
    sink: EventSink,
) -> LocalIpcResponse {
    let conn = match connect_and_authenticate(
        Arc::clone(&registry),
        scope,
        hub_token,
        discovery,
        expected_uid,
        peer_uid_fn,
        Arc::clone(&sink),
    ) {
        Ok(c) => c,
        Err((code, err)) => return LocalIpcResponse::failed(code, err),
    };

    let sub_frame = serde_json::json!({
        "cmd": "subscribe",
        "after_seq": after_seq,
    });
    match conn.send_rpc(sub_frame, RPC_TIMEOUT_MS) {
        Ok(resp) => {
            if resp.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                let code = resp
                    .get("code")
                    .and_then(|v| v.as_str())
                    .unwrap_or("subscribe_failed");
                let err = resp
                    .get("error")
                    .and_then(|v| v.as_str())
                    .map(|s| conn.scrub(s))
                    .unwrap_or_else(|| "订阅本机 IPC 过程流失败".to_owned());
                conn.shutdown();
                if let Ok(mut reg) = registry.lock() {
                    reg.remove_if_same(&conn.node_id, &conn.conn_id);
                }
                return LocalIpcResponse::failed(code, err);
            }
            let mut out = LocalIpcResponse::base(true, true, true);
            out.conn_id = Some(conn.conn_id.clone());
            out.scope = Some(conn.scope.clone());
            out.node_id = Some(conn.node_id.clone());
            out.runtime = conn.runtime.clone();
            out.capabilities = conn.capabilities.clone();
            out.subscribed = Some(
                resp.get("subscribed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true),
            );
            out.replay_from_seq = resp.get("replay_from_seq").and_then(|v| v.as_u64());
            out.latest_seq = resp.get("latest_seq").and_then(|v| v.as_u64());
            sink(LocalIpcTauriEvent::State {
                scope: conn.scope.clone(),
                node_id: conn.node_id.clone(),
                conn_id: conn.conn_id.clone(),
                state: "connected".to_owned(),
                code: None,
                reason: None,
            });
            out
        }
        Err((code, err)) => {
            conn.shutdown();
            if let Ok(mut reg) = registry.lock() {
                reg.remove_if_same(&conn.node_id, &conn.conn_id);
            }
            LocalIpcResponse::failed(code, err)
        }
    }
}

#[cfg(unix)]
fn handle_status_on_conn(conn: &IpcConnection) -> LocalIpcResponse {
    match conn.send_rpc(serde_json::json!({ "cmd": "status" }), RPC_TIMEOUT_MS) {
        Ok(resp) => {
            if resp.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                let code = resp
                    .get("code")
                    .and_then(|v| v.as_str())
                    .unwrap_or("status_failed");
                let err = resp
                    .get("error")
                    .and_then(|v| v.as_str())
                    .map(|s| conn.scrub(s))
                    .unwrap_or_else(|| "查询本机 IPC 状态失败".to_owned());
                return LocalIpcResponse::failed(code, err);
            }
            let mut out = LocalIpcResponse::base(true, true, true);
            out.conn_id = Some(conn.conn_id.clone());
            out.scope = Some(conn.scope.clone());
            out.node_id = Some(conn.node_id.clone());
            out.state = resp
                .get("state")
                .and_then(|v| v.as_str())
                .map(|s| conn.scrub(s));
            out.phase = resp
                .get("phase")
                .and_then(|v| v.as_str())
                .map(|s| conn.scrub(s));
            out.active_task_id = resp
                .get("active_task_id")
                .and_then(|v| v.as_str())
                .map(|s| conn.scrub(s));
            out.last_seq = resp.get("last_seq").and_then(|v| v.as_u64());
            out
        }
        Err((code, err)) => LocalIpcResponse::failed(code, err),
    }
}

#[cfg(unix)]
fn handle_control_on_conn(
    conn: &IpcConnection,
    cmd: &str,
    task_id: Option<&str>,
) -> LocalIpcResponse {
    let mut payload = serde_json::json!({ "cmd": cmd });
    if let Some(tid) = task_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("task_id".to_owned(), serde_json::Value::String(tid.to_owned()));
        }
    }
    match conn.send_rpc(payload, RPC_TIMEOUT_MS) {
        Ok(resp) => {
            let ok = resp.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            let mut out = LocalIpcResponse::base(ok, true, true);
            out.conn_id = Some(conn.conn_id.clone());
            out.scope = Some(conn.scope.clone());
            out.node_id = Some(conn.node_id.clone());
            out.interrupted = Some(
                resp.get("interrupted")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
            );
            out.code = resp
                .get("code")
                .and_then(|v| v.as_str())
                .map(|s| conn.scrub(s));
            out.reason = resp
                .get("reason")
                .and_then(|v| v.as_str())
                .map(|s| conn.scrub(s));
            out.error = resp
                .get("error")
                .and_then(|v| v.as_str())
                .map(|s| conn.scrub(s));
            out
        }
        Err((code, err)) => {
            let mut out = LocalIpcResponse::failed(code, err);
            out.interrupted = Some(false);
            out
        }
    }
}

/// 生产 Tauri 命令入口：单一受控入口 `local_ipc_command`，前端严禁传路径或 IPC token。
#[tauri::command]
pub async fn local_ipc_command(
    app: tauri::AppHandle,
    req: LocalIpcRequest,
) -> Result<LocalIpcResponse, String> {
    let sink: EventSink = Arc::new(move |ev| {
        let _ = app.emit(LOCAL_IPC_EVENT_NAME, ev);
    });
    Ok(execute_local_ipc_request(Arc::clone(&IPC_REGISTRY), req, home_dir(), sink).await)
}

async fn execute_local_ipc_request(
    registry: Arc<Mutex<LocalIpcRegistry>>,
    req: LocalIpcRequest,
    home: Option<PathBuf>,
    sink: EventSink,
) -> LocalIpcResponse {
    match req {
        LocalIpcRequest::Disconnect { node_id } => {
            if validate_node_id(&node_id).is_err() {
                return LocalIpcResponse::not_matched("invalid_node_id", "非法 node_id");
            }
            let mut reg = registry.lock().unwrap_or_else(|e| e.into_inner());
            let removed = reg.disconnect_node(node_id.trim());
            let mut out = LocalIpcResponse::base(true, removed, cfg!(unix));
            out.node_id = Some(node_id.trim().to_owned());
            out
        }
        LocalIpcRequest::ClearScope { scope } => {
            let mut reg = registry.lock().unwrap_or_else(|e| e.into_inner());
            match scope.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(next_scope) => {
                    reg.enforce_scope(next_scope);
                }
                None => {
                    reg.clear_all();
                }
            }
            LocalIpcResponse::base(true, true, cfg!(unix))
        }
        #[cfg(not(unix))]
        LocalIpcRequest::Connect { .. }
        | LocalIpcRequest::Status { .. }
        | LocalIpcRequest::Interrupt { .. }
        | LocalIpcRequest::Stop { .. } => {
            let _ = (home, sink);
            LocalIpcResponse::unsupported()
        }
        #[cfg(unix)]
        LocalIpcRequest::Connect {
            node_id,
            server_url,
            token,
            network_id,
            after_seq,
        } => {
            let Ok(clean_id) = validate_node_id(&node_id) else {
                return LocalIpcResponse::not_matched("invalid_node_id", "非法 node_id");
            };
            let clean_id = clean_id.to_owned();
            let scope = auth_scope_fingerprint(&server_url, &token, network_id.as_deref());
            {
                let mut reg = registry.lock().unwrap_or_else(|e| e.into_inner());
                reg.enforce_scope(&scope);
            }
            let Some(home_path) = home else {
                return LocalIpcResponse::not_matched("home_missing", "无法定位用户主目录");
            };
            let Some(hub_config_path) = ensure_hub_authorized(
                &server_url,
                &token,
                network_id.as_deref(),
                &clean_id,
                Some(&home_path),
            )
            .await
            else {
                return LocalIpcResponse::not_matched("unauthorized", "当前账号无权访问该本机节点");
            };
            let Some(verified) =
                resolve_local_node_by_id(&clean_id, hub_config_path.as_deref(), Some(&home_path))
            else {
                return LocalIpcResponse::not_matched("not_local", "目标节点未运行在本机");
            };
            let uid = current_euid();
            let discovery = match verify_discovery_and_socket(
                &verified.node_dir,
                &home_path,
                &clean_id,
                &server_url,
                network_id.as_deref(),
                uid,
            ) {
                Ok(d) => d,
                Err((code, msg)) => {
                    return LocalIpcResponse::not_matched(code, scrub_ipc_text(&msg, &[&token]));
                }
            };
            let after = after_seq.unwrap_or(0);
            tauri::async_runtime::spawn_blocking(move || {
                handle_connect_verified(
                    registry,
                    &scope,
                    &token,
                    discovery,
                    after,
                    uid,
                    kernel_peer_uid,
                    sink,
                )
            })
            .await
            .unwrap_or_else(|_| LocalIpcResponse::failed("internal_error", "本机 IPC 连接任务异常终止"))
        }
        #[cfg(unix)]
        LocalIpcRequest::Status {
            node_id,
            server_url,
            token,
            network_id,
        } => {
            execute_rpc_command(
                registry,
                &node_id,
                &server_url,
                &token,
                network_id.as_deref(),
                home,
                sink,
                RpcOp::Status,
            )
            .await
        }
        #[cfg(unix)]
        LocalIpcRequest::Interrupt {
            node_id,
            server_url,
            token,
            network_id,
            task_id,
        } => {
            execute_rpc_command(
                registry,
                &node_id,
                &server_url,
                &token,
                network_id.as_deref(),
                home,
                sink,
                RpcOp::Control {
                    cmd: "interrupt",
                    task_id,
                },
            )
            .await
        }
        #[cfg(unix)]
        LocalIpcRequest::Stop {
            node_id,
            server_url,
            token,
            network_id,
            task_id,
        } => {
            execute_rpc_command(
                registry,
                &node_id,
                &server_url,
                &token,
                network_id.as_deref(),
                home,
                sink,
                RpcOp::Control {
                    cmd: "stop",
                    task_id,
                },
            )
            .await
        }
    }
}

#[cfg(unix)]
enum RpcOp {
    Status,
    Control {
        cmd: &'static str,
        task_id: Option<String>,
    },
}

#[cfg(unix)]
async fn execute_rpc_command(
    registry: Arc<Mutex<LocalIpcRegistry>>,
    node_id: &str,
    server_url: &str,
    token: &str,
    network_id: Option<&str>,
    home: Option<PathBuf>,
    sink: EventSink,
    op: RpcOp,
) -> LocalIpcResponse {
    let Ok(clean_id) = validate_node_id(node_id) else {
        return LocalIpcResponse::not_matched("invalid_node_id", "非法 node_id");
    };
    let clean_id = clean_id.to_owned();
    let scope = auth_scope_fingerprint(server_url, token, network_id);

    let existing = {
        let mut reg = registry.lock().unwrap_or_else(|e| e.into_inner());
        reg.enforce_scope(&scope);
        reg.get_live(&scope, &clean_id)
    };

    let conn = if let Some(c) = existing {
        c
    } else {
        let Some(home_path) = home else {
            return LocalIpcResponse::not_matched("home_missing", "无法定位用户主目录");
        };
        let Some(hub_config_path) = ensure_hub_authorized(
            server_url,
            token,
            network_id,
            &clean_id,
            Some(&home_path),
        )
        .await
        else {
            return LocalIpcResponse::not_matched("unauthorized", "当前账号无权访问该本机节点");
        };
        let Some(verified) =
            resolve_local_node_by_id(&clean_id, hub_config_path.as_deref(), Some(&home_path))
        else {
            return LocalIpcResponse::not_matched("not_local", "目标节点未运行在本机");
        };
        let uid = current_euid();
        let discovery = match verify_discovery_and_socket(
            &verified.node_dir,
            &home_path,
            &clean_id,
            server_url,
            network_id,
            uid,
        ) {
            Ok(d) => d,
            Err((code, msg)) => {
                return LocalIpcResponse::not_matched(code, scrub_ipc_text(&msg, &[token]));
            }
        };
        let scope_owned = scope.clone();
        let tok_owned = token.to_owned();
        let reg_clone = Arc::clone(&registry);
        match tauri::async_runtime::spawn_blocking(move || {
            connect_and_authenticate(
                reg_clone,
                &scope_owned,
                &tok_owned,
                discovery,
                uid,
                kernel_peer_uid,
                sink,
            )
        })
        .await
        {
            Ok(Ok(c)) => c,
            Ok(Err((code, msg))) => return LocalIpcResponse::failed(code, msg),
            Err(_) => return LocalIpcResponse::failed("internal_error", "本机 IPC 连接异常"),
        }
    };

    tauri::async_runtime::spawn_blocking(move || match op {
        RpcOp::Status => handle_status_on_conn(&conn),
        RpcOp::Control { cmd, task_id } => handle_control_on_conn(&conn, cmd, task_id.as_deref()),
    })
    .await
    .unwrap_or_else(|_| LocalIpcResponse::failed("internal_error", "本机 IPC 指令执行异常"))
}

// ── 全面单元与真 UDS 集成测试 ──

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_extraction_matches_agent_node_contract() {
        assert_eq!(
            extract_hub_url_origin("https://ANET.SH:443/api/nodes?x=1"),
            Some("https://anet.sh".to_owned())
        );
        assert_eq!(
            extract_hub_url_origin("http://127.0.0.1:9200/mcp"),
            Some("http://127.0.0.1:9200".to_owned())
        );
        assert_eq!(
            extract_hub_url_origin("https://user:pass@hub.example.com/path"),
            Some("https://hub.example.com".to_owned())
        );
        assert_eq!(
            extract_hub_url_origin("http://localhost:80/"),
            Some("http://localhost".to_owned())
        );
        assert_eq!(extract_hub_url_origin("ftp://hub.example.com"), None);
        assert_eq!(extract_hub_url_origin("   "), None);
    }

    #[test]
    fn secret_token_never_leaks_via_debug_display_or_scrub() {
        let ipc_tok = "ipc_secret_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6";
        let hub_tok = "utok_sensitive_user_token_99887766";
        let secret = SecretToken::new(ipc_tok.to_owned());
        assert_eq!(format!("{secret:?}"), "[REDACTED]");
        assert_eq!(format!("{secret}"), "[REDACTED]");
        assert!(!format!("{secret:?}").contains(ipc_tok));

        let leaked_err = format!("failed auth with token={ipc_tok} and bearer={hub_tok}");
        let scrubbed = scrub_ipc_text(&leaked_err, &[ipc_tok, hub_tok]);
        assert!(!scrubbed.contains(ipc_tok), "ipc token leaked: {scrubbed}");
        assert!(!scrubbed.contains(hub_tok), "hub token leaked: {scrubbed}");
        assert!(scrubbed.contains("[REDACTED]"));
    }

    #[test]
    fn event_parser_whitelists_only_known_kinds_and_scrubs_secrets() {
        let ipc_tok = "ipc_tok_9876543210abcdef";
        let valid = serde_json::json!({
            "type": "event",
            "seq": 7,
            "ts": "2026-12-06T15:00:00Z",
            "task_id": "t_1",
            "kind": "thinking",
            "data": { "text": format!("leaked {ipc_tok}") },
            "extra_secret": ipc_tok
        });
        let parsed = parse_forwarded_event(&valid, &[ipc_tok]).expect("valid event");
        assert_eq!(parsed.seq, 7);
        assert_eq!(parsed.kind, "thinking");
        let ser = serde_json::to_string(&parsed).unwrap();
        assert!(!ser.contains(ipc_tok), "token leaked into forwarded event: {ser}");
        assert!(!ser.contains("extra_secret"));

        let unknown_kind = serde_json::json!({
            "type": "event",
            "seq": 8,
            "ts": "2026-12-06T15:00:01Z",
            "task_id": null,
            "kind": "raw_secret_dump",
            "data": {}
        });
        assert!(parse_forwarded_event(&unknown_kind, &[ipc_tok]).is_none());
    }

    #[test]
    fn expected_socket_filename_is_16_hex_sha256_prefix() {
        let name = expected_socket_filename("node_abc_123");
        assert!(name.ends_with(".sock"));
        assert_eq!(name.len(), 21);
        assert_eq!(name, expected_socket_filename("node_abc_123"));
        assert_ne!(name, expected_socket_filename("node_abc_124"));
    }

    #[test]
    fn windows_unsupported_response_is_fail_closed() {
        let r = LocalIpcResponse::unsupported();
        assert!(!r.ok);
        assert!(!r.matched);
        assert!(!r.supported);
        assert_eq!(r.code.as_deref(), Some("unsupported"));
    }

    #[cfg(not(unix))]
    #[test]
    fn windows_commands_fail_closed_cleanly() {
        let reg = Arc::new(Mutex::new(LocalIpcRegistry::new()));
        let mut guard = reg.lock().unwrap();
        assert_eq!(guard.enforce_scope("scope_a"), 0);
        assert!(!guard.disconnect_node("node_win_1"));
        assert_eq!(guard.clear_all(), 0);
        assert_eq!(guard.active_count(), 0);
        let resp = LocalIpcResponse::unsupported();
        assert!(!resp.ok && !resp.matched && !resp.supported);
        assert_eq!(resp.code.as_deref(), Some("unsupported"));
    }

    #[cfg(unix)]
    mod unix_e2e {
        use super::*;
        use std::os::unix::fs::symlink;
        use std::os::unix::net::UnixListener;

        struct MockNodeEnv {
            _tmp: tempfile::TempDir,
            home: PathBuf,
            node_dir: PathBuf,
            run_dir: PathBuf,
            socket_path: PathBuf,
            discovery_path: PathBuf,
            node_id: String,
            network_id: String,
            hub_url: String,
            ipc_token: String,
        }

        impl MockNodeEnv {
            fn new(node_id: &str) -> Self {
                // 使用短路径 /tmp 目录确保 socket 路径绝对 ≤ 103 字节（兼容 macOS sun_path 104B 上限）
                let tmp = tempfile::Builder::new()
                    .prefix("anipc-")
                    .tempdir_in("/tmp")
                    .expect("tempdir");
                let home = tmp.path().to_path_buf();
                let anet = home.join(".anet");
                let run_dir = anet.join("run");
                let node_dir = anet.join("nodes").join("demo");
                fs::create_dir_all(&run_dir).unwrap();
                fs::create_dir_all(&node_dir).unwrap();
                fs::set_permissions(&run_dir, fs::Permissions::from_mode(0o700)).unwrap();

                let socket_path = run_dir.join(expected_socket_filename(node_id));
                let discovery_path = node_dir.join(LOCAL_IPC_DISCOVERY_FILENAME);
                Self {
                    _tmp: tmp,
                    home,
                    node_dir,
                    run_dir,
                    socket_path,
                    discovery_path,
                    node_id: node_id.to_owned(),
                    network_id: "net_test_5996".to_owned(),
                    hub_url: "https://hub.example.test:8443/api".to_owned(),
                    ipc_token: "ipc_tok_secret_0123456789abcdef0123456789abcdef".to_owned(),
                }
            }

            fn write_discovery(&self, meta_sock: &fs::Metadata, override_json: Option<serde_json::Value>) {
                let mut obj = serde_json::json!({
                    "version": 1,
                    "node_id": self.node_id,
                    "network_id": self.network_id,
                    "hub_url_origin": "https://hub.example.test:8443",
                    "transport": "unix",
                    "endpoint": self.socket_path.to_string_lossy(),
                    "token": self.ipc_token,
                    "pid": std::process::id(),
                    "socket_dev": meta_sock.dev(),
                    "socket_ino": meta_sock.ino(),
                    "started_at": "2026-12-06T15:00:00Z"
                });
                if let Some(patch) = override_json {
                    if let (Some(dst), Some(src)) = (obj.as_object_mut(), patch.as_object()) {
                        for (k, v) in src {
                            dst.insert(k.clone(), v.clone());
                        }
                    }
                }
                fs::write(&self.discovery_path, serde_json::to_vec(&obj).unwrap()).unwrap();
                fs::set_permissions(&self.discovery_path, fs::Permissions::from_mode(0o600)).unwrap();
            }

            fn bind_socket(&self, mode: u32) -> (UnixListener, fs::Metadata) {
                let listener = UnixListener::bind(&self.socket_path).expect("bind unix socket");
                fs::set_permissions(&self.socket_path, fs::Permissions::from_mode(mode)).unwrap();
                let meta = fs::symlink_metadata(&self.socket_path).unwrap();
                (listener, meta)
            }
        }

        #[test]
        fn full_unix_ipc_roundtrip_auth_subscribe_events_status_interrupt_stop_and_clear_scope() {
            let env = MockNodeEnv::new("n_ipc_5996_ok");
            let (listener, sock_meta) = env.bind_socket(0o600);
            env.write_discovery(&sock_meta, None);

            let expected_tok = env.ipc_token.clone();
            let expected_nid = env.node_id.clone();

            // 真实 UDS mock 服务端：校验 auth、推送 replay + live 事件、响应 status / interrupt / stop
            let srv = thread::spawn(move || {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut reader = BufReader::new(stream.try_clone().unwrap());

                // 1. auth
                let line = read_bounded_line(&mut reader, 4096).unwrap().unwrap();
                let auth: serde_json::Value = serde_json::from_str(&line).unwrap();
                assert_eq!(auth["cmd"], "auth");
                assert_eq!(auth["version"], 1);
                assert_eq!(auth["node_id"], expected_nid);
                assert_eq!(auth["token"], expected_tok);
                write_ndjson_frame(
                    &mut stream,
                    &serde_json::json!({
                        "id": auth["id"],
                        "ok": true,
                        "version": 1,
                        "node_id": expected_nid,
                        "runtime": "antigravity-acp",
                        "capabilities": { "interrupt": true, "stop": true, "steer": false }
                    }),
                )
                .unwrap();

                // 2. command loop
                while let Ok(Some(raw)) = read_bounded_line(&mut reader, 4096) {
                    let req: serde_json::Value = serde_json::from_str(&raw).unwrap();
                    let id = req["id"].clone();
                    match req["cmd"].as_str().unwrap_or("") {
                        "subscribe" => {
                            write_ndjson_frame(
                                &mut stream,
                                &serde_json::json!({
                                    "id": id,
                                    "ok": true,
                                    "subscribed": true,
                                    "replay_from_seq": 1,
                                    "latest_seq": 2
                                }),
                            )
                            .unwrap();
                            write_ndjson_frame(
                                &mut stream,
                                &serde_json::json!({
                                    "type": "event",
                                    "seq": 1,
                                    "ts": "2026-12-06T15:00:01Z",
                                    "task_id": "t_live_1",
                                    "kind": "phase",
                                    "data": { "phase": "thinking" }
                                }),
                            )
                            .unwrap();
                            write_ndjson_frame(
                                &mut stream,
                                &serde_json::json!({
                                    "type": "event",
                                    "seq": 2,
                                    "ts": "2026-12-06T15:00:02Z",
                                    "task_id": "t_live_1",
                                    "kind": "thinking",
                                    "data": { "text": format!("analyzing safely (never leak {expected_tok})") }
                                }),
                            )
                            .unwrap();
                        }
                        "status" => {
                            write_ndjson_frame(
                                &mut stream,
                                &serde_json::json!({
                                    "id": id,
                                    "ok": true,
                                    "state": "working",
                                    "phase": "running_tool",
                                    "active_task_id": "t_live_1",
                                    "last_seq": 2
                                }),
                            )
                            .unwrap();
                        }
                        "interrupt" => {
                            write_ndjson_frame(
                                &mut stream,
                                &serde_json::json!({
                                    "id": id,
                                    "ok": true,
                                    "interrupted": true,
                                    "reason": "turn_cancelled"
                                }),
                            )
                            .unwrap();
                        }
                        "stop" => {
                            write_ndjson_frame(
                                &mut stream,
                                &serde_json::json!({
                                    "id": id,
                                    "ok": false,
                                    "interrupted": false,
                                    "code": "no_active_turn",
                                    "error": format!("no active turn ({expected_tok})")
                                }),
                            )
                            .unwrap();
                        }
                        _ => break,
                    }
                }
            });

            let uid = current_euid();
            let discovery = verify_discovery_and_socket(
                &env.node_dir,
                &env.home,
                &env.node_id,
                &env.hub_url,
                Some(&env.network_id),
                uid,
            )
            .expect("discovery + socket should pass all security gates");

            let registry = Arc::new(Mutex::new(LocalIpcRegistry::new()));
            let events = Arc::new(Mutex::new(Vec::<LocalIpcTauriEvent>::new()));
            let events_sink_ref = Arc::clone(&events);
            let sink: EventSink = Arc::new(move |ev| {
                events_sink_ref.lock().unwrap().push(ev);
            });

            let scope_a = auth_scope_fingerprint(&env.hub_url, "utok_account_a", Some(&env.network_id));
            let connect_res = handle_connect_verified(
                Arc::clone(&registry),
                &scope_a,
                "utok_account_a",
                discovery,
                0,
                uid,
                kernel_peer_uid,
                Arc::clone(&sink),
            );
            assert!(connect_res.ok && connect_res.matched && connect_res.supported);
            assert_eq!(connect_res.runtime.as_deref(), Some("antigravity-acp"));
            assert_eq!(connect_res.subscribed, Some(true));
            assert_eq!(
                connect_res.capabilities,
                Some(LocalIpcCapabilities {
                    interrupt: true,
                    stop: true,
                    steer: false,
                })
            );
            // token 绝不出现在响应中
            let connect_json = serde_json::to_string(&connect_res).unwrap();
            assert!(!connect_json.contains(&env.ipc_token));
            assert!(!connect_json.contains("utok_account_a"));

            // 等待异步转发的两条过程流事件到达
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            loop {
                let count = events
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|e| matches!(e, LocalIpcTauriEvent::Event { .. }))
                    .count();
                if count >= 2 || std::time::Instant::now() >= deadline {
                    break;
                }
                thread::sleep(Duration::from_millis(15));
            }
            {
                let captured = events.lock().unwrap();
                let forwarded: Vec<&LocalIpcForwardedEvent> = captured
                    .iter()
                    .filter_map(|e| match e {
                        LocalIpcTauriEvent::Event { event, .. } => Some(event),
                        _ => None,
                    })
                    .collect();
                assert_eq!(forwarded.len(), 2);
                assert_eq!(forwarded[0].kind, "phase");
                assert_eq!(forwarded[1].kind, "thinking");
                let all_ev_json = serde_json::to_string(&*captured).unwrap();
                assert!(!all_ev_json.contains(&env.ipc_token), "token leaked into emitted event: {all_ev_json}");
            }

            // status / interrupt / stop 复用当前连接
            let conn = registry.lock().unwrap().get_live(&scope_a, &env.node_id).unwrap();
            let status_res = handle_status_on_conn(&conn);
            assert!(status_res.ok);
            assert_eq!(status_res.state.as_deref(), Some("working"));
            assert_eq!(status_res.phase.as_deref(), Some("running_tool"));
            assert_eq!(status_res.active_task_id.as_deref(), Some("t_live_1"));

            let int_res = handle_control_on_conn(&conn, "interrupt", Some("t_live_1"));
            assert!(int_res.ok && int_res.interrupted == Some(true));

            let stop_res = handle_control_on_conn(&conn, "stop", None);
            assert!(!stop_res.ok && stop_res.interrupted == Some(false));
            assert_eq!(stop_res.code.as_deref(), Some("no_active_turn"));
            // 错误文案中的 token 必须被彻底擦除
            assert!(!stop_res.error.as_deref().unwrap_or("").contains(&env.ipc_token));

            // 切账号 / 切作用域立即断开全部旧连接并清空状态
            let scope_b = auth_scope_fingerprint(&env.hub_url, "utok_account_b", Some(&env.network_id));
            let dropped = registry.lock().unwrap().enforce_scope(&scope_b);
            assert_eq!(dropped, 1);
            assert_eq!(registry.lock().unwrap().active_count(), 0);
            assert!(conn.is_closed());

            let _ = srv.join();
        }

        #[test]
        fn peer_uid_mismatch_closes_immediately_and_never_sends_token() {
            let env = MockNodeEnv::new("n_ipc_5996_uid");
            let (listener, sock_meta) = env.bind_socket(0o600);
            env.write_discovery(&sock_meta, None);

            let received_bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
            let recv_clone = Arc::clone(&received_bytes);
            let srv = thread::spawn(move || {
                let (mut stream, _) = listener.accept().expect("accept");
                let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                let mut buf = [0u8; 512];
                if let Ok(n) = std::io::Read::read(&mut stream, &mut buf) {
                    recv_clone.lock().unwrap().extend_from_slice(&buf[..n]);
                }
            });

            let uid = current_euid();
            let discovery = verify_discovery_and_socket(
                &env.node_dir,
                &env.home,
                &env.node_id,
                &env.hub_url,
                Some(&env.network_id),
                uid,
            )
            .expect("fs checks pass");

            fn spoofed_foreign_uid(_s: &UnixStream) -> Result<u32, &'static str> {
                Ok(current_euid().wrapping_add(1))
            }

            let registry = Arc::new(Mutex::new(LocalIpcRegistry::new()));
            let sink: EventSink = Arc::new(|_| {});
            let res = handle_connect_verified(
                Arc::clone(&registry),
                "scope_uid_test",
                "utok_test",
                discovery,
                0,
                uid,
                spoofed_foreign_uid,
                sink,
            );
            assert!(!res.ok);
            assert_eq!(res.code.as_deref(), Some("peer_uid_mismatch"));
            assert!(!serde_json::to_string(&res).unwrap().contains(&env.ipc_token));
            assert_eq!(registry.lock().unwrap().active_count(), 0);

            srv.join().unwrap();
            // 核心安全断言：服务端收到 0 字节（auth token 绝未被发出！）
            assert!(
                received_bytes.lock().unwrap().is_empty(),
                "peer_uid_mismatch MUST send zero bytes before closing!"
            );
        }

        #[test]
        fn fs_security_gates_reject_bad_modes_symlinks_and_scope_mismatch() {
            let env = MockNodeEnv::new("n_ipc_5996_fs");
            let (_listener, sock_meta) = env.bind_socket(0o600);
            env.write_discovery(&sock_meta, None);
            let uid = current_euid();

            // 1. ~/.anet/run 为 0755 → 拒绝
            fs::set_permissions(&env.run_dir, fs::Permissions::from_mode(0o755)).unwrap();
            let err = verify_discovery_and_socket(&env.node_dir, &env.home, &env.node_id, &env.hub_url, Some(&env.network_id), uid)
                .err()
                .expect("0755 run dir must fail");
            assert_eq!(err.0, "unsafe_run_dir_mode");
            fs::set_permissions(&env.run_dir, fs::Permissions::from_mode(0o700)).unwrap();

            // 2. local-ipc.json 为 0644 → 拒绝
            fs::set_permissions(&env.discovery_path, fs::Permissions::from_mode(0o644)).unwrap();
            let err = verify_discovery_and_socket(&env.node_dir, &env.home, &env.node_id, &env.hub_url, Some(&env.network_id), uid)
                .err()
                .expect("0644 discovery must fail");
            assert_eq!(err.0, "unsafe_discovery_mode");
            fs::set_permissions(&env.discovery_path, fs::Permissions::from_mode(0o600)).unwrap();

            // 3. socket 为 0660 → 拒绝
            fs::set_permissions(&env.socket_path, fs::Permissions::from_mode(0o660)).unwrap();
            let err = verify_discovery_and_socket(&env.node_dir, &env.home, &env.node_id, &env.hub_url, Some(&env.network_id), uid)
                .err()
                .expect("0660 socket must fail");
            assert_eq!(err.0, "unsafe_socket_mode");
            fs::set_permissions(&env.socket_path, fs::Permissions::from_mode(0o600)).unwrap();

            // 4. hub_url_origin 不一致 → 拒绝
            let err = verify_discovery_and_socket(&env.node_dir, &env.home, &env.node_id, "https://other-hub.test", Some(&env.network_id), uid)
                .err()
                .expect("origin mismatch must fail");
            assert_eq!(err.0, "hub_origin_mismatch");

            // 5. network_id 不一致 → 拒绝
            let err = verify_discovery_and_socket(&env.node_dir, &env.home, &env.node_id, &env.hub_url, Some("net_other"), uid)
                .err()
                .expect("network mismatch must fail");
            assert_eq!(err.0, "network_id_mismatch");

            // 6. socket_ino 不一致 → 拒绝
            env.write_discovery(&sock_meta, Some(serde_json::json!({ "socket_ino": sock_meta.ino().wrapping_add(1) })));
            let err = verify_discovery_and_socket(&env.node_dir, &env.home, &env.node_id, &env.hub_url, Some(&env.network_id), uid)
                .err()
                .expect("socket_ino mismatch must fail");
            assert_eq!(err.0, "socket_identity_mismatch");

            // 7. node_id 不一致 → 拒绝
            env.write_discovery(&sock_meta, Some(serde_json::json!({ "node_id": "n_other" })));
            let err = verify_discovery_and_socket(&env.node_dir, &env.home, &env.node_id, &env.hub_url, Some(&env.network_id), uid)
                .err()
                .expect("node_id mismatch must fail");
            assert_eq!(err.0, "node_id_mismatch");

            // 8. socket 不在 ~/.anet/run 内 → 拒绝
            let outside_sock = env.home.join(expected_socket_filename(&env.node_id));
            let _l_out = UnixListener::bind(&outside_sock).unwrap();
            fs::set_permissions(&outside_sock, fs::Permissions::from_mode(0o600)).unwrap();
            let outside_meta = fs::symlink_metadata(&outside_sock).unwrap();
            env.write_discovery(
                &outside_meta,
                Some(serde_json::json!({ "endpoint": outside_sock.to_string_lossy() })),
            );
            let err = verify_discovery_and_socket(&env.node_dir, &env.home, &env.node_id, &env.hub_url, Some(&env.network_id), uid)
                .err()
                .expect("outside run dir socket must fail");
            assert_eq!(err.0, "socket_outside_run_dir");
            env.write_discovery(&sock_meta, None);

            // 9. local-ipc.json 为符号链接 → 拒绝
            let real_disc = env.home.join("real-disc.json");
            fs::copy(&env.discovery_path, &real_disc).unwrap();
            fs::set_permissions(&real_disc, fs::Permissions::from_mode(0o600)).unwrap();
            fs::remove_file(&env.discovery_path).unwrap();
            symlink(&real_disc, &env.discovery_path).unwrap();
            let err = verify_discovery_and_socket(&env.node_dir, &env.home, &env.node_id, &env.hub_url, Some(&env.network_id), uid)
                .err()
                .expect("symlink discovery must fail");
            assert_eq!(err.0, "unsafe_discovery_path");
            fs::remove_file(&env.discovery_path).unwrap();
            env.write_discovery(&sock_meta, None);

            // 10. socket 为符号链接 → 拒绝
            let real_sock = env.home.join("elsewhere.sock");
            let _l2 = UnixListener::bind(&real_sock).unwrap();
            fs::set_permissions(&real_sock, fs::Permissions::from_mode(0o600)).unwrap();
            fs::remove_file(&env.socket_path).unwrap();
            symlink(&real_sock, &env.socket_path).unwrap();
            let err = verify_discovery_and_socket(&env.node_dir, &env.home, &env.node_id, &env.hub_url, Some(&env.network_id), uid)
                .err()
                .expect("symlink socket must fail");
            assert_eq!(err.0, "unsafe_socket_path");
        }
    }
}
