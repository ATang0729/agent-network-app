//! 桌面端同机节点日志本机直连（#5987）：
//!
//! 1. **安全同机核验**：绝不接受前端传入任意文件路径，也不单靠 hostname 猜测。
//!    仅接受合法 `config.json`（规范化路径、防符号链接、≤ 64 KiB）且文件内 `node_id` 与请求严格一致；
//!    支持 `config_path`（来自 Hub `/api/nodes`）、`project_dir` 提示与本机 `~/.anet` 目录兜底。
//! 2. **受控日志集合**：仅开放已核验 `config.json` 同级 `logs/`（非符号链接）下的
//!    `YYYY-MM-DD.log`（无日期日志时回退最新 `start-*.log`），与 `agent-node/src/runtime/node-logs.ts` 口径一致。
//! 3. **零轮询实时跟随**：基于 `notify` crate 的 OS 原生文件系统事件（macOS FSEvents / Windows
//!    ReadDirectoryChangesW / Linux inotify）按字节偏移增量读取并通过 Tauri Event 推送，
//!    支持跨零点日期日志切换与关闭/切节点时干净释放 watcher。
//! 4. **同口径凭据脱敏**：屏蔽 `ntok_` / `utok_` / `atok_` / `Bearer` / `Authorization` / JWT /
//!    常见厂商密钥 / `TOKEN|KEY|SECRET|PASSWORD` 赋值以及该节点 `config.json` 与 `secrets.env` 中的已知凭据值；
//!    `level` / `grep` 过滤严格在脱敏后执行，避免 grep 成为凭据探测神谕。

use chrono::{Local, NaiveDate, NaiveTime, TimeZone};
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use regex::{Captures, Regex};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, LazyLock, Mutex,
    },
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::Emitter;

pub const LOCAL_LOGS_DEFAULT_LINES: usize = 2_000;
pub const LOCAL_LOGS_MAX_LINES: usize = 20_000;
pub const LOCAL_LOGS_GREP_MAX: usize = 200;
/// 单文件最大尾部读取字节（16 MiB，突破 Hub 768 KB 限制同时防止异常大文件 OOM）。
pub const LOCAL_LOGS_TAIL_READ_BYTES: u64 = 16 * 1024 * 1024;
/// 本地翻页最多向前扫描最近 14 天的日期日志。
pub const LOCAL_LOGS_MAX_DATED_FILES: usize = 14;
/// 单行最长字符数（与 agent-node node-logs.ts 对齐）。
pub const LOGS_LINE_MAX_CHARS: usize = 4_000;
pub const LOG_REDACTED: &str = "[REDACTED]";
const MAX_CONFIG_JSON_BYTES: u64 = 64 * 1024;
const MAX_SECRETS_ENV_BYTES: u64 = 256 * 1024;
const MAX_SCAN_ENTRIES: usize = 128;
const MAX_ACTIVE_WATCHES: usize = 16;
const LOCAL_LOGS_EVENT_NAME: &str = "local-node-logs-event";

static LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\[(\d{2}):(\d{2}):(\d{2})\] \[(DEBUG|INFO|WARN|ERROR)\s*\]").unwrap());
static DATED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\d{4})-(\d{2})-(\d{2})\.log$").unwrap());
static START_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^start-.*\.log$").unwrap());
static SECRET_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)token|key|secret|password|passwd|pwd").unwrap());

// ── 脱敏正则（与 agent-node/src/runtime/node-logs.ts 逐项对齐）──
const SECRET_KEY_WORD: &str =
    r"(?:token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?key|key)";

static RE_COMMHUB_TOK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(ntok|utok|atok)_[A-Za-z0-9_-]+").unwrap());
static RE_AUTH_DQUOTE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)(["']?authorization["']?\s*[:=]\s*)"(?:\\.|[^"\\\r\n])*""#).unwrap());
static RE_AUTH_SQUOTE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)(["']?authorization["']?\s*[:=]\s*)'(?:\\.|[^'\\\r\n])*'"#).unwrap());
static RE_AUTH_BARE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(\bauthorization\s*[:=]\s*)(?:(?:bearer|basic|token|digest)\s+)?([^\s,;}"']+)"#).unwrap()
});
static RE_BEARER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(bearer)\s+[A-Za-z0-9._~+/=-]+").unwrap());
static RE_JWT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}").unwrap());
static RE_VENDOR_SK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(?:sk|xai|gsk)[-_][A-Za-z0-9_-]{16,}").unwrap());
static RE_AIZA: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bAIza[0-9A-Za-z_-]{30,}").unwrap());
static RE_KV_DQUOTE: LazyLock<Regex> = LazyLock::new(|| {
    let key = format!(r"[A-Za-z0-9_.-]*{SECRET_KEY_WORD}[A-Za-z0-9_.-]*");
    Regex::new(&format!(r#"(?i)("?{key}"?\s*[:=]\s*)"((?:\\.|[^"\\\r\n])*)""#)).unwrap()
});
static RE_KV_SQUOTE: LazyLock<Regex> = LazyLock::new(|| {
    let key = format!(r"[A-Za-z0-9_.-]*{SECRET_KEY_WORD}[A-Za-z0-9_.-]*");
    Regex::new(&format!(r#"(?i)('?{key}'?\s*[:=]\s*)'((?:\\.|[^'\\\r\n])*)'"#)).unwrap()
});
static RE_KV_BARE: LazyLock<Regex> = LazyLock::new(|| {
    let key = format!(r"[A-Za-z0-9_.-]*{SECRET_KEY_WORD}[A-Za-z0-9_.-]*");
    Regex::new(&format!(r#"(?i)(^|[^A-Za-z0-9_.-])({key})(\s*[:=]\s*)([^\s,;}}\])"']+)"#)).unwrap()
});
static RE_KV_SPACE: LazyLock<Regex> = LazyLock::new(|| {
    let key = format!(r"[A-Za-z0-9_.-]*{SECRET_KEY_WORD}[A-Za-z0-9_.-]*");
    Regex::new(&format!(r"(?i)(^|[^A-Za-z0-9_.-])({key})(\s+)([A-Za-z0-9+/_=-]{{20,}})")).unwrap()
});

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LocalLogLine {
    pub ts: Option<i64>,
    pub level: Option<String>,
    pub text: String,
    pub key: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct LocalLogProbeResult {
    pub matched: bool,
    pub has_logs_dir: bool,
    pub files: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct LocalLogsTailResult {
    pub files: Vec<String>,
    pub lines: Vec<LocalLogLine>,
    pub truncated: bool,
    pub matched: usize,
    pub now_ts: i64,
    pub local: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct LocalLogsWatchStarted {
    pub watch_id: String,
    pub files: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum LocalLogsEventPayload {
    Lines {
        watch_id: String,
        files: Vec<String>,
        lines: Vec<LocalLogLine>,
        now_ts: i64,
    },
    Error {
        watch_id: String,
        error: String,
    },
}

#[derive(Clone, Debug)]
struct VerifiedNode {
    node_dir: PathBuf,
    log_dir: PathBuf,
    redactor: LocalLogRedactor,
}

#[derive(Clone, Debug, Default)]
pub struct LocalLogFilter {
    pub lines: usize,
    pub level: Option<String>,
    pub grep: Option<String>,
    pub since_ts: Option<i64>,
}

impl LocalLogFilter {
    pub fn from_raw(
        lines: Option<usize>,
        level: Option<String>,
        grep: Option<String>,
        since_ts: Option<i64>,
    ) -> Self {
        let lines = lines
            .filter(|&n| n >= 1)
            .map(|n| n.min(LOCAL_LOGS_MAX_LINES))
            .unwrap_or(LOCAL_LOGS_DEFAULT_LINES);
        let level = level.and_then(|s| match s.as_str() {
            "info" | "warn" | "error" => Some(s),
            _ => None,
        });
        let grep = grep
            .map(|s| s.trim().chars().take(LOCAL_LOGS_GREP_MAX).collect::<String>())
            .filter(|s| !s.is_empty());
        let since_ts = since_ts.filter(|&ts| ts > 0);
        Self {
            lines,
            level,
            grep,
            since_ts,
        }
    }

    fn matches(&self, line: &LocalLogLine) -> bool {
        if let Some(ref lvl) = self.level {
            if line.level.as_deref() != Some(lvl.as_str()) {
                return false;
            }
        }
        if let Some(since) = self.since_ts {
            match line.ts {
                Some(ts) if ts >= since => {}
                _ => return false,
            }
        }
        if let Some(ref needle) = self.grep {
            if !line.text.to_lowercase().contains(&needle.to_lowercase()) {
                return false;
            }
        }
        true
    }
}

#[derive(Clone, Debug, Default)]
pub struct LocalLogRedactor {
    known_values: Vec<String>,
}

impl LocalLogRedactor {
    pub fn new(values: impl IntoIterator<Item = String>) -> Self {
        let mut uniq: HashSet<String> = HashSet::new();
        for v in values {
            if v.len() >= 6 {
                uniq.insert(v);
            }
        }
        let mut known_values: Vec<String> = uniq.into_iter().collect();
        // 先替换更长的凭据，避免短串误伤长串。
        known_values.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        Self { known_values }
    }

    pub fn redact(&self, line: &str) -> String {
        let mut text = line.to_owned();
        for secret in &self.known_values {
            if text.contains(secret.as_str()) {
                text = text.replace(secret.as_str(), LOG_REDACTED);
            }
        }
        text = RE_COMMHUB_TOK
            .replace_all(&text, |caps: &Captures| format!("{}_{LOG_REDACTED}", &caps[1]))
            .into_owned();
        text = RE_AUTH_DQUOTE
            .replace_all(&text, |caps: &Captures| format!("{}\"{LOG_REDACTED}\"", &caps[1]))
            .into_owned();
        text = RE_AUTH_SQUOTE
            .replace_all(&text, |caps: &Captures| format!("{}'{LOG_REDACTED}'", &caps[1]))
            .into_owned();
        text = RE_AUTH_BARE
            .replace_all(&text, |caps: &Captures| {
                let val = &caps[2];
                if val.starts_with('"') || val.starts_with('\'') || val.starts_with("[REDACTED") {
                    caps[0].to_owned()
                } else {
                    format!("{}{LOG_REDACTED}", &caps[1])
                }
            })
            .into_owned();
        text = RE_BEARER
            .replace_all(&text, |caps: &Captures| format!("{} {LOG_REDACTED}", &caps[1]))
            .into_owned();
        text = RE_JWT.replace_all(&text, LOG_REDACTED).into_owned();
        text = RE_VENDOR_SK.replace_all(&text, LOG_REDACTED).into_owned();
        text = RE_AIZA.replace_all(&text, LOG_REDACTED).into_owned();
        text = RE_KV_DQUOTE
            .replace_all(&text, |caps: &Captures| {
                let val = &caps[2];
                if val.is_empty() || val.starts_with("[REDACTED") {
                    caps[0].to_owned()
                } else {
                    format!("{}\"{LOG_REDACTED}\"", &caps[1])
                }
            })
            .into_owned();
        text = RE_KV_SQUOTE
            .replace_all(&text, |caps: &Captures| {
                let val = &caps[2];
                if val.is_empty() || val.starts_with("[REDACTED") {
                    caps[0].to_owned()
                } else {
                    format!("{}'{LOG_REDACTED}'", &caps[1])
                }
            })
            .into_owned();
        text = RE_KV_BARE
            .replace_all(&text, |caps: &Captures| {
                let val = &caps[4];
                if val.starts_with("[REDACTED") {
                    caps[0].to_owned()
                } else {
                    format!("{}{}{}{LOG_REDACTED}", &caps[1], &caps[2], &caps[3])
                }
            })
            .into_owned();
        text = RE_KV_SPACE
            .replace_all(&text, |caps: &Captures| {
                let val = &caps[4];
                if val.starts_with("[REDACTED") {
                    caps[0].to_owned()
                } else {
                    format!("{}{}{}{LOG_REDACTED}", &caps[1], &caps[2], &caps[3])
                }
            })
            .into_owned();
        truncate_line(&text, LOGS_LINE_MAX_CHARS)
    }
}

fn truncate_line(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix} …(截断)")
    } else {
        text.to_owned()
    }
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn validate_node_id(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.contains("..")
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("invalid node_id".into());
    }
    Ok(trimmed)
}

fn is_config_json_name(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    #[cfg(windows)]
    {
        name.eq_ignore_ascii_case("config.json")
    }
    #[cfg(not(windows))]
    {
        name == "config.json"
    }
}

fn has_parent_dir_component(path: &Path) -> bool {
    path.components().any(|c| matches!(c, Component::ParentDir))
}

fn is_symlink_path(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(true)
}

fn read_bounded_utf8(path: &Path, max_bytes: u64) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.take(max_bytes + 1).read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > max_bytes {
        return None;
    }
    String::from_utf8(buf).ok()
}

fn collect_config_secrets(obj: &serde_json::Map<String, serde_json::Value>, out: &mut Vec<String>) {
    for (k, v) in obj {
        if let Some(s) = v.as_str() {
            if s.len() >= 6 && (k == "token" || k == "node_token" || k == "hub_token" || SECRET_KEY_RE.is_match(k)) {
                out.push(s.to_owned());
            }
        } else if let Some(nested) = v.as_object() {
            collect_config_secrets(nested, out);
        }
    }
}

fn collect_secrets_env(node_dir: &Path, out: &mut Vec<String>) {
    let secrets_path = node_dir.join("secrets.env");
    let Some(raw) = read_bounded_utf8(&secrets_path, MAX_SECRETS_ENV_BYTES) else {
        return;
    };
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let body = trimmed.strip_prefix("export ").unwrap_or(trimmed);
        let Some((_k, v)) = body.split_once('=') else {
            continue;
        };
        let mut val = v.trim();
        if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
            || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
        {
            val = &val[1..val.len() - 1];
        }
        if val.len() >= 6 {
            out.push(val.to_owned());
        }
    }
}

/// 严格校验一个候选 `config.json`：
/// - 必须是绝对路径、无 `..`、文件名必须是 `config.json`；
/// - `config.json` 与其父目录均不能是符号链接；
/// - `config.json` 为合法 JSON 对象且 `node_id` 与请求严格相等；
/// - 若同级 `logs/` 已存在，必须为非符号链接目录。
fn verify_candidate_config(candidate: &Path, expected_node_id: &str) -> Option<VerifiedNode> {
    if !candidate.is_absolute() || has_parent_dir_component(candidate) || !is_config_json_name(candidate) {
        return None;
    }
    if is_symlink_path(candidate) {
        return None;
    }
    let parent = candidate.parent()?;
    let parent_meta = fs::symlink_metadata(parent).ok()?;
    if parent_meta.file_type().is_symlink() || !parent_meta.is_dir() {
        return None;
    }
    let canonical_dir = fs::canonicalize(parent).ok()?;
    let canonical_cfg = fs::canonicalize(candidate).ok()?;
    if canonical_cfg.parent()? != canonical_dir.as_path() || !is_config_json_name(&canonical_cfg) {
        return None;
    }

    let raw = read_bounded_utf8(&canonical_cfg, MAX_CONFIG_JSON_BYTES)?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let obj = parsed.as_object()?;
    let file_node_id = obj.get("node_id").and_then(|v| v.as_str())?;
    if file_node_id != expected_node_id {
        return None;
    }

    let log_dir = canonical_dir.join("logs");
    if let Ok(meta) = fs::symlink_metadata(&log_dir) {
        // 安全红线：logs 指向符号链接或非目录时整条拒绝，防止符号链接越界读任意文件。
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return None;
        }
    }

    let mut secrets = Vec::new();
    collect_config_secrets(obj, &mut secrets);
    collect_secrets_env(&canonical_dir, &mut secrets);

    Some(VerifiedNode {
        node_dir: canonical_dir,
        log_dir,
        redactor: LocalLogRedactor::new(secrets),
    })
}

fn scan_nodes_root_for_node_id(nodes_root: &Path, expected_node_id: &str, alias_hint: Option<&str>) -> Option<VerifiedNode> {
    let root_meta = fs::symlink_metadata(nodes_root).ok()?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return None;
    }
    // 优先试 alias 同名子目录（仍必须通过 config.json node_id 精确校验），再有限扫描其余子目录。
    if let Some(alias) = alias_hint.map(str::trim).filter(|a| !a.is_empty() && !a.contains('/') && !a.contains('\\') && *a != "." && *a != "..") {
        let hinted = nodes_root.join(alias).join("config.json");
        if let Some(v) = verify_candidate_config(&hinted, expected_node_id) {
            return Some(v);
        }
    }
    let entries = fs::read_dir(nodes_root).ok()?;
    for entry in entries.flatten().take(MAX_SCAN_ENTRIES) {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let cfg_path = path.join("config.json");
        if let Some(v) = verify_candidate_config(&cfg_path, expected_node_id) {
            return Some(v);
        }
    }
    None
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

fn resolve_verified_node_with_home(
    node_id: &str,
    config_path: Option<&str>,
    project_dir: Option<&str>,
    alias: Option<&str>,
    home: Option<&Path>,
) -> Option<VerifiedNode> {
    let node_id = validate_node_id(node_id).ok()?;

    // 1. 首选 Hub 上报的 config_path（强校验 config.json + 非软链 + node_id 一致）
    if let Some(raw_cfg) = config_path.map(str::trim).filter(|s| !s.is_empty()) {
        let cand = PathBuf::from(raw_cfg);
        if let Some(verified) = verify_candidate_config(&cand, node_id) {
            return Some(verified);
        }
    }

    // 2. 次选 session 上报的 project_dir/.anet/nodes/*/config.json（如聊天右侧工具栏未带 config_path 时）
    if let Some(raw_proj) = project_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let proj = PathBuf::from(raw_proj);
        if proj.is_absolute() && !has_parent_dir_component(&proj) {
            let nodes_root = proj.join(".anet").join("nodes");
            if let Some(verified) = scan_nodes_root_for_node_id(&nodes_root, node_id, alias) {
                return Some(verified);
            }
        }
    }

    // 3. 本机 ~/.anet 常见目录兜底（严格按 config.json 内 node_id 核验）
    if let Some(home) = home {
        let anet = home.join(".anet");
        let roots = [
            anet.join("nodes"),
            anet.join("app").join("local-daemon").join(".anet").join("nodes"),
            anet.join("app").join("local-daemon").join("home").join(".anet").join("nodes"),
        ];
        for root in roots {
            if let Some(verified) = scan_nodes_root_for_node_id(&root, node_id, alias) {
                return Some(verified);
            }
        }
        let root_cfg = anet.join("config.json");
        if let Some(verified) = verify_candidate_config(&root_cfg, node_id) {
            return Some(verified);
        }
    }

    None
}

fn resolve_verified_node(
    node_id: &str,
    config_path: Option<&str>,
    project_dir: Option<&str>,
    alias: Option<&str>,
) -> Option<VerifiedNode> {
    let home = home_dir();
    resolve_verified_node_with_home(node_id, config_path, project_dir, alias, home.as_deref())
}

// ── 日志文件枚举与解析 ──

fn is_safe_regular_log_file(log_dir: &Path, name: &str) -> Option<(PathBuf, fs::Metadata)> {
    if name.contains('/') || name.contains('\\') || name == "." || name == ".." {
        return None;
    }
    if !DATED_RE.is_match(name) && !START_RE.is_match(name) {
        return None;
    }
    let full = log_dir.join(name);
    if full.parent() != Some(log_dir) {
        return None;
    }
    let meta = fs::symlink_metadata(&full).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    Some((full, meta))
}

/// 枚举 `log_dir` 下允许读取的日志文件（旧 → 新），与 `agent-node/src/runtime/node-logs.ts` 同口径：
/// 优先 `YYYY-MM-DD.log`（最多保留最近 `max_dated` 个）；若没有任何日期日志，回退最新 `start-*.log`。
pub fn list_allowed_log_files(log_dir: &Path, max_dated: usize) -> Vec<String> {
    let Ok(dir_meta) = fs::symlink_metadata(log_dir) else {
        return Vec::new();
    };
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(log_dir) else {
        return Vec::new();
    };
    let mut dated: Vec<String> = Vec::new();
    let mut starts: Vec<(String, SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(|s| s.to_owned()) else {
            continue;
        };
        let Some((_full, meta)) = is_safe_regular_log_file(log_dir, &name) else {
            continue;
        };
        if DATED_RE.is_match(&name) {
            dated.push(name);
        } else if START_RE.is_match(&name) {
            let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
            starts.push((name, mtime));
        }
    }
    if !dated.is_empty() {
        dated.sort();
        if dated.len() > max_dated {
            dated = dated.split_off(dated.len() - max_dated);
        }
        return dated;
    }
    starts.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    starts.last().map(|(n, _)| vec![n.clone()]).unwrap_or_default()
}

fn parse_file_utc_date(file_name: &str) -> Option<(i32, u32, u32)> {
    let caps = DATED_RE.captures(file_name)?;
    let y = caps[1].parse::<i32>().ok()?;
    let m = caps[2].parse::<u32>().ok()?;
    let d = caps[3].parse::<u32>().ok()?;
    Some((y, m, d))
}

/// 日期日志文件名是 UTC 日期，行首时间是本机时区 HH:MM:SS（对齐 agent-node/src/runtime/node-logs.ts）。
fn line_timestamp(file_utc_date: Option<(i32, u32, u32)>, hh: u32, mm: u32, ss: u32) -> Option<i64> {
    let (y, m, d) = file_utc_date?;
    let base_date = NaiveDate::from_ymd_opt(y, m, d)?;
    let day_start = base_date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis();
    let day_end = day_start + 86_400_000;
    let time = NaiveTime::from_hms_opt(hh, mm, ss)?;
    let mut best: Option<i64> = None;
    for off in [0i64, -1, 1] {
        let cand_date = base_date + chrono::Duration::days(off);
        let naive = cand_date.and_time(time);
        let ts = Local
            .from_local_datetime(&naive)
            .earliest()
            .or_else(|| Local.from_local_datetime(&naive).latest())
            .map(|dt| dt.timestamp_millis());
        if let Some(t) = ts {
            if t >= day_start && t < day_end {
                return Some(t);
            }
            if best.is_none() {
                best = Some(t);
            }
        }
    }
    best
}

fn level_of(tag: &str) -> String {
    match tag.to_ascii_lowercase().as_str() {
        "warn" => "warn".into(),
        "error" => "error".into(),
        "debug" => "debug".into(),
        _ => "info".into(),
    }
}

#[derive(Clone, Debug, Default)]
struct ParseCarry {
    prev_ts: Option<i64>,
    prev_level: Option<String>,
}

/// 解析一段 UTF-8 日志切片，保留字节偏移 key `<file>:<offset>`；若 `drop_first_partial` 为真（从文件中间读），丢弃首半行。
fn parse_log_chunk(
    file_name: &str,
    chunk: &str,
    start_offset: u64,
    drop_first_partial: bool,
    carry: &mut ParseCarry,
) -> Vec<LocalLogLine> {
    let date = parse_file_utc_date(file_name);
    let mut out = Vec::new();
    let mut offset = start_offset;
    let mut slice = chunk;
    if drop_first_partial {
        let Some(nl) = slice.find('\n') else {
            return out;
        };
        offset += (nl + 1) as u64;
        slice = &slice[nl + 1..];
    }

    for seg in slice.split_inclusive('\n') {
        let seg_len = seg.len() as u64;
        let raw = seg.trim_end_matches(['\r', '\n']);
        if seg.is_empty() {
            continue;
        }
        let key = format!("{file_name}:{offset}");
        offset += seg_len;
        if let Some(caps) = LINE_RE.captures(raw) {
            if let (Ok(hh), Ok(mm), Ok(ss)) = (
                caps[1].parse::<u32>(),
                caps[2].parse::<u32>(),
                caps[3].parse::<u32>(),
            ) {
                carry.prev_ts = line_timestamp(date, hh, mm, ss);
            }
            carry.prev_level = Some(level_of(&caps[4]));
        }
        out.push(LocalLogLine {
            ts: carry.prev_ts,
            level: carry.prev_level.clone(),
            text: raw.to_owned(),
            key,
        });
    }
    out
}

fn read_file_tail_bytes(path: &Path, max_bytes: u64) -> Option<(String, u64, bool)> {
    let mut file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(max_bytes);
    if start > 0 {
        file.seek(SeekFrom::Start(start)).ok()?;
    }
    let to_read = (len - start) as usize;
    let mut buf = vec![0u8; to_read];
    let mut got = 0usize;
    while got < to_read {
        let n = file.read(&mut buf[got..]).ok()?;
        if n == 0 {
            break;
        }
        got += n;
    }
    buf.truncate(got);
    let text = String::from_utf8_lossy(&buf).into_owned();
    Some((text, start, start > 0))
}

fn tail_verified_node(verified: &VerifiedNode, filter: &LocalLogFilter, now_ts: i64) -> LocalLogsTailResult {
    let files = list_allowed_log_files(&verified.log_dir, LOCAL_LOGS_MAX_DATED_FILES);
    let mut all: Vec<LocalLogLine> = Vec::new();
    let mut truncated = false;

    for name in &files {
        let Some((full, _meta)) = is_safe_regular_log_file(&verified.log_dir, name) else {
            continue;
        };
        let Some((text, start, cut)) = read_file_tail_bytes(&full, LOCAL_LOGS_TAIL_READ_BYTES) else {
            continue;
        };
        if cut {
            truncated = true;
        }
        let mut carry = ParseCarry::default();
        // 严格顺序：先脱敏，再过滤（grep / level 只能看到脱敏后文本）。
        for mut line in parse_log_chunk(name, &text, start, start > 0, &mut carry) {
            line.text = verified.redactor.redact(&line.text);
            if filter.matches(&line) {
                all.push(line);
            }
        }
    }

    let matched = all.len();
    let lines = if matched > filter.lines {
        truncated = true;
        all.split_off(matched - filter.lines)
    } else {
        all
    };

    LocalLogsTailResult {
        files,
        lines,
        truncated,
        matched,
        now_ts,
        local: true,
    }
}

// ── 增量字节偏移状态（供 OS 文件监听回调复用，支持跨零点切换与不完整行缓读）──

#[derive(Debug)]
struct FileCursor {
    offset: u64,
    carry: ParseCarry,
}

#[derive(Debug)]
struct IncrementalReader {
    log_dir: PathBuf,
    redactor: LocalLogRedactor,
    filter: LocalLogFilter,
    cursors: HashMap<String, FileCursor>,
    watching_log_dir: bool,
}

impl IncrementalReader {
    fn new(verified: VerifiedNode, filter: LocalLogFilter) -> Self {
        let mut cursors = HashMap::new();
        let files = list_allowed_log_files(&verified.log_dir, 2);
        for name in &files {
            if let Some((_full, meta)) = is_safe_regular_log_file(&verified.log_dir, name) {
                cursors.insert(
                    name.clone(),
                    FileCursor {
                        offset: meta.len(),
                        carry: ParseCarry::default(),
                    },
                );
            }
        }
        let watching_log_dir = fs::symlink_metadata(&verified.log_dir)
            .map(|m| !m.file_type().is_symlink() && m.is_dir())
            .unwrap_or(false);
        Self {
            log_dir: verified.log_dir,
            redactor: verified.redactor,
            filter,
            cursors,
            watching_log_dir,
        }
    }

    fn current_files(&self) -> Vec<String> {
        list_allowed_log_files(&self.log_dir, 2)
    }

    /// 读取所有活跃日志文件的增量新行（只读完整换行结尾的字节，未写完的半行留在下次读，避免截断）。
    fn drain_new_lines(&mut self) -> (Vec<String>, Vec<LocalLogLine>) {
        let files = list_allowed_log_files(&self.log_dir, 2);
        let active_set: HashSet<&str> = files.iter().map(String::as_str).collect();
        self.cursors.retain(|k, _| active_set.contains(k.as_str()));

        let mut emitted = Vec::new();
        for name in &files {
            let Some((full, meta)) = is_safe_regular_log_file(&self.log_dir, name) else {
                continue;
            };
            let len = meta.len();
            // 跨零点新出现的 YYYY-MM-DD.log：之前不在 cursors 中，从 0 开始读，不丢第一批行。
            let cursor = self.cursors.entry(name.clone()).or_insert_with(|| FileCursor {
                offset: 0,
                carry: ParseCarry::default(),
            });
            if len < cursor.offset {
                // 文件被截断或轮转
                cursor.offset = 0;
                cursor.carry = ParseCarry::default();
            }
            if len == cursor.offset {
                continue;
            }
            let Ok(mut file) = File::open(&full) else {
                continue;
            };
            if file.seek(SeekFrom::Start(cursor.offset)).is_err() {
                continue;
            }
            let to_read = (len - cursor.offset).min(LOCAL_LOGS_TAIL_READ_BYTES) as usize;
            let mut buf = vec![0u8; to_read];
            let mut got = 0usize;
            while got < to_read {
                match file.read(&mut buf[got..]) {
                    Ok(0) => break,
                    Ok(n) => got += n,
                    Err(_) => break,
                }
            }
            buf.truncate(got);
            // 只消费到最后一个 `\n` 为止，未写完的尾行留待下次事件补齐。
            let Some(last_nl) = buf.iter().rposition(|&b| b == b'\n') else {
                continue;
            };
            let complete = &buf[..=last_nl];
            let chunk_start = cursor.offset;
            cursor.offset += complete.len() as u64;
            let text = String::from_utf8_lossy(complete);
            for mut line in parse_log_chunk(name, &text, chunk_start, false, &mut cursor.carry) {
                line.text = self.redactor.redact(&line.text);
                if self.filter.matches(&line) {
                    emitted.push(line);
                }
            }
        }
        (files, emitted)
    }
}

struct ActiveWatch {
    _watcher: RecommendedWatcher,
    stop: Arc<AtomicBool>,
}

static ACTIVE_WATCHES: LazyLock<Mutex<HashMap<String, ActiveWatch>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 清理指定 watcher（释放 OS FSEvents / ReadDirectoryChangesW / inotify 句柄）。
pub fn stop_watch_inner(watch_id: &str) {
    if let Ok(mut map) = ACTIVE_WATCHES.lock() {
        if let Some(w) = map.remove(watch_id) {
            w.stop.store(true, Ordering::SeqCst);
            // drop w._watcher 会关闭 channel sender，工作线程自动退出。
        }
    }
}

/// 应用退出时清理全部本机日志 watcher。
pub fn stop_all_watches() {
    if let Ok(mut map) = ACTIVE_WATCHES.lock() {
        for (_, w) in map.drain() {
            w.stop.store(true, Ordering::SeqCst);
        }
    }
}

fn start_watch_with_callback<F>(
    watch_id: String,
    verified: VerifiedNode,
    filter: LocalLogFilter,
    mut on_lines: F,
) -> Result<LocalLogsWatchStarted, String>
where
    F: FnMut(Vec<String>, Vec<LocalLogLine>) + Send + 'static,
{
    if watch_id.is_empty() || watch_id.len() > 160 {
        return Err("invalid watch_id".into());
    }

    stop_watch_inner(&watch_id);

    let reader = IncrementalReader::new(verified.clone(), filter);
    let initial_files = reader.current_files();
    let watch_target = if reader.watching_log_dir {
        verified.log_dir.clone()
    } else {
        verified.node_dir.clone()
    };

    let (tx, rx) = mpsc::channel::<notify::Result<Event>>();
    let mut watcher = notify::recommended_watcher(move |res| {
        let _ = tx.send(res);
    })
    .map_err(|e| format!("failed to create file watcher: {e}"))?;

    watcher
        .watch(&watch_target, RecursiveMode::NonRecursive)
        .map_err(|e| format!("failed to watch log directory: {e}"))?;

    let stop = Arc::new(AtomicBool::new(false));
    let stop_worker = Arc::clone(&stop);
    let reader_arc = Arc::new(Mutex::new(reader));
    let reader_worker = Arc::clone(&reader_arc);

    // 将 watcher 存进全局表前再检查上限，防止泄露。
    {
        let mut map = ACTIVE_WATCHES
            .lock()
            .map_err(|_| "watch registry poisoned".to_owned())?;
        if map.len() >= MAX_ACTIVE_WATCHES {
            if let Some(oldest) = map.keys().next().cloned() {
                if let Some(removed) = map.remove(&oldest) {
                    removed.stop.store(true, Ordering::SeqCst);
                }
            }
        }
        map.insert(
            watch_id.clone(),
            ActiveWatch {
                _watcher: watcher,
                stop,
            },
        );
    }

    let wid_for_upgrade = watch_id.clone();
    let log_dir_for_upgrade = verified.log_dir.clone();

    thread::spawn(move || {
        // 阻塞等待 OS 原生事件，空闲时 0 CPU。
        while let Ok(_first) = rx.recv() {
            if stop_worker.load(Ordering::SeqCst) {
                break;
            }
            // 合并同一批次突发写入事件，减少重复读盘。
            while rx.try_recv().is_ok() {
                if stop_worker.load(Ordering::SeqCst) {
                    return;
                }
            }
            if stop_worker.load(Ordering::SeqCst) {
                break;
            }

            let mut need_upgrade = false;
            let batch = {
                let Ok(mut r) = reader_worker.lock() else {
                    break;
                };
                if !r.watching_log_dir
                    && fs::symlink_metadata(&log_dir_for_upgrade)
                        .map(|m| !m.file_type().is_symlink() && m.is_dir())
                        .unwrap_or(false)
                {
                    r.watching_log_dir = true;
                    need_upgrade = true;
                }
                r.drain_new_lines()
            };

            if need_upgrade {
                if let Ok(mut map) = ACTIVE_WATCHES.lock() {
                    if let Some(active) = map.get_mut(&wid_for_upgrade) {
                        let _ = active
                            ._watcher
                            .watch(&log_dir_for_upgrade, RecursiveMode::NonRecursive);
                    }
                }
            }

            if !batch.1.is_empty() {
                on_lines(batch.0, batch.1);
            }
        }
    });

    Ok(LocalLogsWatchStarted {
        watch_id,
        files: initial_files,
    })
}

// ── Tauri Commands ──

#[tauri::command]
pub fn probe_local_node_logs(
    node_id: String,
    config_path: Option<String>,
    project_dir: Option<String>,
    alias: Option<String>,
) -> Result<LocalLogProbeResult, String> {
    let Some(verified) = resolve_verified_node(
        &node_id,
        config_path.as_deref(),
        project_dir.as_deref(),
        alias.as_deref(),
    ) else {
        return Ok(LocalLogProbeResult {
            matched: false,
            has_logs_dir: false,
            files: Vec::new(),
        });
    };
    let has_logs_dir = fs::symlink_metadata(&verified.log_dir)
        .map(|m| !m.file_type().is_symlink() && m.is_dir())
        .unwrap_or(false);
    let files = if has_logs_dir {
        list_allowed_log_files(&verified.log_dir, LOCAL_LOGS_MAX_DATED_FILES)
    } else {
        Vec::new()
    };
    Ok(LocalLogProbeResult {
        matched: true,
        has_logs_dir,
        files,
    })
}

#[tauri::command]
pub fn read_local_node_logs(
    node_id: String,
    config_path: Option<String>,
    project_dir: Option<String>,
    alias: Option<String>,
    lines: Option<usize>,
    level: Option<String>,
    grep: Option<String>,
    since_ts: Option<i64>,
) -> Result<LocalLogsTailResult, String> {
    let verified = resolve_verified_node(
        &node_id,
        config_path.as_deref(),
        project_dir.as_deref(),
        alias.as_deref(),
    )
    .ok_or_else(|| "local_node_not_verified".to_owned())?;
    let filter = LocalLogFilter::from_raw(lines, level, grep, since_ts);
    Ok(tail_verified_node(&verified, &filter, now_epoch_ms()))
}

#[tauri::command]
pub fn start_local_node_logs_watch(
    app: tauri::AppHandle,
    watch_id: String,
    node_id: String,
    config_path: Option<String>,
    project_dir: Option<String>,
    alias: Option<String>,
    level: Option<String>,
    grep: Option<String>,
) -> Result<LocalLogsWatchStarted, String> {
    let verified = resolve_verified_node(
        &node_id,
        config_path.as_deref(),
        project_dir.as_deref(),
        alias.as_deref(),
    )
    .ok_or_else(|| "local_node_not_verified".to_owned())?;
    let filter = LocalLogFilter::from_raw(Some(LOCAL_LOGS_MAX_LINES), level, grep, None);
    let wid = watch_id.clone();
    let wid_err = watch_id.clone();
    let app_cb = app.clone();
    start_watch_with_callback(watch_id, verified, filter, move |files, lines| {
        let _ = app_cb.emit(
            LOCAL_LOGS_EVENT_NAME,
            LocalLogsEventPayload::Lines {
                watch_id: wid.clone(),
                files,
                lines,
                now_ts: now_epoch_ms(),
            },
        );
    })
    .map_err(|err| {
        let _ = app.emit(
            LOCAL_LOGS_EVENT_NAME,
            LocalLogsEventPayload::Error {
                watch_id: wid_err,
                error: err.clone(),
            },
        );
        err
    })
}

#[tauri::command]
pub fn stop_local_node_logs_watch(watch_id: String) -> Result<(), String> {
    stop_watch_inner(&watch_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::time::Duration;
    use tempfile::tempdir;

    fn write_node_fixture(root: &Path, dir_name: &str, node_id: &str, token: &str) -> (PathBuf, PathBuf) {
        let node_dir = root.join(dir_name);
        let logs_dir = node_dir.join("logs");
        fs::create_dir_all(&logs_dir).unwrap();
        let cfg = node_dir.join("config.json");
        fs::write(
            &cfg,
            serde_json::json!({
                "node_id": node_id,
                "token": token,
                "alias": dir_name
            })
            .to_string(),
        )
        .unwrap();
        (cfg, logs_dir)
    }

    #[test]
    fn rejects_arbitrary_paths_traversal_and_mismatched_node_id() {
        let dir = tempdir().unwrap();
        let (cfg, _logs) = write_node_fixture(dir.path(), "alpha", "n_real_1", "ntok_secret_real_123456");

        // 合法 config.json 且 node_id 一致 → 通过
        assert!(verify_candidate_config(&cfg, "n_real_1").is_some());

        // node_id 不一致 → 必须拒绝
        assert!(verify_candidate_config(&cfg, "n_other_2").is_none());

        // 任意非 config.json 文件（哪怕里面含相同 JSON）→ 必须拒绝
        let evil = dir.path().join("alpha").join("other.json");
        fs::copy(&cfg, &evil).unwrap();
        assert!(verify_candidate_config(&evil, "n_real_1").is_none());

        // 含 .. 路径穿越 → 必须拒绝
        let traversal = dir.path().join("alpha").join("..").join("alpha").join("config.json");
        assert!(verify_candidate_config(&traversal, "n_real_1").is_none());

        // 相对路径 → 必须拒绝
        assert!(verify_candidate_config(Path::new("alpha/config.json"), "n_real_1").is_none());

        // 非法 node_id → 必须拒绝
        assert!(resolve_verified_node_with_home("../n_real_1", cfg.to_str(), None, None, None).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_config_logs_dir_and_log_files() {
        use std::os::unix::fs::symlink;
        let dir = tempdir().unwrap();
        let (cfg, logs) = write_node_fixture(dir.path(), "real", "n_sym_1", "ntok_sym_secret_999");

        // 1. config.json 本身是符号链接 → 拒绝
        let fake_dir = dir.path().join("fake_cfg");
        fs::create_dir_all(&fake_dir).unwrap();
        let cfg_link = fake_dir.join("config.json");
        symlink(&cfg, &cfg_link).unwrap();
        assert!(verify_candidate_config(&cfg_link, "n_sym_1").is_none());

        // 2. logs/ 目录是符号链接 → 整个节点拒绝
        let outside = dir.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("2026-12-05.log"), "[12:00:00] [INFO ] leak\n").unwrap();
        let bad_node_dir = dir.path().join("bad_logs_link");
        fs::create_dir_all(&bad_node_dir).unwrap();
        let bad_cfg = bad_node_dir.join("config.json");
        fs::write(&bad_cfg, r#"{"node_id":"n_sym_2"}"#).unwrap();
        symlink(&outside, bad_node_dir.join("logs")).unwrap();
        assert!(verify_candidate_config(&bad_cfg, "n_sym_2").is_none());

        // 3. logs/ 内单个日志文件是符号链接 → 忽略不读
        symlink(outside.join("2026-12-05.log"), logs.join("2026-12-05.log")).unwrap();
        assert!(list_allowed_log_files(&logs, 14).is_empty());
    }

    #[test]
    fn prefers_dated_logs_and_falls_back_to_latest_start_log() {
        let dir = tempdir().unwrap();
        let (cfg, logs) = write_node_fixture(dir.path(), "n1", "n_date_1", "ntok_test_secret_111");

        // 只有 start-*.log 时回退最新一个
        fs::write(logs.join("start-1.log"), "[09:00:00] [INFO ] [n1] older start\n").unwrap();
        thread::sleep(Duration::from_millis(20));
        fs::write(logs.join("start-2.log"), "[09:01:00] [INFO ] [n1] newer start\n").unwrap();
        fs::write(logs.join("random.txt"), "should ignore\n").unwrap();
        let verified = verify_candidate_config(&cfg, "n_date_1").unwrap();
        let res_start = tail_verified_node(&verified, &LocalLogFilter::from_raw(None, None, None, None), 1_000);
        assert_eq!(res_start.files, vec!["start-2.log"]);
        assert_eq!(res_start.lines.len(), 1);
        assert!(res_start.lines[0].text.contains("newer start"));

        // 一旦有 YYYY-MM-DD.log，只读日期日志，不混入 start-*.log
        fs::write(logs.join("2026-12-04.log"), "[23:59:59] [INFO ] [n1] day1\n").unwrap();
        fs::write(logs.join("2026-12-05.log"), "[00:00:01] [WARN ] [n1] day2\n").unwrap();
        let res_dated = tail_verified_node(&verified, &LocalLogFilter::from_raw(None, None, None, None), 2_000);
        assert_eq!(res_dated.files, vec!["2026-12-04.log", "2026-12-05.log"]);
        assert_eq!(res_dated.lines.len(), 2);
        assert_eq!(res_dated.lines[0].level.as_deref(), Some("info"));
        assert_eq!(res_dated.lines[1].level.as_deref(), Some("warn"));
    }

    #[test]
    fn fallback_discovers_node_under_home_anet_by_exact_node_id() {
        let home = tempdir().unwrap();
        let nodes_root = home.path().join(".anet").join("nodes");
        let (_cfg_a, logs_a) = write_node_fixture(&nodes_root, "node-a", "n_home_a", "ntok_home_a_123");
        let (_cfg_b, _logs_b) = write_node_fixture(&nodes_root, "node-b", "n_home_b", "ntok_home_b_456");
        fs::write(logs_a.join("2026-12-05.log"), "[10:00:00] [INFO ] [node-a] ok\n").unwrap();

        let found = resolve_verified_node_with_home("n_home_a", None, None, Some("wrong-alias"), Some(home.path()))
            .expect("should locate via ~/.anet/nodes scan by exact node_id");
        let tail = tail_verified_node(&found, &LocalLogFilter::from_raw(None, None, None, None), 1_000);
        assert_eq!(tail.lines.len(), 1);
        assert!(tail.lines[0].text.contains("[node-a] ok"));

        // 不存在的 node_id 返回 None
        assert!(resolve_verified_node_with_home("n_missing", None, None, Some("node-a"), Some(home.path())).is_none());
    }

    #[test]
    fn redacts_all_credential_shapes_and_filters_grep_after_redaction() {
        let dir = tempdir().unwrap();
        let (cfg, logs) = write_node_fixture(dir.path(), "sec", "n_sec_1", "customCfgSecretValue999");
        fs::write(
            dir.path().join("sec").join("secrets.env"),
            "GITHUB_PAT=\"envSecretValueABC123\"\n# comment\n",
        )
        .unwrap();

        let raw_lines = [
            "[12:00:01] [INFO ] [sec] tok=ntok_abc123XYZ and utok_xyz789",
            "[12:00:02] [INFO ] [sec] Authorization: Bearer superSecretBearer999",
            "[12:00:03] [INFO ] [sec] {\"authorization\": \"Basic dXNlcjpwYXNz\"}",
            "[12:00:04] [INFO ] [sec] jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
            "[12:00:05] [INFO ] [sec] vendor sk-abcdef1234567890abcd xai-abcdef1234567890abcd AIzaSyD123456789012345678901234567890",
            "[12:00:06] [ERROR] [sec] api_key=myRawApiKey123 password=\"myRawPass\" customCfgSecretValue999 envSecretValueABC123",
        ];
        fs::write(logs.join("2026-12-05.log"), format!("{}\n", raw_lines.join("\n"))).unwrap();

        let verified = verify_candidate_config(&cfg, "n_sec_1").unwrap();
        let all = tail_verified_node(&verified, &LocalLogFilter::from_raw(None, None, None, None), 1_000);
        assert_eq!(all.lines.len(), 6);
        let joined = all.lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>().join("\n");
        for leak in [
            "ntok_abc123XYZ",
            "utok_xyz789",
            "superSecretBearer999",
            "dXNlcjpwYXNz",
            "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
            "sk-abcdef1234567890abcd",
            "xai-abcdef1234567890abcd",
            "AIzaSyD123456789012345678901234567890",
            "myRawApiKey123",
            "myRawPass",
            "customCfgSecretValue999",
            "envSecretValueABC123",
        ] {
            assert!(!joined.contains(leak), "leaked secret: {leak}\n{joined}");
        }
        assert!(joined.contains("ntok_[REDACTED]"));
        assert!(joined.contains("utok_[REDACTED]"));

        // grep 在脱敏后运行：搜索原始密钥片段不得命中（防探测神谕）
        let oracle = tail_verified_node(
            &verified,
            &LocalLogFilter::from_raw(None, None, Some("superSecretBearer".into()), None),
            1_000,
        );
        assert_eq!(oracle.lines.len(), 0);

        // 搜索脱敏后的保留字仍正常命中
        let normal = tail_verified_node(
            &verified,
            &LocalLogFilter::from_raw(None, Some("error".into()), Some("api_key".into()), None),
            1_000,
        );
        assert_eq!(normal.lines.len(), 1);
    }

    #[test]
    fn breaks_hub_768kb_and_2000_line_cap() {
        let dir = tempdir().unwrap();
        let (cfg, logs) = write_node_fixture(dir.path(), "big", "n_big_1", "ntok_big_secret_123");
        let pad = "x".repeat(360);
        let mut content = String::new();
        for i in 0..2_500 {
            content.push_str(&format!("[12:00:00] [INFO ] [big] line-{i} {pad}\n"));
        }
        assert!(content.len() > 900 * 1024, "test payload should exceed Hub 768KB cap");
        fs::write(logs.join("2026-12-05.log"), &content).unwrap();

        let verified = verify_candidate_config(&cfg, "n_big_1").unwrap();
        let res = tail_verified_node(&verified, &LocalLogFilter::from_raw(Some(2_500), None, None, None), 1_000);
        assert_eq!(res.lines.len(), 2_500);
        assert_eq!(res.matched, 2_500);
        assert!(!res.truncated);
        assert!(res.lines[0].text.contains("line-0"));
        assert!(res.lines[2_499].text.contains("line-2499"));
    }

    #[test]
    fn incremental_reader_handles_partial_line_and_midnight_rollover() {
        let dir = tempdir().unwrap();
        let (cfg, logs) = write_node_fixture(dir.path(), "roll", "n_roll_1", "ntok_roll_secret_123");
        let day1 = logs.join("2026-12-04.log");
        fs::write(&day1, "[23:59:58] [INFO ] [roll] initial\n").unwrap();

        let verified = verify_candidate_config(&cfg, "n_roll_1").unwrap();
        let mut reader = IncrementalReader::new(verified, LocalLogFilter::from_raw(Some(2_000), None, None, None));

        // 写半行：尚未换行时不提前发出
        {
            let mut f = fs::OpenOptions::new().append(true).open(&day1).unwrap();
            f.write_all(b"[23:59:59] [INFO ] [roll] half-").unwrap();
        }
        let (_f1, l1) = reader.drain_new_lines();
        assert!(l1.is_empty());

        // 补齐换行：完整发出且不重复
        {
            let mut f = fs::OpenOptions::new().append(true).open(&day1).unwrap();
            f.write_all(b"completed\n").unwrap();
        }
        let (_f2, l2) = reader.drain_new_lines();
        assert_eq!(l2.len(), 1);
        assert!(l2[0].text.contains("half-completed"));

        // 跨零点写入新日期文件：自动从偏移 0 读取
        let day2 = logs.join("2026-12-05.log");
        fs::write(&day2, "[00:00:01] [WARN ] [roll] after midnight\n").unwrap();
        let (files3, l3) = reader.drain_new_lines();
        assert_eq!(files3, vec!["2026-12-04.log", "2026-12-05.log"]);
        assert_eq!(l3.len(), 1);
        assert!(l3[0].text.contains("after midnight"));
        assert_eq!(l3[0].key, "2026-12-05.log:0");
    }

    #[test]
    fn native_watcher_emits_redacted_incremental_lines_and_stops_cleanly() {
        let dir = tempdir().unwrap();
        let (cfg, logs) = write_node_fixture(dir.path(), "live", "n_live_1", "ntok_watch_secret_777");
        let log_file = logs.join("2026-12-05.log");
        fs::write(&log_file, "[12:00:00] [INFO ] [live] boot\n").unwrap();

        let verified = verify_candidate_config(&cfg, "n_live_1").unwrap();
        let (tx, rx) = mpsc::channel::<Vec<LocalLogLine>>();
        let watch_id = format!("test-watch-{}", now_epoch_ms());

        let started = start_watch_with_callback(
            watch_id.clone(),
            verified,
            LocalLogFilter::from_raw(Some(2_000), None, None, None),
            move |_files, lines| {
                let _ = tx.send(lines);
            },
        )
        .expect("watcher should start");
        assert_eq!(started.files, vec!["2026-12-05.log"]);

        // 稍微等 OS watcher 完成注册再追加一行含敏感词的日志
        thread::sleep(Duration::from_millis(80));
        {
            let mut f = fs::OpenOptions::new().append(true).open(&log_file).unwrap();
            writeln!(f, "[12:00:02] [ERROR] [live] boom token=ntok_watch_secret_777").unwrap();
            f.flush().unwrap();
        }

        let got = rx.recv_timeout(Duration::from_secs(3)).expect("should receive OS notify event");
        assert_eq!(got.len(), 1);
        assert!(got[0].text.contains("boom"));
        assert!(!got[0].text.contains("ntok_watch_secret_777"));
        assert!(got[0].text.contains("[REDACTED]"));

        stop_watch_inner(&watch_id);
        assert!(!ACTIVE_WATCHES.lock().unwrap().contains_key(&watch_id));
    }
}
